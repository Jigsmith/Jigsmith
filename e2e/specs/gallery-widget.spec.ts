import type { ElementHandle, Locator, Page, Route } from '@playwright/test';
import { test as base, expect, login } from '../fixtures';
import { owner, renderOrigin } from '../environment';

type GlancePair = { preview: Locator; reference: Locator };
type Touch = (type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', y?: number, x?: number) => Promise<void>;

const test = base.extend<{
  glance: (body: string) => Promise<Locator>;
  glancePair: (body: string, reference?: string) => Promise<GlancePair>;
  phoneTouch: Touch;
}>({
  glance: async ({ page, api, artifacts }, use) => {
    await use(async body => {
      const { id } = await artifacts.create('<p>Balance</p>');
      const saved = await api.put(`/api/artifacts/${id}/widget`, { data: { body } });
      expect(saved.ok(), await saved.text()).toBeTruthy();
      return page.locator(`[data-href="/artifacts/${id}"] .card-widget`);
    });
  },
  // A no-op script keeps the reference in its original live frame.
  glancePair: async ({ glance }, use) => {
    await use(async (body, reference = body + '<script>void 0</script>') => ({
      preview: await glance(body),
      reference: await glance(reference),
    }));
  },
  phoneTouch: async ({ page, browserName }, use) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const input = browserName === 'chromium' ? await page.context().newCDPSession(page) : null;
    let target: ElementHandle<Element>;
    await use(async (type, y, x = 120) => {
      if (input) return input.send('Input.dispatchTouchEvent', { type, touchPoints: y ? [{ x, y }] : [] });
      // Firefox and WebKit have no CDP touch input. Like native touches,
      // keep dispatching to the initial target even if a swap detaches it.
      if (type === 'touchStart') target = await page.evaluateHandle(({ x, y }) => document.elementFromPoint(x, y!)!, { x, y });
      await target.evaluate((node, { type, x, y }) => {
        const event = new Event(type.toLowerCase(), { bubbles: true, cancelable: true });
        const touches = y ? [{ identifier: 1, clientX: x, clientY: y, target: node }] : [];
        node.dispatchEvent(Object.assign(event, { touches }));
      }, { type, x, y });
      if (!y) await target.dispose();
    });
  },
});

async function pullToRefresh(touch: Touch) {
  await touch('touchStart', 310);
  await touch('touchMove', 420);
  await touch('touchEnd');
}

// Zero preview nodes can also mean a previous request failed. Wait for
// the actual exit and let the gallery's observer process that same frame.
async function scrollAway(well: Locator) {
  await well.evaluate(element => new Promise<void>(resolve => {
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) return;
      observer.disconnect();
      requestAnimationFrame(() => resolve());
    }, { rootMargin: '400px 0px' });
    observer.observe(element);
    document.body.style.minHeight = '3000px';
    window.scrollTo(0, 2000);
  }));
  await expect(well.locator('img, iframe, canvas')).toHaveCount(0);
}

test('gallery keeps the themed panel until each widget document is ready', async ({ page, api, artifacts }) => {
  const { id } = await artifacts.create('<h1>Running tracker</h1>', 'Running tracker');
  const saved = await api.put(`/api/artifacts/${id}/widget`, {
    data: { body: '<style>:root{color-scheme:light dark}</style><p>1691 min</p><script>void 0</script>' },
  });
  expect(saved.ok(), await saved.text()).toBeTruthy();
  await page.setViewportSize({ width: 375, height: 667 });
  await page.emulateMedia({ colorScheme: 'dark' });
  const well = page.locator(`[data-href="/artifacts/${id}"] .card-widget`);
  const frame = well.locator('iframe');
  for (const initial of [true, false]) {
    const url = `**/w/${id}*`;
    const pending = Promise.withResolvers<Route>();
    await page.route(url, route => pending.resolve(route), { times: 1 });
    if (initial) {
      await page.goto('/search', { waitUntil: 'domcontentloaded' });
    } else {
      await scrollAway(well);
      await page.evaluate(() => window.scrollTo(0, 0));
    }
    const route = await pending.promise;
    await expect(frame).toHaveCSS('opacity', '0');
    await expect(well.locator('.card-widget-default')).toBeHidden();
    await route.continue();
    await expect(frame).toHaveCSS('opacity', '1');
    await expect(frame.contentFrame().locator('p')).toHaveText('1691 min');
  }
});

test('a static glance paints as an image and a later live edit gets a fresh sandbox', async ({ page, api, artifacts }) => {
  const { id } = await artifacts.create('<p>Calculator</p>', 'Calculator');
  const save = async (body: string) => {
    const result = await api.put(`/api/artifacts/${id}/widget`, { data: { body } });
    expect(result.ok(), await result.text()).toBeTruthy();
  };
  await save('<!doctype html><style>body{background:#123456;color:white}</style><p>42</p>');
  const well = page.locator(`[data-href="/artifacts/${id}"] .card-widget`);
  const image = well.locator('img');
  const frame = well.locator('iframe');
  const loaded = async () => {
    await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
    await expect(frame).toHaveCount(0);
    await expect(image).toHaveCSS('pointer-events', 'none');
    await expect(well.locator('.card-widget-default')).toBeHidden();
  };
  await page.goto('/search');
  await loaded();
  await expect(image).toHaveAttribute('src', /\/image\?t=/);
  const original = await image.elementHandle();
  await scrollAway(well);
  const renewed = page.waitForResponse(res => res.url().endsWith(`/artifacts/${id}/widget/open`));
  await page.evaluate(() => window.scrollTo(0, 0));
  await loaded();
  expect((await renewed).request().headers()['x-jigsmith-preview']).toBe('true');
  expect(await image.evaluate((current, first) => current === first, original)).toBe(true);
  await scrollAway(well);
  await save('<p></p><script>document.querySelector("p").textContent = self.origin</script>');
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
  await expect(frame).toHaveClass(/widget-ready/);
  await expect(frame.contentFrame().locator('p')).toHaveText('null');
  await expect(image).toHaveCount(0);
});

test('read a static glance with its full accessible content inside the original sandbox', async ({ page, api, artifacts }) => {
  const { id } = await artifacts.create('<p>App</p>', 'Loan planner');
  const subtitle = 'Payment, amortization & total interest';
  const body = '<!doctype html><h2>Mortgage calculator</h2><p>Payment, amortization &amp; total interest</p>';
  expect((await api.put(`/api/artifacts/${id}/widget`, { data: { body } })).ok()).toBeTruthy();
  await page.goto('/search');
  const card = page.locator(`[data-href="/artifacts/${id}"]`);
  await expect(card.getByRole('img', { name: 'Loan planner glance' })).toBeVisible();
  await expect(card.locator('iframe')).toHaveCount(0);
  const read = card.getByRole('button', { name: 'Read glance for Loan planner' });
  await card.getByRole('link', { name: 'Loan planner' }).focus();
  await page.keyboard.press('Shift+Tab');
  await expect(read).toBeFocused({ timeout: 3000 });
  // The user can reach the button while its preview is above the viewport.
  const well = card.locator('.card-widget');
  const clearance = () => well.evaluate(el => el.getBoundingClientRect().top -
    document.querySelector('.app-header')!.getBoundingClientRect().bottom);
  await well.evaluate(el => {
    document.getElementById('gallery-shell')!.style.minHeight = '3000px';
    const header = document.querySelector('.app-header')!.getBoundingClientRect();
    window.scrollBy(0, el.getBoundingClientRect().bottom - header.bottom - 8);
  });
  await expect(read).toBeInViewport();
  expect(await clearance()).toBeLessThan(0);
  await page.keyboard.press('Enter');
  const frame = card.locator('iframe.widget-ready');
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
  await expect(card.getByRole('group', { name: 'Loan planner glance' })).toBeFocused();
  await expect.poll(clearance).toBeGreaterThanOrEqual(0);
  await expect(well).toBeInViewport({ ratio: 1 });
  await expect(frame).not.toBeFocused();
  await expect(frame).toHaveAttribute('tabindex', '-1');
  await expect(frame.contentFrame().locator('body')).toMatchAriaSnapshot(`
    - heading "Mortgage calculator" [level=2]
    - paragraph: Payment, amortization & total interest
  `);
  await expect(card).not.toContainText(subtitle);
  await expect(card.locator('img')).toHaveCount(0);
  await expect(read).toHaveCount(0);
  await page.keyboard.press('Tab');
  await expect(card.getByRole('link', { name: 'Loan planner' })).toBeFocused();
});

test('reading a glance can retry and a delayed document leaves keyboard focus alone', async ({ page, api, artifacts }) => {
  const { id } = await artifacts.create('<p>App</p>', 'Savings');
  const body = '<!doctype html><p>Balance $1,240</p>';
  expect((await api.put(`/api/artifacts/${id}/widget`, { data: { body } })).ok()).toBeTruthy();
  await page.goto('/search');
  const card = page.locator(`[data-href="/artifacts/${id}"]`);
  const read = card.getByRole('button', { name: 'Read glance for Savings' });
  const link = card.getByRole('link', { name: 'Savings' });
  const url = `**/artifacts/${id}/widget/open`;
  await page.route(url, route => route.fulfill({ status: 500 }), { times: 1 });
  await read.focus();
  const failed = page.waitForResponse(url);
  await card.evaluate(element => new Promise<void>(resolve => {
    element.addEventListener('htmx:finally:request', () => resolve(), { once: true });
    element.querySelector<HTMLButtonElement>('[data-widget-description]')!.click();
  }));
  expect((await failed).status()).toBe(500);
  await expect(read).toBeFocused();
  await expect(card.locator('.card-widget-default')).toBeVisible();
  await expect(card.locator('img')).toHaveCount(0);

  const delayed = Promise.withResolvers<Route>();
  await page.route(url, route => delayed.resolve(route), { times: 1 });
  await page.keyboard.press('Enter');
  const request = await delayed.promise;
  await page.keyboard.press('Tab');
  await expect(link).toBeFocused();
  await request.continue();
  await expect(card.locator('iframe.widget-ready').contentFrame().locator('p')).toHaveText('Balance $1,240');
  await expect(read).toHaveCount(0);
  await expect(link).toBeFocused();
});

async function sampleCanvas(card: Locator, bottom?: number) {
  // Compare the painted pixels, excluding borders and rounded corners.
  const png = await card.screenshot();
  return card.page().evaluate(async ({ data, bottom }) => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + data;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = img.width;
    canvas.height = img.height;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, 0, 0);
    const width = img.width - 30;
    const end = bottom ? Math.round(bottom * devicePixelRatio) : img.height - 15;
    const pixels = ctx.getImageData(15, 15, width, end - 15).data;
    const background = pixels[0];
    let coverage = 0, ink = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const delta = Math.abs(pixels[i] - background);
      if (delta < 5) coverage++;
      if (delta > 150) ink++;
    }
    return { background, coverage, ink };
  }, { data: png.toString('base64'), bottom });
}

// Keep each group below the gallery's 24-card page size. The second
// preview in each pair forces the existing live renderer for comparison.
const imageStyles = [
  '', 'html{color-scheme:light dark}', ':root{color-scheme:light dark}',
  'html,body{background:transparent}', ':root{color-scheme:dark}', 'svg{opacity:0}',
  'html{color-scheme:dark}html::before{content:none}',
  'html{color-scheme:dark;background:white;position:relative;z-index:0}body{color:black}',
];
const frameStyles = [
  'body{background:white;color:white}html:has(meta[charset]) body{color:black}',
  'body{background:white;color:white}html:has(script) .value{color:black}',
  'body{height:auto;background:#222;color:white}.value{position:absolute;top:40px}',
  'body{display:none}:scope>body{display:block}',
  'html{display:flex}body{background:#222;color:white}.value{position:absolute;top:40px}',
  'body{background:#222;color:white}.value{position:relative;z-index:-1}',
  'body{.value{position:absolute;top:40px}height:auto;background:#222;color:white}',
];
for (const [renderer, styles] of [['image', imageStyles], ['frame', frameStyles]] as const) {
  test(`the gallery ${renderer} preserves canvas coverage and readable text in both color schemes`, async ({ page, glancePair }) => {
    test.setTimeout(90_000);
    async function addPair(style: string, prefix = '<!doctype html>') {
      const body = `${prefix}<meta charset="utf-8"><style>${style}body{font:bold 40px system-ui;padding:24px}</style><span class="value">TEST</span><svg width="8" height="8"><circle cx="4" cy="4" r="4"/></svg>`;
      return { ...await glancePair(body), style };
    }
    const pairs = [];
    for (const style of styles) pairs.push(await addPair(style));
    if (renderer === 'image') {
      pairs.push(await addPair('span{display:none}span:first-child{display:block}', '\uFEFF<!doctype html>'));
    } else {
      // Only quirks mode matches the mixed-case selector to class="value".
      pairs.push(await addPair('span{display:none}.Value{display:block}', ''));
    }
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width: 1280, height: 1350 });
      await page.goto('/search');
      for (const { preview, reference, style } of pairs) {
        await expect(reference.locator('iframe.widget-ready')).toHaveCount(1);
        if (renderer === 'frame') {
          await expect(preview.locator('iframe.widget-ready')).toHaveCount(1);
        } else {
          await preview.locator('img').evaluate((img: HTMLImageElement) => img.decode());
        }
        const samples = [await sampleCanvas(preview), await sampleCanvas(reference)];
        const message = JSON.stringify({ colorScheme, style, samples });
        // Require a readable word, not just one contrasting pixel from the icon.
        expect.soft(samples[0].ink, message).toBeGreaterThan(300);
        expect.soft(Math.abs(samples[0].coverage - samples[1].coverage), message).toBeLessThan(250);
        expect.soft(Math.abs(samples[0].ink - samples[1].ink), message).toBeLessThan(250);
        expect.soft(Math.abs(samples[0].background - samples[1].background), message).toBeLessThan(5);
      }
    }
  });
}

