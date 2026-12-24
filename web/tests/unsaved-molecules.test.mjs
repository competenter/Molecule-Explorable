// A molecule that cannot be saved is still a computed molecule. These tests drive the full stack (real RDKit WebAssembly engine,
// the page's own validators, the real Worker + D1 in workerd) while the cloud is switched on and off, and check that unsaved work is
// preserved, labelled, comparable, savable later, and never reported as persisted.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import initMoleculeWasm from "../src/science/rdkit/molecule_wasm.js";
import { REGISTRY } from "../src/science/registry-data.mjs";
import { createScienceService } from "../src/science/service.mjs";
import { createLocalApi } from "../src/science/local-api.mjs";
import { createDraftStore, DRAFT_LIMIT } from "../src/science/drafts.mjs";
import { createWorkerStore } from "../src/science/worker-store.mjs";
import { browserFetch, freshToken, startWorker } from "../../worker/test/harness.mjs";
import { createCustomMolecule, deleteCustomMolecule, loadCustomCollection, updateCustomName } from "../custom-core.mjs";
import { createComparisonClient } from "../renderer-core.mjs";

const ORIGIN = "https://molecule.example";
const service = createScienceService({ wasm: await initMoleculeWasm(), registry: REGISTRY });
const science = new Proxy({}, { get: (_t, op) => ["listLibrary", "buildCustom", "compare", "recordForRow", "summarise", "renameRecord"].includes(op) ? async (...a) => service[op](...a) : undefined });
const memStorage = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k), raw: m }; };

let w;
before(async () => { w = await startWorker(); });
after(async () => { await w?.dispose(); });

/** One browser tab: its own cookie jar and draft shelf; `cloud.up = false` makes every Worker request fail like a dead network. */
function tab({ jar, drafts = memStorage(), token = async () => freshToken() } = {}) {
  const real = browserFetch(w.mf); if (jar) for (const [k, v] of jar) real.jar.set(k, v);
  const cloud = { up: true, requests: 0 };
  const fetchImpl = async (...a) => { cloud.requests++; if (!cloud.up) throw new TypeError("fetch failed"); return real(...a); };
  const api = createLocalApi({ science, drafts: createDraftStore({ storage: drafts }), store: createWorkerStore({ baseUrl: ORIGIN, getTurnstileToken: token, fetchImpl }) });
  return { api, cloud, jar: real.jar, drafts };
}
const compareIds = async (api, left, right) => { const c = createComparisonClient(api); const id = c.begin(); return c.request(id, { left, right }, { leftMoleculeId: left, rightMoleculeId: right }); };
const rowCount = async () => (await w.db.prepare("SELECT count(*) AS n FROM molecules").first()).n;

test("cloud down: the built molecule is kept, labelled unsaved with the reason, and listed", async () => {
  await w.reset(); const t = tab(); t.cloud.up = false;
  const a = await createCustomMolecule(t.api, { smiles: "CCN", displayName: "Ethylamine" });
  assert.equal(a.persistence.status, "unsaved"); assert.match(a.persistence.reason.message, /^Not saved/); assert.equal(a.identity.formula, "C2H7N");
  assert.ok(a.conformer.coordinates.length > 0, "3D coordinates are real and usable");
  const list = await loadCustomCollection(t.api);
  assert.equal(list.count, 1); assert.equal(list.molecules[0].persistence.status, "unsaved"); assert.equal(list.storage.status, "unavailable");
  assert.equal(await rowCount(), 0, "nothing was stored, and nothing claims it was");
});

