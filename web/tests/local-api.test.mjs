import assert from "node:assert/strict";
import test from "node:test";
import initMoleculeWasm from "../src/science/rdkit/molecule_wasm.js";
import { REGISTRY } from "../src/science/registry-data.mjs";
import { createScienceService } from "../src/science/service.mjs";
import { createDraftStore } from "../src/science/drafts.mjs";
import { createLocalApi } from "../src/science/local-api.mjs";
import { createSupabaseStore } from "../src/science/supabase-store.mjs";
import { ScienceError } from "../src/science/engine.mjs";
import { loadCustomCollection, createCustomMolecule, updateCustomName, deleteCustomMolecule } from "../custom-core.mjs";
import { loadLibrary, loadMoleculeDetail } from "../library-core.mjs";
import { createComparisonClient } from "../renderer-core.mjs";

const wasm = await initMoleculeWasm();
// The worker exposes only async operations; mirror that here so the same code path is exercised.
const service = createScienceService({ wasm, registry: REGISTRY });
const science = new Proxy({}, { get: (_t, op) => ["listLibrary", "buildCustom", "compare", "recordForRow", "summarise", "renameRecord"].includes(op) ? async (...a) => service[op](...a) : undefined });

function memoryStore() {
  const rows = new Map(); let n = 0;
  const limit = (code, httpStatus) => new ScienceError(code, code, "user-molecule-storage", { httpStatus });
  return {
    async list() { return [...rows.values()].sort((a, b) => a.moleculeId.localeCompare(b.moleculeId)); },
    async get(id) { if (!rows.has(id)) throw new ScienceError("USER_MOLECULE_NOT_FOUND", "not found", "user-molecule", { httpStatus: 404 }); return rows.get(id); },
    async save(r) { if (!rows.has(r.moleculeId) && rows.size >= 2) throw limit("STORAGE_LIMIT_REACHED", 507); const row = { ...r, createdAt: rows.get(r.moleculeId)?.createdAt ?? `2026-01-01T00:00:0${n++}+00:00`, updatedAt: "2026-01-02T00:00:00+00:00" }; rows.set(r.moleculeId, row); return row; },
    async rename(id, name) { const row = { ...(await this.get(id)), displayName: name }; rows.set(id, row); return row; },
    async remove(id) { await this.get(id); rows.delete(id); return { deleted: true, moleculeId: id }; },
    rows,
  };
}

test("the unchanged page validators accept the in-browser API end to end", async () => {
  const store = memoryStore();
  const api = createLocalApi({ science, drafts: createDraftStore({ storage: null }), store });

  const library = await loadLibrary(api);
  assert.equal(library.molecules.length, 10);
  const detail = await loadMoleculeDetail(api, "ethanol");
  assert.equal(detail.moleculeId, "ethanol");

  const client = createComparisonClient(api);
  const id = client.begin();
  const result = await client.request(id, { left: "ethanol", right: "dimethyl-ether" }, { leftMoleculeId: "ethanol", rightMoleculeId: "dimethyl-ether", seed: 61453, minimize: true });
  assert.equal(result.status, "success", result.error?.message);
  assert.equal(result.data.status, "complete");

  assert.equal((await loadCustomCollection(api)).count, 0);
  const created = await createCustomMolecule(api, { smiles: "CCN", displayName: "  Ethylamine ", seed: 7, minimize: true });
  assert.match(created.moleculeId, /^user-/);
  assert.equal(created.displayName, "Ethylamine");
  const stored = [...store.rows.values()][0];
  // Only inputs are persisted: nothing scientific is client- or database-authored.
  assert.deepEqual(Object.keys(stored).sort(), ["createdAt", "displayName", "inputSmiles", "minimize", "moleculeId", "seed", "updatedAt"]);
  assert.equal(stored.seed, 7);

  const listed = await loadCustomCollection(api);
  assert.equal(listed.count, 1);
  assert.equal(listed.molecules[0].identity.formula, "C2H7N");

  // a saved molecule compares against a curated one, using the stored seed/minimise
  const mixed = await (await api("/api/v1/compare", { method: "POST", body: JSON.stringify({ leftMoleculeId: created.moleculeId, rightMoleculeId: "ethanol" }) })).json();
  assert.equal(mixed.left.moleculeId, created.moleculeId);

  const renamed = await updateCustomName(api, created.moleculeId, "Renamed");
  assert.equal(renamed.displayName, "Renamed");
  assert.equal((await loadCustomCollection(api)).molecules[0].displayName, "Renamed");

  assert.equal((await deleteCustomMolecule(api, created.moleculeId)).deleted, true);
  assert.equal((await loadCustomCollection(api)).count, 0);
});

