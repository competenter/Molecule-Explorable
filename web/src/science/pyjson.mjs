// Reproduces Python's json.dumps(value, sort_keys=True, separators=(",", ":")) byte-for-byte for the value types
// MOLECULE hashes (strings, finite numbers, booleans, null, arrays, objects). Needed so that a coordinate revision
// computed in the browser equals the one the reference implementation computes for identical coordinates.

/** Python repr() of a finite float. */
export function pyFloat(x) {
  if (!Number.isFinite(x)) throw new RangeError("Out of range float values are not JSON compliant");
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  const [mantissa, exp] = x.toExponential().split("e");
  const sign = mantissa.startsWith("-") ? "-" : "";
  const digits = mantissa.replace("-", "").replace(".", "");
  const e = Number(exp);
  if (e < -4 || e >= 16) {
    const m = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    const ae = Math.abs(e);
    return `${sign}${m}e${e < 0 ? "-" : "+"}${ae < 10 ? "0" : ""}${ae}`;
  }
  if (e >= 0) {
    const intPart = digits.length > e + 1 ? digits.slice(0, e + 1) : digits.padEnd(e + 1, "0");
    const frac = digits.length > e + 1 ? digits.slice(e + 1) : "0";
    return `${sign}${intPart}.${frac}`;
  }
  return `${sign}0.${"0".repeat(-e - 1)}${digits}`;
}

function pyString(s) {
  return JSON.stringify(s).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export function pyDumpsSorted(value) {
  if (value === null) return "null";
  if (value === true) return "true";
  if (value === false) return "false";
  if (typeof value === "number") return Number.isInteger(value) && !Object.is(value, -0) && Math.abs(value) < 1e16 && value.__float !== true ? String(value) : pyFloat(value);
  if (typeof value === "string") return pyString(value);
  if (Array.isArray(value)) return `[${value.map(pyDumpsSorted).join(",")}]`;
  if (typeof value === "object") return `{${Object.keys(value).sort().map((k) => `${pyString(k)}:${pyDumpsSorted(value[k])}`).join(",")}}`;
  throw new TypeError(`Unsupported value in canonical JSON: ${typeof value}`);
}

/** Coordinates are floats in Python, so integral values print as "1.0"; used where every number is a float. */
export function pyDumpsFloats(value) {
  if (typeof value === "number") return pyFloat(value);
  if (Array.isArray(value)) return `[${value.map(pyDumpsFloats).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((k) => `${pyString(k)}:${typeof value[k] === "string" ? pyString(value[k]) : pyDumpsFloats(value[k])}`).join(",")}}`;
  return pyDumpsSorted(value);
}

export async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
