const finite = (value) => typeof value === "number" && Number.isFinite(value);

export function validateMoleculeRecord(record) {
  if (!record || typeof record !== "object") throw new Error("Molecule record is missing.");
  const { moleculeId, graphRevision, atoms, bonds, conformer, identity } = record;
  if (typeof moleculeId !== "string" || !moleculeId || typeof graphRevision !== "string" || !graphRevision) {
    throw new Error("Molecule identity or graph revision is missing.");
  }
  if (!Array.isArray(atoms) || !atoms.length || !Array.isArray(bonds) || !conformer || !identity) {
    throw new Error("Molecule graph, coordinates, or descriptors are missing.");
  }
  if (record.validation?.status !== "valid") throw new Error("Molecule graph has not passed core validation.");
  if (!["angstrom", "Å"].includes(conformer.coordinateUnit)) throw new Error("Coordinates must be in angstroms.");
  if (!conformer.conformerId || !conformer.coordinateRevision || !Array.isArray(conformer.coordinates)) {
    throw new Error("Conformer identity or coordinates are missing.");
  }
  if (!["minimized", "generated-unminimized"].includes(conformer.coordinateState)) {
    throw new Error("Coordinate state is unavailable or invalid.");
  }
  const coordProvenance = record.provenance?.coordinates;
  if (!coordProvenance || coordProvenance.value_kind !== "coordinate-measured" ||
      coordProvenance.graph_revision !== graphRevision || coordProvenance.conformer_id !== conformer.conformerId ||
      coordProvenance.coordinate_revision !== conformer.coordinateRevision || coordProvenance.units !== conformer.coordinateUnit) {
    throw new Error("Coordinate provenance does not match the displayed graph and conformer revisions.");
  }
  if (!conformer.generation?.method || !conformer.generation?.engineVersion ||
      conformer.generation.engineVersion !== record.engine?.version) {
    throw new Error("Coordinate generation method or engine version is missing or inconsistent.");
  }
  if (conformer.coordinateValidation?.status !== "valid" || conformer.coordinateValidation.mappingVerified !== true ||
      conformer.coordinateValidation.atomCount !== atoms.length) {
    throw new Error("Core coordinate mapping validation is missing or inconsistent.");
  }
  if (conformer.coordinateState === "minimized" && conformer.minimization?.status !== "converged") {
    throw new Error("Minimized coordinates lack a converged minimization result.");
  }
  if (conformer.coordinateState === "generated-unminimized" && conformer.minimization?.status === "converged") {
    throw new Error("A converged minimization cannot be labeled generated-unminimized.");
  }
  const atomById = new Map();
  for (const atom of atoms) {
    if (!atom || typeof atom.atom_id !== "string" || !atom.atom_id || typeof atom.element !== "string" || !atom.element) {
      throw new Error("Atom record has no canonical identifier or element.");
    }
    if (atomById.has(atom.atom_id)) throw new Error(`Duplicate atom identifier: ${atom.atom_id}`);
    atomById.set(atom.atom_id, atom);
  }
  const coordById = new Map();
  for (const item of conformer.coordinates) {
    const p = item?.position;
    if (typeof item?.atomId !== "string" || !p || Object.keys(p).sort().join(",") !== "x,y,z" || ![p.x, p.y, p.z].every(finite)) {
      throw new Error("A coordinate is missing, non-finite, or does not contain exactly x, y, and z dimensions.");
    }
    if (coordById.has(item.atomId)) throw new Error(`Duplicate coordinate mapping: ${item.atomId}`);
    coordById.set(item.atomId, p);
  }
  if (coordById.size !== atomById.size || [...atomById.keys()].some((id) => !coordById.has(id))) {
    throw new Error("Coordinates do not map one-to-one to canonical atom identifiers.");
  }
  const bondIds = new Set();
  const pairs = new Set();
  for (const bond of bonds) {
    if (!bond || typeof bond.bond_id !== "string" || !bond.bond_id || bondIds.has(bond.bond_id)) {
      throw new Error("Bond identifier is missing or duplicated.");
    }
    bondIds.add(bond.bond_id);
    if (!atomById.has(bond.atom_a) || !atomById.has(bond.atom_b) || bond.atom_a === bond.atom_b) {
      throw new Error(`Bond ${bond.bond_id} has invalid canonical endpoints.`);
    }
    if (![1, 1.5, 2, 3].includes(bond.order)) throw new Error(`Bond ${bond.bond_id} has an unsupported order.`);
    const pair = [bond.atom_a, bond.atom_b].sort().join("\u0000");
    if (pairs.has(pair)) throw new Error(`Duplicate bond endpoints: ${bond.bond_id}`);
    pairs.add(pair);
  }
  if (!finite(identity.averageMolarMass) || !Number.isInteger(identity.hydrogenBondDonors) || identity.hydrogenBondDonors < 0 ||
      !Number.isInteger(identity.hydrogenBondAcceptors) || identity.hydrogenBondAcceptors < 0 ||
      typeof identity.formula !== "string" || !identity.formula) {
    throw new Error("Core descriptors are incomplete or invalid.");
  }
  return { atomById, coordById };
}