// Only the balance is white. A visible gray label cannot pass when
// the second line has disappeared or a media query hid the value.
async function expectVisibleBalance({ preview, reference, image }: GlancePair & { image: boolean }) {
  await expect(reference.locator('iframe.widget-ready')).toHaveCount(1);
  await expect(preview.locator('img, iframe.widget-ready')).toHaveCount(1);
  const img = preview.locator('img');
  if (await img.count()) await img.evaluate((el: HTMLImageElement) => el.decode());
  const native = await sampleCanvas(reference);
  const painted = await sampleCanvas(preview);
  expect(native.ink).toBeGreaterThan(150);
  expect.soft(Math.abs(painted.ink / native.ink - 1)).toBeLessThan(0.10);
  expect.soft(await img.count()).toBe(image ? 1 : 0);
}

test('fragment margins and short inline labels leave room for the balance', async ({ page, glancePair }) => {
  const paragraph = (font: string, reset = '') => `<style>
    body{background:#222;color:white;font:${font} monospace;padding-left:24px}
    p{color:#888;${reset}}div{font:24px/28px monospace}
  </style><p>Spent</p><div>$1,240</div>`;
  const labels = `<style>
    body{background:#222;color:white;font:50px/60px monospace;padding:16px}
    span{color:#888;font:14px/18px monospace}
  </style><div><span>Checking</span></div><div><span>Available balance</span></div>
  <section>$1,240</section>`;
  const cases = [];
  for (const [markup, image] of [
    [paragraph('42px/48px'), false],
    [labels, false],
    ['<!doctype html>' + paragraph('42px/48px', 'margin:0'), true],
    ['<!doctype html>' + paragraph('26px/30px'), true],
  ] as const) {
    cases.push({ ...await glancePair(markup), image });
  }
  await page.goto('/search');
  for (const pair of cases) await expectVisibleBalance(pair);
});

test.describe('static preview media queries', () => {
  test.use({ deviceScaleFactor: 2 });

  test('a high-density screen keeps the correct balance and color scheme', async ({ page, glancePair }) => {
    const show = '.value{display:block}';
    const cases = [];
    for (const [style, image] of [
      [`<style>@media (min-resolution:2dppx){${show}}</style>`, false],
      [`<style media="(min-resolution:2dppx)">${show}</style>`, false],
      [`<style>@media (prefers-color-scheme:dark){${show}}</style>`, true],
      [`<style>@media (max-height:160px){${show}}</style>`, true],
      [`<style media="(min-height:100px)">${show}</style>`, true],
    ] as const) {
      const body = `<!doctype html><style>
          :root{color-scheme:light dark}
          body{background:#222;color:#888;font:24px/40px monospace;padding:18px}
          .value{display:none;color:white}
        </style>${style}<div>Balance</div><div class="value">$1,240</div>`;
      cases.push({ ...await glancePair(body), image });
    }
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto('/search');
    expect(await page.evaluate(() => devicePixelRatio)).toBe(2);
    for (const pair of cases) await expectVisibleBalance(pair);
  });
});

test('a percentage height across an auto-height parent keeps the visible balance', async ({ page, glancePair }) => {
  const { preview, reference } = await glancePair(
    '<section><div style="height:100%;position:relative;overflow:hidden">' +
    '<span style="position:absolute;top:40px;left:20px;font:bold 22px system-ui">Balance $1,240</span></div></section>');
  await page.goto('/search');
  const geometry = [];
  for (const well of [preview, reference]) {
    const frame = well.locator('iframe.widget-ready');
    await expect(frame).toHaveCount(1);
    const text = frame.contentFrame().locator('span');
    await expect(text).toBeInViewport();
    geometry.push(await text.evaluate(node => ({
      top: node.getBoundingClientRect().top,
      height: node.parentElement!.clientHeight,
    })));
    expect((await sampleCanvas(well)).ink).toBeGreaterThan(150);
  }
  expect(geometry[0]).toEqual(geometry[1]);
  expect(geometry[0].top).toBe(40);
  expect(geometry[0].height).toBeGreaterThan(60);
});

test('root-relative text keeps the frame font metrics and fits the card', async ({ page, glancePair }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { preview, reference } = await glancePair(
    '<!doctype html><style>html{font-size:10px}body{font-size:2rem;white-space:nowrap}</style><span>Balance $123,456</span>');
  const portable = await glancePair(
    '<!doctype html><style>html{font-size:10px}</style><main class="jigsmith-ui-v1"><span class="ex-widget-figure">$123,456</span></main>');
  await page.goto('/search');
  const widths = [];
  for (const card of [preview, reference]) {
    const text = card.locator('iframe.widget-ready').contentFrame().locator('span');
    await expect(text).toHaveCSS('font-size', '20px');
    const rect = await text.evaluate(node => ({ width: node.getBoundingClientRect().width,
      clipped: node.getBoundingClientRect().right > window.innerWidth }));
    expect(rect.clipped).toBe(false);
    widths.push(rect.width);
  }
  for (const card of [portable.preview, portable.reference]) {
    await expect(card.locator('iframe.widget-ready').contentFrame().locator('span')).toHaveCSS('font-size', '20px');
  }
  expect(widths[0]).toBe(widths[1]);
});

test('initial and swapped image failures retry once during a filtered search', async ({ page, api, artifacts }) => {
  const { id } = await artifacts.create('<p>Preview</p>', 'Garden ledger');
  expect((await api.put(`/api/artifacts/${id}/widget`, { data: { body: '<!doctype html><p>Seedlings</p>' } })).ok()).toBeTruthy();
  await page.route(`**/w/${id}/image?*`, route => route.fulfill({ status: 404 }));
  // Give the image error time to arrive before htmx starts.
  await page.route('**/htmx/htmx.min.js', async route => {
    await new Promise(resolve => setTimeout(resolve, 500));
    await route.continue();
  });
  let retries = 0;
  page.on('request', req => { if (req.url().endsWith(`/artifacts/${id}/widget/open`)) retries++; });
  await page.goto('/search?q=Garden');
  const frame = page.locator(`[data-href="/artifacts/${id}"] iframe.widget-ready`);
  await expect(frame).toHaveCount(1);
  expect(retries).toBe(1);
  await page.locator('[data-gallery-query]').fill('Missing');
  await expect(frame).toHaveCount(0);
  await page.locator('[data-gallery-query]').fill('ledger');
  await expect(frame).toHaveCount(1);
  expect(retries).toBe(2);
});

test('a scroll before controller startup loads the new viewport before page load', async ({ page, api, artifacts }) => {
  await page.setViewportSize({ width: 375, height: 667 });
  for (let i = 0; i < 8; i++) {
    const { id } = await artifacts.create('<p>Sample</p>', 'Early scroll ' + i);
    expect((await api.put(`/api/artifacts/${id}/widget`, { data: { body: '<!doctype html><p>Ready</p>' } })).ok()).toBeTruthy();
  }
  const scripts = Promise.withResolvers<Route>();
  const firstImage = Promise.withResolvers<Route>();
  const [first] = await (await api.get('/api/artifacts')).json();
  await page.route('**/gallery/controllers.js*', route => scripts.resolve(route), { times: 1 });
  await page.route(`**/w/${first.id}/image?*`, route => firstImage.resolve(route));
  await page.goto('/search', { waitUntil: 'commit' });
  const [controller, image] = await Promise.all([scripts.promise, firstImage.promise]);
  const cards = page.locator('[data-gallery-widget]');
  const index = await cards.evaluateAll(wells => wells.findIndex(w => w.getBoundingClientRect().top >= innerHeight));
  expect(index).toBeGreaterThan(0);
  const target = cards.nth(index);
  await target.evaluate(async well => {
    // Keep the delayed image inside the observation margin. Its response
    // must still be holding up the load event after this short scroll.
    window.scrollBy(0, well.getBoundingClientRect().top - innerHeight + 60);
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
  });
  await expect(target).toBeInViewport();
  await expect(target.locator('.card-widget-default')).toBeVisible();
  await controller.continue();
  await target.locator('img').evaluate((img: HTMLImageElement) => img.decode(), undefined, { timeout: 8000 });
  expect(await page.evaluate(() => document.readyState)).not.toBe('complete');
  await image.continue();
  await page.waitForLoadState('load');
});

test('the gallery waits to load distant images and live frames on a phone', async ({ page, api, artifacts }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 375, height: 667 });
  for (let i = 0; i < 18; i++) await artifacts.create('<p>Sample</p>', 'Preview ' + i);
  const listed = await (await api.get('/api/artifacts')).json();
  const [near, distantImage, distantFrame] = [listed[0].id, listed[16].id, listed[17].id];
  const widget = (id: string) => page.locator(`[data-href="/artifacts/${id}"] .card-widget`);
  for (const id of [near, distantImage, distantFrame]) {
    const body = id === distantFrame
      ? '<p></p><script>document.querySelector("p").textContent = self.origin</script>' : '<!doctype html><p>Ready</p>';
    expect((await api.put(`/api/artifacts/${id}/widget`, { data: { body } })).ok()).toBeTruthy();
  }
  const requests: string[] = [];
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (path.startsWith('/w/')) requests.push(path);
  });
  await page.goto('/search');
  await widget(near).locator('img').evaluate((img: HTMLImageElement) => img.decode());
  await expect(widget(distantFrame).locator('template')).toHaveCount(0);
  await expect(widget(distantImage).locator('img')).toHaveCount(0);
  await expect(widget(distantFrame).locator('iframe')).toHaveCount(0);
  expect(requests).toEqual([`/w/${near}/image`]);

  await widget(distantFrame).scrollIntoViewIfNeeded();
  await widget(distantImage).locator('img').evaluate((img: HTMLImageElement) => img.decode());
  const frame = widget(distantFrame).locator('iframe.widget-ready');
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
  await expect(frame.contentFrame().locator('p')).toHaveText('null');
  expect(requests.sort()).toEqual([`/w/${near}/image`, `/w/${distantImage}/image`, `/w/${distantFrame}`].sort());

  // Older engines can only display the document. They must not request
  // frame credentials for every distant image during initialization.
  await page.addInitScript(() => {
    if (window === window.top) Object.defineProperty(window, 'CSSScopeRule', { value: undefined });
  });
  const refreshes: string[] = [];
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (path.endsWith('/widget/open')) refreshes.push(path);
  });
  requests.length = 0;
  await page.goto('/search?q=Preview');
  await expect(widget(near).locator('iframe.widget-ready')).toHaveAttribute('sandbox', 'allow-scripts');
  expect(refreshes).toEqual([`/artifacts/${near}/widget/open`]);
  expect(requests).toEqual([`/w/${near}`]);
  await widget(distantImage).scrollIntoViewIfNeeded();
  await expect(widget(distantImage).locator('iframe.widget-ready')).toHaveAttribute('sandbox', 'allow-scripts');
  expect(requests).toContain(`/w/${distantImage}`);
  expect(requests.every(path => !path.endsWith('/image'))).toBe(true);
});

test('a removed glance can return on the same card without a page reload', async ({ page, api, artifacts }) => {
  const { id } = await artifacts.create('<p>Balance</p>', 'Balance');
  const path = `/api/artifacts/${id}/widget`;
  expect((await api.put(path, { data: { body: '<!doctype html><p>42</p>' } })).ok()).toBeTruthy();
  await page.goto('/search');
  const card = page.locator(`[data-href="/artifacts/${id}"]`);
  const well = card.locator('.card-widget');
  const read = card.getByRole('button', { name: 'Read glance for Balance' });
  await expect(read).toHaveCount(1);
  await well.locator('img').evaluate((image: HTMLImageElement) => image.decode());
  await scrollAway(well);
  expect((await api.delete(path)).status()).toBe(204);
  const refreshed = page.waitForResponse(res =>
    res.url().endsWith(`/artifacts/${id}/widget/open`) && res.request().headers()['hx-request'] === 'true');
  await page.evaluate(() => window.scrollTo(0, 0));
  expect((await refreshed).status()).toBe(204);
  await expect(well.locator('.card-widget-default')).toBeVisible();
  await expect(read).toHaveCount(0);
  await scrollAway(well);
  expect((await api.put(path, { data: { body: '<p>Updated</p><script>void 0</script>' } })).ok()).toBeTruthy();
  await page.evaluate(() => window.scrollTo(0, 0));
  const frame = well.locator('iframe.widget-ready');
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
  await expect(frame.contentFrame().locator('p')).toHaveText('Updated');
});

test('a removed glance returns a keyboard reader to the card title', async ({ page, api, artifacts }) => {
  const { id } = await artifacts.create('<p>Balance</p>', 'Balance');
  const path = `/api/artifacts/${id}/widget`;
  expect((await api.put(path, { data: { body: '<!doctype html><p>42</p>' } })).ok()).toBeTruthy();
  await page.goto('/search');
  const card = page.locator(`[data-href="/artifacts/${id}"]`);
  const read = card.getByRole('button', { name: 'Read glance for Balance' });
  await read.focus();
  expect((await api.delete(path)).status()).toBe(204);
  await page.keyboard.press('Enter');
  await expect(card.getByRole('link', { name: 'Balance' })).toBeFocused();
  await expect(read).toHaveCount(0);
  await expect(card.locator('.card-widget-default')).toBeVisible();
  // A recreated static glance must still expose its content to the reader.
  const well = card.locator('.card-widget');
  await scrollAway(well);
  expect((await api.put(path, { data: { body: '<!doctype html><p>43</p>' } })).ok()).toBeTruthy();
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(well.locator('iframe.widget-ready').contentFrame().locator('p')).toHaveText('43');
});

