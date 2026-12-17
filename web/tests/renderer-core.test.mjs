import test from "node:test";
import assert from "node:assert/strict";
import { bondViewerGeometry, buildMolecularInsights, comparisonFailureSummary, comparisonSummary, createComparisonClient, createRequestSequence, filterMolecularInsightRows, initializeViewer, isCurrentRequest, measurementsForCurrentRecord, readServiceJson, resolvePickedAtomId, toViewerModel, validateMoleculeRecord, watchViewerContextLoss } from "../renderer-core.mjs";

function fixture(moleculeId = "fixture-a") {
  return {
    moleculeId,
    displayName: moleculeId,
    graphRevision: `graph-${moleculeId}`,
    engine: { name: "RDKit", version: "2026.09.1" },
    provenance: { coordinates: { value_kind: "coordinate-measured", graph_revision: `graph-${moleculeId}`, conformer_id: `${moleculeId}:conf-r1`, coordinate_revision: `${moleculeId}:coord-r1`, units: "angstrom" } },
    validation: { status: "valid" },
    identity: { formula: "C2H6O", averageMolarMass: 46.069, hydrogenBondDonors: 7, hydrogenBondAcceptors: 1 },
    atoms: [
      { atom_id: `${moleculeId}:C1`, element: "C" },
      { atom_id: `${moleculeId}:O1`, element: "O" },
      { atom_id: `${moleculeId}:O1:H1`, element: "H", parent_atom_id: `${moleculeId}:O1` },
    ],
    bonds: [
      { bond_id: `${moleculeId}:b1`, atom_a: `${moleculeId}:C1`, atom_b: `${moleculeId}:O1`, order: 1, aromatic: false },
      { bond_id: `${moleculeId}:b2`, atom_a: `${moleculeId}:O1`, atom_b: `${moleculeId}:O1:H1`, order: 1, aromatic: false },
    ],
    conformer: {
      conformerId: `${moleculeId}:conf-r1`, coordinateRevision: `${moleculeId}:coord-r1`,
      coordinateState: "generated-unminimized", coordinateUnit: "angstrom",
      coordinateValidation: { status: "valid", mappingVerified: true, atomCount: 3 },
      generation: { method: "ETKDGv3", engineVersion: "2026.09.1", randomSeed: 61453 },
      minimization: { status: "not-converged", method: "MMFF94s" },
      coordinates: [
        { atomId: `${moleculeId}:O1:H1`, position: { x: 2, y: 0, z: 0 } },
        { atomId: `${moleculeId}:O1`, position: { x: 1, y: 0, z: 0 } },
        { atomId: `${moleculeId}:C1`, position: { x: 0, y: 0, z: 0 } },
      ],
    },
    measurements: { bondLengths: [
      { kind: "bond-length", unit: "angstrom", validation_status: "valid", graph_revision: `graph-${moleculeId}`, conformer_id: `${moleculeId}:conf-r1`, coordinate_revision: `${moleculeId}:coord-r1`, atom_ids: [`${moleculeId}:C1`, `${moleculeId}:O1`], value: 1 },
      { kind: "bond-length", unit: "angstrom", validation_status: "valid", graph_revision: `graph-${moleculeId}`, conformer_id: `${moleculeId}:conf-r1`, coordinate_revision: "stale-coordinate-rev", atom_ids: [`${moleculeId}:C1`, `${moleculeId}:O1`], value: 99 },
    ] },
  };
}

test("viewer conversion preserves canonical atom IDs, ID-keyed coordinates, explicit H, and graph bond endpoints", () => {
  const record = fixture();
  const converted = toViewerModel(record);
  assert.deepEqual(converted.atoms.map((atom) => atom.properties.canonicalAtomId), record.atoms.map((atom) => atom.atom_id));
  assert.equal(converted.atoms[0].x, 0);
  assert.equal(converted.atoms[1].x, 1);
  assert.equal(converted.atoms[2].x, 2);
  assert.equal(converted.atoms[2].elem, "H");
  assert.deepEqual(converted.atoms[0].bonds, [1]);
  assert.deepEqual(converted.atoms[1].bonds, [0, 2]);
  assert.deepEqual(converted.atoms[2].bonds, [1]);
  assert.equal(converted.atoms[0].properties.coordinateRevision, record.conformer.coordinateRevision);
});

