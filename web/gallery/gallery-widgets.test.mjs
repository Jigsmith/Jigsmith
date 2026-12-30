import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadPageScript } from "./testdom.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const WIDGETS_JS = path.join(here, "../../internal/api/assets/gallery/gallery-widgets.js");

async function loadWidgets({ intersection = true, framesOnly = false, deferred = false, scrolled = false, complete = false } = {}) {
  let visibility;
  let removals;
  class IntersectionObserver {
    constructor(callback, options) {
      this.callback = callback;
      this.options = options;
      this.observed = new Set();
      visibility = this;
    }
    observe(node) { this.observed.add(node); }
    unobserve(node) { this.observed.delete(node); }
    disconnect() { this.observed.clear(); }
  }
  class MutationObserver {
    constructor(callback) { this.callback = callback; removals = this; }
    observe() {}
    disconnect() { this.disconnected = true; }
  }
  const timers = new Set();
  const page = loadPageScript([], {
    Event, queueMicrotask, IntersectionObserver: intersection ? IntersectionObserver : undefined, MutationObserver,
    setTimeout(callback) { timers.add(callback); return callback; },
    clearTimeout(callback) { timers.delete(callback); },
  });
  page.window.htmx = { process() {} };
  page.window.innerHeight = 800;
  page.window.scrollY = 0;
  page.document.readyState = complete ? "complete" : "interactive";
  page.document.documentElement = { dataset: framesOnly ? { widgetFramesOnly: "" } : {} };
  const root = page.byId("gallery");
  root.isConnected = true;
  root.parentNode = page.document.body;
  const widgets = [];
  root.querySelectorAll = (selector) => selector === "[data-gallery-widget]"
    ? widgets.filter((widget) => widget.well.isConnected).map((widget) => widget.well) : [];

  function addWidget({ deferred = false, image = false } = {}) {
    const well = page.byId(`well-${widgets.length}`);
    const frame = page.byId(`frame-${widgets.length}`);
    well.isConnected = true;
    well.getBoundingClientRect = () => scrolled ? { top: 740, bottom: 872 } : { top: 1500, bottom: 1632 };
    if (!deferred) well.classList.add("has-frame");
    well.matches = (selector) => selector === "[data-gallery-widget]";
    let template = deferred ? {
      content: { firstElementChild: frame },
      remove() { template = null; }
    } : null;
    well.querySelector = (selector) => {
      if (selector === "template[data-widget-preview]") return template;
      return frame.parentNode === well ? frame : null;
    };
    frame.tagName = image ? 'IMG' : 'IFRAME';
    frame.parentNode = template?.content || well;
    frame.removeAttribute = name => { if (name === 'src') frame.src = ''; };
    frame.contentWindow = {};
    frame.src = `https://render.test/w/${widgets.length}?t=original-token`;
    const events = [];
    well.addEventListener('jigsmith:widget-refresh', () => events.push('refresh'));
    frame.addEventListener("jigsmith:widget-dispose", () => events.push("dispose"));
    frame.addEventListener("jigsmith:widget-mounted", () => events.push("mount"));
    frame.remove = () => { frame.parentNode = null; frame.contentWindow = null; };
    well.append = () => { frame.parentNode = well; frame.contentWindow = {}; };
    const widget = { well, frame, events };
    widgets.push(widget);
    return widget;
  }
  const first = addWidget({ deferred });
  const { initializeGalleryWidgets } = await page.loadModule(WIDGETS_JS);
  const disconnect = initializeGalleryWidgets(root);
  return {
    root, first, addWidget, page, disconnect,
    runTimers() {
      for (const callback of [...timers]) {
        timers.delete(callback);
        callback();
      }
    },
    get visibility() { return visibility; },
    removals,
    reconnect() { return initializeGalleryWidgets(root); },
    intersect(widget, visible) {
      visibility.callback([{ target: widget.well, isIntersecting: visible }]);
    },
    process(widget) {
      return root.dispatchEvent({ type: "htmx:after:process", target: widget.well });
    },
    remove(widget) {
      widget.well.isConnected = false;
      removals.callback([{ removedNodes: [widget.well] }]);
    }
  };
}

test("nearby widgets retain their initial frame and direct render URL", async () => {
  const page = await loadWidgets();
  const { frame } = page.first;
  const originalWindow = frame.contentWindow;
  page.intersect(page.first, true);
  page.intersect(page.first, true);
  await page.process(page.first);

  assert.equal(frame.contentWindow, originalWindow);
  assert.equal(frame.src, "https://render.test/w/0?t=original-token");
  assert.deepEqual(page.first.events, []);
  assert.equal(page.visibility.observed.size, 1);
  assert.equal(page.visibility.options.rootMargin, "400px 0px");
});