test("unsaved molecules can be compared with curated, with saved, and with each other", async () => {
  await w.reset(); const t = tab();
  const saved = await createCustomMolecule(t.api, { smiles: "CCO", displayName: "Saved ethanol" });
  assert.equal(saved.persistence.status, "saved");
  t.cloud.up = false;
  const u1 = await createCustomMolecule(t.api, { smiles: "CCN", displayName: "Unsaved A" });
  const u2 = await createCustomMolecule(t.api, { smiles: "CCC", displayName: "Unsaved B" });
  assert.equal(u1.persistence.status, "unsaved"); assert.equal(u2.persistence.status, "unsaved");
  const pairs = [[u1.moleculeId, "ethanol"], [u1.moleculeId, u2.moleculeId], [saved.moleculeId, u1.moleculeId], [u2.moleculeId, saved.moleculeId]];
  for (const [l, r] of pairs) { const res = await compareIds(t.api, l, r); assert.equal(res.status, "success", `${l} vs ${r}: ${res.error?.message}`); }
  const mixed = await compareIds(t.api, u1.moleculeId, u2.moleculeId);
  assert.notEqual(mixed.data.left.identity.formula, mixed.data.right.identity.formula, "two different unsaved molecules, each with its own computed record");
  assert.equal((await compareIds(t.api, "ethanol", "dimethyl-ether")).status, "success", "curated comparison is unaffected");
  // cloud back up: the same comparisons still work and saved ones now come from the cloud
  t.cloud.up = true;
  assert.equal((await compareIds(t.api, saved.moleculeId, u1.moleculeId)).status, "success");
  // while it is down, a saved molecule that this tab never saw cannot be conjured up
  const stranger = tab({ jar: t.jar }); stranger.cloud.up = false;
  const res = await compareIds(stranger.api, saved.moleculeId, "ethanol");
  assert.notEqual(res.status, "success");
});

test("quota, challenge failure and rate limit also leave a usable unsaved molecule while other molecules save normally", async () => {
  await w.reset(); const t = tab({ token: async () => "forged" });
  const a = await createCustomMolecule(t.api, { smiles: "CCN", displayName: "Blocked by challenge" });
  assert.equal(a.persistence.reason.code, "CHALLENGE_FAILED");
  const good = tab(); const saved = [];
  for (let i = 0; i < 5; i++) saved.push((await createCustomMolecule(good.api, { smiles: "C".repeat(i + 1), displayName: `ok${i}` })).persistence.status);
  assert.deepEqual(saved, Array(5).fill("saved"));
  const sixth = await createCustomMolecule(good.api, { smiles: "CCCCCC", displayName: "sixth" });
  assert.equal(sixth.persistence.status, "unsaved"); assert.equal(sixth.persistence.reason.code, "RATE_LIMITED");
  assert.equal((await compareIds(good.api, sixth.moleculeId, saved.length ? (await loadCustomCollection(good.api)).molecules.find((m) => m.persistence.status === "saved").moleculeId : "ethanol")).status, "success");
  assert.equal(await rowCount(), 5);
});

test("save now: an unsaved molecule can be saved later; a failed retry keeps it", async () => {
  await w.reset(); const t = tab(); t.cloud.up = false;
  const u = await createCustomMolecule(t.api, { smiles: "CCN", displayName: "Later" });
  const trySave = () => t.api(`/api/v1/user-molecules/${u.moleculeId}/save`, { method: "POST" });
  const failed = await trySave(); assert.equal(failed.status, 503); assert.equal((await failed.json()).error.code, "STORAGE_UNAVAILABLE");
  assert.equal((await loadCustomCollection(t.api)).molecules[0].persistence.status, "unsaved", "still kept after a failed retry");
  t.cloud.up = true;
  const ok = await trySave(); assert.equal(ok.status, 200); assert.equal((await ok.json()).molecule.persistence.status, "saved");
  const list = await loadCustomCollection(t.api);
  assert.deepEqual(list.molecules.map((m) => [m.displayName, m.persistence.status]), [["Later", "saved"]]);
  assert.equal(list.storage.status, "ok"); assert.equal(await rowCount(), 1);
  assert.equal((await trySave()).status, 404, "nothing left to save");
  const fresh = tab({ jar: t.jar }); assert.equal((await loadCustomCollection(fresh.api)).molecules[0].displayName, "Later", "it is now in the cloud for this browser");
});

