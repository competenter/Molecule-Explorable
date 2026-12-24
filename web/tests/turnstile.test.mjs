import assert from "node:assert/strict";
import test from "node:test";
import { createTurnstileTokenProvider } from "../src/science/turnstile.mjs";

function fakeBrowser({ scriptFails = false, behaviour = "success" } = {}) {
  const appended = []; const win = {};
  const doc = {
    head: { append(el) { appended.push(el); queueMicrotask(() => { if (scriptFails) el.onerror(); else { win.turnstile = { render: (host, opts) => { appended.push({ rendered: opts }); if (behaviour === "success") opts.callback("tok-123"); else if (behaviour === "error") opts["error-callback"](); else if (behaviour === "expired") opts["timeout-callback"](); }, remove() {} }; el.onload(); } }); } },
    body: { append(el) { appended.push({ host: el }); } },
    createElement: () => ({ style: {}, setAttribute() {}, remove() {} }),
  };
  return { doc, win, appended };
}

test("no site key means no provider (saving then reports that the bot check is not configured)", () => assert.equal(createTurnstileTokenProvider({ siteKey: "" }), undefined));

test("a token is produced only on demand and the widget is created with the public site key", async () => {
  const b = fakeBrowser();
  const get = createTurnstileTokenProvider({ siteKey: "SITE", doc: b.doc, win: b.win });
  assert.equal(b.appended.length, 0, "nothing is loaded until a token is requested");
  assert.equal(await get(), "tok-123");
  assert.equal(b.appended.find((a) => a.rendered).rendered.sitekey, "SITE");
});

test("script blocked, challenge error and expiry all surface as CHALLENGE_UNAVAILABLE with a 'Not saved' message", async () => {
  for (const opts of [{ scriptFails: true }, { behaviour: "error" }, { behaviour: "expired" }]) {
    const b = fakeBrowser(opts);
    await assert.rejects(createTurnstileTokenProvider({ siteKey: "S", doc: b.doc, win: b.win })(), (e) => e.code === "CHALLENGE_UNAVAILABLE" && /^Not saved/.test(e.message));
  }
});
