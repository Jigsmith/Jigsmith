import { align, faceSize, placement, pull, shouldDismiss } from './canvas-world.js';
import { el } from './canvas-views.js';

const distance = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
const midpoint = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

// Track pointer identity across a grab, a two-finger pinch and the remaining
// finger's pan. Native controls inside live windows keep their own gestures.
export function gestures(world, surface, app) {
  const stage = el('stage');
  const pointers = new Map();
  let gesture, hand = false, space = false, suppressClick = false;

  function handMode() {
    document.body.classList.toggle('hand', (hand || space) && !app.focused());
    el('pan').setAttribute('aria-pressed', String(hand));
  }

  function setHand(value) {
    hand = value;
    handMode();
  }

  function record(event) {
    const point = { x: event.clientX, y: event.clientY, at: event.timeStamp };
    pointers.set(event.pointerId, point);
    return point;
  }

  function begin(kind, point, extra) {
    gesture = { kind, start: point, last: point, vx: 0, vy: 0, moved: false, ...extra };
  }

  function restoreGrab() {
    if (gesture?.before) Object.assign(gesture.item, gesture.before);
    if (gesture?.kind === 'home') app.returnHome(false, 0, 0);
  }

  function pinch() {
    restoreGrab();
    // A pinch can turn both touched buttons into a single overview bitmap.
    // Transfer ownership before their DOM nodes leave the scene.
    for (const id of pointers.keys()) stage.setPointerCapture(id);
    const [a, b] = pointers.values();
    const p = midpoint(a, b);
    begin('pinch', p, { anchor: world.world(p.x, p.y), span: Math.max(1, distance(a, b)), zoom: world.camera.zoom });
    suppressClick = true;
    app.wake();
  }

  function down(event) {
    if (event.button !== 0 || pointers.size >= 2) return;
    if (pointers.size === 0) suppressClick = false;
    const target = event.target;
    const action = target.closest('button, a');
    const item = world.byID.get(target.closest('.piece')?.dataset.id);
    if (!pointers.size && item && app.catchWindow(item)) {
      suppressClick = true;
      return;
    }
    const home = app.focused() && !!target.closest('.home,.handle');
    if (app.focused() && !home && !pointers.size && event.pointerType === 'touch' && action?.matches('button')) {
      action.setPointerCapture(event.pointerId);
      begin('control', record(event));
      return;
    }
    if (app.focused() && (!home || pointers.size)) return;
    const pan = hand || space;
    const button = action && !action.matches('.launch,.name,.handle,.resize,.magnify');
    if (!pointers.size && !pan && !home && button && event.pointerType !== 'touch') return;
    (action || stage).setPointerCapture(event.pointerId);
    const p = record(event);
    if (pointers.size === 2) { pinch(); return; }
    if (home) {
      const flight = app.gripHome();
      begin('home', p, { flight, pose: { ...flight.motion.value }, direction: action.matches('.home') ? -1 : 1 });
    } else {
      const camera = world.moves.get(world.camera);
      const braking = camera?.coasting;
      world.moves.delete(world.camera);
      if (braking) suppressClick = true;
      if (item && !button && !pan && !braking) {
        if (world.moves.get(item)?.coasting) suppressClick = true;
        world.moves.delete(item);
        item.z = ++world.front;
        begin(action?.matches('.resize') ? 'resize' : 'item', p, { item, before: placement(item) });
      } else {
        begin('pan', p, { anchor: world.world(p.x, p.y) });
      }
    }
    app.wake();
  }

  function update(event) {
    if (!gesture || !pointers.has(event.pointerId)) return;
    const p = record(event);
    const g = gesture;
    if (g.kind === 'pinch') {
      const [a, b] = pointers.values();
      const c = midpoint(a, b);
      world.pin(g.anchor, c.x, c.y, g.zoom * distance(a, b) / g.span);
      app.wake();
      return;
    }
    const dx = p.x - g.start.x, dy = p.y - g.start.y;
    if (!g.moved && Math.hypot(dx, dy) < (event.pointerType === 'touch' ? 6 : 3)) return;
    g.moved = true;
    suppressClick = true;
    if (g.kind === 'control') return;
    const dt = p.at - g.last.at;
    if (dt > 0 && (p.x !== g.last.x || p.y !== g.last.y)) {
      const blend = 1 - Math.exp(-dt / 24);
      g.vx += ((p.x - g.last.x) * 1000 / dt - g.vx) * blend;
      g.vy += ((p.y - g.last.y) * 1000 / dt - g.vy) * blend;
      g.last = p;
    }
    const k = world.camera.zoom;
    if (g.kind === 'item') {
      g.item.x = g.before.x + dx / k;
      g.item.y = g.before.y + dy / k;
      g.guides = event.altKey ? null : align(g.item, surface.views.keys(), k, g.vx, g.vy);
    } else if (g.kind === 'resize') {
      world.resize(g.item, g.before, dx / k, dy / k);
    } else if (g.kind === 'home') {
      // Show where a release at rest will land. A final flick can still
      // carry a short pull across the threshold.
      g.flight.dismiss = shouldDismiss(dy, 0, g.direction, world.height);
      if (!world.reduced) Object.assign(g.flight.motion.value, pull(g.pose, dx, dy, g.direction));
    } else {
      world.pin(g.anchor, p.x, p.y, k);
    }
    app.wake();
  }

  function end(event) {
    if (!pointers.has(event.pointerId)) return;
    if (event.type === 'lostpointercapture' && stage.hasPointerCapture(event.pointerId)) return;
    const cancelled = event.type !== 'pointerup';
    const g = gesture;
    if (event.timeStamp - g.last.at > 65) g.vx = g.vy = 0;
    if (!cancelled) update(event);
    pointers.delete(event.pointerId);
    if (pointers.size) {
      const [p] = pointers.values();
      begin('pan', p, { anchor: world.world(p.x, p.y) });
      return;
    }
    if (cancelled) restoreGrab();
    else if (g.kind === 'home') {
      const close = g.moved && shouldDismiss(event.clientY - g.start.y, g.vy, g.direction, world.height);
      app.returnHome(close, g.vx, g.vy);
    } else if (g.moved && g.kind !== 'control') {
      if (g.item) world.remember([g.before]);
      if (g.kind !== 'resize') {
        world.toss(g.item || world.camera, g.guides?.vertical ? 0 : g.vx, g.guides?.horizontal ? 0 : g.vy);
      }
    } else if (g.kind === 'pan' && !suppressClick && !surface.overview.hidden && !hand && !space && !event.target.closest('button,a')) {
      const p = world.world(g.start.x, g.start.y);
      const hit = world.items.find(item => !item.hidden && !item.live &&
        Math.abs(item.x - p.x) <= faceSize(item).w / 2 && Math.abs(item.y - p.y) <= faceSize(item).h / 2);
      if (hit) app.locate(hit);
    }
    gesture = null;
    // Some browsers consume the compatibility click immediately after a
    // flick. Act on the actual release and ignore a duplicate mouse click.
    // Links, mouse input and keyboard activation keep native behavior.
    if (!cancelled && event.pointerType === 'touch' && !suppressClick && !hand && !space) {
      const button = event.target.closest('button');
      if (button) {
        suppressClick = true;
        button.click();
      }
    }
    app.wake();
  }

  function reset() {
    if (gesture) suppressClick = true;
    gesture = null;
    pointers.clear();
    space = false;
    handMode();
    app.wake();
  }

  function cancel() {
    if (gesture) restoreGrab();
    reset();
  }

  // Native navigation supplies the next destination. Restoring a held
  // window here would push the entry the browser has just left.
  window.addEventListener('popstate', () => {
    if (gesture?.kind === 'home') {
      gesture.flight.held = false;
      reset();
    } else if (gesture) cancel();
  });
  stage.addEventListener('pointerdown', down);
  // In Firefox a compatibility mouse press can move focus out of the
  // nested document without firing change. Leave it with the field until
  // the viewer commits it. The button's click still performs the action.
  stage.addEventListener('mousedown', event => {
    if (document.activeElement?.matches('.runner iframe') &&
        event.target.closest('.back,.home,.minimize,.full .handle')) event.preventDefault();
  });
  stage.addEventListener('pointermove', update);
  stage.addEventListener('pointerup', end);
  stage.addEventListener('pointercancel', end);
  // Removing a captured element retargets this event to the document,
  // outside the stage. Forget that pointer before the next pinch.
  document.addEventListener('lostpointercapture', end, true);
  stage.addEventListener('click', event => {
    if (event.detail && (suppressClick || hand || space)) {
      event.preventDefault();
      event.stopPropagation();
      suppressClick = false;
    }
  }, true);
  stage.addEventListener('contextmenu', event => {
    if (gesture) event.preventDefault();
  });
  stage.addEventListener('wheel', event => {
    if (app.focused() || pointers.size) return;
    event.preventDefault();
    const factor = event.deltaMode === 1 ? 16 : 1;
    const { clientX: x, clientY: y } = event;
    if (event.ctrlKey || event.metaKey) {
      world.pin(world.world(x, y), x, y, world.camera.zoom * Math.exp(-event.deltaY * factor * 0.009));
    } else {
      world.pin(world.world(x, y), x - event.deltaX * factor, y - event.deltaY * factor, world.camera.zoom);
    }
    app.wake();
  }, { passive: false });
  surface.map.addEventListener('pointerdown', event => {
    const { ox, oy, z } = surface.mapTransform;
    const rect = surface.map.getBoundingClientRect();
    const x = (event.clientX - rect.left) * 320 / rect.width;
    const y = (event.clientY - rect.top) * 204 / rect.height;
    world.fitted = false;
    world.move(world.camera, { x: (x - ox) / z, y: (y - oy) / z });
    app.wake();
  });
  document.addEventListener('keydown', e => {
    if (e.code !== 'Space' || app.focused() || e.target.closest('button,a,dialog,input')) return;
    e.preventDefault();
    space = true;
    handMode();
  });
  document.addEventListener('keyup', e => {
    if (e.code === 'Space') { space = false; handMode(); }
  });
  window.addEventListener('blur', cancel);
  el('pan').onclick = () => setHand(!hand);
  return {
    get busy() { return !!gesture; },
    get drag() { return gesture?.moved && gesture.kind === 'item' ? gesture : null; },
    cancel, setHand,
  };
}
