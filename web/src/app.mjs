import { bondViewerGeometry, buildMolecularInsights, comparisonFailureSummary, comparisonSummary, createComparisonClient, filterMolecularInsightRows, initializeViewer, measurementsForCurrentRecord, readServiceJson, resolvePickedAtomId, toViewerModel, watchViewerContextLoss } from "../renderer-core.mjs";
import { assignMolecule, buildCompareRequest, filterMolecules, libraryCategories, loadLibrary, loadMoleculeDetail } from "../library-core.mjs";
import { deleteCustomMolecule, loadCustomCollection, runCustomSubmission, updateCustomName } from "../custom-core.mjs";
import { createDrawingEditor, loadKekule, loadKekuleIndigo } from "../drawing-editor.mjs";
import { apiFetch } from "./science/boot.mjs";
import { LEGACY_EXPORT_SNIPPET, parseImportText } from "../import-core.mjs";

const comparisonClient = createComparisonClient(apiFetch);
let current = null;
let displayed = { left: null, right: null };
let registry = [];
let customRecords = [];
const isUnsaved = (molecule) => molecule.persistence?.status === "unsaved";
const collectionLabel = () => { const u = customRecords.filter(isUnsaved).length; return `${registry.length} curated · ${customRecords.length - u} saved${u ? ` · ${u} unsaved` : ""}`; };
const unsavedNotice = (record) => `Structure validated by RDKit and built in 3D, but NOT SAVED: ${(record.persistence?.reason?.message ?? "cloud storage is unavailable.").replace(/^Not saved:\s*/i, "")} It is kept in this tab under My molecules (marked unsaved) and can be compared; save it from there when you can.`;
let supportedIds = new Set();
let slotSelection = { left: "ethanol", right: "dimethyl-ether" };
let activeCategory = "";
let makeRequestSequence = 0;
let makeDraftRevision = 0;
let activeInputMode = "draw";
let drawingEditor = null;
let drawingEditorPromise = null;
let activeStudioView = "library";
let activeInsightFilter = "all";
let selected = { left: null, right: null };
const viewers = { left: null, right: null };
const initialViews = { left: null, right: null };
const bondHighlights = { left: null, right: null };
const viewerCleanup = { left: null, right: null };
const $ = (id) => document.getElementById(id);
const sides = ["left", "right"];

function setRunState(text, state = "") {
  const node = $("run-state");
  node.textContent = text;
  node.dataset.state = state;
}

function setError(message) {
  const banner = $("error-banner");
  banner.textContent = message;
  banner.hidden = !message;
}

function toast(message) {
  const node = $("toast");
  node.textContent = message;
  node.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { node.hidden = true; }, 2400);
}

function closeViewer(side) {
  const host = $(`viewer-${side}`);
  viewerCleanup[side]?.();
  viewerCleanup[side] = null;
  if (viewers[side]) {
    if (bondHighlights[side]) {
      try { viewers[side].removeShape(bondHighlights[side]); } catch { /* Viewer teardown continues if WebGL is already lost. */ }
      bondHighlights[side] = null;
    }
    try { viewers[side].clear(); } catch { /* A lost WebGL context may not be clearable. */ }
    const canvas = host.querySelector("canvas");
    const gl = canvas && (canvas.getContext("webgl2") || canvas.getContext("webgl") || canvas.getContext("experimental-webgl"));
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
    viewers[side] = null;
  }
  initialViews[side] = null;
  host.replaceChildren();
}

function clearCurrent() {
  current = null;
  selected = { left: null, right: null };
  for (const side of sides) {
    clearSide(side);
  }
  $("result-copy").textContent = "Waiting for a current chemistry result…";
  clearMolecularInsights();
  clearComparisonIdentity();
}

function clearComparisonIdentity() {
  const title = $("page-title");
  title.replaceChildren(document.createTextNode("Compare structures."), document.createElement("br"));
  const emphasis = document.createElement("em");
  emphasis.textContent = "Read the evidence.";
  title.append(emphasis);
  const spine = $("comparison-view").querySelector(".comparison-spine");
  spine.setAttribute("aria-label", "Waiting for a validated pair");
  $("comparison-view").querySelector(".spine-top").textContent = "FORMULA";
  $("comparison-view").querySelector(".spine-symbol").textContent = "·";
  $("comparison-view").querySelector(".spine-bottom").textContent = "GRAPH";
}

function clearMolecularInsights(message = "Insights appear after both records have been validated.") {
  $("insight-pair").textContent = message;
  $("insight-name-a").textContent = "Molecule A";
  $("insight-name-b").textContent = "Molecule B";
  $("insight-status").textContent = "";
  $("insight-summary").textContent = "";
  $("insight-record-status").textContent = "—";
  $("insight-formula-status").textContent = "—";
  $("insight-graph-status").textContent = "—";
  $("insight-correspondence").textContent = "No atom correspondence is inferred between molecules.";
  $("insight-rows").replaceChildren();
  for (const button of document.querySelectorAll("[data-insight-filter]")) {
    button.disabled = true;
    button.setAttribute("aria-pressed", String(button.dataset.insightFilter === "all"));
  }
  for (const button of document.querySelectorAll("[data-inspect-side]")) button.disabled = true;
}

function renderMolecularInsights(data) {
  const insight = buildMolecularInsights(data);
  const { left, right } = data;
  $("insight-pair").textContent = `${left.displayName} · ${left.identity.formula}  /  ${right.displayName} · ${right.identity.formula}`;
  $("insight-name-a").textContent = left.displayName;
  $("insight-name-b").textContent = right.displayName;
  $("insight-summary").textContent = insight.summary;
  $("insight-record-status").textContent = insight.identity;
  $("insight-formula-status").textContent = insight.formulaRelation;
  $("insight-graph-status").textContent = insight.graphRelation === "same-record" ? "Same record and graph"
    : insight.graphRelation === "same-graph" ? "Isomorphic element/bond graph"
      : "Different element/bond graphs";
  $("insight-correspondence").textContent = insight.correspondence === "ambiguous"
    ? "The graph matcher does not assign atom-to-atom correspondence; inspect each structure independently."
    : "No cross-molecule atom correspondence is asserted.";
  const table = $("insight-rows");
  table.replaceChildren();
  const visibleRows = filterMolecularInsightRows(insight.rows, activeInsightFilter);
  for (const row of visibleRows) {
    const tr = document.createElement("tr");
    tr.dataset.match = String(row.equal);
    const property = document.createElement("th");
    property.scope = "row";
    const label = document.createElement("span");
    label.className = "insight-property-label";
    label.textContent = row.label;
    const definition = document.createElement("small");
    definition.textContent = row.description;
    property.append(label, definition);
    const a = document.createElement("td");
    a.textContent = `${row.valueA}${row.unit ? ` ${row.unit}` : ""}`;
    const b = document.createElement("td");
    b.textContent = `${row.valueB}${row.unit ? ` ${row.unit}` : ""}`;
    const status = document.createElement("td");
    status.className = `insight-status ${row.equal ? "is-match" : "is-different"}`;
    status.textContent = row.equal ? "Same" : "Different";
    tr.append(property, a, b, status);
    table.append(tr);
  }
  const empty = $("insight-empty");
  empty.hidden = visibleRows.length > 0;
  if (!empty.hidden) empty.textContent = activeInsightFilter === "matches"
    ? "No calculated properties match for this pair."
    : activeInsightFilter === "differs" ? "All displayed calculated properties match." : "No comparable calculated properties are available.";
  $("insight-status").textContent = `${visibleRows.length} of ${insight.rows.length} calculated properties · ${left.sourceKind === "user-created" ? "saved" : "curated"} A / ${right.sourceKind === "user-created" ? "saved" : "curated"} B`;
  for (const button of document.querySelectorAll("[data-insight-filter]")) {
    button.disabled = false;
    button.setAttribute("aria-pressed", String(button.dataset.insightFilter === activeInsightFilter));
  }
  for (const button of document.querySelectorAll("[data-inspect-side]")) button.disabled = false;
}

