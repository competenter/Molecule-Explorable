// Shared test harness: the real Worker in workerd (Miniflare) with a disposable in-memory D1 database and a stubbed
// Turnstile verification endpoint. Used by tests here and by the web integration tests.
import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
export const ORIGIN = "https://molecule.example";
export const SECRETS = { SESSION_SECRET: "test-secret-A-000000000000000000000000", SESSION_SECRET_PREVIOUS: "test-secret-OLD-0000000000000000000000", TURNSTILE_SECRET: "turnstile-test-secret" };

export async function startWorker({ ratelimit, acceptAnyToken = false, secrets = SECRETS, extraBindings = {} } = {}) {
  const turnstileCalls = []; const redeemed = new Set();
  const mf = new Miniflare({
    modules: [{ type: "ESModule", path: "src/index.mjs", contents: read("../src/index.mjs") }, { type: "ESModule", path: "src/session.mjs", contents: read("../src/session.mjs") }],
    modulesRoot: ".", compatibilityDate: "2026-08-01", bindings: { ...secrets, ...extraBindings }, d1Databases: { DB: "disposable-test-db" },
    ...(ratelimit ? { ratelimits: { IP_LIMITER: { namespace_id: "1001", simple: ratelimit } } } : {}),
    // Stub of Cloudflare's siteverify. Mirrors its documented behaviour: a token verifies once, expires after 300 s, and the answer
    // carries the widget's action and hostname. "valid-token" always verifies (for tests that are not about replay); tokens of the
    // form "once:<n>" are single-use; "expired:<n>" is expired; "wrong-action" / "wrong-host" verify but for the wrong action/host.
    outboundService: async (request) => {
      const form = await request.formData(); const token = String(form.get("response") ?? ""); turnstileCalls.push(token);
      const ok = (extra = {}) => Response.json({ success: true, challenge_ts: new Date().toISOString(), hostname: new URL(ORIGIN).hostname, action: "molecule-session", ...extra });
      if (acceptAnyToken ? token : token.startsWith("valid-token")) return ok();
      if (token.startsWith("once:")) { if (redeemed.has(token)) return Response.json({ success: false, "error-codes": ["timeout-or-duplicate"] }); redeemed.add(token); return ok(); }
      if (token === "wrong-action") return ok({ action: "other" });
      if (token === "wrong-host") return ok({ hostname: "evil.example" });
      if (token === "stale-ts") return ok({ challenge_ts: new Date(Date.now() - 600_000).toISOString() });
      if (token.startsWith("expired:")) return Response.json({ success: false, "error-codes": ["timeout-or-duplicate"] });
      return Response.json({ success: false, "error-codes": ["invalid-input-response"] });
    },
  });
  const db = await mf.getD1Database("DB");
  const sql = read("../schema.sql").replace(/--[^\n]*/g, "");
  for (const stmt of sql.split(/;\s*\n(?=\s*(?:CREATE|INSERT))/).map((x) => x.trim()).filter(Boolean)) await db.exec(stmt.replace(/\s*\n\s*/g, " ").replace(/;?$/, ";"));
  const reset = async () => { for (const t of ["turnstile_used", "owner_limits", "owner_activity", "imports", "molecules", "owners"]) await db.exec(`DELETE FROM ${t};`); await db.exec("UPDATE stats SET total_bytes = 0;"); };
  return { mf, db, turnstileCalls, reset, dispose: () => mf.dispose() };
}

// Real Turnstile tokens are single-use and the Worker refuses a repeat, so every sign-in in a test needs its own.
let tokenSeq = 0;
export const freshToken = () => `valid-token-${++tokenSeq}`;
export const uid = (n) => `user-00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** A fetch() with a cookie jar, dispatching into the Worker. Mirrors what a browser does for same-origin requests. */
export function browserFetch(mf, { origin = ORIGIN } = {}) {
  const jar = new Map();
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input), origin);
    const headers = new Headers(init.headers);
    if (jar.size) headers.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
    if (init.method && init.method !== "GET") headers.set("origin", origin);
    const res = await mf.dispatchFetch(url, { ...init, headers });
    for (const c of res.headers.getSetCookie?.() ?? []) { const [pair, ...attrs] = c.split(/;\s*/); const [k, v] = pair.split(/=(.*)/s); if (attrs.some((a) => /^max-age=0$/i.test(a))) jar.delete(k); else jar.set(k, v); }
    return res;
  };
  fetchImpl.jar = jar;
  return fetchImpl;
}
