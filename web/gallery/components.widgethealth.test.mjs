import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { loadPageScript } from "./testdom.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const COMPONENTS_JS = path.join(here, "../../internal/api/assets/gallery/components.js");

function loadWidgetHealth(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const observers = new Map();
  class IntersectionObserver {
    constructor(callback) { this.callback = callback; }
    observe(frame) { this.frame = frame; observers.set(frame, this); }
    disconnect() { observers.delete(this.frame); }
  }
  const page = loadPageScript([], { CustomEvent, IntersectionObserver });
  const cards = [];
  const results = page.byId("gallery-results");
  page.document.readyState = "complete";
  results.querySelectorAll = (selector) =>
    selector === ".card-widget-frame" ? cards.map((card) => card.frame) : [];
  page.document.querySelectorAll = results.querySelectorAll;
  vm.runInContext(readFileSync(COMPONENTS_JS, "utf8"), page.context, { filename: COMPONENTS_JS });

  function addCard() {
    const root = page.byId(`card-${cards.length}`);
    const well = page.byId(`well-${cards.length}`);
    const frame = page.byId(`frame-${cards.length}`);
    frame.contentWindow = {};
    frame.closest = (selector) => selector === ".card-widget" ? well : null;
    root.querySelectorAll = (selector) => selector === ".card-widget-frame" ? [frame] : [];
    const card = { root, frame, failed: () => well.classList.contains("widget-failed") };
    cards.push(card);
    return card;
  }

  // htmx 4 processes each inserted root. The swap event instead targets the
  // surviving request source, or the first inserted card after outerHTML.
  async function swap(batch, source = batch[0].root) {
    for (const card of batch) {
      await page.document.dispatchEvent({ type: "htmx:after:process", target: card.root });
    }
    await page.document.dispatchEvent({ type: "htmx:after:swap", target: source });
  }

  return {
    ...page, results, addCard, swap,
    pendingObservations: () => observers.size,
    intersectionCallback: (card) => observers.get(card.frame)?.callback,
    reveal(card) {
      observers.get(card.frame)?.callback([{ target: card.frame, isIntersecting: true }]);
    },
    tick: (milliseconds) => t.mock.timers.tick(milliseconds)
  };
}

test("a slow picture lookup cannot hold back the other visible frames", async (t) => {
  const page = loadWidgetHealth(t);
  page.window.CSSScopeRule = class {};
  page.context.CSS = { supports: () => true };
  page.context.innerHeight = 800;
  const mounted = [];
  const templates = ["slow", "fast", "static"].map((name) => {
    const well = page.byId(name);
    if (name !== "static") well.dataset.pictureKey = name;
    well.getBoundingClientRect = () => ({ top: 20, bottom: 152 });
    return {
      parentNode: well, content: { firstElementChild: { name } }, isConnected: true,
      replaceWith() { this.isConnected = false; mounted.push(name); },
    };
  });
  page.document.querySelectorAll = () => templates;
  const slow = Promise.withResolvers();
  const detail = Promise.resolve({
    preparePreview(frame) { return frame.name === "slow" ? slow.promise : Promise.resolve(); },
  });
  await page.document.dispatchEvent({ type: "jigsmith:gallery-parsed", detail });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(mounted, ["static", "fast"]);
  page.tick(240);
  assert.deepEqual(mounted, ["static", "fast", "slow"]);
  slow.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(mounted.length, 3, "a late picture cannot mount its frame twice");
});

test("every appended widget falls back after silence without disturbing a ready widget", async (t) => {
  const page = loadWidgetHealth(t);
  const existing = page.addCard();
  await page.swap([existing]);
  page.reveal(existing);
  await page.postFromFrame({ __avWidget: true, status: "ready" }, existing.frame.contentWindow);

  const appended = Array.from({ length: 24 }, () => page.addCard());
  await page.swap(appended);
  appended.forEach(page.reveal);
  page.tick(5999);
  assert.ok(appended.every((card) => !card.failed()));
  page.tick(1);

  assert.equal(appended.filter((card) => card.failed()).length, 24,
    "the first card's swap event must not leave the rest of its batch unwatched");
  assert.equal(existing.failed(), false, "paging must not restart a ready widget's deadline");
});