function filterMolecularInsights(filter) {
  if (!current?.result || !["all", "matches", "differs"].includes(filter)) return;
  activeInsightFilter = filter;
  renderMolecularInsights(current.result);
}

function clearSide(side) {
  closeViewer(side);
  displayed[side] = null;
  selected[side] = null;
  $(`${side}-atoms`).replaceChildren();
  $(`${side}-bonds`).replaceChildren();
  for (const field of ["formula", "mass", "donors", "measurements", "structure-count", "acceptors"]) $(`${side}-${field}`).textContent = "—";
  $(`${side}-atom-count`).textContent = "— ATOMS";
  $(`${side}-revision`).textContent = "REV —";
  $(`${side}-record-meta`).textContent = "";
  $(`${side}-state`).textContent = "WAITING FOR SCIENCE";
  $(`${side}-state`).dataset.state = "";
  $(`${side}-name`).textContent = $(`${side}-select`).selectedOptions[0]?.textContent || "—";
  $(`viewer-${side}-fallback`).hidden = true;
}

async function compare(changedSide = null) {
  const requestId = comparisonClient.begin();
  const ids = { left: slotSelection.left, right: slotSelection.right };
  const seed = Number($("seed").value);
  let request;
  try { request = buildCompareRequest(ids, supportedIds, seed, $("minimize").checked); }
  catch (error) {
    setError(error.message);
    setRunState("Input needs attention", "error");
    clearCurrent();
    return;
  }
  current = null;
  activeInsightFilter = "all";
  clearComparisonIdentity();
  if (changedSide) {
    selected[changedSide] = null;
    clearSide(changedSide);
  }
  else if (displayed.left || displayed.right) {
    selected = { left: null, right: null };
    clearSide("left");
    clearSide("right");
  }
  setError("");
  setRunState(`Comparing ${moleculeSummary(ids.left)?.displayName || ids.left} and ${moleculeSummary(ids.right)?.displayName || ids.right}…`);
  $("result-copy").textContent = "Waiting for a validated result for the selected pair…";
  clearMolecularInsights("Loading insights for the selected pair…");
  $("compare").disabled = true;
  try {
    const outcome = await comparisonClient.request(requestId, ids, {
      ...request,
    });
    if (outcome.status === "stale") return;
    if (outcome.status === "error") throw outcome.error;
    const checked = outcome.data;
    const previous = displayed;
    current = { result: checked, requestId };
    renderComparison(checked, requestId, previous);
    setRunState("Current computed result", "ready");
    $("method-engine").textContent = `${checked.engine?.name || "RDKit"} ${checked.engine?.version || "version unavailable"}`;
    $("engine-version").textContent = `${checked.engine?.name || "RDKit"} ${checked.engine?.version || ""}`;
  } catch (error) {
    if (!comparisonClient.isCurrent(requestId)) return;
    const message = error instanceof TypeError
      ? "The chemistry service is unavailable. Please try again shortly."
      : error?.code === "GRAPH_SIZE_UNSUPPORTED"
        ? "The graph matcher does not support this structure size; no equivalence result is shown."
        : (error?.message || "The comparison failed.");
    setError(message);
    setRunState("No current result", "error");
    $("result-copy").textContent = "No comparison is shown as current because this request did not produce a validated result.";
    clearMolecularInsights(comparisonFailureSummary(error?.code));
  } finally {
    if (comparisonClient.isCurrent(requestId)) $("compare").disabled = false;
  }
}

function displayState(record) {
  const conf = record.conformer;
  const status = conf.minimization?.status || "not-requested";
  if (conf.coordinateState === "minimized" && status === "converged") return `MINIMIZED · ${conf.minimization.method || "force field"} CONVERGED`;
  const reason = conf.minimization?.reason ? ` · ${conf.minimization.reason}` : "";
  if (status === "not-requested") return `GENERATED · MINIMIZATION NOT REQUESTED`;
  return `GENERATED · NOT MINIMIZED (${status})${reason}`;
}

function safeMeasurements(record) {
  const lengths = measurementsForCurrentRecord(record, "bondLengths");
  const angles = measurementsForCurrentRecord(record, "bondAngles");
  const firstLength = lengths.find((m) => m.atom_ids.length === 2);
  const firstAngle = angles.find((m) => m.atom_ids.length === 3);
  const chunks = [];
  if (firstLength) chunks.push(`Bond ${firstLength.value.toFixed(2)} Å`);
  if (firstAngle) chunks.push(`Angle ${firstAngle.value.toFixed(1)}°`);
  return chunks.length ? chunks.join(" · ") : "Current geometry measurements unavailable";
}