test('a glance containing only encoded whitespace shows its monogram', async ({ page, api, artifacts }) => {
  const { id } = await artifacts.create('<p>Balance</p>', 'Balance');
  const body = '<body>&#xFEFF;</body>';
  expect((await api.put(`/api/artifacts/${id}/widget`, { data: { body } })).ok()).toBeTruthy();
  await page.goto('/search');
  const well = page.locator(`[data-href="/artifacts/${id}"] .card-widget`);
  await expect(well).toHaveClass(/widget-failed/);
  await expect(well.locator('.card-widget-default')).toBeVisible();
});

test('a frame can recover after a failed or canceled credential refresh', async ({ page, api, artifacts }) => {
  const { id } = await artifacts.create('<p>Counter</p>', 'Counter');
  const saved = await api.put(`/api/artifacts/${id}/widget`, { data: { body: '<p>Ready</p><script>void 0</script>' } });
  expect(saved.ok()).toBeTruthy();
  await page.goto('/search');
  const well = page.locator(`[data-href="/artifacts/${id}"] .card-widget`);
  const frame = well.locator('iframe.widget-ready');
  await expect(frame).toHaveCount(1);
  const refresh = `**/artifacts/${id}/widget/open`;
  for (const failure of ['network', 'cancel', 'server']) {
    await scrollAway(well);
    if (failure === 'network') await page.route(refresh, route => route.abort(), { times: 1 });
    if (failure === 'server') {
      await page.route(refresh, route => route.fulfill({
        status: 500, contentType: 'text/html', body: '<div class="frag-error">Try again</div>',
      }), { times: 1 });
    }
    await well.evaluate((element, cancel) => new Promise<void>(resolve => {
      if (cancel) element.addEventListener('htmx:before:request', event => event.preventDefault(), { once: true });
      element.addEventListener('htmx:finally:request', () => resolve(), { once: true });
      window.scrollTo(0, 0);
    }), failure === 'cancel');
    await expect(well.locator('.card-widget-default')).toBeVisible();
    await expect(page.locator('.frag-error')).toHaveCount(0);
  }
  await scrollAway(well);
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
  await expect(frame.contentFrame().locator('p')).toHaveText('Ready');

  // Session expiry must still reload the app through htmx's HX-Refresh.
  await scrollAway(well);
  await page.context().clearCookies();
  const expired = page.waitForResponse(refresh);
  await page.evaluate(() => window.scrollTo(0, 0));
  const response = await expired;
  expect(response.status()).toBe(401);
  expect(response.headers()['hx-refresh']).toBe('true');
  await expect(page).toHaveURL(/\/auth\/login\?/);
});

test('a scripted glance stays live and rechecks saved values after scrolling, filtering and pulling', { tag: '@picture' }, async ({ page, api, artifacts, phoneTouch }) => {
  const { id } = await artifacts.create('<p>Account</p>', 'Account');
  const state = async (value: string) => {
    expect((await api.put(`/api/artifacts/${id}/state`, { data: { key: 'balance', value } })).status()).toBe(204);
  };
  await state('12');
  const body = `<!doctype html><style>:root{color-scheme:light dark}</style><h2></h2><script>
    const balance = localStorage.getItem('balance');
    document.querySelector('h2').textContent = 'Balance ' + balance;
    document.body.style.background = balance === '12' ? '#b53030' : '#168044';
    document.dispatchEvent(new Event('jigsmith:glance-ready'));
  </script>`;
  expect((await api.put(`/api/artifacts/${id}/widget`, { data: { body } })).ok()).toBeTruthy();

  let renders = 0;
  page.on('request', r => {
    if (new URL(r.url()).pathname === `/w/${id}`) renders++;
  });
  await page.goto('/search?q=Acc');
  const card = page.locator(`[data-href="/artifacts/${id}"]`);
  const well = card.locator('.card-widget');
  const frame = well.locator('iframe.widget-ready');
  const heading = frame.contentFrame().getByRole('heading');
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
  await expect(heading).toHaveText('Balance 12');
  await expect.poll(() => storedPicture(well)).toBeTruthy();
  await expect(well.locator('canvas')).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Read glance for Account' })).toHaveCount(0);
  await state('34');
  await observeReturn(page);
  await scrollAway(well);
  const recheck = page.waitForResponse(res => res.url().endsWith(`/artifacts/${id}/widget/open`));
  await page.evaluate(() => window.scrollTo(0, 0));
  expect((await recheck).status()).toBe(200);
  await expect(heading).toHaveText('Balance 34');
  await expect(frame).toHaveAttribute('data-previous-at-mount', '');
  const query = page.locator('[data-gallery-query]');
  await query.fill('no match');
  await expect(card).toHaveCount(0);
  await state('56');
  await query.fill('Account');
  await expect(heading).toHaveText('Balance 56');
  expect(renders).toBe(3);
  await state('78');
  await pullToRefresh(phoneTouch);
  await expect(heading).toHaveText('Balance 78');
  await expect(frame).not.toHaveAttribute('data-previous-at-mount', '');
  expect(renders).toBe(4);
  await expect(query).toHaveValue('Account');
  await expect(page.locator('[data-gallery-refresh]')).toBeHidden();
});

test('returning to a card after a network permission change skips its previous picture', { tag: '@picture' },
  async ({ page, api, artifacts }) => {
    const { id } = await artifacts.create('<p>Account</p>');
    const url = `/api/artifacts/${id}`;
    const body = finishedGlance('<p>Account</p>');
    expect((await api.put(`${url}/widget`, { data: { body } })).ok()).toBeTruthy();
    await page.goto('/search');
    const well = page.locator(`[data-href="/artifacts/${id}"] .card-widget`);
    const frame = well.locator('iframe.widget-ready');
    await expect.poll(() => storedPicture(well)).toBeTruthy();
    const previous = await well.getAttribute('data-widget-key');
    await observeReturn(page);
    await scrollAway(well);

    // Hold a successful check for the first return. Leave again before
    // receiving it, change permissions, then return a second time.
    const pending = Promise.withResolvers<() => Promise<void>>();
    await page.route(`**/artifacts/${id}/widget/open`, async route => {
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      pending.resolve(() => route.fulfill({ response }));
    }, { times: 1 });
    await page.evaluate(() => window.scrollTo(0, 0));
    const finishFirst = await pending.promise;
    await scrollAway(well);
    expect((await api.patch(url, { data: { network_allowlist: ['https://data.example'] } })).ok()).toBeTruthy();
    await page.evaluate(() => new Promise<void>(resolve => {
      window.scrollTo(0, 0);
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));
    await finishFirst();
    await expect(frame).toBeVisible();
    await expect(frame).not.toHaveAttribute('data-previous-at-mount', '');
    await expect(well).not.toHaveAttribute('data-widget-key', previous!);
    await expect.poll(() => storedPicture(well)).toBeTruthy();
  });

// Observe the handoff synchronously. A fast frame can finish between two
// Playwright calls, so a later screenshot might only see the live result.
async function observeReturn(page: Page) {
  await page.evaluate(() => {
    document.addEventListener('jigsmith:widget-mounted', event => {
      const frame = event.target as HTMLElement;
      if (frame.previousElementSibling?.matches('.card-widget-previous')) frame.dataset.previousAtMount = '';
    });
  });
}

async function storedPicture(well: Locator, alter?: 'date' | 'ciphertext') {
  return well.evaluate(async (element, field) => {
    const result = <T,>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const db = await result(indexedDB.open('jigsmith-gallery-pictures'));
    try {
      const id = element.getAttribute('data-widget-key')!;
      const store = db.transaction('pictures', field ? 'readwrite' : 'readonly').objectStore('pictures');
      const record = await result(store.get(id));
      if (!record) return null;
      if (field) {
        if (field === 'date') record.created--;
        else new Uint8Array(record.data)[0] ^= 1;
        await result(store.put(record, id));
      }
      return { fields: Object.keys(record).sort(), created: record.created,
        iv: [...record.iv], signature: [...new Uint8Array(record.data, 0, 8)] };
    } finally { db.close(); }
  }, alter);
}

// The actual placeholder can come and go between Playwright calls. Keep
// its pixels and lifetime in the test page without extending the handoff.
type PictureWell = HTMLElement & { previousPicture?: HTMLCanvasElement };
async function recordPreviousPictures(page: Page) {
  await page.addInitScript(() => {
    if (window !== top) return;
    const started = new WeakMap<Node, number>();
    new MutationObserver(records => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof HTMLCanvasElement && node.matches('.card-widget-previous'))) continue;
          document.documentElement.dataset.previousShown = 'true';
          started.set(node, performance.now());
          if (node.getClientRects().length) (record.target as PictureWell).previousPicture = node;
        }
        for (const node of record.removedNodes) {
          const start = started.get(node);
          if (start !== undefined) document.documentElement.dataset.pictureDuration = String(performance.now() - start);
        }
      }
    }).observe(document, { childList: true, subtree: true });
  });
}

function previousPixel(well: Locator) {
  return well.evaluate((element: PictureWell) => {
    const canvas = element.previousPicture;
    return canvas && [...canvas.getContext('2d')!.getImageData(10, 10, 1, 1).data];
  });
}

const day = 24 * 60 * 60 * 1000;

// Advance only the listing clock. Intercepting the whole page in Chromium
// changes the document's network policy for the isolated render origin.
async function setListingTime(page: Page, time: number, delayed = 0) {
  await page.addInitScript(({ time, delayed }) => {
    if (window !== top) return;
    if (delayed) Object.defineProperty(performance, 'timeOrigin', { value: performance.timeOrigin - delayed });
    const watch = new MutationObserver(advance);
    function advance() {
      if (!document.documentElement?.hasAttribute('data-picture-time')) return;
      document.documentElement.dataset.pictureTime = String(time);
      watch.disconnect();
    }
    watch.observe(document, { childList: true, subtree: true });
    advance();
  }, { time, delayed });
}

test('a portable static glance paints the same themed artwork as a frame', async ({ page, glancePair }) => {
  const { preview, reference } = await glancePair(`<!doctype html><style>html{color-scheme:light dark}
    .ex-widget{background:var(--ex-ink);color:var(--ex-surface)}</style>
    <main class="jigsmith-ui-v1"><div class="ex-widget"><strong class="ex-widget-figure">42</strong></div></main>`);
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await page.goto('/search');
    await preview.locator('img').evaluate((img: HTMLImageElement) => img.decode());
    await expect(preview.locator('iframe')).toHaveCount(0);
    await expect(reference.locator('iframe.widget-ready')).toBeVisible();
    const image = await sampleCanvas(preview);
    const frame = await sampleCanvas(reference);
    expect(frame.ink).toBeGreaterThan(50);
    expect(Math.abs(image.background - frame.background)).toBeLessThan(5);
    expect(Math.abs(image.ink / frame.ink - 1)).toBeLessThan(0.15);
  }
});

test('returning to a themed static glance fetches the current owner palette', async ({ page, glance, api }) => {
  const well = await glance(`<!doctype html><style>html{color-scheme:light dark}
    .ex-widget{background:var(--ex-accent)}</style>
    <main class="jigsmith-ui-v1"><div class="ex-widget">Balance</div></main>`);
  const setTheme = async (look: string) => expect((await api.put('/api/library/look', { data: { look } })).ok()).toBeTruthy();
  const background = async () => {
    await well.locator('img').evaluate((img: HTMLImageElement) => img.decode());
    return (await sampleCanvas(well)).background;
  };
  try {
    await page.emulateMedia({ colorScheme: 'light' });
    await setTheme('folio');
    await page.goto('/search');
    expect(await background()).toBe(122);
    await scrollAway(well);
    await setTheme('studio');
    await page.evaluate(() => window.scrollTo(0, 0));
    expect(await background()).toBe(36);
  } finally {
    await setTheme('');
  }
});

