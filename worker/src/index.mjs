// MOLECULE API Worker. Same contract as the Supabase functions in supabase/migrations: owner-scoped CRUD over
// *inputs only* (SMILES, name, seed, minimise), with atomic quota enforcement. The Worker never runs chemistry.
import { cookieHeader, issue, newOwnerId, readCookie, usableSecrets, verify } from "./session.mjs";

const TURNSTILE_ACTION = "molecule-session";
const DAY = 24 * 3600_000;
// retentionMs: an owner with no save, rename, import or cookie renewal for this long is deleted by the daily cleanup.
export const LIMITS = { smilesMax: 512, mutationsPerOwnerWindow: 60, mutationWindowMs: 10 * 60_000, retentionMs: 365 * DAY, cleanupBatch: 500, turnstileMaxAgeMs: 5 * 60_000, importMax: 25, importsPerOwnerWindowMs: 3600_000, importHourlyProjectRows: 300, perOwner: 25, createsPerOwnerWindow: 5, ownerWindowMs: 10 * 60_000, createsPerHour: 120, ownersPerHour: 300, totalBytes: 200 * 1024 * 1024 };
const ID = /^user-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const SMILES_CHARS = /^[A-Za-z0-9@+\-[\]()=#$:\/\\.%*]+$/; // the SMILES alphabet only; chemistry itself is validated by RDKit in the browser

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers } });
const fail = (status, code, message, headers) => json(status, { error: { code, message, retryable: status === 429 || status === 503 } }, headers);

function validate(input, { name = true, inputs = true } = {}) {
  if (name && (typeof input.displayName !== "string" || !input.displayName.trim() || input.displayName.trim().length > 80 || CONTROL.test(input.displayName))) return "Name must be 1–80 printable characters.";
  if (inputs) {
    if (typeof input.smiles !== "string" || !input.smiles || input.smiles.length > LIMITS.smilesMax || !SMILES_CHARS.test(input.smiles)) return `SMILES must be 1–${LIMITS.smilesMax} valid SMILES characters.`;
    if (!Number.isInteger(input.seed) || input.seed < -1 || input.seed >= 2 ** 31) return "Seed must be an integer from -1 to 2147483647.";
    if (typeof input.minimize !== "boolean") return "minimize must be a boolean.";
  }
  return null;
}

const row = (r) => ({ moleculeId: r.molecule_id, inputSmiles: r.input_smiles, displayName: r.display_name, seed: r.seed, minimize: r.minimize === 1, createdAt: new Date(r.created_at).toISOString(), updatedAt: new Date(r.updated_at).toISOString() });
const COLUMNS = "molecule_id, input_smiles, display_name, seed, minimize, created_at, updated_at";

async function readJson(request) {
  if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? "")) return null;
  try { const v = await request.json(); return v && typeof v === "object" && !Array.isArray(v) ? v : null; } catch { return null; }
}

const sha256Hex = async (text) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Turnstile server-side verification. Returns null when the challenge is acceptable, else a short internal reason (never shown to users).
 *  Cloudflare itself rejects expired and already-redeemed tokens; we additionally require the expected action and hostname,
 *  a fresh challenge timestamp, and we remember accepted token hashes so a token cannot create a second workspace. */
async function verifyTurnstile(env, db, token, ip, hostnames, now) {
  if (typeof token !== "string" || !token || token.length > 2048) return "missing-token";
  const form = new FormData(); form.set("secret", env.TURNSTILE_SECRET); form.set("response", token); if (ip) form.set("remoteip", ip);
  let result;
  try {
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
    if (!r.ok) return "siteverify-unavailable";
    result = await r.json();
  } catch { return "siteverify-unavailable"; }
  if (result?.success !== true) return "rejected";          // includes expired and duplicate tokens ("timeout-or-duplicate")
  if (result.action !== TURNSTILE_ACTION) return "wrong-action";
  if (typeof result.hostname !== "string" || !hostnames.includes(result.hostname.toLowerCase())) return "wrong-hostname";
  const issued = Date.parse(result.challenge_ts);
  if (!Number.isFinite(issued) || now - issued > LIMITS.turnstileMaxAgeMs || issued - now > 60_000) return "expired";
  try { await db.prepare("INSERT INTO turnstile_used (token_hash, used_at) VALUES (?1, ?2)").bind(await sha256Hex(token), now).run(); }
  catch { return "reused"; }
  return null;
}

