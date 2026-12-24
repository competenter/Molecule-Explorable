# MOLECULE on $0 hosting: architecture, limits, migration and deployment

> **Deployed:** https://molecule-studio.quillpenny.workers.dev (see `DEPLOYMENT.md` for resources and production results).

Status: implemented on branch `free-hosting`, not deployed. Companion document: [FEATURE_PARITY.md](FEATURE_PARITY.md).

## 1. Architecture (default: Cloudflare)

```
Browser ── Cloudflare Workers Static Assets (HTML, ES modules, 3Dmol, Kekule/Indigo, RDKit .wasm: free, unmetered)
   │
   ├─ Web Worker: RDKit 2026.09.1 compiled to WebAssembly (SMILES, descriptors, ETKDGv3, MMFF94s, comparison). No RDKit on any server.
   │
   └─ /api/*  → Worker (worker/src/index.mjs) → D1
        ├─ anonymous owner identity: signed HttpOnly `__Host-` cookie (Web Crypto HMAC; key only in the Worker)
        ├─ Cloudflare Turnstile verified once, when a workspace is first created (first save or import)
        ├─ Origin check + custom header on every write (CSRF), input validation, ownership on every query
        ├─ transactional quotas as single conditional SQL statements (25 per owner, 5 creations/10 min, 60 edits/10 min, 120/hour project, 200 MiB)
        └─ Rate Limiting binding per IP: approximate and per Cloudflare location, a speed bump and NOT a strict global limit
```

The Supabase variant (`STORAGE_BACKEND=supabase`: Supabase anonymous auth + `supabase/migrations`) is kept as a selectable
fallback; the comparison of the two is in `CLOUDFLARE_EVALUATION.md`.

| Before | After |
|---|---|
| `/api/v1/*` on Node, computed by Python RDKit | same URLs answered in the browser by `web/src/science/local-api.mjs`; chemistry in `science-worker.mjs` |
| signed identity cookie on the old server | signed HttpOnly cookie issued by the new Worker (Supabase variant: anonymous Supabase user) |
| SDF V3000 + JSON sidecar, checksummed | inputs only (SMILES, name, seed, minimise); the record is recomputed on load |
| quotas in Python under an advisory lock | the same limits in one atomic D1 statement (Supabase variant: SQL functions) |
| per-IP rate limits in Node | approximate per-location Rate Limiting binding, Turnstile, and per-owner/project quotas |

Why inputs only: a static site cannot trust client-authored coordinates, descriptors or revisions. The database never holds
a scientific value, so there is nothing to forge; every client derives them from the stored inputs.

## 2. Scientific parity (reproduce with `node --test` in `web/` and `node ../wasm/parity/report.mjs`)

RDKit release 2026.09.1, commit `fece8caa860bdf6c9c82bdb9253f22a0cf87150c`, built with Emscripten from source
(`wasm/`; stock `@rdkit/rdkit` lacks embedding, MMFF and SDF V3000, so it could not be used).

Corpus: 396 cases (34 valid and 16 invalid SMILES x 5 seeds, curated and custom, minimised and not).

* Every discrete output is identical to the Python service: canonical SMILES, descriptors, atoms, bonds, embedding status,
  minimisation status, optimiser return code (including 4 non-converged cases), all 84 rejection codes, and the 12 sampled
  comparison-evidence documents.
* Final MMFF94s energies of converged cases: maximum difference 1.6e-7 kcal/mol.
* Coordinates: 279 of 312 cases agree to <= 1e-6 A; the maximum deviation is 0.62 A (butadiene, seed 61453).
* **Coordinates are not bit-identical, and cannot be.** The same RDKit release on native arm64 and native x86_64 differs in
  the same way (281 of 312 agree; same worst cases; same 0.62 A maximum), because floating-point evaluation order in the
  embedding differs by platform. WASM sits inside that spread. Consequently `coordinateRevision` hashes differ in those cases
  and the tests assert tolerance, not equality (tolerances are derived from the coordinate spread; see the test file).
* One deliberate difference: a seed below -1 (or non-integer) returns a clean `INVALID_SEED`; the Python service crashes on
  it with an unhandled RDKit invariant error.

## 3. Existing saved molecules

Ownership cannot be transferred automatically (the old identity is a cookie bound to the old hostname). Users bring their own
molecules with **My molecules → Import or export**: the page shows a read-only console snippet to run on the old site while signed in as
themselves; it copies their own collection (SMILES, name, seed, minimise) to the clipboard, which they paste into the Import box.
Every entry is re-validated by the browser RDKit engine, the same quotas apply (at most 25 per import and per owner, one import per hour),
and nothing is read from or written to the old database.

## 4. Free-plan limits and inactivity risks

