// Full stack in Node: real RDKit WebAssembly engine -> local-api (the page's /api/v1 layer) -> Worker store -> the real
// Worker in workerd -> disposable D1, with a browser-like cookie jar. Turnstile verification is stubbed (never contacted).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import initMoleculeWasm from "../src/science/rdkit/molecule_wasm.js";
import { REGISTRY } from "../src/science/registry-data.mjs";
import { createScienceService } from "../src/science/service.mjs";
import { createLocalApi } from "../src/science/local-api.mjs";
import { createDraftStore } from "../src/science/drafts.mjs";
import { createWorkerStore } from "../src/science/worker-store.mjs";
import { ScienceError } from "../src/science/engine.mjs";
import { browserFetch, freshToken, startWorker } from "../../worker/test/harness.mjs";
import { createCustomMolecule, deleteCustomMolecule, loadCustomCollection, updateCustomName } from "../custom-core.mjs";
import { loadLibrary } from "../library-core.mjs";
import { createComparisonClient } from "../renderer-core.mjs";

const ORIGIN = "https://molecule.example";
const service = createScienceService({ wasm: await initMoleculeWasm(), registry: REGISTRY });
const science = new Proxy({}, { get: (_t, op) => ["listLibrary", "buildCustom", "compare", "recordForRow", "summarise", "renameRecord"].includes(op) ? async (...a) => service[op](...a) : undefined });

let w;
before(async () => { w = await startWorker(); });
after(async () => { await w?.dispose(); });

/** A page: its own cookie jar and its own store/api, optionally sharing a jar (= a reload in the same browser). */
function page({ jar, token = async () => freshToken(), fetchImpl, draftStorage = null } = {}) {
  const f = fetchImpl ?? browserFetch(w.mf);
  if (jar) for (const [k, v] of jar) f.jar?.set(k, v);
  const calls = []; const spy = async (url, init) => { calls.push({ url: String(url), init }); return f(url, init); };
  const store = createWorkerStore({ baseUrl: ORIGIN, getTurnstileToken: token, fetchImpl: spy });
  return { api: createLocalApi({ science, store, drafts: createDraftStore({ storage: draftStorage }) }), jar: f.jar, calls, store };
}
const post = (api, path, body) => api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("create, list, compare with a curated molecule, rename, delete: the page's own validators accept every response", async () => {
  await w.reset(); w.turnstileCalls.length = 0;
  const p = page();
  assert.equal((await loadCustomCollection(p.api)).count, 0);
  assert.equal(w.turnstileCalls.length, 0, "reading never requires or creates an identity");
  const made = await createCustomMolecule(p.api, { smiles: "CCN", displayName: " Ethylamine ", seed: 7, minimize: true });
  assert.equal(made.displayName, "Ethylamine");
  assert.equal(w.turnstileCalls.length, 1, "one Turnstile verification, only when the first save needed an identity");
  const stored = await w.db.prepare("SELECT * FROM molecules").first();
  assert.equal(stored.input_smiles, "CCN"); assert.equal(stored.seed, 7);
  assert.deepEqual(Object.keys(stored).sort(), ["created_at", "display_name", "input_smiles", "minimize", "molecule_id", "owner_id", "seed", "updated_at"], "no scientific data is stored");

  const listed = await loadCustomCollection(p.api);
  assert.equal(listed.molecules[0].identity.formula, "C2H7N");
  const client = createComparisonClient(p.api); const id = client.begin();
  const cmp = await client.request(id, { left: made.moleculeId, right: "ethanol" }, { leftMoleculeId: made.moleculeId, rightMoleculeId: "ethanol" });
  assert.equal(cmp.status, "success", cmp.error?.message);
  assert.equal((await updateCustomName(p.api, made.moleculeId, "Renamed")).displayName, "Renamed");
  assert.equal((await deleteCustomMolecule(p.api, made.moleculeId)).deleted, true);
  assert.equal((await loadCustomCollection(p.api)).count, 0);
});

