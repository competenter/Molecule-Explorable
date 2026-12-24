// Not a test: measures D1 rows_read / rows_written per operation on a local disposable database holding 2,000 owners and
// 20,000 molecules, to ground the free-quota estimate. Run: node test/row-cost.mjs
import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
const mf = new Miniflare({ modules: true, script: "export default { fetch() { return new Response('x'); } }", compatibilityDate: "2026-08-01", d1Databases: { DB: "cost" } });
const db = await mf.getD1Database("DB");
const sql = readFileSync(new URL("../schema.sql", import.meta.url), "utf8").replace(/--[^\n]*/g, "");
for (const s of sql.split(/;\s*\n(?=\s*(?:CREATE|INSERT))/).map((x) => x.trim()).filter(Boolean)) await db.exec(s.replace(/\s*\n\s*/g, " ").replace(/;?$/, ";"));
const now = Date.now(); const pad = (n, w) => String(n).padStart(w, "0");
const o = db.prepare("INSERT INTO owners VALUES (?1, ?2)"); const m = db.prepare("INSERT INTO molecules VALUES (?1, ?2, 'CCO', 'seed data', 1, 1, ?3, ?3)");
await db.batch(Array.from({ length: 2000 }, (_, i) => o.bind(`owner${pad(i, 17)}`, now - 86_400_000 - i)));
for (let i = 0; i < 20000; i += 500) await db.batch(Array.from({ length: 500 }, (_, k) => m.bind(`owner${pad((i + k) % 2000, 17)}`, `user-00000000-0000-4000-8000-${pad(i + k, 12)}`, now - 86_400_000 - (i + k))));
const meta = async (label, stmt) => { const r = await stmt.run(); console.log(label.padEnd(34), "rows_read", String(r.meta.rows_read).padStart(4), " rows_written", String(r.meta.rows_written).padStart(3)); };
const owner = `owner${pad(7, 17)}`; const id = "user-00000000-0000-4000-8000-0000000fffff";
await meta("session: owners/hour guard + insert", db.prepare("INSERT INTO owners (owner_id, created_at) SELECT ?1, ?2 WHERE (SELECT count(*) FROM owners WHERE created_at > ?2 - 3600000) < 300").bind("newowner" + pad(1, 14), now));
await meta("list (owner has 10 saved)", db.prepare("SELECT * FROM molecules WHERE owner_id = ?1 ORDER BY molecule_id").bind(owner));
await meta("save: UPDATE attempt (miss)", db.prepare("UPDATE molecules SET input_smiles = 'C' WHERE owner_id = ?1 AND molecule_id = ?2").bind(owner, id));
await meta("save: conditional INSERT (success)", db.prepare(`INSERT INTO molecules SELECT ?1, ?2, 'CCO', 'n', 1, 1, ?3, ?3 WHERE (SELECT count(*) FROM molecules WHERE owner_id = ?1) < 25 AND (SELECT count(*) FROM molecules WHERE owner_id = ?1 AND created_at > ?3 - 600000) < 5 AND (SELECT count(*) FROM molecules WHERE created_at > ?3 - 3600000) < 120 AND (SELECT total_bytes FROM stats WHERE id = 1) + 70 <= 209715200`).bind(owner, id, now));
await meta("save: read-back", db.prepare("SELECT * FROM molecules WHERE owner_id = ?1 AND molecule_id = ?2").bind(owner, id));
await meta("rename", db.prepare("UPDATE molecules SET display_name = 'x' WHERE owner_id = ?1 AND molecule_id = ?2").bind(owner, id));
await meta("delete", db.prepare("DELETE FROM molecules WHERE owner_id = ?1 AND molecule_id = ?2").bind(owner, id));
await mf.dispose();
