# Cloudflare (Workers + static assets + D1) versus Supabase Free

Evaluated on 2026-12-24 against the official documentation pages named below (each was read directly; "Last updated" dates
are those shown on the pages). Nothing here was deployed, no account was created and no production data was read. The
Worker lives in `worker/` and is integrated into the application (see section 8).

## 1. Verified limits (Free plans)

| Item | Limit | Source page |
|---|---|---|
| Workers Free requests | **100,000 per day**, resets 00:00 UTC; beyond it Error 1027 (route fail-open or fail-closed) | workers/platform/limits |
| Workers Free CPU | **10 ms per invocation**; time waiting on D1/fetch does **not** count | workers/platform/limits |
| Workers Free subrequests | 50 per request (1,000 to internal services such as D1) | same |
| Worker size / static files | 64 MiB uncompressed; 20,000 files per version; 25 MiB per file | same |
| Static asset requests | **free and unlimited**, on Workers and on Pages; only requests that invoke the Worker are metered | workers/static-assets/billing-and-limitations, pages/functions/pricing |
| `run_worker_first` caveat | requests matching the patterns always invoke the Worker; once the free daily limit is exceeded they receive **429** instead of falling back to assets. Other paths keep serving assets | workers/static-assets/billing-and-limitations |
| D1 Free storage | **500 MB per database**, 5 GB per account, 10 databases | d1/platform/limits |
| D1 Free queries | **5,000,000 rows read/day, 100,000 rows written/day**; row size and column count do not change the count; indexes reduce rows read | d1/platform/pricing |
| D1 quota exhausted | queries return errors until the daily reset; storage exhausted means no inserts/DDL until data is deleted. Upgrading removes the limits, nothing is charged automatically | d1 pricing FAQ |
| D1 per-invocation | 1,000 queries per Worker invocation on Free; a `batch()` counts as one; 100 bound parameters; 2 MB row | d1/platform/limits |
| D1 recovery | Time Travel point-in-time restore, 7 days on Free | d1/platform/limits |
| Rate Limiting API (Workers binding) | counts are **approximate and per Cloudflare location**; "requests can exceed the configured limit"; period must be 10 or 60 s; for a strict global limit the documentation points to Durable Objects. The page states no plan restriction | workers/runtime-apis/bindings/rate-limit |
| Durable Objects Free | only SQLite-backed; 100,000 requests/day, 13,000 GB-s/day; if the account's daily D1/DO row quota is exhausted, SQLite DOs cannot start | durable-objects/platform/pricing |
| Turnstile Free | free, **unlimited challenges**, 20 widgets, 10 hostnames per widget, 7-day analytics, not available in mainland China, no standalone Cloudflare plan needed | turnstile/plans |
| Pages Free builds | 500 builds/month, one at a time (Pages Functions are billed as Workers) | pages/platform/limits |
| Spending controls | Workers Free has fixed quotas; a "spending limit" exists for paid usage | workers/platform/pricing |

Not verifiable from documentation alone, so stated as open items rather than assumed: (a) whether the account sign-up flow asks
for a payment card (the pages above describe the Free plan as the default and describe upgrading as an explicit step, but none
states the sign-up requirement; check this on the sign-up page before relying on it); (b) that the Rate Limiting binding is usable
on the Free plan in production (documented without a plan restriction; only tested here in the local runtime).

Supabase Free, for comparison (supabase.com/pricing and the production checklist, read the same day): unlimited API requests, 50,000
MAU, 500 MB database, 5 GB egress, "paused after 1 week of inactivity", and the production checklist says low activity over a
7-day period is what triggers pausing. Genuine usage may prevent a pause but the documentation does not promise it, so the
paused state must be treated as possible. No keep-alive traffic is recommended or implemented.

## 2. Molecule's actual usage against those quotas

Molecule's heavy work (RDKit, drawing, 3D) runs in the browser, so the only metered traffic is the persistence API. Static
files, the 4.4 MB WebAssembly module and the editor bundle are unmetered static assets.

Per-operation D1 cost, measured on a local disposable D1 holding 2,000 owners and 20,000 molecules (`node worker/test/row-cost.mjs`):

