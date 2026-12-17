import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createReadStream, existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createScienceProxy } from "./proxy-core.mjs";
import { createIdentityManager } from "./identity-core.mjs";
import { clientAddress, createApiLimits } from "./rate-limit.mjs";
import { createHealthProbe } from "./health-core.mjs";
import { createApiHandler } from "./api-routes.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const root = resolve(here, "..");
const webRoot = resolve(here);
const kekuleDist = resolve(webRoot, "node_modules/kekule/dist");
const python = resolve(root, ".venv-molecule-verified/bin/python");
const dataDirectory = process.env.MOLECULE_DATA_DIR || resolve(root, ".molecule-data");
process.env.MOLECULE_DATA_DIR = dataDirectory;
const apiPort = Number(process.env.MOLECULE_API_PORT || 8765);
const webPort = Number(process.env.PORT || 4173);
const webHost = process.env.HOST || "127.0.0.1";
if (!existsSync(python)) throw new Error("Pinned project Python environment not found: " + python);

const api = spawn(python, ["-m", "molecule_science", "--host", "127.0.0.1", "--port", String(apiPort)], {
  cwd: root,
  stdio: "inherit",
});
let stopping = false;
let storageMonitor;
let server;
function stop(signal = "SIGTERM") {
  if (!stopping) {
    stopping = true;
    if (storageMonitor) clearInterval(storageMonitor);
    if (server?.listening) {
      server.close();
      // Idle or never-used browser sockets must not hold the process open past the platform's stop timeout.
      server.closeIdleConnections();
      setTimeout(() => server.closeAllConnections(), 1500).unref();
    }
    api.kill(signal);
  }
}
process.on("SIGINT", () => stop());
process.on("SIGTERM", () => stop());
api.on("exit", (code, signal) => {
  if (!stopping) {
    console.error("Scientific service exited (" + (signal || code || "unknown") + ").");
    process.exitCode = code || 1;
    stop();
  }
});

const mime = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

async function sendFile(res, file) {
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error("not a file");
    res.writeHead(200, { "Content-Type": mime[extname(file)] || "application/octet-stream", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    createReadStream(file).pipe(res);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("Not found");
  }
}

const proxy = createScienceProxy();
const identities = createIdentityManager({ dataDirectory });
const limits = createApiLimits();
// Expired counters are also swept on use; this timer keeps the tables small while the service is idle.
setInterval(() => limits.prune(), 60_000).unref();
const handleApi = createApiHandler({
  proxy, identities, limits, clientAddress, apiPort,
  health: createHealthProbe({ port: apiPort }),
});
async function logStorageUsage() {
  try {
    const response = await fetch(`http://127.0.0.1:${apiPort}/internal/storage-usage`, { signal: AbortSignal.timeout(2000) });
    if (!response.ok) return;
    const payload = await response.json();
    const storage = payload?.storage;
    if (Number.isSafeInteger(storage?.customRecordsBytes) && Number.isSafeInteger(storage?.customRecordsLimitBytes)) {
      console.log("MOLECULE persistent storage", { customRecordsBytes: storage.customRecordsBytes, quotaBytes: storage.customRecordsLimitBytes });
    }
  } catch (error) {
    console.error("MOLECULE storage usage check failed", { errorType: error?.name || "Error" });
  }
}
storageMonitor = setInterval(logStorageUsage, 5 * 60 * 1000);
storageMonitor.unref();
server = createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url || "/", "http://" + (req.headers.host || "127.0.0.1")); }
  catch { res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" }).end("Bad request"); return; }
  try { if (await handleApi(req, res, url)) return; }
  catch (error) {
    console.error("MOLECULE request handling failed", { errorType: error?.name || "Error" });
    if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "The request could not be completed." } }));
    else res.end();
    return;
  }
  if (url.pathname.startsWith("/vendor/kekule/")) {
    let relative;
    try { relative = decodeURIComponent(url.pathname.slice("/vendor/kekule/".length)); }
    catch { res.writeHead(400).end("Invalid path"); return; }
    const file = resolve(kekuleDist, relative);
    if (!file.startsWith(kekuleDist + sep)) { res.writeHead(403).end("Forbidden"); return; }
    return sendFile(res, file);
  }
  if (url.pathname === "/vendor/3Dmol-min.js") return sendFile(res, resolve(webRoot, "node_modules/3dmol/build/3Dmol-min.js"));
  let path;
  try { path = decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname); }
  catch { res.writeHead(400).end("Invalid path"); return; }
  const file = resolve(webRoot, "." + path);
  if (file !== webRoot && !file.startsWith(webRoot + sep)) { res.writeHead(403).end("Forbidden"); return; }
  await sendFile(res, file);
});

server.listen(webPort, webHost, () => console.log("MOLECULE is ready at http://" + webHost + ":" + webPort));
server.on("error", (error) => {
  console.error("Web server could not start (" + (error.name || "Error") + ").");
  stop();
  process.exitCode = 1;
});
server.on("close", () => stop());