test("invalid, incomplete, duplicate, and nonfinite coordinate mappings fail closed", () => {
  const missing = fixture();
  missing.conformer.coordinates.pop();
  assert.throws(() => toViewerModel(missing), /one-to-one/);
  const nonfinite = fixture();
  nonfinite.conformer.coordinates[0].position.x = Number.NaN;
  assert.throws(() => validateMoleculeRecord(nonfinite), /non-finite/);
  const duplicate = fixture();
  duplicate.conformer.coordinates[0].atomId = duplicate.conformer.coordinates[1].atomId;
  assert.throws(() => validateMoleculeRecord(duplicate), /Duplicate coordinate/);
});

test("missing bond endpoints and unsupported minimization labels fail safely", () => {
  const dangling = fixture();
  dangling.bonds[0].atom_b = "absent";
  assert.throws(() => validateMoleculeRecord(dangling), /invalid canonical endpoints/);
  const falselyMinimized = fixture();
  falselyMinimized.conformer.coordinateState = "minimized";
  assert.throws(() => validateMoleculeRecord(falselyMinimized), /converged minimization/);
  const falseGenerated = fixture();
  falseGenerated.conformer.minimization.status = "converged";
  assert.throws(() => validateMoleculeRecord(falseGenerated), /cannot be labeled generated-unminimized/);
});

test("coordinate provenance tied to another graph or coordinate revision is rejected", () => {
  const stale = fixture();
  stale.provenance.coordinates.coordinate_revision = "previous-coordinate-revision";
  assert.throws(() => validateMoleculeRecord(stale), /provenance does not match/);
});

test("stale measurements are not exposed for a current graph/conformer/coordinate revision", () => {
  const record = fixture();
  assert.equal(measurementsForCurrentRecord(record, "bondLengths").length, 1);
  const stale = fixture();
  stale.measurements.bondLengths[0].graph_revision = "old-graph";
  assert.equal(measurementsForCurrentRecord(stale, "bondLengths").length, 0);
});

test("display comparison reads formulas, graph evidence, and descriptors from current service records", () => {
  const left = fixture("left");
  const right = fixture("right");
  right.identity.hydrogenBondDonors = 2;
  const response = {
    left, right,
    evidence: {
      formula: { equal: true, left: left.identity.formula, right: right.identity.formula },
      averageMolarMass: { comparable: true, left: left.identity.averageMolarMass, right: right.identity.averageMolarMass, tolerance: 1e-6 },
      graph: { isomorphicElementBondGraph: false },
    },
  };
  assert.match(comparisonSummary(response), /C2H6O/);
  assert.match(comparisonSummary(response), /graph matcher reports different connectivity/);
  assert.match(comparisonSummary(response), /7 versus 2/);
});

test("same-molecule comparison is described deliberately", () => {
  const record = fixture("same");
  assert.match(comparisonSummary({
    left: record, right: record,
    evidence: {
      formula: { equal: true, left: "C2H6O", right: "C2H6O" },
      averageMolarMass: { comparable: true },
      graph: { isomorphicElementBondGraph: true },
    },
  }), /same molecule ID is selected in both slots/);
});

test("molecular insights distinguish same formula from different graph and compare record-backed properties", () => {
  const data = comparison(fixture("ethanol"), fixture("ether"));
  data.left.displayName = "Alcohol label";
  data.right.displayName = "Ether label";
  data.left.identity.hydrogenBondDonors = 1;
  data.right.identity.hydrogenBondDonors = 0;
  data.left.identity.hydrogenBondAcceptors = 1;
  data.right.identity.hydrogenBondAcceptors = 1;
  data.left.identity.ringCount = 0;
  data.right.identity.ringCount = 0;
  data.left.identity.rotatableBondCount = 0;
  data.right.identity.rotatableBondCount = 0;
  data.evidence.correspondence = { status: "none", pairs: [] };

  const insight = buildMolecularInsights(data);
  assert.equal(insight.identity, "Different molecule IDs");
  assert.equal(insight.formulaRelation, "Same formula");
  assert.equal(insight.graphRelation, "different-graph");
  assert.match(insight.summary, /formulas match, but the graph comparison finds different/);
  assert.deepEqual(insight.rows.find((row) => row.key === "mass"), {
    key: "mass", label: "Average molar mass", valueA: "46.069", valueB: "46.069", unit: "g/mol",
    description: "RDKit Descriptors.MolWt using average atomic weights; values are shown to 0.001 g/mol.", equal: true,
  });
  assert.equal(insight.rows.find((row) => row.key === "donors").equal, false);
  assert.equal(insight.rows.find((row) => row.key === "acceptors").equal, true);
  assert.match(insight.rows.find((row) => row.key === "atoms").description, /explicit hydrogen/);
});