test('a themed placeholder survives edits and yields to the live updated frame', { tag: '@picture' },
  async ({ page, api, artifacts }) => {
    const { id } = await artifacts.create('<p>Water</p>', 'Water');
    const save = async (value: number, legacy: boolean) => {
      const body = `<!doctype html><meta name="color-scheme" content="light dark"><style>
        html{color-scheme: light dark} .drop{transform:rotate(45deg);display:inline-block}
        .ex-widget{background:var(--ex-accent);color:var(--ex-on-accent)}
        </style><main class="${legacy ? 'exhibit' : 'jigsmith'}-ui-v1">
        <div class="ex-widget"><span class="ex-widget-figure"><i class="drop">◆</i> <b></b></span>
        <span class="ex-widget-label">Cups today</span></div></main>
        <script>
          const total = document.querySelector('b');
          total.textContent = '${value}';
          ${legacy ? '' : "document.dispatchEvent(new Event('jigsmith:glance-ready'));"}
          addEventListener('next-cup', () => total.textContent = String(Number(total.textContent) + 1));
        </script>`;
      expect((await api.put(`/api/artifacts/${id}/widget`, { data: { body } })).ok()).toBeTruthy();
    };
    const look = async (look: string) => expect((await api.put('/api/library/look', { data: { look } })).ok()).toBeTruthy();
    const well = page.locator(`[data-href="/artifacts/${id}"] .card-widget`);
    const frame = well.locator('iframe.widget-ready');
    const total = frame.contentFrame().locator('b');
    await page.emulateMedia({ colorScheme: 'light' });
    try {
      await look('folio');
      await save(2, true);
      await page.goto('/search');
      await expect(total).toHaveText('2');
      await expect.poll(() => storedPicture(well)).toBeTruthy();
      const old = (await storedPicture(well))!;
      await save(4, false);
      await look('studio');
      const pending = Promise.withResolvers<Route>();
      await page.route(`**/w/${id}?*`, route => pending.resolve(route), { times: 1 });
      await recordPreviousPictures(page);
      await page.reload({ waitUntil: 'commit' });
      const route = await pending.promise;
      const previous = well.locator('.card-widget-previous');
      await expect.poll(() => previousPixel(well)).toEqual([122, 77, 13, 255]);
      await route.continue();
      await expect(total).toHaveText('4');
      await expect(previous).toHaveCount(0);
      await expect(frame.contentFrame().locator('.ex-widget')).toHaveCSS('background-color', 'rgb(36, 86, 214)');
      await expect.poll(async () => (await storedPicture(well))?.iv || old.iv).not.toEqual(old.iv);
      await total.evaluate(() => window.dispatchEvent(new Event('next-cup')));
      await expect(total).toHaveText('5');
      await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
    } finally {
      await look('');
    }
  });

test('encrypted gallery pictures paint the last visit while the sandbox refreshes', { tag: '@picture' },
  async ({ page, api, artifacts, phoneTouch }) => {
    const { id } = await artifacts.create('<p>Balance</p>', 'Balance');
    const set = async (value: string) => {
      expect((await api.put(`/api/artifacts/${id}/state`, { data: { key: 'balance', value } })).status()).toBe(204);
    };
    const body = finishedGlance(`<style>:root{color-scheme:light dark}</style><p>Balance</p>
      <script>document.body.style.background = localStorage.getItem('balance') === 'old' ? '#b53030' : '#168044'</script>`);
    expect((await api.put(`/api/artifacts/${id}/widget`, { data: { body } })).ok()).toBeTruthy();
    await set('old');
    const well = page.locator(`[data-href="/artifacts/${id}"] .card-widget`);
    const previous = well.locator('.card-widget-previous');
    const fresh = well.locator('iframe.widget-ready');
    await page.goto('/search');
    await expect(fresh).toBeVisible();
    await expect.poll(() => storedPicture(well)).toBeTruthy();
    const old = (await storedPicture(well))!;
    expect(old.fields).toEqual(['created', 'data', 'iv']);
    expect(old.iv.length).toBe(12);
    expect(old.signature).not.toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    await expect(page.locator('[data-picture-key]')).toHaveCount(0);
    await set('new');
    await setListingTime(page, old.created + 6 * day);
    const hold = async () => {
      const pending = Promise.withResolvers<Route>();
      await page.route(`**/w/${id}?*`, route => pending.resolve(route), { times: 1 });
      return pending;
    };
    const reload = await hold();
    await recordPreviousPictures(page);
    await page.reload({ waitUntil: 'commit' });
    const render = await reload.promise;
    await expect.poll(() => previousPixel(well)).toEqual([181, 48, 48, 255]);
    expect(await storedPicture(well)).toEqual(old);
    await expect(well.locator('iframe')).toHaveAttribute('sandbox', 'allow-scripts');
    await render.continue();
    await expect(fresh).toBeVisible();
    await expect(previous).toHaveCount(0);
    await expect(fresh.contentFrame().locator('body')).toHaveCSS('background-color', 'rgb(22, 128, 68)');
    await expect.poll(async () => (await storedPicture(well))?.iv || old.iv).not.toEqual(old.iv);
    const pull = await hold();
    await pullToRefresh(phoneTouch);
    const next = await pull.promise;
    await expect(previous).toHaveCount(0);
    await expect.poll(() => storedPicture(well)).toBeNull();
    await next.continue();
    await expect(fresh).toBeVisible();
    await expect.poll(() => storedPicture(well)).toBeTruthy();
  });

// Exercise expiration at the boundary with the timestamp from the authorized
// listing. The dates and ciphertext on disk are never trusted.
test('expired or altered gallery pictures cannot cover a fresh frame', { tag: '@picture' },
  async ({ page, glance }) => {
    const well = await glance(finishedGlance('<h2>Reading list</h2>'));
    await recordPreviousPictures(page);
    await page.goto('/search');
    const picture = well.locator('iframe.widget-ready');
    await expect(picture).toBeVisible();
    await expect.poll(() => storedPicture(well)).toBeTruthy();
    for (const change of ['ciphertext', 'date', 'size', 'week'] as const) {
      const first = (await storedPicture(well))!;
      // The response was issued just before expiry but arrived after it.
      if (change === 'week') await setListingTime(page, first.created + 7 * day - 5000, 5000);
      else if (change === 'size') await page.setViewportSize({ width: 390, height: 844 });
      else await storedPicture(well, change);
      await page.reload();
      await expect(picture, change).toBeVisible();
      await expect.poll(async () => (await storedPicture(well))?.iv || first.iv).not.toEqual(first.iv);
      expect(await page.locator('html').getAttribute('data-previous-shown'), change).toBeNull();
    }
  });

test('a new login and logout clear gallery pictures across tabs', { tag: '@picture' },
  async ({ page, context, glance }) => {
    // Navigation time can lag the wall clock after sleep. It must not
    // decide which login wins or send a real sign-in into a reload loop.
    await context.addInitScript(() => {
      if (window === top) Object.defineProperty(performance, 'timeOrigin', { value: performance.timeOrigin - 3600000 });
    });
    const well = await glance(finishedGlance('<h2>Private</h2>'));
    await page.goto('/search');
    await expect(well.locator('iframe.widget-ready')).toBeVisible();
    await expect.poll(() => storedPicture(well)).toBeTruthy();
    const session = await page.locator('html').getAttribute('data-picture-session');
    expect(session).toBeTruthy();
    // A lagging wall-clock origin alone must not put another network
    // check in front of the next matching visit.
    const checks: string[] = [];
    page.on('request', r => { if (r.url().endsWith('/gallery/session')) checks.push(r.method()); });
    await page.reload();
    await expect(well.locator('iframe.widget-ready')).toBeVisible();
    expect(checks).toEqual([]);
    const other = await context.newPage();
    await other.goto('/profile');
    await other.locator('form[action="/auth/logout"] button').click();
    await expect(page).toHaveURL(/auth\/login/);
    expect(await other.evaluate(() => localStorage.getItem('jigsmith-gallery-pictures'))).toBe('signed-out');
    await expect.poll(() => other.evaluate(async () => (await indexedDB.databases())
      .some(d => d.name === 'jigsmith-gallery-pictures'))).toBe(false);
    await login(context);
    // If the frame finishes before the login check, the first visit
    // should still save its picture once the browser confirms the login.
    const check = Promise.withResolvers<Route>();
    await page.route('**/gallery/session', route => check.resolve(route), { times: 1 });
    await page.goto('/search', { waitUntil: 'domcontentloaded' });
    await expect(well.locator('iframe.widget-ready')).toBeAttached();
    await (await check.promise).continue();
    await expect(well.locator('iframe.widget-ready')).toBeVisible();
    await expect.poll(() => storedPicture(well)).toBeTruthy();
    expect(await page.locator('html').getAttribute('data-picture-session')).not.toBe(session);
    await other.close();
  });

test('a browser without secure storage keeps the live gallery on every login', { tag: '@picture' },
  async ({ page, context, glance }) => {
    const well = await glance(finishedGlance('<h2>Private</h2>'));
    await page.addInitScript(() => {
      if (top !== window) return;
      Object.defineProperty(crypto, 'subtle', { value: undefined });
      Object.defineProperty(crypto, 'randomUUID', { value: undefined });
    });
    const checks: string[] = [];
    page.on('request', r => { if (r.url().endsWith('/gallery/session')) checks.push(r.method()); });
    await page.goto('/profile');
    await page.evaluate(() => localStorage.setItem('jigsmith-gallery-pictures', 'signed-out'));
    await page.locator('form[action="/auth/logout"] button').click();
    await expect(page).toHaveURL(/auth\/login/);
    await login(context);
    for (let i = 0; i < 2; i++) {
      await page.goto('/search');
      await expect(well.locator('iframe.widget-ready')).toBeVisible();
      await expect(page.locator('[data-picture-key]')).toHaveCount(0);
    }
    expect(checks).toEqual([]);
  });

for (const denied of ['writes', 'access']) {
  test(`a confirmed login change retires the gallery when local storage rejects ${denied}`, { tag: '@picture' },
    async ({ page, context, glance }) => {
      await page.addInitScript(denied => {
        if (top !== window) return;
        if (denied === 'access') {
          Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('Denied', 'SecurityError'); } });
          return;
        }
        const put = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (key === 'jigsmith-gallery-pictures') throw new DOMException('Full', 'QuotaExceededError');
          put.call(this, key, value);
        };
      }, denied);
      const well = await glance(finishedGlance('<h2>Private</h2>'));
      await page.goto('/search', { waitUntil: 'commit' });
      await expect(well.locator('iframe.widget-ready')).toBeVisible();
      const first = await page.locator('html').getAttribute('data-picture-session');
      expect(first).toBeTruthy();
      // A cookie event may start the check even before visibility returns.
      // Hold it until then so the reload cannot interrupt the test input.
      const resumed = Promise.withResolvers<void>();
      await page.route('**/gallery/session', async route => {
        await resumed.promise;
        await route.continue();
      });
      await login(context);
      const next = (await context.request.head('/gallery/session')).headers()['x-jigsmith-gallery-session'];
      expect(next).toBeTruthy();
      expect(next).not.toBe(first);
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      resumed.resolve();
      await expect(page.locator('html')).toHaveAttribute('data-picture-session', next);
      await expect(well.locator('iframe.widget-ready')).toBeVisible();
      await expect(well.locator('.card-widget-previous')).toHaveCount(0);
      // No successful publication meant no acknowledgement on behalf of other tabs.
      expect((await context.cookies()).some(cookie => cookie.name === 'jigsmith_gallery_recheck')).toBe(true);
    });
}

test('an unavailable session check retires the old gallery and falls back to a fresh listing', { tag: '@picture' },
  async ({ page, context, glance }) => {
    await page.addInitScript(() => {
      if (top !== window) return;
      document.cookie = '__client_uat=1; Path=/';
      window.addEventListener('storage', event => {
        if (document.documentElement.hasAttribute('data-suspended')) event.stopImmediatePropagation();
      });
      const put = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (this === sessionStorage) throw new DOMException('Full', 'QuotaExceededError');
        put.call(this, key, value);
      };
    });
    const well = await glance(finishedGlance('<h2>Private</h2>'));
    await page.goto('/search');
    await expect(well.locator('iframe.widget-ready')).toBeVisible();
    await expect.poll(() => storedPicture(well)).toBeTruthy();
    const first = await page.locator('html').getAttribute('data-picture-session');
    // Simulate a tab that missed the brief sign-in notification. The
    // destination page still needs to retire the old gallery on failure.
    await page.evaluate(() => { Object.defineProperty(document, 'cookie', { value: '__client_uat=1' }); });
    await login(context);
    const other = await context.newPage();
    await other.route('**/gallery/session', route => route.fulfill({ status: 503 }));
    // Keep the first recheck stalled. If the next check also fails, give
    // the user the new authenticated document without restoring pictures.
    let checks = 0;
    await page.route('**/gallery/session', route => {
      if (++checks > 1) return route.fulfill({ status: 503 });
    });
    await other.goto('/settings');
    const next = await other.locator('html').getAttribute('data-picture-session');
    expect(next).toBeTruthy();
    expect(next).not.toBe(first);
    await expect(page.locator('html')).toHaveAttribute('data-picture-session', next!);
    await expect(well.locator('iframe.widget-ready')).toBeVisible();
    await expect(well.locator('.card-widget-previous')).toHaveCount(0);
    expect(checks).toBe(2);
    expect(await page.evaluate(() => history.state?.galleryLoginRetry)).toBeUndefined();
    const disabled = await page.evaluate(() => localStorage.getItem('jigsmith-gallery-pictures'));
    expect(disabled).toMatch(/^unconfirmed\./);
    // An unchanged hosted client must not trigger another check and
    // reload when focus returns after the fallback.
    expect(await page.evaluate(() => {
      const send = window.fetch;
      let again = false;
      window.fetch = (...args) => { again = true; return send(...args); };
      window.dispatchEvent(new Event('focus'));
      window.fetch = send;
      return again;
    })).toBe(false);
    // An unchanged fallback can stay open. A different login must retire
    // it even if every session HEAD still fails. Suppress the transient
    // notification and the storage event as they can be missed in sleep.
    await page.evaluate(() => {
      document.documentElement.dataset.suspended = '';
      Object.defineProperty(document, 'cookie', { value: '__client_uat=1' });
    });
    await login(context);
    await other.reload();
    const last = await other.locator('html').getAttribute('data-picture-session');
    expect(last).toBeTruthy();
    expect(last).not.toBe(next);
    await expect.poll(() => other.evaluate(() => localStorage.getItem('jigsmith-gallery-pictures'))).not.toBe(disabled);
    await expect(page.locator('html')).toHaveAttribute('data-picture-session', next!);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(page.locator('html')).toHaveAttribute('data-picture-session', last!);
    await expect(well.locator('iframe.widget-ready')).toBeVisible();
    await expect(well.locator('.card-widget-previous')).toHaveCount(0);
    await other.close();
  });

