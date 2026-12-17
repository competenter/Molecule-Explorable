import { sendError } from "./proxy-core.mjs";
import { isSameOriginMutation } from "./identity-core.mjs";
import { sendHealth } from "./health-core.mjs";

const CUSTOM_ROUTE = /^\/api\/v1\/user-molecules\/(user-[0-9a-f-]{36})$/;
const LIBRARY_ITEM = /^\/api\/v1\/library\/[a-z0-9]+(?:-[a-z0-9]+)*$/;

function tooManyRequests(res, result) {
  sendError(res, 429, "RATE_LIMITED", "Too many requests. Please try again later.", { "Retry-After": String(result.retryAfter) });
}

// Handles every /api route. Returns true when it wrote (or started) a response, false for "not an API route I own".
// Order of work for a request: cheap structural checks, then address and identity rate limits, and only then
// body buffering, chemistry and database work.
export function createApiHandler({ proxy, identities, limits, health, clientAddress, apiPort }) {
  async function limited(req, res, path, { category, bodyLimit = 4096 }) {
    const hasBody = ["POST", "PATCH"].includes(req.method);
    if (hasBody && req.headers["content-length"] !== undefined) {
      const declaredLength = req.headers["content-length"];
      if (!/^\d+$/.test(declaredLength)) {
        req.resume();
        sendError(res, 400, "INVALID_CONTENT_LENGTH", "Request Content-Length is invalid.");
        return;
      }
      if (!Number.isSafeInteger(Number(declaredLength)) || Number(declaredLength) > bodyLimit) {
        req.resume();
        sendError(res, 413, "REQUEST_TOO_LARGE", "Request body exceeds the supported size limit.");
        return;
      }
    }
    if (["POST", "PATCH", "DELETE"].includes(req.method) && !isSameOriginMutation(req)) {
      sendError(res, 403, "CROSS_ORIGIN_REQUEST_REJECTED", "This state-changing request must come from the same origin.");
      req.resume();
      return;
    }
    const ip = clientAddress(req);
    let identity;
    let isNewIdentity = false;
    try {
      identity = await identities.verify(req);
      if (!identity) {
        // No valid cookie. Whether the browser never had one or just deleted it, minting a new identity is charged to
        // its network address, and refused (without a Set-Cookie) once that address has had its share.
        const issuing = limits.issueIdentity(ip);
        if (!issuing.allowed) {
          req.resume();
          tooManyRequests(res, issuing);
          return;
        }
        identity = await identities.issue(res);
        isNewIdentity = true;
      }
    } catch (error) {
      console.error("MOLECULE identity initialization failed", { errorType: error?.name || "Error" });
      sendError(res, 503, "IDENTITY_UNAVAILABLE", "The application could not initialize a private workspace.");
      req.resume();
      return;
    }
    const verdict = limits.request({ ip, ownerId: identity.ownerId, category, isNewIdentity });
    if (!verdict.allowed) {
      req.resume();
      res.removeHeader("Set-Cookie"); // a refused request must not hand out a fresh identity
      tooManyRequests(res, verdict);
      return;
    }
    return proxy(req, res, apiPort, path, { ownerId: identity.ownerId, maxBodyBytes: bodyLimit });
  }

  return async function handle(req, res, url) {
    const { pathname } = url;
    if (pathname === "/api/health" && (req.method === "GET" || req.method === "HEAD")) {
      const verdict = limits.health(clientAddress(req));
      if (!verdict.allowed) {
        tooManyRequests(res, verdict);
        return true;
      }
      sendHealth(res, await health.check(), { head: req.method === "HEAD" });
      return true;
    }
    if (pathname === "/api/v1/library" && req.method === "GET") { await limited(req, res, "/v1/library", { category: "library" }); return true; }
    if (LIBRARY_ITEM.test(pathname) && req.method === "GET") { await limited(req, res, pathname.slice(4), { category: "library" }); return true; }
    if (pathname === "/api/v1/compare" && req.method === "POST") { await limited(req, res, "/v1/compare", { category: "compare", bodyLimit: 4096 }); return true; }
    if (pathname === "/api/v1/user-molecules" && req.method === "GET") { await limited(req, res, "/v1/user-molecules", { category: "custom" }); return true; }
    if (pathname === "/api/v1/user-molecules" && req.method === "POST") { await limited(req, res, "/v1/user-molecules", { category: "create", bodyLimit: 8192 }); return true; }
    const customRoute = pathname.match(CUSTOM_ROUTE);
    if (customRoute && ["GET", "PATCH", "DELETE"].includes(req.method)) {
      await limited(req, res, "/v1/user-molecules/" + customRoute[1], { category: "custom", bodyLimit: 4096 });
      return true;
    }
    if (pathname.startsWith("/api/")) {
      res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { code: "NOT_FOUND", message: "Route not found." } }));
      return true;
    }
    return false;
  };
}
