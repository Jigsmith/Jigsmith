import { readFileSync } from 'node:fs';
import type { Locator, Page, Route } from '@playwright/test';
import { expect, login, test } from '../fixtures';

test.use({ hasTouch: true });

const counter = readFileSync(new URL('../fixtures/counter.html', import.meta.url), 'utf8');
const counterGlance = '<output></output><script>document.querySelector("output").textContent=localStorage.getItem("counter")||"0"</script>';
const piece = (page: Page, name: string) => page.getByRole('article', { name, exact: true });
const tool = (item: Locator) => item.frameLocator('.runner iframe').frameLocator('#live-artifact-frame');
const full = '.window.ready.full:not(.moving)';
const open = '.window.ready:not(.full):not(.moving)';

for (const cache of [true, false]) {
  test.describe('picture cache ' + cache, () => {
    test.beforeEach(async ({ page }) => {
      if (!cache) await page.addInitScript(() => {
        if (window === top) Object.defineProperty(crypto, 'subtle', { value: undefined });
      });
    });

    test('a returning canvas checks the login and isolates window layouts', async ({ page, context, artifacts }) => {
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

    test('an interrupted login check conceals a pending save without unloading the window', async ({ page, context, artifacts, api }) => {
      const { id } = await artifacts.create(counter + '<input aria-label="Draft">', 'Saving');
      await context.clearCookies({ name: 'jigsmith_gallery_recheck' });
      await page.goto('/canvas');
      const item = piece(page, 'Saving');
      await item.locator('.keep').tap();
      await expect(item.locator(open)).toBeVisible();
      const draft = tool(item).getByLabel('Draft');
      await draft.fill('Unfinished');
      const path = '/api/artifacts/' + id + '/state';
      let resume!: () => void;
      const hold = new Promise<void>(resolve => { resume = resolve; });
      await page.route('**' + path, async route => {
        if (route.request().method() === 'PUT') await hold;
        await route.continue();
      });
      const save = page.waitForRequest(r => r.method() === 'PUT' && r.url().endsWith(path));
      try {
        await tool(item).getByRole('button', { name: 'Increment' }).click();
        await save;
        await page.route('**/gallery/session', route => route.abort('internetdisconnected'), { times: 1 });
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
        const retry = page.locator('#canvas-reconnect');
        await expect(retry).toBeVisible();
        await expect(page.locator('#stage')).toBeHidden();
        await page.keyboard.press('Escape');
        await expect(retry).toBeVisible();
        if (cache) await retry.getByRole('button').click();
        else await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await expect(retry).toBeHidden();
        await expect(draft).toHaveValue('Unfinished');
        await item.locator('.minimize').tap();
        await expect(page.locator('#notice')).toContainText('unsaved');
        await expect(item.locator(open)).toBeVisible();
      } finally {
        resume();
      }
      await expect.poll(async () => (await api.get(path)).json()).toEqual({ counter: '1' });
    });
  });
}

test('an unconfirmed login from a deleted artifact’s error page preserves running drafts', async ({ page, api, artifacts }) => {
  await artifacts.create('<input aria-label="Draft">', 'Notebook');
  const created = await api.post('/api/artifacts', { data: { title: 'Removed', body: '<p>Old</p>' } });
  expect(created.status()).toBe(201);
  const data = await created.json();
  const id = (data.artifact ?? data).id;
  try {
    await page.goto('/canvas');
    await expect(piece(page, 'Removed').locator('.launch')).toBeVisible();
  } finally {
    expect((await api.delete('/api/artifacts/' + id)).ok()).toBeTruthy();
  }
  const notebook = piece(page, 'Notebook');
  await notebook.locator('.keep').click();
  await expect(notebook.locator(open)).toBeVisible();
  const draft = tool(notebook).getByLabel('Draft');
  await draft.fill('Unfinished');
  let navigations = 0;
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations++; });
  // Only the actual 404 in the nested viewer fails its login check.
  // Its unconfirmed marker must be verified by the top-level canvas.
  await page.route('**/gallery/session', route => route.request().frame() === page.mainFrame()
    ? route.continue() : route.abort('internetdisconnected'));
  const checked = page.waitForResponse(r => r.url().endsWith('/gallery/session') && r.frame() === page.mainFrame());
  const removed = piece(page, 'Removed');
  await removed.locator('.keep').click();
  expect((await checked).status()).toBe(204);
  await expect(removed.locator('.problem')).toBeVisible();
  await expect(draft).toHaveValue('Unfinished');
  expect(navigations).toBe(0);
});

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
  // Browsers can suppress the synthesized click on the first tap after
  // a flick. Only the touch and pointer events are guaranteed.
  await page.evaluate(() => document.addEventListener('touchend', e => e.preventDefault(), { once: true, passive: false }));
  await face.tap();
  await expect(item.locator(full)).toBeVisible();
  await page.goBack();
  await expect(item.locator('.window')).toHaveCount(0);
  expect(await face.boundingBox()).toEqual(initial);
});

