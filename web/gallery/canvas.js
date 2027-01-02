import { World, Motion, clamp, windowLimit } from './canvas-world.js';
import { Surface, el, clone } from './canvas-views.js';
import { gestures } from './canvas-gestures.js';
import { modalFor } from './modal.js';

const stage = el('stage');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const key = 'jigsmith.canvas.v1.' + (document.documentElement.dataset.pictureSession || 'local');
const entries = JSON.parse(el('catalog').textContent);
function readLayout() {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}
const world = new World(entries, stage.clientWidth, stage.clientHeight, readLayout(), reduced.matches);
const surface = new Surface(world, wake);
const controls = gestures(world, surface, { wake, focused, gripHome, returnHome, locate, catchWindow });
let flight, priority, pendingFrame, lastFrame, focusAfterPaint, noticeTimer, saveTimer;
let canStore = true;
let saved = layoutStamp();

function layoutStamp() {
  const { x, y, zoom } = world.camera;
  return [world.layoutVersion, world.front, world.fitted, x, y, zoom].join('/');
}

function notice(name) {
  const output = el('notice');
  output.textContent = output.dataset[name];
  output.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { output.hidden = true; }, 3800);
}

function save() {
  clearTimeout(saveTimer);
  saveTimer = null;
  const stamp = layoutStamp();
  if (canStore && stamp !== saved) {
    try { localStorage.setItem(key, JSON.stringify(world.snapshot())); }
    catch { canStore = false; notice('storage'); }
    saved = stamp;
  }
}

// Input and asynchronous completions wake the same frame. An untouched
// canvas and a held finger both cost zero simulation frames.
function wake() {
  if (pendingFrame) return;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  pendingFrame = requestAnimationFrame(frame);
}

function frame(now) {
  pendingFrame = 0;
  const elapsed = lastFrame == null ? 1 / 60 : (now - lastFrame) / 1000;
  const moving = world.step(elapsed);
  let flying = false;
  if (flight && !flight.held) {
    const { motion, item, to } = flight;
    if (motion.goal || (moving && to !== 'focus')) {
      // A live window may need a small camera adjustment to fit on a phone.
      if (!flight.liftFrames || world.reduced) motion.goal = world.box(item, to);
      if (world.reduced) motion.finish();
      flying = motion.advance(elapsed);
    }
    if (!flying && to !== 'focus' && !moving) land();
  }
  surface.paint(flight, controls.drag, moving || flying || controls.busy, priority);
  if (flight?.liftFrames) flight.liftFrames--;
  // Focusing a newly created button forces style and layout immediately.
  // Keep that work out of the first moving frame. A new touch cancels it.
  if (focusAfterPaint && !flying) {
    if (focusAfterPaint() !== false) focusAfterPaint = null;
  }
  if (world.moves.size || flying || flight?.motion.goal) {
    lastFrame = now;
    wake();
  } else {
    lastFrame = null;
    if (!controls.busy && canStore && saved !== layoutStamp()) {
      saveTimer = setTimeout(save, 150);
    }
  }
}

function focused() { return flight?.to === 'focus'; }

// A returning window is still a target. Catch it without waiting for the
// spring to settle, destroying its document or starting a second launch.
function catchWindow(item) {
  if (flight?.item !== item || flight.to === 'focus') return false;
  if (flight.full) change(item, 'focus');
  else if (flight.to === 'glance' && item.live) change(item, 'window');
  else return false;
  return true;
}

function returnFocus(item) {
  // Panning and zooming together can take a distant result through the
  // viewport twice. Wait until its final view is mounted before focusing.
  if (world.moves.has(world.camera)) return false;
  const view = surface.views.get(item);
  const node = item.live ? view?.shell?.querySelector('.handle') : view?.button;
  (node || stage).focus({ preventScroll: true });
}

function canClose(item) {
  const viewer = surface.views.get(item)?.viewer;
  if (!viewer || viewer.canRelease()) return true;
  notice('saving');
  return false;
}

function land() {
  if (flight.flushing) return;
  const { item, to, full } = flight;
  if (to === 'glance') {
    if (!canClose(item)) {
      change(item, item.live ? 'window' : 'focus');
      return;
    }
    if (item.live && !flight.collapsing) world.arranged = false;
    item.live = false;
    world.layoutVersion++;
    surface.releaseWindow(item);
  }
  priority = item;
  flight = null;
  if (full || document.activeElement === document.body) focusAfterPaint = () => returnFocus(item);
}

