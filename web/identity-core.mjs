import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, open, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const COOKIE = "molecule_session";
const MAX_AGE_SECONDS = 60 * 60 * 24 * 365;

async function readOrCreateKey(file) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  try {
    await chmod(file, 0o600);
    const existing = await readFile(file);
    if (existing.length !== 32) throw new Error("identity key has an invalid length");
    return existing;
  }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const key = randomBytes(32);
  try {
    const handle = await open(file, "wx", 0o600);
    try { await handle.writeFile(key); await handle.sync(); }
    finally { await handle.close(); }
    return key;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return readFile(file);
  }
}

function parseCookies(header = "") {
  const result = new Map();
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index > 0) result.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
  }
  return result;
}

// Render and Fly.io terminate TLS before the request reaches this process, so the socket is plain HTTP even though every
// browser request is HTTPS. Both platforms set these variables themselves inside their runtime; a request cannot.
export function onManagedPlatform(env = process.env) {
  return env.RENDER === "true" || (typeof env.FLY_APP_NAME === "string" && env.FLY_APP_NAME !== "");
}

export function createIdentityManager({
  dataDirectory = process.env.MOLECULE_DATA_DIR || resolve(process.cwd(), ".molecule-data"),
  secureCookies = process.env.NODE_ENV === "production" || onManagedPlatform(),
  signingSecret = process.env.MOLECULE_IDENTITY_SECRET,
  production = process.env.NODE_ENV === "production" || onManagedPlatform(),
  now = () => Date.now(),
} = {}) {
  let keyPromise;
  if (signingSecret !== undefined && signingSecret !== "") {
    const key = Buffer.from(signingSecret, "base64");
    if (key.length !== 32 || key.toString("base64") !== signingSecret) throw new Error("MOLECULE_IDENTITY_SECRET must be a base64-encoded 32-byte key");
    keyPromise = Promise.resolve(key);
  } else if (production) {
    throw new Error("MOLECULE_IDENTITY_SECRET must be configured for production");
  } else {
    keyPromise = readOrCreateKey(resolve(dataDirectory, ".identity-key"));
  }
  const sign = async (value, key = undefined) => createHmac("sha256", key || await keyPromise).update(value).digest();

  async function verify(req) {
    const key = await keyPromise;
    const token = parseCookies(req.headers.cookie).get(COOKIE) || "";
    const match = token.match(/^([A-Za-z0-9_-]{43})\.([0-9]{10,13})\.([A-Za-z0-9_-]{43})$/);
    if (!match) return null;
    const [, nonce, timestamp, encodedSignature] = match;
    const issuedAt = Number(timestamp);
    const expected = await sign(nonce + "." + timestamp, key);
    let provided;
    try { provided = Buffer.from(encodedSignature, "base64url"); } catch { provided = Buffer.alloc(0); }
    const fresh = Number.isSafeInteger(issuedAt) && issuedAt <= now() && now() - issuedAt <= MAX_AGE_SECONDS * 1000;
    if (fresh && provided.length === expected.length && timingSafeEqual(provided, expected)) {
      return { ownerId: (await sign("owner:" + nonce, key)).toString("hex"), newCookie: false };
    }
    return null;
  }

  async function issue(res) {
    const key = await keyPromise;
    const nonce = randomBytes(32).toString("base64url");
    const timestamp = String(now());
    const signature = (await sign(nonce + "." + timestamp, key)).toString("base64url");
    const cookie = `${COOKIE}=${nonce}.${timestamp}.${signature}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${MAX_AGE_SECONDS}${secureCookies ? "; Secure" : ""}`;
    res.setHeader("Set-Cookie", cookie);
    return { ownerId: (await sign("owner:" + nonce, key)).toString("hex"), newCookie: true };
  }

  return {
    // verify() never creates anything, so callers can rate-limit identity issuance *before* issue() mints a cookie.
    verify,
    issue,
    async getOrCreate(req, res) {
      return (await verify(req)) || issue(res);
    },
  };
}

export function isSameOriginMutation(req) {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (typeof origin !== "string" || typeof host !== "string") return false;
  try {
    const parsedOrigin = new URL(origin);
    const expectedProtocol = onManagedPlatform() || req.socket?.encrypted ? "https:" : "http:";
    if (parsedOrigin.host.toLowerCase() !== host.toLowerCase() || parsedOrigin.protocol !== expectedProtocol
        || parsedOrigin.username || parsedOrigin.password || parsedOrigin.pathname !== "/"
        || parsedOrigin.search || parsedOrigin.hash) return false;
  } catch { return false; }
  const fetchSite = req.headers["sec-fetch-site"];
  return fetchSite === undefined || fetchSite === "same-origin" || fetchSite === "none";
}
