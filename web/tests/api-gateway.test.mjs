import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import test from "node:test";
import { createApiHandler } from "../api-routes.mjs";
import { createHealthProbe } from "../health-core.mjs";
import { createIdentityManager } from "../identity-core.mjs";
import { createScienceProxy } from "../proxy-core.mjs";
import { clientAddress, createApiLimits, flyClientIpTrusted, normalizeAddress, RATE_RULES } from "../rate-limit.mjs";

const SECRET = Buffer.alloc(32, 9).toString("base64");

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}
const close = (server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });

// Real HTTP in front of a stub of the loopback chemistry service.
async function harness({ isRender = false, isFly = false, upstreamHealth = () => [200, { status: "ok" }], limitsOptions = {}, healthOptions = {} } = {}) {
  const clock = { time: 1_800_000_000_000 };
  const now = () => clock.time;
  const upstream = { hits: [], health: 0, healthHandler: upstreamHealth };
  const stub = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      if (req.url === "/health") {
        upstream.health += 1;
        const [status, payload] = upstream.healthHandler();
        res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
        return;
      }
      upstream.hits.push({ method: req.method, url: req.url, owner: req.headers["x-molecule-owner"] });
      res.writeHead(req.method === "POST" && req.url === "/v1/user-molecules" ? 201 : 200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
    });
  });
  const upstreamPort = await listen(stub);
  const limits = createApiLimits({ now, ...limitsOptions });
  const handle = createApiHandler({
    proxy: createScienceProxy({ logger: () => {} }),
    identities: createIdentityManager({ signingSecret: SECRET, production: true, secureCookies: false, now }),
    limits,
    clientAddress: (req) => clientAddress(req, { isRender, isFly }),
    health: createHealthProbe({ port: upstreamPort, now, ...healthOptions }),
    apiPort: upstreamPort,
  });
  const web = createServer(async (req, res) => {
    const url = new URL(req.url, "http://" + req.headers.host);
    if (!(await handle(req, res, url))) res.writeHead(404).end();
  });
  const port = await listen(web);
  return {
    clock, limits, upstream,
    async stop() { await close(web); await close(stub); },
    // A browser: keeps its cookie unless told to "delete" it.
    browser(extraHeaders = {}) {
      const state = { cookie: "" };
      return {
        state,
        deleteCookies() { state.cookie = ""; },
        send(method, path, body, headers = {}) {
          return new Promise((resolve, reject) => {
            const payload = body === undefined ? undefined : JSON.stringify(body);
            const req = httpRequest({
              host: "127.0.0.1", port, method, path,
              headers: {
                ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
                ...(method === "GET" ? {} : { origin: `http://127.0.0.1:${port}` }),
                ...(state.cookie ? { cookie: state.cookie } : {}),
                ...extraHeaders, ...headers,
              },
            }, (res) => {
              let text = "";
              res.on("data", (chunk) => { text += chunk; });
              res.on("end", () => {
                const set = res.headers["set-cookie"]?.[0];
                if (set) state.cookie = set.split(";")[0];
                resolve({ status: res.statusCode, headers: res.headers, text, set });
              });
            });
            req.on("error", reject);
            req.end(payload);
          });
        },
      };
    },
  };
}

const CREATE = { smiles: "CCO", displayName: "Ethanol" };

test("deleting the cookie does not reset the creation limit", async () => {
  const h = await harness();
  try {
    const browser = h.browser();
    let accepted = 0;
    let denied;
    for (let i = 0; i < 30 && !denied; i++) {
      browser.deleteCookies(); // every attempt looks like a brand-new browser
      const response = await browser.send("POST", "/api/v1/user-molecules", CREATE);
      if (response.status === 429) denied = response; else { assert.equal(response.status, 201); accepted += 1; }
    }
    assert.equal(accepted, RATE_RULES.createIp.limit, "per-address creation ceiling applies across fresh identities");
    assert.ok(denied, "creation was eventually refused");
    assert.match(denied.headers["retry-after"], /^[1-9][0-9]*$/);
    assert.equal(JSON.parse(denied.text).error.code, "RATE_LIMITED");
    assert.equal(denied.set, undefined, "a refused request does not mint an identity");
    assert.equal(h.upstream.hits.filter((hit) => hit.method === "POST").length, accepted, "refused requests never reached chemistry or the database");
    // The window passes: allowed again, but only because time passed, not because of cookies.
    h.clock.time += RATE_RULES.createIp.windowMs + 1000;
    assert.equal((await browser.send("POST", "/api/v1/user-molecules", CREATE)).status, 201);
  } finally { await h.stop(); }
});