test("session restoration: a reload with the same cookie reuses the identity and does not run Turnstile again", async () => {
  await w.reset(); w.turnstileCalls.length = 0;
  const first = page(); await createCustomMolecule(first.api, { smiles: "CCO", displayName: "Kept" });
  const reloaded = page({ jar: first.jar, token: async () => { throw new Error("must not be asked for a token"); } });
  assert.equal((await loadCustomCollection(reloaded.api)).molecules[0].displayName, "Kept");
  await createCustomMolecule(reloaded.api, { smiles: "CCC", displayName: "Second" });
  assert.equal(w.turnstileCalls.length, 1);
  assert.equal((await w.db.prepare("SELECT count(*) AS n FROM owners").first()).n, 1);
});

test("Turnstile failure or absence: nothing reaches the cloud, the molecule is kept as UNSAVED with the reason, and the studio keeps working", async () => {
  await w.reset(); w.turnstileCalls.length = 0;
  for (const [token, expected] of [[async () => "forged", "CHALLENGE_FAILED"], [async () => { throw new ScienceError("CHALLENGE_UNAVAILABLE", "Not saved: the bot check could not be completed (could not load). Check your connection and try again.", "identity", { httpStatus: 503 }); }, "CHALLENGE_UNAVAILABLE"], [null, "CHALLENGE_UNAVAILABLE"]]) {
    const p = page({ token });
    const res = await post(p.api, "/api/v1/user-molecules", { smiles: "CCO", displayName: "Draft" });
    const body = await res.json();
    assert.equal(res.status, 201); assert.equal(body.molecule.persistence.status, "unsaved", "the computed molecule is preserved, never reported as saved");
    assert.equal(body.molecule.persistence.reason.code, expected); assert.match(body.molecule.persistence.reason.message, /^Not saved/);
    assert.equal(body.molecule.identity.formula, "C2H6O", "the computed result is returned in full");
    assert.equal((await p.api("/api/v1/library")).status, 200);
    assert.equal((await post(p.api, "/api/v1/compare", { leftMoleculeId: "ethanol", rightMoleculeId: "benzene" })).status, 200);
  }
  assert.equal((await w.db.prepare("SELECT count(*) AS n FROM molecules").first()).n, 0);
  assert.equal((await w.db.prepare("SELECT count(*) AS n FROM owners").first()).n, 0, "no identity without a valid challenge");
});

