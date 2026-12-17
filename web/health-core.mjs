// Readiness probe for /api/health.
//
// Render requests the health path every few seconds and requires a 2xx/3xx within five seconds. The probe asks the
// loopback chemistry service for a cheap connectivity check (SELECT 1 on PostgreSQL; nothing on disk) and shares one
// result between callers: at most one upstream probe is in flight, and a result is reused for a few seconds, so
// anonymous health traffic costs at most one database round trip per ttl no matter how often it is requested.
// The public response is fixed text; nothing from the upstream body (storage totals, driver text) is ever forwarded.
export function createHealthProbe({
  fetchImpl = globalThis.fetch,
  port,
  now = () => Date.now(),
  okTtlMs = 5000,
  failTtlMs = 2000,
  timeoutMs = 3000, // comfortably inside Render's five-second health-check window
} = {}) {
  let cached; // { ok, expires }
  let inFlight;

  async function probe() {
    try {
      const response = await fetchImpl(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(timeoutMs) });
      await response.arrayBuffer().catch(() => undefined); // drain; content is intentionally ignored
      return response.status === 200;
    } catch {
      return false;
    }
  }

  return {
    async check() {
      if (cached && now() < cached.expires) return cached.ok;
      if (!inFlight) {
        inFlight = probe().then((ok) => {
          cached = { ok, expires: now() + (ok ? okTtlMs : failTtlMs) };
          return ok;
        }).finally(() => { inFlight = undefined; });
      }
      return inFlight;
    },
  };
}

export const HEALTH_BODIES = Object.freeze({
  ok: JSON.stringify({ status: "ok" }),
  unavailable: JSON.stringify({ status: "unavailable" }),
});

export function sendHealth(res, healthy, { head = false } = {}) {
  if (res.writableEnded) return;
  const body = healthy ? HEALTH_BODIES.ok : HEALTH_BODIES.unavailable;
  res.writeHead(healthy ? 200 : 503, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(body)),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...(healthy ? {} : { "Retry-After": "5" }),
  });
  res.end(head ? undefined : body);
}