/** Build the precise AtomSpec array passed to 3Dmol without deriving chemistry. */
export function toViewerModel(record) {
  const { atomById, coordById } = validateMoleculeRecord(record);
  const atomIndexById = new Map();
  const specs = record.atoms.map((atom, index) => {
    atomIndexById.set(atom.atom_id, index);
    const { x, y, z } = coordById.get(atom.atom_id);
    return {
      elem: atom.element,
      x, y, z,
      serial: index + 1,
      properties: {
        canonicalAtomId: atom.atom_id,
        moleculeId: record.moleculeId,
        graphRevision: record.graphRevision,
        coordinateRevision: record.conformer.coordinateRevision,
      },
      bonds: [],
      bondOrder: [],
    };
  });
  for (const bond of record.bonds) {
    const a = atomIndexById.get(bond.atom_a);
    const b = atomIndexById.get(bond.atom_b);
    if (a === undefined || b === undefined || !atomById.has(bond.atom_a) || !atomById.has(bond.atom_b)) {
      throw new Error(`Bond ${bond.bond_id} cannot be mapped to viewer atoms.`);
    }
    specs[a].bonds.push(b);
    specs[a].bondOrder.push(bond.order);
    specs[b].bonds.push(a);
    specs[b].bondOrder.push(bond.order);
  }
  return { atoms: specs, atomIndexById, graphRevision: record.graphRevision, coordinateRevision: record.conformer.coordinateRevision };
}

/** Current JSON coordinates for a canonical bond; no array-order or spatial
 * proximity inference is used to choose either endpoint. */
export function bondViewerGeometry(record, bondId) {
  const { atomById, coordById } = validateMoleculeRecord(record);
  const bond = record.bonds.find((item) => item.bond_id === bondId);
  if (!bond || !atomById.has(bond.atom_a) || !atomById.has(bond.atom_b)) return null;
  return {
    bondId: bond.bond_id,
    atomA: bond.atom_a,
    atomB: bond.atom_b,
    start: { ...coordById.get(bond.atom_a) },
    end: { ...coordById.get(bond.atom_b) },
  };
}