test("offscreen widgets lose their document and reload with a fresh credential on re-entry", async () => {
  const page = await loadWidgets();
  const { well, frame, events } = page.first;
  const oldWindow = frame.contentWindow;
  well.classList.add("widget-failed");
  page.intersect(page.first, false);

  assert.equal(frame.parentNode, null);
  assert.equal(frame.contentWindow, null);
  assert.equal(well.classList.contains("has-frame"), false, "the monogram is visible while unloaded");
  assert.equal(well.classList.contains("widget-failed"), false);
  page.intersect(page.first, true);

  assert.equal(frame.parentNode, null, "a new well must come from the server");
  assert.notEqual(frame.contentWindow, oldWindow);
  page.intersect(page.first, true);
  assert.deepEqual(events, ["dispose", "refresh"], "only one current-policy request");
});

test("a protected frame is never reused with its old wrapper or privileges", async () => {
  const page = await loadWidgets();
  const { frame, events } = page.first;
  frame.dataset.widgetWrapper = "";
  frame.srcdoc = "old trusted wrapper";
  page.intersect(page.first, false);
  page.intersect(page.first, true);
  assert.equal(frame.parentNode, null);
  assert.deepEqual(events, ["dispose", "refresh"]);
});

test("paging observes new widgets and search releases removed ones", async () => {
  const page = await loadWidgets();
  const added = page.addWidget();
  await page.process(added);
  assert.equal(page.visibility.observed.size, 2);
  page.intersect(added, false);
  page.remove(added);
  page.intersect(added, true); // A callback queued before unobserve.

  assert.equal(page.visibility.observed.size, 1);
  assert.equal(added.frame.parentNode, null, "a removed search result must not be resurrected");
  assert.deepEqual(added.events, ["dispose"]);
});

test("replacing the entire gallery releases every frame and observer", async () => {
  const page = await loadWidgets();
  page.root.isConnected = false;
  page.removals.callback([{ removedNodes: [page.root] }]);

  assert.equal(page.visibility.observed.size, 0);
  assert.equal(page.removals.disconnected, true);
  assert.equal(page.first.frame.parentNode, null);
});

test("browsers without IntersectionObserver retain native lazy loading", async () => {
  const page = await loadWidgets({ intersection: false });
  assert.equal(page.first.frame.parentNode, page.first.well);
  assert.equal(page.visibility, undefined);
});

test("deferred widgets keep their first URL only while near the viewport", async () => {
  const page = await loadWidgets();
  const near = page.addWidget({ deferred: true });
  const far = page.addWidget({ deferred: true });
  await page.process(near);
  await page.process(far);
  const original = near.frame.src;
  page.intersect(near, true);
  page.intersect(far, false);
  assert.equal(near.frame.src, original);
  assert.deepEqual(near.events, ["mount"]);
  assert.deepEqual(far.events, []);
  assert.equal(far.well.classList.contains("has-frame"), false);
  page.intersect(far, true);
  assert.deepEqual(far.events, ["refresh"]);
});

for (const deferred of [true, false]) {
  const state = deferred ? "inert" : "mounted";
  test(`an offscreen startup picture retires before the first observation (frame ${state})`, async () => {
    const view = await loadWidgets();
    view.disconnect();
    // The bootstrap script already consumed the key and showed a picture.
    const card = view.addWidget({ deferred });
    card.well.dataset.widgetKey = "saved";
    card.well.classList.add("has-frame");
    let picture = true;
    card.frame.addEventListener("jigsmith:widget-dispose", () => { picture = false; });
    const disconnect = view.reconnect();
    assert.equal(picture, false, "do not wait for a scroll or the nearby-card timer");
    assert.equal(card.well.classList.contains("has-frame"), false);
    // Jump back before the observer has ever reported the offscreen position.
    view.page.window.scrollY = 640;
    card.well.getBoundingClientRect = () => ({ top: 10, bottom: 142 });
    await view.page.dispatchOnWindow("scroll");
    assert.deepEqual(card.events, ["dispose", "refresh"]);
    view.intersect(card, true);
    assert.deepEqual(card.events, ["dispose", "refresh"]);
    disconnect();
  });
}