// Count work inside the actual artifact. A chart in that document should
// not have to reflow on every tick of the canvas spring.
function watchGuestSize(input: Locator) {
  return input.evaluate(element => {
    element.dataset.resizes = '0';
    window.addEventListener('resize', () => {
      element.dataset.resizes = String(Number(element.dataset.resizes) + 1);
    });
    return [innerWidth, innerHeight];
  });
}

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
  await watchGuestSize(draft);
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

test('returning to the canvas preserves a live form’s own navigation without growing history', async ({ page, artifacts }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await artifacts.create('<input aria-label="Draft"><a href="#step-2">Next</a>', 'Form');
  await page.goto('/canvas');
  const item = piece(page, 'Form');
  const draft = tool(item).getByLabel('Draft');
  await item.locator('.keep').tap();
  await expect(item.locator(open)).toBeVisible();
  await item.locator('.expand').tap();
  await expect(item.locator(full)).toBeVisible();
  await draft.fill('half-finished');
  await tool(item).getByText('Next').tap();
  const step = () => draft.evaluate(() => location.hash);
  await expect.poll(step).toBe('#step-2');
  const length = await page.evaluate(() => history.length);
  for (const control of ['.back', '.home']) {
    await item.locator(control).tap();
    await expect(item.locator(open)).toBeVisible();
    expect(await step()).toBe('#step-2');
    await expect(draft).toHaveValue('half-finished');
    expect(await page.evaluate(() => history.state?.canvas)).toBeFalsy();
    expect(await page.evaluate(() => history.length)).toBe(length);
    if (control === '.back') {
      await item.locator('.expand').tap();
      await expect(item.locator(full)).toBeVisible();
    }
  }
});

test('browser Back after a manual dismissal returns to the previous page', async ({ page, artifacts }) => {
  await artifacts.create('<p>Ready</p>', 'Tides');
  await page.goto('/');
  const previous = page.url();
  await page.goto('/canvas');
  const item = piece(page, 'Tides');
  await item.locator('.launch').click();
  await expect(item.locator(full)).toBeVisible();
  await page.goBack();
  await expect(item.locator('.window')).toHaveCount(0);
  await page.goForward();
  await expect(item.locator(full)).toBeVisible();
  await item.locator('.back').click();
  await expect(item.locator('.window')).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL(previous);
  await page.goForward();
  await expect(item.locator('.launch')).toBeVisible();
});

test('key setup links leave the running viewer and draft intact, including newly inserted links', async ({ page, context, artifacts }) => {
  await artifacts.create('<input aria-label="Draft">', 'Notebook');
  await page.goto('/canvas');
  const item = piece(page, 'Notebook');
  await item.locator('.launch').click();
  await expect(item.locator(full)).toBeVisible();
  const draft = tool(item).getByLabel('Draft');
  await draft.fill('half-finished');
  const viewer = item.frameLocator('.runner iframe');
  // Exercise the runtime banner and a plain link like the ones swapped
  // into the review. Neither should need a handler on the link itself.
  await viewer.locator('#ai-banner').evaluate(banner => {
    banner.hidden = false;
    banner.querySelector<HTMLElement>('#ai-banner-action')!.hidden = false;
    const link = document.createElement('a');
    link.href = '/settings#agent';
    link.id = 'added-key-link';
    link.textContent = 'Add key';
    banner.append(link);
  });
  for (const selector of ['#ai-banner-action', '#added-key-link']) {
    const opened = context.waitForEvent('page');
    await viewer.locator(selector).click();
    const settings = await opened;
    await expect(settings).toHaveURL(/\/settings#agent$/);
    expect(await settings.evaluate(() => window.opener === null)).toBeTruthy();
    await settings.close();
    await expect(item.locator('.problem')).toBeHidden();
    await expect(draft).toHaveValue('half-finished');
  }
});

async function installFlightControls(page: Page) {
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
      advanceFlight(steps = 4, frameMs = 16) {
        for (let n = 0; n < steps; n++) {
          const frame = tick;
          tick = undefined;
          time += frameMs;
          frame?.(time);
        }
      },
      resumeFlight() { stopped = false; if (tick) raf(tick); tick = undefined; },
    });
  });
}