for (const during of ['listing', 'check']) {
  test(`a login during the retry ${during} retires the previous gallery even in an outage`, { tag: '@picture' },
    async ({ page, context, glance }) => {
      const well = await glance(finishedGlance('<h2>Private</h2>'));
      const session = async () => (await context.request.head('/gallery/session')).headers()['x-jigsmith-gallery-session'];
      const before = await session();
      const signedIn = Promise.withResolvers<string>();
      async function changeLogin() {
        // The new login can land outside the app. Only its notice reaches this tab.
        await login(context);
        signedIn.resolve(await session());
      }
      let listings = 0;
      await page.route('**/search', async route => {
        if (++listings !== 2 || during !== 'listing') return route.continue();
        const response = await route.fetch();
        expect(await response.text()).toContain(`data-picture-session="${before}"`);
        await changeLogin();
        await route.fulfill({ response });
      });
      let checks = 0;
      await page.route('**/gallery/session', async route => {
        if (++checks === 2 && during === 'check') await changeLogin();
        await route.fulfill({ status: 503 });
      });
      await page.goto('/search', { waitUntil: 'commit' });
      const after = await signedIn.promise;
      expect(after).toBeTruthy();
      expect(after).not.toBe(before);
      await expect(page.locator('html')).toHaveAttribute('data-picture-session', after);
      await expect(well.locator('iframe.widget-ready')).toBeVisible();
      await expect(well.locator('.card-widget-previous')).toHaveCount(0);
      expect(listings).toBe(3);
      expect(await page.evaluate(() => history.state?.galleryLoginRetry)).toBeUndefined();
    });
}

test('logout overtakes a delayed first gallery even with an empty picture store', { tag: '@picture' },
  async ({ page, context, glance }) => {
    await glance(finishedGlance('<h2>Private</h2>'));
    const held = Promise.withResolvers<() => Promise<void>>();
    await page.route('**/search', async route => {
      const response = await route.fetch();
      expect(await response.text()).toContain('data-picture-session');
      held.resolve(() => route.fulfill({ response }));
    }, { times: 1 });
    const visiting = page.goto('/search', { waitUntil: 'commit' });
    const release = await held.promise;
    // No app document has run yet. Only the server's sign-out notification
    // can tell this response that it no longer belongs to the browser.
    const out = await context.request.post('/auth/logout', { maxRedirects: 0 });
    expect(out.status()).toBe(302);
    await release();
    await visiting;
    await expect(page).toHaveURL(/auth\/login/);
    await expect.poll(() => page.evaluate(() => localStorage.getItem('jigsmith-gallery-pictures'))).toBe('signed-out');
  });

test('a stalled listing cannot unlock a previous login after the notice has disappeared', { tag: '@picture' },
  async ({ page, context, glance }) => {
    const well = await glance(finishedGlance('<h2>Private</h2>'));
    await page.goto('/search');
    await expect(well.locator('iframe.widget-ready')).toBeVisible();
    await expect.poll(() => storedPicture(well)).toBeTruthy();
    const first = await page.locator('html').getAttribute('data-picture-session');
    await page.goto('about:blank');
    await page.addInitScript(() => {
      if (window !== top) return;
      const now = performance.now.bind(performance);
      Object.defineProperty(performance, 'now', { value: () => now() + 65000 });
    });
    const held = Promise.withResolvers<() => Promise<void>>();
    await page.route('**/search', async route => {
      const response = await route.fetch();
      expect(await response.text()).toContain(`data-picture-session="${first}"`);
      held.resolve(() => route.fulfill({ response }));
    }, { times: 1 });
    const visiting = page.goto('/search', { waitUntil: 'commit' });
    const release = await held.promise;
    await login(context);
    await context.clearCookies({ name: 'jigsmith_gallery_recheck' });
    const current = (await context.request.head('/gallery/session')).headers()['x-jigsmith-gallery-session'];
    expect(current).not.toBe(first);
    await release();
    await visiting;
    await expect(page.locator('html')).toHaveAttribute('data-picture-session', current);
    await expect(well.locator('iframe.widget-ready')).toBeVisible();
  });

test('a returning gallery checks the login even after the notification expired', { tag: '@picture' },
  async ({ page, context, glance }) => {
    const well = await glance(finishedGlance('<h2>Private</h2>'));
    await page.goto('/search');
    await expect(well.locator('iframe.widget-ready')).toBeVisible();
    const first = await page.locator('html').getAttribute('data-picture-session');
    // A change to the hosted login hint only triggers a server check.
    // The server still confirms this browser has the same session.
    const checked = page.waitForResponse(r => r.url().endsWith('/gallery/session'));
    await page.evaluate(() => {
      document.cookie = '__client_uat=1; Path=/';
      window.dispatchEvent(new Event('focus'));
    });
    expect((await checked).status()).toBe(204);
    await expect(page.locator('html')).toHaveAttribute('data-picture-session', first!);
    await expect(well.locator('iframe.widget-ready')).toBeVisible();
    // Simulate a suspended tab missing the whole notification window.
    await page.evaluate(() => { Object.defineProperty(document, 'cookie', { value: '__client_uat=1' }); });
    await login(context);
    await context.clearCookies({ name: 'jigsmith_gallery_recheck' });
    // Check synchronously in the same task, before the server can answer.
    const visibility = await well.locator('iframe.widget-ready').evaluate(node => {
      document.dispatchEvent(new Event('visibilitychange'));
      return getComputedStyle(node).visibility;
    });
    expect(visibility).toBe('hidden');
    await expect(page.locator('html')).not.toHaveAttribute('data-picture-session', first!);
    await expect(well.locator('iframe.widget-ready')).toBeVisible();
    await expect.poll(() => storedPicture(well)).toBeTruthy();
  });

test('an older session check cannot consume a second login during the check', { tag: '@picture' },
  async ({ page, context, glance }) => {
    const well = await glance(finishedGlance('<h2>Private</h2>'));
    const settings = await context.newPage();
    const check = Promise.withResolvers<() => Promise<void>>();
    await settings.route('**/gallery/session', async route => {
      const response = await route.fetch();
      expect(response.status()).toBe(204);
      check.resolve(() => route.fulfill({ response }));
    }, { times: 1 });
    await settings.goto('/settings', { waitUntil: 'domcontentloaded' });
    const releaseCheck = await check.promise;
    const first = await settings.locator('html').getAttribute('data-picture-session');
    const held = Promise.withResolvers<() => Promise<void>>();
    await page.route('**/search', async route => {
      const response = await route.fetch();
      expect(await response.text()).toContain(`data-picture-session="${first}"`);
      held.resolve(() => route.fulfill({ response }));
    }, { times: 1 });
    const visiting = page.goto('/search', { waitUntil: 'commit' });
    const releasePage = await held.promise;
    // A public redirect may run no app scripts in the signing-in tab.
    await login(context);
    const current = (await context.request.head('/gallery/session')).headers()['x-jigsmith-gallery-session'];
    expect(current).toBeTruthy();
    expect(current).not.toBe(first);
    await releaseCheck();
    await expect.poll(() => settings.evaluate(() => localStorage.getItem('jigsmith-gallery-pictures'))).toContain(current);
    await releasePage();
    await visiting;
    await expect(page.locator('html')).toHaveAttribute('data-picture-session', current);
    await expect(well.locator('iframe.widget-ready')).toBeVisible();
    await settings.close();
  });

// Fire both sides of an app switch. Check immediately, while the
// server response is still pending, so a flash of a hidden page fails.
async function expectUninterruptedReturn(page: Page, picture: Locator, away: number) {
  const search = page.locator('.gallery-page-search [data-gallery-query]');
  await search.focus();
  const state = await picture.evaluate((node, elapsed) => {
    const input = document.activeElement;
    const now = Date.now;
    Date.now = () => now() - elapsed;
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    Reflect.deleteProperty(document, 'visibilityState');
    Date.now = now;
    document.dispatchEvent(new Event('visibilitychange'));
    return { visible: getComputedStyle(node).visibility, focused: input === document.activeElement };
  }, away);
  expect(state).toEqual({ visible: 'visible', focused: true });
  await expect(search).toBeFocused();
}

test('a failed connection on return preserves the admitted gallery and retries online', { tag: '@picture' },
  async ({ page, glance }) => {
    const well = await glance(finishedGlance('<h2>Private</h2>'));
    await page.goto('/search');
    const picture = well.locator('iframe.widget-ready');
    await expect(picture).toBeVisible();
    await expect.poll(() => storedPicture(well)).toBeTruthy();
    const original = await picture.elementHandle();
    const stored = await storedPicture(well);
    await page.route('**/gallery/session', route => route.fulfill({ status: 503 }), { times: 1 });
    const failed = page.waitForResponse(r => r.url().endsWith('/gallery/session'));
    await expectUninterruptedReturn(page, picture, 3000);
    expect((await failed).status()).toBe(503);
    await expect(picture).toBeVisible();
    const retry = page.waitForResponse(r => r.url().endsWith('/gallery/session'));
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    expect((await retry).status()).toBe(204);
    await expect(picture).toBeVisible();
    expect(await picture.evaluate((node, first) => node === first, original)).toBe(true);
    expect(await storedPicture(well)).toEqual(stored);
  });

test('a hosted gallery renews an expired token on return without replacing its pictures', { tag: '@picture' },
  async ({ page, glance }) => {
    const well = await glance(finishedGlance('<h2>Private</h2>'));
    await page.goto('/search');
    const picture = well.locator('iframe.widget-ready');
    await expect(picture).toBeVisible();
    await expect.poll(() => storedPicture(well)).toBeTruthy();
    const original = await picture.elementHandle();
    const stored = await storedPicture(well);
    // Use the same test identity format as api.session.test.mjs. Only the
    // client sees this value. The fixture's real cookie authorizes the HEAD.
    await page.evaluate(() => {
      const meta = document.createElement('meta');
      meta.name = 'clerk-session-user';
      meta.content = 'user_a';
      document.head.append(meta);
      const identity = btoa(JSON.stringify({ sub: meta.content, sid: 'sess_user_a' }));
      const value = 'test.' + identity + '.test';
      Object.defineProperty(document, 'cookie', { value: '__session=' + value });
      Object.assign(window, { JigsmithClerk: { start: async () => ({
        session: { getToken: async () => {
          document.documentElement.dataset.renewed = 'true';
          return value;
        } },
      }) } });
    });
    await page.route('**/gallery/session', route => route.fulfill({ status: 401 }), { times: 1 });
    const renewed = page.waitForResponse(r => r.url().endsWith('/gallery/session') && r.status() === 204);
    await expectUninterruptedReturn(page, picture, 120000);
    await renewed;
    await expect(page.locator('html')).toHaveAttribute('data-renewed', 'true');
    await expect(picture).toBeVisible();
    expect(await picture.evaluate((node, first) => node === first, original)).toBe(true);
    expect(await storedPicture(well)).toEqual(stored);
  });

test('a login going straight to the public render origin retires the old gallery', { tag: '@picture' },
  async ({ page, context, glance }) => {
    const well = await glance(finishedGlance('<h2>Private</h2>'));
    await page.goto('/search');
    await expect(well.locator('iframe.widget-ready')).toBeVisible();
    await expect.poll(() => storedPicture(well)).toBeTruthy();
    const first = await page.locator('html').getAttribute('data-picture-session');
    const other = await context.newPage();
    await other.goto('/auth/login?next=/s/unknown');
    await other.locator('#username').fill(owner.username);
    await other.locator('#password').fill(owner.password);
    await other.locator('button[type="submit"]').click();
    await expect(other).toHaveURL(renderOrigin + '/s/unknown');
    await page.bringToFront();
    await expect.poll(() => page.evaluate(() => localStorage.getItem('jigsmith-gallery-pictures'))).not.toContain(first);
    await expect(page.locator('html')).not.toHaveAttribute('data-picture-session', first!);
    await expect(well.locator('iframe.widget-ready')).toBeVisible();
    await expect.poll(() => storedPicture(well)).toBeTruthy();
    await other.close();
  });

// Run both request orders. The login POST can start first and still
// leave the old cookie active while the other tab opens a gallery.
for (const { destination, loginFirst } of [
  { destination: '/settings', loginFirst: false },
  { destination: '/artifacts/missing', loginFirst: true },
]) {
  test(`a delayed gallery cannot take over a newer login landing on ${destination}`, { tag: '@picture' },
    async ({ page, context, glance }) => {
      const well = await glance(finishedGlance('<h2>Private</h2>'));
      await page.goto('/search');
      await expect(well.locator('iframe.widget-ready')).toBeVisible();
      await expect.poll(() => storedPicture(well)).toBeTruthy();
      const first = await page.locator('html').getAttribute('data-picture-session');
      expect(first).toBeTruthy();

      const other = await context.newPage();
      await other.goto('/auth/login?next=' + encodeURIComponent(destination));
      await other.locator('#username').fill(owner.username);
      await other.locator('#password').fill(owner.password);
      const submit = () => other.locator('button[type="submit"]').click();
      const post = Promise.withResolvers<Route>();
      await other.route('**/auth/local', route => post.resolve(route), { times: 1 });
      const sending = loginFirst && submit();
      if (loginFirst) await post.promise;

      const late = await context.newPage();
      const release = Promise.withResolvers<() => Promise<void>>();
      await late.route('**/search', async route => {
        const response = await route.fetch();
        expect(await response.text()).toContain(`data-picture-session="${first}"`);
        release.resolve(() => route.fulfill({ response }));
      }, { times: 1 });
      const visiting = late.goto('/search', { waitUntil: 'commit' });
      const resume = await release.promise;
      const signingIn = sending || submit();
      await (await post.promise).continue();
      await signingIn;
      await expect(other).toHaveURL(destination);
      if (loginFirst) await expect(other.locator('.jigsmith-404')).toBeVisible();
      const marker = () => other.evaluate(() => localStorage.getItem('jigsmith-gallery-pictures'));
      await expect.poll(marker).not.toContain(first);
      const current = await marker();
      const next = current!.split('.')[0];
      expect(next).toHaveLength(43);
      await expect(page.locator('html')).toHaveAttribute('data-picture-session', next);

      await resume();
      await visiting;
      await expect(late.locator('html')).toHaveAttribute('data-picture-session', next);
      await expect(late.locator('iframe.widget-ready')).toBeVisible();
      expect(await marker()).toBe(current);
      await late.close();
      await other.close();
    });
}