test("molecular insights report differing formulas, mass, minimization and omit absent descriptors", () => {
  const data = comparison(fixture("ethanol"), fixture("propanone"));
  data.right.identity.formula = "C3H6O";
  data.right.identity.averageMolarMass = 58.080;
  data.right.identity.hydrogenBondDonors = 0;
  data.right.identity.hydrogenBondAcceptors = undefined;
  delete data.left.identity.ringCount;
  delete data.right.identity.ringCount;
  delete data.left.identity.rotatableBondCount;
  delete data.right.identity.rotatableBondCount;
  data.evidence.formula = { equal: false, left: "C2H6O", right: "C3H6O" };
  data.evidence.averageMolarMass = { comparable: false, left: 46.069, right: 58.080, tolerance: 1e-6, unit: "g/mol" };
  const insight = buildMolecularInsights(data);
  assert.equal(insight.formulaRelation, "Different formulas");
  assert.match(insight.summary, /formulas and element-and-bond connectivity differ/);
  assert.equal(insight.rows.some((row) => row.key === "acceptors"), false);
  assert.equal(insight.rows.some((row) => row.key === "rings"), false);
  assert.equal(insight.rows.find((row) => row.key === "mass").equal, false);
  assert.equal(insight.rows.find((row) => row.key === "minimization").valueA, "generated-unminimized · MMFF94s not-converged");
});

test("molecular insights distinguish isomorphic records from exact record identity", () => {
  const left = fixture("saved-a");
  const right = fixture("saved-b");
  const data = comparison(left, right);
  data.evidence.graph.isomorphicElementBondGraph = true;
  data.evidence.correspondence = { status: "ambiguous", pairs: [] };
  const distinct = buildMolecularInsights(data);
  assert.equal(distinct.identity, "Different molecule IDs · same graph");
  assert.match(distinct.summary, /No atom-to-atom correspondence is asserted/);
  const sameRecord = buildMolecularInsights(comparison(left, left));
  assert.equal(sameRecord.identity, "Same molecule ID");
  assert.equal(sameRecord.graphRelation, "same-record");
});

test("insight filters select only matching or differing rows and graph-size failure stays uncertain", () => {
  const rows = [{ equal: true, key: "formula" }, { equal: false, key: "donors" }];
  assert.deepEqual(filterMolecularInsightRows(rows, "all"), rows);
  assert.deepEqual(filterMolecularInsightRows(rows, "matches"), [rows[0]]);
  assert.deepEqual(filterMolecularInsightRows(rows, "differs"), [rows[1]]);
  const unsupported = comparisonFailureSummary("GRAPH_SIZE_UNSUPPORTED");
  assert.match(unsupported, /could not be determined/);
  assert.match(unsupported, /No identity conclusion/);
});

test("late UI responses are not considered current", () => {
  assert.equal(isCurrentRequest(4, 4), true);
  assert.equal(isCurrentRequest(3, 4), false);
});

test("3D picks resolve by canonical metadata across reordered viewer atoms and reject stale identities", () => {
  const record = fixture("restored-fixture");
  const { atoms } = toViewerModel(record);
  const serialToId = new Map(atoms.map((atom) => [atom.serial, atom.properties.canonicalAtomId]));
  const reorderedPick = { ...atoms[2], serial: atoms[2].serial, properties: { ...atoms[2].properties } };
  assert.equal(resolvePickedAtomId(reorderedPick, record, serialToId), "restored-fixture:O1:H1");
  assert.equal(resolvePickedAtomId({ serial: 3 }, record, serialToId), "restored-fixture:O1:H1");
  assert.equal(resolvePickedAtomId({ ...reorderedPick, properties: { ...reorderedPick.properties, moleculeId: "another-molecule" } }, record, serialToId), null);
  assert.equal(resolvePickedAtomId({ ...reorderedPick, properties: { ...reorderedPick.properties, coordinateRevision: "old-revision" } }, record, serialToId), null);
  assert.equal(resolvePickedAtomId({ serial: 99 }, record, serialToId), null);
  assert.equal(resolvePickedAtomId({ serial: 1, properties: { canonicalAtomId: "unknown" } }, record, serialToId), null);
});