const navigable = window.self === window.top && location.protocol.startsWith('http');
// Browser history includes the navigation of every nested guest. Traversing
// it to dismiss a window could rewind a form or route inside that document.
// Reuse one canvas entry and leave traversal to the browser's Back button.
let atHomeEntry = false;
function focusHistory(item) {
  if (!navigable || history.state?.canvas === item.id) return;
  atHomeEntry = false;
  const state = { canvas: item.id };
  if (history.state?.canvasHome || history.state?.canvas) history.replaceState(state, '');
  else {
    history.replaceState({ canvasRoot: true }, '');
    history.pushState(state, '');
  }
}
function homeHistory() {
  if (!navigable) return;
  if (history.state?.canvas) history.replaceState({ canvasHome: true }, '');
  atHomeEntry = !!history.state?.canvasHome;
}

// The return destination belongs to the item, never to a grid slot.
// Reversing a flight retains its exact pose and momentum.
function change(item, to, { fromHistory = false, keyboard = false } = {}) {
  if (flight && flight.item !== item) {
    if (focused()) return;
    // The previous artifact may already look like a glance while its
    // document is still committing a field. Keep the latest tap until we
    // can safely release it, without starting an extra viewer.
    if (flight.flushing) {
      flight.next = () => change(item, to, { fromHistory, keyboard });
      return;
    }
    land();
    focusAfterPaint = null;
    if (flight) return;
  }
  // Only a successful landing frees a departing window's slot.
  if (to === 'window' && !item.live && world.items.filter(i => i.live).length >= windowLimit) {
    notice('limit');
    return;
  }
  if (to === 'glance' && !canClose(item)) {
    if (focused()) change(item, 'focus');
    return;
  }
  const start = item.live ? 'window' : 'glance';
  world.moves.delete(item);
  world.moves.delete(world.camera);
  item.z = ++world.front;
  if (!flight) flight = { item, motion: new Motion(world.box(item, start)) };
  flight.flushing = null;
  flight.next = null;
  if (to === 'window' && (!item.live || flight.collapsing)) {
    item.live = true;
    world.layoutVersion++;
    flight.collapsing = false;
    if (world.arranged && world.fitted) world.arrange();
    else {
      world.arranged = false;
      world.reveal(item);
    }
  }
  if (to === 'glance') {
    // Let the spring run alongside the viewer's final focus change.
    // Catching this return invalidates its completion.
    const pending = flight.flushing = surface.views.get(item)?.viewer?.flush();
    pending?.then(confirmed => {
      if (flight?.flushing !== pending) return;
      flight.flushing = null;
      if (confirmed) {
        if (!document.hidden) flight.next?.();
        wake();
      } else {
        notice('saving');
        change(item, item.live ? 'window' : 'focus');
      }
    });
    surface.prepareGlance(item);
    if (item.live && world.arranged && world.fitted) {
      flight.collapsing = true;
      world.arrange(false, item);
    }
  }
  if (to === 'focus') {
    controls.setHand(false);
    flight.full = true;
    if (!fromHistory) focusHistory(item);
    // Keep a keyboard user's place as the launch control disappears.
    // For pointer users, focusing Back here can eat the first click
    // into an input in a nested Firefox document.
    if (keyboard || document.activeElement?.matches(':focus-visible')) {
      focusAfterPaint = () => {
        const button = surface.views.get(item)?.root.querySelector('.window.full .back');
        if (!button) return false;
        button.focus({ preventScroll: true });
        return document.activeElement === button;
      };
    }
  } else if (flight.full && !fromHistory) homeHistory();
  flight.to = to;
  flight.held = false;
  // Resize the guest on the first paint. Let the same spring lift the
  // window in place while the nested document paints its larger surface.
  // A new gesture can retarget it immediately, including during the lift.
  const lift = to === 'focus' && !world.reduced && surface.lift(item, flight.motion.value);
  // A busy compositor can still present the smaller surface on the fourth
  // frame. Use the quicker return spring for this lift to keep it responsive.
  flight.liftFrames = lift ? 4 : 0;
  flight.motion.toward(lift || world.box(item, to), to === 'focus' && !lift ? 31 : 33);
  wake();
}

