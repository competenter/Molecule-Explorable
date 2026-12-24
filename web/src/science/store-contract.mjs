// The storage contract shared by every persistence adapter (Cloudflare Worker + D1, Supabase), so application logic lives
// once in local-api.mjs and adapters stay thin transports.
//
//   store.list()                      -> Row[]            (own rows only)
//   store.get(moleculeId)             -> Row              (throws USER_MOLECULE_NOT_FOUND)
//   store.save(input)                 -> Row              (create or update; quotas enforced by the backend)
//   store.rename(moleculeId, name)    -> Row
//   store.remove(moleculeId)          -> { deleted: true, moleculeId }
//   store.importMany(inputs)          -> Row[]            (OPTIONAL: atomic bulk create. Without it local-api falls back to one save() per
//                                                         molecule: sequential and NOT atomic. The Worker store has it; the Supabase store does not.)
//
//   input = { moleculeId, inputSmiles, displayName, seed, minimize }
//   Row   = input + { createdAt, updatedAt }     (ISO-8601 strings)
//
// Adapters never receive or return scientific values: the database holds inputs only and every client recomputes records.
import { ScienceError } from "./engine.mjs";

export const STORE_ERRORS = {
  STORAGE_LIMIT_REACHED: [507, "You have reached the saved-molecule limit. Delete one to make room."],
  RATE_LIMITED: [429, "Too many new molecules. Please wait a few minutes and try again."],
  USER_MOLECULE_NOT_FOUND: [404, "Saved custom molecule was not found."],
  AUTH_REQUIRED: [401, "A private workspace could not be created for this browser."],
  CONFLICT: [409, "One of these molecules already exists. Nothing was saved."],
};

export const storageUnavailable = (detail) => new ScienceError("STORAGE_UNAVAILABLE",
  `Not saved: cloud storage is temporarily unavailable${detail ? ` (${detail})` : ""}. Drawing, building and comparing molecules still work, and your structure is still in the editor — try saving again later.`,
  "user-molecule-storage", { httpStatus: 503 });

export const storageNotConfigured = () => new ScienceError("STORAGE_NOT_CONFIGURED", "Not saved: cloud storage is not configured for this deployment. Building and comparing molecules still works.", "user-molecule-storage", { httpStatus: 503 });

/** Maps a backend error code to a ScienceError carrying the contract's status and a user-facing message. */
export function contractError(code, fallbackMessage, status) {
  const known = STORE_ERRORS[code];
  if (known) return new ScienceError(code, known[1], "user-molecule-storage", { httpStatus: known[0] });
  return new ScienceError(code ?? "STORAGE_UNAVAILABLE", fallbackMessage ?? "The request could not be completed.", "user-molecule-storage", { httpStatus: status ?? 503 });
}
