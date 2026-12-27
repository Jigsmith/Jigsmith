import type { Locator, Route } from '@playwright/test';
import { test, expect } from '../fixtures';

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
  await expect(well.locator('img, iframe')).toHaveCount(0);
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
  await save('<style>body{background:#123456;color:white}</style><p>42</p>');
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
  await scrollAway(well);
  await page.evaluate(() => window.scrollTo(0, 0));
  await loaded();
  await expect(image).toHaveAttribute('src', /\/widget\/open\?r=/);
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
  const body = '<h2>Mortgage calculator</h2><p>Payment, amortization &amp; total interest</p>';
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
  const body = '<p>Balance $1,240</p>';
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

async function sampleCanvas(card: Locator) {
  // Compare the painted pixels, excluding borders and rounded corners.
  const png = await card.screenshot();
  return card.page().evaluate(async data => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + data;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = img.width;
    canvas.height = img.height;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, 0, 0);
    const width = img.width - 30;
    const pixels = ctx.getImageData(15, 15, width, img.height - 30).data;
    const background = pixels[0];
    let coverage = 0, ink = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const delta = Math.abs(pixels[i] - background);
      if (delta < 5) coverage++;
      if (delta > 150) ink++;
    }
    return { background, coverage, ink };
  }, png.toString('base64'));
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
  'span{display:none}.Value{display:block}',
];
for (const [renderer, styles] of [['image', imageStyles], ['frame', frameStyles]] as const) {
  test(`the gallery ${renderer} preserves canvas coverage and readable text in both color schemes`, async ({ page, api, artifacts }) => {
    test.setTimeout(90_000);
    async function addPair(style: string, prefix = '') {
      const cards = [];
      for (const script of ['', '<script>void 0</script>']) {
        const { id } = await artifacts.create('<p>Test</p>');
        const body = `${prefix}<meta charset="utf-8"><style>${style}body{font:bold 40px system-ui;padding:24px}</style><span class="value">TEST</span><svg width="8" height="8"><circle cx="4" cy="4" r="4"/></svg>${script}`;
        const result = await api.put(`/api/artifacts/${id}/widget`, { data: { body } });
        expect(result.ok()).toBeTruthy();
        cards.push(page.locator(`[data-href="/artifacts/${id}"] .card-widget`));
      }
      return { preview: cards[0], live: cards[1], style };
    }
    const pairs = [];
    for (const style of styles) pairs.push(await addPair(style));
    if (renderer === 'image') {
      pairs.push(await addPair('span{display:none}span:first-child{display:block}', '\uFEFF'));
    }
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width: 1280, height: 1350 });
      await page.goto('/search');
      for (const { preview, live, style } of pairs) {
        await expect(live.locator('iframe.widget-ready')).toHaveCount(1);
        if (renderer === 'frame') {
          await expect(preview.locator('iframe.widget-ready')).toHaveCount(1);
        } else {
          await preview.locator('img').evaluate((img: HTMLImageElement) => img.decode());
        }
        const samples = [await sampleCanvas(preview), await sampleCanvas(live)];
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

test('a percentage height across an auto-height parent keeps the visible balance', async ({ page, api, artifacts }) => {
  const wells = [];
  for (const script of ['', '<script>void 0</script>']) {
    const { id } = await artifacts.create('<p>Balance</p>');
    const body = '<section><div style="height:100%;position:relative;overflow:hidden">' +
      '<span style="position:absolute;top:40px;left:20px;font:bold 22px system-ui">Balance $1,240</span></div></section>';
    expect((await api.put(`/api/artifacts/${id}/widget`, { data: { body: body + script } })).ok()).toBeTruthy();
    wells.push(page.locator(`[data-href="/artifacts/${id}"] .card-widget`));
  }
  await page.goto('/search');
  const geometry = [];
  for (const well of wells) {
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

test('root-relative text keeps the frame font metrics and fits the card', async ({ page, api, artifacts }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const cards = [];
  for (const script of ['', '<script>void 0</script>']) {
    const { id } = await artifacts.create('<p>Balance</p>');
    const body = '<style>html{font-size:10px}body{font-size:2rem;white-space:nowrap}</style><span>Balance $123,456</span>' + script;
    const saved = await api.put(`/api/artifacts/${id}/widget`, { data: { body } });
    expect(saved.ok()).toBeTruthy();
    cards.push(page.locator(`[data-href="/artifacts/${id}"] iframe.widget-ready`));
  }
  await page.goto('/search');
  const widths = [];
  for (const card of cards) {
    const text = card.contentFrame().locator('span');
    await expect(text).toHaveCSS('font-size', '20px');
    const rect = await text.evaluate(node => ({ width: node.getBoundingClientRect().width,
      clipped: node.getBoundingClientRect().right > window.innerWidth }));
    expect(rect.clipped).toBe(false);
    widths.push(rect.width);
  }
  expect(widths[0]).toBe(widths[1]);
});

test('initial and swapped image failures retry once during a filtered search', async ({ page, api, artifacts }) => {
  const { id } = await artifacts.create('<p>Preview</p>', 'Garden ledger');
  expect((await api.put(`/api/artifacts/${id}/widget`, { data: { body: '<p>Seedlings</p>' } })).ok()).toBeTruthy();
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
    expect((await api.put(`/api/artifacts/${id}/widget`, { data: { body: '<p>Ready</p>' } })).ok()).toBeTruthy();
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
      ? '<p></p><script>document.querySelector("p").textContent = self.origin</script>' : '<p>Ready</p>';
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
  expect((await api.put(path, { data: { body: '<p>42</p>' } })).ok()).toBeTruthy();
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
  expect((await api.put(path, { data: { body: '<p>42</p>' } })).ok()).toBeTruthy();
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
  expect((await api.put(path, { data: { body: '<p>43</p>' } })).ok()).toBeTruthy();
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
  await page.route(refresh, route => route.fulfill({ status: 401, headers: { 'HX-Refresh': 'true' } }), { times: 1 });
  const reloaded = page.waitForEvent('framenavigated', frame => frame === page.mainFrame());
  await page.evaluate(() => window.scrollTo(0, 0));
  await reloaded;
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
});