test("current request sequence accepts only the last completed response", async () => {
  const requests = createRequestSequence();
  const deferred = () => {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
  };
  const oldResponse = deferred();
  const newResponse = deferred();
  const oldId = requests.begin();
  const oldResult = oldResponse.promise.then((value) => requests.isCurrent(oldId) ? value : null);
  const newId = requests.begin();
  const newResult = newResponse.promise.then((value) => requests.isCurrent(newId) ? value : null);
  newResponse.resolve("dimethyl-ether");
  oldResponse.resolve("ethanol");
  assert.equal(await newResult, "dimethyl-ether");
  assert.equal(await oldResult, null);
});

test("service response parsing keeps HTTP errors and malformed JSON distinguishable", async () => {
  await assert.rejects(readServiceJson({ json: async () => { throw new SyntaxError("bad"); } }), /malformed JSON/);
  await assert.rejects(readServiceJson({ ok: false, status: 422, json: async () => ({ error: { code: "GRAPH_SIZE_UNSUPPORTED", message: "Science service limitation." } }) }), (error) => error.code === "GRAPH_SIZE_UNSUPPORTED" && /limitation/.test(error.message));
  assert.deepEqual(await readServiceJson({ ok: true, status: 200, json: async () => ({ status: "complete" }) }), { status: "complete" });
});

function comparison(left = fixture("ethanol"), right = fixture("dme")) {
  return {
    status: "complete", left, right,
    evidence: {
      formula: { equal: left.identity.formula === right.identity.formula, left: left.identity.formula, right: right.identity.formula },
      averageMolarMass: { comparable: Math.abs(left.identity.averageMolarMass - right.identity.averageMolarMass) <= 0.001, left: left.identity.averageMolarMass, right: right.identity.averageMolarMass, tolerance: 0.001 },
      graph: { isomorphicElementBondGraph: false },
    },
  };
}

const jsonResponse = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const expectedPair = { left: "ethanol", right: "dme" };
const requestBody = { leftMoleculeId: "ethanol", rightMoleculeId: "dme", seed: 61453, minimize: true };

test("the production comparison client ignores delayed older switching responses", async () => {
  const pending = [];
  const client = createComparisonClient((url, options) => new Promise((resolve) => pending.push({ resolve, body: JSON.parse(options.body) })));
  const oldId = client.begin();
  const older = client.request(oldId, { left: "ethanol", right: "dme" }, requestBody);
  const newId = client.begin();
  const newer = client.request(newId, { left: "dme", right: "ethanol" }, { ...requestBody, leftMoleculeId: "dme", rightMoleculeId: "ethanol" });
  assert.deepEqual(pending.map((item) => [item.body.leftMoleculeId, item.body.rightMoleculeId]), [["ethanol", "dme"], ["dme", "ethanol"]]);
  pending[1].resolve(jsonResponse(comparison(fixture("dme"), fixture("ethanol"))));
  const newResult = await newer;
  assert.equal(newResult.status, "success");
  assert.equal(newResult.data.left.moleculeId, "dme");
  pending[0].resolve(jsonResponse(comparison()));
  assert.equal((await older).status, "stale");
});

test("a failed comparison can retry successfully through the same frontend client", async () => {
  let calls = 0;
  const client = createComparisonClient(async () => ++calls === 1
    ? jsonResponse({ error: { message: "temporary failure" } }, 503)
    : jsonResponse(comparison()));
  const failed = await client.request(client.begin(), expectedPair, requestBody);
  assert.equal(failed.status, "error");
  assert.match(failed.error.message, /temporary failure/);
  const retried = await client.request(client.begin(), expectedPair, requestBody);
  assert.equal(retried.status, "success");
  assert.equal(retried.data.left.moleculeId, "ethanol");
});

