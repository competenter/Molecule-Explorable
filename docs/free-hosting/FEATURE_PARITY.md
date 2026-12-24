# Feature-parity checklist: server-hosted MOLECULE → $0 serverless

Source of truth: this repository at `origin/main` (`de962ee`). Nothing here assumes the 10 curated molecules are the whole
application: arbitrary custom molecules (up to 32 heavy atoms, elements C N O F Cl Br) are a first-class path that goes
through the same RDKit pipeline.

Status key: ☐ replacement not built yet · ◐ built, not yet verified · ☑ verified. Verified items cite the test.

## 0. Current status (supersedes the status column in the inventory tables below)

Default architecture: static assets + in-browser RDKit WebAssembly + Cloudflare Worker with D1 (`worker/`). The Supabase
implementation remains selectable with `STORAGE_BACKEND=supabase`. "Local" means verified with Node tests in workerd/Miniflare
or a fake backend, or in the in-app browser against `worker/dev-server.mjs`; nothing was verified against production Cloudflare or Supabase.

| Capability | Status | Evidence |
|---|---|---|
| U1/U2 Curated library, search, filters, detail | ☑ local | `local-api.test.mjs`, browser check (10 molecules, filters, retry state) |
| U3 SMILES entry with reference error codes/messages | ☑ local | `science-engine.test.mjs` (396-case corpus), `local-api.test.mjs` |
| U4 2D drawing editor (Kekule/Indigo) | ☑ local | unchanged module; browser check under the production CSP, no violations |
| U5 Name, slot, seed, minimise | ☑ local | integration tests (seed and minimise stored and recomputed) |
| U6 My molecules: list, rename, delete, unavailable reporting | ☑ local, both adapters | `store-adapters.test.mjs` (same contract suite on both), `cloudflare-integration.test.mjs` |
| U7 Compare, curated and saved, seed and minimise | ☑ local | `cloudflare-integration.test.mjs`, browser check |
| U8 3D viewer, atom/bond selection | ☑ local | browser check (3Dmol canvases render under the CSP); renderer code unchanged |
| U9 Insights and comparison evidence | ☑ local | 12-pair evidence parity test |
| U10 Method text and engine label | ☑ local | label comes from the WASM build; copy updated |
| New: import molecules (previous site's JSON, own export, or plain SMILES) | ☑ local | `import-core.test.mjs`, import tests in `cloudflare-integration.test.mjs` and `worker/test/import.test.mjs`, browser check |
| New: export my molecules (JSON) | ☑ local | integration test, same endpoint used by the page |
| Scientific parity with the Python service | ☑ | 396 cases; `node ../wasm/parity/report.mjs`. Not bit-identical coordinates (see README) |
| Anonymous identity: signed HttpOnly `__Host-` cookie, Web Crypto, rotation | ☑ local | `worker/test/*.test.mjs` |
| Turnstile on workspace creation | ◐ wiring verified with a stubbed verification endpoint; the real widget loaded and ran with Cloudflare's published test site key in the browser; **production verification not performed** | `turnstile.test.mjs`, integration tests, browser check |
| CSRF (same-origin `Origin` + custom header), input validation (SMILES ≤ 512 chars, SMILES alphabet), ownership | ☑ local | worker tests, integration test |
| Per-owner edit limits (60 renames/re-saves/deletes per 10 min), byte ceiling on edits | ☑ local | `worker/test/hardening.test.mjs` |
| Stale-owner cleanup (365-day retention, daily cron) never touching active owners | ☑ local (logic and counters); **the cron trigger itself is deployment-only** | `worker/test/hardening.test.mjs` |
| Turnstile action + hostname + freshness checks, replay protection, expired/reused tokens | ☑ local with a stub that mimics siteverify; **real service unverified** | `worker/test/hardening.test.mjs` |
| Secret length (≥ 32 bytes), rotation, malformed cookies, missing owner row after a restore | ☑ local | `worker/test/hardening.test.mjs` |
| Third-party licence notices shipped with the site (RDKit BSD-3, Boost, zlib, Apache-2.0, 3Dmol, Kekule); GPL Open Babel excluded | ☑ build check | `scripts/check-dist.mjs`, `licenses/` |
| Transactional quotas: 25/owner, 5 creations/10 min, 120/hour project, 200 MiB, import limits | ☑ local (concurrency tested in workerd's D1) | worker tests |
| Per-IP rate limiting (Rate Limiting binding) | ◐ the binding is wired and returns 429 locally. **Cloudflare documents it as approximate and per location, not a strict global limit; its production behaviour is unverified** | `worker/test/worker.test.mjs` |
| Saves when the Worker/D1 is down, the bot check fails, or a quota is reached | ☑ local | `unsaved-molecules.test.mjs`, integration tests and browser check: the computed molecule is kept as UNSAVED (amber, with the reason and SAVE NOW), is comparable with saved/curated/other unsaved molecules, survives a reload of the tab, is never reported as saved; curated library, drawing, building and comparison continue to work |
| Supabase fallback (bulk import is sequential and **not atomic**; no hourly import rule) | ◐ contract suite passes against an in-memory fake of its endpoints; SQL tests pass on a throwaway PostgreSQL; never run against a real Supabase project | `store-adapters.test.mjs`, `supabase/tests/run.sh` |
| Legacy saved molecules | by design not migrated automatically; recovered through the user-driven import | `docs/free-hosting/CLOUDFLARE_EVALUATION.md` §5 |

A molecule that could not be saved is not lost: it is kept in the tab, marked unsaved with the reason, and can be compared (with curated, saved and other unsaved molecules), renamed, deleted and saved later (`unsaved-molecules.test.mjs`, browser check).

## 1. User-facing capabilities

| # | Capability | Today | Replacement | Status |
|---|---|---|---|---|
| U1 | Curated library: 10 molecules, search by name/formula/alias/tag, category filters, empty/error/retry states | `GET /api/v1/library`, `/library/:id` (Python registry + RDKit descriptors) | Registry shipped as static data; descriptors computed by WASM RDKit at load | ☐ |
| U2 | Library card actions: add to slot A/B, inspect (detail dialog) | `loadMoleculeDetail` → `/library/:id` | Same UI, WASM call | ☐ |
| U3 | Make a molecule – SMILES entry with validation messages | `POST /api/v1/user-molecules` | WASM `buildCustomMolecule` (same error codes/messages) | ☐ |
| U4 | Make a molecule – 2D drawing editor (Kekule.js + Indigo WASM): draw, example, arrange, load SMILES into drawing, copy drawing to SMILES, clear | Browser only already (`drawing-editor.mjs`) | Unchanged (already client-side) | ☐ |
| U5 | Display name (≤ 80 printable chars), target slot A/B, seed, minimise toggle | request body | Unchanged UI | ☐ |
| U6 | "My molecules": list, open, rename, delete, unavailable-record reporting | `GET/PATCH/DELETE /api/v1/user-molecules[/:id]` | Supabase tables + RLS (see §4) | ☐ |
| U7 | Compare view: pick any two molecules (curated or saved), seed input, minimise toggle, run state, error banner | `POST /api/v1/compare` | WASM compare in a Web Worker | ☐ |
| U8 | Interactive 3D viewer (3Dmol) per side, atom/bond selection, coordinate evidence (bond lengths, angles) | Browser only (`renderer-core.mjs`) fed by server record | Unchanged; record produced locally | ☐ |
| U9 | Molecular insights: record identity, formula equality, mass comparability (1e-6), graph isomorphism (RDKit canonical graph SMILES), adjacency, feature motifs (alcohol O–H, ether C–O–C), HBD count, "no correspondence inferred" | `compare_molecule_records` | Port to JS on WASM primitives | ☐ |
| U10 | Method/explanation section, topbar engine/version label, footer | Static + `/api/health` | Static; version from WASM `rdkitVersion()` | ☐ |

## 2. Gateway endpoints (Node, `web/api-routes.mjs`)

| Endpoint | Behaviour | Replacement | Status |
|---|---|---|---|
| `GET /api/health` | gateway + Python + DB health, per-IP limited | Not needed (no server). Connectivity check becomes "WASM module loaded + Supabase reachable" | ☐ |
| `GET /api/v1/library` | curated registry + engine info | static registry + WASM descriptors | ☐ |
| `GET /api/v1/library/:id` | one curated molecule | same | ☐ |
| `POST /api/v1/compare` | `{leftMoleculeId,rightMoleculeId,seed,minimize}` → full comparison | worker call | ☐ |
| `GET /api/v1/user-molecules` | list owner's records | Supabase query (RLS) | ☐ |
| `POST /api/v1/user-molecules` | validate SMILES, build, store | worker build → `save_molecule` RPC | ☐ |
| `GET/PATCH/DELETE /api/v1/user-molecules/:id` | owner-scoped read/rename/delete | Supabase query/RPC (RLS) | ☐ |

Python service routes behind the gateway (`service.py`): `/health`, `/internal/storage-usage`, `/v1/environment`, the
library and user-molecule routes above, and `/v1/compare`.

## 3. RDKit operations actually used (`engine.py`, `persistence.py`)

| Operation | Python call | WASM wrapper (`wasm/src/molecule_wasm.cpp`) | Status |
|---|---|---|---|
| Parse, no sanitise | `Chem.MolFromSmiles(s, sanitize=False)` | `Molecule.fromSmiles(s,false)` | ◐ |
| Sanitise (error type) | `Chem.SanitizeMol` | `sanitize()` | ◐ |
| Fragment count, atom/heavy-atom counts | `GetMolFrags`, `GetNumAtoms`, `GetNumHeavyAtoms` | `fragmentCount`, `numAtoms`, `numHeavyAtoms` | ◐ |
| Atom/bond properties | symbol, charge, isotope, radicals, map, aromatic, Hs, chirality, bond order/stereo | `atomsJson`, `bondsJson` | ◐ |
| Atom-map assignment | `SetAtomMapNum` | `setAtomMapNum`, `clearAtomMaps` | ◐ |
| SMILES output | `MolToSmiles(canonical/isomeric)` | `toSmiles(canonical,isomeric)` | ◐ |
| Descriptors | `CalcMolFormula`, `Descriptors.MolWt`, `CalcNumHBD/HBA/Rings/RotatableBonds` | `descriptorsJson` | ◐ |
| Add hydrogens | `Chem.AddHs` | `addHs` | ◐ |
| ETKDGv3 embedding | `EmbedMolecule(params: ETKDGv3, randomSeed, numThreads=1)` | `embed(seed)` | ◐ |
| MMFF94s availability | `MMFFHasAllMoleculeParams` | `mmffHasAllParams` | ◐ |
| MMFF94s minimisation + energies | `MMFFGetMoleculeProperties/ForceField`, `CalcEnergy`, `MMFFOptimizeMolecule(maxIters=200)` | `mmffMinimize` | ◐ |
| Coordinates | `GetConformer().GetAtomPosition` | `coordinatesJson` | ◐ |
| Graph rebuild for canonical identity | `RWMol`, `Atom`, `AddBond`, `SetNoImplicit` | `fromGraph` | ◐ |
| SDF V3000 write / strict read (storage integrity) | `SDWriter.SetForceV3000`, `ForwardSDMolSupplier(strictParsing)` | `toSdfV3000`, `fromSdf` | ◐ |

Not used anywhere in the application (verified by search): fingerprints, Tanimoto/similarity, substructure search, MCS,
conformer ensembles, 2D depiction by RDKit (2D drawing is Kekule/Indigo).

## 4. Identity, storage and abuse controls

| Mechanism today | Replacement | Status |
|---|---|---|
| Signed cookie `molecule_session`, HMAC key `MOLECULE_IDENTITY_SECRET`, anonymous per-browser identity (owner id = 64-hex) | Supabase anonymous sign-in (`auth.uid()` as owner) | ☐ |
| Table `custom_molecules(owner_id, molecule_id, sdf_data, sidecar, sidecar_bytes, created_at, updated_at)`, PK (owner, id), RLS on, anon/authenticated revoked | New table keyed by `auth.uid()`; RLS owner-only; direct writes revoked, writes via `SECURITY DEFINER` functions | ☐ |
| Quotas: 25 records, 4 MiB per owner, 512 KiB per record, 350 MiB global; transactional with advisory lock; 507 on breach | Same limits inside the RPC, same transaction/lock | ☐ |
| Rate limits (in-process): compare 30/min, create 5/10 min, custom 60/min, library 120/min, per-IP and global create caps, identity-issue caps | Supabase Auth rate limits (anonymous sign-ins 30/h per IP, configurable) + DB-side per-owner create window. **Per-IP request limits cannot be reproduced** without a server | ☐ |
| Same-origin / Sec-Fetch-Site mutation checks, Secure/HttpOnly/SameSite cookie | Not applicable (token auth, no ambient cookie). CORS limited by Supabase project settings | ☐ |
| Startup migrations (`001`, `002`) | New additive migration prepared, **not applied** | ☐ |
| Server recomputes every scientific field; client sends only `smiles, displayName, seed, minimize` | Client can no longer be trusted to author coordinates. Store inputs only and recompute (preferred), or store records the DB cannot verify | ☐ |
| Integrity on load: SDF + sidecar checksum + coordinate tolerance (1e-5 Å) | Same checks, WASM SDF reader | ☐ |

## 5. Known behaviours in the reference implementation to preserve or consciously fix

* Seeds `-7` etc.: the service accepts any signed 32-bit integer, but RDKit rejects seeds below −1 with an invariant
  violation that the Python engine does not translate (parity corpus records it as `UNHANDLED_EXCEPTION`). The port must
  decide explicitly (reject with a clean 422-style message) and document the deliberate difference.
* 4 of 156 minimised corpus cases end `not-converged` (200-iteration limit). Must reproduce, not "fix".
