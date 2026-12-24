// Unsaved molecules. A molecule whose cloud save failed (Worker or D1 down, bot check not completed, quota reached) is still a
// fully computed molecule, so it is kept here instead of being thrown away: it stays listed, can be compared with saved and
// with other unsaved molecules, renamed or deleted, and can be saved later. It is NOT stored in the cloud, and every surface
// that shows it says so.
//
// Only the inputs that the cloud would have stored are kept (SMILES, name, seed, minimise, ids and times): never coordinates,
// never anything derived. They live in sessionStorage, so they survive a reload of this tab but vanish when it is closed, and are
// invisible to other tabs, other browsers and other users. Without sessionStorage (e.g. blocked) they live in memory only.
const KEY = "molecule.unsaved.v1";
export const DRAFT_LIMIT = 25;
const ID = /^user-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function sane(r) {
  return r && typeof r === "object" && ID.test(r.moleculeId) && typeof r.inputSmiles === "string" && r.inputSmiles.length >= 1 && r.inputSmiles.length <= 512
    && typeof r.displayName === "string" && r.displayName.length >= 1 && r.displayName.length <= 80 && Number.isInteger(r.seed)
    && typeof r.minimize === "boolean" && typeof r.createdAt === "string";
}

export function createDraftStore({ storage = (() => { try { return globalThis.sessionStorage ?? null; } catch { return null; } })() } = {}) {
  const items = new Map();
  try {
    for (const r of JSON.parse(storage?.getItem(KEY) ?? "[]")) if (sane(r) && items.size < DRAFT_LIMIT) items.set(r.moleculeId, { moleculeId: r.moleculeId, inputSmiles: r.inputSmiles, displayName: r.displayName, seed: r.seed, minimize: r.minimize, createdAt: r.createdAt, updatedAt: r.updatedAt ?? r.createdAt, reason: r.reason && typeof r.reason.message === "string" ? { code: String(r.reason.code ?? ""), message: r.reason.message } : null });
  } catch { /* corrupt or unavailable: start empty */ }
  const persist = () => { try { storage?.setItem(KEY, JSON.stringify([...items.values()])); } catch { /* memory only */ } };
  return {
    list: () => [...items.values()],
    get: (id) => items.get(id) ?? null,
    has: (id) => items.has(id),
    /** Returns false when the draft shelf is full (the caller then reports the original save error). */
    put(row, reason) {
      if (!items.has(row.moleculeId) && items.size >= DRAFT_LIMIT) return false;
      items.set(row.moleculeId, { ...row, updatedAt: row.updatedAt ?? row.createdAt, reason: reason ? { code: String(reason.code ?? ""), message: String(reason.message ?? "") } : null });
      persist(); return true;
    },
    rename(id, displayName) { const r = items.get(id); if (!r) return null; r.displayName = displayName; r.updatedAt = new Date().toISOString(); persist(); return r; },
    remove(id) { const had = items.delete(id); if (had) persist(); return had; },
  };
}