function renderComparison(data, requestId, previous = { left: null, right: null }) {
  for (const side of sides) {
    const record = data[side];
    const panelId = side;
    $(`${panelId}-name`).textContent = record.displayName;
    $(`${panelId}-formula`).textContent = record.identity.formula;
    $(`${panelId}-mass`).textContent = `${record.identity.averageMolarMass.toFixed(3)} g/mol`;
    $(`${panelId}-donors`).textContent = String(record.identity.hydrogenBondDonors);
    $(`${panelId}-acceptors`).textContent = `${record.identity.hydrogenBondAcceptors} H-BOND ACCEPTORS`;
    const heavyAtoms = record.atoms.filter((atom) => atom.element !== "H").length;
    $(`${panelId}-structure-count`).textContent = `${heavyAtoms} HEAVY ATOMS · ${record.bonds.length} BONDS`;
    $(`${panelId}-atom-count`).textContent = `${record.atoms.length} ATOMS`;
    $(`${panelId}-revision`).textContent = `REV ${record.conformer.coordinateRevision}`;
    $(`${panelId}-state`).textContent = displayState(record);
    $(`${panelId}-state`).dataset.state = record.conformer.coordinateState;
    $(`${panelId}-record-meta`).textContent = `${record.sourceKind === "user-created" ? "MY MOLECULE" : "CURATED"} · input ${record.inputSmiles} · canonical ${record.canonicalSmiles} · ${record.conformer.generation.method} seed ${record.conformer.generation.randomSeed} · RDKit ${record.engine.version}`;
    $(`${panelId}-measurements`).textContent = safeMeasurements(record);
    fillAtomList(side, record);
    fillBondList(side, record);
    const wasSameRecord = samePresentation(previous[side], record);
    if (wasSameRecord && viewers[side]) {
      restoreSelection(side, selected[side], record);
    } else {
      closeViewer(side);
      selected[side] = null;
      renderMolecule(side, record, requestId);
    }
    displayed[side] = record;
  }
  const generation = data.left.conformer.generation;
  const hydrogenCounts = sides.map((side) => data[side].atoms.filter((atom) => atom.element === "H").length);
  $("method-conformer").textContent = `${generation.method} · seed ${generation.randomSeed}`;
  $("method-explicit-h").textContent = `explicit H · ${hydrogenCounts.join(" / ")}`;
  $("result-copy").textContent = comparisonSummary(data);
  renderMolecularInsights(data);
  $("nav-pair").textContent = `${data.left.displayName} · ${data.right.displayName}`;
  const sameMolecule = data.left.moleculeId === data.right.moleculeId;
  const sameFormula = data.evidence.formula.equal;
  const sameGraph = data.evidence.graph.isomorphicElementBondGraph;
  const title = $("page-title");
  title.replaceChildren(document.createTextNode(sameMolecule ? "One molecule." : sameFormula ? "Same formula." : "Different formulas."), document.createElement("br"));
  const emphasis = document.createElement("em");
  emphasis.textContent = sameMolecule ? "Two matched views." : sameGraph ? "Same structure." : "Different stories.";
  title.append(emphasis);
  $("comparison-view").querySelector(".comparison-spine").setAttribute("aria-label",
    sameMolecule ? "The same record is selected in both slots" : sameGraph ? "Different records with isomorphic element and bond graphs" : sameFormula ? "Same formula, different element and bond connectivity" : "Different formulas and different connectivity");
  $("comparison-view").querySelector(".spine-top").textContent = sameFormula ? "SAME FORMULA" : "FORMULAS";
  $("comparison-view").querySelector(".spine-symbol").textContent = sameGraph ? "=" : "≠";
  $("comparison-view").querySelector(".spine-bottom").textContent = sameGraph ? "SAME GRAPH" : "DIFFERENT";
}

function samePresentation(a, b) {
  return Boolean(a && b && a.moleculeId === b.moleculeId && a.graphRevision === b.graphRevision &&
    a.conformer.coordinateRevision === b.conformer.coordinateRevision);
}

function restoreSelection(side, prior, record) {
  if (!prior || prior.graphRevision !== record.graphRevision || prior.coordinateRevision !== record.conformer.coordinateRevision) return;
  if (prior.kind === "bond" && record.bonds.some((bond) => bond.bond_id === prior.bondId)) chooseBond(side, prior.bondId);
  else if (prior.kind === "atom" && record.atoms.some((atom) => atom.atom_id === prior.atomId)) chooseAtom(side, prior.atomId);
}

function fillAtomList(side, record) {
  const root = $(`${side}-atoms`);
  root.replaceChildren();
  for (const atom of record.atoms) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "atom-chip";
    button.dataset.atomId = atom.atom_id;
    button.dataset.side = side;
    button.setAttribute("aria-label", `Select ${atom.element} atom ${atom.atom_id}`);
    button.setAttribute("aria-pressed", "false");
    const element = document.createElement("span");
    element.className = "atom-element";
    element.textContent = atom.element;
    const id = document.createElement("span");
    id.textContent = atom.atom_id.split(":").slice(1).join(":") || atom.atom_id;
    button.append(element, id);
    root.append(button);
  }
}

function fillBondList(side, record) {
  const root = $(`${side}-bonds`);
  root.replaceChildren();
  for (const bond of record.bonds) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "bond-chip";
    button.dataset.bondId = bond.bond_id;
    button.dataset.side = side;
    button.setAttribute("aria-pressed", "false");
    button.setAttribute("aria-label", `Select bond ${bond.bond_id}, order ${bond.order}`);
    button.textContent = `${shortId(bond.atom_a)} — ${shortId(bond.atom_b)} · ${bond.order}`;
    root.append(button);
  }
}

function shortId(atomId) { return atomId.split(":").slice(1).join(":") || atomId; }

function renderLibrary() {
  const visible = filterMolecules(registry, $("library-search").value, activeCategory);
  const root = $("molecule-cards");
  root.replaceChildren();
  $("library-status").textContent = `${visible.length} OF ${registry.length} CURATED MOLECULES`;
  $("library-empty").hidden = visible.length !== 0;
  for (const [index, molecule] of visible.entries()) {
    const card = document.createElement("article");
    card.className = "library-card";
    const topline = document.createElement("div");
    topline.className = "card-topline";
    const number = document.createElement("span");
    number.className = "card-index";
    number.textContent = String(registry.indexOf(molecule) + 1).padStart(2, "0");
    const curated = document.createElement("span");
    curated.textContent = "CURATED";
    topline.append(number, curated);
    const formula = document.createElement("div");
    formula.className = "card-formula";
    formula.textContent = molecule.identity.formula;
    const name = document.createElement("h3");
    name.textContent = molecule.displayName;
    const mass = document.createElement("p");
    mass.className = "card-mass";
    mass.textContent = `${molecule.identity.averageMolarMass.toFixed(3)} g/mol · ${molecule.identity.heavyAtomCount} heavy atoms`;
    const tags = document.createElement("div");
    tags.className = "tag-list";
    for (const tag of molecule.tags) {
      const chip = document.createElement("span");
      chip.className = "tag";
      chip.textContent = tag;
      tags.append(chip);
    }
    const actions = document.createElement("div");
    actions.className = "card-actions";
    const chooseA = cardButton("CHOOSE A", "left", molecule.moleculeId, "primary");
    const chooseB = cardButton("CHOOSE B", "right", molecule.moleculeId, "");
    const inspect = document.createElement("button");
    inspect.type = "button";
    inspect.className = "card-action secondary";
    inspect.dataset.inspect = molecule.moleculeId;
    inspect.setAttribute("aria-label", `Inspect ${molecule.displayName} details`);
    inspect.textContent = "DETAILS ↗";
    actions.append(chooseA, chooseB, inspect);
    card.append(topline, formula, name, mass, tags, actions);
    card.setAttribute("aria-label", `${molecule.displayName}, ${molecule.identity.formula}, ${molecule.identity.averageMolarMass.toFixed(3)} grams per mole`);
    card.style.setProperty("--card-order", String(index));
    root.append(card);
  }
}

function cardButton(label, side, moleculeId, extraClass) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `card-action ${extraClass}`.trim();
  button.dataset.assign = side;
  button.dataset.moleculeId = moleculeId;
  button.textContent = label;
  const name = registry.find((entry) => entry.moleculeId === moleculeId)?.displayName || moleculeId;
  button.setAttribute("aria-label", `Choose ${name} for molecule ${side === "left" ? "A" : "B"}`);
  return button;
}

function renderCategoryFilters() {
  const root = $("category-filters");
  root.replaceChildren();
  const categories = ["", ...libraryCategories(registry)];
  for (const tag of categories) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "filter-chip";
    button.setAttribute("aria-pressed", String(tag === activeCategory));
    button.dataset.category = tag;
    button.textContent = tag ? tag.replaceAll("-", " ").toUpperCase() : "ALL MOLECULES";
    root.append(button);
  }
}

