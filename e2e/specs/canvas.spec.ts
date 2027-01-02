import { readFileSync } from 'node:fs';
import type { Locator, Page } from '@playwright/test';
import { expect, login, test } from '../fixtures';

test.use({ hasTouch: true });

const counter = readFileSync(new URL('../fixtures/counter.html', import.meta.url), 'utf8');
const piece = (page: Page, name: string) => page.getByRole('article', { name, exact: true });
const tool = (item: Locator) => item.frameLocator('.runner iframe').frameLocator('#live-artifact-frame');
const full = '.window.ready.full:not(.moving)';
const open = '.window.ready:not(.full):not(.moving)';

for (const cache of [true, false]) {
  test('a returning canvas checks the login and isolates window layouts with picture cache ' + cache, async ({ page, context, artifacts }) => {
    if (!cache) await page.addInitScript(() => {
      if (window === top) Object.defineProperty(crypto, 'subtle', { value: undefined });
    });
    await artifacts.create('<p>Testing</p>', 'Clock');
    await page.goto('/canvas');
    const clock = piece(page, 'Clock');
    await clock.locator('.keep').click();
    await expect(clock.locator(open)).toBeVisible();
    const first = await page.locator('html').getAttribute('data-picture-session');
    await page.evaluate(() => { Object.defineProperty(document, 'cookie', { value: '' }); });
    await login(context);
    await context.clearCookies({ name: 'jigsmith_gallery_recheck' });
    const current = (await context.request.head('/gallery/session')).headers()['x-jigsmith-gallery-session'];
    expect(current).not.toBe(first);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(page.locator('html')).toHaveAttribute('data-picture-session', current);
    await expect(clock.locator('.launch')).toBeVisible();
    await expect(clock.locator('.window')).toHaveCount(0);
  });
}

async function touchInput(page: Page) {
  const client = await page.context().newCDPSession(page);
  return (type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', ...touchPoints: { x: number, y: number, id?: number }[]) =>
    client.send('Input.dispatchTouchEvent', { type, touchPoints });
}

async function center(node: Locator) {
  const box = (await node.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

test('a pinch starting on a touch control zooms without leaving an accidental window', async ({ page, artifacts }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const title of ['Notes', 'Colors', 'Timer', 'Lists', 'Journal', 'Clock']) await artifacts.create('<p>Ready</p>', title);
  await page.goto('/canvas');
  const keep = page.locator('.keep:visible').first();
  await expect(keep).toBeVisible();
  const box = (await keep.boundingBox())!;
  expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(43.99);
  const start = { ...await center(keep), id: 1 };
  const dx = start.x >= 195 ? -1 : 1;
  const thumb = (d: number) => ({ x: start.x + d * dx, y: start.y, id: 2 });
  const before = await page.locator('#zoom').innerText();
  const touch = await touchInput(page);
  // Add and lift one finger at a time, returning from pinch to pan.
  await touch('touchStart', start);
  await touch('touchStart', start, thumb(90));
  for (const distance of [105, 120, 135, 150, 165]) await touch('touchMove', start, thumb(distance));
  await touch('touchEnd', thumb(165));
  await touch('touchEnd');
  await expect(page.locator('#zoom')).not.toHaveText(before);
  await expect(page.locator('.window')).toHaveCount(0);
  await page.locator('#fit').tap();
  await expect(page.locator('#zoom')).toHaveText(before);
  await keep.tap();
  await expect(page.locator(open)).toHaveCount(1);
});

test('a pinch can unmount both touched glances and end over the dock without losing input', async ({ page, artifacts }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const title of ['Notes', 'Colors', 'Timer', 'Lists', 'Journal', 'Clock']) await artifacts.create('<p>Ready</p>', title);
  await page.goto('/canvas');
  const faces = page.locator('.launch');
  await expect(faces).toHaveCount(6);
  const centers = await faces.evaluateAll(nodes => nodes.map(node => {
    const { x, y, width, height } = node.getBoundingClientRect();
    return { x: x + width / 2, y: y + height / 2 };
  }).sort((a, b) => a.y - b.y));
  const a = { ...centers[0], id: 1 }, b = { ...centers[5], id: 2 };
  const dock = await center(page.locator('#dock'));
  const thumb = { x: dock.x + 24, y: dock.y, id: 2 };
  const touch = await touchInput(page);
  await touch('touchStart', a);
  await touch('touchStart', a, b);
  await touch('touchMove', { x: dock.x - 24, y: dock.y, id: 1 }, thumb);
  await expect(page.locator('#overview')).toBeVisible();
  await expect(faces).toHaveCount(0);
  await touch('touchEnd', thumb);
  await touch('touchEnd');
  await page.locator('#fit').click();
  await expect(faces).toHaveCount(6);
  const grab = await center(faces.first());
  await page.mouse.move(grab.x, grab.y);
  await page.mouse.down();
  await page.mouse.move(grab.x + 19, grab.y + 36);
  await expect(page.locator('.piece.held')).toHaveCount(1);
  await page.mouse.up();
  await faces.first().click();
  await expect(page.locator(full)).toBeVisible();
});

test('a held swipe follows the finger, cancels or lands at the exact start without fetching a new glance', async ({ page, artifacts, api }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const title of ['Notes', 'Colors', 'Timer', 'Lists', 'Journal']) await artifacts.create('<p>Ready</p>', title);
  const { id } = await artifacts.create(counter, 'Counter');
  expect((await api.put('/api/artifacts/' + id + '/widget', { data: { body: '<p>Hello</p><script>void 0</script>' } })).ok()).toBeTruthy();
  let requests = 0;
  page.on('request', r => { if (r.url().includes('/widget/viewer/open')) requests++; });
  await page.goto('/canvas');
  const item = piece(page, 'Counter');
  const face = item.locator('.launch');
  await expect(item.locator('.widget-ready')).toBeAttached();
  const initial = await face.boundingBox();
  await face.tap();
  await expect(item.locator(full)).toBeVisible();
  const home = item.locator('.home');
  const touch = await touchInput(page);
  const { x, y } = await center(home);
  await touch('touchStart', { x, y });
  await touch('touchMove', { x: x + 15, y: y - 60 });
  await expect.poll(async () => (await item.locator('.window').boundingBox())!.width).toBeLessThan(385);
  await touch('touchCancel');
  await expect(item.locator(full)).toBeVisible();
  await touch('touchStart', { x, y });
  for (let n = 1; n <= 6; n++) await touch('touchMove', { x: x - n * 4, y: y - n * 35 });
  await touch('touchEnd');
  await expect(item.locator('.window')).toHaveCount(0);
  expect(await face.boundingBox()).toEqual(initial);
  expect(requests).toBe(1);
  await face.tap();
  await expect(item.locator(full)).toBeVisible();
  await page.goBack();
  await expect(item.locator('.window')).toHaveCount(0);
  expect(await face.boundingBox()).toEqual(initial);
});

