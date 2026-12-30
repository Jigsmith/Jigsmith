import { expect, test } from '../fixtures';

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
  await expect.poll(async () => (await first.boundingBox())!.x).toBeGreaterThan(dest!.x-12);
  await page.getByRole('button',{name:'Undo move'}).click();
  await expect.poll(async () => (await first.boundingBox())!.x).toBeLessThan(box!.x+12);
  await page.getByRole('button',{name:'Redo move'}).click();
  await page.reload();
  await expect.poll(async () => (await first.boundingBox())!.x).toBeGreaterThan(dest!.x-12);
  await page.getByRole('button',{name:'Star Paper'}).click();
  await expect(page.getByRole('button',{name:'Star Paper'})).toHaveAttribute('aria-pressed','true');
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
});
