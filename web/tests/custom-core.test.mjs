import test from "node:test";
import assert from "node:assert/strict";
import { createCustomMolecule, deleteCustomMolecule, isCurrentCustomSubmission, loadCustomCollection, runCustomSubmission, updateCustomName, validateCustomCollection } from "../custom-core.mjs";

const id = "user-01234567-89ab-4cde-8fab-0123456789ab";
const record = { moleculeId: id, displayName: "Ethanol", sourceKind: "user-created", schemaVersion: "molecule-science-record/v2",
  canonicalSmiles: "CCO", identity: { formula: "C2H6O", averageMolarMass: 46.069, hydrogenBondDonors: 1, hydrogenBondAcceptors: 1, heavyAtomCount: 3, ringCount: 0, rotatableBondCount: 0 },
  atoms: [{ atom_id: `${id}:A1` }], bonds: [], conformer: { coordinates: [{ atomId: `${id}:A1`, position: { x: 0, y: 0, z: 0 } }] } };
const response = (body, ok = true) => ({ ok, status: ok ? 200 : 422, json: async () => body });

test("custom collection rejects malformed identity and scientific summary", () => {
  assert.throws(() => validateCustomCollection({ count: 1, molecules: [{ ...record, moleculeId: "ethanol" }], unavailable: [] }), /invalid record/);
  assert.throws(() => validateCustomCollection({ count: 1, molecules: [record], unavailable: [] }), /invalid record/);
});

test("custom create sends only user input and accepts a complete v2 record", async () => {
  let request;
  const created = { ...record, createdAt: "2026-10-26T00:00:00Z", validation: { status: "valid" } };
  const result = await createCustomMolecule(async (url, options) => { request = { url, options }; return response({ molecule: created }); }, { smiles: "CCO", displayName: "Ethanol" });
  assert.equal(request.url, "/api/v1/user-molecules");
  assert.deepEqual(JSON.parse(request.options.body), { smiles: "CCO", displayName: "Ethanol" });
  assert.equal(result.moleculeId, id);
  await assert.rejects(createCustomMolecule(async () => response({ molecule: { ...created, schemaVersion: undefined } }), { smiles: "CCO" }), /incomplete custom/);
});

test("saved custom collection, rename and delete verify returned record identity", async () => {
  const summary = { moleculeId: id, displayName: "Ethanol", sourceKind: "user-created", canonicalSmiles: "CCO", createdAt: "2026-10-26T00:00:00Z", identity: record.identity };
  assert.equal((await loadCustomCollection(async () => response({ count: 1, molecules: [summary], unavailable: [] }))).count, 1);
  const renamed = await updateCustomName(async (_url, opts) => response({ molecule: { ...record, displayName: "My ethanol" } }), id, "My ethanol");
  assert.equal(renamed.displayName, "My ethanol");
  assert.deepEqual(await deleteCustomMolecule(async () => response({ deleted: true, moleculeId: id }), id), { deleted: true, moleculeId: id });
});

test("service failures and unexpected client fields do not become successful molecule records", async () => {
  await assert.rejects(createCustomMolecule(async () => response({ error: { message: "Invalid SMILES", code: "PARSE_ERROR" } }, false), { smiles: "bad" }), /Invalid SMILES/);
  await assert.rejects(createCustomMolecule(async () => response({ molecule: { ...record, atoms: null } }), { smiles: "CCO" }), /incomplete custom/);
});

test("custom submission gate rejects late results after a newer submit, edit, or navigation", () => {
  const first = { requestId: 1, view: "make", draftRevision: 4 };
  const second = { requestId: 2, view: "make", draftRevision: 5 };
  assert.equal(isCurrentCustomSubmission(first, second), false);
  assert.equal(isCurrentCustomSubmission(second, second), true);
  assert.equal(isCurrentCustomSubmission(first, { ...first, draftRevision: 5 }), false);
  assert.equal(isCurrentCustomSubmission(first, { ...first, view: "comparison" }), false);
});

