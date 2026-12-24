// One contract, two adapters: the same behavioural suite runs against the Cloudflare Worker store (talking to the real
// Worker in workerd with a disposable D1) and the Supabase store (talking to an in-memory fake of the endpoints it uses).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { browserFetch, freshToken, startWorker, uid } from "../../worker/test/harness.mjs";
import { createWorkerStore } from "../src/science/worker-store.mjs";
import { createSupabaseStore } from "../src/science/supabase-store.mjs";
import { createStore } from "../src/science/boot.mjs";

const ORIGIN = "https://molecule.example";
const input = (n, extra = {}) => ({ moleculeId: uid(n), inputSmiles: "CCO", displayName: `Mol ${n}`, seed: 61453, minimize: true, ...extra });

/** Minimal in-memory Supabase: anonymous sign-up, the three RPCs and the owner-filtered table read, with the same limits as the SQL. */
function fakeSupabase() {
  const users = new Map(); const rows = []; let n = 0;
  const respond = (status, body) => new Response(JSON.stringify(body), { status });
  const err = (message) => respond(400, { code: "P0001", message });
  return async (url, init = {}) => {
    const u = new URL(url); const body = init.body ? JSON.parse(init.body) : {};
    const auth = init.headers?.Authorization?.replace("Bearer ", "");
    if (u.pathname === "/auth/v1/signup") { const id = `u${++n}`; users.set(`jwt-${id}`, id); return respond(200, { access_token: `jwt-${id}`, refresh_token: `r-${id}`, expires_in: 3600 }); }
    const owner = users.get(auth); if (!owner) return respond(401, { message: "JWT invalid" });
    const mine = rows.filter((r) => r.owner === owner);
    if (u.pathname.endsWith("/rpc/save_user_molecule")) {
      const existing = mine.find((r) => r.molecule_id === body.p_molecule_id);
      if (!existing) { if (mine.length >= 25) return err("STORAGE_LIMIT_REACHED"); if (mine.filter((r) => Date.now() - r.t < 600000).length >= 5) return err("RATE_LIMITED"); }
      const row = existing ?? { owner, molecule_id: body.p_molecule_id, created_at: new Date().toISOString(), t: Date.now() };
      Object.assign(row, { input_smiles: body.p_input_smiles, display_name: body.p_display_name, seed: body.p_seed, minimize: body.p_minimize, updated_at: new Date().toISOString() });
      if (!existing) rows.push(row); return respond(200, row);
    }
    if (u.pathname.endsWith("/rpc/rename_user_molecule")) { const r = mine.find((x) => x.molecule_id === body.p_molecule_id); if (!r) return err("USER_MOLECULE_NOT_FOUND"); r.display_name = body.p_display_name; return respond(200, r); }
    if (u.pathname.endsWith("/rpc/delete_user_molecule")) { const i = rows.findIndex((x) => x.owner === owner && x.molecule_id === body.p_molecule_id); if (i < 0) return err("USER_MOLECULE_NOT_FOUND"); rows.splice(i, 1); return respond(200, true); }
    if (u.pathname.endsWith("/rest/v1/user_molecules")) { const eq = u.searchParams.get("molecule_id"); return respond(200, mine.filter((r) => !eq || eq === `eq.${r.molecule_id}`)); }
    return respond(404, {});
  };
}

let worker;
before(async () => { worker = await startWorker(); });
after(async () => { await worker?.dispose(); });

const adapters = {
  "Cloudflare Worker + D1": async () => { await worker.reset(); return () => createWorkerStore({ baseUrl: ORIGIN, getTurnstileToken: async () => freshToken(), fetchImpl: browserFetch(worker.mf) }); },
  "Supabase": async () => { const f = fakeSupabase();
    // each store instance is a separate browser with its own localStorage
    return () => { const mem = new Map(); const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
      return createSupabaseStore({ url: "https://abcdefgh.supabase.co", publishableKey: "sb_publishable_" + "x".repeat(20), fetchImpl: f, storage }); }; },
};

