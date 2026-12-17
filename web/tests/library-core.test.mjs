import test from "node:test";
import assert from "node:assert/strict";
import { assignMolecule, buildCompareRequest, filterMolecules, libraryCategories, loadLibrary, loadMoleculeDetail, validateLibraryResponse } from "../library-core.mjs";

const molecules = [
  { moleculeId: "ethanol", displayName: "Ethanol", aliases: ["ethyl alcohol"], tags: ["alcohol", "polar"], description: "Donor-containing alcohol.", sourceKind: "curated", canonicalSmiles: "CCO", identity: { formula: "C2H6O", averageMolarMass: 46.069, hydrogenBondDonors: 1, hydrogenBondAcceptors: 1, heavyAtomCount: 3, ringCount: 0, rotatableBondCount: 0 } },
  { moleculeId: "dimethyl-ether", displayName: "Dimethyl ether", aliases: ["DME"], tags: ["ether"], description: "An ether isomer.", sourceKind: "curated", canonicalSmiles: "COC", identity: { formula: "C2H6O", averageMolarMass: 46.069, hydrogenBondDonors: 0, hydrogenBondAcceptors: 1, heavyAtomCount: 3, ringCount: 0, rotatableBondCount: 0 } },
  { moleculeId: "propanal", displayName: "Propanal", aliases: ["propionaldehyde"], tags: ["aldehyde", "carbonyl"], description: "A C3 carbonyl.", sourceKind: "curated", canonicalSmiles: "CCC=O", identity: { formula: "C3H6O", averageMolarMass: 58.08, hydrogenBondDonors: 0, hydrogenBondAcceptors: 1, heavyAtomCount: 4, ringCount: 0, rotatableBondCount: 1 } },
];
const payload = { registryVersion: 1, count: molecules.length, engine: { name: "RDKit", version: "2026.09.1" }, molecules };
const ok = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test("library validates curated IDs and required RDKit-backed card data", () => {
  assert.equal(validateLibraryResponse(payload).molecules.length, 3);
  assert.throws(() => validateLibraryResponse({ ...payload, count: 4 }), /incomplete/);
  assert.throws(() => validateLibraryResponse({ ...payload, molecules: [...molecules, molecules[0]], count: 4 }), /invalid curated/);
});

test("search is case-insensitive, partial, and covers formula, aliases, and tags", () => {
  assert.deepEqual(filterMolecules(molecules, "ETHAN").map((m) => m.moleculeId), ["ethanol"]);
  assert.deepEqual(filterMolecules(molecules, "c2h6o").map((m) => m.moleculeId), ["ethanol", "dimethyl-ether"]);
  assert.deepEqual(filterMolecules(molecules, "propion").map((m) => m.moleculeId), ["propanal"]);
  assert.deepEqual(filterMolecules(molecules, "", "carbonyl").map((m) => m.moleculeId), ["propanal"]);
  assert.deepEqual(filterMolecules(molecules, "ether", "alcohol"), []);
  assert.deepEqual(filterMolecules(molecules, "no match"), []);
  assert.deepEqual(filterMolecules(molecules, ""), molecules);
});

test("category choices come from actual registry tags", () => {
  assert.deepEqual(libraryCategories(molecules), ["alcohol", "aldehyde", "carbonyl", "ether", "polar"]);
});

test("slot assignment preserves the other selected molecule and rejects unknown IDs", () => {
  const ids = new Set(molecules.map((m) => m.moleculeId));
  const before = { left: "ethanol", right: "dimethyl-ether" };
  const after = assignMolecule(before, "left", "propanal", ids);
  assert.deepEqual(after, { left: "propanal", right: "dimethyl-ether" });
  assert.deepEqual(before, { left: "ethanol", right: "dimethyl-ether" });
  assert.throws(() => assignMolecule(after, "right", "aspirin", ids), /available collection/);
});

test("comparison request uses both current IDs and validates seed and minimization", () => {
  const ids = new Set(molecules.map((m) => m.moleculeId));
  assert.deepEqual(buildCompareRequest({ left: "ethanol", right: "propanal" }, ids, 61453, true), {
    leftMoleculeId: "ethanol", rightMoleculeId: "propanal", seed: 61453, minimize: true,
  });
  assert.deepEqual(buildCompareRequest({ left: "ethanol", right: "ethanol" }, ids, 1, false), {
    leftMoleculeId: "ethanol", rightMoleculeId: "ethanol", seed: 1, minimize: false,
  });
  assert.throws(() => buildCompareRequest({ left: "ethanol", right: "missing" }, ids, 1, true), /supported molecule/);
  assert.throws(() => buildCompareRequest({ left: "ethanol", right: "propanal" }, ids, 1.5, true), /signed 32-bit/);
});

test("library loading errors can be retried and malformed registries fail validation", async () => {
  let calls = 0;
  const fetcher = async () => ++calls === 1 ? ok({ error: { message: "temporary registry failure" } }, 503) : ok(payload);
  await assert.rejects(loadLibrary(fetcher), /temporary registry failure/);
  assert.equal((await loadLibrary(fetcher)).molecules.length, 3);
  await assert.rejects(loadLibrary(async () => ok({ molecules: [] })), /incomplete library registry/);
});

test("detail loading verifies that the server returned the requested stable ID", async () => {
  let requested;
  const fetcher = async (url) => {
    requested = url;
    return ok({ molecule: molecules[0], engine: payload.engine });
  };
  assert.equal((await loadMoleculeDetail(fetcher, "ethanol")).moleculeId, "ethanol");
  assert.equal(requested, "/api/v1/library/ethanol");
  await assert.rejects(loadMoleculeDetail(async () => ok({ molecule: molecules[0], engine: payload.engine }), "propanal"), /different molecule/);
});
