import assert from "node:assert/strict";
import { createServer } from "node:http";
import { request as httpRequest } from "node:http";
import test from "node:test";
import { createScienceProxy } from "../proxy-core.mjs";

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return server.address().port;
}

async function close(server) {
  if (!server.listening) return;
  await new Promise((resolve) => server.close(resolve));
}

async function closedPort() {
  const server = createServer();
  const port = await listen(server);
  await close(server);
  return port;
}

async function withProxy({ upstreamPort, fetchImpl = globalThis.fetch, timeoutMs = 1000, logger = () => {} }) {
  const proxy = createScienceProxy({ fetchImpl, timeoutMs, logger });
  const server = createServer((req, res) => proxy(req, res, upstreamPort, "/api/test"));
  const port = await listen(server);
  try {
    const response = await fetch("http://127.0.0.1:" + port + "/api/test");
    const body = await response.text();
    return { status: response.status, body, json: JSON.parse(body) };
  } finally {
    await close(server);
  }
}

async function withUpstream(handler, run) {
  const server = createServer(handler);
  const port = await listen(server);
  try { return await run(port); }
  finally { await close(server); }
}

async function postThroughProxy(upstreamPort, { headers = {}, body, chunks, maxBodyBytes = 8, beforeForward, ownerId } = {}) {
  const proxy = createScienceProxy();
  const server = createServer((req, res) => proxy(req, res, upstreamPort, "/api/test", { maxBodyBytes, beforeForward, ownerId }));
  const port = await listen(server);
  try {
    return await new Promise((resolve, reject) => {
      const req = httpRequest({ hostname: "127.0.0.1", port, path: "/api/test", method: "POST", headers }, (res) => {
        const parts = [];
        res.on("data", (chunk) => parts.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts).toString() }));
      });
      req.on("error", reject);
      if (chunks) for (const chunk of chunks) req.write(chunk);
      else if (body) req.write(body);
      req.end();
    });
  } finally { await close(server); }
}

function assertSanitized(result, secret) {
  assert.equal(result.body.includes(secret), false);
  assert.equal(Object.hasOwn(result.json.error, "detail"), false);
  assert.equal(Object.hasOwn(result.json.error, "stack"), false);
}

test("backend unavailable HTTP response is sanitized", async () => {
  const result = await withUpstream((req, res) => {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "private host 10.2.3.4", detail: "/srv/private" } }));
  }, (upstreamPort) => withProxy({ upstreamPort }));
  assert.equal(result.status, 502);
  assert.equal(result.json.error.code, "SCIENCE_SERVICE_FAILURE");
  assertSanitized(result, "10.2.3.4");
  assertSanitized(result, "/srv/private");
});

test("storage quota and storage outage keep their status and codes with fixed text only", async () => {
  for (const [status, code, secret] of [[507, "STORAGE_LIMIT_REACHED", "owner abc quota detail"], [503, "PERSISTENCE_UNAVAILABLE", "db host 10.0.0.9"]]) {
    const result = await withUpstream((req, res) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code, message: secret, detail: "/srv/private" } }));
    }, (upstreamPort) => withProxy({ upstreamPort }));
    assert.equal(result.status, status);
    assert.equal(result.json.error.code, code);
    assertSanitized(result, secret);
    assertSanitized(result, "/srv/private");
  }
  const spoof = await withUpstream((req, res) => {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "STORAGE_LIMIT_REACHED", message: "x" } }));
  }, (upstreamPort) => withProxy({ upstreamPort }));
  assert.equal(spoof.status, 502, "only the matching status/code pair is passed through");
});

test("connection refusal returns generic 503 and safe diagnostic", async () => {
  const diagnostics = [];
  const result = await withProxy({ upstreamPort: await closedPort(), logger: (entry) => diagnostics.push(entry) });
  assert.equal(result.status, 503);
  assert.equal(result.json.error.code, "SCIENCE_SERVICE_UNAVAILABLE");
  assertSanitized(result, "ECONNREFUSED");
  assert.deepEqual(diagnostics, [{ errorType: "TypeError" }]);
});

test("upstream timeout returns generic 504", async () => {
  await withUpstream((req, res) => { res.writeHead(200); res.flushHeaders(); }, async (upstreamPort) => {
    const result = await withProxy({ upstreamPort, timeoutMs: 30 });
    assert.equal(result.status, 504);
    assert.equal(result.json.error.code, "SCIENCE_SERVICE_TIMEOUT");
    assertSanitized(result, "TimeoutError");
  });
});

