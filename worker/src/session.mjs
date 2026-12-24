// Anonymous owner identity as a signed, HttpOnly cookie. Web Crypto only; the signing key is a Worker secret and never
// leaves the Worker. Token: v1.<ownerId>.<expiresAtSeconds>.<HMAC-SHA256 signature>.
const enc = new TextEncoder();
export const COOKIE = "__Host-molecule_session";
export const LIFETIME_SECONDS = 400 * 24 * 3600; // browsers cap cookie lifetime at 400 days
// A cookie is re-issued (and the owner's last-seen time touched) at most once a month; this is also the retention clock.
const REFRESH_AFTER_SECONDS = 30 * 24 * 3600;
export const MIN_SECRET_BYTES = 32;
const MAX_TOKEN_LENGTH = 200;

const b64 = (bytes) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const unb64 = (s) => Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
const key = (secret, usage) => crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage]);

export const newOwnerId = () => b64(crypto.getRandomValues(new Uint8Array(16))); // 22 characters, 128 bits

export async function issue(secret, ownerId, nowSeconds) {
  const body = `v1.${ownerId}.${nowSeconds + LIFETIME_SECONDS}`;
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await key(secret, "sign"), enc.encode(body)));
  return `${body}.${b64(sig)}`;
}

/** Returns { ownerId, refresh } or null. `secrets` lets a retired key keep verifying while a new one signs. */
export async function verify(secrets, token, nowSeconds) {
  try { return await verifyUnsafe(secrets, token, nowSeconds); } catch { return null; } // any malformed input is simply "no session"
}

/** Keys shorter than 32 bytes are refused outright. Returns [current, previous?] or null when the deployment is misconfigured. */
export function usableSecrets(env) {
  const ok = (v) => typeof v === "string" && enc.encode(v).length >= MIN_SECRET_BYTES;
  if (!ok(env.SESSION_SECRET)) return null;
  return [env.SESSION_SECRET, ok(env.SESSION_SECRET_PREVIOUS) ? env.SESSION_SECRET_PREVIOUS : undefined];
}

async function verifyUnsafe(secrets, token, nowSeconds) {
  if (typeof token !== "string" || token.length > MAX_TOKEN_LENGTH) return null;
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== "v1" || !/^[A-Za-z0-9_-]{22}$/.test(parts[1]) || !/^\d{1,12}$/.test(parts[2])) return null;
  const expires = Number(parts[2]);
  if (expires <= nowSeconds) return null;
  let sig;
  try { sig = unb64(parts[3]); } catch { return null; }
  if (sig.length !== 32) return null; // HMAC-SHA256
  for (const secret of secrets.filter(Boolean)) {
    if (await crypto.subtle.verify("HMAC", await key(secret, "verify"), sig, enc.encode(`v1.${parts[1]}.${parts[2]}`))) {
      return { ownerId: parts[1], refresh: LIFETIME_SECONDS - (expires - nowSeconds) >= REFRESH_AFTER_SECONDS || secret !== secrets[0] };
    }
  }
  return null;
}

export const cookieHeader = (token) => `${COOKIE}=${token}; Max-Age=${LIFETIME_SECONDS}; Path=/; Secure; HttpOnly; SameSite=Strict`;
export const readCookie = (request) => (request.headers.get("cookie") ?? "").split(/;\s*/).map((p) => p.split(/=(.*)/s)).find(([k]) => k === COOKIE)?.[1] ?? null;