test('Leave open, expand and return preserve running guests and their unsaved in-memory inputs', async ({ page, artifacts }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const title of ['Music', 'Paint', 'Time', 'Trails', 'Diary', 'Maps']) {
    await artifacts.create('<input aria-label="Draft"><p>Live</p>', title);
  }
  await page.goto('/canvas');
  const diary = piece(page, 'Diary');
  const draft = tool(diary).getByLabel('Draft');
  await diary.locator('.launch').tap();
  await expect(diary.locator(full)).toBeVisible();
  await draft.fill('Today I saw a kingfisher');
  await diary.locator('.leave').tap();
  await expect(diary.locator(open)).toBeVisible();
  await expect(draft).toHaveValue('Today I saw a kingfisher');
  const position = await diary.locator('.window').boundingBox();
  expect(position!.width).toBeGreaterThan(265);
  // Count work in the actual artifact, including its nested frame. An
  // expensive chart must not reflow on every tick of the canvas spring.
  await draft.evaluate(element => {
    element.dataset.resizes = '0';
    window.addEventListener('resize', () => {
      element.dataset.resizes = String(Number(element.dataset.resizes) + 1);
    });
  });
  await diary.locator('.expand').tap();
  await expect(diary.locator(full)).toBeVisible();
  await draft.fill('Two kingfishers');
  await diary.locator('.home').tap();
  await expect(diary.locator(open)).toBeVisible();
  expect(await diary.locator('.window').boundingBox()).toEqual(position);
  await expect(draft).toHaveValue('Two kingfishers');
  expect(Number(await draft.getAttribute('data-resizes'))).toBeLessThanOrEqual(6);
  const paint = piece(page, 'Paint');
  await paint.locator('.launch').tap();
  await expect(paint.locator(full)).toBeVisible();
  await paint.locator('.leave').tap();
  await expect(page.locator(open)).toHaveCount(2);
  await expect(draft).toHaveValue('Two kingfishers');
  await page.reload();
  await expect(page.locator(open)).toHaveCount(2);
  await expect(page.locator('.launch:visible')).toHaveCount(4);
  await paint.locator('.minimize').tap();
  await expect(page.locator('.window')).toHaveCount(1);
  expect(await diary.locator('.window').boundingBox()).toEqual(position);
  await diary.locator('.expand').focus();
  await page.keyboard.press('Enter');
  await expect(diary.locator(full)).toBeVisible();
  await expect(diary.locator('.back')).toBeFocused();
  await diary.locator('.minimize').tap();
  await expect(page.locator('.window')).toHaveCount(0);
  await expect(page.locator('.launch:visible')).toHaveCount(6);
});