test("repeated identity issuance is limited per address and does not mint cookies once refused", async () => {
  const h = await harness();
  try {
    const browser = h.browser();
    const holder = h.browser();
    assert.equal((await holder.send("GET", "/api/v1/library")).status, 200); // one existing, valid identity
    let issued = 1;
    let refused;
    for (let i = 0; i < 60 && !refused; i++) {
      browser.deleteCookies();
      const response = await browser.send("GET", "/api/v1/library");
      if (response.status === 429) refused = response; else { assert.ok(response.set); issued += 1; }
    }
    assert.equal(issued, RATE_RULES.issueIp.limit);
    assert.ok(refused);
    assert.equal(refused.set, undefined);
    assert.match(refused.headers["retry-after"], /^[1-9][0-9]*$/);
    // Someone who already has a valid identity is not locked out by the issuance ceiling.
    assert.equal((await holder.send("GET", "/api/v1/user-molecules")).status, 200);
    // And the allowance returns when the window ends.
    h.clock.time += RATE_RULES.issueIp.windowMs + 1000;
    assert.equal((await browser.send("GET", "/api/v1/library")).status, 200);
  } finally { await h.stop(); }
});

test("per-identity creation limit is retained", async () => {
  const h = await harness();
  try {
    const browser = h.browser();
    for (let i = 0; i < RATE_RULES.create.limit; i++) assert.equal((await browser.send("POST", "/api/v1/user-molecules", CREATE)).status, 201);
    const denied = await browser.send("POST", "/api/v1/user-molecules", CREATE);
    assert.equal(denied.status, 429);
    assert.match(denied.headers["retry-after"], /^[1-9][0-9]*$/);
  } finally { await h.stop(); }
});

test("outside Render, caller-supplied forwarding headers cannot pick a rate-limit bucket", async () => {
  const h = await harness({ isRender: false });
  try {
    let accepted = 0;
    for (let i = 0; i < 25; i++) {
      const browser = h.browser({ "x-forwarded-for": `203.0.113.${i + 1}`, "cf-connecting-ip": `198.51.100.${i + 1}`, "true-client-ip": `192.0.2.${i + 1}`, "x-real-ip": `192.0.2.${i + 100}` });
      if ((await browser.send("POST", "/api/v1/user-molecules", CREATE)).status === 201) accepted += 1;
    }
    assert.equal(accepted, RATE_RULES.createIp.limit);
  } finally { await h.stop(); }
});

test("on Render, only Cloudflare's CF-Connecting-IP selects the bucket; X-Forwarded-For never does", async () => {
  const h = await harness({ isRender: true });
  try {
    // An attacker rotating X-Forwarded-For (leftmost entry is caller-controlled) stays in one bucket: the socket peer.
    let accepted = 0;
    for (let i = 0; i < 25; i++) {
      const browser = h.browser({ "x-forwarded-for": `203.0.113.${i + 1}, 10.0.0.1` });
      if ((await browser.send("POST", "/api/v1/user-molecules", CREATE)).status === 201) accepted += 1;
    }
    assert.equal(accepted, RATE_RULES.createIp.limit);
    // A garbage CF-Connecting-IP is ignored, not trusted.
    const garbage = h.browser({ "cf-connecting-ip": "not-an-ip" });
    assert.equal((await garbage.send("POST", "/api/v1/user-molecules", CREATE)).status, 429);
    // Genuine, distinct clients (as Cloudflare would label them) keep separate allowances.
    const other = h.browser({ "cf-connecting-ip": "198.51.100.77" });
    assert.equal((await other.send("POST", "/api/v1/user-molecules", CREATE)).status, 201);
  } finally { await h.stop(); }
});

