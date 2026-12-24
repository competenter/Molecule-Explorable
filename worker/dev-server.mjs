#!/usr/bin/env node
// Local-only development server: serves ../dist with its generated security headers and forwards /api/* to the real Worker
// running in workerd (Miniflare) with a disposable IN-MEMORY D1 database. Turnstile verification is stubbed: any non-empty
// token is accepted, so this proves the wiring, NOT Cloudflare's production challenge or rate limiting.
//   node dev-server.mjs [port]      (GET /__dev/api?up=0 makes /api/* fail like a dead network; up=1 restores it)
//        (build first:  STORAGE_BACKEND=cloudflare TURNSTILE_SITE_KEY=1x00000000000000000000AA node ../scripts/build-static.mjs)
import { createReadStream, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { startWorker } from "./test/harness.mjs";

const root = resolve(fileURLToPath(new URL("../dist", import.meta.url)));
const port = Number(process.argv[2] ?? 8794);
const headers = {};
for (const line of readFileSync(join(root, "_headers"), "utf8").split("\n")) { const m = line.match(/^  ([A-Za-z-]+): (.*)$/); if (m && m[1] !== "Cache-Control") headers[m[1]] = m[2]; }
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".json": "application/json", ".svg": "image/svg+xml" };
const worker = await startWorker({ acceptAnyToken: true, extraBindings: { TURNSTILE_HOSTNAMES: "molecule.example" } }); // the stub reports this hostname
let apiUp = true; // /__dev/api?up=0|1 simulates the Worker being unreachable, for manual failure-mode checks (local only)

createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname === "/__dev/api") { apiUp = url.searchParams.get("up") !== "0"; return res.writeHead(200).end(apiUp ? "api up" : "api down"); }
  if (url.pathname.startsWith("/api/")) {
    if (!apiUp) return req.socket.destroy();
    const body = ["GET", "HEAD"].includes(req.method) ? undefined : await new Promise((ok) => { const c = []; req.on("data", (d) => c.push(d)); req.on("end", () => ok(Buffer.concat(c))); });
    const out = await worker.mf.dispatchFetch(url, { method: req.method, headers: req.headers, body });
    const h = {}; out.headers.forEach((v, k) => { if (k !== "set-cookie") h[k] = v; });
    const cookies = out.headers.getSetCookie?.() ?? []; if (cookies.length) h["set-cookie"] = cookies;
    res.writeHead(out.status, h); return res.end(Buffer.from(await out.arrayBuffer()));
  }
  const file = normalize(join(root, url.pathname === "/" ? "/index.html" : url.pathname));
  if (!file.startsWith(root)) return res.writeHead(403).end();
  try { statSync(file); } catch { return res.writeHead(404).end("Not found"); }
  res.writeHead(200, { ...headers, "content-type": types[extname(file)] ?? "application/octet-stream" }); createReadStream(file).pipe(res);
}).listen(port, "127.0.0.1", () => console.log(`MOLECULE dev server (in-memory D1, stubbed Turnstile) at http://127.0.0.1:${port}`));
