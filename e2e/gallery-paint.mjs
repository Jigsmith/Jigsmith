// Run against the isolated e2e/server.mjs fixture only. Compare the same
// browser, viewport, sample and number of cards across two server builds.
import { chromium, expect, request } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

const mode = process.argv[2] || 'static';
const samples = {
  static: ['mortgage-calculator'],
  fragment: ['mortgage-calculator'],
  mixed: ['mortgage-calculator', 'run-tracker'],
  live: ['run-tracker'],
  themed: ['run-tracker'],
  'themed-static': ['mortgage-calculator'],
  legacy: ['run-tracker'],
  saved: ['mortgage-calculator', 'run-tracker', 'marathon-plan', 'reading-list'],
}[mode];
assert(Array.isArray(samples));
const supportsPreview = mode !== 'fragment';
const gallery = process.env.GALLERY_PATH || '/search';
assert(['/', '/search'].includes(gallery));
const navigation = process.env.GALLERY_NAVIGATION || 'independent';
assert(['independent', 'warm', 'repeat', 'return', 'scroll'].includes(navigation));
const scrollBack = navigation === 'scroll';
const revisit = navigation === 'return' || scrollBack;
const viewport = { width: 1280, height: Number(process.env.GALLERY_HEIGHT || 800) };
const library = await Promise.all(samples.map(async name => {
  const read = file => readFile(new URL('../dev/samples/' + name + '/' + file, import.meta.url), 'utf8');
  let body = await read('widget.html');
  if (mode === 'themed' || mode === 'themed-static') {
    const wrapper = mode === 'themed' ? 'w' : 'card';
    body = body.replace(`class="${wrapper}"`, `class="${wrapper} jigsmith-ui-v1"`)
      .replaceAll('var(--ink)', 'var(--ex-ink)').replaceAll('var(--accent)', 'var(--ex-accent)');
    assert(body.includes('jigsmith-ui-v1') && body.includes('var(--ex-ink)'));
  }
  if (mode === 'fragment') {
    // The original Mortgage Calculator fragment uses quirks-mode layout.
    const original = body.replace(/^<!doctype html>\n/, '');
    assert.notEqual(original, body);
    return { body: original, state: {} };
  }
  if (mode === 'legacy') {
    // Same card as live, with the author's opt-in removed on both builds.
    const original = body.replace("document.dispatchEvent(new Event('jigsmith:glance-ready'));\n", '');
    assert.notEqual(original, body);
    return { body: original, state: {} };
  }
  if ((mode !== 'saved' && mode !== 'themed') || name === 'mortgage-calculator') return { body, state: {} };
  // Expand the same relative sample dates for both builds.
  const raw = await read('state.json');
  const state = JSON.parse(raw.replace(/\{\{(monday|date):(-?\d+)\}\}/g, (_, unit, n) => {
    const date = new Date();
    const offset = unit === 'date' ? Number(n) : 7 * n - (date.getUTCDay() + 6) % 7;
    date.setUTCDate(date.getUTCDate() + offset);
    return date.toISOString().slice(0, 10);
  }));
  return { body, state };
}));
const browser = await chromium.launch();
const fixtures = [];
async function fixture(name, port) {
  const origin = 'http://127.0.0.1:' + Number(port);
  const api = await request.newContext({
    baseURL: origin, extraHTTPHeaders: { Authorization: 'Bearer jigsmith-e2e-only-token' },
  });
  const context = await browser.newContext({ viewport, timezoneId: 'UTC' });
  const ids = [];
  const subject = { name, origin, api, ids, context, times: [], updates: [], paints: [] };
  fixtures.push(subject);
  const login = await context.request.post(origin + '/auth/local', {
    form: { username: 'admin', password: 'changeme', next: '/' },
  });
  assert(login.ok());
  for (let i = 0; i < 24; i++) {
    const title = ({ live: 'Run Log ', legacy: 'Run Log ', static: 'Mortgage Calculator ', fragment: 'Mortgage Calculator ' }[mode] || 'Sample ') + (i + 1);
    const created = await api.post('/api/artifacts', { data: { title, body: '<p>Sample</p>' } });
    assert.equal(created.status(), 201, await created.text());
    const result = await created.json();
    const { id } = result.artifact ?? result;
    ids.push(id);
    if (gallery === '/') {
      const starred = await api.put('/api/artifacts/' + id + '/starred', { data: { starred: true } });
      assert.equal(starred.status(), 204, await starred.text());
    }
  }
  // Second-resolution creation times can tie. Assign the mix in gallery
  // order so the same number of each type appears above the fold.
  const listed = await (await api.get('/api/artifacts')).json();
  assert.deepEqual(new Set(listed.map(a => a.id)), new Set(ids), 'expected an isolated, empty fixture');
  for (const [i, { id }] of listed.entries()) {
    const { body, state } = library[i % library.length];
    for (const [key, value] of Object.entries(state)) {
      const response = await api.put('/api/artifacts/' + id + '/state', { data: { key, value: JSON.stringify(value) } });
      assert.equal(response.status(), 204, await response.text());
    }
    const saved = await api.put('/api/artifacts/' + id + '/widget', { data: { body } });
    assert.equal(saved.status(), 200, await saved.text());
  }

  await context.addInitScript(waitForAuthor => {
    // Playwright also runs init scripts inside every embedded document.
    // Measure only the gallery and leave guest frame timing untouched.
    if (window !== window.top) return;
    window.measureGallery = (start = 0) => new Promise(resolve => {
      let firstScreen;
      async function check() {
        const wells = [...document.querySelectorAll('[data-gallery-widget]')];
        const visible = wells.filter(w => w.getBoundingClientRect().top < innerHeight);
        if (wells.length === 24 && visible.length && visible.every(w => {
          const image = w.querySelector('img.card-widget-image');
          if (image) return image.complete && image.naturalWidth > 0;
          if (w.querySelector('.card-widget-previous')) return true;
          // These fixtures signal completion. A healthy frame can still
          // be showing an initial value while its script draws the update.
          return w.querySelector(waitForAuthor
            ? 'iframe.widget-ready[data-widget-picture]'
            : '.widget-ready');
        })) {
          const images = visible.flatMap(w => [...w.querySelectorAll('img.card-widget-image')]);
          try {
            await Promise.all(images.map(image => image.decode()));
          } catch {
            return resolve({ error: 'glance image failed to decode' });
          }
          // Credit a previous picture for paint only. Keep measuring through
          // its replacement, including when every frame has reported health.
          const previous = visible.filter(w => w.querySelector('.card-widget-previous')).length;
          requestAnimationFrame(() => {
            const elapsed = Math.round(performance.now() - start);
            firstScreen ??= { ms: elapsed, previous };
            if (previous && elapsed < 10000) return check();
            if (previous) return resolve({ error: 'previous pictures were never replaced' });
            resolve({
              ...firstScreen, updated: elapsed, visible: visible.length, images: images.length,
            });
          });
        } else if (performance.now() - start > 10000) resolve({ error: 'missing or failed previews' });
        else requestAnimationFrame(check);
      }
      requestAnimationFrame(check);
    });
    window.galleryPaint = window.measureGallery();
  }, name === 'candidate' && supportsPreview);
}

