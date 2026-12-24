// Persistence adapter for the Cloudflare Worker + D1 backend (see /worker). Same contract as supabase-store.mjs.
// Identity is an HttpOnly cookie that only the Worker can read or sign; this code never sees a token or a key. The browser
// only supplies a Cloudflare Turnstile token when a private workspace is first created (on the first save or import).
import { ScienceError } from "./engine.mjs";
import { contractError, storageNotConfigured, storageUnavailable } from "./store-contract.mjs";

export function createWorkerStore({ baseUrl = "", getTurnstileToken, fetchImpl = (...a) => globalThis.fetch(...a), configured = true } = {}) {
  let sessionReady = null; // memoised in-flight/complete session creation, cleared on 401

  async function call(path, { method = "GET", body } = {}) {
    if (!configured) throw storageNotConfigured();
    const headers = { accept: "application/json" };
    if (method !== "GET") headers["x-molecule-request"] = "1";   // required by the Worker's CSRF check
    if (body !== undefined) headers["content-type"] = "application/json";
    let response;
    try { response = await fetchImpl(`${baseUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: "same-origin" }); }
    catch { throw storageUnavailable("network"); }
    let payload = null;
    try { payload = await response.json(); } catch { /* non-JSON body */ }
    return { response, payload };
  }

  const failure = (response, payload) => payload?.error?.code
    ? contractError(payload.error.code, payload.error.message, response.status)
    : storageUnavailable(`HTTP ${response.status}`);

  async function ensureSession() {
    sessionReady ??= (async () => {
      const probe = await call("/api/session");
      if (probe.response.ok && probe.payload?.authenticated) return;
      if (typeof getTurnstileToken !== "function") throw new ScienceError("CHALLENGE_UNAVAILABLE", "Not saved: the bot check is not configured for this deployment.", "identity", { httpStatus: 503 });
      let token;
      try { token = await getTurnstileToken(); }
      catch (error) { throw error instanceof ScienceError ? error : new ScienceError("CHALLENGE_UNAVAILABLE", "Not saved: the bot check could not be completed. Check your connection and try again.", "identity", { httpStatus: 503 }); }
      const created = await call("/api/session", { method: "POST", body: { turnstileToken: token } });
      if (!created.response.ok) {
        const code = created.payload?.error?.code;
        if (code === "CHALLENGE_FAILED") throw new ScienceError(code, "Not saved: the bot check was not accepted. Please try again.", "identity", { httpStatus: 403 });
        throw failure(created.response, created.payload);
      }
    })().catch((error) => { sessionReady = null; throw error; });
    return sessionReady;
  }

  // Writes create the workspace on demand and retry once if the cookie was rejected (expired or cleared mid-session).
  async function write(path, options) {
    await ensureSession();
    let result = await call(path, options);
    if (result.response.status === 401) { sessionReady = null; await ensureSession(); result = await call(path, options); }
    if (!result.response.ok) throw failure(result.response, result.payload);
    return result.payload;
  }

  return {
    configured,
    async list() {
      const { response, payload } = await call("/api/user-molecules");
      if (response.status === 401) return [];             // no workspace yet: an empty collection, and no identity is created by reading
      if (!response.ok || !Array.isArray(payload?.molecules)) throw failure(response, payload);
      return payload.molecules;
    },
    async get(moleculeId) {
      const { response, payload } = await call(`/api/user-molecules/${encodeURIComponent(moleculeId)}`);
      if (response.status === 401) throw contractError("USER_MOLECULE_NOT_FOUND");
      if (!response.ok) throw failure(response, payload);
      return payload.molecule;
    },
    async save({ moleculeId, inputSmiles, displayName, seed, minimize }) {
      return (await write("/api/user-molecules", { method: "POST", body: { moleculeId, smiles: inputSmiles, displayName, seed, minimize } })).molecule;
    },
    async rename(moleculeId, displayName) {
      return (await write(`/api/user-molecules/${encodeURIComponent(moleculeId)}`, { method: "PATCH", body: { displayName } })).molecule;
    },
    async remove(moleculeId) { return write(`/api/user-molecules/${encodeURIComponent(moleculeId)}`, { method: "DELETE" }); },
    async importMany(inputs) {
      const payload = await write("/api/user-molecules/import", { method: "POST", body: { molecules: inputs.map(({ moleculeId, inputSmiles, displayName, seed, minimize }) => ({ moleculeId, smiles: inputSmiles, displayName, seed, minimize })) } });
      return payload.molecules;
    },
  };
}
