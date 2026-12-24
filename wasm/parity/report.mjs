// Prints the scientific parity report: WebAssembly RDKit vs native RDKit (arm64 and x86_64), same release.
// Usage (from web/):  node ../wasm/parity/report.mjs
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const web = resolve(here, "../../web/src/science");
const init = (await import(pathToFileURL(resolve(web, "rdkit/molecule_wasm.js")).href)).default;
const { createEngine, ScienceError } = await import(pathToFileURL(resolve(web, "engine.mjs")).href);
const registry = (await import(pathToFileURL(resolve(web, "registry-data.mjs")).href)).REGISTRY;
const readGz = (f) => JSON.parse(gunzipSync(readFileSync(resolve(here, f))).toString("utf8"));
const arm = readGz("golden.arm64.json.gz");
const x86 = readGz("golden.x86_64.json.gz");
const engine = createEngine(await init());
const key = (c) => `${c.kind}|${c.smiles}|${c.seed}|${c.minimize}`;
const x86By = new Map(x86.cases.map((c) => [key(c), c]));
const maxd = (a, b) => Math.max(...Object.keys(b).map((id) => Math.max(...[0, 1, 2].map((k) => Math.abs(a[id][k] - b[id][k])))));
const ID = "user-00000000-0000-4000-8000-000000000001";

const wasmDev = []; const nativeDev = []; let errors = 0; let maxE = 0; const worst = [];
for (const c of arm.cases) {
  let record;
  try { record = c.kind === "curated" ? await engine.buildCurated(registry, c.smiles, c.seed, c.minimize) : await engine.buildCustom(c.smiles, "P", c.seed, c.minimize, ID); }
  catch (e) { if (!(e instanceof ScienceError)) throw e; errors += 1; continue; }
  if (c.error) continue;
  const mine = Object.fromEntries(record.conformer.coordinates.map((p) => [p.atomId, [p.position.x, p.position.y, p.position.z]]));
  const dw = maxd(mine, c.record.coordinates); const dn = maxd(x86By.get(key(c)).record.coordinates, c.record.coordinates);
  wasmDev.push(dw); nativeDev.push(dn);
  if (c.record.minimization.status === "converged") maxE = Math.max(maxE, Math.abs(record.conformer.minimization.energyAfterKcalMol - c.record.minimization.energyAfterKcalMol));
  worst.push({ case: key(c), wasm: dw, nativeArmVsX86: dn });
}
const q = (a, p) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(p * a.length))];
const fmt = (x) => x.toExponential(2);
const line = (name, a) => `${name.padEnd(34)} identical(<=1e-6 A): ${a.filter((x) => x <= 1e-6).length}/${a.length}  median ${fmt(q(a, 0.5))}  p95 ${fmt(q(a, 0.95))}  max ${fmt(Math.max(...a))} A`;
console.log(`cases ${arm.cases.length}: ${wasmDev.length} computed, ${errors} rejected by validation (matches reference)`);
console.log(line("WASM vs native arm64", wasmDev));
console.log(line("native x86_64 vs native arm64", nativeDev));
console.log(`max |final MMFF94s energy difference| over converged cases: ${fmt(maxE)} kcal/mol`);
console.log("largest WASM deviations:"); for (const w of worst.sort((a, b) => b.wasm - a.wasm).slice(0, 5)) console.log(`  ${fmt(w.wasm)} A (native arm64 vs x86_64: ${fmt(w.nativeArmVsX86)} A)  ${w.case}`);
