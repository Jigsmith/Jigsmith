import type { Route } from '@playwright/test';
import { owner } from '../environment';
import { expect, test } from '../fixtures';

test.use({ hasTouch: true });

test('reorder, undo, restore, search and launch a real artifact', async ({ page, artifacts }) => {
  for (const name of ['Ink','Paper','Scissors']) await artifacts.create('<p>Ready</p>', name);
  await page.goto('/workbench');
  const cards = page.locator('.deck article');
  await expect(cards).toHaveCount(3);
  const first = cards.first(), last = cards.last();
  const box = await first.boundingBox(), dest = await last.boundingBox();
  await page.mouse.move(box!.x+100,box!.y+100);
  await page.mouse.down();
  await page.mouse.move(dest!.x+100,dest!.y+100,{steps:8});
  await expect(page.locator('.held')).toBeVisible();
  await expect(page.locator('.slot')).toBeVisible();
  await page.mouse.up();
  await expect(page.locator('.slot')).toBeHidden();
  await expect(page.locator('#workbench-status')).toContainText('position 3');
  await expect.poll(async () => (await first.boundingBox())!.x).toBeGreaterThan(dest!.x-12);
  await page.getByRole('button',{name:'Undo move'}).click();
  await expect.poll(async () => (await first.boundingBox())!.x).toBeLessThan(box!.x+12);
  await page.getByRole('button',{name:'Redo move'}).click();
  await page.reload();
  await expect.poll(async () => (await first.boundingBox())!.x).toBeGreaterThan(dest!.x-12);
  await page.getByRole('button',{name:'Star Paper'}).click();
  await expect(page.getByRole('button',{name:'Star Paper'})).toHaveAttribute('aria-pressed','true');
  expect(await page.evaluate(() => performance.getEntriesByType('resource').some(entry =>
    /\/(controllers\.js|messages-en\.json)$/.test(entry.name)))).toBe(false);
  await page.getByRole('button',{name:'Starred',exact:true}).click();
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText('Paper');
  await page.getByRole('button',{name:'All artifacts',exact:true}).click();
  await expect(cards).toHaveCount(3);
  const input = page.getByRole('searchbox');
  await input.fill('irrelevant');
  await expect(page.getByText('No matching artifacts')).toBeVisible();
  await input.fill('Scissors');
  await expect(cards).toHaveCount(1);
  await cards.click({position:{x:100,y:90}});
  await expect(page.frameLocator('#live-artifact-frame').getByText('Ready')).toBeVisible();
  await page.getByRole('link',{name:'Workbench'}).click();
  await expect(cards).toHaveCount(3);
});

