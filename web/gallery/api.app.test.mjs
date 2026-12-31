/* The iPhone app asks once before anything reaches an AI provider. The page puts
 * the question to it (WebLibrary.swift) and sends only after a yes. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { loadPageScript } from "./testdom.mjs";
import { msg } from "./messages.js";

const API_JS = fileURLToPath(new URL("../../internal/api/assets/gallery/api.js", import.meta.url));

function page(webkit) {
  const sent = [];
  const fetch = async (path) => { sent.push(path); return { ok: true, status: 200 }; };
  const { window } = loadPageScript([API_JS], { TOKEN: "", READ_ONLY: false, STATE_WRITABLE: true, DOMException, msg, Response, fetch, webkit },
    {}, { cookie: "", querySelector: () => null });
  return { sent, apiFetch: window.apiFetch };
}

function app(answer) {
  const asked = [];
  return { asked, messageHandlers: { jigsmithAI: { postMessage: async (body) => { asked.push(body); return answer; } } } };
}

const aiRequests = [
  "/api/agent/sessions/s-1/prompt",
  "/api/agent/sessions/s-1/prompt?artifact=a-1&private=false",
  "/api/agent/sessions/s-1/interactions/q-1",
  "/api/artifacts/a-1/widget/generate",
  "/api/artifacts/a-1/home-widget/generate",
  "/api/artifacts/a-1/themes/update",
];

test("the app is asked before a model reads anything", async () => {
  for (const path of aiRequests) {
    const webkit = app(true);
    const { sent, apiFetch } = page(webkit);
    assert.equal((await apiFetch(path, { method: "POST" })).ok, true);
    assert.equal(webkit.asked.length, 1, path);
    assert.deepEqual(sent, [path]);
  }
});

test("a no in the app keeps the request on the phone", async () => {
  for (const path of aiRequests) {
    const { sent, apiFetch } = page(app(false));
    const response = await apiFetch(path, { method: "POST" });
    assert.equal(response.ok, false);
    assert.equal((await response.json()).error, msg("gallery.aiNotAllowed"));
    assert.deepEqual(sent, [], path);
  }
});

test("other requests, and other browsers, are not held up", async () => {
  const webkit = app(false);
  const { sent, apiFetch } = page(webkit);
  await apiFetch("/api/agent/sessions/s-1/interactions/q-1");
  await apiFetch("/api/artifacts/a-1", { method: "PATCH" });
  await apiFetch("/api/agent/sessions/s-1/abort", { method: "POST" });
  assert.equal(webkit.asked.length, 0);
  assert.equal(sent.length, 3);

  const safari = page(undefined);
  await safari.apiFetch(aiRequests[0], { method: "POST" });
  assert.equal(safari.sent.length, 1);
});