See `CLOUDFLARE_EVALUATION.md` sections 1 and 2 (quotas, usage estimate, what happens on exhaustion) and 6 (comparison). In short:
100,000 Worker requests/day (about 20,000 visits), D1 500 MB / 5 M reads / 100 k writes a day, static assets unmetered; no inactivity pause
documented for Workers or D1. The one residual risk is request flooding spending the daily Worker quota, which switches **saving** off until
00:00 UTC while every scientific feature continues to work.

## 5. Deployment prerequisites (none has been done; each needs you)

1. Create a Cloudflare account on the Free plan. Confirm on the sign-up page that no payment card is requested (the documentation read does not say).
2. Run Wrangler without telemetry (`export DO_NOT_TRACK=1 WRANGLER_SEND_METRICS=false`; the project also sets `send_metrics: false`; verified against Cloudflare's published telemetry document). Wrangler is pinned to 4.177.0 in `worker/package.json` (`cd worker && npm ci`). `wrangler login` locally, then create the D1 database (`wrangler d1 create molecule`), put its id into `worker/wrangler.jsonc`, and apply
   `worker/schema.sql` (`wrangler d1 execute molecule --remote --file worker/schema.sql`).
3. Create a Turnstile widget (managed or invisible) for the final hostname. The page requests the action `molecule-session` and the Worker rejects any other. The site key is public; the secret key is not.
4. Set Worker secrets (never commit, never put in the build): `wrangler secret put SESSION_SECRET` (at least 32 bytes, e.g. `openssl rand -base64 48`; shorter keys make the API refuse every request) and
   `wrangler secret put TURNSTILE_SECRET`. Optionally `SESSION_SECRET_PREVIOUS` when rotating. If the site is served from a hostname other than the Worker's own, set `TURNSTILE_HOSTNAMES` (comma-separated).
5. Choose the hostname. `*.workers.dev` works with the `__Host-` cookie; the Turnstile widget must list the same hostname.
6. Build the static site with the public site key and deploy the Worker with its assets:
   `cd web && npm ci --ignore-scripts && cd ../worker && npm ci && cd .. && STORAGE_BACKEND=cloudflare TURNSTILE_SITE_KEY=<site key> node scripts/build-static.mjs && node scripts/check-dist.mjs && cd worker && npm run dry-run && npm run deploy`.
7. After deployment, verify what local tests cannot: real Turnstile (a failed challenge must refuse the save), cookie attributes in the browser dev tools,
   the Rate Limiting binding's observed behaviour, D1 usage and Worker CPU in the dashboard.
8. Optional fallback: `STORAGE_BACKEND=supabase` with the steps in `CLOUDFLARE_EVALUATION.md` section 6 and `supabase/migrations`.

## 6. Unsaved molecules, retention and limits

- **Unsaved molecules.** If saving fails for any reason (Worker or D1 unreachable, bot check not completed, quota or rate limit), the molecule that RDKit
  already built is kept in the browser tab (`sessionStorage`; inputs only, never coordinates), shown as *unsaved* with the reason, and can be compared with
  curated, saved and other unsaved molecules, renamed, deleted, or saved later with **SAVE NOW**. It survives a reload of the tab and is gone when the tab is closed.
  Nothing is described as saved unless the backend confirmed it. Up to 25 can be kept; beyond that the original save error is shown.
- **Retention policy.** Saved molecules are removed after **365 days without any activity** from the owning browser (saving, renaming, importing, or merely
  visiting once a month: the cookie is renewed and the last-seen time touched at most every 30 days). A daily cron removes at most 500 such owners per run and
  can never remove an owner with any signal newer than 365 days. Export from *My molecules* to keep a copy.
- **Limits per browser workspace:** 25 saved molecules; 5 new molecules per 10 minutes; 60 renames/re-saves/deletes per 10 minutes; one import (up to 25) per
  hour; SMILES up to 512 characters. **Project-wide:** 120 new molecules and 300 workspaces per hour, 200 MiB of input text. These are strict, transactional
  limits in D1. The per-IP Rate Limiting binding is separate: Cloudflare documents it as approximate and per location, so it is only a flood speed bump.
- **Supabase fallback differences.** Its bulk import is a sequence of single saves: not atomic, limited by the 5-per-10-minutes creation rule (a larger import
  is saved in part and the rest reported as not saved), and without the one-import-per-hour rule. It has no edit-rate limit or retention cron.
- **Licences.** `licenses/THIRD_PARTY_NOTICES.md` and the licence texts (RDKit BSD-3-Clause, Boost, zlib, Apache-2.0, 3Dmol.js, Kekule.js) are copied to
  `/licenses/` in the deployed site. Kekule's bundled Open Babel (GPL-2.0) and InChI builds are not used by the drawing editor and are not shipped.