test("unexpected network exception is not returned or logged with its message", async () => {
  const diagnostics = [];
  const result = await withProxy({
    upstreamPort: 12345,
    fetchImpl: async () => { throw new Error("secret socket detail and /private/path"); },
    logger: (entry) => diagnostics.push(entry),
  });
  assert.equal(result.status, 503);
  assertSanitized(result, "secret socket detail");
  assertSanitized(result, "/private/path");
  assert.deepEqual(diagnostics, [{ errorType: "Error" }]);
});

test("malformed successful upstream body returns generic 502", async () => {
  const result = await withUpstream((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("malformed private payload");
  }, (upstreamPort) => withProxy({ upstreamPort }));
  assert.equal(result.status, 502);
  assert.equal(result.json.error.code, "SCIENCE_SERVICE_INVALID_RESPONSE");
  assertSanitized(result, "private payload");
});

test("upstream server error details are removed", async () => {
  const result = await withUpstream((req, res) => {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "private traceback", detail: "secret database host" } }));
  }, (upstreamPort) => withProxy({ upstreamPort }));
  assert.equal(result.status, 502);
  assert.equal(result.json.error.code, "SCIENCE_SERVICE_FAILURE");
  assertSanitized(result, "private traceback");
  assertSanitized(result, "secret database host");
});

test("upstream validation failures retain status but not internal details", async () => {
  const result = await withUpstream((req, res) => {
    res.writeHead(422, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "BAD_INPUT", message: "private internal detail" } }));
  }, (upstreamPort) => withProxy({ upstreamPort }));
  assert.equal(result.status, 422);
  assert.equal(result.json.error.code, "SCIENCE_REQUEST_REJECTED");
  assertSanitized(result, "private internal detail");
});

test("successful JSON response is forwarded", async () => {
  const expected = { status: "ok", value: 42 };
  const result = await withUpstream((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(expected));
  }, (upstreamPort) => withProxy({ upstreamPort }));
  assert.equal(result.status, 200);
  assert.deepEqual(result.json, expected);
});

test("declared oversized Content-Length is rejected before forwarding", async () => {
  let forwarded = 0;
  const result = await withUpstream((req, res) => { forwarded += 1; res.end("{}"); }, (upstreamPort) =>
    postThroughProxy(upstreamPort, { headers: { "content-length": "9", "content-type": "application/json" }, body: "123456789" }));
  assert.equal(result.status, 413);
  assert.equal(JSON.parse(result.body).error.code, "REQUEST_TOO_LARGE");
  assert.equal(forwarded, 0);
});

test("chunked oversized body is rejected during streaming and not forwarded", async () => {
  let forwarded = 0;
  let rateChecked = 0;
  const result = await withUpstream((req, res) => { forwarded += 1; res.end("{}"); }, (upstreamPort) =>
    postThroughProxy(upstreamPort, { headers: { "transfer-encoding": "chunked", "content-type": "application/json" }, chunks: ["1234", "5678", "9"], beforeForward: () => { rateChecked += 1; return true; } }));
  assert.equal(result.status, 413);
  assert.equal(JSON.parse(result.body).error.code, "REQUEST_TOO_LARGE");
  assert.equal(forwarded, 0);
  assert.equal(rateChecked, 0);
});

test("valid bounded body reaches upstream and malformed request receives sanitized error", async () => {
  const outcomes = await withUpstream((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      if (Buffer.concat(chunks).toString() !== "{bad") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ received: true }));
      } else {
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "internal parser detail /srv/app" } }));
      }
    });
  }, async (upstreamPort) => ({
    valid: await postThroughProxy(upstreamPort, { headers: { "content-length": "2" }, body: "{}" }),
    malformed: await postThroughProxy(upstreamPort, { headers: { "content-length": "4" }, body: "{bad" }),
  }));
  assert.equal(outcomes.valid.status, 200);
  assert.deepEqual(JSON.parse(outcomes.valid.body), { received: true });
  assert.equal(outcomes.malformed.status, 400);
  assert.equal(outcomes.malformed.body.includes("/srv/app"), false);
});

test("client-supplied owner headers are replaced by the server-derived identity", async () => {
  const owner = "a".repeat(64);
  const result = await withUpstream((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ owner: req.headers["x-molecule-owner"] }));
  }, (upstreamPort) => postThroughProxy(upstreamPort, {
    headers: { "content-length": "2", "x-molecule-owner": "spoofed-client-owner" },
    body: "{}",
    ownerId: owner,
  }));
  assert.equal(result.status, 200);
  assert.equal(JSON.parse(result.body).owner, owner);
});
