/* Typed words outlast a reload; in the iPhone app they outlast its closing too. */
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { keepUnsent, unsent } from "./unsent.js";

function shelf() {
  const held = new Map();
  return { held, getItem: (key) => held.get(key) ?? null, setItem: (key, value) => held.set(key, value) };
}

function open(app) {
  globalThis.window = { localStorage: shelf(), sessionStorage: shelf(), ...(app && { webkit: { messageHandlers: { jigsmithAI: {} } } }) };
  return globalThis.window;
}

afterEach(() => { delete globalThis.window; });

test("a browser keeps words for the tab and the app keeps them until sign-out", () => {
  const browser = open(false);
  keepUnsent("request a-1", "Make it blue");
  assert.equal(unsent("request a-1"), "Make it blue");
  assert.equal(browser.localStorage.held.size, 0);

  const phone = open(true);
  keepUnsent("request a-1", "Make it blue");
  assert.equal(unsent("request a-1"), "Make it blue");
  assert.equal(phone.sessionStorage.held.size, 0);
});

test("sent words are forgotten, and old ones make room", () => {
  open(true);
  keepUnsent("request a-1", "Make it blue");
  keepUnsent("request a-1", "");
  assert.equal(unsent("request a-1"), undefined);
  for (let i = 0; i < 25; i++) keepUnsent("answers " + i, { position: 0 });
  assert.equal(unsent("answers 4"), undefined);
  assert.deepEqual(unsent("answers 5"), { position: 0 });
});

test("refused or unreadable storage never stops the page", () => {
  const page = open(true);
  page.localStorage.held.set("jigsmith:unsent", "not json");
  assert.equal(unsent("request a-1"), undefined);
  Object.defineProperty(page, "localStorage", { get() { throw new Error("blocked"); } });
  keepUnsent("request a-1", "Make it blue");
  assert.equal(unsent("request a-1"), undefined);
});
