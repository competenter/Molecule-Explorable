// Hardening: stale-owner cleanup, edit limits, Turnstile checks, secret validation, missing owner rows, malformed input.
// Real Worker in workerd with a disposable in-memory D1; Turnstile's siteverify is stubbed (see harness.mjs).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { ORIGIN, SECRETS, browserFetch, freshToken, startWorker, uid } from "./harness.mjs";
import { LIMITS } from "../src/index.mjs";
import { COOKIE, issue } from "../src/session.mjs";

let w;
before(async () => { w = await startWorker(); });
after(async () => { await w?.dispose(); });

const J = { "content-type": "application/json", "x-molecule-request": "1" };
const api = async (f, path, { method = "GET", body, headers = {} } = {}) => { const r = await f(`${ORIGIN}${path}`, { method, headers: { ...(body !== undefined ? J : { "x-molecule-request": "1" }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null), res: r }; };
const mol = (n, extra = {}) => ({ moleculeId: uid(n), smiles: "CCO", displayName: `Mol ${n}`, seed: 61453, minimize: true, ...extra });
async function signIn(token = freshToken()) { const f = browserFetch(w.mf); const r = await api(f, "/api/session", { method: "POST", body: token === null ? {} : { turnstileToken: token } }); return { f, r }; }
const ownerOf = async () => (await w.db.prepare("SELECT owner_id FROM owners ORDER BY created_at DESC").first()).owner_id;
const count = async (t) => (await w.db.prepare(`SELECT count(*) AS n FROM ${t}`).first()).n;

test("reading needs no identity; malformed or hostile ids are 404, never 5xx", async () => {
  await w.reset();
  const anon = browserFetch(w.mf);
  const list = await api(anon, "/api/user-molecules");
  assert.equal(list.status, 200); assert.deepEqual(list.body.molecules, []);
  assert.equal(await count("owners"), 0, "reading creates nothing");
  for (const id of ["%E0%A4%A", "%", "%ZZ", "..%2F..", encodeURIComponent("x' OR 1=1 --"), "user-" + "0".repeat(300)]) {
    assert.equal((await api(anon, `/api/user-molecules/${id}`)).status, 404, id);
  }
  const { f } = await signIn();
  for (const id of ["%E0%A4%A", "%", "%ZZ"]) { assert.equal((await api(f, `/api/user-molecules/${id}`)).status, 404, id); assert.equal((await api(f, `/api/user-molecules/${id}`, { method: "DELETE" })).status, 404, id); }
  assert.equal((await api(anon, `/api/user-molecules/${uid(1)}`)).status, 401, "a well-formed id still needs an identity");
  assert.equal((await api(anon, "/api/user-molecules", { method: "POST", body: mol(1) })).status, 401);
});

test("SMILES input is capped at 512 characters and restricted to the SMILES alphabet", async () => {
  await w.reset();
  const { f } = await signIn();
  assert.equal(LIMITS.smilesMax, 512);
  assert.equal((await api(f, "/api/user-molecules", { method: "POST", body: mol(1, { smiles: "C".repeat(512) }) })).status, 201);
  for (const smiles of ["C".repeat(513), "C".repeat(4096), "CC O", "<script>", "C;DROP", "C'C", "CC\n", "é", ""]) {
    assert.equal((await api(f, "/api/user-molecules", { method: "POST", body: mol(2, { smiles }) })).status, 422, JSON.stringify(smiles).slice(0, 30));
  }
  assert.equal((await api(f, "/api/user-molecules", { method: "POST", body: mol(3, { smiles: "C[N+](C)(C)C.[Cl-]" }) })).status, 201);
  assert.equal((await api(f, "/api/user-molecules/import", { method: "POST", body: { molecules: [mol(4, { smiles: "C".repeat(513) })] } })).status, 422);
  assert.equal(await count("molecules"), 2);
  await assert.rejects(w.db.exec(`INSERT INTO molecules VALUES ('${(await ownerOf())}', '${uid(9)}', '${"C".repeat(513)}', 'n', 1, 1, 1, 1);`), "the database CHECK refuses it even if the Worker did not");
});

test("Turnstile: success, wrong action, wrong hostname, stale timestamp, expired, reused and missing tokens", async () => {
  await w.reset();
  const refused = async (token, why) => { const { r } = await signIn(token); assert.equal(r.status, 403, why); assert.equal(r.body.error.code, "CHALLENGE_FAILED", why); assert.ok(!r.res.headers.get("set-cookie"), `${why}: no cookie`); };
  await refused("wrong-action", "action must be molecule-session");
  await refused("wrong-host", "hostname must be this site");
  await refused("stale-ts", "challenge older than five minutes");
  await refused("expired:1", "siteverify says timeout-or-duplicate");
  await refused("nonsense", "invalid token");
  await refused(null, "missing token");
  await refused("x".repeat(3000), "oversized token");
  assert.equal(await count("owners"), 0);
  assert.equal((await signIn("once:A")).r.status, 201);
  await refused("once:A", "Cloudflare reports a reused token as a duplicate");
  // Defence in depth: even if siteverify were lenient, a token the Worker has already accepted cannot create a second workspace.
  assert.equal((await signIn("valid-token-replay")).r.status, 201);
  await refused("valid-token-replay", "the Worker remembers accepted tokens");
  assert.equal(await count("owners"), 2);
  assert.equal(await count("turnstile_used"), 2, "only accepted tokens are remembered, and only as hashes");
  assert.ok(!JSON.stringify((await w.db.prepare("SELECT * FROM turnstile_used").all()).results).includes("valid-token"));
});

test("session secret: shorter than 32 bytes or missing fails closed; rotation keeps working; short retired key is ignored", async () => {
  for (const [label, secrets] of [["31 bytes", { ...SECRETS, SESSION_SECRET: "s".repeat(31) }], ["missing", { TURNSTILE_SECRET: "t".repeat(40) }], ["empty", { ...SECRETS, SESSION_SECRET: "" }]]) {
    const m = await startWorker({ secrets });
    try {
      const f = browserFetch(m.mf);
      const r = await api(f, "/api/session", { method: "POST", body: { turnstileToken: freshToken() } });
      assert.equal(r.status, 503, label); assert.equal(r.body.error.code, "SERVER_MISCONFIGURED", label);
      assert.ok(!r.res.headers.get("set-cookie") && !JSON.stringify(r.body).includes("SESSION"), label);
      assert.equal((await api(f, "/api/user-molecules")).status, 503, label);
      assert.equal((await m.mf.dispatchFetch(`${ORIGIN}/not-an-api-path`)).status, 404, "static serving is unaffected by the API configuration");
    } finally { await m.dispose(); }
  }
  // exactly 32 bytes is accepted; multi-byte characters count as bytes
  const ok = await startWorker({ secrets: { ...SECRETS, SESSION_SECRET: "é".repeat(16) } });
  try { assert.equal((await api(browserFetch(ok.mf), "/api/session", { method: "POST", body: { turnstileToken: freshToken() } })).status, 201); } finally { await ok.dispose(); }
  // rotation: a cookie signed by the previous key still works and is re-issued under the current one; a short previous key is never trusted
  await w.reset();
  const { f } = await signIn(); const owner = await ownerOf(); const now = Math.floor(Date.now() / 1000);
  const prev = await issue(SECRETS.SESSION_SECRET_PREVIOUS, owner, now);
  const viaPrev = await w.mf.dispatchFetch(`${ORIGIN}/api/session`, { headers: { cookie: `${COOKIE}=${prev}` } });
  assert.equal((await viaPrev.json()).authenticated, true); assert.match(viaPrev.headers.get("set-cookie"), /^__Host-molecule_session=v1\./);
  const shortKey = "k".repeat(16); const m2 = await startWorker({ secrets: { ...SECRETS, SESSION_SECRET_PREVIOUS: shortKey } });
  try { const forged = await issue(shortKey, "AAAAAAAAAAAAAAAAAAAAAA", now); assert.equal((await (await m2.mf.dispatchFetch(`${ORIGIN}/api/session`, { headers: { cookie: `${COOKIE}=${forged}` } })).json()).authenticated, false); } finally { await m2.dispose(); }
  void f;
});

test("malformed cookies and tokens are simply 'no session', never an error", async () => {
  await w.reset();
  const { f } = await signIn(); const good = [...f.jar.get(COOKIE) ? [f.jar.get(COOKIE)] : []][0];
  const bad = ["", "v1", "v1....", "v1.AAAAAAAAAAAAAAAAAAAAAA.99999999999.!!!!", `${good}.extra`, good.slice(0, -1), "é".repeat(50), "A".repeat(5000), "v1.AAAAAAAAAAAAAAAAAAAAAA.1e99.AAAA", "v1.AAAAAAAAAAAAAAAAAAAAAA.-1.AAAA", "%00%ff"];
  for (const c of bad) {
    for (const cookie of [`${COOKIE}=${c}`, `junk; ${COOKIE}=${c}; other=1`, `${COOKIE}=${c}; ${COOKIE}=${good}`]) {
      const r = await w.mf.dispatchFetch(`${ORIGIN}/api/session`, { headers: { cookie } });
      assert.equal(r.status, 200, c.slice(0, 20)); await r.json();
    }
  }
  const dup = await w.mf.dispatchFetch(`${ORIGIN}/api/session`, { headers: { cookie: `${COOKIE}=${"x".repeat(10)}; ${COOKIE}=${good}` } });
  assert.equal((await dup.json()).authenticated, false, "the first cookie of that name is the one that counts (no smuggling a valid second one)");
});

test("renewal: an old cookie is re-issued and the owner's last-seen time is touched, at most monthly", async () => {
  await w.reset();
  const { f } = await signIn(); const owner = await ownerOf(); const now = Math.floor(Date.now() / 1000);
  const fresh = await w.mf.dispatchFetch(`${ORIGIN}/api/session`, { headers: { cookie: `${COOKIE}=${f.jar.get(COOKIE)}` } });
  assert.equal(fresh.headers.get("set-cookie"), null, "a fresh cookie is not re-issued on every request");
  assert.equal(await count("owner_activity"), 0);
  const aged = await issue(SECRETS.SESSION_SECRET, owner, now - 40 * 86400);
  const renewed = await w.mf.dispatchFetch(`${ORIGIN}/api/session`, { headers: { cookie: `${COOKIE}=${aged}` } });
  assert.match(renewed.headers.get("set-cookie"), /Max-Age=34560000; Path=\/; Secure; HttpOnly; SameSite=Strict/);
  assert.ok((await w.db.prepare("SELECT last_seen FROM owner_activity WHERE owner_id = ?").bind(owner).first()).last_seen > Date.now() - 60_000);
});

test("per-owner edit limit: renames, re-saves and deletes are counted; the window resets; creation limits are unaffected", async () => {
  await w.reset();
  const { f } = await signIn();
  assert.equal((await api(f, "/api/user-molecules", { method: "POST", body: mol(1) })).status, 201);
  const owner = await ownerOf();
  const codes = []; for (let i = 0; i < LIMITS.mutationsPerOwnerWindow + 5; i++) codes.push((await api(f, `/api/user-molecules/${uid(1)}`, { method: "PATCH", body: { displayName: `n${i}` } })).status);
  assert.equal(codes.filter((c) => c === 200).length, LIMITS.mutationsPerOwnerWindow);
  assert.deepEqual([...new Set(codes.slice(LIMITS.mutationsPerOwnerWindow))], [429]);
  assert.equal((await api(f, "/api/user-molecules", { method: "POST", body: mol(1, { displayName: "resave" }) })).status, 429, "re-saving an existing id is an edit too");
  assert.equal((await api(f, `/api/user-molecules/${uid(1)}`, { method: "DELETE" })).status, 429);
  assert.equal((await api(f, `/api/user-molecules/${uid(1)}`)).status, 200, "reads are never limited by it");
  assert.equal((await api(f, "/api/user-molecules", { method: "POST", body: mol(2) })).status, 201, "new molecules follow their own limit");
  const loser = (await api(f, "/api/user-molecules")).body.molecules.find((m) => m.moleculeId === uid(1));
  assert.equal(loser.displayName, `n${LIMITS.mutationsPerOwnerWindow - 1}`, "a limited edit changes nothing");
  await w.db.prepare("UPDATE owner_limits SET window_start = window_start - ? WHERE owner_id = ?").bind(LIMITS.mutationWindowMs + 1, owner).run();
  assert.equal((await api(f, `/api/user-molecules/${uid(1)}`, { method: "PATCH", body: { displayName: "after window" } })).status, 200);
  // another owner has an independent budget
  const other = await signIn(); await api(other.f, "/api/user-molecules", { method: "POST", body: mol(3) });
  assert.equal((await api(other.f, `/api/user-molecules/${uid(3)}`, { method: "PATCH", body: { displayName: "ok" } })).status, 200);
  // concurrent edits cannot overshoot
  await w.db.exec("DELETE FROM owner_limits;");
  const burst = await Promise.all(Array.from({ length: 90 }, (_, i) => api(f, `/api/user-molecules/${uid(1)}`, { method: "PATCH", body: { displayName: `b${i}` } })));
  assert.equal(burst.filter((r) => r.status === 200).length, LIMITS.mutationsPerOwnerWindow);
});

test("an edit cannot push the project past its storage ceiling", async () => {
  await w.reset();
  const { f } = await signIn();
  await api(f, "/api/user-molecules", { method: "POST", body: mol(1, { smiles: "C" }) });
  await w.db.prepare("UPDATE stats SET total_bytes = ? WHERE id = 1").bind(LIMITS.totalBytes - 10).run();
  assert.equal((await api(f, "/api/user-molecules", { method: "POST", body: mol(1, { smiles: "C".repeat(400) }) })).status, 429);
  assert.equal((await api(f, `/api/user-molecules/${uid(1)}`)).body.molecule.inputSmiles, "C");
  assert.equal((await api(f, "/api/user-molecules", { method: "POST", body: mol(1, { smiles: "CC" }) })).status, 200, "a change that fits is still allowed");
});

test("a missing owner row (restored database, retention cleanup) is recovered gracefully", async () => {
  await w.reset();
  const { f } = await signIn(); const owner = await ownerOf();
  await api(f, "/api/user-molecules", { method: "POST", body: mol(1) });
  await w.db.prepare("DELETE FROM owners WHERE owner_id = ?").bind(owner).run();   // simulates restoring a backup taken before sign-up
  assert.equal((await api(f, "/api/session")).body.authenticated, true);
  const list = await api(f, "/api/user-molecules"); assert.equal(list.status, 200); assert.deepEqual(list.body.molecules, []);
  assert.equal((await api(f, `/api/user-molecules/${uid(1)}`)).status, 404);
  assert.equal((await api(f, `/api/user-molecules/${uid(1)}`, { method: "PATCH", body: { displayName: "x" } })).status, 404);
  assert.equal((await api(f, `/api/user-molecules/${uid(1)}`, { method: "DELETE" })).status, 404);
  const saved = await api(f, "/api/user-molecules", { method: "POST", body: mol(2) });
  assert.equal(saved.status, 201, "saving works again: the owner row is recreated for a validly signed identity");
  assert.equal((await w.db.prepare("SELECT count(*) AS n FROM molecules WHERE owner_id = ?").bind(owner).first()).n, 1);
  // and an import
  await w.db.prepare("DELETE FROM owners WHERE owner_id = ?").bind(owner).run();
  assert.equal((await api(f, "/api/user-molecules/import", { method: "POST", body: { molecules: [mol(3)] } })).status, 201);
});

test("stale-owner cleanup removes only owners idle past retention and never an active owner or recent molecule", async () => {
  await w.reset();
  const NOW = Date.now(); const OLD = NOW - LIMITS.retentionMs - 40 * 86400_000; const RECENT = NOW - 10 * 86400_000;
  const o = (n) => `owner${String(n).padStart(17, "0")}`.slice(0, 22).padEnd(22, "x");
  const owners = { idle: o(1), editedRecently: o(2), seenRecently: o(3), importedRecently: o(4), newOwner: o(5), limiterRecent: o(6), idleNoMolecules: o(7) };
  for (const [k, id] of Object.entries(owners)) await w.db.prepare("INSERT INTO owners VALUES (?, ?)").bind(id, k === "newOwner" ? RECENT : OLD).run();
  const put = (owner, n, updated) => w.db.prepare("INSERT INTO molecules VALUES (?, ?, 'CCO', 'm', 1, 1, ?, ?)").bind(owner, uid(n), OLD, updated).run();
  await put(owners.idle, 1, OLD); await put(owners.idle, 2, OLD);
  await put(owners.editedRecently, 3, RECENT); await put(owners.editedRecently, 4, OLD);   // one recent edit protects the owner's whole collection
  await put(owners.seenRecently, 5, OLD); await put(owners.importedRecently, 6, OLD); await put(owners.newOwner, 7, RECENT); await put(owners.limiterRecent, 8, OLD);
  await w.db.prepare("INSERT INTO owner_activity VALUES (?, ?)").bind(owners.seenRecently, RECENT).run();
  await w.db.prepare("INSERT INTO imports VALUES (?, ?)").bind(owners.importedRecently, RECENT).run();
  await w.db.prepare("INSERT INTO owner_limits VALUES (?, ?, 3)").bind(owners.limiterRecent, RECENT).run();
  await w.db.prepare("INSERT INTO turnstile_used VALUES ('old', ?), ('new', ?)").bind(NOW - 7200_000, NOW).run();
  const before = await count("molecules");

  const worker = await w.mf.getWorker(); const res = await worker.scheduled({ cron: "23 3 * * *" });
  assert.equal(res.outcome, "ok");

  const left = new Set((await w.db.prepare("SELECT owner_id FROM owners").all()).results.map((r) => r.owner_id));
  assert.deepEqual([...left].sort(), [owners.editedRecently, owners.seenRecently, owners.importedRecently, owners.newOwner, owners.limiterRecent].sort());
  assert.ok(!left.has(owners.idle) && !left.has(owners.idleNoMolecules));
  const kept = (await w.db.prepare("SELECT molecule_id FROM molecules ORDER BY molecule_id").all()).results.map((r) => r.molecule_id);
  assert.deepEqual(kept, [uid(3), uid(4), uid(5), uid(6), uid(7), uid(8)], "every molecule of an active owner survives, including its older ones");
  assert.equal(before - kept.length, 2);
  assert.equal((await w.db.prepare("SELECT total_bytes AS t FROM stats").first()).t, kept.length * (3 + 1 + 64), "the project byte counter stays exact");
  assert.deepEqual((await w.db.prepare("SELECT token_hash FROM turnstile_used").all()).results.map((r) => r.token_hash), ["new"], "tokens older than an hour are pruned");
  assert.equal(await count("owner_activity"), 1);
  // idempotent
  await worker.scheduled({ cron: "23 3 * * *" }); assert.equal(await count("owners"), 5); assert.equal(await count("molecules"), 6);
});

test("cleanup works in bounded batches and an owner who is cleaned up gets a fresh empty workspace on return", async () => {
  await w.reset();
  const OLD = Date.now() - LIMITS.retentionMs - 86400_000;
  const { f } = await signIn(); const owner = await ownerOf();
  await api(f, "/api/user-molecules", { method: "POST", body: mol(1) });
  await w.db.prepare("UPDATE owners SET created_at = ?").bind(OLD).run();
  await w.db.prepare("UPDATE molecules SET updated_at = ?, created_at = ?").bind(OLD, OLD).run();
  await (await w.mf.getWorker()).scheduled({ cron: "23 3 * * *" });
  assert.equal(await count("owners"), 0);
  assert.deepEqual((await api(f, "/api/user-molecules")).body.molecules, []);
  assert.equal((await api(f, "/api/user-molecules", { method: "POST", body: mol(2) })).status, 201, "the returning browser can save again with the same cookie");
  assert.equal((await w.db.prepare("SELECT count(*) AS n FROM molecules WHERE owner_id = ?").bind(owner).first()).n, 1);
  assert.ok(LIMITS.cleanupBatch <= 1000, "one run stays far below D1's daily write allowance");
});