function setStudioView(view) {
  if (view !== "make" && activeStudioView === "make") {
    makeRequestSequence += 1;
    $("build-custom").disabled = false;
    $("build-custom").innerHTML = "BUILD 3D & SAVE <span>↗</span>";
  }
  activeStudioView = view;
  document.body.dataset.studioView = view;
  const isLibrary = view === "library";
  const isMake = view === "make";
  const isSaved = view === "saved";
  $("library-view").hidden = !isLibrary;
  $("make-view").hidden = !isMake;
  $("saved-view").hidden = !isSaved;
  $("comparison-view").hidden = view !== "comparison";
  if (isMake && activeInputMode === "draw") void initializeDrawingEditor().then((editor) => editor.resize()).catch(() => {});
  document.querySelectorAll("[data-view]").forEach((button) => {
    const active = button.dataset.view === view;
    button.classList.toggle("is-active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
  $("intro-index").textContent = isLibrary ? "01" : isMake ? "02" : isSaved ? "03" : "04";
  $("intro-kicker").textContent = isLibrary ? "A CURATED COLLECTION" : isMake ? "YOUR STRUCTURES" : isSaved ? "YOUR COLLECTION" : "THE COMPARISON STUDIO";
  const title = $("page-title");
  title.replaceChildren(document.createTextNode(isLibrary ? "Chemistry," : isMake ? "Make," : isSaved ? "Your molecules," : "Two molecules."), document.createElement("br"));
  const emphasis = document.createElement("em");
  emphasis.textContent = isLibrary ? "made visible." : isMake ? "your structure." : isSaved ? "kept for you." : "One comparison.";
  title.append(emphasis);
  $("intro-lede").textContent = isLibrary
    ? "Browse a small set of curated molecules, then put any two into the same live 3D comparison studio."
    : isMake ? "Draw a structure or enter SMILES, then ask RDKit to validate it, build 3D coordinates and save it to this browser's private workspace."
      : isSaved ? "Review your saved structures, rename them, or send one to the comparison studio."
        : "Change either molecule to explore a new pair. The chemistry engine calculates both structures and their shared evidence.";
  if (!isLibrary) requestAnimationFrame(() => {
    for (const viewer of Object.values(viewers)) if (viewer) { viewer.resize(); viewer.render(); }
  });
}

let detailMoleculeId = null;
async function inspectMolecule(moleculeId) {
  try {
    const molecule = await loadMoleculeDetail(apiFetch, moleculeId);
    detailMoleculeId = molecule.moleculeId;
    $("detail-id").textContent = `${molecule.sourceKind.toUpperCase()} · ${molecule.moleculeId}`;
    $("detail-name").textContent = molecule.displayName;
    $("detail-formula").textContent = `${molecule.identity.formula} · ${molecule.identity.averageMolarMass.toFixed(3)} g/mol`;
    $("detail-description").textContent = molecule.description;
    $("detail-mass").textContent = `${molecule.identity.averageMolarMass.toFixed(3)} g/mol`;
    $("detail-donors").textContent = String(molecule.identity.hydrogenBondDonors);
    $("detail-acceptors").textContent = String(molecule.identity.hydrogenBondAcceptors);
    $("detail-heavy").textContent = String(molecule.identity.heavyAtomCount);
    $("detail-rings").textContent = String(molecule.identity.ringCount);
    $("detail-rotatable").textContent = String(molecule.identity.rotatableBondCount);
    $("detail-tags").replaceChildren(...molecule.tags.map((tag) => {
      const chip = document.createElement("span"); chip.className = "tag"; chip.textContent = tag; return chip;
    }));
    $("molecule-detail").showModal();
  } catch (error) { toast(error.message || "Molecule details are unavailable."); }
}

function assignToSlot(side, moleculeId) {
  try {
    slotSelection = assignMolecule(slotSelection, side, moleculeId, supportedIds);
    $(`${side}-select`).value = moleculeId;
    setStudioView("comparison");
    compare(side);
    $("molecule-detail").close();
  } catch (error) { toast(error.message); }
}

function invalidateMakeDraft(message = "Draft changed. Build 3D again to validate this version.") {
  makeDraftRevision += 1;
  if (!$("custom-result").hidden) $("custom-result").hidden = true;
  if ($("make-status").textContent.includes("validated by RDKit")) {
    $("make-status").textContent = message;
  }
}

function clearSmilesValidationError() {
  $("custom-smiles").removeAttribute("aria-invalid");
  $("custom-smiles").removeAttribute("aria-errormessage");
}

function markSmilesValidationError() {
  if (activeInputMode !== "smiles") return;
  $("custom-smiles").setAttribute("aria-invalid", "true");
  $("custom-smiles").setAttribute("aria-errormessage", "make-status");
}

async function initializeDrawingEditor() {
  if (drawingEditor) return drawingEditor;
  if (drawingEditorPromise) return drawingEditorPromise;
  $("drawing-state").textContent = "LOADING LOCAL EDITOR…";
  drawingEditorPromise = loadKekule().then((Kekule) => {
    drawingEditor = createDrawingEditor(Kekule, $("structure-editor"), () => {
      invalidateMakeDraft();
      $("draw-status").dataset.state = "";
      $("draw-status").textContent = "Drawing changed; build 3D to validate and save this version.";
      $("drawing-state").textContent = "UNVALIDATED DRAWING";
    });
    $("drawing-state").textContent = "READY · LOCAL EDITOR";
    return drawingEditor;
  }).catch((error) => {
    $("drawing-state").textContent = "EDITOR UNAVAILABLE";
    $("draw-status").dataset.state = "error";
    $("draw-status").textContent = error.message || "The visual editor could not be loaded. SMILES input remains available.";
    drawingEditorPromise = null;
    throw error;
  });
  return drawingEditorPromise;
}

function setInputMode(mode) {
  activeInputMode = mode;
  $("draw-pane").hidden = mode !== "draw";
  $("smiles-pane").hidden = mode !== "smiles";
  $("draw-mode-tab").setAttribute("aria-selected", String(mode === "draw"));
  $("smiles-mode-tab").setAttribute("aria-selected", String(mode === "smiles"));
  if (mode === "draw") {
    void initializeDrawingEditor().then((editor) => editor.resize()).catch(() => {});
  }
}

async function loadSmilesIntoDrawing({ confirmReplace = true } = {}) {
  try {
    const editor = await initializeDrawingEditor();
    await loadKekuleIndigo();
    if (confirmReplace && editor.hasMolecule() && !window.confirm("Replace the current drawing with the SMILES draft?")) return false;
    editor.loadSmiles($("custom-smiles").value);
    invalidateMakeDraft("SMILES loaded into the drawing. Build 3D to validate and save it.");
    $("drawing-state").textContent = "UNVALIDATED DRAWING";
    $("draw-status").dataset.state = "";
    $("draw-status").textContent = "SMILES loaded. The drawing is an editable draft; RDKit will validate it when you build 3D.";
    return true;
  } catch (error) {
    $("draw-status").dataset.state = "error";
    $("draw-status").textContent = error.message || "That SMILES could not be loaded. The original text remains available.";
    return false;
  }
}

async function switchInputMode(mode) {
  if (mode === activeInputMode) return;
  if (mode === "draw" && $("custom-smiles").value.trim()) {
    const editor = await initializeDrawingEditor().catch(() => null);
    if (editor && (!editor.hasMolecule() || window.confirm("Replace the current drawing with the SMILES draft?"))) {
      try {
        await loadKekuleIndigo();
        editor.loadSmiles($("custom-smiles").value);
        invalidateMakeDraft("SMILES loaded into the drawing. Build 3D to validate and save it.");
        $("drawing-state").textContent = "UNVALIDATED DRAWING";
        $("draw-status").dataset.state = "";
        $("draw-status").textContent = "SMILES loaded. Your original text remains in the SMILES tab.";
      } catch (error) {
        $("draw-status").dataset.state = "error";
        $("draw-status").textContent = error.message || "That SMILES could not be loaded. Your text is unchanged.";
      }
    }
  }
  makeDraftRevision += 1;
  setInputMode(mode);
}

function moleculeSummary(moleculeId) {
  return [...registry, ...customRecords].find((entry) => entry.moleculeId === moleculeId);
}

async function submitCustomMolecule(event) {
  event.preventDefault();
  const requestId = ++makeRequestSequence;
  const button = $("build-custom");
  const targetSide = $("custom-slot").value;
  const submittedRevision = makeDraftRevision;
  const submissionToken = { requestId, view: "make", draftRevision: submittedRevision };
  const displayName = $("custom-name").value;
  let smiles;
  try {
    if (activeInputMode === "draw") {
      const editor = await initializeDrawingEditor();
      await loadKekuleIndigo();
      smiles = editor.exportSmiles();
    } else smiles = $("custom-smiles").value.trim();
    if (!smiles) throw new Error("Enter a SMILES string or draw a molecule first.");
  } catch (error) {
    if (requestId === makeRequestSequence) {
      $("make-status").dataset.state = "error";
      $("make-status").textContent = error.message || "The drawing could not be exported. Your draft is unchanged.";
      markSmilesValidationError();
    }
    return;
  }
  $("custom-result").hidden = true;
  clearSmilesValidationError();
  $("make-status").dataset.state = "";
  $("make-status").textContent = "RDKit is validating, building coordinates and saving this submitted draft… You can keep editing.";
  button.textContent = "BUILDING… RESUBMIT FOR NEWER DRAFT";
  try {
    await runCustomSubmission({
      fetchImpl: apiFetch,
      request: { smiles, displayName },
      token: submissionToken,
      getCurrent: () => ({ requestId: makeRequestSequence, view: activeStudioView, draftRevision: makeDraftRevision }),
      onStale: () => {
        $("make-status").dataset.state = "error";
        $("make-status").textContent = "The draft changed while RDKit was working. That stale result was discarded; submit the current draft.";
      },
      onError: (error) => {
        $("make-status").dataset.state = "error";
        $("make-status").textContent = error.message || "The structure could not be built. Correct the input and retry.";
        markSmilesValidationError();
      },
      apply: (record) => {
        const summary = { moleculeId: record.moleculeId, displayName: record.displayName, sourceKind: "user-created",
          canonicalSmiles: record.canonicalSmiles, createdAt: record.createdAt, identity: record.identity, persistence: record.persistence };
        customRecords = [summary, ...customRecords.filter((entry) => entry.moleculeId !== record.moleculeId)];
        supportedIds.add(record.moleculeId);
        slotSelection = assignMolecule(slotSelection, targetSide, record.moleculeId, supportedIds);
        renderSelectOptions(); renderSavedMolecules();
        for (const side of sides) $(`${side}-select`).value = slotSelection[side];
        $("custom-result-name").textContent = record.displayName;
        $("custom-result-smiles").textContent = record.canonicalSmiles;
        $("custom-result-formula").textContent = record.identity.formula;
        $("custom-result-mass").textContent = `${record.identity.averageMolarMass.toFixed(3)} g/mol`;
        $("custom-result-minimization").textContent = `${record.conformer.minimization.status} · ${record.conformer.minimization.method || "ETKDGv3 coordinates retained"}`;
        $("custom-result").hidden = false;
        const unsaved = record.persistence?.status === "unsaved";
        $("make-status").textContent = unsaved ? unsavedNotice(record) : "Structure validated by RDKit and saved to My molecules.";
        $("make-status").dataset.state = unsaved ? "unsaved" : "";
        $("custom-result-kicker").textContent = unsaved ? "RDKit VALIDATED · NOT SAVED (KEPT IN THIS TAB ONLY)" : "RDKit VALIDATED · SAVED TO YOUR BROWSER'S WORKSPACE";
        clearSmilesValidationError();
        if (activeInputMode === "draw") $("drawing-state").textContent = record.persistence?.status === "unsaved" ? "VALIDATED REVISION · NOT SAVED" : "VALIDATED REVISION SAVED";
        $("method-collection").textContent = collectionLabel();
        setStudioView("comparison");
        compare(targetSide);
      },
    });
  } catch (error) {
    $("make-status").dataset.state = "error";
    $("make-status").textContent = error.message || "The structure could not be built. Correct the input and retry.";
    markSmilesValidationError();
  } finally {
    if (requestId === makeRequestSequence) { button.disabled = false; button.innerHTML = "BUILD 3D & SAVE <span>↗</span>"; }
  }
}

async function renameSavedMolecule(moleculeId, nameInput) {
  try {
    const record = await updateCustomName(apiFetch, moleculeId, nameInput.value);
    customRecords = customRecords.map((entry) => entry.moleculeId === moleculeId ? { ...entry, displayName: record.displayName } : entry);
    renderSelectOptions(); renderSavedMolecules();
    for (const side of sides) $(`${side}-select`).value = slotSelection[side];
    if (activeStudioView === "comparison" && Object.values(slotSelection).includes(moleculeId)) compare();
    toast("Saved molecule renamed. Structure identity is unchanged.");
  } catch (error) { toast(error.message || "Rename failed."); }
}

async function saveUnsavedMolecule(moleculeId, button) {
  button.disabled = true; const label = button.textContent; button.textContent = "SAVING…";
  try {
    const response = await apiFetch(`/api/v1/user-molecules/${encodeURIComponent(moleculeId)}/save`, { method: "POST" });
    const payload = await readServiceJson(response);
    customRecords = customRecords.map((entry) => entry.moleculeId === moleculeId ? { ...entry, ...payload.molecule } : entry);
    renderSelectOptions(); renderSavedMolecules();
    for (const side of sides) $(`${side}-select`).value = slotSelection[side];
    $("method-collection").textContent = collectionLabel();
    toast("Saved to your private workspace.");
  } catch (error) {
    // Still unsaved: the molecule stays in this tab. Say why, plainly.
    button.disabled = false; button.textContent = label; toast(error.message || "Not saved. It is still kept in this tab.");
  }
}

async function removeSavedMolecule(moleculeId) {
  try {
    await deleteCustomMolecule(apiFetch, moleculeId);
    customRecords = customRecords.filter((entry) => entry.moleculeId !== moleculeId);
    supportedIds.delete(moleculeId);
    for (const side of sides) if (slotSelection[side] === moleculeId) slotSelection[side] = side === "left" ? "ethanol" : "dimethyl-ether";
    renderSelectOptions(); renderSavedMolecules();
    $("method-collection").textContent = collectionLabel();
    for (const side of sides) $(`${side}-select`).value = slotSelection[side];
    if (activeStudioView === "comparison") compare();
    toast("Saved custom molecule deleted.");
  } catch (error) { toast(error.message || "Delete failed."); }
}

async function loadRegistry() {
  $("library-error").hidden = true;
  $("library-status").textContent = "CONNECTING TO CURATED REGISTRY…";
  try {
    const result = await loadLibrary(apiFetch);
    registry = result.molecules;
    // The curated library and every build/compare path run entirely in the browser, so a paused or unreachable cloud
    // database must only disable "My molecules", never the studio itself.
    let saved; let storageNotice = null;
    try { saved = await loadCustomCollection(apiFetch); }
    catch (error) { saved = { count: 0, molecules: [], unavailable: [] }; storageNotice = error.message; }
    if (!storageNotice && saved.storage?.status === "unavailable") storageNotice = saved.storage.message;
    customRecords = saved.molecules;
    supportedIds = new Set([...registry, ...customRecords].map((molecule) => molecule.moleculeId));
    renderSelectOptions();
    renderSavedMolecules(saved.unavailable);
    if (storageNotice) {
      $("saved-status").textContent = `SAVED MOLECULES UNAVAILABLE${customRecords.length ? ` · ${customRecords.length} UNSAVED KEPT IN THIS TAB` : ""}`;
      const notice = document.createElement("div"); notice.className = "saved-unavailable"; notice.textContent = storageNotice;
      $("saved-molecules-list").append(notice);
    }
    for (const side of sides) {
      const select = $(`${side}-select`);
      if (!supportedIds.has(slotSelection[side])) slotSelection[side] = registry[Math.min(side === "left" ? 0 : 1, registry.length - 1)].moleculeId;
      select.value = slotSelection[side];
    }
    $("library-count").textContent = `${registry.length} MOLECULES · RDKit ${result.engine.version}`;
    $("method-collection").textContent = collectionLabel();
    $("engine-version").textContent = `RDKit ${result.engine.version}`;
    renderCategoryFilters();
    renderLibrary();
    setRunState("Chemistry service connected", "ready");
    return true;
  } catch (error) {
    $("library-status").textContent = "REGISTRY UNAVAILABLE";
    $("library-error-copy").textContent = error instanceof TypeError
      ? "The chemistry service could not be reached. Please try again shortly."
      : error.message;
    $("library-error").hidden = false;
    $("molecule-cards").replaceChildren();
    $("library-empty").hidden = true;
    return false;
  }
}

function renderSelectOptions() {
  const records = [...registry, ...customRecords];
  for (const side of sides) {
    const select = $(`${side}-select`);
    const curated = document.createElement("optgroup"); curated.label = "Curated library";
    const saved = document.createElement("optgroup"); saved.label = "My molecules";
    for (const molecule of records) {
      const option = document.createElement("option"); option.value = molecule.moleculeId; option.textContent = isUnsaved(molecule) ? `${molecule.displayName} (unsaved)` : molecule.displayName;
      (molecule.sourceKind === "curated" ? curated : saved).append(option);
    }
    select.replaceChildren(curated, saved);
    saved.hidden = saved.children.length === 0;
  }
}

function renderSavedMolecules(unavailable = []) {
  const root = $("saved-molecules-list"); root.replaceChildren();
  const unsavedCount = customRecords.filter(isUnsaved).length; const savedCount = customRecords.length - unsavedCount;
  $("saved-status").textContent = `${savedCount} SAVED CUSTOM MOLECULE${savedCount === 1 ? "" : "S"}${unsavedCount ? ` · ${unsavedCount} UNSAVED (THIS TAB ONLY)` : ""}`;
  for (const molecule of customRecords) {
    const card = document.createElement("article"); card.className = "saved-card";
    const badge = document.createElement("small"); badge.textContent = isUnsaved(molecule) ? "MY MOLECULE · NOT SAVED · KEPT IN THIS TAB ONLY" : "MY MOLECULE · SAVED TO YOUR WORKSPACE"; if (isUnsaved(molecule)) { card.classList.add("unsaved"); badge.title = molecule.persistence.reason?.message ?? ""; }
    const formula = document.createElement("div"); formula.className = "saved-formula"; formula.textContent = molecule.identity.formula;
    const name = document.createElement("h3"); name.textContent = molecule.displayName;
    const metadata = document.createElement("small"); metadata.textContent = `${molecule.identity.averageMolarMass.toFixed(3)} g/mol · ${molecule.identity.heavyAtomCount} heavy atoms`;
    const rename = document.createElement("input"); rename.value = molecule.displayName; rename.maxLength = 80; rename.setAttribute("aria-label", `New name for ${molecule.displayName}`);
    const actions = document.createElement("div"); actions.className = "saved-card-actions";
    for (const side of sides) { const choose = document.createElement("button"); choose.type = "button"; choose.dataset.savedChoose = side; choose.dataset.moleculeId = molecule.moleculeId; choose.textContent = `COMPARE AS ${side === "left" ? "A" : "B"}`; actions.append(choose); }
    const save = document.createElement("button"); save.type = "button"; save.dataset.rename = molecule.moleculeId; save.dataset.nameInput = molecule.moleculeId; save.textContent = "RENAME"; actions.append(save);
    if (isUnsaved(molecule)) { const now = document.createElement("button"); now.type = "button"; now.dataset.saveNow = molecule.moleculeId; now.textContent = "SAVE NOW"; actions.append(now); }
    const remove = document.createElement("button"); remove.type = "button"; remove.className = "danger"; remove.dataset.delete = molecule.moleculeId; remove.textContent = "DELETE"; actions.append(remove);
    rename.dataset.nameFor = molecule.moleculeId;
    card.append(badge, formula, name, metadata, rename, actions); root.append(card);
  }
  for (const item of unavailable) { const warning = document.createElement("div"); warning.className = "saved-unavailable"; warning.textContent = `Saved record ${item.moleculeId} is unavailable: ${item.error?.message || "integrity validation failed"}`; root.append(warning); }
}

function renderMolecule(side, record, requestId) {
  const fallback = $(`viewer-${side}-fallback`);
  if (!window.$3Dmol?.createViewer) {
    fallback.hidden = false;
    fallback.textContent = "3D view unavailable (the molecular viewer did not load). Validated structure and measurements remain available below.";
    return;
  }
  try {
    const initialized = initializeViewer(window.$3Dmol.createViewer, $(`viewer-${side}`), { backgroundColor: "#ecebe3", antialias: true });
    if (initialized.error) throw initialized.error;
    const viewer = initialized.viewer;
    viewers[side] = viewer;
    const { atoms } = toViewerModel(record);
    const model = viewer.addModel();
    model.addAtoms(atoms);
    viewer.setStyle({}, { stick: { radius: 0.13 }, sphere: { scale: 0.23 } });
    const serialToId = new Map(atoms.map((atom) => [atom.serial, atom.properties.canonicalAtomId]));
    viewer.setClickable({}, true, (atom) => {
      if (!current || !comparisonClient.isCurrent(current.requestId) || !samePresentation(current.result[side], record)) return;
      const id = resolvePickedAtomId(atom, record, serialToId);
      if (!id) {
        toast("This pick could not be mapped to a current atom.");
        return;
      }
      chooseAtom(side, id);
    });
    for (const bond of record.bonds) {
      const geometry = bondViewerGeometry(record, bond.bond_id);
      if (!geometry) continue;
      viewer.addCylinder({
        start: geometry.start,
        end: geometry.end,
        radius: 0.2,
        opacity: 0,
        clickable: true,
        callback: () => {
          if (!current || !comparisonClient.isCurrent(current.requestId) || !samePresentation(current.result[side], record)) return;
          chooseBond(side, bond.bond_id);
        },
      });
    }
    viewer.zoomTo();
    viewer.render();
    viewers[side] = viewer;
    initialViews[side] = [...viewer.getView()];
    const canvas = $(`viewer-${side}`).querySelector("canvas");
    if (canvas) viewerCleanup[side] = watchViewerContextLoss(canvas, () => {
      if (!current || !comparisonClient.isCurrent(current.requestId) || !samePresentation(current.result[side], record)) return;
      viewerCleanup[side]?.();
      viewerCleanup[side] = null;
      viewers[side] = null;
      initialViews[side] = null;
      bondHighlights[side] = null;
      fallback.hidden = false;
      fallback.textContent = "The 3D rendering context was lost. Select Recompute to rebuild this view; validated structure and measurements remain available below.";
    });
    fallback.hidden = true;
  } catch (error) {
    closeViewer(side);
    fallback.hidden = false;
    fallback.textContent = `3D view unavailable (${error.message}). The validated structure and measurements remain available below.`;
  }
}

function chooseAtom(side, atomId) {
  const record = current?.result?.[side];
  if (!record || !record.atoms.some((atom) => atom.atom_id === atomId)) return;
  selected[side] = { kind: "atom", atomId, graphRevision: record.graphRevision, coordinateRevision: record.conformer.coordinateRevision };
  for (const button of $(`${side}-atoms`).querySelectorAll("[data-atom-id]")) {
    button.setAttribute("aria-pressed", String(button.dataset.atomId === atomId));
  }
  for (const button of $(`${side}-bonds`).querySelectorAll("[data-bond-id]")) button.setAttribute("aria-pressed", "false");
  const atom = record.atoms.find((item) => item.atom_id === atomId);
  const viewer = viewers[side];
  if (viewer && selected[side].coordinateRevision === record.conformer.coordinateRevision) {
    if (bondHighlights[side]) {
      viewer.removeShape(bondHighlights[side]);
      bondHighlights[side] = null;
    }
    viewer.setStyle({}, { stick: { radius: 0.13 }, sphere: { scale: 0.23 } });
    const modelAtom = viewer.getModel()?.selectedAtoms({ properties: { canonicalAtomId: atomId } })?.[0];
    if (modelAtom) viewer.addStyle({ serial: modelAtom.serial }, { sphere: { color: "#d07651", scale: 0.29 } });
    viewer.render();
  }
  toast(`${atom.element} · ${atom.atom_id} · ${side === "left" ? "A" : "B"}`);
}

function chooseBond(side, bondId) {
  const record = current?.result?.[side];
  const bond = record?.bonds.find((item) => item.bond_id === bondId);
  if (!bond) return;
  selected[side] = { kind: "bond", bondId, graphRevision: record.graphRevision, coordinateRevision: record.conformer.coordinateRevision };
  for (const button of $(`${side}-atoms`).querySelectorAll("[data-atom-id]")) button.setAttribute("aria-pressed", "false");
  for (const button of $(`${side}-bonds`).querySelectorAll("[data-bond-id]")) {
    button.setAttribute("aria-pressed", String(button.dataset.bondId === bondId));
  }
  const viewer = viewers[side];
  if (viewer && selected[side].coordinateRevision === record.conformer.coordinateRevision) {
    if (bondHighlights[side]) {
      viewer.removeShape(bondHighlights[side]);
      bondHighlights[side] = null;
    }
    viewer.setStyle({}, { stick: { radius: 0.13 }, sphere: { scale: 0.23 } });
    const geometry = bondViewerGeometry(record, bondId);
    if (geometry) {
      bondHighlights[side] = viewer.addCylinder({ start: geometry.start, end: geometry.end, radius: 0.19, color: "#bd6948", fromCap: 1, toCap: 1 });
      viewer.render();
    }
  }
  toast(`Bond ${shortId(bond.atom_a)} — ${shortId(bond.atom_b)} · order ${bond.order}`);
}

document.addEventListener("click", (event) => {
  const atomButton = event.target.closest("[data-atom-id]");
  if (atomButton) chooseAtom(atomButton.dataset.side, atomButton.dataset.atomId);
  const bondButton = event.target.closest("[data-bond-id]");
  if (bondButton) chooseBond(bondButton.dataset.side, bondButton.dataset.bondId);
  const reset = event.target.closest("[data-reset]");
  if (reset) {
    const viewer = viewers[reset.dataset.reset];
    const initialView = initialViews[reset.dataset.reset];
    if (viewer && initialView) { viewer.setView([...initialView]); viewer.render(); }
  }
  const assignment = event.target.closest("[data-assign]");
  if (assignment) {
    const moleculeId = assignment.dataset.moleculeId || detailMoleculeId;
    if (moleculeId) assignToSlot(assignment.dataset.assign, moleculeId);
  }
  const inspect = event.target.closest("[data-inspect]");
  if (inspect) inspectMolecule(inspect.dataset.inspect);
  const insightFilter = event.target.closest("[data-insight-filter]");
  if (insightFilter) filterMolecularInsights(insightFilter.dataset.insightFilter);
  const inspectSide = event.target.closest("[data-inspect-side]");
  if (inspectSide && current?.result) {
    const side = inspectSide.dataset.inspectSide;
    document.querySelector(`.molecule-panel[data-side="${side}"]`)?.scrollIntoView({ behavior: "smooth", block: "start" });
    $(`viewer-${side}`).focus({ preventScroll: true });
  }
  const category = event.target.closest("[data-category]");
  if (category) {
    activeCategory = category.dataset.category;
    renderCategoryFilters();
    renderLibrary();
  }
  const savedChoice = event.target.closest("[data-saved-choose]");
  if (savedChoice) assignToSlot(savedChoice.dataset.savedChoose, savedChoice.dataset.moleculeId);
  const rename = event.target.closest("[data-rename]");
  if (rename) renameSavedMolecule(rename.dataset.rename, document.querySelector(`[data-name-for="${CSS.escape(rename.dataset.rename)}"]`));
  const saveNow = event.target.closest("[data-save-now]");
  if (saveNow) saveUnsavedMolecule(saveNow.dataset.saveNow, saveNow);
  const remove = event.target.closest("[data-delete]");
  if (remove) removeSavedMolecule(remove.dataset.delete);
});

$("compare").addEventListener("click", () => compare());
for (const side of sides) $(`${side}-select`).addEventListener("change", (event) => {
  slotSelection[side] = event.target.value;
  compare(side);
});
$("minimize").addEventListener("change", () => compare());
$("seed").addEventListener("keydown", (event) => { if (event.key === "Enter") compare(); });
$("library-search").addEventListener("input", renderLibrary);
$("clear-library-filters").addEventListener("click", () => {
  $("library-search").value = "";
  activeCategory = "";
  renderCategoryFilters();
  renderLibrary();
  $("library-search").focus();
});
$("retry-library").addEventListener("click", loadRegistry);
$("make-form").addEventListener("submit", submitCustomMolecule);
$("example-smiles").addEventListener("click", () => {
  $("custom-smiles").value = "CCO";
  $("custom-name").value = "Ethanol example";
  invalidateMakeDraft();
  $("custom-smiles").focus();
});
$("drawing-example").addEventListener("click", async () => {
  try {
    const editor = await initializeDrawingEditor();
    await loadKekuleIndigo();
    if (editor.hasMolecule() && !window.confirm("Replace the current drawing with the CCO example?")) return;
    editor.loadSmiles("CCO");
    invalidateMakeDraft("Example loaded. Build 3D to validate and save this drawing.");
    $("drawing-state").textContent = "UNVALIDATED DRAWING";
    $("draw-status").dataset.state = "";
    $("draw-status").textContent = "CCO loaded into the editor. Edit it, then build 3D.";
  } catch (error) {
    $("draw-status").dataset.state = "error";
    $("draw-status").textContent = error.message || "The example could not be loaded into the editor.";
  }
});
$("load-smiles-drawing").addEventListener("click", () => loadSmilesIntoDrawing());
$("arrange-drawing").addEventListener("click", async () => {
  try {
    const editor = await initializeDrawingEditor();
    await loadKekuleIndigo();
    editor.arrange();
    $("draw-status").dataset.state = "";
    $("draw-status").textContent = "Structure arranged with the local 2D layout engine. Build 3D to validate and save it.";
  } catch (error) {
    $("draw-status").dataset.state = "error";
    $("draw-status").textContent = error.message || "The structure could not be arranged; your drawing is unchanged.";
  }
});
$("copy-drawing-smiles").addEventListener("click", async () => {
  try {
    const editor = await initializeDrawingEditor();
    await loadKekuleIndigo();
    const smiles = editor.exportSmiles();
    $("custom-smiles").value = smiles;
    invalidateMakeDraft("Drawing copied to the SMILES draft. The two inputs remain independent from here.");
    setInputMode("smiles");
    $("custom-smiles").focus();
  } catch (error) {
    $("draw-status").dataset.state = "error";
    $("draw-status").textContent = error.message || "The current drawing could not be exported.";
  }
});
$("clear-drawing").addEventListener("click", async () => {
  try {
    const editor = await initializeDrawingEditor();
    if (editor.hasMolecule() && !window.confirm("Clear the current drawing?")) return;
    editor.clear();
    $("drawing-state").textContent = "EMPTY DRAFT";
    $("draw-status").dataset.state = "";
    $("draw-status").textContent = "Drawing cleared. Your SMILES text draft is unchanged.";
  } catch (error) {
    $("draw-status").dataset.state = "error";
    $("draw-status").textContent = error.message || "The drawing could not be cleared.";
  }
});
document.querySelectorAll("[data-input-mode]").forEach((button) => button.addEventListener("click", () => switchInputMode(button.dataset.inputMode)));
$("custom-smiles").addEventListener("input", () => {
  clearSmilesValidationError();
  invalidateMakeDraft("SMILES draft changed. Build 3D again to validate this version.");
});
$("custom-name").addEventListener("input", () => invalidateMakeDraft("Name draft changed. Build 3D again to save this version."));
$("custom-slot").addEventListener("change", () => { makeDraftRevision += 1; });
document.querySelectorAll("[data-view]").forEach((button) => button.addEventListener("click", () => setStudioView(button.dataset.view)));
if ("ResizeObserver" in window) {
  const resizeObserver = new ResizeObserver(() => {
    for (const viewer of Object.values(viewers)) if (viewer) { viewer.resize(); viewer.render(); }
  });
  for (const side of sides) resizeObserver.observe($(`viewer-${side}`));
}

async function connectAndCompare() {
  let lastError;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      await loadRegistry();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
  }
  setRunState("Chemistry service unavailable", "error");
  setError(lastError?.message || "The chemistry service could not be reached. Please try again shortly.");
  $("library-status").textContent = "REGISTRY UNAVAILABLE";
  $("library-error-copy").textContent = "The chemistry service could not be reached. Please try again shortly.";
  $("library-error").hidden = false;
  $("library-empty").hidden = true;
  $("result-copy").textContent = "No molecular structure is displayed until the chemistry service returns a validated record.";
}
// ---- Import / export of saved molecules --------------------------------------------------------------------------
$("legacy-snippet").textContent = LEGACY_EXPORT_SNIPPET;
$("copy-snippet").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(LEGACY_EXPORT_SNIPPET); toast("Snippet copied."); }
  catch { toast("Select the snippet text and copy it manually."); }
});

