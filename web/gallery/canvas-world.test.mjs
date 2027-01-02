import test from 'node:test';
import assert from 'node:assert/strict';
import { Motion, World, align, bounds, glance, faceSize, placement, pull, shouldDismiss, windowLimit } from './canvas-world.js';

function gallery(count) {
  return Array.from({ length: count }, (_, n) => ({ id: 'tool-' + n, title: 'Artifact ' + n, hue: n % 360 }));
}

function near(n, expected) {
  assert.ok(Math.abs(n - expected) < 1e-6, n + ' should be near ' + expected);
}

function settle(world) {
  for (let n = 0; n < 240; n++) if (!world.step(1 / 60)) return;
  assert.fail('the simulation did not go back to sleep');
}

test('large reflows bound the undo history but keep the most recent placement', () => {
  const world = new World(gallery(8500), 390, 844);
  const item = world.items[0];
  world.remember(world.items);
  item.x = 7;
  world.remember(world.items);
  item.x = 9;
  assert.equal(world.past.length, 1);
  world.undo();
  settle(world);
  assert.equal(item.x, 7);
  world.undo(true);
  settle(world);
  assert.equal(item.x, 9);
});

test('spring follows the same trajectory at common display refresh rates', () => {
  const sample = hz => {
    const spring = new Motion({ x: -30, zoom: 0.5 }).toward({ x: 450, zoom: 1 });
    for (let i = 0; i < hz / 6; i++) spring.advance(1 / hz);
    return spring;
  };
  const reference = sample(60);
  for (const hz of [24, 30, 60, 90, 120, 144, 240]) {
    const m = sample(hz);
    near(m.value.x, reference.value.x);
    near(m.value.zoom, reference.value.zoom);
    near(m.velocity.x, reference.velocity.x);
    for (let i = 0; i < hz; i++) m.advance(1 / hz);
    assert.deepEqual(m.value, { x: 450, zoom: 1 });
    assert.equal(m.advance(1 / hz), false);
  }
});

test('reversing an opening preserves its instantaneous momentum and settles at its exact home', () => {
  const world = new World(gallery(7), 390, 844);
  const item = world.items[3];
  const home = world.box(item, 'glance');
  const motion = new Motion({ ...home }).toward(world.box(item, 'focus'));
  motion.advance(0.045);
  const before = { ...motion.value };
  const speed = { ...motion.velocity };
  motion.toward(home);
  assert.deepEqual(motion.value, before);
  assert.deepEqual(motion.velocity, speed);
  motion.advance(0.001);
  assert.ok(motion.value.h > before.h);
  for (let i = 0; i < 100; i++) motion.advance(0.016);
  assert.deepEqual(motion.value, home);
  assert.equal(motion.goal, null);
});

test('short pulls cancel, a flick commits, and a last-moment reversal can keep the tool open', () => {
  const launch = new World(gallery(1), 390, 844).box(null, 'focus');
  for (const direction of [-1, 1]) {
    const partial = pull(launch, -24, direction * 83, direction);
    assert.ok(partial.cover < 1 && partial.cover > 0);
    near(partial.w / partial.h, launch.w / launch.h);
    assert.ok(partial.x < launch.x);
    const far = pull(launch, 0, direction * 1500, direction);
    assert.ok(far.scale > 0.4);
    assert.equal(shouldDismiss(direction * 50, 0, direction, 844), false);
    assert.equal(shouldDismiss(direction * 50, direction * 800, direction, 844), true);
    assert.equal(shouldDismiss(direction * 210, -direction * 420, direction, 844), false);
    assert.equal(shouldDismiss(direction * 210, 0, direction, 844), true);
    assert.equal(shouldDismiss(-direction * 200, 0, direction, 844), false);
  }
});

