import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { ORIGIN, browserFetch, freshToken, startWorker, uid } from "./harness.mjs";

let w;
before(async () => { w = await startWorker(); });
after(async () => { await w?.dispose(); });

async function api(fetchImpl, path, { method = "GET", body, csrf = true } = {}) {
  const res = await fetchImpl(path, { method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(method !== "GET" && csrf ? { "x-molecule-request": "1" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const signIn = async () => { const f = browserFetch(w.mf); assert.equal((await api(f, "/api/session", { method: "POST", body: { turnstileToken: freshToken() } })).status, 201); return f; };
const item = (n, extra = {}) => ({ moleculeId: uid(n), smiles: "CCO", displayName: `Imported ${n}`, seed: 61453, minimize: true, ...extra });

test("import: a batch is stored atomically under the caller's own identity", async () => {
  await w.reset();
  const a = await signIn(); const b = await signIn();
  const r = await api(a, "/api/user-molecules/import", { method: "POST", body: { molecules: [item(1), item(2, { seed: 7, minimize: false }), item(3)] } });
  assert.equal(r.status, 201); assert.equal(r.body.imported, 3);
  assert.equal((await api(a, "/api/user-molecules")).body.molecules.length, 3);
  assert.equal((await api(b, "/api/user-molecules")).body.molecules.length, 0, "another owner sees nothing");
  const second = (await api(a, `/api/user-molecules/${uid(2)}`)).body.molecule; assert.equal(second.seed, 7); assert.equal(second.minimize, false);
  assert.equal((await w.db.prepare("SELECT total_bytes FROM stats").first()).total_bytes, 3 * (3 + "Imported 1".length + 64));
});

test("import: needs a session, the CSRF header and valid items; nothing is written when any item is invalid", async () => {
  await w.reset();
  const anon = browserFetch(w.mf);
  assert.equal((await api(anon, "/api/user-molecules/import", { method: "POST", body: { molecules: [item(1)] } })).status, 401);
  const a = await signIn();
  assert.equal((await api(a, "/api/user-molecules/import", { method: "POST", body: { molecules: [item(1)] }, csrf: false })).status, 403);
  for (const bad of [[], Array.from({ length: 26 }, (_, i) => item(i + 1)), [item(1), item(1)], [item(1), item(2, { smiles: "" })], [item(1), { ...item(2), moleculeId: "x" }], [item(1), item(2, { seed: -9 })], "nope"]) {
    assert.equal((await api(a, "/api/user-molecules/import", { method: "POST", body: { molecules: bad } })).status, 422, JSON.stringify(bad).slice(0, 50));
  }
  assert.equal((await w.db.prepare("SELECT count(*) AS n FROM molecules").first()).n, 0);
});

test("import quotas: 25 per owner, one import per hour, existing ids roll everything back", async () => {
  await w.reset();
  const a = await signIn();
  await api(a, "/api/user-molecules", { method: "POST", body: item(50) });
  const over = await api(a, "/api/user-molecules/import", { method: "POST", body: { molecules: Array.from({ length: 25 }, (_, i) => item(i + 100)) } });
  assert.equal(over.status, 507); assert.equal(over.body.error.code, "STORAGE_LIMIT_REACHED");
  assert.equal((await api(a, "/api/user-molecules/import", { method: "POST", body: { molecules: [item(50), item(51)] } })).status, 409);
  assert.equal((await w.db.prepare("SELECT count(*) AS n FROM molecules").first()).n, 1, "the conflicting batch left nothing behind");
  assert.equal((await api(a, "/api/user-molecules/import", { method: "POST", body: { molecules: Array.from({ length: 24 }, (_, i) => item(i + 200)) } })).status, 201);
  await w.db.exec("DELETE FROM molecules WHERE molecule_id LIKE '%0000000002%';");
  const again = await api(a, "/api/user-molecules/import", { method: "POST", body: { molecules: [item(300)] } });
  assert.equal(again.status, 429); assert.equal(again.body.error.code, "RATE_LIMITED");
  await w.db.exec("UPDATE imports SET last_import_at = last_import_at - 3700000;");
  await w.db.exec("DELETE FROM molecules WHERE molecule_id = '" + uid(50) + "';");
  assert.equal((await api(a, "/api/user-molecules/import", { method: "POST", body: { molecules: [item(300)] } })).status, 201, "allowed again after an hour");
});

test("import: concurrent imports from one owner admit exactly one", async () => {
  await w.reset();
  const a = await signIn();
  const results = await Promise.all(Array.from({ length: 6 }, (_, k) => api(a, "/api/user-molecules/import", { method: "POST", body: { molecules: [item(k * 10 + 1), item(k * 10 + 2)] } })));
  assert.equal(results.filter((r) => r.status === 201).length, 1, results.map((r) => r.status).join());
  assert.equal((await w.db.prepare("SELECT count(*) AS n FROM molecules").first()).n, 2);
});

test("import: project-wide hourly ceiling", async () => {
  await w.reset();
  await w.db.exec("INSERT INTO owners VALUES ('fillerowner00000000000', 1);");
  const ins = w.db.prepare("INSERT INTO molecules VALUES ('fillerowner00000000000', ?1, 'C', 'x', 1, 1, ?2, ?2)");
  await w.db.batch(Array.from({ length: 290 }, (_, i) => ins.bind(uid(9000 + i), Date.now())));
  const a = await signIn();
  const r = await api(a, "/api/user-molecules/import", { method: "POST", body: { molecules: Array.from({ length: 11 }, (_, i) => item(i + 1)) } });
  assert.equal(r.status, 429);
});

test("session restoration: the cookie alone restores identity; a lost cookie yields 401 and the data stays owned", async () => {
  await w.reset();
  const a = await signIn();
  await api(a, "/api/user-molecules", { method: "POST", body: item(1) });
  const token = [...a.jar][0][1];
  const restored = browserFetch(w.mf); restored.jar.set("__Host-molecule_session", token);
  assert.equal((await api(restored, "/api/session")).body.authenticated, true);
  assert.equal((await api(restored, "/api/user-molecules")).body.molecules.length, 1);
  const stranger = browserFetch(w.mf);
  assert.equal((await api(stranger, "/api/session")).body.authenticated, false);
  // Reading needs no identity (an empty collection); anything that touches a record does.
  assert.deepEqual((await api(stranger, "/api/user-molecules")).body.molecules, []);
  assert.equal((await api(stranger, `/api/user-molecules/${uid(1)}`)).status, 401);
  void ORIGIN;
});