| Operation | Worker requests | rows read | rows written |
|---|---|---|---|
| first visit: create anonymous workspace | 1 | 2 | 3 |
| page load: list saved molecules (10 saved) | 1 | 11 | 0 |
| save (new) | 1 | ~28 (26 quota checks + read-back) | 3 (row, index entry, byte counter) |
| rename / delete | 1 | 2 | 2 |

Assume a visit makes 5 Worker requests (one session, one list, a few saves). Then:

* **Worker requests are the binding quota**: 100,000 / 5 = about **20,000 visits per day**. D1 reads at ~40 per visit
  reach about 0.8 million of 5 million. D1 writes are bounded by design, not by traffic: the project-wide creation cap
  (120 per hour) and workspace cap (300 per hour) allow at most about 2,880 saves and 7,200 workspaces a day, roughly 30,000
  of the 100,000 rows. CPU: the Worker does a JSON parse, one HMAC (Web Crypto) and awaits D1, far below 10 ms of CPU. Local
  Miniflare does not report workerd CPU time, so this is an estimate, not a measurement; verify with the dashboard's CPU metric after deployment.
* **Storage**: a saved record is at most 4,176 bytes of text and typically about 100. The enforced ceiling is 200 MiB of input text
  for the whole project, below the 500 MB database limit. 25 records per workspace.
* **What exhausting the free quota does**: Worker requests beyond 100,000/day get 429 on `/api/*` only (assets and in-browser
  chemistry keep working); D1 errors after 5 M reads or 100 k writes are reported by the Worker as `STORAGE_UNAVAILABLE`
  and clear at 00:00 UTC. Nothing is billed.
* **The honest weakness**: anyone can send requests to `/api/*`. The Rate Limiting binding runs inside the Worker, so a rejected
  request is already a metered invocation. A flood from many locations can therefore use up the day's 100,000 requests and
  switch saving off until 00:00 UTC. Mitigations that cost nothing: Turnstile before any write path exists, per-location
  rate limiting, short-circuit 401 for requests without a valid cookie before touching D1. Zone-level WAF rate-limiting rules
  would stop floods before the Worker, but they need a Cloudflare zone (a domain the owner controls), which is not free.
  Supabase Free has an equivalent exposure (anonymous sign-ups limited per IP, one CAPTCHA toggle), and its pause lasts until a human resumes the project.

## 3. Architecture B

```
Browser ── Workers Static Assets (HTML, modules, vendor, RDKit .wasm: free, unlimited)   ── in-browser chemistry (unchanged)
   │
   └─ /api/*  (run_worker_first)  Worker
        ├─ Rate Limiting binding (approximate, per location)           speed bump only
        ├─ Turnstile siteverify, only when creating a workspace        bot gate
        ├─ HttpOnly __Host- cookie, HMAC-SHA256 via Web Crypto         signing key = Worker secret, never in the browser
        └─ D1: owners, molecules, stats                                atomic conditional INSERT enforces every quota
```

* **Hosting choice.** Use Workers with Static Assets rather than Pages Functions: both serve assets free, but the Cloudflare
  migration guide lists Durable Objects among the features available on Workers and not on Pages, and Workers gets the Rate Limiting
  binding documentation. Pages would work for assets plus D1.
* **Durable Objects are not needed.** Strictness is required for quotas, and D1 provides it: the quota checks and the insert are
  one SQL statement under D1's single-writer execution (tested with 12 concurrent creations admitting exactly 5). A strict
  per-IP global limit is the only thing a Durable Object would add; DOs are available on Free (SQLite-backed, 100,000 requests/day
  of their own, and they share the daily row quota), but they would add Worker→DO requests per API call and a second failure mode for a
  marginal benefit. Per-IP limits remain approximate, per location. This must not be described as a strict global limit.
* **Secrets**: `SESSION_SECRET` (optional `SESSION_SECRET_PREVIOUS` for rotation) and `TURNSTILE_SECRET` are Worker secrets. The
  browser receives only the Turnstile site key (public) and an opaque cookie. D1 is reachable only through the Worker binding; there is no
  database credential to leak.