for (const [name, setup] of Object.entries(adapters)) {
  describe(`store contract: ${name}`, () => {
    test("a new browser has an empty collection and reading creates no identity", async () => {
      const make = await setup(); const store = make();
      assert.deepEqual(await store.list(), []);
    });

    test("save, get, list, rename, remove round trip with identical row shapes", async () => {
      const make = await setup(); const store = make();
      const saved = await store.save(input(1, { seed: 7, minimize: false }));
      assert.deepEqual(Object.keys(saved).sort(), ["createdAt", "displayName", "inputSmiles", "minimize", "moleculeId", "seed", "updatedAt"]);
      assert.equal(saved.seed, 7); assert.equal(saved.minimize, false);
      assert.equal((await store.get(uid(1))).inputSmiles, "CCO");
      assert.equal((await store.list()).length, 1);
      assert.equal((await store.rename(uid(1), "Renamed")).displayName, "Renamed");
      assert.deepEqual(await store.remove(uid(1)), { deleted: true, moleculeId: uid(1) });
      await assert.rejects(store.get(uid(1)), (e) => e.code === "USER_MOLECULE_NOT_FOUND" && e.httpStatus === 404);
      await assert.rejects(store.remove(uid(1)), (e) => e.code === "USER_MOLECULE_NOT_FOUND");
      await assert.rejects(store.rename(uid(1), "x"), (e) => e.code === "USER_MOLECULE_NOT_FOUND");
    });

    test("owner isolation: a second browser cannot see, rename or delete the first browser's molecule", async () => {
      const make = await setup(); const a = make(); const b = make();
      await a.save(input(1));
      assert.deepEqual(await b.list(), []);
      await assert.rejects(b.get(uid(1)), (e) => e.code === "USER_MOLECULE_NOT_FOUND");
      await assert.rejects(b.rename(uid(1), "stolen"), (e) => e.code === "USER_MOLECULE_NOT_FOUND");
      await assert.rejects(b.remove(uid(1)), (e) => e.code === "USER_MOLECULE_NOT_FOUND");
      assert.equal((await a.get(uid(1))).displayName, "Mol 1");
    });

    test("quota: five new molecules per window, then a RATE_LIMITED 429; updates still allowed", async () => {
      const make = await setup(); const store = make();
      for (let i = 1; i <= 5; i++) await store.save(input(i));
      await assert.rejects(store.save(input(6)), (e) => e.code === "RATE_LIMITED" && e.httpStatus === 429);
      assert.equal((await store.save(input(1, { displayName: "edited" }))).displayName, "edited");
    });

    test("an unreachable backend reports STORAGE_UNAVAILABLE with a 'Not saved' message, never a silent success", async () => {
      const store = name.startsWith("Cloudflare")
        ? createWorkerStore({ baseUrl: ORIGIN, getTurnstileToken: async () => "t", fetchImpl: async () => { throw new TypeError("fetch failed"); } })
        : createSupabaseStore({ url: "https://abcdefgh.supabase.co", publishableKey: "sb_publishable_" + "x".repeat(20), fetchImpl: async () => { throw new TypeError("fetch failed"); }, storage: null });
      await assert.rejects(store.list(), (e) => e.code === "STORAGE_UNAVAILABLE" && e.httpStatus === 503);
      await assert.rejects(store.save(input(1)), (e) => e.code === "STORAGE_UNAVAILABLE" && /^Not saved/.test(e.message));
    });
  });
}

test("configuration selects the adapter: Cloudflare by default, Supabase when asked", () => {
  const def = createStore({});
  assert.equal(typeof def.importMany, "function", "default is the Worker store");
  const sb = createStore({ storage: "supabase", supabaseUrl: "https://abcdefgh.supabase.co", supabasePublishableKey: "sb_publishable_" + "x".repeat(20) });
  assert.equal(sb.importMany, undefined, "Supabase adapter has no bulk import; local-api falls back to save()");
  assert.equal(sb.configured, true);
  assert.equal(createStore({ storage: "supabase" }).configured, false);
});
