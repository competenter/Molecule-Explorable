import { readServiceJson } from "./renderer-core.mjs";

export function validateLibraryResponse(payload) {
  if (!payload || payload.registryVersion !== 1 || !Array.isArray(payload.molecules) ||
      payload.count !== payload.molecules.length || !payload.engine?.name || !payload.engine?.version) {
    throw new Error("The chemistry service returned an incomplete library registry.");
  }
  const ids = new Set();
  for (const molecule of payload.molecules) {
    if (!molecule || typeof molecule.moleculeId !== "string" || !molecule.moleculeId || ids.has(molecule.moleculeId) ||
        typeof molecule.displayName !== "string" || !molecule.displayName ||
        typeof molecule.canonicalSmiles !== "string" || !molecule.canonicalSmiles ||
        typeof molecule.identity?.formula !== "string" || !molecule.identity.formula ||
        typeof molecule.identity.averageMolarMass !== "number" || !Number.isFinite(molecule.identity.averageMolarMass) ||
        !Number.isInteger(molecule.identity.hydrogenBondDonors) || molecule.identity.hydrogenBondDonors < 0 ||
        !Number.isInteger(molecule.identity.hydrogenBondAcceptors) || molecule.identity.hydrogenBondAcceptors < 0 ||
        !Number.isInteger(molecule.identity.heavyAtomCount) || molecule.identity.heavyAtomCount < 1 ||
        !Number.isInteger(molecule.identity.ringCount) || molecule.identity.ringCount < 0 ||
        !Number.isInteger(molecule.identity.rotatableBondCount) || molecule.identity.rotatableBondCount < 0 ||
        !Array.isArray(molecule.tags) || !molecule.tags.every((tag) => typeof tag === "string") ||
        !Array.isArray(molecule.aliases) || !molecule.aliases.every((alias) => typeof alias === "string") ||
        typeof molecule.description !== "string" || molecule.sourceKind !== "curated") {
      throw new Error("The chemistry service returned an invalid curated molecule entry.");
    }
    ids.add(molecule.moleculeId);
  }
  return payload;
}

export function libraryCategories(molecules) {
  return [...new Set(molecules.flatMap((molecule) => molecule.tags))].sort((a, b) => a.localeCompare(b));
}

export function filterMolecules(molecules, query = "", tag = "") {
  const needle = query.trim().toLocaleLowerCase();
  return molecules.filter((molecule) => {
    const searchable = [molecule.displayName, molecule.moleculeId, molecule.identity.formula,
      ...(molecule.aliases ?? []), ...(molecule.tags ?? [])].join(" ").toLocaleLowerCase();
    return (!needle || searchable.includes(needle)) && (!tag || molecule.tags.includes(tag));
  });
}

export function assignMolecule(selection, slot, moleculeId, supportedIds) {
  if (!Object.hasOwn(selection, slot) || !supportedIds.has(moleculeId)) throw new Error("Choose a molecule from the available collection.");
  return { ...selection, [slot]: moleculeId };
}

export function buildCompareRequest(selection, supportedIds, seed, minimize) {
  if (!selection || !supportedIds.has(selection.left) || !supportedIds.has(selection.right)) {
    throw new Error("Choose a supported molecule for slots A and B.");
  }
  if (!Number.isInteger(seed) || seed < -2147483648 || seed >= 2147483648) {
    throw new Error("Choose a whole-number seed in the signed 32-bit range.");
  }
  if (typeof minimize !== "boolean") throw new Error("Minimization setting is invalid.");
  return { leftMoleculeId: selection.left, rightMoleculeId: selection.right, seed, minimize };
}

export async function loadLibrary(fetchImpl) {
  const payload = await readServiceJson(await fetchImpl("/api/v1/library"));
  return validateLibraryResponse(payload);
}

export async function loadMoleculeDetail(fetchImpl, moleculeId) {
  if (typeof moleculeId !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(moleculeId)) {
    throw new Error("Choose a valid curated molecule ID.");
  }
  const payload = await readServiceJson(await fetchImpl(`/api/v1/library/${encodeURIComponent(moleculeId)}`));
  const molecule = payload?.molecule;
  if (molecule?.moleculeId !== moleculeId) throw new Error("The chemistry service returned a different molecule than requested.");
  validateLibraryResponse({ registryVersion: 1, count: 1, engine: payload.engine, molecules: [molecule] });
  return molecule;
}