test('a failed live frame stays hidden after a saved picture leaves', { tag: '@picture' },
  async ({ page, api, artifacts }) => {
    const { id } = await artifacts.create('<p>Balance</p>');
    const body = finishedGlance(`<p>Balance</p><script>
      if (localStorage.getItem('fail')) throw new Error('Balance unavailable');
    </script>`);
    expect((await api.put(`/api/artifacts/${id}/widget`, { data: { body } })).ok()).toBeTruthy();
    const well = page.locator(`[data-href="/artifacts/${id}"] .card-widget`);
    await page.goto('/search');
    await expect.poll(() => storedPicture(well)).toBeTruthy();
    expect((await api.put(`/api/artifacts/${id}/state`, { data: { key: 'fail', value: 'true' } })).status()).toBe(204);
    await recordPreviousPictures(page);
    const pending = Promise.withResolvers<Route>();
    await page.route(`**/w/${id}?*`, route => pending.resolve(route), { times: 1 });
    await page.reload({ waitUntil: 'commit' });
    const request = await pending.promise;
    await expect.poll(() => previousPixel(well)).toBeDefined();
    await request.continue();
    await expect(well).toHaveClass(/widget-failed/);
    await expect(well.locator('.card-widget-previous')).toHaveCount(0);
    await expect(well.locator('.card-widget-monogram')).toBeVisible();
    await expect(well.locator('iframe')).toHaveCSS('display', 'none');
  });

test('a slow live render cannot leave stale values on screen', { tag: '@picture' },
  async ({ page, glance }) => {
    const well = await glance(finishedGlance('<p>Balance</p>'));
    await page.goto('/search');
    await expect.poll(() => storedPicture(well)).toBeTruthy();
    const pending = Promise.withResolvers<Route>();
    await page.route('**/w/**', route => pending.resolve(route), { times: 1 });
    await recordPreviousPictures(page);
    await page.reload({ waitUntil: 'commit' });
    const request = await pending.promise;
    await expect(page.locator('html')).toHaveAttribute('data-picture-duration', /[0-9]/);
    const duration = Number(await page.locator('html').getAttribute('data-picture-duration'));
    // Allow for event loop scheduling while still detecting a return to the six-second timeout.
    expect(duration).toBeGreaterThan(400);
    expect(duration).toBeLessThan(1500);
    await expect(well.locator('canvas')).toHaveCount(0);
    // This must happen at picture expiry, before the six-second frame timeout.
    expect(await well.locator('.card-widget-monogram').isVisible()).toBe(true);
    await request.continue();
    await expect(well.locator('iframe.widget-ready')).toBeVisible();
    await expect(well.locator('.card-widget-monogram')).toBeHidden();
  });

test('a previous picture yields to a healthy glance that no longer opts in', { tag: '@picture' },
  async ({ page, api, artifacts }) => {
    const { id } = await artifacts.create('<p>Balance</p>');
    const body = `<!doctype html><p>Balance</p><script>
      if (localStorage.getItem('updated')) document.querySelector('p').textContent = 'Updated';
      else document.dispatchEvent(new Event('jigsmith:glance-ready'));
    </script>`;
    expect((await api.put(`/api/artifacts/${id}/widget`, { data: { body } })).ok()).toBeTruthy();
    const well = page.locator(`[data-href="/artifacts/${id}"] .card-widget`);
    await page.goto('/search');
    await expect(well.locator('iframe.widget-ready')).toBeVisible();
    await expect.poll(() => storedPicture(well)).toBeTruthy();
    const old = await storedPicture(well);
    expect((await api.put(`/api/artifacts/${id}/state`, { data: { key: 'updated', value: 'yes' } })).status()).toBe(204);
    const pending = Promise.withResolvers<Route>();
    await page.route(`**/w/${id}?*`, route => pending.resolve(route), { times: 1 });
    await recordPreviousPictures(page);
    await page.reload({ waitUntil: 'commit' });
    const previous = well.locator('.card-widget-previous');
    await expect.poll(() => previousPixel(well)).toBeDefined();
    await (await pending.promise).continue();
    await expect(well.locator('iframe.widget-ready').contentFrame().getByText('Updated')).toBeVisible();
    await expect(previous).toHaveCount(0, { timeout: 2000 });
    expect(await storedPicture(well)).toEqual(old);
  });

test('Back from an artifact rechecks the gallery and updates the picture', { tag: '@picture' },
  async ({ page, api, artifacts }) => {
    const { id } = await artifacts.create('<p>Account</p>', 'Account');
    const body = finishedGlance(`<p>Account</p><script>
      document.body.style.background = localStorage.getItem('updated') ? '#168044' : '#b53030'
    </script>`);
    expect((await api.put(`/api/artifacts/${id}/widget`, { data: { body } })).ok()).toBeTruthy();
    const card = page.locator(`[data-href="/artifacts/${id}"]`);
    const picture = card.locator('iframe.widget-ready');
    const background = picture.contentFrame().locator('body');
    await page.goto('/search');
    await expect(background).toHaveCSS('background-color', 'rgb(181, 48, 48)');
    await expect.poll(() => storedPicture(card.locator('.card-widget'))).toBeTruthy();
    await card.getByRole('link', { name: 'Account', exact: true }).click();
    await expect(page).toHaveURL(new RegExp('/artifacts/' + id));
    expect((await api.put(`/api/artifacts/${id}/state`, { data: { key: 'updated', value: 'yes' } })).status()).toBe(204);
    const response = page.waitForResponse(r => r.request().isNavigationRequest() && new URL(r.url()).pathname === '/search');
    await page.goBack({ waitUntil: 'commit' });
    expect((await response).status()).toBe(200);
    await expect(picture).toBeVisible();
    await expect(background).toHaveCSS('background-color', 'rgb(22, 128, 68)');
  });

test('blocked picture storage keeps the live gallery and manual refresh working', { tag: '@picture' },
  async ({ page, glance, phoneTouch }) => {
    const well = await glance(finishedGlance('<p>Live</p>'));
    await page.addInitScript(() => {
      if (window === top) Object.defineProperty(window, 'indexedDB', { get() { throw new Error('Unavailable'); } });
    });
    await page.goto('/search');
    const picture = well.locator('iframe.widget-ready');
    await expect(picture).toBeVisible();
    const first = await picture.elementHandle();
    await pullToRefresh(phoneTouch);
    await expect.poll(() => first!.evaluate(el => el.isConnected)).toBe(false);
    await expect(picture).toBeVisible();
    await expect(well.locator('.card-widget-previous')).toHaveCount(0);
  });

function finishedGlance(markup: string) {
  return `<!doctype html>${markup}<script>document.dispatchEvent(new Event('jigsmith:glance-ready'))</script>`;
}

// A native frame can also be visible before the gallery tries to capture it.
// Wait for the actual picture request in tests of the fallback behavior.
function observedGlance(markup: string) {
  return finishedGlance(`${markup}<script>
    addEventListener('message', e => {
      if (e.data === 'jigsmith:glance') document.body.dataset.requested = 'true';
    });
  </script>`);
}

test('Read glance takes precedence over a delayed preview check', { tag: '@picture' }, async ({ page, api, artifacts, browserName }) => {
  test.skip(browserName === 'webkit', 'WebKit already uses a readable frame');
  const { id } = await artifacts.create('<p>Balance</p>', 'Balance');
  const body = '<!doctype html><h2>Balance $420</h2>';
  expect((await api.put(`/api/artifacts/${id}/widget`, { data: { body } })).ok()).toBeTruthy();
  const card = page.locator(`[data-href="/artifacts/${id}"]`);
  const well = card.locator('.card-widget');
  await page.goto('/search');
  await expect(well.locator('img')).toBeVisible();
  await scrollAway(well);
  const url = `/artifacts/${id}/widget/open`;
  const delayed = Promise.withResolvers<Route>();
  await page.route('**' + url, route => delayed.resolve(route), { times: 1 });
  await page.evaluate(() => window.scrollTo(0, 0));
  const check = await delayed.promise;
  expect(check.request().headers()['x-jigsmith-preview']).toBe('true');
  const read = card.getByRole('button', { name: 'Read glance for Balance' });
  const documentRequest = page.waitForRequest(r => r.url().endsWith(url));
  await read.focus();
  await page.keyboard.press('Enter');
  await check.continue();
  expect((await documentRequest).headers()['x-jigsmith-preview']).toBeUndefined();
  const frame = well.locator('iframe.widget-ready');
  await expect(frame.contentFrame().getByRole('heading', { name: 'Balance $420' })).toBeVisible();
  await expect(well).toBeFocused();
  await expect(read).toHaveCount(0);
  await expect(well.locator('canvas')).toHaveCount(0);
});

test('returning to a gallery renews live frames and a failed refresh can retry', { tag: '@picture' }, async ({ page, api, artifacts, phoneTouch }) => {
  const { id } = await artifacts.create('<p>Plan</p>', 'Plan');
  const body = finishedGlance('<p>Next run</p>');
  expect((await api.put(`/api/artifacts/${id}/widget`, { data: { body } })).ok()).toBeTruthy();
  expect((await api.put(`/api/artifacts/${id}/starred`, { data: { starred: true } })).ok()).toBeTruthy();
  const picture = page.locator(`[data-href="/artifacts/${id}"] iframe.widget-ready`);
  const refresh = page.locator('[data-gallery-refresh]');
  let renders = 0;
  page.on('request', r => {
    if (new URL(r.url()).pathname === `/w/${id}`) renders++;
  });
  await page.goto('/');
  await expect(picture).toBeVisible();
  const original = await picture.elementHandle();
  const well = page.locator(`[data-href="/artifacts/${id}"] .card-widget`);
  await expect.poll(() => storedPicture(well)).toBeTruthy();
  await observeReturn(page);
  await page.locator('.gallery-spaces [href="/activity"]').click();
  await expect(page.locator('.activity-feed')).toBeAttached();
  await expect(refresh).toHaveCount(0);
  await page.locator('.gallery-spaces [href="/"]').click();
  await expect(picture).toBeVisible();
  await expect(picture).toHaveAttribute('data-previous-at-mount', '');
  expect(await picture.evaluate((current, first) => current === first, original)).toBe(false);
  expect(renders).toBe(2);

  for (const failure of ['network', 'server', 'retry']) {
    await page.route('**/partials/gallery-grid*', route => failure === 'network' ? route.abort() :
      route.fulfill({ status: 503, contentType: 'text/html', body: '<p>Unavailable</p>' }), { times: 1 });
    if (failure === 'retry') await page.locator('[data-gallery-search-error] button').click();
    else await pullToRefresh(phoneTouch);
    await expect(page.locator('[data-gallery-search-error]')).toBeVisible();
    await expect(refresh).toBeHidden();
    await expect(picture).toBeVisible();
    expect(renders).toBe(2);
  }
  await page.locator('[data-gallery-search-error] button').click();
  await expect.poll(() => renders).toBe(3);
  await expect(picture).toBeVisible();
  await expect(page.locator('[data-gallery-search-error]')).toBeHidden();
});

test('a resize or scheme change updates the live frame and an unavailable capture leaves the frame intact', { tag: '@picture' }, async ({ page, api, artifacts }) => {
  const { id } = await artifacts.create('<p>Progress</p>', 'Progress');
  const body = finishedGlance(`<style>
    :root { color-scheme: light dark; --accent: #abcdef }
    @media (prefers-color-scheme: dark) { :root { --accent: #345678 } }
    body { background: var(--accent) }
  </style><p>Progress</p>`);
  const url = `/api/artifacts/${id}/widget`;
  expect((await api.put(url, { data: { body } })).ok()).toBeTruthy();
  const well = page.locator(`[data-href="/artifacts/${id}"] .card-widget`);
  const frame = well.locator('iframe.widget-ready');
  const background = frame.contentFrame().locator('body');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/search');
  await expect(background).toHaveCSS('background-color', 'rgb(171, 205, 239)');
  await expect.poll(() => storedPicture(well)).toBeTruthy();
  await observeReturn(page);
  const original = await frame.elementHandle();
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(background).toHaveCSS('background-color', 'rgb(52, 86, 120)');
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await frame.evaluate((el, first) => el === first, original)).toBe(true);
  await scrollAway(well);
  const drawing = finishedGlance('<canvas></canvas><p>Custom drawing</p>');
  expect((await api.put(url, { data: { body: drawing } })).ok()).toBeTruthy();
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(well.locator('iframe.widget-ready').contentFrame().locator('p')).toHaveText('Custom drawing');
  await expect(frame).not.toHaveAttribute('data-previous-at-mount', '');
  await expect(well.locator('canvas')).toHaveCount(0);
});