/** Makes sure the signed identity has an owners row (it can be missing after a database restore or retention cleanup).
 *  A validly signed cookie proves a Turnstile check happened once, so the row is recreated, within the hourly workspace ceiling. */
async function ensureOwner(db, ownerId, now) {
  const made = await db.prepare(
    `INSERT OR IGNORE INTO owners (owner_id, created_at) SELECT ?1, ?2
      WHERE NOT EXISTS (SELECT 1 FROM owners WHERE owner_id = ?1) AND (SELECT count(*) FROM owners WHERE created_at > ?2 - 3600000) < ?3`)
    .bind(ownerId, now, LIMITS.ownersPerHour).run();
  if (made.meta.changes > 0) return true;
  return Boolean(await db.prepare("SELECT 1 AS x FROM owners WHERE owner_id = ?1").bind(ownerId).first());
}

/** One conditional upsert = one atomic decision: at most N edits per owner per window. Returns false when limited. */
async function chargeMutation(db, ownerId, now) {
  const r = await db.prepare(
    `INSERT INTO owner_limits (owner_id, window_start, ops) VALUES (?1, ?2, 1)
     ON CONFLICT (owner_id) DO UPDATE SET
       window_start = CASE WHEN window_start <= ?2 - ?3 THEN ?2 ELSE window_start END,
       ops          = CASE WHEN window_start <= ?2 - ?3 THEN 1 ELSE ops + 1 END
     WHERE window_start <= ?2 - ?3 OR ops < ?4`).bind(ownerId, now, LIMITS.mutationWindowMs, LIMITS.mutationsPerOwnerWindow).run();
  return r.meta.changes > 0;
}

const owned = (db, ownerId, id) => db.prepare("SELECT 1 AS x FROM molecules WHERE owner_id = ?1 AND molecule_id = ?2").bind(ownerId, id).first();

/** Daily retention cleanup. An owner is deleted only if EVERY activity signal (creation, last cookie renewal, newest molecule
 *  edit, last import, last edit-limiter window) is older than the retention period; their molecules go with them. */
async function cleanup(env, now = Date.now()) {
  const db = env.DB; const cutoff = now - LIMITS.retentionMs;
  const stale = `SELECT o.owner_id FROM owners o WHERE o.created_at < ?1
      AND COALESCE((SELECT last_seen FROM owner_activity a WHERE a.owner_id = o.owner_id), 0) < ?1
      AND COALESCE((SELECT max(updated_at) FROM molecules m WHERE m.owner_id = o.owner_id), 0) < ?1
      AND COALESCE((SELECT last_import_at FROM imports i WHERE i.owner_id = o.owner_id), 0) < ?1
      AND COALESCE((SELECT window_start FROM owner_limits l WHERE l.owner_id = o.owner_id), 0) < ?1
      ORDER BY o.created_at, o.owner_id LIMIT ?2`;
  // (imports and owner_limits rows are deliberately kept: they are activity signals and go with their owner.)
  const [, removed] = await db.batch([
    db.prepare(`DELETE FROM molecules WHERE owner_id IN (${stale})`).bind(cutoff, LIMITS.cleanupBatch),
    db.prepare(`DELETE FROM owners WHERE owner_id IN (${stale})`).bind(cutoff, LIMITS.cleanupBatch),
    db.prepare("DELETE FROM turnstile_used WHERE used_at < ?1").bind(now - 3600_000),
  ]);
  return { ownersRemoved: removed.meta.changes };
}