test('touch gestures, page bounds and idle work with a larger library', async ({page, api, artifacts}) => {
  await page.setViewportSize({width:390,height:844});
  await page.addInitScript(() => {
    const raf = window.requestAnimationFrame.bind(window);
    Object.assign(window,{ticks:0});
    window.requestAnimationFrame = cb => raf(t => {
      if (cb.name === 'tick') (window as any).ticks++;
      cb(t);
    });
  });
  for (let i=0; i<27; i++) {
    const {id} = await artifacts.create('<p>Test</p>', 'Item '+i);
    const saved = await api.put('/api/artifacts/'+id+'/widget',{data:{body:'<p>Item '+i+'</p><script>void 0</script>'}});
    expect(saved.ok()).toBeTruthy();
  }
  await page.goto('/workbench');
  const cards = page.locator('.deck article');
  await expect(cards).toHaveCount(24);
  const live = page.locator('.deck iframe.widget-ready');
  await expect.poll(() => live.count()).toBeGreaterThanOrEqual(2);
  const input = await page.context().newCDPSession(page);
  const touch = (type: 'touchStart'|'touchMove'|'touchEnd', ...touchPoints: {x:number,y:number}[]) =>
    input.send('Input.dispatchTouchEvent',{type,touchPoints});
  await touch('touchStart',{x:140,y:510});
  await touch('touchMove',{x:140,y:380});
  await touch('touchMove',{x:140,y:275});
  await touch('touchEnd');
  await expect.poll(async () => (await cards.first().boundingBox())!.y).toBeLessThan(0);
  await touch('touchStart',{x:100,y:380},{x:280,y:380});
  await touch('touchMove',{x:60,y:380},{x:320,y:380});
  await touch('touchEnd');
  await expect(page.locator('[data-act=reset]')).toHaveText('144%');
  await page.locator('[data-act=reset]').click();
  await expect(page.locator('[data-act=reset]')).toHaveText('100%');
  await touch('touchStart',{x:140,y:240});
  await expect(page.locator('.held')).toBeVisible();
  await touch('touchMove',{x:140,y:500});
  await touch('touchEnd');
  await expect(page.locator('[data-act=undo]')).toBeEnabled();
  await expect(page.locator('.held')).toHaveCount(0);
  await page.waitForTimeout(800);
  const ticks = () => page.evaluate(() => (window as any).ticks);
  const settled = await ticks();
  expect(settled).toBeGreaterThan(0);
  await page.waitForTimeout(450);
  expect(await ticks()).toBe(settled);
  expect(await live.count()).toBeLessThanOrEqual(5);
  await page.locator('[data-act=fit]').click();
  await expect(page.locator('.plane')).toHaveClass(/overview/);
  await expect(live).toHaveCount(0);
  await page.locator('[data-act=reset]').click();
  await expect.poll(() => live.count()).toBeGreaterThanOrEqual(2);
  await page.getByRole('link',{name:'Next page'}).click();
  await expect(cards).toHaveCount(3);
  await expect.poll(() => live.count()).toBeGreaterThanOrEqual(2);
  await page.getByRole('link',{name:'Previous page'}).click();
  await expect(cards).toHaveCount(24);
  await page.evaluate(() => {
    const deck = document.querySelector('.deck')!;
    const count = () => deck.querySelectorAll('iframe').length;
    let peak = count();
    new MutationObserver(() => {
      peak = Math.max(peak, count());
      deck.setAttribute('data-peak-frames', String(peak));
    }).observe(deck, {childList:true, subtree:true});
  });
  await page.setViewportSize({width:1920,height:1080});
  await expect.poll(() => live.count()).toBeGreaterThan(5);
  await page.locator('[data-act=fit]').click();
  await expect(page.locator('.plane')).toHaveClass(/overview/);
  await expect(page.locator('.deck iframe')).toHaveCount(0);
  await page.locator('[data-act=in]').click();
  await expect(live).toHaveCount(8);
  await page.mouse.move(500,350);
  await page.mouse.wheel(450,350);
  await expect(live).toHaveCount(8);
  await page.keyboard.press('Tab');
  const deferred = page.locator('.card').filter({hasNot:page.locator('iframe')}).first();
  const deferredID = await deferred.getAttribute('data-id');
  const chosen = page.locator('[data-id="'+deferredID+'"]');
  await chosen.locator('.card-title').focus();
  await expect(chosen.locator('.card-widget')).toBeInViewport();
  await expect(chosen.locator('.widget-ready')).toHaveCount(1);
  await expect(page.locator('.deck')).toHaveAttribute('data-peak-frames','8');
});

test('swipe from a star, resize the page and tap a star without losing the current row', async ({page,artifacts}) => {
  for (let i=0; i<9; i++) await artifacts.create('<p>Ready</p>');
  await page.setViewportSize({width:390, height:844});
  await page.goto('/workbench');
  const stars = page.locator('.star');
  const input = await page.context().newCDPSession(page);
  const box = await stars.nth(1).boundingBox();
  const x = box!.x + box!.width/2, y = box!.y + box!.height/2;
  await input.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]});
  await input.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x,y:y-255}]});
  await input.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  await expect(stars.first()).not.toBeInViewport();
  await expect(stars.nth(1)).toHaveAttribute('aria-pressed','false');
  await page.setViewportSize({width:390, height:792});
  // Let the ResizeObserver and the next simulation tick run before checking
  // where a stationary touch would land.
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  await expect(stars.first()).not.toBeInViewport();
  const target = await stars.evaluateAll(buttons => buttons.findIndex(button => {
    const y = button.getBoundingClientRect().top;
    return y > 160 && y < 650;
  }));
  expect(target).toBeGreaterThan(0);
  await stars.nth(target).tap();
  await expect(stars.nth(target)).toHaveAttribute('aria-pressed','true');
  await page.locator('.card-title').nth(target).tap();
  await expect(page.frameLocator('#live-artifact-frame').getByText('Ready')).toBeVisible();
  await page.goBack();
  await expect(stars.nth(target)).toBeInViewport({ratio:.99});
  await expect(stars.first()).not.toBeInViewport();
  await expect(stars.nth(target)).toHaveAttribute('aria-pressed','true');
});

test('another login retires an already open workbench', async ({page, context, artifacts}) => {
  await artifacts.create('<p>Visible only to the current viewer</p>');
  await page.goto('/workbench');
  const root = page.locator('html');
  const first = await root.getAttribute('data-picture-session');
  expect(first).toBeTruthy();
  const other = await context.newPage();
  await other.goto('/auth/login?next=/settings');
  await other.locator('#username').fill(owner.username);
  await other.locator('#password').fill(owner.password);
  await other.locator('button[type=submit]').click();
  await expect(other).toHaveURL(/\/settings$/);
  await page.bringToFront();
  await expect(root).not.toHaveAttribute('data-picture-session',first!);
  await expect(page.locator('.deck article')).toBeVisible();
  await other.close();
});