function back(fromHistory = false) {
  if (focused()) change(flight.item, flight.item.live ? 'window' : 'glance', { fromHistory });
}

function gripHome() {
  flight.liftFrames = 0;
  flight.held = true;
  flight.dismiss = false;
  flight.motion.stop();
  return flight;
}

function returnHome(close, vx, vy) {
  if (!flight?.held) return;
  flight.motion.velocity = { x: clamp(vx * 0.65, -1800, 1800), y: clamp(vy * 0.39, -1800, 1800) };
  if (close) back();
  else change(flight.item, 'focus');
}

function locate(item) {
  if (!item || focused()) return;
  priority = item;
  world.finish();
  if (item.hidden) {
    world.remember([item]);
    item.hidden = false;
    item.x = world.camera.x;
    item.y = world.camera.y;
  }
  world.reveal(item, true);
  focusAfterPaint = () => returnFocus(item);
  wake();
}

function goToResult(item) {
  modalFor(el('finder')).close();
  locate(item);
}

const finder = el('finder');
const filter = el('filter');
let matches, shown;
function list(reset = true) {
  const results = el('results');
  if (reset) {
    const term = filter.value.toLocaleLowerCase().trim();
    matches = world.items.filter(item => item.title.toLocaleLowerCase().includes(term));
    results.replaceChildren();
    shown = 0;
  }
  for (const item of matches.slice(shown, shown + 40)) {
    const row = clone('result');
    const emblem = row.querySelector('.emblem');
    emblem.style.setProperty('--tile-hue', item.hue);
    emblem.textContent = item.initials;
    row.querySelector('.result-title').textContent = item.title;
    row.classList.toggle('placed', !item.hidden);
    row.querySelector('.find').onclick = row.querySelector('.add-item').onclick = () => goToResult(item);
    row.querySelector('.hide-item').disabled = item.live;
    row.querySelector('.hide-item').onclick = () => {
      if (item.live) return;
      world.remember([item]);
      item.hidden = true;
      row.classList.remove('placed');
      row.querySelector('.add-item').focus();
      wake();
    };
    results.append(row);
    shown++;
  }
  el('none').hidden = !!matches.length;
  el('more').hidden = matches.length <= shown;
}
filter.oninput = () => list();
filter.onkeydown = event => {
  if (event.key === 'Enter' && matches.length) {
    event.preventDefault();
    goToResult(matches[0]);
  }
  if (event.key === 'ArrowDown') el('results').querySelector('button')?.focus();
};
el('more').onclick = () => list(false);
el('canvas-find').onclick = () => {
  filter.value = '';
  list();
  modalFor(finder).show(el('canvas-find'));
};
el('canvas-help').onclick = () => modalFor(el('guide')).show(el('canvas-help'));

function arrange(all) {
  world.remember(world.items);
  if (all) for (const item of world.items) item.hidden = false;
  world.arrange();
  wake();
}
el('arrange').onclick = () => { modalFor(finder).close(); arrange(false); };
if (el('show-all')) el('show-all').onclick = () => arrange(true);
el('fit').onclick = () => { world.fit(); wake(); };
el('zoom').onclick = () => { world.fitted = false; world.move(world.camera, { zoom: 1 }); wake(); };
el('in').onclick = () => { world.zoomBy(1.32); wake(); };
el('out').onclick = () => { world.zoomBy(1 / 1.32); wake(); };
el('undo').onclick = () => { world.undo(); wake(); };
el('redo').onclick = () => { world.undo(true); wake(); };

function targetItem(event) {
  return world.byID.get(event.target.closest('.piece')?.dataset.id);
}

// A new gesture or navigation supersedes an activation waiting on a save.
function interrupt(event) {
  if (event.type === 'pointerdown') focusAfterPaint = null;
  if (flight) flight.next = null;
}
for (const name of ['pointerdown', 'keydown', 'wheel', 'popstate']) {
  window.addEventListener(name, interrupt, { capture: true, passive: true });
}

