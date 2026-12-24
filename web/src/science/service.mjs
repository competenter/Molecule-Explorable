// The chemistry service that used to be Python behind the Node gateway. Pure async functions over the RDKit WebAssembly
// module, shared by the Web Worker and by the Node tests. No network access happens here.
import { createEngine, ScienceError, SEED } from "./engine.mjs";

const CUSTOM_ID = /^user-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function createScienceService({ wasm, registry, now, uuid }) {
  const engine = createEngine(wasm, { now, uuid });
  const curatedIds = new Set(registry.map((r) => r.id));
  const cache = new Map();

  // Stored custom records are inputs only; the scientific record is recomputed (deterministically, in this same WASM
  // build) and memoised per input tuple.
  async function recordForRow(row) {
    const key = JSON.stringify([row.moleculeId, row.inputSmiles, row.displayName, row.seed, row.minimize]);
    if (!cache.has(key)) {
      const record = await engine.buildCustom(row.inputSmiles, row.displayName, row.seed, row.minimize, row.moleculeId);
      record.createdAt = row.createdAt;
      if (row.updatedAt && row.updatedAt !== row.createdAt) record.userMetadata = { ...record.userMetadata, updatedAt: row.updatedAt };
      if (cache.size > 200) cache.clear();
      cache.set(key, record);
    }
    return structuredClone(cache.get(key));
  }

  function requireSeedAndMinimize(seed, minimize) {
    if (typeof seed === "boolean" || !Number.isInteger(seed) || seed < -(2 ** 31) || seed >= 2 ** 31) throw new ScienceError("INVALID_SEED", "seed must be a signed 32-bit integer.", "validate-request");
    if (typeof minimize !== "boolean") throw new ScienceError("INVALID_REQUEST", "minimize must be a boolean.", "validate-request");
  }

  return {
    engine,
    recordForRow,
    listLibrary: (moleculeId = null) => (moleculeId === null ? engine.listLibrary(registry) : (() => {
      const payload = engine.listLibrary(registry, moleculeId);
      return { molecule: payload.molecules[0], engine: payload.engine };
    })()),
    async buildCustom({ smiles, displayName, seed = SEED, minimize = true, moleculeId = null }) {
      requireSeedAndMinimize(seed, minimize);
      return engine.buildCustom(smiles, displayName, seed, minimize, moleculeId);
    },
    summarise: (record) => ({ moleculeId: record.moleculeId, displayName: record.displayName, sourceKind: record.sourceKind, canonicalSmiles: record.canonicalSmiles, identity: record.identity, createdAt: record.createdAt }),
    renameRecord(record, displayName) {
      if (typeof displayName !== "string" || !displayName.trim() || displayName.trim().length > 80 || /[\u0000-\u001f]/.test(displayName)) throw new ScienceError("INVALID_DISPLAY_NAME", "Name must be 1–80 printable characters.", "rename");
      const name = displayName.trim();
      return { ...record, displayName: name, userMetadata: { ...record.userMetadata, displayName: name, updatedAt: (now ?? (() => new Date().toISOString()))() } };
    },
    // `sides` are { id } for a curated molecule or { row } for a saved one.
    async compare({ left, right, seed = SEED, minimize = true }) {
      requireSeedAndMinimize(seed, minimize);
      const resolve = async (side) => {
        if (side.row) return recordForRow(side.row);
        if (!curatedIds.has(side.id)) throw new ScienceError("UNSUPPORTED_MOLECULE", "One or both molecule IDs are not present in the curated library or saved collection.", "validate-request");
        return engine.buildCurated(registry, side.id, seed, minimize);
      };
      return engine.compareRecords(await resolve(left), await resolve(right));
    },
    isCuratedId: (id) => curatedIds.has(id),
    isCustomId: (id) => typeof id === "string" && CUSTOM_ID.test(id),
  };
}
