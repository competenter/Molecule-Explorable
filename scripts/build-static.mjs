#!/usr/bin/env node
// Assembles the deployable static site into ./dist. Needs `npm ci` in web/ (3Dmol and Kekule.js are vendored from npm).
// Environment (all optional, all PUBLIC values; never put a secret here):
//   STORAGE_BACKEND               "cloudflare" (default) or "supabase"
//   TURNSTILE_SITE_KEY            cloudflare: the Turnstile widget's public site key
//   SUPABASE_URL                  supabase: https://<project-ref>.supabase.co
//   SUPABASE_PUBLISHABLE_KEY      supabase: the project's publishable (anon) key
import { cp, mkdir, readFile, rm, writeFile, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const web = resolve(root, "web");
const dist = resolve(root, "dist");
const need = async (path) => { try { await stat(path); } catch { throw new Error(`Missing ${path}. Run "npm ci" in web/ first.`); } };

const kekule = resolve(web, "node_modules/kekule/dist");
const dmol = resolve(web, "node_modules/3dmol/build/3Dmol-min.js");
await need(kekule); await need(dmol);

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
for (const file of ["index.html", "styles.css", "library-core.mjs", "custom-core.mjs", "renderer-core.mjs", "drawing-editor.mjs", "import-core.mjs"]) await cp(resolve(web, file), resolve(dist, file));
await cp(resolve(web, "src"), resolve(dist, "src"), { recursive: true });
await mkdir(resolve(dist, "vendor"), { recursive: true });
await cp(dmol, resolve(dist, "vendor/3Dmol-min.js"));
// Open Babel (GPL-2.0) and InChI builds ship inside the Kekule.js package but the drawing editor uses only Indigo (Apache-2.0): leave them out.
const unused = /\/(openbabel|inchi)[^/]*$|obStructureGenerator/;
await cp(kekule, resolve(dist, "vendor/kekule"), { recursive: true, filter: (source) => !unused.test(source.replaceAll("\\", "/")) });
// Licence texts that must accompany the binaries (see licenses/THIRD_PARTY_NOTICES.md).
await cp(resolve(root, "licenses"), resolve(dist, "licenses"), { recursive: true });
for (const [from, to] of [["node_modules/3dmol/LICENSE", "3Dmol-LICENSE.txt"], ["node_modules/kekule/LICENSE", "Kekule-LICENSE.txt"]]) await cp(resolve(web, from), resolve(dist, "licenses", to));
await cp(resolve(root, "LICENSE"), resolve(dist, "licenses/MOLECULE-LICENSE.txt"));

const backend = process.env.STORAGE_BACKEND ?? "cloudflare";
if (!["cloudflare", "supabase"].includes(backend)) throw new Error('STORAGE_BACKEND must be "cloudflare" or "supabase".');
const url = process.env.SUPABASE_URL ?? "";
const key = process.env.SUPABASE_PUBLISHABLE_KEY ?? "";
const siteKey = process.env.TURNSTILE_SITE_KEY ?? "";
if (backend === "supabase") {
  if (/service_role|sb_secret_/i.test(key) || (key.split(".")[1] && /"role"\s*:\s*"service_role"/.test(Buffer.from(key.split(".")[1], "base64url").toString("utf8")))) {
    throw new Error("Refusing to build: SUPABASE_PUBLISHABLE_KEY looks like a privileged (service-role/secret) key.");
  }
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(url)) console.warn("Warning: SUPABASE_URL is missing or malformed; cloud saving will report 'not configured'.");
}
if (backend === "cloudflare" && !siteKey) console.warn("Warning: TURNSTILE_SITE_KEY is not set; saving will report that the bot check is not configured.");
const config = backend === "supabase" ? { storage: "supabase", supabaseUrl: url, supabasePublishableKey: key } : { storage: "cloudflare", turnstileSiteKey: siteKey };
await writeFile(resolve(dist, "config.json"), JSON.stringify(config, null, 2));
const template = await readFile(resolve(root, "static-headers.template"), "utf8");
const csp = backend === "supabase"
  ? { SCRIPT_EXTRA: "", CONNECT_EXTRA: url ? ` ${url}` : "", FRAME_SRC: "'none'" }
  : { SCRIPT_EXTRA: " https://challenges.cloudflare.com", CONNECT_EXTRA: "", FRAME_SRC: "https://challenges.cloudflare.com" };
await writeFile(resolve(dist, "_headers"), Object.entries(csp).reduce((t, [k, v]) => t.replaceAll(`__${k}__`, v), template));
console.log(`Built ${dist} (storage: ${backend})`);
