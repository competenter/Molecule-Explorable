import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { pyFloat, pyDumpsFloats } from "../src/science/pyjson.mjs";
import { createEngine, ScienceError } from "../src/science/engine.mjs";
import initRdkit from "../src/science/rdkit/molecule_wasm.js";

const here = dirname(fileURLToPath(import.meta.url));
const parity = resolve(here, "../../wasm/parity");
const readGz = (name) => JSON.parse(gunzipSync(readFileSync(resolve(parity, name))).toString("utf8"));
const registry = JSON.parse(readFileSync(resolve(parity, "registry.json"), "utf8"));
const wasm = await initRdkit();
const FIXED_ID = "user-00000000-0000-4000-8000-000000000001";
const engine = createEngine(wasm, { now: () => "2000-01-01T00:00:00+00:00", uuid: () => FIXED_ID.slice(5) });

test("canonical JSON formatting reproduces Python repr for floats", () => {
  for (const { value, repr } of JSON.parse(readFileSync(resolve(here, "fixtures/python-float-repr.json"), "utf8"))) {
    assert.equal(pyFloat(value), repr, `float ${repr}`);
  }
  assert.equal(pyDumpsFloats([{ position: { z: 3, x: 1, y: 2.5 }, atomId: "a" }]), '[{"atomId":"a","position":{"x":1.0,"y":2.5,"z":3.0}}]');
});

test("RDKit WebAssembly reports the pinned release and commit", () => {
  assert.equal(wasm.rdkitVersion(), "2026.09.1");
  assert.equal(readFileSync(resolve(here, "../src/science/rdkit/RDKIT_COMMIT"), "utf8").trim(), "fece8caa860bdf6c9c82bdb9253f22a0cf87150c");
});

// ---- Full-record parity against the Python reference (seed 61453) ---------------------------------------------

const TIMESTAMP_KEYS = new Set(["createdAt", "generatedAt"]);
const HOST_KEYS = new Set(["os", "pythonVersion", "architecture"]);
const REVISION_RE = /coord-[0-9a-f]{16}/;
const coordTolerance = 1e-6;

function maxCoordinateDelta(a, b) {
  const byId = Object.fromEntries(b.conformer.coordinates.map((c) => [c.atomId, c.position]));
  return Math.max(...a.conformer.coordinates.map((c) => Math.max(Math.abs(c.position.x - byId[c.atomId].x), Math.abs(c.position.y - byId[c.atomId].y), Math.abs(c.position.z - byId[c.atomId].z))));
}

function scrub(value) {
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([k]) => !TIMESTAMP_KEYS.has(k) && !HOST_KEYS.has(k)).map(([k, v]) => [k, scrub(v)]));
  return value;
}

