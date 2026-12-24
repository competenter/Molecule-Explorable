#!/usr/bin/env node
// Static asset checks for ./dist (run after scripts/build-static.mjs). Exits non-zero on any failure.
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const dist = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist");
const failures = [];
const check = (ok, message) => { if (!ok) failures.push(message); };
const walk = async (dir) => (await Promise.all((await readdir(dir, { withFileTypes: true })).map((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)])))).flat();

const files = await walk(dist);
check(files.length <= 20000, `${files.length} files exceeds the 20,000-file static asset limit`);
let largest = { size: 0 };
for (const f of files) { const { size } = await stat(f); if (size > largest.size) largest = { f, size }; }
check(largest.size < 25 * 1024 * 1024, `${largest.f} is ${largest.size} bytes, over the 25 MiB per-file limit`);
for (const f of files) check(!/(\.map|\.env[^/]*|\.pem|\.key|\.crt|\.p12)$/i.test(f), `forbidden file shipped: ${relative(dist, f)}`);

for (const required of ["index.html", "config.json", "_headers", "src/app.mjs", "src/science/rdkit/molecule_wasm.js", "src/science/rdkit/molecule_wasm.wasm", "src/science/science-worker.mjs", "vendor/3Dmol-min.js", "vendor/kekule/kekule.min.js", "import-core.mjs", "licenses/THIRD_PARTY_NOTICES.md", "licenses/RDKit-BSD-3-Clause.txt", "licenses/Boost-1.0.txt", "licenses/zlib.txt", "licenses/Apache-2.0.txt", "licenses/3Dmol-LICENSE.txt", "licenses/Kekule-LICENSE.txt", "licenses/MOLECULE-LICENSE.txt", "vendor/kekule/extra/indigo.wasm"]) {
  check(files.includes(join(dist, required)), `missing ${required}`);
}

// The RDKit notice must be present, intact, and the GPL-licensed Open Babel build must not ship.
check(!files.some((f) => /openbabel|inchi\.(js|wasm)|obStructureGenerator/.test(f)), "GPL/unused Open Babel or InChI files were shipped");
const rdkitNotice = await readFile(join(dist, "licenses/RDKit-BSD-3-Clause.txt"), "utf8").catch(() => "");
check(/BSD 3-Clause/.test(rdkitNotice) && /Rational Discovery LLC/.test(rdkitNotice) && /Neither the name of the copyright holder/.test(rdkitNotice), "RDKit BSD-3-Clause notice missing or altered");
check(/RDKit/.test(await readFile(join(dist, "licenses/THIRD_PARTY_NOTICES.md"), "utf8").catch(() => "")), "third-party notices missing");

// No secret material may reach the browser bundle.
const textual = files.filter((f) => /\.(m?js|html|json|css)$/.test(f) && !f.includes(`${join(dist, "vendor")}`));
for (const f of textual) {
  const text = await readFile(f, "utf8");
  for (const needle of ["SESSION_SECRET", "TURNSTILE_SECRET", "service_role", "sb_secret_", "DATABASE_URL", "BEGIN PRIVATE KEY"]) check(!text.includes(needle), `${relative(dist, f)} contains "${needle}"`);
}

const config = JSON.parse(await readFile(join(dist, "config.json"), "utf8"));
check(["cloudflare", "supabase"].includes(config.storage), "config.json storage must be cloudflare or supabase");
check(Object.keys(config).every((k) => ["storage", "turnstileSiteKey", "supabaseUrl", "supabasePublishableKey"].includes(k)), "config.json has unexpected keys");

const headers = await readFile(join(dist, "_headers"), "utf8");
const csp = headers.match(/Content-Security-Policy: (.*)/)?.[1] ?? "";
check(!csp.includes("__"), "unreplaced placeholder in CSP");
for (const d of ["default-src 'self'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "'wasm-unsafe-eval'"]) check(csp.includes(d), `CSP lacks ${d}`);
check(!/script-src[^;]*\*/.test(csp), "CSP script-src must not contain a wildcard");
if (config.storage === "cloudflare") {
  check(/connect-src 'self';/.test(csp), "cloudflare CSP connect-src must be 'self' only");
  check(csp.includes("script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval' https://challenges.cloudflare.com;"), "cloudflare CSP must allow Turnstile script only");
  check(csp.includes("frame-src https://challenges.cloudflare.com;"), "cloudflare CSP must allow the Turnstile frame");
} else {
  check(/connect-src 'self'( https:\/\/[a-z0-9-]+\.supabase\.co| http:\/\/(127\.0\.0\.1|localhost):\d+)?;/.test(csp), "supabase CSP connect-src must be 'self' plus the project origin");
  check(csp.includes("frame-src 'none';"), "supabase CSP must not allow frames");
}
for (const h of ["X-Content-Type-Options: nosniff", "Referrer-Policy:", "Strict-Transport-Security:"]) check(headers.includes(h), `missing header ${h}`);

// Every static import of the application's modules must resolve inside dist.
const importRe = /(?:import|export)\s[^'"]*?from\s*['"](\.[^'"]+)['"]|import\(['"](\.[^'"]+)['"]\)|new URL\(['"](\.[^'"]+)['"],\s*import\.meta\.url\)/g;
const seen = new Set(); const queue = [join(dist, "src/app.mjs"), join(dist, "src/science/science-worker.mjs")];
while (queue.length) {
  const file = queue.pop(); if (seen.has(file)) continue; seen.add(file);
  check(files.includes(file), `unresolved import: ${relative(dist, file)}`); if (!files.includes(file)) continue;
  const text = await readFile(file, "utf8");
  for (const m of text.matchAll(importRe)) { const spec = m[1] ?? m[2] ?? m[3]; if (/\.m?js$/.test(spec)) queue.push(resolve(dirname(file), spec)); }
}

console.log(`${files.length} files, largest ${largest.size} bytes (${relative(dist, largest.f)}), ${seen.size} modules reachable from the app and worker, storage=${config.storage}`);
if (failures.length) { console.error(failures.map((f) => `FAIL: ${f}`).join("\n")); process.exit(1); }
console.log("static asset checks passed");