test('a running window lifts over a full-size guest and can go home on the first frame', async ({ page, artifacts }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await artifacts.create('<input aria-label="Draft">', 'Notes');
  await installFlightControls(page);
  await page.goto('/canvas');
  const notes = piece(page, 'Notes');
  await notes.locator('.keep').tap();
  await expect(notes.locator(open)).toBeVisible();
  const draft = tool(notes).getByLabel('Draft');
  await draft.fill('Stay here');
  const home = await notes.locator('.window').boundingBox();
  await page.evaluate(() => (window as any).pauseFlight());
  await notes.locator('.expand').tap();
  await page.evaluate(() => (window as any).advanceFlight(1));
  const lifted = await notes.locator('.window').boundingBox();
  expect(lifted!.width).toBeGreaterThan(home!.width);
  // The document gets its final viewport while the window still crops it.
  // Otherwise a delayed child paint exposes a blank strip on expansion.
  await expect.poll(() => draft.evaluate(() => innerHeight)).toBeGreaterThan(lifted!.height);
  await notes.locator('.home').tap();
  await page.evaluate(() => (window as any).resumeFlight());
  await expect(notes.locator(open)).toBeVisible();
  expect(await notes.locator('.window').boundingBox()).toEqual(home);
  await expect(draft).toHaveValue('Stay here');
});

test('a slow phone can keep showing the previous surface while a larger one paints', async ({ page, artifacts }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await artifacts.create('<input aria-label="Draft">', 'Notes');
  await installFlightControls(page);
  await page.goto('/canvas');
  const notes = piece(page, 'Notes');
  await notes.locator('.keep').tap();
  await expect(notes.locator(open)).toBeVisible();
  const draft = tool(notes).getByLabel('Draft');
  const [width, height] = await watchGuestSize(draft);
  await page.evaluate(() => (window as any).pauseFlight());
  await notes.locator('.expand').tap();
  // The compositor can still have the old pixels on the fourth update.
  // Even after missed frames the opening must fit inside that surface.
  await page.evaluate(() => (window as any).advanceFlight(4, 50));
  const clip = await notes.locator('.runner').evaluate(el => [el.clientWidth, el.clientHeight]);
  expect(clip[0]).toBeLessThanOrEqual(width);
  expect(clip[1]).toBeLessThanOrEqual(height);
  await page.evaluate(() => (window as any).resumeFlight());
  await expect(notes.locator(full)).toBeVisible();
  await expect(draft).toHaveAttribute('data-resizes', '1');
});

test('catching a phone window after its controls change avoids a guest resize', async ({ page, artifacts }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await artifacts.create('<input aria-label="Draft">', 'Notes');
  await installFlightControls(page);
  await page.goto('/canvas');
  const notes = piece(page, 'Notes');
  const draft = tool(notes).getByLabel('Draft');
  await notes.locator('.keep').tap();
  await expect(notes.locator(open)).toBeVisible();
  await notes.locator('.expand').tap();
  await expect(notes.locator(full)).toBeVisible();
  await draft.fill('Keep this line');
  const initial = await watchGuestSize(draft);

  await page.evaluate(() => (window as any).pauseFlight());
  await notes.locator('.home').tap();
  await page.evaluate(() => (window as any).advanceFlight(10));
  // The document is still full size behind the smaller window. A second
  // resize here could expose an unpainted edge when the user catches it.
  const returning = notes.locator('.window.moving:not(.full)');
  await expect(returning).toBeVisible();
  expect((await returning.boundingBox())!.height).toBeLessThan(initial[1]);
  expect(await draft.evaluate(() => [innerWidth, innerHeight])).toEqual(initial);
  await returning.tap();
  await page.evaluate(() => (window as any).resumeFlight());
  await expect(notes.locator(full)).toBeVisible();
  await expect(draft).toHaveValue('Keep this line');
  await expect(draft).toHaveAttribute('data-resizes', '0');
  await notes.locator('.home').tap();
  await expect(notes.locator(open)).toBeVisible();
  await expect(draft).toHaveAttribute('data-resizes', '1');
});

test('the hand tool takes the next touch over a live document and gives it back', async ({ page, artifacts }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await artifacts.create('<button style="position:fixed;inset:0" onpointerdown="this.textContent=\'Touched\'">Untouched</button>', 'Pad');
  await page.goto('/canvas');
  const pad = piece(page, 'Pad');
  await pad.locator('.keep').tap();
  await expect(pad.locator(open)).toBeVisible();
  const button = tool(pad).getByRole('button');
  await expect(button).toHaveText('Untouched');
  const { x, y } = await center(button);
  const hand = page.locator('#pan');
  await hand.tap();
  await expect(hand).toHaveAttribute('aria-pressed', 'true');
  await page.touchscreen.tap(x, y);
  await hand.tap();
  await expect(hand).toHaveAttribute('aria-pressed', 'false');
  await expect(button).toHaveText('Untouched');
  await page.touchscreen.tap(x, y);
  await expect(button).toHaveText('Touched');
});