test('the returning document can be caught in flight or give way to a different launch', async ({ page, artifacts }) => {
  // Step only canvas frames. The real page, pointer events, history and guest
  // keep running, including on hosts that drop frames during browser tests.
  await page.addInitScript(() => {
    if (self !== top) return;
    const raf = window.requestAnimationFrame.bind(window);
    let tick: FrameRequestCallback | undefined;
    let stopped = false, time = 0;
    window.requestAnimationFrame = cb => {
      if (!stopped || cb.name !== 'frame') return raf(cb);
      tick = cb;
      return 1;
    };
    Object.assign(window, {
      pauseFlight() { stopped = true; time = performance.now(); },
      advanceFlight() {
        for (let n = 0; n < 4; n++) {
          const frame = tick;
          tick = undefined;
          time += 16;
          frame?.(time);
        }
      },
      resumeFlight() { stopped = false; if (tick) raf(tick); tick = undefined; },
    });
  });
  await artifacts.create('<input aria-label="Title">', 'Paper');
  await artifacts.create('<p>Hello</p>', 'Pen');
  await page.goto('/canvas');
  const paper = piece(page, 'Paper');
  const draft = tool(paper).getByLabel('Title');
  await paper.locator('.launch').tap();
  await expect(paper.locator(full)).toBeVisible();
  await draft.fill('Hold onto this');
  const startReturn = async () => {
    await page.evaluate(() => (window as any).pauseFlight());
    await paper.locator('.back').tap();
    await page.waitForFunction(() => !history.state?.canvas);
    await page.evaluate(() => (window as any).advanceFlight());
    await expect(paper.locator('.window.moving')).toBeVisible();
  };
  await startReturn();
  const p = await center(paper.locator('.window'));
  await page.touchscreen.tap(p.x, p.y);
  await page.evaluate(() => (window as any).resumeFlight());
  await expect(paper.locator(full)).toBeVisible();
  await expect(draft).toHaveValue('Hold onto this');
  await startReturn();
  // Let the aperture uncover the next target before touching it.
  await page.evaluate(() => (window as any).advanceFlight());
  const pen = piece(page, 'Pen');
  await pen.locator('.launch').tap();
  await page.evaluate(() => (window as any).resumeFlight());
  await expect(pen.locator(full)).toBeVisible();
  await expect(page.locator('.runner iframe')).toHaveCount(1);
});

test('pending saves pin a viewer and a successful save is in the next real glance and launch', async ({ page, api, artifacts }) => {
  const { id } = await artifacts.create(counter, 'Counter');
  const body = '<output></output><script>document.querySelector("output").textContent=localStorage.getItem("counter")||"0"</script>';
  expect((await api.put('/api/artifacts/' + id + '/widget', { data: { body } })).ok()).toBeTruthy();
  await page.goto('/canvas');
  const item = piece(page, 'Counter');
  await expect(item.locator('.widget-ready')).toBeAttached();
  await item.locator('.launch').click();
  await expect(item.locator(full)).toBeVisible();
  let unpause!: () => void;
  const pending = new Promise<void>(resolve => { unpause = resolve; });
  const path = '/api/artifacts/' + id + '/state';
  await page.route('**' + path, async route => {
    if (route.request().method() === 'PUT') await pending;
    await route.continue();
  });
  const write = page.waitForRequest(r => r.method() === 'PUT' && r.url().endsWith(path));
  try {
    await tool(item).getByRole('button', { name: 'Increment' }).click();
    await write;
    await item.locator('.back').click();
    await expect(page.locator('#notice')).toContainText('unsaved');
    await expect(item.locator(full)).toBeVisible();
    await expect(tool(item).getByLabel('Current counter')).toHaveText('1');
  } finally {
    unpause();
  }
  await expect.poll(async () => (await api.get(path)).json()).toEqual({ counter: '1' });
  await expect(item.frameLocator('.runner iframe').locator('body')).toHaveAttribute('data-canvas-changed', '');
  await item.locator('.back').click();
  await expect(item.locator('.window')).toHaveCount(0);
  await expect(item.frameLocator('.widget-ready').last().locator('output')).toHaveText('1');
  await item.locator('.launch').click();
  await expect(tool(item).getByLabel('Startup counter')).toHaveText('1');
});