test('pinching and panning leave the exact point under the fingers', () => {
  const world = new World(gallery(20), 1120, 800);
  const anchor = world.world(154, 676);
  for (const zoom of [1.73, 4, 0.007, 0.5]) {
    world.pin(anchor, 73, 339, zoom);
    const p = world.screen(anchor);
    near(p.x, 73);
    near(p.y, 339);
    assert.ok(world.camera.zoom <= 2.5 && world.camera.zoom > 0);
  }
  world.zoomBy(1.3);
  world.zoomBy(1.3);
  settle(world);
  near(world.camera.zoom, 0.5 * 1.3 * 1.3);
});

test('throws are bounded in screen pixels and reduced motion stops every simulation', () => {
  const world = new World(gallery(6), 380, 790);
  for (const zoom of [0.2, 2]) {
    world.camera.zoom = zoom;
    const item = world.items[0];
    const start = world.screen(item);
    world.toss(item, 9999, -9999);
    world.step(0.01);
    assert.ok(world.screen(item).x > start.x);
    settle(world);
    const end = world.screen(item);
    near(Math.hypot(start.x - end.x, start.y - end.y), 0.38 * world.width);
    world.toss(world.camera, 100, 300);
    world.reduced = true;
    assert.equal(world.step(0.01), false);
    world.toss(item, -999, 999);
    world.fit();
    assert.equal(world.moves.size, 0);
    world.reduced = false;
  }
});

test('fitted layouts reserve room for the dock, captions, and a mix of real windows', () => {
  for (const [w, h] of [[320, 597], [390, 844], [844, 390], [768, 1024], [1360, 880]]) {
    for (const count of [1, 2, 3, 4, 5, 6, 9, 12, 13, 20, 80]) {
      const world = new World(gallery(count), w, h);
      for (let live = 0; live <= Math.min(windowLimit, count); live++) {
        if (live) world.items[live - 1].live = true;
        world.arrange();
        settle(world);
        const area = bounds(world.items);
        near(area.x, world.camera.x);
        near(area.y, world.camera.y);
        assert.ok(area.w * world.camera.zoom <= world.available.w + 1e-6);
        assert.ok(area.h * world.camera.zoom <= world.available.h + 1e-6);
        const rectangles = world.items.map(item => bounds([item]));
        for (const [i, a] of rectangles.entries()) {
          for (const b of rectangles.slice(i + 1)) {
            assert.ok(Math.abs(a.x - b.x) >= (a.w + b.w) / 2 || Math.abs(a.y - b.y) >= (a.h + b.h) / 2);
          }
        }
      }
    }
  }
});

test('phone glances can pair up and a live tool gets the width of a row', () => {
  const world = new World(gallery(6), 390, 844);
  assert.ok(world.items.some(item => faceSize(item).w < glance.w));
  const item = world.items[3];
  item.live = true;
  world.arrange(true);
  assert.equal(item.w, 354);
  assert.ok(world.box(item, 'window').w > 265);
  const before = placement(item);
  world.resize(item, before, 73, 190);
  near(item.x - item.w / 2, before.x - before.w / 2);
  near(item.y - item.h / 2, before.y - before.h / 2);
  world.remember([before]);
  world.arrange(true);
  const copy = new World(gallery(6), 844, 390, world.snapshot()).byID.get(item.id);
  assert.equal(copy.w, item.w);
  assert.equal(copy.h, item.h);
  assert.equal(copy.live, true);
});

test('layout undo and redo keep live documents intact and history is bounded', () => {
  const world = new World(gallery(3), 900, 680);
  const item = world.items[1];
  const original = item.x;
  world.remember([item]);
  item.x += 160;
  world.undo();
  settle(world);
  near(item.x, original);
  world.undo(true);
  settle(world);
  near(item.x, original + 160);
  item.hidden = true;
  world.remember([item]);
  item.hidden = false;
  item.live = true;
  world.undo();
  assert.equal(item.hidden, false);
  assert.equal(item.live, true);
  for (let i = 0; i < 40; i++) world.remember([item]);
  assert.equal(world.past.length, 30);
  assert.equal(world.future.length, 0);
});