test('a quick reversal starts moving before creating a viewer and can cancel the whole launch', async ({ page, artifacts }) => {
  await artifacts.create('<p>Reading</p>', 'Book');
  await installFlightControls(page);
  let visits = 0;
  page.on('request', r => { if (r.url().endsWith('?canvas=1')) visits++; });
  await page.goto('/canvas');
  const item = piece(page, 'Book');
  const face = item.locator('.launch');
  await expect(face).toBeVisible();
  const initial = await face.boundingBox();
  await page.evaluate(() => (window as any).pauseFlight());
  await face.tap();
  await page.evaluate(() => (window as any).advanceFlight());
  await expect(item.locator('.face.travel')).toBeVisible();
  await expect(item.locator('.window')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.evaluate(() => (window as any).resumeFlight());
  await expect(item.locator('.face.travel')).toHaveCount(0);
  expect(await face.boundingBox()).toEqual(initial);
  expect(visits).toBe(0);
});

test('catching a minimize and navigating during a held swipe leave the next tap usable', async ({ page, artifacts }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  for (const title of ['Paper', 'Pen']) await artifacts.create('<input aria-label="Draft">', title);
  await installFlightControls(page);
  await page.goto('/canvas');
  const paper = piece(page, 'Paper');
  const touch = await touchInput(page);
  const dock = await center(page.locator('#zoom'));
  await paper.locator('.keep').tap();
  await expect(paper.locator(open)).toBeVisible();
  await tool(paper).getByLabel('Draft').fill('Still here');
  await page.evaluate(() => (window as any).pauseFlight());
  await paper.locator('.minimize').tap();
  await page.evaluate(() => (window as any).advanceFlight());
  await expect(paper.locator('.window.moving')).toBeVisible();
  await touch('touchStart', await center(paper.locator('.handle')));
  await page.evaluate(() => (window as any).resumeFlight());
  await expect(paper.locator(open)).toBeVisible();
  await touch('touchMove', dock);
  await touch('touchEnd');
  await expect(tool(paper).getByLabel('Draft')).toHaveValue('Still here');
  await paper.locator('.minimize').tap();
  await expect(paper.locator('.window')).toHaveCount(0);
  await paper.locator('.launch').tap();
  await expect(paper.locator(full)).toBeVisible();
  const { x, y } = await center(paper.locator('.home'));
  await touch('touchStart', { x, y });
  await touch('touchMove', { x, y: y - 80 });
  await page.goBack();
  await expect(paper.locator('.window')).toHaveCount(0);
  await touch('touchMove', dock);
  await touch('touchEnd');
  const pen = piece(page, 'Pen');
  await pen.locator('.launch').tap();
  await expect(pen.locator(full)).toBeVisible();
  expect(errors).toEqual([]);
});

test('the returning document can be caught in flight or give way to a different launch', async ({ page, artifacts }) => {
  await installFlightControls(page);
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

test('an outstanding network permission decision keeps its viewer until the choice is saved', async ({ page, api, artifacts }) => {
  const origin = 'https://weather.example.test';
  const { id } = await artifacts.create(`<script>fetch("${origin}", {mode:"no-cors"}).catch(() => {})</script>`, 'Weather');
  const path = '/api/artifacts/' + id + '/origins';
  let decision!: Route;
  await page.route('**' + path, route => {
    if (route.request().method() === 'POST') decision = route;
    else return route.continue();
  });
  await page.goto('/canvas');
  const item = piece(page, 'Weather');
  const viewer = item.frameLocator('.runner iframe');
  await item.locator('.launch').tap();
  await expect(item.locator(full)).toBeVisible();
  await viewer.locator('#net-never').tap();
  try {
    await expect.poll(() => !!decision).toBeTruthy();
    await item.locator('.back').tap();
    await expect(page.locator('#notice')).toContainText('unsaved');
    await expect(item.locator(full)).toBeVisible();
  } finally {
    await decision?.continue();
  }
  await expect(viewer.locator('#net-modal')).toBeHidden();
  expect(await (await api.get(path)).json()).toContainEqual(expect.objectContaining({ origin, decision: 'block' }));
  await item.locator('.back').tap();
  await expect(item.locator('.window')).toHaveCount(0);
  await item.locator('.launch').tap();
  await expect(item.locator(full)).toBeVisible();
  await expect(viewer.locator('#net-modal')).toBeHidden();
});

const notebook = `<input aria-label="Note" onchange="localStorage.setItem('note', this.value)">
  <script>document.querySelector('input').value = localStorage.getItem('note') || ''</script>`;

for (const leave of ['swipe', 'browser Back', 'reduced motion', 'mouse click', 'minimize']) {
  test(leave + ' commits a focused edit before releasing the viewer', async ({ page, api, artifacts }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    if (leave === 'reduced motion') await page.emulateMedia({ reducedMotion: 'reduce' });
    const { id } = await artifacts.create(notebook, 'Notebook');
    await page.goto('/canvas');
    const item = piece(page, 'Notebook');
    const keep = leave === 'minimize';
    await item.locator(keep ? '.keep' : '.launch').tap();
    await expect(item.locator(keep ? open : full)).toBeVisible();
    const input = tool(item).getByLabel('Note');
    await input.fill('Keep this change');
    await expect(input).toBeFocused();
    if (leave === 'swipe') {
      const touch = await touchInput(page);
      const { x, y } = await center(item.locator('.home'));
      await touch('touchStart', { x, y });
      await touch('touchMove', { x, y: y - 200 });
      await touch('touchEnd');
    } else if (leave === 'browser Back') await page.goBack();
    else if (leave === 'mouse click') await item.locator('.back').click();
    else await item.locator(keep ? '.minimize' : '.back').tap();
    await expect(item.locator('.window')).toHaveCount(0);
    expect(await (await api.get('/api/artifacts/' + id + '/state')).json()).toEqual({ note: 'Keep this change' });
    await item.locator('.launch').tap();
    await expect(input).toHaveValue('Keep this change');
  });
}

test('a slow save triggered by dismissal keeps the viewer and the edit', async ({ page, artifacts, api }) => {
  const { id } = await artifacts.create(notebook, 'Notebook');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/canvas');
  const item = piece(page, 'Notebook');
  await item.locator('.launch').tap();
  await expect(item.locator(full)).toBeVisible();
  const input = tool(item).getByLabel('Note');
  await input.fill('Still here');
  const path = '/api/artifacts/' + id + '/state';
  let save!: Route;
  await page.route('**' + path, route => {
    if (route.request().method() === 'PUT') save = route;
    else return route.continue();
  });
  try {
    await page.goBack();
    await expect.poll(() => !!save).toBeTruthy();
    await expect(page.locator('#notice')).toContainText('unsaved');
    await expect(item.locator(full)).toBeVisible();
    await expect(input).toHaveValue('Still here');
  } finally {
    await save?.continue();
  }
  await expect.poll(async () => (await api.get(path)).json()).toEqual({ note: 'Still here' });
  await item.locator('.back').tap();
  await expect(item.locator('.window')).toHaveCount(0);
});

async function delayDismissal(page: Page, delay: number) {
  await page.addInitScript(ms => {
    // A busy renderer can deliver the guest's reply after the spring settles.
    function delayReply(event: MessageEvent) {
      if (!event.data?.__avCanvasReleased) return;
      event.stopImmediatePropagation();
      window.removeEventListener('message', delayReply, true);
      const { data, source, origin } = event;
      const reply = Object.assign(new Event('message'), { data, source, origin });
      setTimeout(() => window.dispatchEvent(reply), ms);
    }
    window.addEventListener('message', delayReply, true);
  }, delay);
}

test('a second launch waits for a late focus acknowledgement without a false save warning', async ({ page, artifacts }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await artifacts.create('<p>Read only</p>', 'Guide');
  await artifacts.create('<p>Another page</p>', 'Map');
  await delayDismissal(page, 650);
  await page.goto('/canvas');
  const item = piece(page, 'Guide');
  await item.locator('.launch').tap();
  await expect(item.locator(full)).toBeVisible();
  await item.locator('.home').tap();
  const next = piece(page, 'Map');
  await next.locator('.launch').tap();
  await expect(item.locator('.window')).toHaveCount(0);
  await expect(page.locator('#notice')).toBeHidden();
  await expect(next.locator(full)).toBeVisible();
});

test('a missing focus acknowledgement leaves the draft available for a second dismissal', async ({ page, artifacts, api }) => {
  const { id } = await artifacts.create(notebook, 'Notebook');
  await page.addInitScript(() => {
    function holdFirstRequest(event: MessageEvent) {
      if (!event.data?.__avCanvasRelease) return;
      event.stopImmediatePropagation();
      window.removeEventListener('message', holdFirstRequest, true);
    }
    window.addEventListener('message', holdFirstRequest, true);
  });
  await page.goto('/canvas');
  const item = piece(page, 'Notebook');
  await item.locator('.launch').tap();
  await expect(item.locator(full)).toBeVisible();
  const input = tool(item).getByLabel('Note');
  await input.fill('Still typing');
  await page.goBack();
  await expect(page.locator('#notice')).toContainText('unsaved');
  await expect(item.locator(full)).toBeVisible();
  await expect(input).toHaveValue('Still typing');
  await item.locator('.back').tap();
  await expect(item.locator('.window')).toHaveCount(0);
  expect(await (await api.get('/api/artifacts/' + id + '/state')).json()).toEqual({ note: 'Still typing' });
});

test('pending saves pin a viewer and a successful save is in the next real glance and launch', async ({ page, api, artifacts }) => {
  const { id } = await artifacts.create(counter, 'Counter');
  expect((await api.put('/api/artifacts/' + id + '/widget', { data: { body: counterGlance } })).ok()).toBeTruthy();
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

test('a timed-out glance replacement releases both documents and retries on the next visit', async ({ page, artifacts, api }) => {
  const { id } = await artifacts.create(counter, 'Counter');
  expect((await api.put('/api/artifacts/' + id + '/widget', { data: { body: counterGlance } })).ok()).toBeTruthy();
  let renders = 0;
  await page.route('**/w/' + id + '?*', route => ++renders === 2 ? route.abort() : route.continue());
  await page.goto('/canvas');
  const item = piece(page, 'Counter');
  const well = item.locator('.card-widget');
  const displayed = well.frameLocator('.widget-ready').locator('output');
  await expect(displayed).toHaveText('0');
  await item.locator('.launch').tap();
  await expect(item.locator(full)).toBeVisible();
  await tool(item).getByRole('button', { name: 'Increment' }).click();
  await expect(item.frameLocator('.runner iframe').locator('body')).toHaveAttribute('data-canvas-changed', '');
  await item.locator('.back').tap();
  await expect(item.locator('.window')).toHaveCount(0);
  await expect(well.locator('.card-widget-monogram')).toBeVisible({ timeout: 15000 });
  // Hiding the old iframe would leave the author's scripts running.
  await expect(well.locator('iframe')).toHaveCount(0);
  expect(renders).toBe(2);
  await item.locator('.launch').tap();
  await expect(item.locator(full)).toBeVisible();
  await item.locator('.back').tap();
  await expect(displayed).toHaveText('1');
  await expect(well.locator('iframe')).toHaveCount(1);
  expect(renders).toBe(3);
});

test('returning uses the latest choice of default or custom glance', async ({ page, artifacts, api }) => {
  const { id } = await artifacts.create(counter, 'Changing');
  const path = '/api/artifacts/' + id + '/widget';
  const saved = await api.put(path, { data: { body: counterGlance } });
  expect(saved.ok()).toBeTruthy();
  await page.goto('/canvas');
  const item = piece(page, 'Changing');
  const displayed = item.frameLocator('.widget-ready').last().locator('output');
  const visit = async () => {
    await item.locator('.launch').tap();
    await expect(item.locator(full)).toBeVisible();
    await item.locator('.back').tap();
    await expect(item.locator('.window')).toHaveCount(0);
  };
  await expect(displayed).toHaveText('0');
  const reset = await api.delete(path, { headers: { 'If-Match': (await saved.json()).widget_revision } });
  expect(reset.ok(), await reset.text()).toBeTruthy();
  await visit();
  await expect(item.locator('.card-widget iframe')).toHaveCount(0);
  await expect(item.locator('.card-widget-monogram')).toBeVisible();
  expect((await api.put(path, { data: { body: counterGlance.replace('"0"', '"New"') } })).ok()).toBeTruthy();
  await visit();
  await expect(displayed).toHaveText('New');
});

test('an edit before a visit refreshes the old glance exactly once', async ({ page, artifacts, api }) => {
  const { id } = await artifacts.create(counter, 'Steps');
  const path = '/api/artifacts/' + id;
  expect((await api.put(path + '/widget', { data: { body: counterGlance } })).ok()).toBeTruthy();
  let requests = 0;
  page.on('request', r => { if (r.url().includes('/widget/viewer/open')) requests++; });
  await page.goto('/canvas');
  const item = piece(page, 'Steps');
  const displayed = item.frameLocator('.widget-ready').last().locator('output');
  await expect(displayed).toHaveText('0');
  expect((await api.put(path + '/state', { data: { key: 'counter', value: '1' } })).ok()).toBeTruthy();
  for (let n = 0; n < 2; n++) {
    await item.locator('.launch').tap();
    await expect(item.locator(full)).toBeVisible();
    await expect(tool(item).getByLabel('Startup counter')).toHaveText('1');
    await item.locator('.back').tap();
    await expect(item.locator('.window')).toHaveCount(0);
    await expect(displayed).toHaveText('1');
    expect(requests).toBe(2);
  }
});

const liveCounter = counter.replace('</script>', `
    addEventListener('storage', () => { current.textContent = localStorage.getItem('counter'); });
  </script>`);

test('two visible canvases leave HTTP connections for saves and login checks', async ({ page, context, artifacts }) => {
  const names = ['North', 'West', 'East'];
  for (const name of names) await artifacts.create(liveCounter, name);
  await page.setViewportSize({ width: 1460, height: 880 });
  await page.goto('/canvas');
  for (const name of names) {
    const item = piece(page, name);
    await item.locator('.keep').click();
    await expect(item.locator(open)).toBeVisible();
  }
  await page.waitForFunction(() => {
    const key = 'jigsmith.canvas.v1.' + (document.documentElement.dataset.pictureSession || 'local');
    return JSON.parse(localStorage.getItem(key) || '{}').items?.filter((item: { live?: boolean }) => item.live).length === 3;
  });
  const other = await context.newPage();
  await other.setViewportSize(page.viewportSize()!);
  await other.goto('/canvas', { waitUntil: 'domcontentloaded' });
  await expect(other.locator(open)).toHaveCount(3);
  for (const tab of [page, other]) expect(await tab.evaluate(() => document.visibilityState)).toBe('visible');
  // A dedicated stream per window would occupy all six HTTP/1.1 connections.
  // Both edits must cross between the canvases without hiding either one.
  for (const [from, to, name] of [[page, other, 'East'], [other, page, 'North']] as const) {
    const saved = from.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith('/state'), { timeout: 5500 });
    await tool(piece(from, name)).getByRole('button', { name: 'Increment' }).click();
    const check = to.evaluate(() => fetch('/gallery/session', { method: 'HEAD', signal: AbortSignal.timeout(5000) })
      .then(r => r.status).catch(() => 0));
    const [response, status] = await Promise.all([saved, check]);
    expect(response.ok()).toBeTruthy();
    expect(status).toBe(204);
    await expect(tool(piece(to, name)).getByLabel('Current counter')).toHaveText('1');
  }
  await expect(tool(piece(other, 'West')).getByLabel('Current counter')).toHaveText('0');
  await other.close();
});

test('an edit from another tab reaches both the live storage listener and its returning glance', async ({ page, context, artifacts, api }) => {
  await installFlightControls(page);
  const { id } = await artifacts.create(liveCounter, 'Shared');
  const path = '/api/artifacts/' + id;
  expect((await api.put(path + '/widget', { data: { body: counterGlance } })).ok()).toBeTruthy();
  await page.goto('/canvas');
  const item = piece(page, 'Shared');
  const displayed = item.frameLocator('.widget-ready').last().locator('output');
  await expect(displayed).toHaveText('0');
  await item.locator('.launch').click();
  await expect(item.locator(full)).toBeVisible();
  const current = tool(item).getByLabel('Current counter');
  await expect(current).toHaveText('0');
  const second = await context.newPage();
  await second.goto('/artifacts/' + id);
  const increment = second.frameLocator('#live-artifact-frame').getByRole('button', { name: 'Increment' });
  await increment.click();
  await expect.poll(async () => (await api.get(path + '/state')).json()).toEqual({ counter: '1' });
  await page.bringToFront();
  await expect(current).toHaveText('1');
  await page.evaluate(() => (window as any).pauseFlight());
  await item.locator('.back').click();
  await page.evaluate(() => (window as any).advanceFlight());
  await expect(item.locator('.window.moving')).toBeVisible();
  // Chromium defers paints inside a hidden iframe until the closing
  // window uncovers it. Inspect the new document before its paint signal.
  await expect(item.frameLocator('.card-widget iframe').last().locator('output')).toHaveText('1');
  // Another update lands between preparing the glance and releasing the guest.
  await increment.click();
  await expect.poll(async () => (await api.get(path + '/state')).json()).toEqual({ counter: '2' });
  await second.close();
  await page.bringToFront();
  await expect(current).toHaveText('2');
  await page.evaluate(() => (window as any).resumeFlight());
  await expect(item.locator('.window')).toHaveCount(0);
  await expect(displayed).toHaveText('2');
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

test('a failed viewer module offers Retry before an editable guest starts', async ({ page, artifacts, api }) => {
  const { id } = await artifacts.create(counter, 'Counter');
  await page.route('**/gallery/network-prompt.js', route => route.abort(), { times: 1 });
  await page.goto('/canvas');
  const item = piece(page, 'Counter');
  await item.locator('.launch').click();
  await expect(item.locator('.problem')).toBeVisible();
  await expect(tool(item).getByRole('button', { name: 'Increment' })).toHaveCount(0);
  await item.locator('.retry').click();
  await expect(item.locator(full)).toBeVisible();
  await tool(item).getByRole('button', { name: 'Increment' }).click();
  await expect.poll(async () => (await api.get('/api/artifacts/' + id + '/state')).json()).toEqual({ counter: '1' });
});

test('an edit in the first guest script reaches the host even when its modules are delayed', async ({ page, api, artifacts }) => {
  const { id } = await artifacts.create(`<script>localStorage.setItem('phase','start')</script>
    <button onclick="localStorage.setItem('phase','next')">Next</button>`, 'Phases');
  let module!: Route;
  await page.route('**/gallery/network-prompt.js', route => { module = route; }, { times: 1 });
  await page.goto('/canvas');
  const item = piece(page, 'Phases');
  await item.locator('.launch').click();
  await expect.poll(() => !!module).toBeTruthy();
  try {
    await expect(item.locator('.window.full:not(.moving)')).toBeVisible();
    await expect(tool(item).getByRole('button')).toHaveCount(0);
  } finally {
    await module.continue();
  }
  await expect(item.locator(full)).toBeVisible();
  const state = async () => (await api.get('/api/artifacts/' + id + '/state')).json();
  await expect.poll(state).toEqual({ phase: 'start' });
  await tool(item).getByRole('button', { name: 'Next' }).click();
  await expect.poll(state).toEqual({ phase: 'next' });
});

test('a working guest is interactive while an image is still loading', async ({ page, api, artifacts }) => {
  const origin = 'https://assets.example.org';
  const { id } = await artifacts.create('<input aria-label="Draft"><img alt="" src="' + origin + '/slow.png">', 'Album');
  expect((await api.patch('/api/artifacts/' + id, { data: { network_allowlist: [origin] } })).ok()).toBeTruthy();
  const waiting: Route[] = [];
  await page.route(origin + '/**', route => void waiting.push(route));
  await page.goto('/canvas');
  const item = piece(page, 'Album');
  try {
    await item.locator('.launch').click();
    await expect.poll(() => waiting.length).toBe(1);
    await expect(item.locator(full)).toBeVisible();
    const draft = tool(item).getByLabel('Draft');
    await draft.click();
    await page.keyboard.type('Working');
    await expect(draft).toHaveValue('Working');
    expect(await draft.evaluate(() => document.readyState)).not.toBe('complete');
  } finally {
    await waiting[0]?.abort();
  }
});

test('a stalled viewer offers retry and ignores its late response', async ({ page, artifacts }) => {
  const { id } = await artifacts.create('<p>Recovered</p>', 'Reading');
  const requests: Route[] = [];
  await page.route('**/artifacts/' + id + '?canvas=1', route => void requests.push(route));
  await page.clock.install();
  await page.goto('/canvas');
  const item = piece(page, 'Reading');
  await item.locator('.launch').click();
  await expect.poll(() => requests.length).toBe(1);
  await page.clock.fastForward(16000);
  await expect(item.locator('.problem')).toBeVisible();
  await item.locator('.retry').click();
  await expect.poll(() => requests.length).toBe(2);
  await requests[0].continue();
  await expect(item.locator('.problem')).toBeHidden();
  await expect(item.locator('.window.ready')).toHaveCount(0);
  await requests[1].continue();
  await expect(item.locator(full)).toBeVisible();
  await expect(tool(item).getByText('Recovered')).toBeVisible();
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

test('a new window can take a departing window’s slot after the guest confirms', async ({ page, artifacts }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await delayDismissal(page, 950);
  for (const title of ['One', 'Two', 'Three', 'Four']) await artifacts.create('<p>Ready</p>', title);
  await page.goto('/canvas');
  for (const name of ['One', 'Two', 'Three']) {
    const item = piece(page, name);
    await item.locator('.keep').tap();
    await expect(item.locator(open)).toBeVisible();
  }
  const first = piece(page, 'One');
  const fourth = piece(page, 'Four');
  await first.locator('.minimize').tap();
  await fourth.locator('.keep').tap();
  await expect(first.locator('.window')).toHaveCount(0);
  await expect(page.locator('#notice')).toBeHidden();
  await expect(fourth.locator(open)).toBeVisible();
  await expect(page.locator(open)).toHaveCount(3);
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