test("request validation matches the reference service", async () => {
  const api = createLocalApi({ science, drafts: createDraftStore({ storage: null }), store: memoryStore() });
  const post = async (path, body, method = "POST") => api(path, { method, body: typeof body === "string" ? body : JSON.stringify(body) });
  // client-authored scientific fields are rejected, not trusted
  let r = await post("/api/v1/user-molecules", { smiles: "CCO", displayName: "x", conformer: { coordinates: [] } });
  assert.equal(r.status, 422); assert.equal((await r.json()).error.code, "INVALID_REQUEST");
  r = await post("/api/v1/user-molecules", "not json"); assert.equal(r.status, 400);
  r = await post("/api/v1/user-molecules", { smiles: "C[C@H](N)O", displayName: "x" }); assert.equal((await r.json()).error.code, "UNSUPPORTED_STEREOCHEMISTRY");
  r = await post("/api/v1/user-molecules", { smiles: "[Na+].[Cl-]", displayName: "x" }); assert.equal((await r.json()).error.code, "UNSUPPORTED_DISCONNECTED");
  r = await post("/api/v1/user-molecules", { smiles: "C".repeat(40), displayName: "x" }); assert.equal((await r.json()).error.code, "GRAPH_SIZE_UNSUPPORTED");
  r = await post("/api/v1/compare", { leftMoleculeId: "nope", rightMoleculeId: "ethanol" }); assert.equal(r.status, 422); assert.equal((await r.json()).error.code, "UNSUPPORTED_MOLECULE");
  r = await post("/api/v1/compare", { leftMoleculeId: "../etc", rightMoleculeId: "ethanol" }); assert.equal(r.status, 422);
  r = await post("/api/v1/compare", { leftMoleculeId: "ethanol", rightMoleculeId: "butane", seed: -7 }); assert.equal((await r.json()).error.code, "INVALID_SEED");
  r = await post("/api/v1/compare", { leftMoleculeId: "ethanol", rightMoleculeId: "butane", minimize: "yes" }); assert.equal(r.status, 422);
  r = await post("/api/v1/user-molecules/user-00000000-0000-4000-8000-000000000001", { displayName: "x" }, "PATCH"); assert.equal(r.status, 404);
  r = await api("/api/v1/nothing"); assert.equal(r.status, 404);
});

test("storage failures never take the chemistry down", async () => {
  const failing = { async list() { throw new ScienceError("STORAGE_UNAVAILABLE", "down", "user-molecule-storage", { httpStatus: 503 }); }, async get() { throw new ScienceError("STORAGE_UNAVAILABLE", "down", "user-molecule-storage", { httpStatus: 503 }); } };
  const api = createLocalApi({ science, drafts: createDraftStore({ storage: null }), store: failing });
  const listed = await api("/api/v1/user-molecules"); assert.equal(listed.status, 200); assert.equal((await listed.json()).storage.status, "unavailable");
  assert.equal((await api("/api/v1/library")).status, 200);
  assert.equal((await api("/api/v1/compare", { method: "POST", body: JSON.stringify({ leftMoleculeId: "ethanol", rightMoleculeId: "butane" }) })).status, 200);
});

test("Supabase store: anonymous sign-in, publishable key only, RPC mapping and error translation", async () => {
  const calls = [];
  const rowsOut = [{ molecule_id: "user-00000000-0000-4000-8000-000000000001", input_smiles: "CCO", display_name: "E", seed: 1, minimize: true, created_at: "c", updated_at: "u" }];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const respond = (status, body) => new Response(JSON.stringify(body), { status });
    if (url.endsWith("/auth/v1/signup")) return respond(200, { access_token: "jwt-1", refresh_token: "r-1", expires_in: 3600 });
    if (url.includes("/rest/v1/rpc/save_user_molecule")) return respond(400, { code: "P0001", message: "STORAGE_LIMIT_REACHED" });
    if (url.includes("/rest/v1/rpc/delete_user_molecule")) return respond(200, true);
    if (url.includes("/rest/v1/user_molecules")) return respond(200, rowsOut);
    return respond(404, {});
  };
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  const store = createSupabaseStore({ url: "https://abcdefgh.supabase.co", publishableKey: "sb_publishable_" + "x".repeat(20), fetchImpl, storage, now: () => 1000 });
  assert.equal((await store.list())[0].inputSmiles, "CCO");
  await assert.rejects(store.save({ moleculeId: "user-00000000-0000-4000-8000-000000000001", inputSmiles: "C", displayName: "x", seed: 1, minimize: true }), (e) => e.code === "STORAGE_LIMIT_REACHED" && e.httpStatus === 507);
  assert.deepEqual(await store.remove("user-00000000-0000-4000-8000-000000000001"), { deleted: true, moleculeId: "user-00000000-0000-4000-8000-000000000001" });
  // one anonymous sign-up, then the session is reused
  assert.equal(calls.filter((c) => c.url.endsWith("/auth/v1/signup")).length, 1);
  for (const c of calls) {
    assert.equal(c.init.headers.apikey.startsWith("sb_publishable_"), true);
    if (!c.url.includes("/auth/v1/")) assert.equal(c.init.headers.Authorization, "Bearer jwt-1");
    assert.equal(c.url.startsWith("https://abcdefgh.supabase.co/"), true);
  }
  // an unconfigured deployment degrades to a clean 503 rather than a crash
  const none = createSupabaseStore({});
  await assert.rejects(none.list(), (e) => e.code === "STORAGE_NOT_CONFIGURED");
  // network failure is reported as temporarily unavailable
  const offline = createSupabaseStore({ url: "https://abcdefgh.supabase.co", publishableKey: "sb_publishable_" + "x".repeat(20), fetchImpl: async () => { throw new TypeError("fetch failed"); }, storage });
  await assert.rejects(offline.list(), (e) => e.code === "STORAGE_UNAVAILABLE");
});