test("scrolling away during a picture lookup discards the pending frame and allows a fresh check", async () => {
  const page = await loadWidgets();
  const card = page.addWidget({ deferred: true });
  card.well.dataset.widgetKey = "saved";
  card.well.dataset.pictureKey = "listing";
  await page.process(card);
  page.intersect(card, true);
  assert.equal(card.well.classList.contains("has-frame"), false, "keep the tile until there is a picture or frame");
  page.intersect(card, false);
  page.intersect(card, true);
  page.runTimers();
  await new Promise(resolve => setImmediate(resolve));
  assert.notEqual(card.frame.parentNode, card.well);
  assert.deepEqual(card.events, ["dispose", "refresh"]);
});

test("deferred widgets mount without IntersectionObserver", async () => {
  const page = await loadWidgets({ intersection: false });
  const card = page.addWidget({ deferred: true });
  await page.process(card);
  assert.equal(card.frame.parentNode, card.well);
  assert.deepEqual(card.events, ["mount"]);
  const image = page.addWidget({ deferred: true, image: true });
  await page.process(image);
  assert.equal(image.frame.loading, "lazy");
  assert.equal(image.frame.parentNode, image.well);
});

test("a detached image releases its source and requests a fresh well on return", async () => {
  const page = await loadWidgets();
  const image = page.addWidget({ image: true });
  await page.process(image);
  page.intersect(image, false);
  assert.equal(image.frame.src, "");
  page.intersect(image, true);
  assert.equal(image.frame.src, "");
  assert.equal(image.frame.parentNode, null);
  assert.deepEqual(image.events, ["dispose", "refresh"]);
});

test("incompatible browsers request a frame only as the card approaches", async () => {
  const page = await loadWidgets({ framesOnly: true });
  const image = page.addWidget({ deferred: true, image: true });
  await page.process(image);
  page.intersect(image, false);
  assert.deepEqual(image.events, []);
  page.intersect(image, true);
  assert.deepEqual(image.events, ["refresh"]);
});

test("scrolling before controller connection cannot leave the new viewport deferred", async () => {
  const page = await loadWidgets({ deferred: true, scrolled: true });
  assert.ok(page.visibility.observed.has(page.first.well));
  assert.equal(page.first.well.classList.contains("has-frame"), true);
  page.intersect(page.first, true);
  assert.deepEqual(page.first.events, ["mount"]);
});

test("a space switch starts visible previews before waiting for an observer", async () => {
  const view = await loadWidgets({ deferred: true, scrolled: true, complete: true });
  assert.equal(view.first.frame.loading, "eager");
  assert.deepEqual(view.first.events, ["mount"]);
  view.intersect(view.first, true);
  assert.deepEqual(view.first.events, ["mount"], "the observation cannot mount twice");
  view.intersect(view.first, false);
  view.intersect(view.first, true);
  assert.deepEqual(view.first.events, ["mount", "dispose", "refresh"]);
});

test("nearby previews after a space switch do not wait for a second page load", async () => {
  const { first, visibility, runTimers } = await loadWidgets({ deferred: true, complete: true });
  assert.equal(visibility.observed.size, 0);
  runTimers();
  assert.ok(visibility.observed.has(first.well));
});

test("scrolling before load immediately starts observing nearby cards", async () => {
  const { first, page, visibility } = await loadWidgets({ deferred: true });
  assert.equal(visibility.observed.size, 0);
  await page.dispatchOnWindow("scroll");
  assert.ok(visibility.observed.has(first.well));
});

test("offscreen previews wait until the first screen has settled", async () => {
  const { first, page, visibility, runTimers } = await loadWidgets({ deferred: true });
  await page.dispatchOnWindow("load");
  assert.equal(visibility.observed.size, 0);
  runTimers();
  assert.ok(visibility.observed.has(first.well));
});