test("a failed replacement never returns the prior pair as a current result", async () => {
  let calls = 0;
  const client = createComparisonClient(async () => ++calls === 1
    ? jsonResponse(comparison())
    : jsonResponse({ error: { code: "GRAPH_SIZE_UNSUPPORTED", message: "Graph comparison exceeds the supported size." } }, 422));
  const first = await client.request(client.begin(), expectedPair, requestBody);
  assert.equal(first.status, "success");
  const replacement = await client.request(client.begin(), { left: "benzene", right: "cyclohexane" }, {
    ...requestBody, leftMoleculeId: "benzene", rightMoleculeId: "cyclohexane",
  });
  assert.equal(replacement.status, "error");
  assert.equal(replacement.data, undefined);
  assert.equal(replacement.error.code, "GRAPH_SIZE_UNSUPPORTED");
});

test("actual comparison boundary rejects malformed, incomplete, nonfinite, stale and dangling records", async () => {
  const base = comparison();
  const corruptions = [
    (data) => { delete data.left.moleculeId; },
    (data) => { data.left.atoms = []; },
    (data) => { delete data.left.conformer.coordinates[0].position.z; },
    (data) => { data.left.conformer.coordinates[0].position.w = 1; },
    (data) => { data.left.conformer.coordinates[0].position.x = null; },
    (data) => { data.left.conformer.coordinates[0].atomId = "unknown-coordinate-atom"; },
    (data) => { data.left.conformer.coordinateRevision = "stale-coordinate"; },
    (data) => { data.left.provenance.coordinates.graph_revision = "stale-graph"; },
    (data) => { data.left.bonds[0].atom_b = "unknown-bond-atom"; },
  ];
  for (const corrupt of corruptions) {
    const payload = structuredClone(base);
    corrupt(payload);
    const client = createComparisonClient(async () => jsonResponse(payload));
    const result = await client.request(client.begin(), expectedPair, requestBody);
    assert.equal(result.status, "error");
  }
  const malformed = createComparisonClient(async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError("bad json"); } }));
  assert.match((await malformed.request(malformed.begin(), expectedPair, requestBody)).error.message, /malformed JSON/);
  const mismatch = createComparisonClient(async () => jsonResponse(comparison(fixture("wrong"), fixture("dme"))));
  assert.match((await mismatch.request(mismatch.begin(), expectedPair, requestBody)).error.message, /does not match the selected/);
});

test("close-bond highlight geometry follows canonical endpoints, not nearby position or array order", () => {
  const record = fixture("close");
  const coords = new Map([
    ["close:C1", { x: 0, y: 0, z: 0 }],
    ["close:O1", { x: 0.01, y: 0, z: 0 }],
    ["close:O1:H1", { x: 0.02, y: 0, z: 0 }],
  ]);
  record.conformer.coordinates = [...coords].reverse().map(([atomId, position]) => ({ atomId, position }));
  const coBond = bondViewerGeometry(record, "close:b1");
  const ohBond = bondViewerGeometry(record, "close:b2");
  assert.equal(coBond.atomA, "close:C1");
  assert.equal(coBond.atomB, "close:O1");
  assert.deepEqual([coBond.start, coBond.end], [coords.get("close:C1"), coords.get("close:O1")]);
  assert.deepEqual([ohBond.start, ohBond.end], [coords.get("close:O1"), coords.get("close:O1:H1")]);
  assert.equal(bondViewerGeometry(record, "unknown-bond"), null);
});

test("viewer initialization fails clearly and context-loss listeners are removable", () => {
  const nullViewer = initializeViewer(() => null, {}, {});
  assert.equal(nullViewer.viewer, null);
  assert.match(nullViewer.error.message, /WebGL/);
  assert.equal(initializeViewer(() => { throw new Error("mocked WebGL failure"); }, {}, {}).error.message, "mocked WebGL failure");
  const canvas = new EventTarget();
  let losses = 0;
  const removeListener = watchViewerContextLoss(canvas, () => { losses += 1; });
  canvas.dispatchEvent(new Event("webglcontextlost"));
  removeListener();
  canvas.dispatchEvent(new Event("webglcontextlost"));
  assert.equal(losses, 1);
});