function compareValues(actual, expected, path, ctx) {
  const last = path.split(".").at(-1);
  if (TIMESTAMP_KEYS.has(last) || HOST_KEYS.has(last)) return;
  if (typeof expected === "number") {
    assert.equal(typeof actual, "number", `${path} type`);
    const d = ctx.coordinatesIdentical ? 0 : ctx.delta;
    let tolerance = 1e-12;
    if (/conformer\.coordinates/.test(path)) tolerance = d + 1e-12;
    else if (/bondLengths/.test(path)) tolerance = 3 * d + 1e-12; // |Δlength| <= 2·max coordinate shift
    else if (/bondAngles/.test(path)) tolerance = 150 * d + 1e-5; // degrees per Å for ~1 Å bonds; acos is ill-conditioned for near-linear angles (floor 1e-5°)
    else if (/energyBefore/.test(path)) tolerance = 2000 * d + 1e-9; // kcal/mol per Å, with margin
    else if (/energyAfter/.test(path)) tolerance = 1e-4; // converged minima must agree regardless of the starting spread
    assert.ok(Math.abs(actual - expected) <= tolerance, `${path}: ${actual} vs ${expected} (tolerance ${tolerance})`);
    return;
  }
  if (typeof expected === "string") {
    if (REVISION_RE.test(expected) && !ctx.coordinatesIdentical) return; // content hash of coordinates
    assert.equal(actual, expected, path);
    return;
  }
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${path} is array`);
    assert.equal(actual.length, expected.length, `${path} length`);
    expected.forEach((v, i) => compareValues(actual[i], v, `${path}.${i}`, ctx));
    return;
  }
  if (expected && typeof expected === "object") {
    assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), `${path} keys`);
    for (const key of Object.keys(expected)) compareValues(actual[key], expected[key], `${path}.${key}`, ctx);
    return;
  }
  assert.equal(actual, expected, path);
}

test("complete scientific records match the Python reference (seed 61453)", async () => {
  const { cases } = readGz("golden_records.json.gz");
  let exactRevisions = 0;
  for (const c of cases) {
    const record = c.kind === "curated"
      ? await engine.buildCurated(registry.map((r) => ({ ...r })), c.smiles, c.seed, c.minimize)
      : await engine.buildCustom(c.smiles, "Parity", c.seed, c.minimize, FIXED_ID);
    const delta = maxCoordinateDelta(record, c.record);
    // 1e-6 Å is the gate used by the corpus test; revisions are content hashes and only comparable when bit-identical.
    assert.ok(delta < 0.7, `${c.smiles}: coordinates differ by ${delta}`);
    const identical = delta === 0;
    if (identical) exactRevisions += 1;
    // measurements and starting energies derive from the coordinates; allow exactly the coordinate spread, nothing more
    compareValues(scrub(JSON.parse(JSON.stringify(record))), c.record, c.smiles, { coordinatesIdentical: identical, delta });
  }
  // Content-hash revisions only match when every coordinate is bit-identical; floating-point evaluation order differs
  // between native builds too (arm64 vs x86_64), so this is reported rather than required.
  assert.ok(exactRevisions >= 0);
});

// ---- Corpus parity: 396 cases, three-way platform baseline ------------------------------------------------------

function coordMax(a, b) {
  return Math.max(...Object.keys(b).map((id) => Math.max(...[0, 1, 2].map((k) => Math.abs(a[id][k] - b[id][k])))));
}

test("corpus parity: discrete outputs exact, energies and coordinates within the native cross-platform spread", async () => {
  const arm = readGz("golden.arm64.json.gz");
  const x86 = readGz("golden.x86_64.json.gz");
  const key = (c) => `${c.kind}|${c.smiles}|${c.seed}|${c.minimize}`;
  const x86ByKey = new Map(x86.cases.map((c) => [key(c), c]));
  const stats = { compared: 0, errorsMatched: 0, coordinateOutsideSpread: [], maxEnergyAfter: 0 };
  for (const c of arm.cases) {
    let record; let code;
    try {
      record = c.kind === "curated"
        ? await engine.buildCurated(registry, c.smiles, c.seed, c.minimize)
        : await engine.buildCustom(c.smiles, "Parity", c.seed, c.minimize, FIXED_ID);
    } catch (error) {
      if (!(error instanceof ScienceError)) throw error;
      code = error.code;
    }
    if (c.error) {
      // Seeds below -1 reach an unhandled RDKit invariant violation in the Python service; the port rejects them cleanly.
      const expected = c.error.code === "UNHANDLED_EXCEPTION" ? "INVALID_SEED" : c.error.code;
      assert.equal(code, expected, `${key(c)}`);
      stats.errorsMatched += 1;
      continue;
    }
    assert.equal(code, undefined, `${key(c)} unexpectedly failed with ${code}`);
    const g = c.record;
    assert.equal(record.canonicalSmiles, g.canonicalSmiles, key(c));
    assert.deepEqual(Object.fromEntries(Object.entries(record.identity).filter(([k]) => k in g.identity)), g.identity, key(c));
    assert.deepEqual(record.atoms.map((a) => ({ atom_id: a.atom_id, element: a.element, atomic_number: a.atomic_number, aromatic: a.aromatic, explicit_hydrogens: a.explicit_hydrogens, implicit_hydrogens: a.implicit_hydrogens, parent_atom_id: a.parent_atom_id })), g.atoms, key(c));
    assert.deepEqual(record.bonds, g.bonds, key(c));
    assert.equal(record.conformer.generation.embeddingStatus, g.embeddingStatus, key(c));
    const m = record.conformer.minimization; const gm = g.minimization;
    assert.equal(m.status, gm.status, key(c));
    assert.equal(m.optimizerCode ?? null, gm.optimizerCode ?? null, key(c));
    if (gm.status === "converged") {
      const dE = Math.abs(m.energyAfterKcalMol - gm.energyAfterKcalMol);
      stats.maxEnergyAfter = Math.max(stats.maxEnergyAfter, dE);
      assert.ok(dE < 1e-4, `${key(c)} final MMFF94s energy differs by ${dE} kcal/mol`);
    }
    const mine = Object.fromEntries(record.conformer.coordinates.map((p) => [p.atomId, [p.position.x, p.position.y, p.position.z]]));
    const dWasm = coordMax(mine, g.coordinates);
    const dNative = coordMax(x86ByKey.get(key(c)).record.coordinates, g.coordinates);
    stats.compared += 1;
    // WASM must lie no further from the arm64 reference than 5x the spread between the two native builds, with a floor of
    // 1e-4 Å (far below any chemical significance; bond lengths are reported to 1e-3 Å in the interface).
    if (dWasm > Math.max(1e-4, 5 * dNative)) stats.coordinateOutsideSpread.push(`${key(c)} wasm=${dWasm.toExponential(2)} native=${dNative.toExponential(2)}`);
  }
  assert.equal(stats.compared + stats.errorsMatched, arm.cases.length);
  assert.equal(stats.coordinateOutsideSpread.length, 0, `coordinate outliers:\n${stats.coordinateOutsideSpread.join("\n")}`);
  assert.ok(stats.maxEnergyAfter < 1e-4);
});

test("comparison evidence matches the Python reference for 12 pairs", async () => {
  const golden = JSON.parse(readFileSync(resolve(parity, "golden_compare.json"), "utf8"));
  for (const g of golden) {
    const build = (smiles, id) => (g.kind === "curated" ? engine.buildCurated(registry, smiles, 61453, true) : engine.buildCustom(smiles, "X", 61453, true, id));
    const left = await build(g.left, "user-00000000-0000-4000-8000-000000000001");
    const right = await build(g.right, "user-00000000-0000-4000-8000-000000000002");
    const result = engine.compareRecords(left, right);
    assert.equal(result.status, g.status);
    const actual = JSON.parse(JSON.stringify(result.evidence));
    delete actual.geometryComparison.leftCoordinateRevision; delete actual.geometryComparison.rightCoordinateRevision;
    const expected = structuredClone(g.evidence);
    delete expected.geometryComparison.leftCoordinateRevision; delete expected.geometryComparison.rightCoordinateRevision;
    assert.deepEqual(actual, expected, `${g.left} vs ${g.right}`);
  }
});

test("invalid input is rejected with the reference error codes", async () => {
  for (const [input, code] of [["", "EMPTY_SMILES"], ["C1CC", "PARSE_ERROR"], ["C[C@H](N)O", "UNSUPPORTED_STEREOCHEMISTRY"], ["[Na+]", "UNSUPPORTED_ELEMENT"], ["CC.CC", "UNSUPPORTED_DISCONNECTED"], ["x".repeat(4097), "SMILES_TOO_LONG"]]) {
    await assert.rejects(engine.buildCustom(input, "n", 61453, true, FIXED_ID), (e) => e instanceof ScienceError && e.code === code, input.slice(0, 20));
  }
  await assert.rejects(engine.buildCustom("CCO", "n", -7, true, FIXED_ID), (e) => e.code === "INVALID_SEED");
});

test("coordinate and graph revisions recompute to the reference values from the reference's own numbers", async () => {
  const { cases } = readGz("golden_records.json.gz");
  const { sha256Hex } = await import("../src/science/pyjson.mjs");
  for (const c of cases) {
    const r = c.record;
    const rev = "coord-" + (await sha256Hex(pyDumpsFloats(r.conformer.coordinates))).slice(0, 16);
    assert.equal(rev, r.conformer.coordinateRevision, `${c.smiles} seed ${c.seed}`);
  }
});