test("a jump past the preload margin starts one check per visible returning card", async () => {
  const view = await loadWidgets();
  const near = view.addWidget();
  const far = view.addWidget();
  for (const card of [near, far]) {
    card.well.dataset.widgetKey = card.frame.id;
    card.well.dataset.htmxPowered = "true";
    await view.process(card);
    view.intersect(card, false);
  }
  const { window } = view.page;
  window.htmx.process = () => assert.fail("returning cards are already wired");
  window.scrollY = 40;
  await view.page.dispatchOnWindow("scroll");
  assert.deepEqual(near.events, ["dispose"]);
  near.well.getBoundingClientRect = () => ({ top: 10, bottom: 142 });
  window.scrollY = 680;
  await view.page.dispatchOnWindow("scroll");
  assert.deepEqual(near.events, ["dispose", "refresh"]);
  assert.deepEqual(far.events, ["dispose"]);
  // A canceled request can finish before the observer catches up.
  await view.root.dispatchEvent({ type: "htmx:finally:request", detail: { ctx: { sourceElement: near.well } } });
  view.intersect(near, true);
  assert.deepEqual(near.events, ["dispose", "refresh"], "the observer cannot start a second request");
  view.intersect(near, false);
  view.intersect(near, true);
  assert.deepEqual(near.events, ["dispose", "refresh", "refresh"], "a later return can still retry");
  view.disconnect();
  far.well.getBoundingClientRect = near.well.getBoundingClientRect;
  window.scrollY = 0;
  await view.page.dispatchOnWindow("scroll");
  assert.deepEqual(far.events, ["dispose"]);
});

test("a jump back checks visible cards before adjacent rows, and another scroll starts the rest", async () => {
  const page = await loadWidgets();
  const neighbor = page.addWidget();
  await page.process(neighbor);
  page.intersect(page.first, false);
  page.intersect(neighbor, false);
  page.visibility.callback([
    { target: neighbor.well, isIntersecting: true, boundingClientRect: { top: 880, bottom: 1012 } },
    { target: page.first.well, isIntersecting: true, boundingClientRect: { top: 60, bottom: 192 } },
  ]);
  assert.deepEqual(page.first.events, ["dispose", "refresh"]);
  assert.deepEqual(neighbor.events, ["dispose"]);
  assert.ok(!page.visibility.observed.has(neighbor.well));
  await page.page.dispatchOnWindow("scroll");
  assert.ok(page.visibility.observed.has(neighbor.well));
  page.intersect(neighbor, true);
  assert.deepEqual(neighbor.events, ["dispose", "refresh"]);
});

test("a disconnected gallery cannot start loading its delayed previews", async () => {
  const { page, visibility, runTimers, disconnect } = await loadWidgets({ deferred: true });
  await page.dispatchOnWindow("load");
  disconnect();
  runTimers();
  await page.dispatchOnWindow("scroll");
  assert.equal(visibility.observed.size, 0);
});

test("reconnecting the same gallery requests fresh previews for mounted and deferred cards", async () => {
  const page = await loadWidgets();
  const image = page.addWidget({ deferred: true, image: true });
  await page.process(image);
  page.disconnect();
  const disconnect = page.reconnect();
  for (const widget of [page.first, image]) {
    assert.ok(page.visibility.observed.has(widget.well));
    page.intersect(widget, true);
    assert.equal(widget.events.at(-1), "refresh");
    assert.notEqual(widget.frame.parentNode, widget.well);
  }
  disconnect();
  assert.equal(page.visibility.observed.size, 0);
});

test("an access response belongs to one viewport visit even if cancellation is late", async () => {
  const view = await loadWidgets();
  const card = view.addWidget();
  card.well.dataset.widgetKey = "saved";
  await view.process(card);
  view.intersect(card, false);
  view.intersect(card, true);
  let aborted = false;
  const ctx = {
    sourceElement: card.well,
    request: { headers: {}, abort() { aborted = true; } },
    response: { status: 200 },
  };
  await view.root.dispatchEvent({ type: "htmx:before:request", detail: { ctx } });
  view.intersect(card, false);
  assert.equal(aborted, true);
  view.intersect(card, true);
  let blocked = false;
  await view.root.dispatchEvent({ type: "htmx:before:swap", detail: { ctx }, preventDefault() { blocked = true; } });
  assert.equal(blocked, true, "discard the response even if it arrived despite the abort");
  assert.deepEqual(card.events, ["dispose", "refresh"]);
  await view.root.dispatchEvent({ type: "htmx:finally:request", detail: { ctx } });
  assert.deepEqual(card.events, ["dispose", "refresh", "refresh"]);
});

test("an unsuccessful refresh can retry on re-entry without overlapping requests", async () => {
  const page = await loadWidgets();
  const { well, events } = page.first;
  page.intersect(page.first, false);
  page.intersect(page.first, true);
  page.intersect(page.first, false);
  page.intersect(page.first, true);
  assert.deepEqual(events, ["dispose", "refresh"]);
  await page.root.dispatchEvent({ type: "htmx:finally:request", detail: { ctx: { sourceElement: well } } });
  assert.ok(page.visibility.observed.has(well));
  page.intersect(page.first, false);
  page.intersect(page.first, true);
  assert.deepEqual(events, ["dispose", "refresh", "refresh"]);
});