test("a global creation ceiling backstops every address together", async () => {
  const h = await harness({ isRender: true });
  try {
    let accepted = 0;
    const attempts = 160; // fixed on purpose: a distinct address each time, so only the global ceiling can stop them
    assert.ok(RATE_RULES.createGlobal.limit < attempts);
    for (let i = 0; i < attempts; i++) {
      const browser = h.browser({ "cf-connecting-ip": `198.51.${Math.floor(i / 200)}.${(i % 200) + 1}` });
      if ((await browser.send("POST", "/api/v1/user-molecules", CREATE)).status === 201) accepted += 1;
    }
    assert.equal(accepted, RATE_RULES.createGlobal.limit);
  } finally { await h.stop(); }
});

test("IPv6 clients share one bucket per /64 and IPv4-mapped addresses fold onto IPv4", () => {
  assert.equal(normalizeAddress("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), normalizeAddress("2001:db8:1:2::1"));
  assert.notEqual(normalizeAddress("2001:db8:1:2::1"), normalizeAddress("2001:db8:1:3::1"));
  assert.equal(normalizeAddress("::ffff:203.0.113.5"), "203.0.113.5");
  assert.equal(normalizeAddress("203.0.113.5"), "203.0.113.5");
  assert.equal(normalizeAddress("2001:db8::"), normalizeAddress("2001:0db8:0:0:0:0:0:1"));
  for (const bad of ["", "999.1.1.1", "1.2.3", "2001:db8::1::2", "javascript:alert(1)", undefined, 5]) assert.equal(normalizeAddress(bad), undefined);
  const req = { headers: { "cf-connecting-ip": "2001:db8:5:6:1:2:3:4" }, socket: { remoteAddress: "10.0.0.9" } };
  assert.equal(clientAddress(req, { isRender: true }), normalizeAddress("2001:db8:5:6::9"));
});

test("rate-limit tables are bounded and expire old entries", () => {
  const clock = { time: 5_000_000 };
  const limits = createApiLimits({ now: () => clock.time, maxEntries: 50 });
  for (let i = 0; i < 5000; i++) limits.request({ ip: `10.${i >> 8}.${i & 255}.1`, ownerId: `owner-${i}`, category: "create" });
  assert.ok(limits.sizes.address <= 50, `address table ${limits.sizes.address}`);
  assert.ok(limits.sizes.identity <= 50, `identity table ${limits.sizes.identity}`);
  clock.time += 25 * 60 * 60_000;
  limits.prune();
  assert.deepEqual(limits.sizes, { address: 0, identity: 0 });
});

test("a flood of throw-away identities cannot evict an address's counters", () => {
  const clock = { time: 5_000_000 };
  const limits = createApiLimits({ now: () => clock.time, maxEntries: 20 });
  for (let i = 0; i < RATE_RULES.createIp.limit; i++) assert.equal(limits.request({ ip: "203.0.113.9", ownerId: "a".repeat(64), category: "create" }).allowed || i >= RATE_RULES.create.limit, true);
  for (let i = 0; i < 1000; i++) limits.request({ ip: "203.0.113.9", ownerId: `junk-${i}`, category: "custom" });
  assert.equal(limits.request({ ip: "203.0.113.9", ownerId: "fresh", category: "create" }).allowed, false, "address create counter survived identity churn");
});

test("health: cheap, sanitized, cached, and rate limited", async () => {
  const h = await harness({ upstreamHealth: () => [200, { status: "ok", service: "x", storage: { customRecordsBytes: 123456, customRecordsLimitBytes: 999 }, db: "postgres://secret@host/db" }] });
  try {
    const browser = h.browser();
    const first = await browser.send("GET", "/api/health");
    assert.equal(first.status, 200);
    assert.equal(first.text, JSON.stringify({ status: "ok" }), "only generic status is exposed");
    assert.equal(first.headers["cache-control"], "no-store");
    assert.equal(first.set, undefined, "health never issues an identity");
    for (let i = 0; i < 40; i++) assert.equal((await browser.send("GET", "/api/health")).status, 200);
    assert.equal(h.upstream.health, 1, "41 requests cost one upstream probe");
    const head = await browser.send("HEAD", "/api/health");
    assert.equal(head.status, 200);
    assert.equal(head.text, "");
  } finally { await h.stop(); }
});

test("health: reports an unavailable database as a generic 503 and recovers", async () => {
  let status = 503;
  const h = await harness({ upstreamHealth: () => [status, status === 200 ? { status: "ok" } : { status: "unavailable", detail: "FATAL: password authentication failed for user postgres" }] });
  try {
    const browser = h.browser();
    const down = await browser.send("GET", "/api/health");
    assert.equal(down.status, 503);
    assert.equal(down.text, JSON.stringify({ status: "unavailable" }));
    assert.doesNotMatch(down.text, /password|postgres|FATAL/i);
    status = 200;
    assert.equal((await browser.send("GET", "/api/health")).status, 503, "failure is cached only briefly");
    h.clock.time += 2100;
    assert.equal((await browser.send("GET", "/api/health")).status, 200, "recovers on the next probe");
  } finally { await h.stop(); }
});

test("health: an unreachable chemistry service is a generic 503, not a hang or a crash", async () => {
  const h = await harness();
  try {
    await close(createServer()); // no-op safety
    const dead = createApiHandler({
      proxy: createScienceProxy({ logger: () => {} }), identities: createIdentityManager({ signingSecret: SECRET, production: true }),
      limits: createApiLimits(), clientAddress: () => "127.0.0.1", apiPort: 1,
      health: createHealthProbe({ port: 1, timeoutMs: 500 }),
    });
    const web = createServer(async (req, res) => { await dead(req, res, new URL(req.url, "http://x")); });
    const port = await listen(web);
    const response = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { status: "unavailable" });
    await close(web);
  } finally { await h.stop(); }
});

test("health: Render's probe cadence is never limited, while a flood is", async () => {
  const h = await harness();
  try {
    const browser = h.browser();
    // Render probes every few seconds; model one every 2 seconds for 10 minutes.
    for (let i = 0; i < 300; i++) {
      h.clock.time += 2000;
      assert.equal((await browser.send("GET", "/api/health")).status, 200, `probe ${i}`);
    }
    // Health traffic never consumes the API budget of the same address.
    assert.equal((await browser.send("GET", "/api/v1/library")).status, 200);
    // A burst far above any probe cadence is refused with Retry-After.
    let limited;
    for (let i = 0; i < RATE_RULES.healthIp.limit + 5 && !limited; i++) {
      const response = await browser.send("GET", "/api/health");
      if (response.status === 429) limited = response;
    }
    assert.ok(limited, "a flood is rate limited");
    assert.match(limited.headers["retry-after"], /^[1-9][0-9]*$/);
    // API traffic is not starved by the health bucket.
    assert.equal((await browser.send("GET", "/api/v1/library")).status, 200);
  } finally { await h.stop(); }
});

test("unknown API routes and mismatched methods are 404, and cross-origin mutations are refused before limits", async () => {
  const h = await harness();
  try {
    const browser = h.browser();
    assert.equal((await browser.send("GET", "/api/v1/nope")).status, 404);
    assert.equal((await browser.send("GET", "/api/internal/storage-usage")).status, 404, "loopback-only metric is not routable");
    const cross = await browser.send("POST", "/api/v1/user-molecules", CREATE, { origin: "http://evil.example" });
    assert.equal(cross.status, 403);
    assert.equal(cross.set, undefined);
  } finally { await h.stop(); }
});

test("with a trusted Fly-Client-IP each address has its own limits and other forwarding headers are ignored", async () => {
  const h = await harness({ isFly: true });
  try {
    const attempt = async (flyIp, extra = {}) => {
      const browser = h.browser({ "fly-client-ip": flyIp, ...extra });
      return browser.send("POST", "/api/v1/user-molecules", CREATE);
    };
    // One address exhausts its own ceiling, even though every request varies X-Forwarded-For / CF-Connecting-IP.
    let accepted = 0;
    let denied;
    for (let i = 0; i < 30 && !denied; i++) {
      const response = await attempt("203.0.113.7", { "x-forwarded-for": `198.51.100.${i}`, "cf-connecting-ip": `192.0.2.${i}` });
      if (response.status === 429) denied = response; else { assert.equal(response.status, 201); accepted += 1; }
    }
    assert.equal(accepted, RATE_RULES.createIp.limit);
    assert.ok(denied, "address 203.0.113.7 was limited");
    // A different address is unaffected.
    assert.equal((await attempt("203.0.113.8")).status, 201);
  } finally { await h.stop(); }
});

test("without explicit trust a Fly-Client-IP header cannot choose the rate-limit bucket", async () => {
  const h = await harness({ isFly: false });
  try {
    let accepted = 0;
    let denied;
    for (let i = 0; i < 30 && !denied; i++) {
      const browser = h.browser({ "fly-client-ip": `203.0.113.${i + 1}` }); // a forger rotating addresses
      const response = await browser.send("POST", "/api/v1/user-molecules", CREATE);
      if (response.status === 429) denied = response; else { assert.equal(response.status, 201); accepted += 1; }
    }
    assert.equal(accepted, RATE_RULES.createIp.limit, "rotating a forged header does not buy extra allowance");
    assert.ok(denied);
  } finally { await h.stop(); }
});

test("Fly-Client-IP is trusted only inside a Fly Machine and only when the operator enabled it", () => {
  assert.equal(flyClientIpTrusted({}), false);
  assert.equal(flyClientIpTrusted({ FLY_APP_NAME: "molecule" }), false);
  assert.equal(flyClientIpTrusted({ MOLECULE_TRUST_FLY_CLIENT_IP: "true" }), false);
  assert.equal(flyClientIpTrusted({ FLY_APP_NAME: "", MOLECULE_TRUST_FLY_CLIENT_IP: "true" }), false);
  assert.equal(flyClientIpTrusted({ FLY_APP_NAME: "molecule", MOLECULE_TRUST_FLY_CLIENT_IP: "1" }), false);
  assert.equal(flyClientIpTrusted({ FLY_APP_NAME: "molecule", MOLECULE_TRUST_FLY_CLIENT_IP: "true" }), true);
});

test("clientAddress under Fly accepts one valid Fly-Client-IP and fails closed to the socket otherwise", () => {
  const request = (headers) => ({ headers, socket: { remoteAddress: "172.16.0.2" } });
  assert.equal(clientAddress(request({ "fly-client-ip": "198.51.100.10" }), { isFly: true }), "198.51.100.10");
  assert.equal(clientAddress(request({ "fly-client-ip": " 198.51.100.10 " }), { isFly: true }), "198.51.100.10");
  assert.equal(clientAddress(request({ "fly-client-ip": "2001:db8:5:6:1:2:3:4" }), { isFly: true }), normalizeAddress("2001:db8:5:6::9"));
  for (const bad of ["not-an-ip", "198.51.100.10, 203.0.113.1", "", "999.1.1.1"]) {
    assert.equal(clientAddress(request({ "fly-client-ip": bad }), { isFly: true }), "172.16.0.2", `rejects ${bad}`);
  }
  assert.equal(clientAddress(request({}), { isFly: true }), "172.16.0.2");
  // Other platforms' and generic forwarding headers carry no weight on Fly.
  assert.equal(clientAddress(request({ "cf-connecting-ip": "198.51.100.10", "x-forwarded-for": "198.51.100.11" }), { isFly: true }), "172.16.0.2");
  // Not trusted: the header is ignored entirely.
  assert.equal(clientAddress(request({ "fly-client-ip": "198.51.100.10" }), { isFly: false, isRender: false }), "172.16.0.2");
});
