/* The phone's conversation sheet: which size a gesture ends at, what it asks the
 * shell for, and what makes room for what. How it looks is the stylesheet's. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSheet } from './modify-sheet.js';

const HEIGHT = 700;
const CLOSED = 560;
const HALF = 308;
const FULL = 44;

function part() {
  const handlers = {};
  return {
    clientHeight: 0, scrollHeight: 0, scrollTop: 0,
    fire(type, event = {}) {
      let stopped = false;
      const fired = { target: this, currentTarget: this, preventDefault() {}, stopImmediatePropagation() { stopped = true; }, ...event };
      for (const handler of handlers[type] ?? []) if (!stopped) handler(fired);
      if (type.includes('pointer') && this !== globalThis.window) globalThis.window.fire(type, { target: this, ...event });   // it bubbles
    },
    on(type, handler) { (handlers[type] ||= []).push(handler); },
    closest: () => null
  };
}

// Reduced motion: a move is over as soon as it begins, so tests see where it ends.
function build({ height = HEIGHT, still = true, words = 0, hangs = false } = {}) {
  const page = part();
  globalThis.window = Object.assign(page, { innerHeight: height });
  const classes = new Set();
  const vars = {};
  const asked = [];
  const handle = part();
  const header = part();
  const at = { bar: CLOSED, used: true };
  const root = {
    dataset: {},
    classList: { add: (...names) => names.forEach((name) => classes.add(name)), remove: (...names) => names.forEach((name) => classes.delete(name)) },
    style: { setProperty: (name, value) => { vars[name] = value; } }
  };
  const edge = () => parseFloat(vars['--sheet-top']) + parseFloat(vars['--sheet-offset']);
  // As a browser lays it out: as tall as the sheet, and scrolled no further than it goes.
  let scrolled = 0;
  const scroller = {
    ...part(),
    get clientHeight() { return words ? HEIGHT - (parseFloat(vars['--sheet-top']) || 0) : 0; },
    get scrollHeight() { return Math.max(words, this.clientHeight); },
    get scrollTop() { return scrolled = Math.min(scrolled, this.scrollHeight - this.clientHeight); },
    set scrollTop(to) { scrolled = Math.max(0, Math.min(to, this.scrollHeight - this.clientHeight)); }
  };
  const sheet = createSheet({
    root, handle, header, scroller, inUse: () => at.used, hangs: () => hangs,
    ground: { getBoundingClientRect: () => ({ top: edge() }) },
    listen: (target, type, handler) => target.on(type, handler),
    barTop: () => at.bar, reducedMotion: () => still,
    onOpen: () => { asked.push('open'); sheet.show(true); },
    onClose: () => { asked.push('close'); sheet.show(false); }
  });
  // Pulls the handle by `dy` over `ms`, resting `hold` ms before letting go.
  let now = 1000;
  function pull(dy, ms, hold = 0) {
    const at = (share) => ({ pointerId: 1, button: 0, clientX: 180, clientY: 500 + dy * share, timeStamp: now + ms * share });
    handle.fire('pointerdown', at(0));
    for (let share = 0.1; share < 1.01; share += 0.1) handle.fire('pointermove', at(share));
    handle.fire('pointerup', { ...at(1), timeStamp: now + ms + hold });
    handle.fire('click');                          // as a browser does
    now += 5000;
  }
  // Where the first word is drawn.
  const firstWord = () => edge() + parseFloat(vars['--sheet-shift']) - scroller.scrollTop;
  return { sheet, header, page, at, vars, classes, scroller, firstWord, handle, root, pull, asked, edge, size: () => root.dataset.sheet ?? 'closed' };
}

test('a slow pull lands on the nearest size', () => {
  const { pull, size, asked } = build();
  pull(-40, 800, 200);
  assert.equal(size(), 'closed');
  pull(-240, 800, 200);
  assert.equal(size(), 'half');
  pull(-240, 800, 200);
  assert.equal(size(), 'full');
  pull(500, 800, 200);
  assert.equal(size(), 'closed');
  assert.deepEqual(asked, ['open', 'close', 'open', 'close']);
});

test('let go while still moving, it goes on that way', () => {
  const { pull, size } = build();
  pull(-40, 120);
  assert.equal(size(), 'half');
  pull(-40, 120);
  assert.equal(size(), 'full');
  pull(40, 120);
  assert.equal(size(), 'half');
  pull(40, 120);
  assert.equal(size(), 'closed');
});

test('the words stand still, or hang from the edge, and never jump', () => {
  for (const [hangs, scrollTop] of [[false, 300], [false, 200], [true, 0], [true, 200], [true, 608]]) {
    const { sheet, scroller, handle, edge, firstWord } = build({ words: 1000, hangs });
    sheet.show(true);
    scroller.scrollTop = scrollTop;
    const at = (clientY) => ({ pointerId: 1, button: 0, clientY, timeStamp: clientY });
    handle.fire('pointerdown', at(1000));
    let before = [edge(), firstWord()];
    for (let y = 994; y > 720; y -= 10) {
      handle.fire('pointermove', at(y));
      const moved = Math.abs(firstWord() - before[1]);
      if (scrollTop === 300) assert.equal(moved, 0, 'there are words above to uncover');
      assert.ok(moved <= Math.abs(edge() - before[0]), `${scrollTop}: ${moved}`);
      before = [edge(), firstWord()];
    }
    handle.fire('pointerup', at(700));
    assert.equal(edge(), FULL);
    assert.ok(Math.abs(firstWord() - before[1]) <= Math.abs(edge() - before[0]));
  }
});

test('a cancelled pull goes back to where it was taken from', () => {
  const { sheet, handle, size } = build();
  sheet.show(true);
  handle.fire('pointerdown', { pointerId: 1, button: 0, clientY: 300, timeStamp: 0 });
  handle.fire('pointermove', { pointerId: 1, clientY: 100, timeStamp: 50 });
  handle.fire('pointercancel', { pointerId: 1, clientY: 100, timeStamp: 60 });
  assert.equal(size(), 'half');
});

test('only the click a drag ends in is the drag\u2019s', () => {
  const { pull, handle, size } = build();
  pull(-240, 800, 200);
  assert.equal(size(), 'half');
  handle.fire('pointerdown', { pointerId: 1, button: 0, clientY: 300, timeStamp: 9000 });
  handle.fire('pointerup', { pointerId: 1, clientY: 300, timeStamp: 9020 });
  handle.fire('click');
  assert.equal(size(), 'full', 'a tap straight after is obeyed');
});

test('a tap on a moving sheet is a tap on where it was going', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { sheet, handle, size } = build({ still: false });
  const press = () => {
    handle.fire('pointerdown', { pointerId: 1, button: 0, clientY: 400, timeStamp: 100 });
    assert.equal(sheet.isMoving(), true, 'it waits under the finger');
    t.mock.timers.tick(1000);
    assert.equal(sheet.isMoving(), true);
    handle.fire('pointerup', { pointerId: 1, clientY: 402, timeStamp: 1100 });
  };
  sheet.show(true);
  press();
  handle.fire('click');
  assert.equal(size(), 'full', 'on its way to half, a tap asks for full');
  press();                                         // and with no click to follow
  t.mock.timers.tick(1000);
  assert.equal(size(), 'full');
  assert.equal(sheet.isMoving(), false, 'let go, it arrives');
});

test('a tap opens it, then goes between half and full', () => {
  const { handle, size, edge } = build();
  handle.fire('click');
  assert.equal(size(), 'half');
  assert.equal(edge(), HALF);
  handle.fire('click');
  assert.equal(size(), 'full');
  assert.equal(edge(), FULL);
  handle.fire('click');
  assert.equal(size(), 'half');
});

test('it opens at the size last picked, and a size asked for is not a pick', () => {
  const { sheet, handle, size } = build();
  sheet.show(true, 'full');
  sheet.show(false);
  sheet.show(true);
  assert.equal(size(), 'half');
  handle.fire('click');
  sheet.show(false);
  sheet.show(true);
  assert.equal(size(), 'full');
});

test('the keyboard takes the half the artifact was showing in, and gives it back', () => {
  const { sheet, edge, size } = build();
  sheet.show(true);
  assert.equal(edge(), HALF);
  sheet.layout({ keyboardInset: 280 });
  assert.equal(edge(), FULL);
  assert.equal(sheet.coversArtifact(), true);
  sheet.layout({ keyboardInset: 0 });
  assert.equal(edge(), HALF);
  assert.equal(size(), 'half');
  assert.equal(sheet.coversArtifact(), false);
});

test('a short window has no half, and a tap there closes it', () => {
  const { handle, edge, size } = build({ height: 375 });
  handle.fire('click');
  assert.equal(edge(), FULL);
  handle.fire('click');
  assert.equal(size(), 'closed');
});

test('the arrow keys step through the sizes', () => {
  const { handle, size } = build();
  handle.fire('keydown', { key: 'ArrowUp' });
  assert.equal(size(), 'half');
  handle.fire('keydown', { key: 'ArrowUp' });
  assert.equal(size(), 'full');
  handle.fire('keydown', { key: 'ArrowDown' });
  handle.fire('keydown', { key: 'ArrowDown' });
  assert.equal(size(), 'closed');
});

const press = (clientY, timeStamp) => ({ pointerId: 1, button: 0, clientY, timeStamp });

test('closed from elsewhere mid-drag, it stays closed whatever the finger does next', () => {
  const { sheet, handle, size } = build();
  sheet.show(true);
  handle.fire('pointerdown', press(300, 0));
  handle.fire('pointermove', press(150, 50));
  sheet.show(false);
  handle.fire('pointermove', press(60, 100));
  handle.fire('pointerup', press(60, 400));
  assert.equal(size(), 'closed');
  assert.equal(sheet.coversArtifact(), false);
  assert.equal(sheet.isMoving(), false);
});

test('a question mid-drag takes the sheet from the finger', () => {
  const { sheet, handle, size, asked } = build();
  sheet.show(true);
  handle.fire('pointerdown', press(300, 0));
  handle.fire('pointermove', press(450, 50));
  sheet.raise();
  handle.fire('pointermove', press(560, 100));
  handle.fire('pointerup', press(560, 120));
  assert.equal(size(), 'full');
  assert.deepEqual(asked, [], 'and it is not put away');
});

test('a window that stops having a sheet drops the drag', () => {
  const { sheet, handle, at, size } = build();
  sheet.show(true);
  handle.fire('pointerdown', press(300, 0));
  handle.fire('pointermove', press(150, 50));
  at.used = false;
  sheet.show(false);
  handle.fire('pointerup', press(60, 400));
  assert.equal(size(), 'closed');
});

test('a tall message leaves no half, and never an open sheet with nothing on it', () => {
  const { sheet, at, edge, vars } = build();
  at.bar = HALF + 30;
  sheet.show(true);
  assert.equal(edge(), FULL);
  assert.equal(vars['--sheet-words'], '1');
  assert.equal(vars['--sheet-bar'], '0');
});

test('words left part way are where they were after a pull that comes back', () => {
  for (const hangs of [false, true]) {
    for (const cancelled of [false, true]) {
      const { sheet, scroller, handle, size, firstWord } = build({ words: 1000, hangs });
      sheet.show(true);
      scroller.scrollTop = 200;
      const before = firstWord();
      handle.fire('pointerdown', press(1000, 0));
      handle.fire('pointermove', press(900, 400));
      handle.fire('pointermove', press(960, 800));
      handle.fire(cancelled ? 'pointercancel' : 'pointerup', press(960, 1200));
      assert.equal(size(), 'half');
      assert.equal(firstWord(), before, `hangs ${hangs}, cancelled ${cancelled}`);
      // And all the way up, and back.
      handle.fire('click');
      handle.fire('click');
      handle.fire('click');
      assert.equal(size(), 'half');
      assert.equal(firstWord(), before);
    }
  }
});

test('a press on the header that ends outside it is over', () => {
  const { sheet, header, page, root } = build();
  const held = [];
  root.classList.remove = ((remove) => (...names) => { if (names.includes('modify-sheet-held')) held.push('dropped'); remove(...names); })(root.classList.remove);
  sheet.show(true);
  header.fire('pointerdown', press(360, 0));
  page.fire('pointermove', press(364, 20));
  page.fire('pointerup', press(364, 40));
  assert.deepEqual(held, ['dropped']);
  assert.equal(sheet.isMoving(), false);
});

test('a tap on the header around its controls resizes too', () => {
  const { sheet, header, size } = build();
  sheet.show(true);
  header.fire('click', { target: { closest: () => null } });
  assert.equal(size(), 'full');
  header.fire('click', { target: { closest: (selector) => (selector === 'button' ? {} : null) } });
  assert.equal(size(), 'full', 'a control keeps its own click');
});

test('the arrow keys take every size there is, and only those', () => {
  const short = build({ height: 375 });
  short.at.bar = 300;
  short.handle.fire('keydown', { key: 'ArrowUp' });
  assert.equal(short.edge(), FULL);
  short.handle.fire('keydown', { key: 'ArrowDown' });
  assert.equal(short.size(), 'closed', 'one step: there is no half to stop at');

  const tall = build();
  tall.handle.fire('click');
  tall.handle.fire('click');
  tall.sheet.show(false);
  tall.handle.fire('keydown', { key: 'ArrowUp' });
  assert.equal(tall.size(), 'half', 'though it was last left full');
});

test('a finger that lands on something in the header drags all the same', () => {
  const { sheet, header, size } = build();
  const status = part();
  sheet.show(true);
  header.fire('pointerdown', { ...press(330, 0), target: status });
  header.fire('pointermove', { ...press(300, 50), target: status });
  header.fire('lostpointercapture', { pointerId: 1, target: status }); // the header has it now
  header.fire('pointermove', press(150, 200));
  header.fire('pointermove', press(80, 400));
  header.fire('pointerup', press(80, 700));
  assert.equal(size(), 'full');
});

test('losing the finger for good puts the sheet back', () => {
  const { sheet, header, size, edge } = build();
  sheet.show(true);
  header.fire('pointerdown', press(330, 0));
  header.fire('pointermove', press(80, 50));
  header.fire('lostpointercapture', { pointerId: 1 });
  assert.equal(size(), 'half');
  assert.equal(edge(), HALF);
});

test('caught as it closes, then left without a sheet, nothing is still moving', () => {
  const { sheet, handle, at, classes, size } = build({ still: false });
  sheet.show(true);
  sheet.show(false);
  handle.fire('pointerdown', press(400, 0));
  at.used = false;
  sheet.show(false);
  assert.deepEqual([...classes], []);
  assert.equal(sheet.isMoving(), false);
  handle.fire('pointerup', press(400, 100));
  assert.equal(size(), 'closed');
  assert.deepEqual([...classes], []);
});

test('taken apart mid-drag, it leaves nothing on the page', () => {
  const { sheet, handle, classes } = build({ still: false });
  sheet.show(true);
  handle.fire('pointerdown', press(300, 0));
  handle.fire('pointermove', press(200, 50));
  sheet.dispose();
  assert.deepEqual([...classes], []);
});

test('a flick goes one size, however fast', () => {
  const { sheet, pull, size } = build();
  pull(-120, 60);
  assert.equal(size(), 'half');
  sheet.raise();
  pull(150, 100);
  assert.equal(size(), 'half');
  pull(100, 60);
  assert.equal(size(), 'closed');
});

test('opened still, it is there at once; closing it then moves', () => {
  const { sheet, edge, size } = build({ still: false });
  sheet.show(true, 'half', { still: true });
  assert.equal(size(), 'half');
  assert.equal(edge(), HALF);
  assert.equal(sheet.isMoving(), false);
  sheet.show(false, 'half', { still: true });
  assert.equal(sheet.isMoving(), true);
  sheet.dispose();
});
