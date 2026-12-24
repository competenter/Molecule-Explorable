// Wires the page to the in-browser chemistry service and the configured cloud store. `apiFetch` is a fetch-compatible
// function for the application's /api/v1/... calls; no MOLECULE server answers them any more.
//
// /config.json (public values only, written at build time):
//   { "storage": "cloudflare" | "supabase",          default "cloudflare"
//     "turnstileSiteKey": "...",                      cloudflare: public Turnstile site key
//     "supabaseUrl": "...", "supabasePublishableKey": "..." }   supabase: public project URL and publishable key
import { createWorkerScience } from "./science-client.mjs";
import { createSupabaseStore } from "./supabase-store.mjs";
import { createWorkerStore } from "./worker-store.mjs";
import { createTurnstileTokenProvider } from "./turnstile.mjs";
import { createLocalApi } from "./local-api.mjs";

let apiPromise;

async function loadConfig() {
  try {
    const response = await globalThis.fetch("/config.json", { cache: "no-store" });
    if (response.ok) return await response.json();
  } catch { /* fall through: cloud storage stays unconfigured */ }
  return {};
}

export function createStore(config) {
  if (config.storage === "supabase") return createSupabaseStore({ url: config.supabaseUrl, publishableKey: config.supabasePublishableKey });
  const getTurnstileToken = createTurnstileTokenProvider({ siteKey: config.turnstileSiteKey });
  return createWorkerStore({ getTurnstileToken });
}

function api() {
  apiPromise ??= (async () => createLocalApi({ science: createWorkerScience(), store: createStore(await loadConfig()) }))();
  return apiPromise;
}

export const apiFetch = async (input, init) => (await api())(input, init);
