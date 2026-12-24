// Dedicated module Web Worker: loads the RDKit WebAssembly module once and answers requests from the page.
import initMoleculeWasm from "./rdkit/molecule_wasm.js";
import { REGISTRY } from "./registry-data.mjs";
import { createScienceService } from "./service.mjs";

let servicePromise;
const service = () => (servicePromise ??= initMoleculeWasm().then((wasm) => createScienceService({ wasm, registry: REGISTRY })));

self.addEventListener("message", async (event) => {
  const { id, op, args } = event.data;
  try {
    const result = await (await service())[op](...args);
    self.postMessage({ id, ok: true, result });
  } catch (error) {
    self.postMessage({ id, ok: false, error: { code: error.code ?? "INTERNAL_ERROR", message: error.message, operation: error.operation, details: error.details ?? {}, httpStatus: error.httpStatus ?? 500 } });
  }
});
