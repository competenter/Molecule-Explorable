// A drop-in for window.fetch that answers the application's existing /api/v1/... calls in the browser. Request and
// response shapes, status codes and error bodies are those of the former Node/Python service, so the page code and its
// validators are unchanged. Chemistry runs in the science Web Worker; saved molecules live in Supabase (store).
import { ScienceError } from "./engine.mjs";
import { createDraftStore } from "./drafts.mjs";

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
const errorBody = (error) => ({ error: error instanceof ScienceError || error?.code ? { code: error.code, message: error.message, operation: error.operation ?? "http", retryable: false, details: error.details ?? {} } : { code: "INTERNAL_ERROR", message: "The request could not be completed.", operation: "http", retryable: false } });
const fail = (error) => json(error.httpStatus ?? 500, errorBody(error));
const invalid = (code, message, details) => json(422, { error: { code, message, operation: "validate-request", retryable: false, ...(details ? { details } : {}) } });
const ID = "(user-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})";
const CUSTOM_ID = new RegExp(`^${ID}$`);
const CURATED_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const IMPORT_MAX = 25;
export const SMILES_MAX = 512; // product limit shared with the Worker and the database (the 32-heavy-atom limit is far below it)
const smilesTooLong = (smiles) => typeof smiles === "string" && smiles.length > SMILES_MAX;
const TOO_LONG = { code: "SMILES_TOO_LONG", message: `SMILES input must be at most ${SMILES_MAX} characters.` };
const LIBRARY_ITEM = /^\/api\/v1\/library\/([a-z0-9]+(?:-[a-z0-9]+)*)$/;
const CUSTOM_ITEM = new RegExp(`^/api/v1/user-molecules/${ID}$`);
const CUSTOM_SAVE = new RegExp(`^/api/v1/user-molecules/${ID}/save$`);

function parseBody(init, allowed) {
  let body;
  try { body = JSON.parse(init?.body ?? "{}"); } catch { return { response: json(400, { error: { code: "INVALID_JSON", message: "Request body must be a JSON object.", operation: "http", retryable: false } }) }; }
  if (!body || typeof body !== "object" || Array.isArray(body)) return { response: json(400, { error: { code: "INVALID_JSON", message: "Request body must be a JSON object.", operation: "http", retryable: false } }) };
  const unknown = Object.keys(body).filter((k) => !allowed.includes(k)).sort();
  if (unknown.length) return { response: invalid("INVALID_REQUEST", "Request contains unsupported or client-authored scientific fields.", { fields: unknown }) };
  return { body };
}

