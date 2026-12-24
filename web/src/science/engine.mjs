// Browser port of src/molecule_science/engine.py. Every chemistry operation is delegated to the RDKit WebAssembly
// module (wasm/); this file only orchestrates those calls in the same order as the Python reference and shapes the
// same record. The Python implementation remains the scientific reference (see wasm/parity).
import { pyDumpsFloats, sha256Hex } from "./pyjson.mjs";

export const SEED = 61453;
export const MAX_GRAPH_HEAVY_ATOMS = 32;
export const ENGINE_NAME = "RDKit";
const HBD_RULE = "RDKit Lipinski HDonor SMARTS: [$([N;!H0;v3]),$([N;!H0;+1;v4]),$([O,S;H1;+0]),$([n;H1;+0])]";
const ALLOWED_ELEMENTS = new Set(["C", "N", "O", "F", "Cl", "Br"]);
const CUSTOM_ID = /^user-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class ScienceError extends Error {
  constructor(code, message, operation, { details = {}, httpStatus = 422 } = {}) {
    super(message);
    this.name = "ScienceError";
    this.code = code;
    this.operation = operation;
    this.details = details;
    this.httpStatus = httpStatus;
  }

  toJSON() {
    return { code: this.code, message: this.message, operation: this.operation, retryable: false, details: this.details };
  }
}

const sorted2 = (a, b) => (a < b ? [a, b] : [b, a]);
const bondId = (a, b) => { const [l, r] = sorted2(a, b); return `bond:${l}|${r}`; };
const isoNow = () => new Date().toISOString();