export function validateComparisonResponse(data, expectedIds) {
  if (!data || data.status !== "complete") throw new Error("The chemistry service did not return a complete comparison.");
  for (const [side, expected] of [["left", expectedIds.left], ["right", expectedIds.right]]) {
    const record = data[side];
    validateMoleculeRecord(record);
    if (record.moleculeId !== expected) throw new Error(`The ${side} response does not match the selected molecule.`);
  }
  const evidence = data.evidence;
  if (typeof evidence?.formula?.equal !== "boolean" || typeof evidence?.averageMolarMass?.comparable !== "boolean" ||
      typeof evidence?.graph?.isomorphicElementBondGraph !== "boolean" ||
      !finite(evidence.averageMolarMass.tolerance) || evidence.averageMolarMass.tolerance < 0) {
    throw new Error("The comparison evidence is incomplete.");
  }
  const left = data.left.identity;
  const right = data.right.identity;
  if (evidence.formula.left !== left.formula || evidence.formula.right !== right.formula ||
      evidence.formula.equal !== (left.formula === right.formula) ||
      evidence.averageMolarMass.left !== left.averageMolarMass || evidence.averageMolarMass.right !== right.averageMolarMass ||
      evidence.averageMolarMass.comparable !== (Math.abs(left.averageMolarMass - right.averageMolarMass) <= evidence.averageMolarMass.tolerance)) {
    throw new Error("Comparison evidence does not match the displayed molecule records.");
  }
  if ((evidence.graph.isomorphicElementBondGraph && !evidence.formula.equal) ||
      (data.left.moleculeId === data.right.moleculeId && !evidence.graph.isomorphicElementBondGraph)) {
    throw new Error("Graph-comparison evidence conflicts with the displayed molecule identities.");
  }
  return data;
}

export function isCurrentRequest(requestId, latestRequestId) {
  return requestId === latestRequestId;
}

/** Resolve a viewer callback only through metadata bound to the current record,
 * or through the serial map created for this exact viewer model. */
export function resolvePickedAtomId(viewerAtom, record, serialToId) {
  if (!record || !(serialToId instanceof Map)) return null;
  const properties = viewerAtom?.properties;
  let id;
  if (properties && typeof properties === "object" && properties.canonicalAtomId !== undefined) {
    if (properties.moleculeId !== record.moleculeId ||
        properties.graphRevision !== record.graphRevision ||
        properties.coordinateRevision !== record.conformer?.coordinateRevision) return null;
    id = properties.canonicalAtomId;
  } else {
    if (properties && typeof properties === "object" &&
        ["moleculeId", "graphRevision", "coordinateRevision"].some((key) => properties[key] !== undefined)) return null;
    id = serialToId.get(viewerAtom?.serial);
  }
  return typeof id === "string" && record.atoms.some((atom) => atom.atom_id === id) ? id : null;
}

/** Request-generation guard for overlapping UI fetches; it intentionally does
 * not imply that the synchronous chemistry service supports cancellation. */
export function createRequestSequence() {
  let latest = 0;
  return {
    begin() { latest += 1; return latest; },
    isCurrent(requestId) { return isCurrentRequest(requestId, latest); },
  };
}

export async function readServiceJson(response) {
  let body;
  try { body = await response.json(); }
  catch { throw new Error("The chemistry service returned malformed JSON."); }
  if (!response.ok) {
    const error = new Error(body?.error?.message || `Chemistry service returned HTTP ${response.status}.`);
    error.code = body?.error?.code;
    error.details = body?.error?.details;
    throw error;
  }
  return body;
}

/** The same client path used by the UI; the fetch function is injectable so
 * delayed/reordered HTTP results and invalid upstream records can be tested. */
