import test from "node:test";
import assert from "node:assert/strict";
import { createDrawingEditor, loadKekule, loadKekuleIndigo } from "../drawing-editor.mjs";

function fakeKekule({ parse = (text) => ({ text, getNodeCount: () => text.length }) } = {}) {
  const state = { molecules: [], calls: [], listener: null };
  class Composer {
    constructor() { state.composer = this; }
    setDimension(...args) { state.calls.push(["dimension", ...args]); }
    setEnableOperHistory(value) { state.calls.push(["history", value]); }
    setCommonToolButtons(value) { state.calls.push(["commonTools", value]); }
    setChemToolButtons(value) { state.calls.push(["chemTools", value]); }
    setEnableStyleToolbar(value) { state.calls.push(["styleToolbar", value]); }
    setEnableLoadNewFile(value) { state.calls.push(["loadFile", value]); }
    setEnableCreateNewDoc(value) { state.calls.push(["newDocument", value]); }
    setAllowCreateNewChild(value) { state.calls.push(["newChild", value]); }
    getEditor() { return { addEventListener: (_name, callback) => { state.listener = callback; } }; }
    setChemObj(molecule) { state.molecules = [molecule]; }
    getChemObj() { return state.molecules[0] || null; }
    exportObjs() { return state.molecules; }
    newDoc() { state.molecules = []; }
    resize() { state.calls.push(["resize"]); }
    finalize() { state.calls.push(["finalize"]); }
  }
  return {
    state,
    Kekule: {
      Editor: { Composer },
      Molecule: class Molecule {},
      IO: {
        loadFormatData: (text, format) => { assert.equal(format, "smi"); return parse(text); },
        saveFormatData: (molecule, format) => { assert.equal(format, "smi"); return molecule.output ?? molecule.text; },
      },
      Indigo: { StructUtils: { generate2DStructure: (molecule) => ({ ...molecule, arranged: true, getNodeCount: molecule.getNodeCount }) } },
    },
  };
}

test("drawing adapter configures real editor tools and exports one current molecule as SMILES", () => {
  const { Kekule, state } = fakeKekule();
  const changes = [];
  const editor = createDrawingEditor(Kekule, {}, () => changes.push("changed"));
  editor.loadSmiles("CCO");
  assert.equal(editor.exportSmiles(), "CCO");
  assert.equal(editor.hasMolecule(), true);
  assert.deepEqual(state.calls.find(([name]) => name === "chemTools")[1], ["manipulate", "erase", "bond", "atom", "ring"]);
  assert.deepEqual(state.calls.find(([name]) => name === "commonTools")[1], ["undo", "redo", "reset"]);
  state.listener();
  assert.deepEqual(changes, ["changed"]);
  editor.clear();
  assert.equal(editor.hasMolecule(), false);
  assert.deepEqual(changes, ["changed", "changed"]);
});

test("invalid SMILES and failed exports preserve the current drawing", () => {
  const { Kekule, state } = fakeKekule({ parse: (text) => {
    if (text === "bad") throw new Error("bad smiles");
    return { text, getNodeCount: () => text.length };
  } });
  const editor = createDrawingEditor(Kekule, {});
  editor.loadSmiles("CCO");
  assert.throws(() => editor.loadSmiles("bad"), /bad smiles/);
  assert.equal(editor.exportSmiles(), "CCO");
  state.molecules = [{ getNodeCount: () => 3, output: "" }];
  assert.throws(() => editor.exportSmiles(), /could not be exported/);
});

test("empty and multiple drawing fragments fail before API submission", () => {
  const { Kekule, state } = fakeKekule();
  const editor = createDrawingEditor(Kekule, {});
  assert.throws(() => editor.exportSmiles(), /Draw a molecule/);
  state.molecules = [{ text: "CC" }, { text: "O" }];
  assert.throws(() => editor.exportSmiles(), /one molecule/);
});

test("arrange uses the local layout service and preserves an empty canvas on failure", () => {
  const { Kekule, state } = fakeKekule();
  const editor = createDrawingEditor(Kekule, {});
  assert.throws(() => editor.arrange(), /before arranging/);
  editor.loadSmiles("CCO");
  const arranged = editor.arrange();
  assert.equal(arranged.arranged, true);
  assert.equal(editor.hasMolecule(), true);
});

test("optional Indigo failure does not prevent the editor core from initializing and can be retried", async () => {
  const { Kekule, state } = fakeKekule();
  const scripts = [];
  let readerReady = false;
  let appendCount = 0;
  Kekule.IO.ChemDataReaderManager = { getReaderByFormat: () => readerReady ? {} : null };
  Kekule.Indigo = { enable: (callback) => { readerReady = true; callback(null); }, StructUtils: { generate2DStructure: (molecule) => molecule } };
  const documentObject = {
    querySelector: () => null,
    createElement: () => {
      const listeners = {};
      const script = { dataset: {}, addEventListener: (name, callback) => { listeners[name] = callback; }, remove: () => { script.removed = true; } };
      script.listeners = listeners;
      scripts.push(script);
      return script;
    },
    head: { append: (script) => queueMicrotask(() => {
      appendCount += 1;
      if (appendCount === 1) script.listeners.error();
      else { script.dataset.loaded = "true"; script.listeners.load(); }
    }) },
  };

  assert.equal(await loadKekule({ Kekule }, documentObject), Kekule);
  const editor = createDrawingEditor(Kekule, {});
  assert.throws(() => editor.exportSmiles(), /Draw a molecule/);
  await assert.rejects(loadKekuleIndigo({ Kekule }, documentObject), /SMILES reader could not be loaded/);
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0].removed, true);
  assert.equal(state.composer, editor.composer);
  assert.equal(await loadKekuleIndigo({ Kekule }, documentObject), Kekule);
  assert.equal(appendCount, 2);
});
