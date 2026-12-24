# Production deployment record

**Live URL:** https://molecule-studio.quillpenny.workers.dev
**Deployed:** 2026-12-24 from branch `free-hosting` (commit `7aa8a84` plus the deployment configuration in this document's commit).
**Stack:** Cloudflare Workers (Free) with static assets, one D1 database (`molecule`, region APAC), one Turnstile widget (managed, restricted to the hostname above).
Wrangler 4.177.0 with telemetry disabled. Nothing was created on Render, Fly.io, Railway, Netlify or Supabase for this deployment.

## Resources and configuration

| Item | Value |
|---|---|
| Worker | `molecule-studio`, daily cron `23 3 * * *` (accepted on the Free plan) |
| D1 | `molecule`, id in `worker/wrangler.jsonc`, schema from `worker/schema.sql` (7 tables, byte-counter triggers) |
| Rate Limiting binding | `IP_LIMITER`, 60 requests / 60 s (accepted on the account) |
| Secrets (Wrangler secrets, never in the repository or build) | `SESSION_SECRET` (48 random bytes), `TURNSTILE_SECRET`, `TURNSTILE_HOSTNAMES` |
| Public build input | Turnstile site key (public by design) in `dist/config.json` |

Redeploy: `STORAGE_BACKEND=cloudflare TURNSTILE_SITE_KEY=<site key> node scripts/build-static.mjs && node scripts/check-dist.mjs && cd worker && npm run deploy`.

## Production checks

Run against the live URL. "Human" means done by the owner in a normal browser, because Cloudflare's real bot check cannot be completed by
automation (the built-in automation browser received Turnstile error 600010 and the app correctly marked the molecule NOT SAVED).

| Check | Result |
|---|---|
| Homepage, static assets, both WASM modules, licence notices served | pass (HTTP 200, correct content types) |
| Security headers: CSP, HSTS, COOP, Referrer-Policy, Permissions-Policy, nosniff | present |
| RDKit WebAssembly loads; arbitrary molecule build (aspirin) with ETKDG, MMFF, descriptors, 3D | pass, no CSP violations |
| Comparison of an unsaved molecule with a curated one | pass |
| Bogus Turnstile token | refused by Cloudflare, HTTP 403 |
| Cross-origin POST | refused, HTTP 403 |
| Unauthenticated list / single record | 200 empty list / 404 |
| Real Turnstile success, identity cookie, save to D1 | pass (human); rows verified in D1 |
| Save, rename, compare, export, import, delete | pass (human) |
| Owner isolation (private window sees an empty workspace) | pass (human) |
| Mobile browser | pass (human) |
| Save when the bot check fails: molecule kept as unsaved, not reported as saved | pass (observed live) |
| Cron trigger registered | pass (`schedule: 23 3 * * *` reported by deploy); the first run has not happened yet |

Not exercised in production, on purpose: D1 quota exhaustion and the per-owner and project-wide limits (they are covered by the local
Worker tests; hammering the live site to hit them would be artificial traffic), and the Rate Limiting binding's real behaviour.

## Free-plan usage (24 hours after deployment, testing included)

D1 `molecule`: 23 read queries, 84 rows read, 43 rows written, 69.6 kB (limits: 5 M reads and 100 k writes per day, 500 MB).
Worker request and CPU figures are shown in the Cloudflare dashboard only; they were not available to the deployment tooling.
No payment method was added by the deployment steps; the account's billing page has to be checked by its owner.