export function createEngine(wasm, { now = isoNow, uuid = () => globalThis.crypto.randomUUID() } = {}) {
  const Molecule = wasm.Molecule;
  const version = wasm.rdkitVersion();
  const engineInfo = { name: ENGINE_NAME, version, pythonVersion: "n/a (WebAssembly)", os: "browser (WebAssembly)", architecture: "wasm32" };

  const graphRevision = async (id, smiles) => `graph-${(await sha256Hex(`${id}\0${smiles}`)).slice(0, 16)}`;
  const coordinateRevision = async (coordinates) => `coord-${(await sha256Hex(pyDumpsFloats(coordinates))).slice(0, 16)}`;

  function provenance(valueKind, method, moleculeId, graphRev, units, extra = {}) {
    return {
      value_kind: valueKind, method, engine: ENGINE_NAME, engine_version: version, input_molecule_id: moleculeId,
      graph_revision: graphRev, conformer_id: extra.conformer_id ?? null, coordinate_revision: extra.coordinate_revision ?? null,
      atom_ids: [], units, precision: extra.precision ?? null, seed: extra.seed ?? null, settings: extra.settings ?? {},
      limitations: extra.limitations ?? [],
    };
  }

  function extractCoordinates(xyz, ids) {
    return ids.map((atomId, i) => {
      const position = { x: xyz[3 * i], y: xyz[3 * i + 1], z: xyz[3 * i + 2] };
      if (!Object.values(position).every(Number.isFinite)) throw new ScienceError("NONFINITE_COORDINATE", "Conformer contains non-finite coordinates.", "validate-coordinates", { httpStatus: 500 });
      return { atomId, position };
    });
  }

  function validateGraph(atoms, bonds) {
    const errors = [];
    const atomIds = atoms.map((a) => a.atom_id);
    const bondIds = bonds.map((b) => b.bond_id);
    if (new Set(atomIds).size !== atomIds.length) errors.push({ code: "DUPLICATE_ATOM_ID", message: "Atom IDs must be unique." });
    if (new Set(bondIds).size !== bondIds.length) errors.push({ code: "DUPLICATE_BOND_ID", message: "Bond IDs must be unique." });
    const known = new Set(atomIds);
    for (const b of bonds) {
      if (!known.has(b.atom_a) || !known.has(b.atom_b)) errors.push({ code: "DANGLING_BOND", bondId: b.bond_id });
      if (b.atom_a === b.atom_b) errors.push({ code: "SELF_BOND", bondId: b.bond_id });
      if (![1.0, 1.5, 2.0, 3.0].includes(b.order)) errors.push({ code: "UNSUPPORTED_BOND_ORDER", bondId: b.bond_id });
    }
    return { status: errors.length ? "invalid" : "valid", rule_set: "molecule-graph-contract-v1", warnings: [], errors };
  }

  function descriptorsOf(mol) {
    return JSON.parse(mol.descriptorsJson());
  }

  function bondOrder(b) {
    return b.aromatic ? 1.5 : b.order;
  }

  function measureAll(atoms, bonds, coordsById, graphRev, conformerId, coordRev) {
    const adjacency = new Map(atoms.map((a) => [a.atom_id, new Set()]));
    const bondLengths = [];
    for (const b of bonds) {
      adjacency.get(b.atom_a).add(b.atom_b);
      adjacency.get(b.atom_b).add(b.atom_a);
      const p = coordsById[b.atom_a]; const q = coordsById[b.atom_b];
      bondLengths.push({
        measurement_id: b.bond_id, kind: "bond-length", value: Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z), unit: "angstrom",
        atom_ids: [b.atom_a, b.atom_b], graph_revision: graphRev, conformer_id: conformerId, coordinate_revision: coordRev,
        method: "Euclidean distance from canonical coordinates", validation_status: "valid",
      });
    }
    const bondAngles = [];
    for (const [center, neighbours] of adjacency) {
      const list = [...neighbours].sort();
      for (let i = 0; i < list.length; i += 1) {
        for (let j = i + 1; j < list.length; j += 1) {
          const [first, third] = [list[i], list[j]];
          const c = coordsById[center]; const p1 = coordsById[first]; const p3 = coordsById[third];
          const v1 = [p1.x - c.x, p1.y - c.y, p1.z - c.z]; const v2 = [p3.x - c.x, p3.y - c.y, p3.z - c.z];
          const n1 = Math.sqrt(v1[0] ** 2 + v1[1] ** 2 + v1[2] ** 2); const n2 = Math.sqrt(v2[0] ** 2 + v2[1] ** 2 + v2[2] ** 2);
          if (n1 === 0 || n2 === 0) throw new ScienceError("DEGENERATE_GEOMETRY", "Angle is undefined for a zero-length vector.", "bond-angle");
          const cosine = Math.min(1, Math.max(-1, (v1[0] * v2[0] + v1[1] * v2[1] + v1[2] * v2[2]) / (n1 * n2)));
          bondAngles.push({
            measurement_id: `angle:${first}|${center}|${third}`, kind: "bond-angle", value: (Math.acos(cosine) * 180) / Math.PI, unit: "degree",
            atom_ids: [first, center, third], graph_revision: graphRev, conformer_id: conformerId, coordinate_revision: coordRev,
            method: "Vector angle from canonical coordinates", validation_status: "valid",
          });
        }
      }
    }
    return { bondLengths, bondAngles };
  }

  // Equivalent of engine._build_molecule_record.
  async function buildMoleculeRecord(moleculeId, displayName, sourceKind, inputSmiles, atomIdsByMap, seed, minimize) {
    const graphRev = await graphRevision(moleculeId, inputSmiles);
    const mol = Molecule.fromSmiles(inputSmiles, true);
    if (!mol) throw new ScienceError("PARSE_ERROR", "Curated molecular input could not be parsed.", "parse", { details: { moleculeId }, httpStatus: 500 });
    const heavy = JSON.parse(mol.atomsJson());
    const seenMaps = new Set();
    const idByIndex = heavy.map((a) => {
      const id = atomIdsByMap[a.mapNum];
      if (id === undefined || seenMaps.has(a.mapNum)) throw new ScienceError("ATOM_MAP_FAILED", "Curated atom-map numbers are missing or duplicated.", "parse", { details: { moleculeId }, httpStatus: 500 });
      seenMaps.add(a.mapNum);
      return id;
    });
    if (seenMaps.size !== Object.keys(atomIdsByMap).length) throw new ScienceError("ATOM_MAP_FAILED", "Curated atom-map table does not match parsed atoms.", "parse", { details: { moleculeId }, httpStatus: 500 });

    const descriptors = descriptorsOf(mol);
    if (descriptors.formalCharge !== 0) throw new ScienceError("IDENTITY_MISMATCH", "Curated neutral molecule has nonzero formal charge.", "validate", { details: { moleculeId, formalCharge: descriptors.formalCharge }, httpStatus: 500 });

    const graphAtoms = heavy.map((a, i) => ({
      atom_id: idByIndex[i], element: a.symbol, atomic_number: a.atomicNum, formal_charge: a.formalCharge, isotope: a.isotope || null,
      aromatic: a.aromatic, explicit_hydrogens: a.explicitHs, implicit_hydrogens: a.implicitHs, parent_atom_id: null, atom_map_number: a.mapNum,
    }));
    const graphBonds = JSON.parse(mol.bondsJson()).map((b) => {
      const a = idByIndex[b.begin]; const c = idByIndex[b.end];
      return { bond_id: bondId(a, c), atom_a: a, atom_b: c, order: bondOrder(b), aromatic: b.aromatic };
    });
    const validation = validateGraph(graphAtoms, graphBonds);
    if (validation.status !== "valid") throw new ScienceError("GRAPH_INVALID", "Curated molecular graph violates the canonical graph contract.", "validate", { details: { moleculeId, errors: validation.errors }, httpStatus: 500 });

    const h = mol.addHs();
    const hAtoms0 = JSON.parse(h.atomsJson());
    const hBonds0 = JSON.parse(h.bondsJson());
    const ids = new Array(hAtoms0.length);
    hAtoms0.forEach((a, i) => { if (a.atomicNum !== 1) ids[i] = idByIndex[i]; });
    const parentOf = new Map();
    hBonds0.forEach((b) => {
      for (const [x, y] of [[b.begin, b.end], [b.end, b.begin]]) if (hAtoms0[x].atomicNum === 1 && hAtoms0[y].atomicNum !== 1) parentOf.set(x, y);
    });
    const perParent = {};
    hAtoms0.forEach((a, i) => {
      if (a.atomicNum !== 1) return;
      const neighbours = hBonds0.filter((b) => b.begin === i || b.end === i).map((b) => (b.begin === i ? b.end : b.begin)).filter((n) => hAtoms0[n].atomicNum !== 1);
      if (neighbours.length !== 1) throw new ScienceError("HYDROGEN_MAPPING_FAILED", "Generated hydrogen does not have exactly one heavy-atom parent.", "add-hydrogens", { details: { moleculeId }, httpStatus: 500 });
      const parentId = ids[parentOf.get(i)];
      perParent[parentId] = (perParent[parentId] ?? 0) + 1;
      ids[i] = `${parentId}:H${perParent[parentId]}`;
    });
    if (new Set(ids).size !== hAtoms0.length || ids.some((x) => x === undefined)) throw new ScienceError("HYDROGEN_MAPPING_FAILED", "Explicit atom identity mapping is incomplete or duplicated.", "add-hydrogens", { details: { moleculeId }, httpStatus: 500 });

    if (!Number.isInteger(seed) || seed < -1) {
      // The Python reference lets this reach RDKit, which raises an unhandled invariant violation (HTTP 500). The port
      // reports it as a clean validation error instead; this is a deliberate, documented difference.
      throw new ScienceError("INVALID_SEED", "seed must be an integer from -1 to 2147483647 for RDKit's embedder.", "validate-request", { details: { seed } });
    }
    const embedStatus = h.embed(seed);
    if (embedStatus < 0) throw new ScienceError("EMBED_FAILED", "ETKDGv3 could not generate a conformer.", "generate-coordinates", { details: { moleculeId, seed, status: embedStatus } });
    const generation = {
      engine: ENGINE_NAME, engineVersion: version, method: "ETKDGv3", randomSeed: seed, numThreads: 1, embeddingStatus: embedStatus,
      explicitHydrogens: true, options: { enforceChirality: h.enforceChirality() }, generatedAt: now(),
    };
    const generatedCoords = extractCoordinates(JSON.parse(h.coordinatesJson(embedStatus)), ids);
    const genRevision = await coordinateRevision(generatedCoords);
    let minimization = { status: "not-run", method: null };
    let selected = generatedCoords;
    let coordinateState = "generated-unminimized";
    if (minimize) {
      if (!h.mmffHasAllParams()) minimization = { status: "unsupported", method: "MMFF94s", reason: "MMFF94s parameters are unavailable for this molecule." };
      else {
        const r = JSON.parse(h.mmffMinimize(embedStatus, 200));
        if (!r.setup) throw new ScienceError("FORCEFIELD_SETUP_FAILED", "MMFF94s force field could not be set up.", "minimize", { details: { moleculeId } });
        const base = { method: "MMFF94s", engine: ENGINE_NAME, engineVersion: version, iterationsLimit: 200, optimizerCode: r.code };
        if (r.code === 0) {
          minimization = { status: "converged", ...base, energyBeforeKcalMol: r.energyBefore };
          selected = extractCoordinates(JSON.parse(h.coordinatesJson(embedStatus)), ids);
          if (r.energyAfter !== undefined) minimization.energyAfterKcalMol = r.energyAfter;
          coordinateState = "minimized";
        } else if (r.code === 1) {
          minimization = { status: "not-converged", ...base, energyBeforeKcalMol: r.energyBefore, reason: "Optimizer reached its iteration limit without convergence." };
        } else {
          minimization = { status: "failed", ...base, reason: "Optimizer returned an unsupported status code." };
        }
      }
    }
    const coordRev = await coordinateRevision(selected);
    const conformerId = `${moleculeId}:${coordRev}`;
    // Read atoms and bonds after MMFF set-up: it re-perceives aromaticity (MMFF model) in place, as in the reference.
    const hAtoms = JSON.parse(h.atomsJson());
    const hBonds = JSON.parse(h.bondsJson());
    const allAtoms = hAtoms.map((a, i) => ({
      atom_id: ids[i], element: a.symbol, atomic_number: a.atomicNum, formal_charge: a.formalCharge, isotope: a.isotope || null,
      aromatic: a.aromatic, explicit_hydrogens: a.explicitHs, implicit_hydrogens: a.implicitHs,
      parent_atom_id: a.atomicNum === 1 ? ids[parentOf.get(i)] : null, atom_map_number: a.mapNum || null,
    }));
    const allBonds = hBonds.map((b) => ({ bond_id: bondId(ids[b.begin], ids[b.end]), atom_a: ids[b.begin], atom_b: ids[b.end], order: bondOrder(b), aromatic: b.aromatic }));
    const fullValidation = validateGraph(allAtoms, allBonds);
    if (fullValidation.status !== "valid") throw new ScienceError("GRAPH_INVALID", "Hydrogen-expanded molecular graph violates the canonical graph contract.", "validate", { details: { moleculeId, errors: fullValidation.errors }, httpStatus: 500 });
    const coordsById = Object.fromEntries(selected.map((c) => [c.atomId, c.position]));
    if (Object.keys(coordsById).length !== allAtoms.length) throw new ScienceError("COORDINATE_VALIDATION_FAILED", "Generated coordinate array is incomplete or non-finite.", "validate-coordinates", { details: { moleculeId }, httpStatus: 500 });
    const measurements = measureAll(allAtoms, allBonds, coordsById, graphRev, conformerId, coordRev);
    const ident = {
      formula: descriptors.formula, averageMolarMass: descriptors.averageMolarMass, averageMolarMassUnit: "g/mol",
      atomicMassConvention: "RDKit Descriptors.MolWt average atomic weights; exact RDKit version recorded", formalCharge: descriptors.formalCharge,
      hydrogenBondDonors: descriptors.hydrogenBondDonors, hydrogenBondAcceptors: descriptors.hydrogenBondAcceptors,
      heavyAtomCount: descriptors.heavyAtomCount, ringCount: descriptors.ringCount, rotatableBondCount: descriptors.rotatableBondCount,
    };
    return {
      moleculeId, displayName, sourceKind, inputSmiles, canonicalSmiles: mol.toSmiles(true, true), graphRevision: graphRev, identity: ident, validation,
      atoms: allAtoms, bonds: allBonds,
      conformer: {
        conformerId, coordinateRevision: coordRev, coordinateState, coordinateUnit: "angstrom", coordinates: selected, generation, minimization,
        coordinateValidation: { status: "valid", atomCount: allAtoms.length, mappingVerified: true },
      },
      measurements,
      provenance: {
        formula: provenance("graph-derived", "RDKit CalcMolFormula", moleculeId, graphRev, "count"),
        averageMolarMass: provenance("graph-derived", "RDKit Descriptors.MolWt average atomic weights", moleculeId, graphRev, "g/mol", { limitations: ["Average molecular mass, not exact monoisotopic mass."] }),
        hydrogenBondDonors: provenance("graph-derived", HBD_RULE, moleculeId, graphRev, "count", { limitations: ["Rule-based descriptor; not an observed intermolecular hydrogen bond."] }),
        coordinates: provenance("coordinate-measured", "RDKit ETKDGv3", moleculeId, graphRev, "angstrom", { conformer_id: conformerId, coordinate_revision: coordRev, seed, settings: generation.options, limitations: ["Generated conformer; not an experimental structure or exhaustive conformer search."] }),
        minimization: { ...minimization, limitations: ["MMFF94s molecular mechanics; convergence does not prove a global minimum or experimental accuracy."] },
      },
      engine: engineInfo,
      generatedCoordinateRevision: genRevision,
    };
  }

  function validateMolecule(spec) {
    return spec;
  }

  // ---- public API -----------------------------------------------------------------------------------------------

  function listLibrary(registry, moleculeId = null) {
    const specs = moleculeId === null ? registry : registry.filter((s) => s.id === moleculeId);
    if (moleculeId !== null && specs.length === 0) throw new ScienceError("MOLECULE_NOT_FOUND", "Molecule ID is not present in the curated library.", "library", { details: { moleculeId }, httpStatus: 404 });
    const molecules = specs.map((spec) => {
      const mol = Molecule.fromSmiles(spec.inputSmiles, true);
      if (!mol) throw new ScienceError("PARSE_ERROR", "Curated molecular input could not be parsed.", "library", { details: { moleculeId: spec.id }, httpStatus: 500 });
      const identity = descriptorsOf(mol);
      mol.clearAtomMaps();
      return {
        moleculeId: spec.id, displayName: spec.displayName, aliases: [...spec.aliases], tags: [...spec.tags], description: spec.lesson,
        sourceKind: spec.sourceKind, canonicalSmiles: mol.toSmiles(true, true), identity,
      };
    });
    return { registryVersion: 1, count: molecules.length, engine: { name: ENGINE_NAME, version }, molecules };
  }

  function buildCurated(registry, moleculeId, seed = SEED, minimize = true) {
    const spec = registry.find((s) => s.id === moleculeId);
    if (!spec) throw new ScienceError("UNSUPPORTED_MOLECULE", "Molecule ID is not present in the curated registry.", "parse", { details: { moleculeId } });
    const idsByMap = Object.fromEntries(Object.entries(spec.atomIdsByMap).map(([k, v]) => [Number(k), v]));
    return buildMoleculeRecord(spec.id, spec.displayName, spec.sourceKind, spec.inputSmiles, idsByMap, seed, minimize);
  }

  async function buildCustom(inputSmiles, displayName = null, seed = SEED, minimize = true, moleculeId = null) {
    if (typeof inputSmiles !== "string" || !inputSmiles.trim()) throw new ScienceError("EMPTY_SMILES", "Enter a SMILES structure before building the molecule.", "parse");
    if (inputSmiles.length > 4096) throw new ScienceError("SMILES_TOO_LONG", "SMILES input must be at most 4096 characters.", "validate", { details: { maximumCharacters: 4096 } });
    const entered = inputSmiles.trim();
    if (/[@/\\]/.test(entered)) throw new ScienceError("UNSUPPORTED_STEREOCHEMISTRY", "This version does not support stereochemical SMILES. Remove stereo markers and retry.", "validate");
    const mol = Molecule.fromSmiles(entered, false);
    if (!mol) throw new ScienceError("PARSE_ERROR", "RDKit could not parse this SMILES. Check the structure syntax and try again.", "parse");
    const sanitizeError = mol.sanitize();
    if (sanitizeError) throw new ScienceError("SANITIZE_ERROR", "RDKit could not validate the structure's valence and bonding.", "validate", { details: { exceptionType: sanitizeError } });
    if (mol.numAtoms() === 0) throw new ScienceError("EMPTY_SMILES", "Enter one molecule as a SMILES structure.", "parse");
    if (mol.fragmentCount() !== 1) throw new ScienceError("UNSUPPORTED_DISCONNECTED", "Use one connected molecule; salts and mixtures are outside the supported scope.", "validate");
    if (mol.numHeavyAtoms() > MAX_GRAPH_HEAVY_ATOMS) throw new ScienceError("GRAPH_SIZE_UNSUPPORTED", `Custom molecules support at most ${MAX_GRAPH_HEAVY_ATOMS} heavy atoms.`, "validate", { details: { maximum: MAX_GRAPH_HEAVY_ATOMS } });
    for (const atom of JSON.parse(mol.atomsJson())) {
      if (!ALLOWED_ELEMENTS.has(atom.symbol)) throw new ScienceError("UNSUPPORTED_ELEMENT", `Element ${atom.symbol} is not supported. Use C, N, O, F, Cl or Br.`, "validate", { details: { element: atom.symbol } });
      if (atom.formalCharge !== 0 || atom.isotope || atom.radicals) throw new ScienceError("UNSUPPORTED_ATOM_STATE", "Charged, isotopic and radical structures are outside the supported scope.", "validate", { details: { element: atom.symbol } });
      if (atom.mapNum) throw new ScienceError("UNSUPPORTED_ATOM_MAPS", "User-supplied atom maps are not accepted; remove map labels and retry.", "validate");
    }
    if (displayName !== null && displayName !== undefined && (typeof displayName !== "string" || displayName.trim().length > 80 || /[\u0000-\u001f]/.test(displayName))) {
      throw new ScienceError("INVALID_DISPLAY_NAME", "Name must be 1–80 printable characters.", "validate");
    }
    const name = typeof displayName === "string" && displayName.trim() ? displayName.trim() : "Custom molecule";
    const customId = moleculeId ?? `user-${uuid()}`;
    if (!CUSTOM_ID.test(customId)) throw new ScienceError("INVALID_CUSTOM_ID", "Custom molecule identity is invalid.", "validate");
    const idsByMap = {};
    for (let i = 1; i <= mol.numAtoms(); i += 1) { mol.setAtomMapNum(i - 1, i); idsByMap[i] = `${customId}:A${i}`; }
    const mappedSmiles = mol.toSmiles(false, true);
    const record = await buildMoleculeRecord(customId, name, "user-created", mappedSmiles, idsByMap, seed, minimize);
    mol.clearAtomMaps();
    const canonicalSmiles = mol.toSmiles(true, false);
    const newRevision = await graphRevision(customId, `molecule-science-record/v2\0${canonicalSmiles}`);
    record.graphRevision = newRevision;
    for (const group of Object.values(record.measurements)) for (const m of group) m.graph_revision = newRevision;
    for (const item of Object.values(record.provenance)) if (item && typeof item === "object" && "graph_revision" in item) item.graph_revision = newRevision;
    return {
      ...record, schemaVersion: "molecule-science-record/v2", origin: "user-smiles", inputSmiles: entered, mappedInputSmiles: mappedSmiles, canonicalSmiles,
      createdAt: now(), userMetadata: { displayName: name, notes: "" },
    };
  }

  // ---- comparison (engine.compare_molecule_records) -------------------------------------------------------------

  function validatedGraph(record) {
    const atoms = new Map();
    for (const a of record.atoms) {
      if (typeof a?.atom_id !== "string" || !a.atom_id.trim() || atoms.has(a.atom_id)) throw new ScienceError("GRAPH_INVALID", "Molecule records violate the canonical atom/bond contract.", "validate-graph", { httpStatus: 500 });
      atoms.set(a.atom_id, a);
    }
    const edges = new Map();
    for (const b of record.bonds) {
      if (!atoms.has(b.atom_a) || !atoms.has(b.atom_b) || b.atom_a === b.atom_b || ![1, 1.5, 2, 3].includes(b.order)) throw new ScienceError("GRAPH_INVALID", "Molecule records violate the canonical atom/bond contract.", "validate-graph", { httpStatus: 500 });
      const key = sorted2(b.atom_a, b.atom_b).join("\u0000");
      if (edges.has(key)) throw new ScienceError("GRAPH_INVALID", "Molecule records violate the canonical atom/bond contract.", "validate-graph", { httpStatus: 500 });
      edges.set(key, { a: b.atom_a, b: b.atom_b, order: b.order, aromatic: b.aromatic });
    }
    return { atoms, edges };
  }

  function canonicalGraphSmiles({ atoms, edges }) {
    const order = [...atoms.keys()];
    const index = new Map(order.map((id, i) => [id, i]));
    const flatAtoms = [];
    for (const id of order) {
      const a = atoms.get(id);
      flatAtoms.push(a.atomic_number, a.formal_charge, a.isotope ?? 0, a.aromatic ? 1 : 0, 0);
    }
    const flatBonds = [];
    for (const e of edges.values()) flatBonds.push(index.get(e.a), index.get(e.b), { 1: 2, 1.5: 3, 2: 4, 3: 6 }[e.order], e.aromatic ? 1 : 0);
    const mol = Molecule.fromGraph(flatAtoms, flatBonds);
    if (!mol || mol.sanitize()) throw new ScienceError("GRAPH_UNSUPPORTED", "Validated graph uses chemistry that RDKit cannot canonicalize under the supported graph contract.", "compare-graph");
    if (JSON.parse(mol.atomsJson()).some((a) => a.chiral) || JSON.parse(mol.bondsJson()).some((b) => b.stereo)) throw new ScienceError("STEREOCHEMISTRY_UNSUPPORTED", "Stereochemical graph comparison is not represented by the current record contract.", "compare-graph");
    return mol.toSmiles(true, true);
  }

  function graphsIsomorphic(left, right) {
    const lg = validatedGraph(left); const rg = validatedGraph(right);
    const heavy = (g) => [...g.atoms.values()].filter((a) => a.element !== "H").length;
    const lh = heavy(lg); const rh = heavy(rg);
    if (Math.max(lh, rh) > MAX_GRAPH_HEAVY_ATOMS) throw new ScienceError("GRAPH_SIZE_UNSUPPORTED", `Graph comparison supports at most ${MAX_GRAPH_HEAVY_ATOMS} heavy atoms per record.`, "compare-graph", { details: { leftHeavyAtoms: lh, rightHeavyAtoms: rh, maximum: MAX_GRAPH_HEAVY_ATOMS } });
    if (lg.atoms.size !== rg.atoms.size || lg.edges.size !== rg.edges.size) return false;
    return canonicalGraphSmiles(lg) === canonicalGraphSmiles(rg);
  }

  function graphSignature(record) {
    const { atoms, edges } = validatedGraph(record);
    const heavy = new Map([...atoms].filter(([, a]) => a.element !== "H"));
    const labels = [...heavy].map(([id, a]) => [id, a.element, a.formal_charge, a.isotope ?? null, a.aromatic]).sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
    const es = [...edges.values()].filter((e) => heavy.has(e.a) && heavy.has(e.b)).map((e) => [sorted2(e.a, e.b), e.order, e.aromatic]).sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1));
    return JSON.stringify([labels, es]);
  }

  function adjacencyList(record) {
    const { atoms, edges } = validatedGraph(record);
    const heavy = new Set([...atoms].filter(([, a]) => a.element !== "H").map(([id]) => id));
    return [...edges.values()].flatMap((e) => {
      const [a, b] = sorted2(e.a, e.b);
      return heavy.has(a) && heavy.has(b) ? [`${a}—${b} (${e.order.toFixed(1)})`] : [];
    });
  }

  function features(record) {
    const { atoms, edges } = validatedGraph(record);
    const adj = new Map([...atoms.keys()].map((id) => [id, new Set()]));
    for (const e of edges.values()) { adj.get(e.a).add(e.b); adj.get(e.b).add(e.a); }
    let alcoholOH = false; let ether = false;
    for (const [id, atom] of atoms) {
      if (atom.element !== "O") continue;
      const neighbours = [...adj.get(id)].map((n) => atoms.get(n));
      const c = neighbours.filter((n) => n.element === "C").length;
      const hh = neighbours.filter((n) => n.element === "H").length;
      alcoholOH = alcoholOH || (c === 1 && hh === 1);
      ether = ether || (c === 2 && hh === 0);
    }
    return { alcoholOH, ether };
  }

  function compareRecords(leftIn, rightIn) {
    const left = structuredClone(leftIn); const right = structuredClone(rightIn);
    const lg = left.identity; const rg = right.identity;
    const graphEqual = graphsIsomorphic(left, right);
    const lf = features(left); const rf = features(right);
    return {
      status: "complete", left, right,
      evidence: {
        formula: { equal: lg.formula === rg.formula, left: lg.formula, right: rg.formula, kind: "graph-derived" },
        averageMolarMass: { comparable: Math.abs(lg.averageMolarMass - rg.averageMolarMass) <= 1e-6, left: lg.averageMolarMass, right: rg.averageMolarMass, tolerance: 1e-6, unit: "g/mol" },
        graph: { identical: graphSignature(left) === graphSignature(right), isomorphicElementBondGraph: graphEqual, adjacencyLeft: adjacencyList(left), adjacencyRight: adjacencyList(right) },
        correspondence: { status: graphEqual ? "ambiguous" : "none", pairs: [], rule: "No cross-isomer atom identity is inferred from element or array order." },
        featureEvidence: [
          { feature: "alcohol O-H group", left: lf.alcoholOH ? "present" : "absent", right: rf.alcoholOH ? "present" : "absent", rule: "Graph motif: oxygen has one carbon neighbor and one hydrogen." },
          { feature: "ether C-O-C group", left: lf.ether ? "present" : "absent", right: rf.ether ? "present" : "absent", rule: "Graph motif: oxygen has two carbon neighbors and no hydrogen." },
          { feature: "hydrogen-bond donor count", left: lg.hydrogenBondDonors, right: rg.hydrogenBondDonors, rule: HBD_RULE },
        ],
        geometryComparison: { status: "side-specific", reason: "No chemically equivalent atom mapping is asserted for these constitutional isomers.", leftCoordinateRevision: left.conformer.coordinateRevision, rightCoordinateRevision: right.conformer.coordinateRevision },
      },
      engine: left.engine,
    };
  }

  return { version, engineInfo, listLibrary, buildCurated, buildCustom, compareRecords, validateMolecule };
}
