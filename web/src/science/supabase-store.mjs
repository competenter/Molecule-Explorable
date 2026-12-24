// Cloud persistence over Supabase's documented REST endpoints, using only the project URL and the *publishable* key.
// No service-role key, database password or signing secret exists in (or can reach) this file. Identity is a Supabase
// anonymous user; every table access is authorised by PostgreSQL (row-level security + SECURITY DEFINER functions in
// supabase/migrations), never by this code.
import { ScienceError } from "./engine.mjs";
import { STORE_ERRORS as ERROR_MAP, contractError, storageNotConfigured, storageUnavailable } from "./store-contract.mjs";

const SESSION_KEY = "molecule.supabase.session";
const EXPIRY_MARGIN_SECONDS = 60;

export function createSupabaseStore({ url, publishableKey, fetchImpl = (...a) => globalThis.fetch(...a), storage = globalThis.localStorage, now = () => Date.now() / 1000 } = {}) {
  // Only a hosted Supabase project (https) or the local Supabase CLI stack (http, loopback) is accepted.
  const configured = typeof url === "string" && /^(https:\/\/[a-z0-9-]+\.supabase\.co|http:\/\/(127\.0\.0\.1|localhost):\d{2,5})$/.test(url) && typeof publishableKey === "string" && publishableKey.length > 20;
  let session = null;
  let signingIn = null;

  const unavailable = storageUnavailable;

  async function call(path, { method = "GET", body, headers = {}, auth = true } = {}) {
    if (!configured) throw storageNotConfigured();
    const h = { apikey: publishableKey, ...headers };
    if (auth) h.Authorization = `Bearer ${(await ensureSession()).access_token}`;
    if (body !== undefined) h["content-type"] = "application/json";
    let response;
    try { response = await fetchImpl(`${url}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }); }
    catch { throw unavailable("network"); }
    let payload = null;
    try { payload = await response.json(); } catch { /* empty or non-JSON body */ }
    return { response, payload };
  }

  function remember(next) {
    session = { access_token: next.access_token, refresh_token: next.refresh_token, expires_at: next.expires_at ?? Math.floor(now() + (next.expires_in ?? 3600)) };
    try { storage?.setItem(SESSION_KEY, JSON.stringify(session)); } catch { /* private mode: identity lasts for this tab only */ }
    return session;
  }

  async function ensureSession() {
    if (!session) {
      try { const saved = JSON.parse(storage?.getItem(SESSION_KEY) ?? "null"); if (saved?.access_token && saved?.refresh_token) session = saved; } catch { session = null; }
    }
    if (session && session.expires_at - EXPIRY_MARGIN_SECONDS > now()) return session;
    signingIn ??= (async () => {
      try {
        if (session?.refresh_token) {
          const { response, payload } = await call("/auth/v1/token?grant_type=refresh_token", { method: "POST", body: { refresh_token: session.refresh_token }, auth: false });
          if (response.ok && payload?.access_token) return remember(payload);
          session = null;
        }
        // Anonymous sign-in: a new private workspace for this browser.
        const { response, payload } = await call("/auth/v1/signup", { method: "POST", body: { data: {}, gotrue_meta_security: {} }, auth: false });
        if (response.status === 429) throw new ScienceError("RATE_LIMITED", "Too many new workspaces were created from this network. Please try again later.", "identity", { httpStatus: 429 });
        if (!response.ok || !payload?.access_token) throw new ScienceError("IDENTITY_UNAVAILABLE", "The application could not initialize a private workspace.", "identity", { httpStatus: 503 });
        return remember(payload);
      } finally { signingIn = null; }
    })();
    return signingIn;
  }

  function failure(response, payload) {
    const code = payload?.message;
    if (ERROR_MAP[code]) return contractError(code);
    if (response.status === 400 && payload?.code === "23514") return new ScienceError("INVALID_REQUEST", "The molecule name or structure is outside the supported limits.", "validate-request");
    if (response.status === 401 || response.status === 403) { session = null; try { storage?.removeItem(SESSION_KEY); } catch { /* ignore */ } return new ScienceError("AUTH_REQUIRED", ERROR_MAP.AUTH_REQUIRED[1], "identity", { httpStatus: 401 });
    }
    return unavailable(`HTTP ${response.status}`);
  }

  const toRow = (r) => ({ moleculeId: r.molecule_id, inputSmiles: r.input_smiles, displayName: r.display_name, seed: r.seed, minimize: r.minimize, createdAt: r.created_at, updatedAt: r.updated_at });
  const rpc = async (name, body) => {
    const { response, payload } = await call(`/rest/v1/rpc/${name}`, { method: "POST", body });
    if (!response.ok) throw failure(response, payload);
    return payload;
  };

  return {
    configured,
    async list() {
      const { response, payload } = await call("/rest/v1/user_molecules?select=molecule_id,input_smiles,display_name,seed,minimize,created_at,updated_at&order=molecule_id.asc");
      if (!response.ok || !Array.isArray(payload)) throw failure(response, payload);
      return payload.map(toRow);
    },
    async get(moleculeId) {
      const { response, payload } = await call(`/rest/v1/user_molecules?select=molecule_id,input_smiles,display_name,seed,minimize,created_at,updated_at&molecule_id=eq.${encodeURIComponent(moleculeId)}`);
      if (!response.ok || !Array.isArray(payload)) throw failure(response, payload);
      if (payload.length !== 1) throw new ScienceError("USER_MOLECULE_NOT_FOUND", ERROR_MAP.USER_MOLECULE_NOT_FOUND[1], "user-molecule", { httpStatus: 404, details: { moleculeId } });
      return toRow(payload[0]);
    },
    async save({ moleculeId, inputSmiles, displayName, seed, minimize }) {
      return toRow(await rpc("save_user_molecule", { p_molecule_id: moleculeId, p_input_smiles: inputSmiles, p_display_name: displayName, p_seed: seed, p_minimize: minimize }));
    },
    async rename(moleculeId, displayName) { return toRow(await rpc("rename_user_molecule", { p_molecule_id: moleculeId, p_display_name: displayName })); },
    async remove(moleculeId) { await rpc("delete_user_molecule", { p_molecule_id: moleculeId }); return { deleted: true, moleculeId }; },
  };
}