* **Identity**: anonymous owner id = 128 random bits; cookie `v1.<owner>.<expiry>.<HMAC>`, `Secure; HttpOnly; SameSite=Strict`,
  `__Host-` prefix (no Domain), 400 days, refreshed when under 30 days remain. State-changing requests also require the
  same-origin `Origin` and an `x-molecule-request: 1` header.
* **Trust model unchanged**: the database stores inputs only; every client recomputes records with the WebAssembly engine.

## 4. Worker test results (`cd worker && npm install && npm test`)

Runs the real Worker in workerd through Miniflare 4.20260730.0 against an in-memory disposable D1 database. 10 of 10 pass:
Turnstile gate and cookie attributes; save, retrieve, list, rename, delete round trip including byte-counter return to zero;
ownership isolation between two owners (same molecule id independent); tampered, expired, foreign-key and malformed cookies
rejected and key rotation accepted; CSRF refusals; server-side input validation; quota atomicity (a burst of 12 concurrent
creations admits exactly 5; 25-record limit; updates at quota allowed); project-wide hourly and workspace ceilings; D1 CHECK
constraints reject bad rows independently of the Worker; Rate Limiting binding denies with 429. Not covered, because local
tests cannot cover them: real Turnstile, real per-location rate-limit behaviour, production D1 latency and CPU accounting.

## 5. Moving existing saved molecules (design only; production was not touched)

Facts from the repository: the legacy table `custom_molecules` is keyed by an opaque `owner_id` derived from a signed
cookie that the browser stores for the old origin (the Render hostname). A new hostname cannot read that cookie, and the old
application is deliberately not modified, so no mechanism can prove to the new system that a visitor owns a given legacy
`owner_id`. Automatic ownership-preserving migration is therefore not possible; the choice is between archiving and user-driven recovery.

Recommended strategy, in order:

1. **Leave everything in place.** Do not delete or alter `custom_molecules` or the Render service. Existing users keep working there.
2. **Recovery path owned by users (no private data moves):** add an "Import" box to the new app: paste a list of SMILES (one per line,
   optional name). Users copy these from the old site, where "My molecules" already shows names and canonical SMILES. The import uses the
   normal create path, so quotas and validation apply. This preserves ownership by construction.
3. **Optional operator export, only with your explicit approval:** a read-only query (a read-only database role, never the
   service key) that writes `owner_hash, molecule_id, display name, canonical SMILES, seed, minimize` to an encrypted local file that is
   never committed or published. It exists to answer support requests ("I lost my molecules") by hand, not for bulk import under an
   invented identity. Counts of records and owners are unknown because production was not queried.
4. If bulk import is later wanted anyway, import rows under a dormant `legacy_owner` column with no cookie able to reach them;
   they remain private (no read endpoint exists) until a claim mechanism that you approve exists.

Supabase approach A has the same ownership limit; its only advantage is that legacy rows already sit in the same PostgreSQL project.

## 6. Comparison

| | A. Netlify or Cloudflare Pages + Supabase Free | B. Cloudflare Workers assets + Worker + D1 |
|---|---|---|
| Cost / card | $0; Supabase Free documents no card; Netlify Free documents no card | $0; Free plan is the default; sign-up card requirement not stated in the pages read (verify) |
| Availability | project **can pause** after ~7 days of low activity; manual resume; first visitor after a quiet spell finds saving off. Netlify's 300-credit hard cap can also pause the site (Cloudflare Pages as host removes that) | no inactivity pause for Workers, assets or D1 in the documentation read. Daily quotas reset by themselves at 00:00 UTC |
| Failure mode | a human must resume the project | self-healing; worst case saving off until midnight UTC |
| Auth | Supabase anonymous user, JWT kept in `localStorage` (readable by any script on the page) | HttpOnly cookie not readable by scripts; signing key only in the Worker |
| Persistence integrity | Postgres RLS + SECURITY DEFINER functions, advisory locks | one atomic conditional SQL statement per write plus CHECK constraints |
| Rate limiting | Supabase anonymous sign-in per-IP limit; creation limits in SQL | approximate per-location IP limit, Turnstile, creation limits in SQL |
| Abuse residue | sign-up flooding | request flooding can spend the 100,000-request day |
| Browser config | needs Supabase URL + publishable key; CSP allows a third-party origin | only a Turnstile site key; CSP `connect-src 'self'` |
| Existing code | **done and tested** | Worker and tests done; the browser store, Turnstile widget and import box were added afterwards (section 8) |
| Migration effort | none (already built) | small: roughly one more day of work on the front end, plus the deployment steps in section 7 |