function setImportStatus(message, state = "") { const node = $("import-status"); node.textContent = message; node.dataset.state = state; }
function addReportLine(text, rejected = false) { const li = document.createElement("li"); if (rejected) li.className = "rejected"; li.textContent = text; $("import-report").append(li); }

$("export-molecules").addEventListener("click", async () => {
  try {
    const payload = await readServiceJson(await apiFetch("/api/v1/user-molecules/export"));
    if (!payload.count) { setImportStatus("You have no saved molecules to export.", ""); return; }
    const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }));
    const link = document.createElement("a"); link.href = url; link.download = "molecule-export.json"; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setImportStatus(`Exported ${payload.count} molecule${payload.count === 1 ? "" : "s"}.`);
  } catch (error) { setImportStatus(error.message || "Export failed.", "error"); }
});

$("import-run").addEventListener("click", async () => {
  const button = $("import-run"); $("import-report").replaceChildren();
  const { items, errors } = parseImportText($("import-text").value);
  for (const message of errors) addReportLine(message, true);
  if (!items.length) { setImportStatus("Nothing to import.", "error"); return; }
  button.disabled = true; setImportStatus(`RDKit is validating ${items.length} molecule${items.length === 1 ? "" : "s"}…`);
  try {
    const result = await readServiceJson(await apiFetch("/api/v1/user-molecules/import", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ molecules: items }) }));
    for (const r of result.rejected) addReportLine(`Not imported: ${r.displayName ?? `entry ${r.index + 1}`} — ${r.error.message}`, true);
    for (const m of result.molecules) addReportLine(`Imported: ${m.displayName} (${m.identity.formula})`);
    if (result.molecules.length) {
      const ids = new Set(result.molecules.map((m) => m.moleculeId));
      customRecords = [...result.molecules, ...customRecords.filter((e) => !ids.has(e.moleculeId))];
      for (const m of result.molecules) supportedIds.add(m.moleculeId);
      renderSelectOptions(); renderSavedMolecules();
      for (const side of sides) $(`${side}-select`).value = slotSelection[side];
      $("method-collection").textContent = collectionLabel();
    }
    setImportStatus(`Imported ${result.imported} of ${items.length}.${result.rejected.length ? " The rest were not saved; see below." : ""}`, result.rejected.length ? "error" : "");
  } catch (error) {
    // The request failed as a whole: report plainly that nothing was saved, and keep the pasted text for a retry.
    setImportStatus(`Nothing was imported. ${error.message || ""}`.trim(), "error");
  } finally { button.disabled = false; }
});

connectAndCompare();