async function createMolecule(db, ownerId, m, now) {
  const bytes = m.smiles.length + m.displayName.length + 64;
  // (D1's `changes` also counts the trigger's counter update, so any value above zero means the row was written.)
  // One statement, evaluated atomically by D1's single writer: every quota is part of the WHERE clause, so concurrent
  // requests cannot both pass a check that only one of them should.
  const res = await db.prepare(
    `INSERT INTO molecules (owner_id, molecule_id, input_smiles, display_name, seed, minimize, created_at, updated_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7
      WHERE (SELECT count(*) FROM molecules WHERE owner_id = ?1) < ?8
        AND (SELECT count(*) FROM molecules WHERE owner_id = ?1 AND created_at > ?7 - ?9) < ?10
        AND (SELECT count(*) FROM molecules WHERE created_at > ?7 - 3600000) < ?11
        AND (SELECT total_bytes FROM stats WHERE id = 1) + ?12 <= ?13`)
    .bind(ownerId, m.moleculeId, m.smiles, m.displayName, m.seed, m.minimize ? 1 : 0, now, LIMITS.perOwner, LIMITS.ownerWindowMs, LIMITS.createsPerOwnerWindow, LIMITS.createsPerHour, bytes, LIMITS.totalBytes).run();
  if (res.meta.changes > 0) return null;
  // Rejected: read-only diagnosis of which limit applied (the decision itself was already made atomically above).
  const own = await db.prepare("SELECT count(*) AS n, sum(created_at > ?2 - ?3) AS recent FROM molecules WHERE owner_id = ?1").bind(ownerId, now, LIMITS.ownerWindowMs).first();
  if (own.n >= LIMITS.perOwner) return ["STORAGE_LIMIT_REACHED", 507, "You have reached the saved-molecule limit. Delete one to make room."];
  if ((own.recent ?? 0) >= LIMITS.createsPerOwnerWindow) return ["RATE_LIMITED", 429, "Too many new molecules. Please wait a few minutes and try again."];
  return ["RATE_LIMITED", 429, "The service is at capacity for new molecules. Please try again later."];
}

async function importMolecules(db, ownerId, items, now) {
  const bytes = items.reduce((n, m) => n + m.smiles.length + m.displayName.length + 64, 0);
  const payload = JSON.stringify(items.map((m) => ({ id: m.moleculeId, s: m.smiles, n: m.displayName, seed: m.seed, min: m.minimize })));
  // Both statements run in one D1 batch (one transaction). The first claims the owner's import slot only if every quota
  // holds; the second inserts only if that claim succeeded. Any constraint failure rolls the whole batch back.
  const [, claim, insert] = await db.batch([
    db.prepare("DELETE FROM imports WHERE owner_id = ?1 AND last_import_at < ?2 - ?3").bind(ownerId, now, LIMITS.importsPerOwnerWindowMs),
    db.prepare(
      `INSERT INTO imports (owner_id, last_import_at) SELECT ?1, ?2
        WHERE (SELECT count(*) FROM molecules WHERE owner_id = ?1) + ?4 <= ?5
          AND (SELECT count(*) FROM molecules WHERE created_at > ?2 - 3600000) + ?4 <= ?6
          AND (SELECT total_bytes FROM stats WHERE id = 1) + ?7 <= ?8`)
      .bind(ownerId, now, LIMITS.importsPerOwnerWindowMs, items.length, LIMITS.perOwner, LIMITS.importHourlyProjectRows, bytes, LIMITS.totalBytes),
    db.prepare(
      `INSERT INTO molecules (owner_id, molecule_id, input_smiles, display_name, seed, minimize, created_at, updated_at)
       SELECT ?1, json_extract(value, '$.id'), json_extract(value, '$.s'), json_extract(value, '$.n'), json_extract(value, '$.seed'), json_extract(value, '$.min'), ?2, ?2
         FROM json_each(?3) WHERE EXISTS (SELECT 1 FROM imports WHERE owner_id = ?1 AND last_import_at = ?2)`)
      .bind(ownerId, now, payload),
  ]);
  if (claim.meta.changes > 0 && insert.meta.changes > 0) return null;
  const own = await db.prepare("SELECT (SELECT count(*) FROM molecules WHERE owner_id = ?1) AS n, (SELECT last_import_at FROM imports WHERE owner_id = ?1) AS last_import_at").bind(ownerId).first();
  if (own && own.n + items.length > LIMITS.perOwner) return ["STORAGE_LIMIT_REACHED", 507, `Importing ${items.length} would exceed the ${LIMITS.perOwner}-molecule limit (you have ${own.n}).`];
  if (own?.last_import_at && own.last_import_at >= now - LIMITS.importsPerOwnerWindowMs) return ["RATE_LIMITED", 429, "One import per hour is allowed. Please try again later."];
  return ["RATE_LIMITED", 429, "The service is at capacity for imports. Please try again later."];
}