## 7. Recommendation

Adopt **B** as the permanent architecture, keep **A** as the already-working fallback until B is wired and deployed. Reasoning: the
requirements are "remain available without us paying" and "no cold-starting server". A's only availability risk is a pause that requires a
person to notice an email and click Resume; B has no inactivity pause and its quota failures heal themselves. B also removes a third-party origin
and the script-readable token. B's costs are a hard 100,000-requests-per-day ceiling that a determined flood can consume (saving only; the
studio keeps working), and a few days of Cloudflare-specific operations. At about 20,000 visits per day of headroom this is ample for a school/Explorables project.

Remaining blockers and decisions (all need you):

* Confirm on Cloudflare's sign-up page that no payment card is required.
* Create the account, the D1 database, the Turnstile widget and the three secrets; deploy with `wrangler deploy` (no code here does that).
* Decide whether to accept the request-flood residue in section 2, and whether you want the optional operator export in section 5.
* Wire the browser: a `worker-store.mjs` implementing the same interface as `supabase-store.mjs` (list/get/save/rename/remove) over `/api/user-molecules`, the Turnstile widget before the first save, and the import box. Not done, per instructions not to replace the working implementation yet.

## 8. Integration status (added after the evaluation)

The Worker in `worker/` was wired into the application. Cloudflare is the default storage backend and Supabase
stays selectable (`STORAGE_BACKEND=supabase` at build time). Both adapters implement one contract
(`web/src/science/store-contract.mjs`); application logic (validation, quotas' error mapping, import, export, recomputation)
exists once in `web/src/science/local-api.mjs`. The Worker gained an atomic bulk-import endpoint (one import per owner per hour,
25 molecules per owner, project-wide hourly ceiling) built on a claim row plus conditional insert in one D1 batch.
See `FEATURE_PARITY.md` section 0 for the verified/unverified matrix and `README.md` for deployment prerequisites.

### Hardening added before deployment

- **Unsaved molecules.** A molecule whose save fails (outage, bot check not completed, quota) is kept in the tab (`sessionStorage`, inputs only), clearly
  marked unsaved with the reason, comparable with saved and other unsaved molecules, and can be saved later. Nothing is reported as saved unless the
  backend confirmed it.
- **Retention.** A daily cron (`23 3 * * *`) deletes an owner, with their molecules, only when *every* activity signal is older than 365 days: creation,
  monthly cookie renewal (`owner_activity`), newest molecule edit, last import, last edit-limiter window. A returning browser with a cleaned-up identity
  gets an empty workspace again (its signed cookie is still valid, so the owner row is recreated on the next save).
- **Limits.** SMILES at most 512 characters (the 32-heavy-atom limit is far below that); 60 renames/re-saves/deletes per owner per 10 minutes, counted in
  one atomic upsert; edits may not push the project past its byte ceiling.
- **Turnstile.** The Worker requires `success`, the action `molecule-session`, a hostname that is this site (override with `TURNSTILE_HOSTNAMES`), a
  challenge timestamp under five minutes old, and remembers the hash of every accepted token for an hour. Cloudflare rejects expired and already redeemed
  tokens (`timeout-or-duplicate`); that is also covered by the stub used in tests, and **not** verified against the real service.
- **Secrets.** `SESSION_SECRET` must be at least 32 bytes or every API call fails closed with `SERVER_MISCONFIGURED`; a shorter `SESSION_SECRET_PREVIOUS` is ignored.
- **Supabase fallback import.** It has no bulk-import function: the import is a sequence of single saves. It is therefore **not atomic**, is bound by the
  5-creations-per-10-minutes limit (a larger import is partly saved and the rest is reported as not saved) and has no one-import-per-hour rule.
  The Cloudflare Worker's import is a single transaction.
