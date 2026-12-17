import { readServiceJson } from "./renderer-core.mjs";

const customId = /^user-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isCurrentCustomSubmission(token, current) {
  return Boolean(token && current && token.requestId === current.requestId &&
    token.view === current.view && token.draftRevision === current.draftRevision);
}

/** Runs the same create, freshness check, stale-record cleanup and result
 * application path used by the creator UI. Callbacks own UI-specific effects. */
export async function runCustomSubmission({ fetchImpl, request, token, getCurrent, apply, onStale = () => {}, onError = () => {} }) {
  let record;
  try {
    record = await createCustomMolecule(fetchImpl, request);
  } catch (error) {
    if (isCurrentCustomSubmission(token, getCurrent())) {
      onError(error);
      return { status: "error", error };
    }
    return { status: "stale", error };
  }

  const current = getCurrent();
  if (!isCurrentCustomSubmission(token, current)) {
    await deleteCustomMolecule(fetchImpl, record.moleculeId).catch(() => {});
    if (current?.requestId === token?.requestId && current?.view === token?.view) onStale();
    return { status: "stale" };
  }

  apply(record);
  return { status: "applied", record };
}

function validIdentity(identity) {
  return identity && typeof identity.formula === "string" && Number.isFinite(identity.averageMolarMass) &&
    Number.isInteger(identity.hydrogenBondDonors) && Number.isInteger(identity.hydrogenBondAcceptors) &&
    Number.isInteger(identity.heavyAtomCount) && Number.isInteger(identity.ringCount) && Number.isInteger(identity.rotatableBondCount);
}

export function validateCustomCollection(payload) {
  if (!payload || !Array.isArray(payload.molecules) || !Array.isArray(payload.unavailable) ||
      payload.count !== payload.molecules.length) throw new Error("Saved molecule collection is malformed.");
  const ids = new Set();
  for (const molecule of payload.molecules) {
    if (!molecule || !customId.test(molecule.moleculeId) || ids.has(molecule.moleculeId) ||
        molecule.sourceKind !== "user-created" || typeof molecule.displayName !== "string" ||
        typeof molecule.canonicalSmiles !== "string" || !validIdentity(molecule.identity) ||
        typeof molecule.createdAt !== "string") throw new Error("Saved molecule collection contains an invalid record.");
    ids.add(molecule.moleculeId);
  }
  for (const item of payload.unavailable) {
    if (!item || !customId.test(item.moleculeId) || item.status !== "unavailable" || !item.error) {
      throw new Error("Unavailable molecule entry is malformed.");
    }
  }
  return payload;
}

export async function loadCustomCollection(fetchImpl) {
  return validateCustomCollection(await readServiceJson(await fetchImpl("/api/v1/user-molecules")));
}

export async function createCustomMolecule(fetchImpl, request) {
  if (!request || typeof request.smiles !== "string" || (request.displayName != null && typeof request.displayName !== "string")) {
    throw new Error("Enter a SMILES string and optional display name.");
  }
  const payload = await readServiceJson(await fetchImpl("/api/v1/user-molecules", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request),
  }));
  const record = payload?.molecule;
  if (!record || !customId.test(record.moleculeId) || record.sourceKind !== "user-created" ||
      record.schemaVersion !== "molecule-science-record/v2" || !validIdentity(record.identity) ||
      !Array.isArray(record.atoms) || !Array.isArray(record.bonds) || !record.conformer?.coordinates) {
    throw new Error("Chemistry service returned an incomplete custom molecule record.");
  }
  return record;
}

export async function updateCustomName(fetchImpl, moleculeId, displayName) {
  if (!customId.test(moleculeId) || typeof displayName !== "string") throw new Error("Saved molecule identity or name is invalid.");
  const payload = await readServiceJson(await fetchImpl(`/api/v1/user-molecules/${encodeURIComponent(moleculeId)}`, {
    method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ displayName }),
  }));
  if (payload?.molecule?.moleculeId !== moleculeId || payload.molecule.displayName !== displayName.trim()) {
    throw new Error("Rename response did not match the saved molecule.");
  }
  return payload.molecule;
}

export async function deleteCustomMolecule(fetchImpl, moleculeId) {
  if (!customId.test(moleculeId)) throw new Error("Saved molecule identity is invalid.");
  const payload = await readServiceJson(await fetchImpl(`/api/v1/user-molecules/${encodeURIComponent(moleculeId)}`, { method: "DELETE" }));
  if (payload?.deleted !== true || payload.moleculeId !== moleculeId) throw new Error("Delete response did not match the saved molecule.");
  return payload;
}