async function waitForPictures(page) {
  await expect.poll(() => page.evaluate(async () => {
    const frames = [...document.querySelectorAll('[data-gallery-widget]')]
      .filter(w => w.getBoundingClientRect().top < innerHeight && !w.querySelector('img'));
    if (!frames.length) return true;
    const request = r => new Promise((resolve, reject) => {
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    const db = await request(indexedDB.open('jigsmith-gallery-pictures'));
    try {
      const store = db.transaction('pictures').objectStore('pictures');
      const saved = await Promise.all(frames.map(w => request(store.get(w.dataset.widgetKey))));
      const issued = Number(document.documentElement.dataset.pictureTime);
      return saved.every(record => record?.created >= issued);
    } finally { db.close(); }
  }), { timeout: 10000 }).toBe(true);
}

// Fully unmount the cards, then time a return through a fresh listing or
// individual viewport checks. Count only requests for the visible cards.
async function measureReturn(page, name) {
  await page.waitForLoadState('load');
  const initial = await page.evaluateHandle(() => document);
  const canPreview = name === 'candidate' && supportsPreview;
  if (canPreview) await waitForPictures(page);
  if (scrollBack) {
    await page.evaluate(() => {
      document.body.style.minHeight = (document.body.scrollHeight + innerHeight + 900) + 'px';
      window.scrollTo(0, document.documentElement.scrollHeight);
    });
    await page.waitForFunction(() => scrollY > 0 && !document.querySelector('[data-gallery-widget] :is(img, canvas, iframe)'));
  } else {
    await page.locator('.gallery-spaces [href="/activity"]').click();
    await page.locator('.activity-feed').waitFor({ state: 'attached' });
  }
  // Let the intermediate view paint on both builds.
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  const renders = [], checks = [];
  let listing;
  page.on('response', response => {
    const path = new URL(response.url()).pathname;
    if (path === gallery && response.request().headers()['hx-request'] === 'true') {
      listing = response;
    } else if (path.endsWith('/widget/open')) {
      checks.push({ id: path.split('/')[2], response });
    }
  });
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/w/')) renders.push(path.split('/')[2]);
  });
  const result = await page.evaluate(path => {
    const start = performance.now();
    if (path) document.querySelector('.gallery-spaces [href="' + path + '"]').click();
    else window.scrollTo(0, 0);
    return window.measureGallery(start);
  }, scrollBack ? null : gallery);
  assert(!result.error, result.error);
  assert(await page.evaluate(first => document === first, initial), 'return left the gallery document');
  await initial.dispose();
  const visible = await page.evaluate(() => [...document.querySelectorAll('[data-gallery-widget]')]
    .filter(w => w.getBoundingClientRect().top < innerHeight)
    .map(w => w.closest('.card').dataset.href.split('/')[2]));
  result.renders = renders.filter(id => visible.includes(id)).length;
  const reused = canPreview && mode !== 'themed-static' ? result.images : 0;
  assert.equal(result.renders, result.visible - reused, 'unexpected render requests on return');
  if (scrollBack) {
    const checked = checks.filter(({ id }) => visible.includes(id));
    assert.deepEqual(checked.map(c => c.id).sort(), visible.sort(), 'expected one access check per card');
    if (canPreview) for (const { response } of checked) {
      assert.equal(response.status(), 200);
      assert.equal(response.request().headers()['x-jigsmith-preview'], 'true');
    }
    result.checks = checked.length;
  } else assert.equal(listing?.status(), 200, 'expected a fresh gallery listing');
  return result;
}

