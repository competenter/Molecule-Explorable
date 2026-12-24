// Loads Cloudflare Turnstile on demand and returns a fresh single-use token. Nothing is loaded from Cloudflare until a
// private workspace has to be created (first save or import); drawing, building and comparing never touch it.
import { ScienceError } from "./engine.mjs";

const SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
const loading = new WeakMap(); // one script load per window

function loadScript(doc, win) {
  if (win.turnstile) return Promise.resolve(win.turnstile);
  if (!loading.has(win)) {
    loading.set(win, new Promise((resolve, reject) => {
      const el = doc.createElement("script"); el.src = SCRIPT; el.async = true; el.defer = true;
      el.onload = () => (win.turnstile ? resolve(win.turnstile) : reject(new Error("turnstile missing")));
      el.onerror = () => reject(new Error("turnstile script blocked or offline"));
      doc.head.append(el);
    }).catch((error) => { loading.delete(win); throw error; }));
  }
  return loading.get(win);
}

export function createTurnstileTokenProvider({ siteKey, doc = globalThis.document, win = globalThis, timeoutMs = 60_000 } = {}) {
  if (!siteKey) return undefined;
  return async function getTurnstileToken() {
    const unavailable = (why) => new ScienceError("CHALLENGE_UNAVAILABLE", `Not saved: the bot check could not be completed (${why}). Check your connection and try again.`, "identity", { httpStatus: 503 });
    let api;
    try { api = await loadScript(doc, win); } catch { throw unavailable("could not load"); }
    const host = doc.createElement("div");
    host.setAttribute("role", "dialog"); host.setAttribute("aria-label", "Security check");
    host.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:2147483647";
    doc.body.append(host);
    try {
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(unavailable("timed out")), timeoutMs);
        const done = (fn, value) => { clearTimeout(timer); fn(value); };
        api.render(host, {
          sitekey: siteKey, action: "molecule-session", appearance: "interaction-only", theme: "light", retry: "auto",
          callback: (token) => done(resolve, token),
          "error-callback": () => done(reject, unavailable("challenge error")),
          "timeout-callback": () => done(reject, unavailable("challenge expired")),
        });
      });
    } finally { try { api.remove?.(host); } catch { /* ignore */ } host.remove(); }
  };
}
