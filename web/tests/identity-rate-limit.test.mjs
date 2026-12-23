import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createIdentityManager, isSameOriginMutation, onManagedPlatform } from "../identity-core.mjs";
import { clientAddress, createRateLimiter } from "../rate-limit.mjs";

test("identity is server-issued, signed, persistent, and stored in an HttpOnly SameSite cookie", async () => {
  const folder = await mkdtemp(join(tmpdir(), "molecule-identity-"));
  try {
    let time = 1_800_000_000_000;
    const manager = createIdentityManager({ dataDirectory: folder, secureCookies: true, production: false, now: () => time });
    const firstResponse = { headers: {}, setHeader(name, value) { this.headers[name] = value; } };
    const first = await manager.getOrCreate({ headers: {} }, firstResponse);
    const cookie = firstResponse.headers["Set-Cookie"];
    assert.match(cookie, /^molecule_session=/);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    assert.match(cookie, /Secure/);
    assert.equal(first.newCookie, true);

    const token = cookie.split(";")[0];
    const secondResponse = { headers: {}, setHeader(name, value) { this.headers[name] = value; } };
    const second = await manager.getOrCreate({ headers: { cookie: token } }, secondResponse);
    assert.equal(second.ownerId, first.ownerId);
    assert.equal(second.newCookie, false);
    assert.equal(secondResponse.headers["Set-Cookie"], undefined);

    const otherManager = createIdentityManager({ dataDirectory: folder, secureCookies: true, production: false, now: () => time });
    assert.equal((await otherManager.getOrCreate({ headers: { cookie: token } }, {})).ownerId, first.ownerId);
    const forged = await manager.getOrCreate({ headers: { cookie: "molecule_session=" + "A".repeat(43) + ".1800000000000." + "A".repeat(43) } }, { setHeader() {} });
    assert.notEqual(forged.ownerId, first.ownerId);
    time += 366 * 24 * 60 * 60 * 1000;
    const expired = await manager.getOrCreate({ headers: { cookie: token } }, { setHeader() {} });
    assert.notEqual(expired.ownerId, first.ownerId);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

test("production identity requires an externally configured 32-byte secret", async () => {
  assert.throws(() => createIdentityManager({ production: true, signingSecret: undefined }), /must be configured for production/);
  assert.throws(() => createIdentityManager({ production: true, signingSecret: "too-short" }), /base64-encoded 32-byte key/);
  const manager = createIdentityManager({ production: true, signingSecret: Buffer.alloc(32, 7).toString("base64") });
  const response = { headers: {}, setHeader(name, value) { this.headers[name] = value; } };
  const first = await manager.getOrCreate({ headers: {} }, response);
  const second = await manager.getOrCreate({ headers: { cookie: response.headers["Set-Cookie"].split(";")[0] } }, {});
  assert.equal(second.ownerId, first.ownerId);
});

test("state changes require same-origin browser provenance", () => {
  assert.equal(isSameOriginMutation({ headers: { origin: "http://molecule.example", host: "molecule.example", "sec-fetch-site": "same-origin" } }), true);
  assert.equal(isSameOriginMutation({ headers: { origin: "https://molecule.example", host: "molecule.example" } }), false);
  assert.equal(isSameOriginMutation({ headers: { origin: "http://evil.example", host: "molecule.example" } }), false);
  assert.equal(isSameOriginMutation({ headers: { host: "molecule.example" } }), false);
  assert.equal(isSameOriginMutation({ headers: { origin: "http://molecule.example", host: "molecule.example", "sec-fetch-site": "cross-site" } }), false);
});

test("rate limiter returns retry time, expires entries, and remains bounded", () => {
  let time = 1000;
  const limiter = createRateLimiter({ now: () => time, maxEntries: 2, cleanupEvery: 2 });
  assert.deepEqual(limiter.consume("user-a", { limit: 1, windowMs: 1000 }), { allowed: true, retryAfter: 0 });
  assert.deepEqual(limiter.consume("user-a", { limit: 1, windowMs: 1000 }), { allowed: false, retryAfter: 1 });
  limiter.consume("user-b", { limit: 1, windowMs: 1000 });
  assert.ok(limiter.size <= 2);
  time += 1001;
  limiter.prune();
  assert.equal(limiter.size, 0);
});

test("caller forwarding headers cannot spoof local rate-limit identity", () => {
  const req = { headers: { "x-forwarded-for": "198.51.100.9", "cf-connecting-ip": "198.51.100.10" }, socket: { remoteAddress: "127.0.0.1" } };
  assert.equal(clientAddress(req, { isRender: false }), "127.0.0.1");
  assert.equal(clientAddress(req, { isRender: true }), "198.51.100.10");
  req.headers["cf-connecting-ip"] = "not-an-ip";
  assert.equal(clientAddress(req, { isRender: true }), "127.0.0.1");
});

async function withEnv(values, fn) {
  const saved = {};
  for (const key of Object.keys(values)) saved[key] = process.env[key];
  try {
    for (const [key, value] of Object.entries(values)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}

test("on Fly (TLS terminated by the proxy) only an https same-host Origin is accepted", async () => {
  await withEnv({ FLY_APP_NAME: "molecule", RENDER: undefined }, () => {
    const post = (origin, extra = {}) => isSameOriginMutation({ headers: { origin, host: "molecule.fly.dev", "sec-fetch-site": "same-origin", ...extra }, socket: {} });
    assert.equal(post("https://molecule.fly.dev"), true);
    assert.equal(post("http://molecule.fly.dev"), false, "plain-http Origin refused");
    assert.equal(post("https://evil.example"), false);
    assert.equal(post("https://molecule.fly.dev.evil.example"), false);
    assert.equal(post("https://user:pw@molecule.fly.dev"), false);
    assert.equal(post("https://molecule.fly.dev/path"), false);
    assert.equal(post("https://molecule.fly.dev", { "sec-fetch-site": "cross-site" }), false);
    assert.equal(isSameOriginMutation({ headers: { host: "molecule.fly.dev" }, socket: {} }), false, "missing Origin refused");
  });
});

test("outside a managed platform the Origin protocol still follows the socket", async () => {
  await withEnv({ FLY_APP_NAME: undefined, RENDER: undefined }, () => {
    assert.equal(onManagedPlatform(), false);
    assert.equal(isSameOriginMutation({ headers: { origin: "http://localhost:4173", host: "localhost:4173" }, socket: {} }), true);
    assert.equal(isSameOriginMutation({ headers: { origin: "https://localhost:4173", host: "localhost:4173" }, socket: {} }), false);
    assert.equal(isSameOriginMutation({ headers: { origin: "https://molecule.example", host: "molecule.example" }, socket: { encrypted: true } }), true);
  });
  await withEnv({ FLY_APP_NAME: "", RENDER: undefined }, () => assert.equal(onManagedPlatform(), false));
  await withEnv({ FLY_APP_NAME: undefined, RENDER: "true" }, () => assert.equal(onManagedPlatform(), true));
});

test("identity cookies on Fly are HttpOnly, SameSite=Strict and Secure, and the signing secret is mandatory", async () => {
  await withEnv({ FLY_APP_NAME: "molecule", RENDER: undefined, NODE_ENV: undefined }, async () => {
    assert.throws(() => createIdentityManager({ signingSecret: undefined }), /must be configured for production/);
    const manager = createIdentityManager({ signingSecret: Buffer.alloc(32, 3).toString("base64") });
    const response = { headers: {}, setHeader(name, value) { this.headers[name] = value; } };
    await manager.getOrCreate({ headers: {} }, response);
    const cookie = response.headers["Set-Cookie"];
    assert.match(cookie, /^molecule_session=/);
    for (const attribute of ["HttpOnly", "SameSite=Strict", "Secure", "Path=/"]) assert.ok(cookie.includes(attribute), `${attribute} present`);
  });
});