test("unsaved molecules survive a reload of the tab, but are private to it", async () => {
  await w.reset(); const shelf = memStorage(); const t = tab({ drafts: shelf }); t.cloud.up = false;
  const u = await createCustomMolecule(t.api, { smiles: "CCN", displayName: "Survivor" });
  assert.deepEqual(Object.keys(JSON.parse(shelf.getItem("molecule.unsaved.v1"))[0]).sort(), ["createdAt", "displayName", "inputSmiles", "minimize", "moleculeId", "reason", "seed", "updatedAt"], "only inputs are kept, never coordinates or records");
  const reloaded = tab({ drafts: shelf }); reloaded.cloud.up = false;
  assert.equal((await loadCustomCollection(reloaded.api)).molecules[0].moleculeId, u.moleculeId);
  assert.equal((await compareIds(reloaded.api, u.moleculeId, "benzene")).status, "success");
  const otherTab = tab(); assert.equal((await loadCustomCollection(otherTab.api)).count, 0);
  shelf.setItem("molecule.unsaved.v1", "{not json"); assert.equal((await loadCustomCollection(tab({ drafts: shelf }).api)).count, 0, "corrupt data is ignored");
  shelf.setItem("molecule.unsaved.v1", JSON.stringify([{ moleculeId: "../../x", inputSmiles: "C", displayName: "x", seed: 1, minimize: true, createdAt: "t" }, { ...JSON.parse(JSON.stringify({ moleculeId: u.moleculeId, inputSmiles: "<script>", displayName: "x", seed: 1, minimize: true, createdAt: "t" })) }]));
  assert.equal((await loadCustomCollection(tab({ drafts: shelf }).api)).count, 0, "tampered entries (bad id, non-SMILES text) are discarded");
});

test("rename and delete of an unsaved molecule are local; they never touch the cloud or someone else's data", async () => {
  await w.reset(); const t = tab(); const s = await createCustomMolecule(t.api, { smiles: "CCO", displayName: "Cloud" });
  t.cloud.up = false;
  const u = await createCustomMolecule(t.api, { smiles: "CCN", displayName: "Local" });
  const before = t.cloud.requests;
  assert.equal((await updateCustomName(t.api, u.moleculeId, "Renamed locally")).persistence.status, "unsaved");
  assert.equal((await loadCustomCollection(t.api)).molecules.find((m) => m.moleculeId === u.moleculeId).displayName, "Renamed locally");
  assert.equal((await deleteCustomMolecule(t.api, u.moleculeId)).deleted, true);
  assert.equal(t.cloud.requests, before + 1, "only the collection listing reached for the network; rename and delete of the draft did not");
  assert.equal((await loadCustomCollection(t.api)).molecules.some((m) => m.moleculeId === u.moleculeId), false);
  // a saved molecule cannot be renamed while the cloud is down, and the failure says so
  await assert.rejects(updateCustomName(t.api, s.moleculeId, "nope"), /Not saved|unavailable/i);
  t.cloud.up = true; assert.equal((await loadCustomCollection(t.api)).molecules[0].displayName, "Cloud");
});

test("the draft shelf is bounded; past it, the original save error is reported instead of silently dropping work", async () => {
  await w.reset(); const t = tab(); t.cloud.up = false;
  for (let i = 0; i < DRAFT_LIMIT; i++) await createCustomMolecule(t.api, { smiles: "C".repeat((i % 20) + 1), displayName: `d${i}` });
  await assert.rejects(createCustomMolecule(t.api, { smiles: "CCN", displayName: "one too many" }), /Not saved/);
  assert.equal((await loadCustomCollection(t.api)).count, DRAFT_LIMIT);
});

test("input limits still apply to unsaved work: 512-character SMILES cap and chemistry validation", async () => {
  await w.reset(); const t = tab(); t.cloud.up = false;
  await assert.rejects(createCustomMolecule(t.api, { smiles: "C".repeat(513), displayName: "long" }), /512/);
  await assert.rejects(createCustomMolecule(t.api, { smiles: "C[C@H](N)O", displayName: "stereo" }), /stereo/i);
  assert.equal((await loadCustomCollection(t.api)).count, 0, "invalid structures are never kept as unsaved");
});