test('placing a glance near a row shows the aligned edge and Alt releases it', async ({ page, artifacts }) => {
  await page.setViewportSize({ width: 1150, height: 690 });
  for (const title of ['Left', 'Right']) await artifacts.create('<p>Ready</p>', title);
  await page.goto('/canvas');
  const glance = piece(page, 'Left').locator('.launch');
  const { x, y } = await center(glance);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 50, y + 3);
  const guide = page.locator('#horizontal');
  await expect(guide).toBeVisible();
  expect((await center(glance)).y).toBeCloseTo(y, 0);
  await page.keyboard.down('Alt');
  await page.mouse.move(x + 51, y + 4);
  await expect(guide).toBeHidden();
  expect((await center(glance)).y).toBeCloseTo(y + 4, 0);
  await page.mouse.up();
  await page.keyboard.up('Alt');
  await expect(page.locator('.window')).toHaveCount(0);
});

test('move, resize, undo, hide and find persist without deleting library items', async ({ page, artifacts }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const title of ['Ink', 'Paper', 'Scissors']) await artifacts.create('<p>Ready</p>', title);
  await page.goto('/canvas');
  const ink = piece(page, 'Ink');
  const face = ink.locator('.launch');
  const before = await center(face);
  await page.mouse.move(before.x, before.y);
  await page.mouse.down();
  await page.mouse.move(before.x - 76, before.y - 62, { steps: 4 });
  await expect(ink).toHaveClass(/held/);
  await page.mouse.up();
  await expect(ink.locator('.window')).toHaveCount(0);
  const moved = await center(face);
  expect(moved.x).toBeCloseTo(before.x - 76, 0);
  await page.locator('#undo').click();
  expect((await center(face)).x).toBeCloseTo(before.x, 0);
  await page.locator('#redo').click();
  await page.reload();
  await expect(face).toBeVisible();
  expect((await center(face)).x).toBeCloseTo(moved.x, 0);
  await face.focus();
  await page.keyboard.press('Enter');
  await expect(ink.locator(full)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(face).toBeFocused();
  await page.keyboard.press('/');
  await page.locator('#filter').fill('Sciss');
  await page.locator('#results .hide-item').click();
  await page.keyboard.press('Escape');
  await expect(piece(page, 'Scissors')).toHaveCount(0);
  await page.reload();
  await page.locator('#canvas-find').click();
  await page.locator('#filter').fill('Sciss');
  await page.locator('#results .add-item').click();
  const scissors = piece(page, 'Scissors');
  await expect(scissors.locator('.launch')).toBeFocused();
  await scissors.locator('.keep').click();
  await expect(scissors.locator(open)).toBeVisible();
  const window = scissors.locator('.window');
  const width = (await window.boundingBox())!.width;
  await scissors.locator('.resize').focus();
  await page.keyboard.press('Shift+ArrowRight');
  await expect.poll(async () => (await window.boundingBox())!.width).toBeGreaterThan(width + 45);
  await page.locator('#undo').click();
  expect((await window.boundingBox())!.width).toBeCloseTo(width, 0);
  await expect(tool(scissors).getByText('Ready')).toBeVisible();
});

test('an interrupted load cannot resurrect a dismissed window, and a missing document can retry', async ({ page, artifacts }) => {
  const { id } = await artifacts.create('<p>Reading</p>', 'Book');
  let resume!: () => void;
  const pending = new Promise<void>(resolve => { resume = resolve; });
  let attempts = 0;
  const path = '**/artifacts/' + id + '?canvas=1';
  await page.route(path, async route => {
    attempts++;
    if (attempts === 1) await pending;
    if (attempts === 2) return route.fulfill({ status: 404, body: 'Missing' });
    await route.continue();
  });
  await page.goto('/canvas');
  const book = piece(page, 'Book');
  await book.locator('.launch').click();
  await expect.poll(() => attempts).toBe(1);
  await book.locator('.back').click();
  await expect(book.locator('.window')).toHaveCount(0);
  resume();
  await book.locator('.launch').click();
  await expect(book.locator('.problem')).toBeVisible();
  await book.locator('.retry').click();
  await expect(tool(book).getByText('Reading')).toBeVisible();
  expect(attempts).toBe(3);
});