test('scrolling past a slow initial frame starts the next previews before load', async ({page, api, artifacts}) => {
  await page.setViewportSize({width:390,height:844});
  for (let i=0;i<7;i++) {
    const item = await artifacts.create('<p>Ready</p>');
    const saved = await api.put('/api/artifacts/'+item.id+'/widget',{data:{body:'<script>void 0</script><p>Preview</p>'}});
    expect(saved.ok()).toBeTruthy();
  }
  const held = Promise.withResolvers<Route>();
  await page.route('**/w/**',route => held.resolve(route),{times:1});
  await page.goto('/workbench',{waitUntil:'domcontentloaded'});
  const frame = await held.promise;
  try {
    await page.mouse.move(140,400);
    await page.mouse.wheel(0,720);
    await expect(page.locator('.card').nth(4).locator('.widget-ready')).toBeVisible();
  } finally {
    await frame.abort().catch(()=>{});
  }
});

test('keyboard focus stays in view and the landscape dock leaves the last row accessible', async ({page,artifacts}) => {
  for (let i=0;i<6;i++) await artifacts.create('<p>Ready</p>');
  await page.setViewportSize({width:390,height:844});
  await page.goto('/workbench');
  expect((await page.locator('.grip').first().boundingBox())!.width).toBeGreaterThanOrEqual(44);
  await page.locator('[data-act=fit]').click();
  await expect(page.locator('[data-act=reset]')).toHaveText('50%');
  const target = await page.locator('.star').first().boundingBox();
  expect(Math.min(target!.width, target!.height)).toBeGreaterThanOrEqual(44);
  await page.locator('[data-act=reset]').click();
  await expect(page.locator('[data-act=reset]')).toHaveText('100%');
  const zoom = page.locator('[data-act=in]');
  for (let i=0;i<3;i++) await zoom.click();
  await expect(page.locator('[data-act=reset]')).toHaveText('195%');
  await page.locator('.card-title').first().focus();
  await page.keyboard.press('Tab');
  const star = page.locator('.star').first();
  await expect(star).toBeFocused();
  await expect(star).toBeInViewport({ratio:.99});
  await page.keyboard.press('Alt+ArrowDown');
  await expect(page.locator('[data-act=undo]')).toBeEnabled();
  await expect(star).toBeFocused();
  await expect(star).toBeInViewport({ratio:.99});
  await page.keyboard.press('Alt+ArrowDown');
  await page.keyboard.press('Control+z');
  await page.keyboard.press('Control+z');
  await expect(page.locator('[data-act=undo]')).toBeDisabled();
  await star.click({trial:true});
  await expect(star).toBeFocused();
  await expect(star).toBeInViewport({ratio:.99});
  await page.keyboard.press('Control+Shift+z');
  await expect(page.locator('[data-act=undo]')).toBeEnabled();
  await star.click({trial:true});
  await expect(star).toBeInViewport({ratio:.99});
  await page.setViewportSize({width:844,height:390});
  await expect(page.locator('.stage')).toHaveCSS('width','844px');
  await expect(page.locator('[data-act=reset]')).toHaveText('195%');
  await page.locator('[data-act=reset]').click();
  await expect(page.locator('[data-act=reset]')).toHaveText('100%');
  await page.mouse.move(160,225);
  await page.mouse.wheel(0,2000);
  const lastLeft = page.locator('.star').nth(4);
  await expect(lastLeft).toBeInViewport({ratio:.99});
  await lastLeft.click();
  await expect(lastLeft).toHaveAttribute('aria-pressed','true');
});

test('removing a favorite keeps the nearby row and zoom', async ({page,api,artifacts}) => {
  for (let i=0; i<9; i++) {
    const { id } = await artifacts.create('<p>Ready</p>');
    const response = await api.put('/api/artifacts/'+id+'/starred',{data:{starred:true}});
    expect(response.ok()).toBeTruthy();
  }
  await page.setViewportSize({width:390,height:844});
  await page.goto('/workbench?starred=1');
  const stars = page.locator('.star');
  const zoom = page.locator('[data-act=reset]');
  await expect(stars).toHaveCount(9);
  await page.locator('[data-act=in]').click();
  await expect(zoom).toHaveText('125%');
  await page.keyboard.press('Tab');
  await stars.nth(4).focus();
  await expect(stars.nth(4)).toBeInViewport({ratio:.99});
  await page.keyboard.press('Space');
  await expect(stars).toHaveCount(8);
  await expect(zoom).toHaveText('125%');
  await expect(stars.first()).not.toBeInViewport();
  await expect(page.locator('.card').nth(3)).toBeInViewport();
});
