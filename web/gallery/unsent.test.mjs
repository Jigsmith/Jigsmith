/* Typed words outlast a reload; in the iPhone app they outlast its closing too. */
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";

// Each page load starts the module afresh.
let loads = 0;
let keepUnsent, unsent;

function shelf() {
  const held = new Map();
  return { held, getItem: (key) => held.get(key) ?? null, setItem: (key, value) => held.set(key, value) };
}

async function load(login = "iris") {
  globalThis.document = { documentElement: { dataset: { pictureSession: login } } };
  ({ keepUnsent, unsent } = await import("./unsent.js?" + ++loads));
}

async function open(app) {
  await load();
  globalThis.window = { localStorage: shelf(), sessionStorage: shelf(), ...(app && { webkit: { messageHandlers: { jigsmithAI: {} } } }) };
  return globalThis.window;
}

afterEach(() => { delete globalThis.window; delete globalThis.document; });

test("a browser keeps words for the tab and the app keeps them until sign-out", async () => {
  const browser = await open(false);
  keepUnsent("request a-1", "Make it blue");
  assert.equal(unsent("request a-1"), "Make it blue");
  assert.equal(browser.localStorage.held.size, 0);

  const phone = await open(true);
  keepUnsent("request a-1", "Make it blue");
  assert.equal(unsent("request a-1"), "Make it blue");
  assert.equal(phone.sessionStorage.held.size, 0);
});

test("sent words are forgotten, and old ones make room", async () => {
  await open(true);
  keepUnsent("request a-1", "Make it blue");
  keepUnsent("request a-1", "");
  assert.equal(unsent("request a-1"), undefined);
  for (let i = 0; i < 25; i++) keepUnsent("answers " + i, { position: 0 });
  assert.equal(unsent("answers 4"), undefined);
  assert.deepEqual(unsent("answers 5"), { position: 0 });
});

test("refused or unreadable storage never stops the page", async () => {
  const page = await open(true);
  page.localStorage.held.set("jigsmith:unsent", "not json");
  assert.equal(unsent("request a-1"), undefined);
  Object.defineProperty(page, "localStorage", { get() { throw new Error("blocked"); } });
  keepUnsent("request a-1", "Make it blue");
  assert.equal(unsent("request a-1"), undefined);
});

test("the next login in the same tab does not find the last one's words", async () => {
  await open(false);
  keepUnsent("brief", ["Payroll", "Confidential"]);
  await load("iris");
  assert.deepEqual(unsent("brief"), ["Payroll", "Confidential"]);
  await load("bob");
  assert.equal(unsent("brief"), undefined);
  keepUnsent("request a-1", "Mine");
  await load("iris");
  assert.equal(unsent("brief"), undefined);
});