test('a phone pull tracks the finger, resists long drags and cancels on reversal', { tag: '@picture' }, async ({ page, phoneTouch: touch }) => {
  await page.goto('/');
  const heading = page.locator('.gallery-heading');
  const indicator = page.locator('[data-gallery-refresh]');
  const arrowCenter = () => indicator.locator('svg').evaluate(el => {
    const { left, width } = el.getBoundingClientRect();
    return left + width / 2;
  });
  const top = () => heading.evaluate(el => el.getBoundingClientRect().top);
  const rest = await top();
  const indicatorTop = () => indicator.evaluate(el => el.getBoundingClientRect().top);
  const origin = await indicatorTop();
  const header = await page.locator('[data-app-header]').boundingBox();
  const tabs = await page.locator('.gallery-rail').boundingBox();
  const requests: string[] = [];
  page.on('request', r => {
    if (new URL(r.url()).pathname === '/partials/gallery-grid') requests.push(r.url());
  });

  await touch('touchStart', 100);
  await touch('touchMove', 140);
  await expect(indicator).toHaveText('Pull to refresh');
  const short = await top();
  const arrowX = await arrowCenter();
  expect(short).toBeGreaterThan(rest);
  expect((await indicatorTop()) - origin).toBeCloseTo((short - rest) / 2, 0);
  await touch('touchMove', 220);
  await expect(indicator).toHaveText('Release to refresh');
  const long = await top();
  expect(long).toBeGreaterThan(short);
  expect((await indicatorTop()) - origin).toBeCloseTo((long - rest) / 2, 0);
  expect(await arrowCenter()).toBeCloseTo(arrowX, 0);
  await touch('touchMove', 300);
  const further = await top();
  expect(further).toBeGreaterThan(long);
  expect(further - long).toBeLessThan(long - short);
  expect(await page.locator('[data-app-header]').boundingBox()).toEqual(header);
  expect(await page.locator('.gallery-rail').boundingBox()).toEqual(tabs);
  await touch('touchMove', 140);
  await expect(indicator).toHaveText('Pull to refresh');
  expect(await top()).toBeCloseTo(short, 0);
  await touch('touchEnd');
  await expect.poll(top).toBe(rest);
  await expect(indicator).toBeHidden();

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await touch('touchStart', 100);
  await touch('touchMove', 220);
  await expect(indicator).toHaveText('Release to refresh');
  await expect(indicator).toBeVisible();
  expect(await top()).toBe(rest);
  await touch('touchCancel');
  await page.setViewportSize({ width: 1024, height: 844 });
  await touch('touchStart', 100, 420);
  await touch('touchMove', 240, 420);
  await expect(indicator).toBeEmpty();
  await touch('touchEnd');
  expect(requests).toEqual([]);
});

test('pulling from the top refreshes once and leaves ordinary scrolling alone', { tag: '@picture' }, async ({ page, api, artifacts, browserName, phoneTouch: touch }) => {
  const { id } = await artifacts.create('<p>Counter</p>', 'Counter');
  const body = finishedGlance('<p>Counter</p>');
  expect((await api.put(`/api/artifacts/${id}/widget`, { data: { body } })).ok()).toBeTruthy();
  await page.goto('/search?q=Counter');
  const picture = page.locator(`[data-href="/artifacts/${id}"] iframe.widget-ready`);
  await expect(picture).toBeVisible();
  await page.evaluate(() => { document.body.style.minHeight = '2000px'; });
  const indicator = page.locator('[data-gallery-refresh] [role=status]');
  let pulls = 0;
  page.on('request', r => {
    if (new URL(r.url()).pathname === '/partials/gallery-grid/search') pulls++;
  });
  await touch('touchStart', 310);
  await touch('touchMove', 355);
  await expect(indicator).toHaveText('Pull to refresh');
  await touch('touchEnd');
  await expect(indicator).toBeEmpty();
  await touch('touchStart', 310);
  await touch('touchMove', 420);
  await expect(indicator).toHaveText('Release to refresh');
  await touch('touchCancel');
  await expect(indicator).toBeEmpty();
  await touch('touchStart', 300);
  await touch('touchMove', 390, 265);
  await touch('touchEnd');
  await page.evaluate(() => window.scrollTo(0, 300));
  await touch('touchStart', 300);
  await touch('touchMove', 415);
  await expect(indicator).toBeEmpty();
  // Chromium delivers real touch input. Setting scrollY to zero while
  // it is still coasting makes the next touch stop the scroll instead.
  const scrolling = browserName === 'chromium' && await page.evaluateHandle(() => ({
    done: new Promise<void>(resolve => document.addEventListener('scrollend', () => resolve(), { once: true })),
  }));
  await touch('touchEnd');
  if (scrolling) {
    await scrolling.evaluate(state => state.done);
    expect(await page.evaluate(() => window.scrollY)).toBeLessThan(300);
  }
  await page.evaluate(async () => {
    window.scrollTo(0, 0);
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
  });
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  expect(pulls).toBe(0);

  const delayed = Promise.withResolvers<Route>();
  await page.route('**/partials/gallery-grid/search*', route => delayed.resolve(route), { times: 1 });
  const old = await picture.elementHandle();
  await touch('touchStart', 310);
  await touch('touchMove', 420);
  await expect(indicator).toHaveText('Release to refresh');
  await touch('touchEnd');
  const request = await delayed.promise;
  await expect(indicator).toHaveText('Refreshing…');
  await expect(page.locator('main')).toHaveCSS('top', '40px');
  expect(new URL(request.request().url()).searchParams.get('q')).toBe('Counter');
  await pullToRefresh(touch);
  await expect(indicator).toHaveText('Refreshing…');
  await request.continue();
  await expect(indicator).toBeEmpty();
  await expect(page.locator('main')).toHaveCSS('top', '0px');
  await expect(picture).toBeVisible();
  expect(await picture.evaluate((current, first) => current === first, old)).toBe(false);
  expect(pulls).toBe(1);
});

test('a pull leaves permissions scrolling and viewport positioning alone', { tag: '@picture' }, async ({ page, api, artifacts, browserName, phoneTouch: touch }) => {
  const { id } = await artifacts.create('<p>Permissions</p>');
  const shared = await api.post('/api/shares', { data: { artifact_id: id } });
  expect(shared.ok(), await shared.text()).toBeTruthy();
  await page.goto('/search');
  const card = page.locator(`[data-href="/artifacts/${id}"]`);
  const trigger = card.locator('[data-capability-trigger]');
  const panel = card.locator('.capability-popover');
  await trigger.click();
  await expect(panel).toBeVisible();
  const y = await panel.evaluate(element => {
    // Give the receipt enough content to scroll independently of the page.
    element.appendChild(document.createElement('div')).style.height = '900px';
    element.scrollTop = 200;
    return Math.round(element.getBoundingClientRect().top + 32);
  });
  await touch('touchStart', y);
  await touch('touchMove', y + 110);
  await expect(page.locator('[data-gallery-refresh]')).toBeHidden();
  await touch('touchEnd');
  if (browserName === 'chromium') await expect.poll(() => panel.evaluate(el => el.scrollTop)).toBeLessThan(200);
  await trigger.press('Escape');
  await expect(panel).toBeHidden();
  await panel.evaluate(element => element.lastElementChild!.remove());

  // A slow refresh allows opening permissions before the result arrives.
  // A retry message shifts the card again without scrolling the viewport.
  const gap = async () => {
    const button = (await trigger.boundingBox())!;
    const receipt = (await panel.boundingBox())!;
    return Math.max(receipt.y - button.y - button.height, button.y - receipt.y - receipt.height);
  };
  for (const reducedMotion of ['no-preference', 'reduce'] as const) {
    await page.emulateMedia({ reducedMotion });
    const delayed = Promise.withResolvers<Route>();
    await page.route('**/partials/gallery-grid/search*', route => delayed.resolve(route), { times: 1 });
    await pullToRefresh(touch);
    const request = await delayed.promise;
    await trigger.click();
    await expect(panel).toBeVisible();
    await expect.poll(gap).toBeCloseTo(8, 0);
    await request.fulfill({ status: 503, body: 'Unavailable' });
    await expect(page.locator('[data-gallery-search-error]')).toBeVisible();
    if (reducedMotion === 'no-preference') await expect(page.locator('main')).toHaveCSS('top', '0px');
    await expect.poll(gap).toBeCloseTo(8, 0);
    await trigger.press('Escape');
    await expect(panel).toBeHidden();
  }
});

test('a search replacing the card under a pull cancels the gesture', { tag: '@picture' }, async ({ page, artifacts, phoneTouch: touch }) => {
  const { id } = await artifacts.create('<p>Counter</p>', 'Counter');
  await page.goto('/search');
  const card = page.locator(`[data-href="/artifacts/${id}"]`);
  const indicator = page.locator('[data-gallery-refresh]');
  const delayed = Promise.withResolvers<Route>();
  await page.route('**/partials/gallery-grid/search*', route => delayed.resolve(route), { times: 1 });
  await page.locator('.gallery-page-search [data-gallery-query]').fill('no-such-card');
  const request = await delayed.promise;
  const y = await card.locator('.card-widget').evaluate(el => Math.round(el.getBoundingClientRect().top + 32));
  await touch('touchStart', y);
  await touch('touchMove', y + 110);
  await expect(indicator).toHaveText('Release to refresh');
  await request.continue();
  await expect(card).toHaveCount(0);
  await touch('touchEnd');
  await expect(indicator).toBeHidden();
  await expect(page.locator('main')).not.toHaveAttribute('data-refresh');
});

test('a loading screen stays live until the author finishes drawing', { tag: '@picture' }, async ({ page, api, artifacts, phoneTouch }) => {
  const cards = [];
  for (const signal of [false, true]) {
    const { id } = await artifacts.create('<p>Account</p>', signal ? 'One picture' : 'Still live');
    const body = `<!doctype html><style>body{background:#999}</style><p>Loading…</p><script>
      setTimeout(() => {
        document.querySelector('p').textContent = 'Balance $420';
        document.body.style.background = '#168044';
        ${signal ? "document.dispatchEvent(new Event('jigsmith:glance-ready'));" : ''}
      }, 800);
    </script>`;
    expect((await api.put(`/api/artifacts/${id}/widget`, { data: { body } })).ok()).toBeTruthy();
    cards.push(page.locator(`[data-href="/artifacts/${id}"] .card-widget`));
  }
  const [live, finished] = cards;
  await page.goto('/search');
  for (const refresh of [false, true]) {
    if (refresh) {
      const previous = await finished.elementHandle();
      await pullToRefresh(phoneTouch);
      await page.waitForFunction(well => !well.isConnected, previous);
    }
    await expect(finished.locator('iframe.widget-ready[data-widget-picture]').contentFrame().locator('p')).toHaveText('Balance $420');
    await expect.poll(() => storedPicture(finished)).toBeTruthy();
    await expect(live.locator('iframe.widget-ready').contentFrame().locator('p')).toHaveText('Balance $420');
    await expect(live.locator('canvas')).toHaveCount(0);
  }
});

// Retain the actual decoded placeholder from a second visit so pixel tests
// can sample it after the short handoff, even on slow CI machines.
async function showSavedPictures(page: Page, wells: Locator[]) {
  for (const well of wells) await expect.poll(() => storedPicture(well)).toBeTruthy();
  await recordPreviousPictures(page);
  // A fast render can correctly beat the disk read. Hold it until we
  // have observed the pixels this test needs, then let it take over.
  const release = Promise.withResolvers<void>();
  await page.route('**/w/**', async route => {
    await release.promise;
    await route.continue();
  });
  try {
    await page.reload({ waitUntil: 'commit' });
    for (const well of wells) await expect.poll(() => previousPixel(well)).toBeDefined();
  } finally {
    release.resolve();
  }
  await page.waitForLoadState('load');
  for (const well of wells) {
    await expect(well.locator('iframe.widget-ready')).toBeVisible();
    await expect(well.locator('.card-widget-previous')).toHaveCount(0);
    await well.evaluate(element => {
      const previous = (element as PictureWell).previousPicture;
      if (!previous) throw new Error('Expected the authorized picture during reload');
      element.querySelector('iframe')!.before(previous);
    });
    await expect(well.locator('iframe')).toHaveCSS('opacity', '0');
  }
}

test('a bitmap keeps SVG chart colors and a negative stacking level keeps the native balance', { tag: '@picture' },
  async ({ page, glance }) => {
    const balance = await glance(observedGlance(`<style>
      body{background:#222;color:white;font:bold 40px system-ui;padding:24px}
      span{position:relative;z-index:-1}
    </style><span>$420</span>`));
    const chart = await glance(observedGlance(`<style>:root{--accent:#f00}</style>
      <svg width="120" height="100">
        <path stroke="var(--accent)" stroke-width="10" d="M0 25H120"/>
        <path stroke="red" stroke-width="10" d="M0 75H120"/>
      </svg>`));
    await page.goto('/search');
    await expect(balance.locator('iframe').contentFrame().locator('body')).toHaveAttribute('data-requested', 'true');
    await showSavedPictures(page, [chart]);
    const pixels = await chart.locator('canvas').evaluate((canvas: HTMLCanvasElement) => {
      const ctx = canvas.getContext('2d')!;
      const scale = canvas.height / canvas.clientHeight;
      return [25, 75].map(y => [...ctx.getImageData(30 * scale, y * scale, 1, 1).data]);
    });
    expect(pixels).toEqual([[255, 0, 0, 255], [255, 0, 0, 255]]);
    await expect(balance.locator('iframe.widget-ready')).toHaveCount(1);
    expect((await sampleCanvas(balance)).ink).toBeGreaterThan(300);
  });

