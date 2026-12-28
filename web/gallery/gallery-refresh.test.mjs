import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { loadPageScript } from './testdom.mjs';

test('only listen for cancelable pulls at the top of a connected phone gallery', async () => {
  const phone = new EventTarget();
  phone.matches = false;
  const page = loadPageScript([], { matchMedia: () => phone });
  const main = page.byId('main');
  const control = page.byId('refresh');
  main.querySelector = selector => selector === '[data-gallery-refresh]' ? control : null;
  control.closest = () => main;
  control.querySelector = selector => page.byId(selector);
  page.window.scrollY = 0;

  const source = new URL('../../internal/api/assets/gallery/', import.meta.url);
  const { initializeGalleryRefresh } = await page.loadModule(fileURLToPath(new URL('gallery-refresh.js', source)));
  const { eventScope } = await page.loadModule(fileURLToPath(new URL('event-scope.js', source)));
  const events = eventScope();
  initializeGalleryRefresh(main, page.byId('form'), events, () => {});
  assert.equal(main.listenerCount('touchmove'), 0);

  async function scroll(y, count) {
    page.window.scrollY = y;
    await page.dispatchOnWindow('scroll');
    assert.equal(main.listenerCount('touchmove'), count);
  }
  function resize(matches, count) {
    phone.matches = matches;
    phone.dispatchEvent(new Event('change'));
    assert.equal(main.listenerCount('touchmove'), count);
  }
  resize(true, 1);
  resize(false, 0);
  await scroll(240, 0);
  resize(true, 0);
  await scroll(0, 1);
  await scroll(-8, 1);
  await scroll(120, 0);
  await scroll(0, 1);
  events.disconnect();
  assert.equal(main.listenerCount('touchmove'), 0);
  await scroll(120, 0);
  await scroll(0, 0);
  resize(false, 0);
  resize(true, 0);
});