test('restore takes titles and membership from the fresh index, clamps counts and ignores malformed data', () => {
  const original = new World(gallery(8), 1280, 760);
  original.remember(original.items);
  const saved = original.snapshot();
  for (const item of saved.items) item.live = true;
  saved.items[0].hidden = true;
  saved.items[2].w = 8000;
  saved.items[2].h = 50;
  saved.items[2].sized = true;
  saved.items[4].x = '4';
  saved.items.push(null, { id: 'gone', hidden: false, x: 0, y: 0, live: true });
  saved.camera.zoom = -1;
  saved.fitted = false;
  const entries = gallery(9);
  entries[2].title = 'Changed title';
  const world = new World(entries, 780, 580, saved);
  assert.equal(world.byID.has('gone'), false);
  assert.equal(world.items[2].title, 'Changed title');
  assert.equal(world.items[0].live, false);
  assert.equal(world.items.filter(item => item.live).length, windowLimit);
  assert.equal(world.items[2].w, 1200);
  assert.equal(world.items[2].h, 228);
  assert.ok(world.camera.zoom > 0);
  assert.ok(world.items.every(item => Number.isFinite(item.x) && Number.isFinite(item.y)));
  assert.ok(!JSON.stringify(world.snapshot()).includes('Changed title'));
});

test('alignment follows visible centers and edges in screen pixels without catching a fast throw', () => {
  const neighbor = { live: true, x: 290, y: 125, w: 400, h: 250 };
  const item = { x: 240, y: 480, faceWidth: 288 };
  const original = { ...item };
  assert.ok(!align(item, [neighbor], 1, 0, 0).vertical, 'outside the six pixel range');
  const snap = align(item, [item, neighbor], 0.5, 0, 0);
  assert.equal(snap.vertical.at, 90);
  assert.equal(item.x - 144, 90);
  assert.equal(item.y, 480);
  assert.equal(snap.horizontal, undefined);
  const thrown = { ...original, y: 126 };
  const guides = align(thrown, [neighbor], 0.5, 750, 50);
  assert.equal(guides.vertical, undefined);
  assert.equal(thrown.x, 240);
  assert.equal(thrown.y, 125);
  assert.equal(align(item, [{ ...neighbor, hidden: true }], 1, 0, 0).vertical, undefined);
});

test('a ten-thousand item overview fits on a phone and navigation can reach the last entry', () => {
  const world = new World(gallery(10000), 390, 844);
  const area = bounds(world.items);
  assert.ok(area.w * world.camera.zoom <= world.available.w + 0.001);
  assert.ok(area.h * world.camera.zoom <= world.available.h + 0.001);
  const last = world.items.at(-1);
  world.reveal(last, true);
  settle(world);
  near(world.screen(last).x, 195);
  assert.ok(world.camera.zoom >= 1);
  const saved = world.snapshot();
  assert.ok(JSON.stringify(saved).length < 150);
  const restored = new World(gallery(10000), 390, 844, saved);
  assert.deepEqual(restored.camera, world.camera);
  near(restored.screen(restored.items.at(-1)).x, 195);
});

test('new arrivals preserve hand-placed anchors, even after temporarily hiding everything', () => {
  const world = new World(gallery(3), 980, 690);
  world.remember(world.items);
  world.items[0].x = -326;
  world.items[2].y = 819;
  const copy = new World(gallery(7), 980, 690, world.snapshot());
  assert.equal(copy.items[0].x, -326);
  assert.equal(copy.items[2].y, 819);
  assert.ok(copy.items[3].y > 819);
  copy.items.forEach(i => { i.hidden = true; });
  copy.fit();
  assert.equal(bounds(copy.items), null);
  assert.equal(new World([], 300, 600).items.length, 0);
  assert.ok(copy.items.every(i => i.hidden));
});