test('a scrolled balance keeps the current value in view', { tag: '@picture' }, async ({ page, glance }) => {
  const body = observedGlance(`<style>
    section{overflow:hidden;height:132px}
    div{height:132px;background:#b53030;color:white;font:bold 30px system-ui;padding:24px}
    div+div{background:#168044}
  </style><section><div>Old $12</div><div>Now $420</div></section>
  <script>document.querySelector('section').scrollTop = 132</script>`);
  const well = await glance(body);
  await page.goto('/search');
  const frame = well.locator('iframe.widget-ready').contentFrame();
  await expect(frame.locator('body')).toHaveAttribute('data-requested', 'true');
  await expect(frame.locator('section')).toHaveJSProperty('scrollTop', 132);
  expect((await sampleCanvas(well)).background).toBe(22);
  await expect(well.locator('canvas')).toHaveCount(0);
});

test('a metadata color scheme keeps the native background and text contrast', { tag: '@picture' }, async ({ page, glancePair }) => {
  const pairs = [];
  for (const scheme of ['dark', 'light']) {
    const markup = `<meta name="Color-Scheme" content="${scheme}">
      <style>body{font:bold 40px system-ui;padding:24px}</style><span>$420</span>`;
    pairs.push(await glancePair(observedGlance(markup), `<!doctype html>${markup}<script>void 0</script>`));
  }
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await page.goto('/search');
    for (const { preview, reference } of pairs) {
      const frame = preview.locator('iframe.widget-ready');
      await expect(frame.contentFrame().locator('body')).toHaveAttribute('data-requested', 'true');
      await expect(reference.locator('iframe.widget-ready')).toHaveCount(1);
      const actual = await sampleCanvas(preview);
      const native = await sampleCanvas(reference);
      expect(actual.ink).toBeGreaterThan(300);
      expect(Math.abs(actual.background - native.background)).toBeLessThan(5);
      expect(Math.abs(actual.ink - native.ink)).toBeLessThan(250);
      await expect(frame).toHaveCount(1);
    }
  }
});

test('a saved picture keeps dark-mode contrast when only metadata declares the scheme', { tag: '@picture' }, async ({ page, glance }) => {
  const well = await glance(finishedGlance(`<meta name="color-scheme" content="light dark">
    <style>body{font:bold 40px system-ui;padding:24px;color:light-dark(black,white)}</style><span>$420</span>`));
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/search');
  await expect(well.locator('iframe.widget-ready')).toBeVisible();
  const native = await sampleCanvas(well);
  expect(native.ink).toBeGreaterThan(300);
  await showSavedPictures(page, [well]);
  const saved = await sampleCanvas(well);
  expect(saved.ink).toBeGreaterThan(300);
  expect(Math.abs(saved.background - native.background)).toBeLessThan(5);
});

test('relative SVG text positions preserve the same balance as pixel coordinates', { tag: '@picture' }, async ({ page, glance }) => {
  const wells = [];
  await page.setViewportSize({ width: 1280, height: 800 });
  for (const coordinates of ['x="18rem" y="6rem"', 'x="180" y="50vh"', 'x="180" y="60"']) {
    const body = observedGlance(`<style>html{font-size:10px}body{background:#222}</style>
      <svg width="100%" height="120">
        <text ${coordinates} fill="white" font-size="28">$420</text>
      </svg>`);
    wells.push(await glance(body));
  }
  await page.goto('/search');
  const [root, viewport, pixels] = wells;
  await showSavedPictures(page, [pixels]);
  await expect(pixels.locator('canvas')).toBeVisible();
  const picture = await sampleCanvas(pixels);
  expect(picture.ink).toBeGreaterThan(150);
  for (const relative of [root, viewport]) {
    const frame = relative.locator('iframe.widget-ready');
    await expect(frame.contentFrame().locator('body')).toHaveAttribute('data-requested', 'true');
    const native = await sampleCanvas(relative);
    expect(native.ink).toBeGreaterThan(150);
    expect(Math.abs(picture.ink / native.ink - 1)).toBeLessThan(0.20);
    await expect(frame).toHaveCount(1);
  }
});

test('a clipped document background keeps the balance readable above its content box', { tag: '@picture' }, async ({ page, glance }) => {
  const wells = [];
  for (const clip of ['content-box', 'border-box']) {
    const body = observedGlance(`<style>
      body{background:#222;color:white;font:28px/32px system-ui;padding:42px;background-clip:${clip}}
      span{position:absolute;top:8px;left:28px}
    </style><span>$420</span>`);
    wells.push(await glance(body));
  }
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/search');
  const [clipped, ordinary] = wells;
  await showSavedPictures(page, [ordinary]);
  await expect(ordinary.locator('canvas')).toBeVisible();
  const frame = clipped.locator('iframe.widget-ready');
  await expect(frame.contentFrame().locator('body')).toHaveAttribute('data-requested', 'true');
  // Only sample the band above the padding. The dark rectangle below it
  // could otherwise be mistaken for text against a white background.
  const native = await sampleCanvas(clipped, 40);
  const picture = await sampleCanvas(ordinary, 40);
  for (const band of [native, picture]) {
    expect(band.background).toBe(34);
    expect(band.ink).toBeGreaterThan(120);
  }
  expect(Math.abs(picture.ink / native.ink - 1)).toBeLessThan(0.20);
  await expect(frame).toHaveCount(1);
});

test('closed shadow roots never reveal an obsolete fallback balance', { tag: '@picture' }, async ({ page, glance }) => {
  const cards = [];
  const value = '<div style="height:132px;padding:24px;background:#168044;color:white">New $420</div>';
  for (const source of [
    `<script>
       const host = document.querySelector('section');
       const root = host.attachShadow({mode:'closed'});
       root.innerHTML = '${value}';
     </script>`,
    `<template shadowrootmode="closed">${value}</template>`,
  ]) {
    const body = observedGlance(`<section><div style="height:132px;background:#b53030">Old $12</div>${source}</section>`);
    cards.push(await glance(body));
  }
  await page.goto('/search');
  await expect(cards[0].locator('iframe').contentFrame().locator('body')).toHaveAttribute('data-requested', 'true');
  for (const card of cards) {
    await expect(card.locator('iframe.widget-ready')).toHaveCount(1);
    expect((await sampleCanvas(card)).background).toBe(22);
    await expect(card.locator('canvas')).toHaveCount(0);
  }
});

test('a flex row or column sizes its balance only once', { tag: '@picture' }, async ({ page, glancePair }) => {
  const pairs = [];
  for (const direction of ['row', 'column']) {
    const row = direction === 'row';
    const size = row ? 'width:200px' : 'height:96px';
    const markup = `<style>
      body{background:#222;color:white}
      section{display:flex;flex-direction:${direction};width:200px;height:96px;margin:18px 24px}
      div{min-width:0;min-height:0;overflow:hidden;white-space:nowrap;font:24px/24px monospace}
      div:first-child{${size}}
      div+div{flex:0 1 ${row ? 200 : 96}px}
      span{display:block;margin-top:24px}
    </style><section><div><span>$1,240</span></div><div></div></section>`;
    pairs.push({ ...await glancePair(finishedGlance(markup), `<!doctype html>${markup}<script>void 0</script>`), row });
  }
  await page.goto('/search');
  await showSavedPictures(page, pairs.map(pair => pair.preview));
  for (const { preview, reference, row } of pairs) {
    const frame = reference.locator('iframe.widget-ready').contentFrame();
    await expect(frame.locator('div').first()).toHaveCSS(row ? 'width' : 'height', row ? '100px' : '48px');
    const canvas = preview.locator('canvas');
    await expect(canvas).toBeVisible();
    const native = await sampleCanvas(reference);
    const picture = await sampleCanvas(preview);
    expect(native.ink).toBeGreaterThan(150);
    expect(Math.abs(picture.ink / native.ink - 1)).toBeLessThan(0.10);
    // Text begins 24px from the left. Its last digit lies beyond the
    // 67px that would remain after a second round of flex shrink.
    if (row) expect(await canvas.evaluate((el: HTMLCanvasElement) => {
      const scale = el.width / el.clientWidth;
      const pixels = el.getContext('2d')!.getImageData(94 * scale, 42 * scale, 25 * scale, 24 * scale).data;
      return pixels.some((v, i) => i % 4 === 0 && v > 200);
    })).toBe(true);
  }
});

test('translations and container units keep the original position and text size', { tag: '@picture' }, async ({ page, glance }) => {
  const wells = [];
  for (const css of [
    'span{position:absolute;top:32px;left:100%;transform:translateX(-100%);width:145px;font:26px monospace}',
    'section{container-type:inline-size;width:200px;margin:24px}span{font:10cqw monospace}',
  ]) {
    const body = observedGlance(`<style>body{background:#222;color:white}${css}</style>
      <section><span>$1,240</span></section>`);
    wells.push(await glance(body));
  }
  await page.goto('/search');
  for (const [i, well] of wells.entries()) {
    const frame = well.locator('iframe.widget-ready');
    await expect(frame.contentFrame().locator('body')).toHaveAttribute('data-requested', 'true');
    await expect(frame.contentFrame().locator('span')).toHaveCSS('font-size', i === 0 ? '26px' : '20px');
    expect((await sampleCanvas(well)).ink).toBeGreaterThan(150);
    await expect(frame).toHaveCount(1);
  }
});

test('a value drawn with a shadow stays readable', { tag: '@picture' }, async ({ page, glance }) => {
  const wells = [];
  for (const css of [
    'color:transparent;text-shadow:0 0 0 white',
    'color:#222;box-shadow:inset 0 40px 0 white',
  ]) {
    const body = observedGlance(`<style>body{background:#222}
      div{margin:22px 24px;font:24px/36px monospace;${css}}</style><div>$1,240</div>`);
    wells.push(await glance(body));
  }
  await page.goto('/search');
  for (const well of wells) {
    const frame = well.locator('iframe.widget-ready');
    await expect(frame.contentFrame().locator('body')).toHaveAttribute('data-requested', 'true');
    expect((await sampleCanvas(well)).ink).toBeGreaterThan(150);
    await expect(frame).toHaveCount(1);
  }
});

test('HTML attribute selectors keep the visible value in its original document', async ({ page, glancePair }) => {
  const pairs = [];
  for (const [name, value] of [['dir', 'RTL'], ['lang', 'en-US']]) {
    const markup = `<!doctype html><html ${name}="${value}"><style>
        body{background:#222;color:#222;font:24px/40px monospace;padding:24px}
        [${name}="${value.toLowerCase()}"] .value{color:white}
      </style><div class="value">$1,240</div>`;
    pairs.push({ ...await glancePair(markup + '</html>', markup + '<script>void 0</script></html>'), image: false });
  }
  await page.goto('/search');
  for (const pair of pairs) await expectVisibleBalance(pair);
});

test('truncating a long label keeps the balance visible underneath', { tag: '@picture' }, async ({ page, glancePair }) => {
  const pairs = [];
  const longLabel = 'Pending transfers and deposits '.repeat(8);
  for (const [label, competingDisplay] of [['Checking', false], [longLabel, false], [longLabel, true]] as const) {
    const markup = `<style>
      body{background:#222;color:white;padding:20px;font:24px/32px monospace}
      ${competingDisplay ? 'div{display:block}' : ''}
      .label{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;
        overflow:hidden;font:16px/19px monospace;color:#888}
    </style><div class="label">${label}</div><div>$1,240</div>`;
    pairs.push({ ...await glancePair(observedGlance(markup), `<!doctype html>${markup}<script>void 0</script>`), competingDisplay });
  }
  await page.goto('/search');
  await showSavedPictures(page, pairs.filter(pair => !pair.competingDisplay).map(pair => pair.preview));
  for (const { preview, reference, competingDisplay } of pairs) {
    await expect(reference.locator('iframe.widget-ready')).toHaveCount(1);
    if (competingDisplay) {
      const frame = preview.locator('iframe.widget-ready');
      await expect(frame.contentFrame().locator('body')).toHaveAttribute('data-requested', 'true');
    } else {
      await expect(preview.locator('canvas')).toBeVisible();
    }
    const native = await sampleCanvas(reference);
    const painted = await sampleCanvas(preview);
    expect(native.ink).toBeGreaterThan(150);
    expect(Math.abs(painted.ink / native.ink - 1)).toBeLessThan(0.10);
  }
});

test('Studio keeps its compact heading without a gallery refresh button', { tag: '@picture' }, async ({ page }) => {
  await page.goto('/search');
  await page.evaluate(() => document.documentElement.dataset.galleryTheme = 'studio');
  await expect(page.getByRole('button', { name: 'Refresh gallery', includeHidden: true })).toHaveCount(0);
  const heading = page.locator('.gallery-heading');
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 850 });
    const title = (await heading.boundingBox())!;
    await expect(page.locator('[data-gallery-refresh]')).toBeHidden();
    const search = (await page.locator('.gallery-page-search').boundingBox())!;
    expect(search.y - title.y - title.height).toBeCloseTo(12);
  }
});
