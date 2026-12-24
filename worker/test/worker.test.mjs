import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { Miniflare } from "miniflare";

const script = readFileSync(new URL("../src/index.mjs", import.meta.url), "utf8");
const session = readFileSync(new URL("../src/session.mjs", import.meta.url), "utf8");
const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const ORIGIN = "https://molecule.example";
let mf; let db; const turnstileCalls = [];

before(async () => {
  mf = new Miniflare({
    modules: [{ type: "ESModule", path: "index.mjs", contents: script }, { type: "ESModule", path: "session.mjs", contents: session }].map((m) => ({ ...m, path: "src/" + m.path })),
    modulesRoot: ".", compatibilityDate: "2026-08-01",
    bindings: { SESSION_SECRET: "test-secret-A-000000000000000000000000", SESSION_SECRET_PREVIOUS: "test-secret-OLD-0000000000000000000000", TURNSTILE_SECRET: "turnstile-test-secret" },
    d1Databases: { DB: "disposable-test-db" },     // in-memory, discarded when the test process ends
    // The only outbound call the Worker makes is Turnstile siteverify; stub it.
    outboundService: async (request) => {
      const form = await request.formData(); turnstileCalls.push(form.get("response"));
      // Same fields Cloudflare's siteverify returns; the Worker now also checks action, hostname and freshness.
      return Response.json({ success: String(form.get("response")).startsWith("valid-token"), challenge_ts: new Date().toISOString(), hostname: "molecule.example", action: "molecule-session" });
    },
  });
  db = await mf.getD1Database("DB");
  const sql = schema.replace(/--[^\n]*/g, "");
  for (const stmt of sql.split(/;\s*\n(?=\s*(?:CREATE|INSERT))/).map((x) => x.trim()).filter(Boolean)) await db.exec(stmt.replace(/\s*\n\s*/g, " ").replace(/;?$/, ";"));
});
after(async () => { await mf?.dispose(); });