stage.addEventListener('click', event => {
  const item = targetItem(event);
  if (!item) return;
  const button = event.target.closest('button');
  if (!button) return;
  if (button.matches('.launch,.name,.expand,.magnify')) {
    // Firefox may omit :focus-visible after touch even on an Enter key.
    // Keyboard activation has no click count. The touch handler's own
    // button.click() also has no count, but is a synthetic event.
    change(item, 'focus', { keyboard: event.isTrusted && event.detail === 0 });
  } else if (button.matches('.keep,.leave')) change(item, 'window');
  else if (button.matches('.minimize')) change(item, 'glance');
  else if (button.matches('.back,.home')) back();
  else if (button.matches('.handle') && !focused()) { item.z = ++world.front; wake(); }
});

stage.addEventListener('focusin', event => {
  if (focusAfterPaint || controls.busy || flight) return;
  const item = targetItem(event);
  if (!item) return;
  priority = item;
  if (event.target.matches(':focus-visible')) world.reveal(item);
  wake();
});
stage.addEventListener('pointerover', event => {
  const item = targetItem(event);
  if (!item || item.live || !item.glance || controls.busy || flight || event.pointerType === 'touch') return;
  if (surface.views.get(item)?.request) return;
  priority = item;
  wake();
});

document.addEventListener('keydown', event => {
  if (event.target.closest('input,dialog') || event.defaultPrevented) return;
  const key = event.key;
  if (key === 'Escape') {
    if (controls.busy) controls.cancel();
    else if (focused()) back();
    else controls.setHand(false);
    return;
  }
  if (focused() || controls.busy) return;
  if (event.ctrlKey || event.metaKey) {
    if (key.toLowerCase() !== 'z') return;
    world.undo(event.shiftKey);
    const item = targetItem(event);
    if (item && !item.hidden) world.reveal(item);
  } else if (key === '/') el('canvas-find').click();
  else if (key === '?') el('canvas-help').click();
  else if (key === '0') world.fit();
  else if (key === '=' || key === '+') world.zoomBy(1.32);
  else if (key === '-') world.zoomBy(1 / 1.32);
  else {
    const arrow = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[key];
    if (!arrow) return;
    const step = event.shiftKey ? 60 : 16;
    const [dx, dy] = arrow.map(value => value * step);
    const item = targetItem(event);
    if (item) {
      world.moves.delete(item);
      if (!event.repeat) world.remember([item]);
      if (event.target.matches('.resize')) {
        world.resize(item, { ...item }, dx, dy);
      } else {
        item.x += dx;
        item.y += dy;
      }
      world.reveal(item);
    } else {
      world.fitted = false;
      world.moves.delete(world.camera);
      world.camera.x += dx * 3 / world.camera.zoom;
      world.camera.y += dy * 3 / world.camera.zoom;
    }
  }
  event.preventDefault();
  wake();
});

window.addEventListener('popstate', event => {
  // After a manual dismissal, native Back would otherwise land on an
  // identical board. Only skip the root when leaving that reused entry.
  const leavingHome = atHomeEntry && event.state?.canvasRoot;
  atHomeEntry = !!event.state?.canvasHome;
  if (leavingHome && !focused()) return history.back();
  const item = world.byID.get(event.state?.canvas);
  if (item && !item.hidden) change(item, 'focus', { fromHistory: true });
  else if (flight?.to === 'focus') back(true);
});
function resize() {
  const width = stage.clientWidth, height = stage.clientHeight;
  if (world.width === width && world.height === height) return;
  controls.cancel();
  world.width = width;
  world.height = height;
  if (world.fitted) {
    if (world.arranged) world.arrange(true);
    else world.fit(true);
  }
  if (flight) {
    flight.motion.toward(world.box(flight.item, flight.to));
    if (flight.to === 'focus') flight.motion.finish();
  }
  wake();
}
new ResizeObserver(resize).observe(stage);
// A first-use review may become visible when a dialog closes, the hand
// tool is released or a foreground login check reveals the canvas.
document.addEventListener('close', wake, true);
const visibility = new MutationObserver(wake);
for (const node of [document.body, document.documentElement]) {
  visibility.observe(node, { attributes: true, attributeFilter: ['class'] });
}
reduced.addEventListener('change', () => { world.reduced = reduced.matches; wake(); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { controls.cancel(); save(); }
  else wake();
});
window.addEventListener('pagehide', save);
homeHistory();
wake();