export function createComparisonClient(fetchImpl) {
  const sequence = createRequestSequence();
  return {
    begin: () => sequence.begin(),
    isCurrent: (requestId) => sequence.isCurrent(requestId),
    async request(requestId, expectedIds, body) {
      try {
        const response = await fetchImpl("/api/v1/compare", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        const payload = await readServiceJson(response);
        const data = validateComparisonResponse(payload, expectedIds);
        return sequence.isCurrent(requestId) ? { status: "success", requestId, data } : { status: "stale", requestId };
      } catch (error) {
        return sequence.isCurrent(requestId) ? { status: "error", requestId, error } : { status: "stale", requestId };
      }
    },
  };
}

export function initializeViewer(createViewer, container, options) {
  try {
    const viewer = createViewer(container, options);
    if (!viewer) throw new Error("WebGL is unavailable in this browser.");
    return { viewer, error: null };
  } catch (error) {
    return { viewer: null, error };
  }
}

export function watchViewerContextLoss(canvas, onLost) {
  const listener = (event) => onLost(event);
  canvas.addEventListener("webglcontextlost", listener);
  return () => canvas.removeEventListener("webglcontextlost", listener);
}

export function comparisonSummary(data) {
  if (!data || typeof data.evidence?.formula?.equal !== "boolean" ||
      typeof data.evidence?.averageMolarMass?.comparable !== "boolean" ||
      typeof data.evidence?.graph?.isomorphicElementBondGraph !== "boolean") {
    throw new Error("The comparison evidence is incomplete.");
  }
  const recordIdentity = data.left.moleculeId === data.right.moleculeId;
  const formulaEqual = data.evidence.formula.equal;
  const graphEqual = data.evidence.graph.isomorphicElementBondGraph;
  const identity = recordIdentity
    ? "The same molecule ID is selected in both slots."
    : graphEqual
      ? "These are different records with the same element-and-bond graph under the current matcher. No atom-to-atom correspondence is asserted."
      : formulaEqual
        ? "The formulas match, but the graph comparison finds different element-and-bond connectivity."
        : "The formulas and element-and-bond connectivity differ.";
  const formula = formulaEqual
    ? `Both structures have formula ${data.evidence.formula.left}.`
    : `The formulas are ${data.evidence.formula.left} and ${data.evidence.formula.right}.`;
  const graph = graphEqual
    ? "The graph matcher reports isomorphic connectivity."
    : "The graph matcher reports different connectivity.";
  const mass = data.evidence.averageMolarMass.comparable
    ? "Average molar masses match within the service tolerance."
    : "Average molar masses differ.";
  return `${identity} ${formula} ${graph} ${mass} Hydrogen-bond donors: ${data.left.identity.hydrogenBondDonors} versus ${data.right.identity.hydrogenBondDonors}.`;
}

function minimizationLabel(record) {
  const state = record.conformer.coordinateState;
  const status = record.conformer.minimization?.status || "not-reported";
  const method = record.conformer.minimization?.method || "minimization";
  if (status === "not-requested") return `${state} · not requested`;
  return `${state} · ${method} ${status}`;
}

/** Build display rows exclusively from the current validated comparison response. */
export function buildMolecularInsights(data) {
  if (!data?.left?.identity || !data?.right?.identity || !data?.evidence?.graph ||
      typeof data.evidence.formula?.equal !== "boolean" ||
      typeof data.evidence.averageMolarMass?.comparable !== "boolean" ||
      typeof data.evidence.graph.isomorphicElementBondGraph !== "boolean") {
    throw new Error("A complete validated pair is required for molecular insights.");
  }
  const left = data.left;
  const right = data.right;
  const leftIdentity = left.identity;
  const rightIdentity = right.identity;
  const rows = [];
  const add = (key, label, valueA, valueB, unit, description, equal) => {
    if (valueA == null || valueB == null || valueA === "" || valueB === "") return;
    rows.push({ key, label, valueA: String(valueA), valueB: String(valueB), unit, description, equal: Boolean(equal) });
  };
  add("formula", "Molecular formula", leftIdentity.formula, rightIdentity.formula, "", "Element counts reported by RDKit for each validated graph.", data.evidence.formula.equal);
  add("mass", "Average molar mass", Number.isFinite(leftIdentity.averageMolarMass) ? leftIdentity.averageMolarMass.toFixed(3) : null,
    Number.isFinite(rightIdentity.averageMolarMass) ? rightIdentity.averageMolarMass.toFixed(3) : null, "g/mol",
    "RDKit Descriptors.MolWt using average atomic weights; values are shown to 0.001 g/mol.", data.evidence.averageMolarMass.comparable);
  add("atoms", "Total atoms", left.atoms?.length, right.atoms?.length, "atoms", "Includes the explicit hydrogen atoms present in each validated record.", left.atoms?.length === right.atoms?.length);
  const leftHeavy = left.atoms?.filter((atom) => atom.element !== "H").length;
  const rightHeavy = right.atoms?.filter((atom) => atom.element !== "H").length;
  add("heavy-atoms", "Heavy atoms", leftHeavy, rightHeavy, "atoms", "Atoms other than hydrogen in each validated graph.", leftHeavy === rightHeavy);
  add("bonds", "Bonds", left.bonds?.length, right.bonds?.length, "bonds", "Bond count in each validated graph, including explicit-hydrogen bonds.", left.bonds?.length === right.bonds?.length);
  add("donors", "H-bond donors", leftIdentity.hydrogenBondDonors, rightIdentity.hydrogenBondDonors, "sites",
    "RDKit rule-based donor-site count; it is not an observed intermolecular hydrogen bond.", leftIdentity.hydrogenBondDonors === rightIdentity.hydrogenBondDonors);
  add("acceptors", "H-bond acceptors", leftIdentity.hydrogenBondAcceptors, rightIdentity.hydrogenBondAcceptors, "sites",
    "RDKit rule-based acceptor-site count; it does not by itself predict real-world behavior.", leftIdentity.hydrogenBondAcceptors === rightIdentity.hydrogenBondAcceptors);
  add("rings", "Rings", leftIdentity.ringCount, rightIdentity.ringCount, "rings", "Ring count calculated by RDKit.", leftIdentity.ringCount === rightIdentity.ringCount);
  add("rotors", "Rotatable bonds", leftIdentity.rotatableBondCount, rightIdentity.rotatableBondCount, "bonds", "Rotatable-bond count calculated by RDKit.", leftIdentity.rotatableBondCount === rightIdentity.rotatableBondCount);
  add("minimization", "Conformer minimization", minimizationLabel(left), minimizationLabel(right), "",
    "Reports the stored optimization outcome for these coordinates; convergence does not establish a global minimum.", minimizationLabel(left) === minimizationLabel(right));
  const graphEqual = data.evidence.graph.isomorphicElementBondGraph;
  const formulaEqual = data.evidence.formula.equal;
  const exactSameRecord = left.moleculeId === right.moleculeId;
  const graph = exactSameRecord ? "same-record"
    : graphEqual ? "same-graph"
      : "different-graph";
  return {
    summary: comparisonSummary(data),
    identity: exactSameRecord ? "Same molecule ID" : graphEqual ? "Different molecule IDs · same graph" : "Different molecule IDs",
    formulaRelation: formulaEqual ? "Same formula" : "Different formulas",
    graphRelation: graph,
    correspondence: data.evidence.correspondence?.status || "none",
    rows,
  };
}

export function comparisonFailureSummary(errorCode) {
  if (errorCode === "GRAPH_SIZE_UNSUPPORTED") {
    return "The molecules were validated, but structural equivalence could not be determined within the graph matcher’s supported size. No identity conclusion is shown.";
  }
  return "No current molecular insights are available because this pair did not produce a validated comparison.";
}

export function filterMolecularInsightRows(rows, filter = "all") {
  if (!Array.isArray(rows) || !["all", "matches", "differs"].includes(filter)) return [];
  if (filter === "matches") return rows.filter((row) => row.equal);
  if (filter === "differs") return rows.filter((row) => !row.equal);
  return [...rows];
}

export function measurementsForCurrentRecord(record, kind) {
  const rows = record.measurements?.[kind] ?? [];
  const expected = kind === "bondLengths" ? { measurementKind: "bond-length", unit: "angstrom", atoms: 2 }
    : kind === "bondAngles" ? { measurementKind: "bond-angle", unit: "degree", atoms: 3 } : null;
  if (!expected) return [];
  const { atomById } = validateMoleculeRecord(record);
  return rows.filter((row) => Array.isArray(row.atom_ids) && row.validation_status === "valid" &&
    row.kind === expected.measurementKind && row.unit === expected.unit && row.atom_ids.length === expected.atoms && finite(row.value) &&
    row.graph_revision === record.graphRevision &&
    row.conformer_id === record.conformer.conformerId &&
    row.coordinate_revision === record.conformer.coordinateRevision &&
    row.atom_ids.every((id) => atomById.has(id)));
}