test('a failed preview reports both silence and explicit errors without blocking late recovery', async (t) => {
  const page = loadWidgetHealth(t);
  const cards = [page.addCard(), page.addCard()];
  await page.swap(cards);
  const failed = [];
  for (const card of cards) {
    card.frame.addEventListener('jigsmith:widget-failed', () => failed.push(card));
    page.reveal(card);
  }
  await page.postFromFrame({ __avWidget: true, status: 'error' }, cards[0].frame.contentWindow);
  assert.deepEqual(failed, [cards[0]]);
  page.tick(6000);
  assert.deepEqual(failed, cards);
  await page.postFromFrame({ __avWidget: true, status: 'ready' }, cards[1].frame.contentWindow);
  assert.equal(cards[1].failed(), false);
});

test('protected widget health belongs to the opaque inner frame, not its trusted wrapper', async (t) => {
  const page = loadWidgetHealth(t);
  const card = page.addCard();
  const inner = {};
  card.frame.dataset.widgetWrapper = '';
  card.frame.contentDocument = { querySelector: () => ({ contentWindow: inner }) };
  await page.swap([card]);
  page.reveal(card);
  await page.postFromFrame({ __avWidget: true, status: 'ready' }, card.frame.contentWindow);
  page.tick(6000);
  assert.equal(card.failed(), true, 'wrapper messages cannot vouch for the guest');
  await page.postFromFrame({ __avWidget: true, status: 'ready' }, inner);
  assert.equal(card.failed(), false);
});

test("reprocessing a gallery preserves deadlines and waits for offscreen widgets", async (t) => {
  const page = loadWidgetHealth(t);
  const visible = page.addCard();
  const offscreen = page.addCard();
  await page.swap([visible, offscreen]);
  page.intersectionCallback(offscreen)([{ target: offscreen.frame, isIntersecting: false }]);
  page.reveal(visible);
  page.tick(3000);
  await page.document.dispatchEvent({ type: "htmx:after:process", target: page.results });
  page.tick(3000);

  assert.equal(visible.failed(), true, "reprocessing must not postpone a running deadline");
  assert.equal(offscreen.failed(), false, "an offscreen widget has not had a chance to answer");
  page.reveal(offscreen);
  page.tick(5999);
  assert.equal(offscreen.failed(), false);
  page.tick(1);
  assert.equal(offscreen.failed(), true);
});

test("search results get health watchers when the swap event targets the search form", async (t) => {
  const page = loadWidgetHealth(t);
  const results = Array.from({ length: 3 }, () => page.addCard());
  await page.swap(results, page.byId("search-form"));
  results.forEach(page.reveal);
  page.tick(6000);

  assert.ok(results.every((card) => card.failed()),
    "the request source need not contain any of the new widget frames");
});

test("a widget ready before becoming visible never starts a later failure deadline", async (t) => {
  const page = loadWidgetHealth(t);
  const card = page.addCard();
  await page.swap([card]);
  const queuedIntersection = page.intersectionCallback(card);
  await page.postFromFrame({ __avWidget: true, status: "ready" }, card.frame.contentWindow);

  assert.equal(page.pendingObservations(), 0);
  queuedIntersection([{ target: card.frame, isIntersecting: true }]);
  page.tick(6000);
  assert.equal(card.failed(), false);
});

test("a ready report before frame initialization survives later htmx processing", async (t) => {
  const page = loadWidgetHealth(t);
  const card = page.addCard();
  await page.postFromFrame({ __avWidget: true, status: "ready" }, card.frame.contentWindow);
  await page.swap([card]);
  page.reveal(card);
  page.tick(6000);

  assert.equal(card.failed(), false);
  assert.equal(page.pendingObservations(), 0);
});