try {
  if (process.env.BASELINE_PORT) await fixture('baseline', process.env.BASELINE_PORT);
  await fixture('candidate', process.env.JIGSMITH_E2E_APP_PORT || 18080);
  const runs = Number(process.env.RUNS || 11);
  assert(Number.isInteger(runs) && runs > 0);
  let visibleCount;
  for (let i = 0; i <= runs; i++) {
    for (const subject of i % 2 ? fixtures : fixtures.toReversed()) {
      const { name, context, origin, times, updates, paints } = subject;
      // Keep the authenticated session and resource cache warm in both modes.
      // Independent visits discard the old renderer. Repeat visits deliberately
      // keep it alive to expose the cost of rapid successive navigations.
      const page = subject.page ??= await context.newPage();
      await page.bringToFront();
      await page.goto(origin + gallery, { waitUntil: 'commit' });
      const first = await page.evaluate(() => window.galleryPaint);
      assert(!first.error, first.error);
      const result = revisit ? await measureReturn(page, name) : first;
      assert(!result.error, result.error);
      visibleCount ??= result.visible;
      assert.equal(result.visible, visibleCount, 'viewport changed across samples');
      const expected = name === 'baseline' || !supportsPreview || !samples.includes('mortgage-calculator') ? 0 : Math.ceil(result.visible / samples.length);
      assert.equal(result.images, expected, 'unexpected renderer or card mix');
      if (!revisit) {
        const fcp = await page.waitForFunction(() => performance.getEntriesByName('first-contentful-paint')[0]?.startTime);
        result.fcp = await fcp.jsonValue();
        await fcp.dispose();
        result.ms = Math.max(result.ms, result.fcp);
        result.updated = Math.max(result.updated, result.fcp);
      }
      console.log(name, i || 'warmup', result);
      if (i) {
        times.push(result.ms);
        updates.push(result.updated);
        if (!revisit) paints.push(result.fcp);
      } else if (process.env.SCREENSHOTS) {
        await page.screenshot({ path: process.env.SCREENSHOTS + '/' + name + '-' + mode + '.png' });
      }
      if (navigation === 'warm') {
        // Let the asynchronously encoded pictures commit outside the sample.
        if (name === 'candidate' && supportsPreview) await waitForPictures(page);
        await page.waitForTimeout(250);
      } else if (navigation === 'independent') {
        // Keep HTTP resources and the login warm, but start without pictures.
        await page.goto('about:blank');
        const session = await context.newCDPSession(page);
        await session.send('Storage.clearDataForOrigin', { origin, storageTypes: 'indexeddb,local_storage' });
        await session.detach();
      }
      if (navigation === 'repeat') {
        await page.goto('about:blank');
      } else {
        await page.close();
        subject.page = undefined;
      }
    }
  }
  const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
  for (const { name, times, updates, paints } of fixtures) {
    console.log(browser.version(), gallery, navigation, mode, name, 'median ms', median(times),
      'updated', median(updates), ...(revisit ? [] : ['shell FCP', median(paints)]));
  }
} finally {
  await browser.close();
  for (const { ids, api } of fixtures) {
    for (const id of ids) await api.delete('/api/artifacts/' + id);
    await api.dispose();
  }
}