test("a failed fallback retries as a frame without fetching the broken image again", async () => {
  const page = await loadWidgets();
  const image = page.addWidget({ image: true });
  await page.process(image);
  await page.root.dispatchEvent({ type: "error", target: image.frame });
  await page.root.dispatchEvent({ type: "htmx:finally:request", detail: { ctx: { sourceElement: image.well } } });
  page.intersect(image, false);
  page.intersect(image, true);
  assert.deepEqual(image.events, ["dispose", "refresh", "refresh"]);
  assert.equal(image.frame.src, "");
});

test("error fragments leave a refreshable well without changing unrelated swaps", async () => {
  const { first, root } = await loadWidgets();
  for (const [sourceElement, status, blocked] of [[first.well, 500, true], [first.well, 404, true],
    [first.well, 200, false], [root, 500, false]]) {
    let canceled = false;
    const ctx = { sourceElement, response: { status } };
    await root.dispatchEvent({ type: "htmx:before:swap", detail: { ctx }, preventDefault() { canceled = true; } });
    assert.equal(canceled, blocked);
  }
});

test("a pending health message gets a paint without extending picture expiry", async () => {
  const timers = new Map();
  const paints = [];
  const page = loadPageScript([], {
    setTimeout(callback, delay = 0) { timers.set(delay, callback); return delay; },
    clearTimeout(delay) { timers.delete(delay); },
    requestAnimationFrame(callback) { paints.push(callback); },
  });
  const { pictureDeadline } = await page.loadModule(
    path.join(path.dirname(WIDGETS_JS), "gallery-previews.js"), ["pictureDeadline"]);
  for (const [remaining, limit] of [[530, 530], [10_000, 750]]) {
    let removals = 0;
    const cancel = pictureDeadline(page.frame, remaining, () => { removals++; cancel(); });
    const pending = timers.get(500)();
    assert.equal(removals, 0, "the health message could still arrive during this paint");
    assert.ok(paints.length);
    timers.get(limit)();
    assert.equal(removals, 1, "even a stalled paint respects the earlier limit");
    assert.equal(timers.size, 0);
    while (paints.length) paints.shift()();
    timers.get(0)();
    timers.clear();
    await pending;
    assert.equal(removals, 1, "a late paint must not remove the picture a second time");
  }
});

async function loadPictures() {
  const page = loadPageScript([], { devicePixelRatio: 1, matchMedia: () => ({ matches: false }) });
  const api = await page.loadModule(path.join(path.dirname(WIDGETS_JS), "gallery-previews.js"));
  function card(id, tagName = "IMG") {
    const well = { dataset: { widgetKey: id }, clientWidth: 280, clientHeight: 130 };
    const node = { tagName, complete: true, naturalWidth: 300, title: "Current title" };
    return { key: api.previewKey(well), well, node };
  }
  return { ...api, card };
}

test("a picture belongs to one server key and cannot re-enter a refreshed gallery", async () => {
  const { card, keepPreview, takePreview, clearGalleryPreviews } = await loadPictures();
  const original = card("first");
  assert.ok(keepPreview(original));
  assert.equal(takePreview(card("other")), undefined);
  assert.equal(takePreview(card("")), undefined);
  const renamed = card("first");
  renamed.node.alt = "Renamed";
  assert.equal(takePreview(renamed), original.node);
  assert.equal(original.node.alt, "Renamed");
  assert.equal(takePreview(renamed), undefined, "a picture has only one mount");

  assert.ok(keepPreview(original));
  clearGalleryPreviews();
  assert.equal(keepPreview(original), false, "even a late unmount cannot refill the old visit");
  assert.equal(takePreview(card("first")), undefined);
  assert.equal(keepPreview(card("frame", "IFRAME")), false);
  assert.equal(keepPreview({ ...card("reader"), fallback: true }), false);
  const pending = card("pending");
  pending.node.complete = false;
  assert.equal(keepPreview(pending), false);
});

test("only static images can be reused and their count is bounded", async () => {
  const { card, keepPreview, takePreview } = await loadPictures();
  for (let i = 0; i < 257; i++) keepPreview(card(String(i)));
  assert.equal(takePreview(card("0")), undefined);
  assert.ok(takePreview(card("1")));
  assert.equal(keepPreview(card("bitmap", "CANVAS")), false);
  assert.equal(takePreview(card("2", "IFRAME")), undefined);
});
