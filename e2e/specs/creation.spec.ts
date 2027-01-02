import { test, expect } from '../fixtures';

for (const [key, title] of [['checklist', 'Checklist'], ['timer', 'Focus timer'], ['expenses', 'Expense log']]) {
  test(`create and use the ${title} template without AI`, async ({ page, api, artifacts }) => {
    await page.setViewportSize({ width: 320, height: 740 });
    await page.goto('/new?template=' + key);
    // A ready-made artifact always needs a source, even on a second tap.
    const selected = page.getByRole('button', { name: title, pressed: true });
    await selected.click();
    await expect(selected).toBeVisible();
    await expect(page.locator('#template-title')).toHaveValue(title);
    const name = key === 'timer' ? 'Writing <today> & $&' : title;
    if (name !== title) await page.locator('#template-title').fill(name);
    const created = page.waitForResponse(r => r.url().endsWith('/api/artifacts') && r.request().method() === 'POST');
    await page.getByRole('button', { name: 'Add artifact', exact: true }).click();
    expect((await created).status()).toBe(201);
    await page.waitForURL('/artifacts/*');
    const id = new URL(page.url()).pathname.split('/').at(-1)!;
    artifacts.track({ id, title: name });
    const tool = page.frameLocator('#live-artifact-frame');
    await expect(tool.getByRole('heading', { name, exact: true })).toBeVisible();
    if (key === 'timer') {
      await expect(tool.getByRole('timer')).toHaveText('25:00');
      await page.clock.setFixedTime(new Date('2026-01-01T12:00:00Z'));
      await tool.getByRole('button', { name: 'Start' }).click();
      await page.clock.setFixedTime(new Date('2026-01-01T12:00:01Z'));
      await expect(tool.getByRole('timer')).toHaveText('24:59');
      await page.clock.setFixedTime(new Date('2026-01-01T12:15:55Z'));
      await expect(tool.getByRole('timer')).toHaveText('09:05');
      await tool.getByRole('button', { name: 'Pause' }).click();
      await tool.getByRole('button', { name: 'Reset' }).click();
      await expect(tool.getByRole('timer')).toHaveText('25:00');
      return;
    }
    if (key === 'expenses') {
      await tool.locator('html').evaluate(root => { root.style.fontSize = '200%'; });
      const stacked = await tool.locator('form input').evaluateAll(([purchase, amount]) =>
        amount.getBoundingClientRect().top >= purchase.getBoundingClientRect().bottom);
      expect(stacked).toBe(true);
    }
    await tool.getByRole('textbox').fill('Tea');
    if (key === 'expenses') await tool.getByRole('spinbutton').fill('3.25');
    await tool.getByRole('button', { name: 'Add' }).click();
    if (key === 'checklist') await tool.getByRole('checkbox').check();
    await expect.poll(async () => {
      const state = await api.get('/api/artifacts/' + id + '/state');
      return JSON.parse((await state.json()).items || '[]');
    }).toEqual(key === 'expenses' ? [{ name: 'Tea', amount: 325 }] : [{ name: 'Tea', done: true }]);
    await page.reload();
    if (key === 'checklist') await expect(tool.getByRole('checkbox', { name: 'Tea' })).toBeChecked();
    else await expect(tool.locator('strong')).toHaveText('3.25');
    await tool.getByRole('button', { name: 'Remove' }).click();
    await expect(tool.getByRole('listitem')).toHaveCount(0);
  });
}