export function createLocalApi({ science, store, drafts = createDraftStore() }) {
  async function rows() { return store.list(); }
  // Last-known saved rows. If the cloud becomes unreachable *after* a molecule was loaded or saved, comparing it still works
  // (the row is just its inputs); a molecule that was never seen, or is gone (404), is not guessed at.
  const known = new Map();
  const remember = (row) => { if (row?.moleculeId) known.set(row.moleculeId, row); return row; };
  const unreachable = (error) => ["STORAGE_UNAVAILABLE", "STORAGE_NOT_CONFIGURED"].includes(error?.code);
  const getRow = async (id) => { try { return remember(await store.get(id)); } catch (error) { if (unreachable(error) && known.has(id)) return known.get(id); throw error; } };
  const reasonOf = (error) => ({ code: error?.code ?? "STORAGE_UNAVAILABLE", message: error?.message ?? "Cloud storage is unavailable." });
  const unsaved = (reason) => ({ status: "unsaved", reason });
  const withPersistence = (record, persistence) => ({ ...record, persistence });
  const inputOf = (record, minimize) => ({ moleculeId: record.moleculeId, inputSmiles: record.inputSmiles, displayName: record.displayName, seed: record.conformer.generation.randomSeed, minimize });

  return async function localFetch(input, init = {}) {
    const method = (init.method ?? "GET").toUpperCase();
    const { pathname } = new URL(String(input), "https://molecule.invalid");
    try {
      if (method === "GET" && pathname === "/api/v1/library") return json(200, await science.listLibrary());
      const libraryItem = pathname.match(LIBRARY_ITEM);
      if (method === "GET" && libraryItem) return json(200, await science.listLibrary(libraryItem[1]));

      if (method === "POST" && pathname === "/api/v1/compare") {
        const { body, response } = parseBody(init, ["leftMoleculeId", "rightMoleculeId", "seed", "minimize"]);
        if (response) return response;
        const { leftMoleculeId: left = "ethanol", rightMoleculeId: right = "dimethyl-ether", seed = 61453, minimize = true } = body;
        const ok = (v) => typeof v === "string" && (CURATED_ID.test(v) || CUSTOM_ID.test(v));
        if (!ok(left) || !ok(right)) return invalid("UNSUPPORTED_MOLECULE", "One or both molecule IDs are not present in the curated library or saved collection.");
        // Curated ids are validated against the registry inside the worker (UNSUPPORTED_MOLECULE).
        // Unsaved molecules live in this tab only, so they are looked up first; they compare exactly like saved ones.
        const side = async (id) => (CUSTOM_ID.test(id) ? { row: drafts.get(id) ?? await getRow(id) } : { id });
        const [l, r] = [await side(left), await side(right)];
        return json(200, await science.compare({ left: l, right: r, seed, minimize }));
      }

      if (pathname === "/api/v1/user-molecules/export" && method === "GET") {
        // Inputs only, straight from storage: no computation, nothing that is not the caller's own.
        const molecules = (await rows()).map((r) => ({ smiles: r.inputSmiles, displayName: r.displayName, seed: r.seed, minimize: r.minimize, createdAt: r.createdAt }));
        return json(200, { format: "molecule-export/v1", count: molecules.length, molecules });
      }
      if (pathname === "/api/v1/user-molecules/import" && method === "POST") {
        const { body, response } = parseBody(init, ["molecules"]);
        if (response) return response;
        if (!Array.isArray(body.molecules) || body.molecules.length < 1 || body.molecules.length > IMPORT_MAX) return invalid("INVALID_REQUEST", `Provide between 1 and ${IMPORT_MAX} molecules.`);
        // 1. Validate and build every candidate with the real RDKit engine; nothing is stored yet.
        const accepted = []; const rejected = [];
        for (const [index, entry] of body.molecules.entries()) {
          if (smilesTooLong(entry?.smiles)) { rejected.push({ index, displayName: entry.displayName ?? null, error: TOO_LONG }); continue; }
          const unknown = entry && typeof entry === "object" ? Object.keys(entry).filter((k) => !["smiles", "displayName", "seed", "minimize"].includes(k)) : ["entry"];
          if (unknown.length) { rejected.push({ index, displayName: entry?.displayName ?? null, error: { code: "INVALID_REQUEST", message: "Entry contains unsupported fields." } }); continue; }
          try {
            const record = await science.buildCustom({ smiles: entry.smiles, displayName: entry.displayName, seed: entry.seed ?? 61453, minimize: entry.minimize ?? true });
            accepted.push({ index, record, input: { moleculeId: record.moleculeId, inputSmiles: record.inputSmiles, displayName: record.displayName, seed: record.conformer.generation.randomSeed, minimize: entry.minimize ?? true } });
          } catch (error) { rejected.push({ index, displayName: entry.displayName ?? null, error: { code: error.code ?? "INVALID_REQUEST", message: error.message } }); }
        }
        if (!accepted.length) return json(200, { imported: 0, rejected, molecules: [] });
        // 2. Persist the valid ones under the caller's identity, atomically when the backend supports it.
        let saved;
        if (typeof store.importMany === "function") saved = await store.importMany(accepted.map((a) => a.input));
        else {
          saved = [];
          for (const a of accepted) {
            try { saved.push(await store.save(a.input)); }
            catch (error) {
              if (!saved.length) throw error;
              rejected.push({ index: a.index, displayName: a.input.displayName, error: { code: error.code, message: error.message } });
              break;
            }
          }
        }
        const byId = new Map(saved.map((r) => [r.moleculeId, r]));
        const molecules = [];
        for (const a of accepted) { const row = byId.get(a.input.moleculeId); if (row) molecules.push(await science.summarise({ ...a.record, createdAt: row.createdAt })); }
        return json(201, { imported: molecules.length, rejected, molecules });
      }
      if (pathname === "/api/v1/user-molecules" && method === "GET") {
        const molecules = []; const unavailable = [];
        // A cloud failure must not hide the unsaved molecules or the rest of the studio: report it next to them.
        let saved = []; let storage = { status: "ok" };
        try { saved = (await rows()).map(remember); } catch (error) { storage = { status: "unavailable", ...reasonOf(error) }; }
        for (const row of saved) {
          try { molecules.push(withPersistence(await science.summarise(await science.recordForRow(row)), { status: "saved" })); }
          catch (error) { unavailable.push({ moleculeId: row.moleculeId, status: "unavailable", error: errorBody(error).error }); }
        }
        const savedIds = new Set(saved.map((r) => r.moleculeId));
        for (const draft of drafts.list()) {
          if (savedIds.has(draft.moleculeId)) { drafts.remove(draft.moleculeId); continue; }
          try { molecules.push(withPersistence(await science.summarise(await science.recordForRow(draft)), unsaved(draft.reason))); }
          catch (error) { unavailable.push({ moleculeId: draft.moleculeId, status: "unavailable", error: errorBody(error).error }); }
        }
        return json(200, { count: molecules.length, molecules, unavailable, storage });
      }
      if (pathname === "/api/v1/user-molecules" && method === "POST") {
        const { body, response } = parseBody(init, ["smiles", "displayName", "seed", "minimize"]);
        if (response) return response;
        if (smilesTooLong(body.smiles)) return invalid(TOO_LONG.code, TOO_LONG.message, { maximumCharacters: SMILES_MAX });
        // Validate and compute first (rejects bad input without touching storage), then persist the inputs only.
        const record = await science.buildCustom({ smiles: body.smiles, displayName: body.displayName, seed: body.seed ?? 61453, minimize: body.minimize ?? true });
        const input = inputOf(record, body.minimize ?? true);
        try {
          const saved = remember(await store.save(input));
          drafts.remove(record.moleculeId);
          record.createdAt = saved.createdAt;
          return json(201, { molecule: withPersistence(record, { status: "saved" }) });
        } catch (error) {
          // The molecule is valid and computed; only the cloud save failed. Keep it, clearly marked unsaved.
          const reason = reasonOf(error);
          if (!drafts.put({ ...input, createdAt: record.createdAt }, reason)) throw error;  // shelf full: report the failure as before
          return json(201, { molecule: withPersistence(record, unsaved(reason)) });
        }
      }
      const saveNow = pathname.match(CUSTOM_SAVE);
      if (saveNow && method === "POST") {
        const draft = drafts.get(saveNow[1]);
        if (!draft) return json(404, { error: { code: "USER_MOLECULE_NOT_FOUND", message: "There is no unsaved molecule with this id.", operation: "user-molecule", retryable: false } });
        const { reason: _reason, createdAt: _c, updatedAt: _u, ...input } = draft;
        try {
          const saved = remember(await store.save(input));     // the Worker/Supabase decide quotas, as for any save
          drafts.remove(draft.moleculeId);
          return json(200, { molecule: withPersistence(await science.summarise(await science.recordForRow(saved)), { status: "saved" }) });
        } catch (error) { drafts.put(draft, reasonOf(error)); return fail(error); }
      }
      const custom = pathname.match(CUSTOM_ITEM);
      if (custom && method === "GET") {
        const draft = drafts.get(custom[1]);
        if (draft) return json(200, { molecule: withPersistence(await science.recordForRow(draft), unsaved(draft.reason)) });
        return json(200, { molecule: withPersistence(await science.recordForRow(await getRow(custom[1])), { status: "saved" }) });
      }
      if (custom && method === "DELETE") {
        if (drafts.has(custom[1])) { drafts.remove(custom[1]); return json(200, { deleted: true, moleculeId: custom[1] }); }
        const gone = await store.remove(custom[1]); known.delete(custom[1]);
        return json(200, gone);
      }
      if (custom && method === "PATCH") {
        const { body, response } = parseBody(init, ["displayName"]);
        if (response) return response;
        if (typeof body.displayName !== "string" || Object.keys(body).length !== 1) return invalid("INVALID_REQUEST", "Rename requires only a displayName string.");
        const draft = drafts.get(custom[1]);
        if (draft) {
          const renamed = await science.renameRecord(await science.recordForRow(draft), body.displayName);
          drafts.rename(draft.moleculeId, renamed.displayName);
          return json(200, { molecule: withPersistence({ ...renamed, createdAt: draft.createdAt }, unsaved(draft.reason)) });
        }
        const current = await science.recordForRow(await store.get(custom[1]));   // a rename must reach the cloud, so no cached fallback
        const renamed = await science.renameRecord(current, body.displayName);
        const saved = remember(await store.rename(custom[1], renamed.displayName));
        return json(200, { molecule: withPersistence({ ...renamed, createdAt: saved.createdAt }, { status: "saved" }) });
      }
      return json(404, { error: { code: "NOT_FOUND", message: "Route not found.", operation: "http", retryable: false } });
    } catch (error) {
      return fail(error);
    }
  };
}