let tokenSeq = 0; const freshToken = () => `valid-token-${++tokenSeq}`;
const uid = (n) => `user-00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
async function call(path, { method = "GET", body, cookie, headers = {}, csrf = true } = {}) {
  const res = await mf.dispatchFetch(ORIGIN + path, { method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}), ...(method !== "GET" && csrf ? { "x-molecule-request": "1", origin: ORIGIN } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null), setCookie: res.headers.get("set-cookie") };
}
async function newSession() {
  const r = await call("/api/session", { method: "POST", body: { turnstileToken: freshToken() } });
  assert.equal(r.status, 201);
  return r.setCookie.split(";")[0];
}
const molecule = (n, extra = {}) => ({ moleculeId: uid(n), smiles: "CCO", displayName: `Mol ${n}`, seed: 61453, minimize: true, ...extra });
const reset = async () => { await db.exec("DELETE FROM molecules;"); await db.exec("DELETE FROM owners;"); };

test("session: Turnstile gate, cookie attributes, no cookie without a valid challenge", async () => {
  await reset();
  const bad = await call("/api/session", { method: "POST", body: { turnstileToken: "forged" } });
  assert.equal(bad.status, 403); assert.equal(bad.setCookie, null);
  assert.equal((await call("/api/session", { method: "POST", body: {} })).status, 403);
  const ok = await call("/api/session", { method: "POST", body: { turnstileToken: freshToken() } });
  assert.equal(ok.status, 201);
  for (const attr of ["__Host-molecule_session=v1.", "HttpOnly", "Secure", "SameSite=Strict", "Path=/"]) assert.ok(ok.setCookie.includes(attr), attr);
  assert.ok(!/Domain=/i.test(ok.setCookie));
  assert.ok(!ok.setCookie.includes("test-secret"), "the signing key must never appear in a response");
  // Reading the collection needs no identity (empty list); touching a record does.
  const anon = await call("/api/user-molecules"); assert.equal(anon.status, 200); assert.deepEqual(anon.body.molecules, []);
  assert.equal((await call(`/api/user-molecules/${uid(1)}`)).status, 401);
});

test("save, retrieve, list, rename and delete a molecule (round trip through D1)", async () => {
  await reset();
  const cookie = await newSession();
  const saved = await call("/api/user-molecules", { method: "POST", cookie, body: molecule(1, { smiles: "CC(=O)Nc1ccc(O)cc1", displayName: "  Paracetamol ", seed: 7, minimize: false }) });
  assert.equal(saved.status, 201);
  assert.deepEqual({ ...saved.body.molecule, createdAt: 0, updatedAt: 0 }, { moleculeId: uid(1), inputSmiles: "CC(=O)Nc1ccc(O)cc1", displayName: "Paracetamol", seed: 7, minimize: false, createdAt: 0, updatedAt: 0 });
  const got = await call(`/api/user-molecules/${uid(1)}`, { cookie });
  assert.equal(got.status, 200); assert.equal(got.body.molecule.inputSmiles, "CC(=O)Nc1ccc(O)cc1");
  assert.equal((await call("/api/user-molecules", { cookie })).body.molecules.length, 1);
  const renamed = await call(`/api/user-molecules/${uid(1)}`, { method: "PATCH", cookie, body: { displayName: "Renamed" } });
  assert.equal(renamed.body.molecule.displayName, "Renamed");
  const again = await call("/api/user-molecules", { method: "POST", cookie, body: molecule(1, { displayName: "Edited" }) });
  assert.equal(again.status, 200); assert.equal(again.body.molecule.displayName, "Edited");
  const del = await call(`/api/user-molecules/${uid(1)}`, { method: "DELETE", cookie });
  assert.deepEqual(del.body, { deleted: true, moleculeId: uid(1) });
  assert.equal((await call(`/api/user-molecules/${uid(1)}`, { cookie })).status, 404);
  assert.equal((await call(`/api/user-molecules/${uid(1)}`, { method: "DELETE", cookie })).status, 404);
  assert.equal((await db.prepare("SELECT total_bytes FROM stats").first()).total_bytes, 0, "byte counter returns to zero");
});

test("ownership: another owner can neither see, change nor delete a record; same id is independent", async () => {
  await reset();
  const a = await newSession(); const b = await newSession();
  await call("/api/user-molecules", { method: "POST", cookie: a, body: molecule(1) });
  assert.equal((await call("/api/user-molecules", { cookie: b })).body.molecules.length, 0);
  assert.equal((await call(`/api/user-molecules/${uid(1)}`, { cookie: b })).status, 404);
  assert.equal((await call(`/api/user-molecules/${uid(1)}`, { method: "PATCH", cookie: b, body: { displayName: "stolen" } })).status, 404);
  assert.equal((await call(`/api/user-molecules/${uid(1)}`, { method: "DELETE", cookie: b })).status, 404);
  assert.equal((await call("/api/user-molecules", { method: "POST", cookie: b, body: molecule(1, { displayName: "B copy" }) })).status, 201);
  assert.equal((await call(`/api/user-molecules/${uid(1)}`, { cookie: a })).body.molecule.displayName, "Mol 1");
});

test("cookie integrity: tampered, expired, foreign-key and malformed tokens are rejected; key rotation works", async () => {
  await reset();
  const cookie = await newSession(); const token = cookie.split("=")[1]; const [v, owner, exp, sig] = token.split(".");
  const name = "__Host-molecule_session";
  for (const bad of [`${v}.${"A".repeat(22)}.${exp}.${sig}`, `${v}.${owner}.${Number(exp) + 1}.${sig}`, `${v}.${owner}.${exp}.${sig.slice(0, -2)}AA`, "v1.x.y.z", "", `${v}.${owner}.1.${sig}`]) {
    assert.equal((await call(`/api/user-molecules/${uid(1)}`, { cookie: `${name}=${bad}` })).status, 401, bad);
    assert.deepEqual((await call("/api/user-molecules", { cookie: `${name}=${bad}` })).body.molecules, [], bad); // never someone else's data
  }
  // a token signed with the retired key is still accepted and is silently re-issued under the current key
  const { issue } = await import("../src/session.mjs");
  const old = await issue("test-secret-OLD-0000000000000000000000", owner, Math.floor(Date.now() / 1000));
  const r = await call("/api/user-molecules", { cookie: `${name}=${old}` });
  assert.equal(r.status, 200); assert.ok(r.setCookie?.includes("v1."));
  const foreign = await issue("some-other-secret-00000000000000", owner, Math.floor(Date.now() / 1000));
  assert.equal((await call(`/api/user-molecules/${uid(1)}`, { cookie: `${name}=${foreign}` })).status, 401);
});

test("CSRF: cross-origin and header-less writes are refused", async () => {
  await reset();
  const cookie = await newSession();
  assert.equal((await call("/api/user-molecules", { method: "POST", cookie, body: molecule(1), csrf: false })).status, 403);
  assert.equal((await call("/api/user-molecules", { method: "POST", cookie, body: molecule(1), headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal((await call("/api/user-molecules", { cookie })).body.molecules.length, 0);
});

test("input validation is enforced server-side", async () => {
  await reset();
  const cookie = await newSession();
  const cases = [{ smiles: "" }, { smiles: "C".repeat(4097) }, { smiles: "C\nC" }, { displayName: "" }, { displayName: "n".repeat(81) }, { displayName: "bad\u0007" }, { seed: -2 }, { seed: 2 ** 31 }, { seed: 1.5 }, { minimize: "yes" }];
  for (const c of cases) assert.equal((await call("/api/user-molecules", { method: "POST", cookie, body: molecule(1, c) })).status, 422, JSON.stringify(c).slice(0, 40));
  assert.equal((await call("/api/user-molecules", { method: "POST", cookie, body: { ...molecule(1), moleculeId: "nope" } })).status, 400);
  assert.equal((await call("/api/user-molecules", { method: "POST", cookie, body: molecule(1), headers: { "content-type": "text/plain" } })).status, 400);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM molecules").first()).n, 0);
});

test("quotas are atomic: 25 per owner, 5 creations per 10 minutes, burst of concurrent requests cannot overshoot", async () => {
  await reset();
  const cookie = await newSession();
  // concurrent burst: 12 creations at once must admit exactly 5
  const burst = await Promise.all(Array.from({ length: 12 }, (_, i) => call("/api/user-molecules", { method: "POST", cookie, body: molecule(i + 1) })));
  const admitted = burst.filter((r) => r.status === 201).length;
  assert.equal(admitted, 5, `admitted ${admitted}`);
  assert.ok(burst.filter((r) => r.status !== 201).every((r) => r.status === 429 && r.body.error.code === "RATE_LIMITED"));
  assert.equal((await db.prepare("SELECT count(*) AS n FROM molecules").first()).n, 5);
  // updates are never throttled
  assert.equal((await call("/api/user-molecules", { method: "POST", cookie, body: molecule(1, { displayName: "again" }) })).status, 200);
  // age the rows, fill to 25, then the 26th hits the storage limit
  await db.exec("UPDATE molecules SET created_at = created_at - 7200000;");
  const ins = db.prepare("INSERT INTO molecules VALUES (?1, ?2, 'C', 'filler', 1, 1, ?3, ?3)");
  const owner = (await db.prepare("SELECT owner_id FROM molecules LIMIT 1").first()).owner_id;
  await db.batch(Array.from({ length: 20 }, (_, i) => ins.bind(owner, uid(100 + i), Date.now() - 7200000)));
  const over = await call("/api/user-molecules", { method: "POST", cookie, body: molecule(999) });
  assert.equal(over.status, 507); assert.equal(over.body.error.code, "STORAGE_LIMIT_REACHED");
  assert.equal((await call("/api/user-molecules", { method: "POST", cookie, body: molecule(100, { displayName: "edit at quota" }) })).status, 200);
});

test("project-wide limits: hourly creation ceiling and owner-creation ceiling", async () => {
  await reset();
  const cookie = await newSession();
  const owner = (await db.prepare("SELECT owner_id FROM owners").first()).owner_id;
  await db.exec("INSERT OR IGNORE INTO owners VALUES ('fillerowner00000000000', 1);");
  const ins = db.prepare("INSERT INTO molecules VALUES ('fillerowner00000000000', ?1, 'C', 'x', 1, 1, ?2, ?2)");
  await db.batch(Array.from({ length: 120 }, (_, i) => ins.bind(uid(5000 + i), Date.now())));
  const r = await call("/api/user-molecules", { method: "POST", cookie, body: molecule(1) });
  assert.equal(r.status, 429);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM molecules WHERE owner_id = ?1").bind(owner).first()).n, 0);
  // owners/hour ceiling
  await db.exec("DELETE FROM molecules;");
  const o = db.prepare("INSERT INTO owners VALUES (?1, ?2)");
  await db.batch(Array.from({ length: 300 }, (_, i) => o.bind(`o${String(i).padStart(21, "0")}`, Date.now())));
  const blocked = await call("/api/session", { method: "POST", body: { turnstileToken: freshToken() } });
  assert.equal(blocked.status, 429);
});

test("D1 enforces constraints even if the Worker had a bug", async () => {
  await reset();
  await db.exec("INSERT INTO owners VALUES ('abcdefghijklmnopqrstuv', 1);");
  await assert.rejects(db.exec(`INSERT INTO molecules VALUES ('abcdefghijklmnopqrstuv', '${uid(1)}', '', 'x', 1, 1, 1, 1);`));
  await assert.rejects(db.exec(`INSERT INTO molecules VALUES ('abcdefghijklmnopqrstuv', '${uid(1)}', 'C', 'x', -5, 1, 1, 1);`));
  await assert.rejects(db.exec(`INSERT INTO molecules VALUES ('abcdefghijklmnopqrstuv', 'bad', 'C', 'x', 1, 1, 1, 1);`));
});

test("rate limiter binding: when it denies, the request is refused with 429 before any database work", async () => {
  const limited = new Miniflare({
    modules: [{ type: "ESModule", path: "src/index.mjs", contents: script }, { type: "ESModule", path: "src/session.mjs", contents: session }], modulesRoot: ".", compatibilityDate: "2026-08-01",
    bindings: { SESSION_SECRET: "s".repeat(32) }, d1Databases: { DB: "rl-db" },
    ratelimits: { IP_LIMITER: { namespace_id: "1001", simple: { limit: 2, period: 10 } } },
  });
  try {
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await limited.dispatchFetch(ORIGIN + "/api/session", { headers: { "cf-connecting-ip": "203.0.113.9" } })).status);
    assert.ok(statuses.includes(429), `statuses ${statuses}`);
    assert.equal(statuses[0], 200);
  } finally { await limited.dispose(); }
});