test("unloading cancels health work and remounting starts one fresh watcher", async (t) => {
  const page = loadWidgetHealth(t);
  const card = page.addCard();
  await page.swap([card]);
  page.reveal(card);
  page.tick(3000);
  await card.frame.dispatchEvent({ type: "jigsmith:widget-dispose" });
  page.tick(6000);

  assert.equal(card.failed(), false);
  assert.equal(card.frame.dataset.widgetWatched, undefined);
  assert.equal(card.frame.listenerCount("__avresolved"), 0);
  assert.equal(card.frame.listenerCount("jigsmith:widget-dispose"), 0);
  assert.equal(page.pendingObservations(), 0);
  await page.document.dispatchEvent({ type: "jigsmith:widget-mounted", target: card.frame });
  assert.equal(card.frame.listenerCount("__avresolved"), 1);
  page.reveal(card);
  page.tick(6000);
  assert.equal(card.failed(), true);
});

test("a reused frame waits for its current document to draw", async (t) => {
  const page = loadWidgetHealth(t);
  const card = page.addCard();
  const ready = () => card.frame.classList.contains("widget-ready");
  const previous = card.frame.contentWindow;
  await page.swap([card]);
  assert.equal(ready(), false);
  await page.postFromFrame({ __avWidget: true, status: "ready" }, previous);
  assert.equal(ready(), true);

  await card.frame.dispatchEvent({ type: "jigsmith:widget-dispose" });
  card.frame.contentWindow = {};
  await page.document.dispatchEvent({ type: "jigsmith:widget-mounted", target: card.frame });
  await page.postFromFrame({ __avWidget: true, status: "ready" }, previous);
  assert.equal(ready(), false);
  await page.postFromFrame({ __avWidget: true, status: "error" }, card.frame.contentWindow);
  assert.equal(ready(), false);
  assert.equal(card.failed(), true);
  await page.postFromFrame({ __avWidget: true, status: "ready" }, card.frame.contentWindow);
  assert.equal(ready(), true);
  assert.equal(card.failed(), false);
});

test('a slow image shows the monogram until load and drops its watcher on disposal', async (t) => {
  const page = loadWidgetHealth(t);
  const card = page.addCard();
  const image = card.frame;
  image.tagName = 'IMG';
  card.root.querySelectorAll = selector => selector === '.card-widget-image' ? [image] : [];
  await page.swap([card]);
  page.tick(6000);
  assert.equal(card.failed(), false);
  page.reveal(card);
  page.tick(6000);
  assert.equal(card.failed(), true);
  await image.dispatchEvent({ type: 'load' });
  assert.equal(card.failed(), false);
  await image.dispatchEvent({ type: 'jigsmith:widget-dispose' });
  assert.equal(image.listenerCount('load'), 0);
  image.complete = true;
  await page.swap([card]);
  assert.equal(page.pendingObservations(), 0);
});

test("picture requests require both a healthy document and a completion signal from that frame", async (t) => {
  const page = loadWidgetHealth(t);
  for (const first of ["picture", "ready"]) {
    const card = page.addCard();
    await page.swap([card]);
    let captures = 0;
    card.frame.addEventListener("jigsmith:widget-picture", () => captures++);
    const send = status => page.postFromFrame({ __avWidget: true, status }, card.frame.contentWindow);
    await send(first);
    assert.equal(captures, 0);
    await send(first === "picture" ? "ready" : "picture");
    assert.equal(captures, 1);
    await send("picture");
    assert.equal(captures, 1, "repeated completion signals are ignored");
  }
  const failed = page.addCard();
  await page.swap([failed]);
  await page.postFromFrame({ __avWidget: true, status: "error" }, failed.frame.contentWindow);
  await page.postFromFrame({ __avWidget: true, status: "picture" }, failed.frame.contentWindow);
  assert.ok(failed.failed());
});
