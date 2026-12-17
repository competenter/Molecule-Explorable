const K_E_K_U_L_E_SCRIPT = "/vendor/kekule/kekule.min.js";
const INDIGO_FEATURE_SCRIPT = "/vendor/kekule/mins/indigo.min.js";

let kekulePromise;
let indigoPromise;

export function loadKekule(globalObject = globalThis, documentObject = globalThis.document) {
  if (globalObject.Kekule?.Editor?.Composer && globalObject.Kekule?.IO) return Promise.resolve(globalObject.Kekule);
  if (kekulePromise) return kekulePromise;
  kekulePromise = new Promise((resolve, reject) => {
    const existing = documentObject.querySelector(`script[src="${K_E_K_U_L_E_SCRIPT}"]`);
    const script = existing || documentObject.createElement("script");
    const loaded = () => globalObject.Kekule?.Editor?.Composer && globalObject.Kekule?.IO
      ? resolve(globalObject.Kekule)
      : reject(new Error("The local structure editor loaded without its Composer API."));
    script.addEventListener("load", loaded, { once: true });
    script.addEventListener("error", () => {
      script.remove?.();
      reject(new Error("The local structure editor could not be loaded."));
    }, { once: true });
    if (!existing) {
      script.src = K_E_K_U_L_E_SCRIPT;
      script.async = true;
      documentObject.head.append(script);
    }
  }).catch((error) => {
    kekulePromise = undefined;
    throw error;
  });
  return kekulePromise;
}

export function loadKekuleIndigo(globalObject = globalThis, documentObject = globalThis.document) {
  return loadKekule(globalObject, documentObject).then((Kekule) => ensureSmilesReader(Kekule, globalObject, documentObject));
}

function ensureSmilesReader(Kekule, globalObject, documentObject) {
  if (Kekule.IO.ChemDataReaderManager?.getReaderByFormat?.("smi")) return Promise.resolve(Kekule);
  if (indigoPromise) return indigoPromise;
  indigoPromise = new Promise((resolve, reject) => {
    const source = INDIGO_FEATURE_SCRIPT;
    const existing = documentObject.querySelector(`script[src="${source}"]`);
    const enable = () => {
      if (!Kekule.Indigo?.enable) {
        reject(new Error("The local structure editor has no SMILES reader available."));
        return;
      }
      Kekule.environment?.setEnvVar?.("indigo.path", "/vendor/kekule/extra/");
      Kekule.Indigo.enable((error) => {
        if (error) reject(new Error("The local SMILES reader could not be initialized."));
        else if (!Kekule.IO.ChemDataReaderManager?.getReaderByFormat?.("smi")) {
          reject(new Error("The local structure editor could not register its SMILES reader."));
        } else resolve(Kekule);
      });
    };
    if (existing?.dataset.loaded === "true") return enable();
    const script = existing || documentObject.createElement("script");
    script.addEventListener("load", () => { script.dataset.loaded = "true"; enable(); }, { once: true });
    script.addEventListener("error", () => {
      script.remove?.();
      reject(new Error("The local SMILES reader could not be loaded."));
    }, { once: true });
    if (!existing) {
      script.src = source;
      script.async = true;
      documentObject.head.append(script);
    }
  }).catch((error) => {
    indigoPromise = undefined;
    throw error;
  });
  return indigoPromise;
}

export function createDrawingEditor(Kekule, container, onChange = () => {}) {
  if (!Kekule?.Editor?.Composer || !Kekule?.IO || !container) {
    throw new Error("The structure editor is not ready.");
  }
  const composer = new Kekule.Editor.Composer(container);
  composer.setDimension("100%", "100%");
  composer.setEnableOperHistory(true);
  composer.setCommonToolButtons(["undo", "redo", "reset"]);
  composer.setChemToolButtons(["manipulate", "erase", "bond", "atom", "ring"]);
  composer.setEnableStyleToolbar(false);
  composer.setEnableLoadNewFile(false);
  composer.setEnableCreateNewDoc(false);
  composer.setAllowCreateNewChild(true);

  let loading = false;
  composer.getEditor().addEventListener("operChange", () => {
    if (!loading) onChange();
  });

  function loadSmiles(smiles) {
    const value = typeof smiles === "string" ? smiles.trim() : "";
    if (!value) throw new Error("Enter a SMILES string before loading it into the drawing.");
    let molecule = Kekule.IO.loadFormatData(value, "smi");
    if (!molecule || typeof molecule.getNodeCount !== "function" || molecule.getNodeCount() < 1) {
      throw new Error("The editor could not read that SMILES. Your text is unchanged.");
    }
    molecule = Kekule.Indigo?.StructUtils?.generate2DStructure(molecule) || molecule;
    loading = true;
    try { composer.setChemObj(molecule); }
    finally { loading = false; }
    return molecule;
  }

  function arrange() {
    const molecule = composer.getChemObj?.();
    if (!molecule) throw new Error("Draw or load a molecule before arranging the structure.");
    if (!Kekule.Indigo?.StructUtils?.generate2DStructure) {
      throw new Error("The local 2D layout tool is unavailable. Your drawing is unchanged.");
    }
    const arranged = Kekule.Indigo.StructUtils.generate2DStructure(molecule);
    loading = true;
    try { composer.setChemObj(arranged); }
    finally { loading = false; }
    onChange();
    return arranged;
  }

  function getSmiles() {
    const molecules = composer.exportObjs(Kekule.Molecule) || [];
    if (!molecules.length) throw new Error("Draw a molecule or load a SMILES structure first.");
    if (molecules.length !== 1) throw new Error("Keep one molecule on the canvas. Separate structures are not supported.");
    const smiles = Kekule.IO.saveFormatData(molecules[0], "smi");
    if (typeof smiles !== "string" || !smiles.trim()) throw new Error("The drawing could not be exported as SMILES. Your drawing is unchanged.");
    return smiles.trim();
  }

  function clear() {
    loading = true;
    try { composer.newDoc(); }
    finally { loading = false; }
    onChange();
  }

  return {
    composer,
    clear,
    dispose() { composer.finalize(); },
    exportSmiles: getSmiles,
    arrange,
    hasMolecule() { return (composer.exportObjs(Kekule.Molecule) || []).length > 0; },
    loadSmiles,
    resize() { composer.resize?.(); },
  };
}
