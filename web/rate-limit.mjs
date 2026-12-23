import { isIP } from "node:net";

// Client address used as a rate-limit key.
//
// On Render every public request reaches the service through Cloudflare. Cloudflare sets CF-Connecting-IP to the
// connecting client and rejects (HTTP 403) a request that already carries its own CF-Connecting-IP, so a caller cannot
// choose this value. X-Forwarded-For is deliberately never read: Cloudflare and Render *append* to it, which leaves
// the leftmost entries under the caller's control. Requests without a valid CF-Connecting-IP (Render's internal
// health probe, or anything unexpected) fall back to the socket peer, which is a single shared bucket: that fails
// closed rather than letting a header pick the bucket.
//
// On Fly.io the only path to the application is Fly Proxy, which adds Fly-Client-IP. Fly's documentation does not say
// that a client-supplied Fly-Client-IP is overwritten, so the header is trusted ONLY when the operator has set
// MOLECULE_TRUST_FLY_CLIENT_IP=true after confirming that behaviour on the live deployment, and only inside a Fly
// Machine (FLY_APP_NAME is set by the platform). A missing or malformed value falls back to the shared socket bucket.
// Anywhere else (local development, plain Docker) forwarding headers are ignored entirely.
export function flyClientIpTrusted(env = process.env) {
  return typeof env.FLY_APP_NAME === "string" && env.FLY_APP_NAME !== "" && env.MOLECULE_TRUST_FLY_CLIENT_IP === "true";
}

export function clientAddress(req, { isRender = process.env.RENDER === "true", isFly = flyClientIpTrusted() } = {}) {
  const socket = normalizeAddress(req.socket?.remoteAddress) || "unknown";
  if (isFly) {
    const flyAddress = req.headers["fly-client-ip"];
    return (typeof flyAddress === "string" && normalizeAddress(flyAddress.trim())) || socket;
  }
  if (!isRender) return socket;
  const edgeAddress = req.headers["cf-connecting-ip"];
  return (typeof edgeAddress === "string" && normalizeAddress(edgeAddress.trim())) || socket;
}

// One bucket per IPv4 address, but per /64 for IPv6: a single customer routinely controls a whole /64, so keying on the
// full address would let one client mint unlimited "new" addresses. IPv4-mapped IPv6 is folded onto its IPv4 address.
export function normalizeAddress(value) {
  if (typeof value !== "string") return undefined;
  const version = isIP(value);
  if (version === 4) return value;
  if (version !== 6) return undefined;
  const mapped = value.toLowerCase().match(/^(?:0{0,4}:){0,5}ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped && isIP(mapped[1]) === 4) return mapped[1];
  const groups = expandIpv6(value.split("%")[0]);
  if (!groups) return undefined;
  return groups.slice(0, 4).map((group) => group.toString(16)).join(":") + "::/64";
}

function expandIpv6(address) {
  let text = address.toLowerCase();
  const tail = text.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (tail) {
    const octets = tail[1].split(".").map(Number);
    if (octets.some((octet) => octet > 255)) return undefined;
    text = text.slice(0, -tail[1].length)
      + ((octets[0] << 8) | octets[1]).toString(16) + ":" + ((octets[2] << 8) | octets[3]).toString(16);
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const parse = (part) => (part === "" ? [] : part.split(":").map((group) => parseInt(group, 16)));
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 2 ? missing < 0 : missing !== 0) return undefined;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill(0), ...rest];
  return groups.length === 8 && groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff) ? groups : undefined;
}

// Fixed-window counters in a bounded Map. Memory is capped at maxEntries buckets: expired buckets are swept on a cadence
// and when full; if the map is still full of live buckets the least recently started one is dropped. These counters
// are per process (see RATE_RULES note below).
export function createRateLimiter({ now = () => Date.now(), maxEntries = 8192, cleanupEvery = 64 } = {}) {
  const buckets = new Map();
  let calls = 0;

  function prune(time) {
    for (const [key, bucket] of buckets) {
      if (time - bucket.start >= bucket.windowMs) buckets.delete(key);
    }
  }

  return {
    consume(key, { limit, windowMs }) {
      const time = now();
      calls += 1;
      if (calls % cleanupEvery === 0) prune(time);
      let bucket = buckets.get(key);
      if (!bucket || time - bucket.start >= bucket.windowMs) {
        buckets.delete(key); // re-insert so Map order tracks when each window started
        if (buckets.size >= maxEntries) {
          prune(time);
          if (buckets.size >= maxEntries) {
            const oldest = buckets.keys().next().value;
            if (oldest !== undefined) buckets.delete(oldest);
          }
        }
        bucket = { start: time, count: 0, windowMs };
        buckets.set(key, bucket);
      }
      bucket.count += 1;
      if (bucket.count <= limit) return { allowed: true, retryAfter: 0 };
      return { allowed: false, retryAfter: Math.max(1, Math.ceil((bucket.start + bucket.windowMs - time) / 1000)) };
    },
    prune() { prune(now()); },
    get size() { return buckets.size; },
  };
}

