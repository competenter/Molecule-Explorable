// Main-thread proxy for the science Web Worker. `createInlineScience` runs the same service in-process (tests, or a
// browser without module-worker support).
import { ScienceError } from "./engine.mjs";

const OPS = new Set(["listLibrary", "buildCustom", "compare", "recordForRow", "summarise", "renameRecord"]);

export function createWorkerScience(workerFactory = () => new Worker(new URL("./science-worker.mjs", import.meta.url), { type: "module" })) {
  const worker = workerFactory();
  const pending = new Map();
  let next = 1;
  worker.addEventListener("message", (event) => {
    const { id, ok, result, error } = event.data;
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (ok) entry.resolve(result);
    else entry.reject(Object.assign(new ScienceError(error.code, error.message, error.operation, { details: error.details, httpStatus: error.httpStatus })));
  });
  worker.addEventListener("error", (event) => {
    for (const entry of pending.values()) entry.reject(new ScienceError("ENGINE_UNAVAILABLE", `The chemistry engine could not be started (${event.message || "worker error"}).`, "engine", { httpStatus: 503 }));
    pending.clear();
  });
  return new Proxy({}, {
    get: (_target, op) => {
      if (!OPS.has(op)) return undefined;
      return (...args) => new Promise((resolve, reject) => { const id = next++; pending.set(id, { resolve, reject }); worker.postMessage({ id, op, args }); });
    },
  });
}