test("CSRF and origin: every write the adapter sends carries the CSRF header and a same-origin target; a forged request is refused by the Worker", async () => {
  await w.reset();
  const p = page(); await createCustomMolecule(p.api, { smiles: "CCO", displayName: "X" });
  for (const c of p.calls.filter((c) => (c.init?.method ?? "GET") !== "GET")) {
    assert.equal(c.init.headers["x-molecule-request"], "1");
    assert.equal(new URL(c.url).origin, ORIGIN);
  }
  const cookie = [...p.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  const forged = await w.mf.dispatchFetch(`${ORIGIN}/api/user-molecules`, { method: "POST", headers: { cookie, origin: "https://evil.example", "content-type": "application/json", "x-molecule-request": "1" }, body: "{}" });
  assert.equal(forged.status, 403);
  const noHeader = await w.mf.dispatchFetch(`${ORIGIN}/api/user-molecules`, { method: "POST", headers: { cookie, origin: ORIGIN, "content-type": "application/json" }, body: "{}" });
  assert.equal(noHeader.status, 403);
});

test("cross-owner: another browser cannot open, compare, rename or delete someone else's molecule", async () => {
  await w.reset();
  const a = page(); const made = await createCustomMolecule(a.api, { smiles: "CCO", displayName: "Private" });
  const b = page(); await createCustomMolecule(b.api, { smiles: "CCC", displayName: "Mine" });
  assert.equal((await b.api(`/api/v1/user-molecules/${made.moleculeId}`)).status, 404);
  assert.equal((await post(b.api, "/api/v1/compare", { leftMoleculeId: made.moleculeId, rightMoleculeId: "ethanol" })).status, 404);
  assert.equal((await b.api(`/api/v1/user-molecules/${made.moleculeId}`, { method: "DELETE" })).status, 404);
  assert.equal((await b.api(`/api/v1/user-molecules/${made.moleculeId}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ displayName: "x" }) })).status, 404);
  assert.equal((await loadCustomCollection(b.api)).molecules.every((m) => m.displayName === "Mine"), true);
  assert.equal((await loadCustomCollection(a.api)).count, 1);
});

test("quotas reach the page as clear, truthful errors (rate window, storage limit) and nothing extra is saved", async () => {
  await w.reset();
  const p = page();
  for (let i = 0; i < 5; i++) assert.equal((await post(p.api, "/api/v1/user-molecules", { smiles: "C".repeat(i + 1), displayName: `m${i}` })).status, 201);
  const limited = await post(p.api, "/api/v1/user-molecules", { smiles: "CCCCCCC", displayName: "sixth" });
  const limitedBody = (await limited.json()).molecule;
  assert.equal(limited.status, 201); assert.equal(limitedBody.persistence.status, "unsaved"); assert.equal(limitedBody.persistence.reason.code, "RATE_LIMITED");
  assert.equal((await w.db.prepare("SELECT count(*) AS n FROM molecules").first()).n, 5);
  await w.db.exec("UPDATE molecules SET created_at = created_at - 7200000;");
  const owner = (await w.db.prepare("SELECT owner_id FROM owners").first()).owner_id;
  const ins = w.db.prepare("INSERT INTO molecules VALUES (?1, ?2, 'C', 'f', 1, 1, ?3, ?3)");
  await w.db.batch(Array.from({ length: 20 }, (_, i) => ins.bind(owner, `user-00000000-0000-4000-8000-0000000001${String(i).padStart(2, "0")}`, Date.now() - 7200000)));
  const full = await post(p.api, "/api/v1/user-molecules", { smiles: "CCCCCCCC", displayName: "over" });
  assert.equal(full.status, 201); const fullBody = (await full.json()).molecule;
  assert.equal(fullBody.persistence.status, "unsaved"); assert.equal(fullBody.persistence.reason.code, "STORAGE_LIMIT_REACHED");
  assert.equal((await w.db.prepare("SELECT count(*) AS n FROM molecules WHERE display_name = 'over'").first()).n, 0, "nothing extra is stored");
});

test("Worker or D1 unavailable: cloud features report 'Not saved', all chemistry keeps working, nothing is reported as saved", async () => {
  const down = createLocalApi({ science, drafts: createDraftStore({ storage: null }), store: createWorkerStore({ baseUrl: ORIGIN, getTurnstileToken: async () => "t", fetchImpl: async () => { throw new TypeError("fetch failed"); } }) });
  assert.equal((await down("/api/v1/library")).status, 200);
  assert.equal((await post(down, "/api/v1/compare", { leftMoleculeId: "ethanol", rightMoleculeId: "dimethyl-ether" })).status, 200);
  const listed = await down("/api/v1/user-molecules"); assert.equal(listed.status, 200);
  const listBody = await listed.json(); assert.equal(listBody.storage.status, "unavailable"); assert.deepEqual(listBody.molecules, []);
  const save = await post(down, "/api/v1/user-molecules", { smiles: "CCO", displayName: "Draft" });
  const saved = (await save.json()).molecule;
  assert.equal(save.status, 201); assert.equal(saved.persistence.status, "unsaved"); assert.match(saved.persistence.reason.message, /^Not saved/);
  assert.equal(saved.identity.formula, "C2H6O", "the computed molecule is not lost");
  // D1 itself failing (e.g. the free daily quota is exhausted) surfaces from the Worker as a 503, not a crash
  await w.reset();
  const p = page(); await createCustomMolecule(p.api, { smiles: "CCO", displayName: "ok" });
  await w.db.exec("ALTER TABLE molecules RENAME TO molecules_offline;");
  try {
    const r = await post(p.api, "/api/v1/user-molecules", { smiles: "CCN", displayName: "while D1 is failing" });
    const unsaved = (await r.json()).molecule;
    assert.equal(r.status, 201); assert.equal(unsaved.persistence.status, "unsaved"); assert.equal(unsaved.persistence.reason.code, "STORAGE_UNAVAILABLE");
  } finally { await w.db.exec("ALTER TABLE molecules_offline RENAME TO molecules;"); }
});

test("import: valid molecules are validated by RDKit and stored; invalid ones are reported; quotas and ownership hold", async () => {
  await w.reset();
  const p = page();
  const res = await post(p.api, "/api/v1/user-molecules/import", { molecules: [
    { smiles: "CCO", displayName: "Ethanol" }, { smiles: "c1ccccc1", displayName: "Benzene", seed: 7, minimize: false },
    { smiles: "C[C@H](N)O", displayName: "Stereo (unsupported)" }, { smiles: "not smiles", displayName: "Broken" }, { smiles: "[Na+].[Cl-]", displayName: "Salt" },
  ] });
  const body = await res.json();
  assert.equal(res.status, 201); assert.equal(body.imported, 2);
  assert.deepEqual(body.rejected.map((r) => r.error.code).sort(), ["PARSE_ERROR", "UNSUPPORTED_DISCONNECTED", "UNSUPPORTED_STEREOCHEMISTRY"]);
  assert.deepEqual(body.molecules.map((m) => m.identity.formula).sort(), ["C2H6O", "C6H6"]);
  const rows = (await w.db.prepare("SELECT display_name, seed, minimize FROM molecules ORDER BY display_name").all()).results;
  assert.deepEqual(rows.map((r) => [r.display_name, r.seed, r.minimize]), [["Benzene", 7, 0], ["Ethanol", 61453, 1]]);
  // export round-trips the inputs; it contains only this owner's data
  const exported = await (await p.api("/api/v1/user-molecules/export")).json();
  assert.equal(exported.count, 2); assert.deepEqual(Object.keys(exported.molecules[0]).sort(), ["createdAt", "displayName", "minimize", "seed", "smiles"]);
  const other = page(); assert.equal((await (await other.api("/api/v1/user-molecules/export")).json()).count, 0);
  // a second import within the hour is refused, truthfully, and stores nothing
  const again = await post(p.api, "/api/v1/user-molecules/import", { molecules: [{ smiles: "CCC", displayName: "Propane" }] });
  assert.equal(again.status, 429); assert.equal((await w.db.prepare("SELECT count(*) AS n FROM molecules").first()).n, 2);
  // a batch that would exceed the 25-molecule limit is refused whole
  const big = page(); const many = Array.from({ length: 25 }, (_, i) => ({ smiles: "C".repeat(i + 1), displayName: `c${i}` }));
  await createCustomMolecule(big.api, { smiles: "CCO", displayName: "existing" });
  const over = await post(big.api, "/api/v1/user-molecules/import", { molecules: many });
  assert.equal(over.status, 507); assert.equal((await loadCustomCollection(big.api)).count, 1);
  // request validation
  assert.equal((await post(p.api, "/api/v1/user-molecules/import", { molecules: [] })).status, 422);
  assert.equal((await post(p.api, "/api/v1/user-molecules/import", { molecules: [{ smiles: "C", displayName: "x", conformer: {} }] })).status, 200, "unsupported fields reject that entry, not the batch");
});

test("import never touches another owner's data: ids are generated here and stored under the caller only", async () => {
  await w.reset();
  const a = page(); const b = page();
  await post(a.api, "/api/v1/user-molecules/import", { molecules: [{ smiles: "CCO", displayName: "A's" }] });
  const imported = await post(b.api, "/api/v1/user-molecules/import", { molecules: [{ smiles: "CCO", displayName: "B's" }] });
  assert.equal(imported.status, 201);
  assert.equal((await loadCustomCollection(a.api)).molecules[0].displayName, "A's");
  assert.equal((await loadCustomCollection(b.api)).molecules[0].displayName, "B's");
});

test("import enforces the 512-character SMILES cap per entry and still imports the valid ones", async () => {
  await w.reset();
  const p = page();
  const res = await post(p.api, "/api/v1/user-molecules/import", { molecules: [{ smiles: "C".repeat(513), displayName: "too long" }, { smiles: "CCC", displayName: "Propane" }] });
  const body = await res.json();
  assert.equal(res.status, 201); assert.equal(body.imported, 1);
  assert.equal(body.rejected[0].error.code, "SMILES_TOO_LONG"); assert.match(body.rejected[0].error.message, /512/);
  assert.equal((await w.db.prepare("SELECT count(*) AS n FROM molecules").first()).n, 1);
});
