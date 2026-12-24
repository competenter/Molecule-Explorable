// Parsing for the "Import molecules" feature. Pure functions: they only turn user-supplied text into candidate inputs;
// every candidate is validated afterwards by the real RDKit engine and the Worker/database quotas.
export const IMPORT_MAX = 25;
const CONTROL = /[\u0000-\u001f\u007f]/;
const firstString = (o, keys) => keys.map((k) => o[k]).find((v) => typeof v === "string" && v.trim());

function fromObject(o, index) {
  if (!o || typeof o !== "object" || Array.isArray(o)) return { error: `Entry ${index + 1} is not an object.` };
  // `smiles` / `inputSmiles` come from this app's export; `canonicalSmiles` from the previous MOLECULE application's collection listing.
  const smiles = firstString(o, ["smiles", "inputSmiles", "canonicalSmiles", "mappedInputSmiles"]);
  if (!smiles) return { error: `Entry ${index + 1} has no SMILES.` };
  const name = firstString(o, ["displayName", "name"]);
  const seed = Number.isInteger(o.seed) ? o.seed : 61453;
  const minimize = typeof o.minimize === "boolean" ? o.minimize : true;
  return { item: { smiles: smiles.trim(), displayName: (name ?? `Imported molecule ${index + 1}`).trim(), seed, minimize } };
}

/** @returns {{ items: {smiles:string, displayName:string, seed:number, minimize:boolean}[], errors: string[] }} */
export function parseImportText(text) {
  const errors = []; const items = [];
  const source = typeof text === "string" ? text.trim() : "";
  if (!source) return { items, errors: ["Paste a JSON export or a list of SMILES first."] };
  let list = null;
  if (/^[\[{]/.test(source)) {
    try {
      const parsed = JSON.parse(source);
      list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.molecules) ? parsed.molecules : null;
      if (!list) errors.push("The JSON must be a list, or an object with a \"molecules\" list.");
    } catch { errors.push("That looks like JSON but could not be parsed. Copy the full output."); }
  } else {
    list = source.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((line) => {
      const [smiles, ...rest] = line.split(/[\t, ]+/);
      return { smiles, displayName: rest.join(" ").replace(/^["']|["']$/g, "").trim() || undefined };
    });
  }
  if (!list) return { items, errors };
  if (list.length === 0) errors.push("No molecules were found.");
  if (list.length > IMPORT_MAX) errors.push(`At most ${IMPORT_MAX} molecules can be imported at once; ${list.length} were found. Only the first ${IMPORT_MAX} are used.`);
  list.slice(0, IMPORT_MAX).forEach((entry, i) => {
    const { item, error } = fromObject(entry, i);
    if (error) return errors.push(error);
    if (CONTROL.test(item.smiles) || CONTROL.test(item.displayName)) return errors.push(`Entry ${i + 1} contains control characters.`);
    items.push(item);
  });
  return { items, errors };
}

/** Run in the browser console of the previous MOLECULE site, signed in as the user, to copy their own collection. */
export const LEGACY_EXPORT_SNIPPET = `(async()=>{const j=u=>fetch(u,{credentials:"same-origin"}).then(r=>r.json());const l=await j("/api/v1/user-molecules");const m=[];for(const s of l.molecules){const d=(await j("/api/v1/user-molecules/"+s.moleculeId)).molecule;m.push({smiles:s.canonicalSmiles,displayName:s.displayName,seed:d.conformer.generation.randomSeed,minimize:d.conformer.minimization.status!=="not-run"})}copy(JSON.stringify({molecules:m}))})()`;