// All counters live in this process's memory, so the limits are per instance. MOLECULE must therefore stay a single
// instance (Render Free is always one); running several instances would multiply every allowance by the instance
// count, and a restart or free-tier spin-down resets them. PostgreSQL quotas remain the hard, shared backstop.
export const RATE_RULES = Object.freeze({
  compare: { limit: 30, windowMs: 60_000 },
  create: { limit: 5, windowMs: 10 * 60_000 }, // per browser identity (and address)
  custom: { limit: 60, windowMs: 60_000 },
  library: { limit: 120, windowMs: 60_000 },
  publicIp: { limit: 120, windowMs: 60_000 },
  owner: { limit: 90, windowMs: 60_000 },
  // Deleting the cookie must not reset these: they are keyed on the network address only.
  issueIp: { limit: 20, windowMs: 10 * 60_000 },
  issueIpDaily: { limit: 100, windowMs: 24 * 60 * 60_000 },
  createIp: { limit: 10, windowMs: 10 * 60_000 },
  createIpDaily: { limit: 40, windowMs: 24 * 60 * 60_000 },
  // Backstop if an address were ever spoofable: caps total creation (and so database growth) across every client.
  createGlobal: { limit: 120, windowMs: 60 * 60_000 },
  // Health checks have their own generous bucket so they can never be starved by, or starve, API traffic.
  healthIp: { limit: 120, windowMs: 60_000 },
});

// The complete request policy. Address-scoped and identity-scoped counters sit in separate bounded tables so that a
// flood of throw-away identities cannot evict the address counters that make cookie deletion pointless.
export function createApiLimits({ now = () => Date.now(), maxEntries = 8192 } = {}) {
  const byAddress = createRateLimiter({ now, maxEntries });
  const byIdentity = createRateLimiter({ now, maxEntries });
  const global = createRateLimiter({ now, maxEntries: 8 });
  const first = (checks) => {
    for (const [limiter, key, rule] of checks) {
      const result = limiter.consume(key, rule);
      if (!result.allowed) return result;
    }
    return { allowed: true, retryAfter: 0 };
  };
  return {
    health: (ip) => first([[byAddress, `health:${ip}`, RATE_RULES.healthIp]]),
    // Before any identity exists: general address limit, then the cookie-independent issuance limits.
    issueIdentity: (ip) => first([
      [byAddress, `ip:${ip}`, RATE_RULES.publicIp],
      [byAddress, `issue:${ip}`, RATE_RULES.issueIp],
      [byAddress, `issue-day:${ip}`, RATE_RULES.issueIpDaily],
    ]),
    request: ({ ip, ownerId, category, isNewIdentity = false }) => {
      const checks = [];
      if (!isNewIdentity) checks.push([byAddress, `ip:${ip}`, RATE_RULES.publicIp]); // already counted by issueIdentity
      checks.push([byIdentity, `owner:${ownerId}`, RATE_RULES.owner]);
      if (category === "create") {
        checks.push(
          [byAddress, `create-ip:${ip}`, RATE_RULES.createIp],
          [byAddress, `create-ip-day:${ip}`, RATE_RULES.createIpDaily],
          [global, "create", RATE_RULES.createGlobal],
          [byIdentity, `create:${ownerId}:${ip}`, RATE_RULES.create],
        );
      } else {
        checks.push([byIdentity, `${category}:${ownerId}:${ip}`, RATE_RULES[category]]);
      }
      return first(checks);
    },
    prune() { byAddress.prune(); byIdentity.prune(); global.prune(); },
    get sizes() { return { address: byAddress.size, identity: byIdentity.size }; },
  };
}