test("real custom request/application path keeps the newer delayed submission active", async () => {
  const pending = new Map();
  const deleted = [];
  const recordFor = (smiles, moleculeId) => ({ ...record, moleculeId, canonicalSmiles: smiles,
    atoms: [{ atom_id: `${moleculeId}:A1` }],
    conformer: { ...record.conformer, coordinates: [{ atomId: `${moleculeId}:A1`, position: { x: 0, y: 0, z: 0 } }] },
    createdAt: "2026-10-26T00:00:00Z", validation: { status: "valid" } });
  const fetchImpl = (url, options = {}) => {
    if (options.method === "DELETE") {
      const moleculeId = decodeURIComponent(url.split("/").at(-1));
      deleted.push(moleculeId);
      return Promise.resolve(response({ deleted: true, moleculeId }));
    }
    const request = JSON.parse(options.body);
    return new Promise((resolve) => pending.set(request.smiles, resolve));
  };
  let current = { requestId: 1, view: "make", draftRevision: 1 };
  const applied = [];
  const first = runCustomSubmission({ fetchImpl, request: { smiles: "CCO" }, token: { ...current }, getCurrent: () => current, apply: (molecule) => applied.push(molecule) });
  current = { requestId: 2, view: "make", draftRevision: 2 };
  const second = runCustomSubmission({ fetchImpl, request: { smiles: "CC(=O)O" }, token: { ...current }, getCurrent: () => current, apply: (molecule) => applied.push(molecule) });

  pending.get("CC(=O)O")(response({ molecule: recordFor("CC(=O)O", "user-11111111-1111-4111-8111-111111111111") }));
  assert.equal((await second).status, "applied");
  pending.get("CCO")(response({ molecule: recordFor("CCO", id) }));
  assert.equal((await first).status, "stale");
  assert.deepEqual(applied.map((molecule) => molecule.canonicalSmiles), ["CC(=O)O"]);
  assert.deepEqual(deleted, [id]);
});

test("drawing edit during a create request discards and cleans up its saved response", async () => {
  let resolveCreate;
  const deleted = [];
  const fetchImpl = (url, options = {}) => {
    if (options.method === "DELETE") {
      const moleculeId = decodeURIComponent(url.split("/").at(-1));
      deleted.push(moleculeId);
      return Promise.resolve(response({ deleted: true, moleculeId }));
    }
    return new Promise((resolve) => { resolveCreate = resolve; });
  };
  let current = { requestId: 7, view: "make", draftRevision: 10 };
  let applied = false;
  let staleMessage = false;
  const pending = runCustomSubmission({ fetchImpl, request: { smiles: "CCO" }, token: { ...current }, getCurrent: () => current,
    apply: () => { applied = true; }, onStale: () => { staleMessage = true; } });
  current = { ...current, draftRevision: 11 };
  resolveCreate(response({ molecule: { ...record, createdAt: "2026-10-26T00:00:00Z", validation: { status: "valid" } } }));
  assert.equal((await pending).status, "stale");
  assert.equal(applied, false);
  assert.equal(staleMessage, true);
  assert.deepEqual(deleted, [id]);
});

test("failed newer create reports failure without applying its response", async () => {
  const errors = [];
  const fetchImpl = async () => response({ error: { message: "Unsupported charged structure", code: "UNSUPPORTED_STRUCTURE" } }, false);
  const current = { requestId: 9, view: "make", draftRevision: 4 };
  const result = await runCustomSubmission({ fetchImpl, request: { smiles: "[NH4+]" }, token: current, getCurrent: () => current,
    apply: () => assert.fail("failed request must not update the active result"), onError: (error) => errors.push(error.message) });
  assert.equal(result.status, "error");
  assert.deepEqual(errors, ["Unsupported charged structure"]);
});

test("navigation makes an in-flight create stale and prevents result application", async () => {
  let resolveCreate;
  const fetchImpl = (url, options = {}) => {
    if (options.method === "DELETE") return Promise.resolve(response({ deleted: true, moleculeId: id }));
    return new Promise((resolve) => { resolveCreate = resolve; });
  };
  let current = { requestId: 12, view: "make", draftRevision: 3 };
  let applied = false;
  const pending = runCustomSubmission({ fetchImpl, request: { smiles: "CCO" }, token: { ...current }, getCurrent: () => current,
    apply: () => { applied = true; } });
  current = { ...current, view: "comparison" };
  resolveCreate(response({ molecule: { ...record, createdAt: "2026-10-26T00:00:00Z", validation: { status: "valid" } } }));
  assert.equal((await pending).status, "stale");
  assert.equal(applied, false);
});