export default {
  async scheduled(_event, env, ctx) { ctx.waitUntil(cleanup(env)); },

  async fetch(request, env) {
    const url = new URL(request.url);
    const now = Date.now();
    const nowSeconds = Math.floor(now / 1000);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS ? env.ASSETS.fetch(request) : fail(404, "NOT_FOUND", "Route not found.");

    // Cross-site writes are refused: same-origin Origin header and a custom header that a cross-site form cannot set.
    if (request.method !== "GET" && request.method !== "HEAD") {
      const origin = request.headers.get("origin");
      if ((origin && origin !== url.origin) || request.headers.get("x-molecule-request") !== "1") return fail(403, "FORBIDDEN", "Cross-site request refused.");
    }

    const ip = request.headers.get("cf-connecting-ip") ?? "";
    // APPROXIMATE and PER CLOUDFLARE LOCATION (as Cloudflare documents): requests can exceed the limit. This is a speed bump
    // against floods, NOT a strict global limit. The strict limits in this Worker are the transactional D1 quotas below.
    if (env.IP_LIMITER) {
      const { success } = await env.IP_LIMITER.limit({ key: `${ip}:${url.pathname === "/api/session" ? "session" : "api"}` });
      if (!success) return fail(429, "RATE_LIMITED", "Too many requests. Please slow down.", { "retry-after": "10" });
    }

    // Fail closed, without detail, when the signing key is absent or shorter than 32 bytes.
    const secrets = usableSecrets(env);
    if (!secrets || !env.DB) { console.error("misconfigured deployment"); return fail(503, "SERVER_MISCONFIGURED", "Saving is unavailable: the service is not configured. Building and comparing molecules still works."); }
    const db = env.DB;
    const headers = {};

    try {
      const session = await verify(secrets, readCookie(request), nowSeconds);
      if (session?.refresh) {
        headers["set-cookie"] = cookieHeader(await issue(secrets[0], session.ownerId, nowSeconds));
        // Monthly "still in use" mark: the retention clock. Failure (e.g. the owner row is gone) must not fail the request.
        try { await db.prepare("INSERT INTO owner_activity (owner_id, last_seen) VALUES (?1, ?2) ON CONFLICT (owner_id) DO UPDATE SET last_seen = ?2").bind(session.ownerId, now).run(); } catch { /* ignore */ }
      }

      if (url.pathname === "/api/session" && request.method === "POST") {
        if (session) return json(200, { authenticated: true }, headers);
        const body = await readJson(request);
        if (!body) return fail(400, "INVALID_JSON", "Request body must be a JSON object.");
        const hostnames = (env.TURNSTILE_HOSTNAMES ? String(env.TURNSTILE_HOSTNAMES).split(",").map((h) => h.trim().toLowerCase()) : [url.hostname.toLowerCase()]);
        const refused = await verifyTurnstile(env, db, body.turnstileToken, ip, hostnames, now);
        if (refused) { console.error("challenge refused", { reason: refused }); return fail(403, "CHALLENGE_FAILED", "The bot check could not be verified."); }
        const ownerId = newOwnerId();
        const created = await db.prepare(
          `INSERT INTO owners (owner_id, created_at) SELECT ?1, ?2 WHERE (SELECT count(*) FROM owners WHERE created_at > ?2 - 3600000) < ?3`)
          .bind(ownerId, now, LIMITS.ownersPerHour).run();
        if (created.meta.changes === 0) return fail(429, "RATE_LIMITED", "Too many new workspaces were created recently. Please try again later.");
        return json(201, { authenticated: true }, { "set-cookie": cookieHeader(await issue(secrets[0], ownerId, nowSeconds)) });
      }
      if (url.pathname === "/api/session" && request.method === "GET") return json(200, { authenticated: Boolean(session) }, headers);

      if (url.pathname === "/api/user-molecules/import" && request.method === "POST") {
        if (!session) return fail(401, "AUTH_REQUIRED", "A private workspace has not been created for this browser.", headers);
        const body = await readJson(request);
        const list = body?.molecules;
        if (!Array.isArray(list) || list.length < 1 || list.length > LIMITS.importMax) return fail(422, "INVALID_REQUEST", `Provide between 1 and ${LIMITS.importMax} molecules.`, headers);
        const items = [];
        const seen = new Set();
        for (const [i, raw] of list.entries()) {
          const m = raw && typeof raw === "object" ? raw : {};
          const problem = typeof m.moleculeId !== "string" || !ID.test(m.moleculeId) ? "A valid moleculeId is required." : seen.has(m.moleculeId) ? "Duplicate moleculeId." : validate(m);
          if (problem) return fail(422, "INVALID_REQUEST", `Molecule ${i + 1}: ${problem}`, headers);
          seen.add(m.moleculeId);
          items.push({ moleculeId: m.moleculeId, smiles: m.smiles, displayName: m.displayName.trim(), seed: m.seed, minimize: m.minimize });
        }
        if (!(await ensureOwner(db, session.ownerId, now))) return fail(429, "RATE_LIMITED", "The service is at capacity for new workspaces. Please try again later.", headers);
        let rejected;
        try { rejected = await importMolecules(db, session.ownerId, items, now); }
        catch (e) {
          const text = String(e?.message);
          if (/imports\.owner_id/.test(text)) return fail(429, "RATE_LIMITED", "One import per hour is allowed. Please try again later.", headers);
          if (/UNIQUE|PRIMARY KEY|constraint/i.test(text)) return fail(409, "CONFLICT", "One of these molecules already exists. Nothing was imported.", headers);
          throw e;
        }
        if (rejected) return fail(rejected[1], rejected[0], rejected[2], headers);
        const { results } = await db.prepare(`SELECT ${COLUMNS} FROM molecules WHERE owner_id = ?1 ORDER BY molecule_id`).bind(session.ownerId).all();
        const wanted = new Set(items.map((m) => m.moleculeId));
        return json(201, { imported: items.length, molecules: results.map(row).filter((m) => wanted.has(m.moleculeId)) }, headers);
      }

      const match = url.pathname.match(/^\/api\/user-molecules(?:\/([^/]+))?$/);
      if (!match) return fail(404, "NOT_FOUND", "Route not found.", headers);
      let id = null;
      if (match[1]) { try { id = decodeURIComponent(match[1]); } catch { return fail(404, "USER_MOLECULE_NOT_FOUND", "Saved custom molecule was not found.", headers); } }
      if (id !== null && !ID.test(id)) return fail(404, "USER_MOLECULE_NOT_FOUND", "Saved custom molecule was not found.", headers);

      // Reading the collection never requires an identity: a browser without a workspace simply has nothing saved.
      if (!id && request.method === "GET" && !session) return json(200, { molecules: [], authenticated: false }, headers);
      if (!session) return fail(401, "AUTH_REQUIRED", "A private workspace has not been created for this browser.", headers);
      const ownerId = session.ownerId;

      if (!id && request.method === "GET") {
        const { results } = await db.prepare(`SELECT ${COLUMNS} FROM molecules WHERE owner_id = ?1 ORDER BY molecule_id`).bind(ownerId).all();
        return json(200, { molecules: results.map(row), authenticated: true }, headers);
      }
      if (!id && request.method === "POST") {
        const body = await readJson(request);
        if (!body || typeof body.moleculeId !== "string" || !ID.test(body.moleculeId)) return fail(400, "INVALID_REQUEST", "A valid moleculeId is required.", headers);
        const problem = validate(body);
        if (problem) return fail(422, "INVALID_REQUEST", problem, headers);
        const m = { moleculeId: body.moleculeId, smiles: body.smiles, displayName: body.displayName.trim(), seed: body.seed, minimize: body.minimize };
        let updated = false;
        if (await owned(db, ownerId, m.moleculeId)) {
          // Re-saving an existing id is an edit: limited per owner, and it may not push the project past its byte ceiling.
          if (!(await chargeMutation(db, ownerId, now))) return fail(429, "RATE_LIMITED", "Too many changes in a short time. Please wait a few minutes and try again.", headers);
          const upd = await db.prepare(
            `UPDATE molecules SET input_smiles = ?3, display_name = ?4, seed = ?5, minimize = ?6, updated_at = ?7
              WHERE owner_id = ?1 AND molecule_id = ?2
                AND (SELECT total_bytes FROM stats WHERE id = 1) + length(?3) + length(?4) - length(input_smiles) - length(display_name) <= ?8`)
            .bind(ownerId, m.moleculeId, m.smiles, m.displayName, m.seed, m.minimize ? 1 : 0, now, LIMITS.totalBytes).run();
          if (upd.meta.changes === 0) return fail(429, "RATE_LIMITED", "The service is at capacity. Please try again later.", headers);
          updated = true;
        } else {
          if (!(await ensureOwner(db, ownerId, now))) return fail(429, "RATE_LIMITED", "The service is at capacity for new workspaces. Please try again later.", headers);
          let rejected;
          try { rejected = await createMolecule(db, ownerId, m, now); }
          catch (e) { if (/UNIQUE|PRIMARY KEY|constraint/i.test(String(e?.message))) return fail(409, "CONFLICT", "The molecule was saved concurrently. Retry.", headers); throw e; }
          if (rejected) return fail(rejected[1], rejected[0], rejected[2], headers);
        }
        const saved = await db.prepare(`SELECT ${COLUMNS} FROM molecules WHERE owner_id = ?1 AND molecule_id = ?2`).bind(ownerId, m.moleculeId).first();
        return json(updated ? 200 : 201, { molecule: row(saved) }, headers);
      }
      if (id && request.method === "GET") {
        const r = await db.prepare(`SELECT ${COLUMNS} FROM molecules WHERE owner_id = ?1 AND molecule_id = ?2`).bind(ownerId, id).first();
        return r ? json(200, { molecule: row(r) }, headers) : fail(404, "USER_MOLECULE_NOT_FOUND", "Saved custom molecule was not found.", headers);
      }
      if (id && request.method === "PATCH") {
        const body = await readJson(request);
        const problem = body ? validate(body, { inputs: false }) : "Request body must be a JSON object.";
        if (problem) return fail(422, "INVALID_REQUEST", problem, headers);
        if (!(await owned(db, ownerId, id))) return fail(404, "USER_MOLECULE_NOT_FOUND", "Saved custom molecule was not found.", headers);
        if (!(await chargeMutation(db, ownerId, now))) return fail(429, "RATE_LIMITED", "Too many changes in a short time. Please wait a few minutes and try again.", headers);
        const res = await db.prepare("UPDATE molecules SET display_name = ?3, updated_at = ?4 WHERE owner_id = ?1 AND molecule_id = ?2").bind(ownerId, id, body.displayName.trim(), now).run();
        if (res.meta.changes === 0) return fail(404, "USER_MOLECULE_NOT_FOUND", "Saved custom molecule was not found.", headers);
        const r = await db.prepare(`SELECT ${COLUMNS} FROM molecules WHERE owner_id = ?1 AND molecule_id = ?2`).bind(ownerId, id).first();
        return json(200, { molecule: row(r) }, headers);
      }
      if (id && request.method === "DELETE") {
        if (!(await owned(db, ownerId, id))) return fail(404, "USER_MOLECULE_NOT_FOUND", "Saved custom molecule was not found.", headers);
        if (!(await chargeMutation(db, ownerId, now))) return fail(429, "RATE_LIMITED", "Too many changes in a short time. Please wait a few minutes and try again.", headers);
        const res = await db.prepare("DELETE FROM molecules WHERE owner_id = ?1 AND molecule_id = ?2").bind(ownerId, id).run();
        return res.meta.changes > 0 ? json(200, { deleted: true, moleculeId: id }, headers) : fail(404, "USER_MOLECULE_NOT_FOUND", "Saved custom molecule was not found.", headers);
      }
      return fail(405, "METHOD_NOT_ALLOWED", "Method not allowed.", headers);
    } catch (error) {
      console.error("request failed", { type: error?.name });
      // D1 returns an error when the free daily row quota is exhausted; report it as a temporary outage, not a crash.
      return fail(503, "STORAGE_UNAVAILABLE", "Saved molecules are temporarily unavailable. Building and comparing molecules still works.", headers);
    }
  },
};