test('large libraries have a bounded preview set, pinch to an overview and sleep at rest', async ({ page, api, artifacts }) => {
  await page.addInitScript(() => {
    if (self !== top) return;
    const raf = window.requestAnimationFrame.bind(window);
    (window as any).ticks = 0;
    window.requestAnimationFrame = cb => raf(t => {
      if (cb.name === 'frame') (window as any).ticks++;
      cb(t);
    });
  });
  for (let n = 0; n < 30; n++) {
    const { id } = await artifacts.create('<p>Ready</p>', 'Item ' + n);
    expect((await api.put('/api/artifacts/' + id + '/widget', { data: { body: '<p>' + n + '</p><script>void 0</script>' } })).ok()).toBeTruthy();
  }
  await page.goto('/canvas');
  await expect(page.locator('.widget-ready')).toHaveCount(8);
  await expect(page.locator('.card-widget iframe')).toHaveCount(8);
  await expect(page.locator('.piece')).toHaveCount(30);
  const before = await page.evaluate(() => (window as any).ticks);
  await page.waitForTimeout(350);
  expect(await page.evaluate(() => (window as any).ticks)).toBe(before);
  const touch = await touchInput(page);
  await touch('touchStart', { x: 150, y: 312 }, { x: 1010, y: 312 });
  await touch('touchMove', { x: 515, y: 312 }, { x: 645, y: 312 });
  await touch('touchEnd');
  await expect(page.locator('#overview')).toBeVisible();
  await expect(page.locator('.piece')).toHaveCount(0);
  await page.locator('#canvas-find').click();
  await page.locator('#filter').fill('Item 0');
  await page.keyboard.press('Enter');
  await expect(piece(page, 'Item 0').locator('.widget-ready')).toBeAttached();
  await expect(piece(page, 'Item 0').locator('.launch')).toBeFocused();
  expect(await page.locator('.card-widget iframe').count()).toBeLessThanOrEqual(8);
});

test('a finder result is interactive even when a large display stays in overview at 100%', async ({ page, artifacts }) => {
  await page.setViewportSize({ width: 2560, height: 1440 });
  await artifacts.create('<p>Found</p>', 'Selected');
  // Pad the real artifact with enough titles for an overview at actual
  // size. Only the selected result needs a running guest.
  await page.addInitScript(() => {
    if (window !== top) return;
    const observer = new MutationObserver(() => {
      const catalog = document.querySelector('#catalog');
      if (!catalog?.textContent) return;
      observer.disconnect();
      const [selected] = JSON.parse(catalog.textContent);
      const entries = Array.from({ length: 1000 }, (_, i) => i === 512 ? selected :
        { id: 'pad-' + i, title: 'Pad ' + i, hue: 214, initials: 'P' });
      catalog.textContent = JSON.stringify(entries);
    });
    observer.observe(document, { childList: true, subtree: true });
  });
  await page.goto('/canvas');
  await expect(page.locator('#overview')).toBeVisible();
  await page.locator('#canvas-find').click();
  await page.locator('#filter').fill('Selected');
  await page.keyboard.press('Enter');
  const selected = piece(page, 'Selected');
  await expect(selected.locator('.launch')).toBeFocused();
  await expect(page.locator('#overview')).toBeVisible();
  await expect(page.locator('.piece')).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(tool(selected).getByText('Found')).toBeVisible();
});

test('a fourth permanent window requires a free slot, but a fourth temporary launch still works', async ({ page, artifacts }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const titles = ['One', 'Two', 'Three', 'Four'];
  for (const title of titles) await artifacts.create('<p>Ready</p>', title);
  await page.goto('/canvas');
  for (const name of titles.slice(0, 3)) {
    const item = piece(page, name);
    await item.locator('.keep').click();
    await expect(item.locator(open)).toBeVisible();
  }
  const other = piece(page, 'Four');
  await other.locator('.keep').click();
  await expect(page.locator('#notice')).toContainText('Three windows');
  await expect(page.locator('.window')).toHaveCount(3);
  await other.locator('.launch').click();
  await expect(other.locator(full)).toBeVisible();
  await expect(tool(other).getByText('Ready')).toBeVisible();
  await other.locator('.back').click();
  await expect(page.locator(open)).toHaveCount(3);
  await piece(page, 'One').locator('.minimize').click();
  await other.locator('.keep').click();
  await expect(other.locator(open)).toBeVisible();
});
