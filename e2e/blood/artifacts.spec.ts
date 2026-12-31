import { readFileSync } from 'node:fs';
import { test, expect } from '../fixtures';
import { renderOrigin } from '../environment';

for (const [name, action, result] of [
  ['score', 'Home +1', 'Home 1'],
  ['order', 'Cake +', 'Total 5'],
  ['temp', 'Warmer', '21 C'],
  ['quiz', '5', 'Score 1'],
  ['stock', 'Ship red', 'Total 14'],
]) {
  test(name + ' responds inside the artifact sandbox', async ({ page, artifacts }) => {
    const body = readFileSync(new URL('../../bin/blood/' + name + '.html', import.meta.url), 'utf8');
    const { id } = await artifacts.create(body);
    const unexpected: string[] = [];
    page.on('request', request => {
      if (!request.isNavigationRequest() && request.frame().url().startsWith(renderOrigin + '/a/')) {
        unexpected.push(request.url());
      }
    });
    await page.addInitScript(expectedLabel => {
      const draw = CanvasRenderingContext2D.prototype.fillText;
      CanvasRenderingContext2D.prototype.fillText = function (text, x, y, ...args) {
        if (text === expectedLabel) this.canvas.dataset.matched = text;
        draw.call(this, text, x, y, ...args);
      };
    }, result);
    await page.goto('/artifacts/' + id);
    const frame = page.locator('#live-artifact-frame');
    await expect(frame).toHaveAttribute('sandbox', 'allow-scripts allow-forms');
    const app = frame.contentFrame();
    const button = app.getByRole('button', { name: action, exact: true });
    await expect(button).toBeVisible();
    await button.press('Enter');
    await expect(app.locator('canvas[data-matched]')).toHaveAttribute('data-matched', result);
    await expect(app.locator('#error')).toBeHidden();
    expect(unexpected).toEqual([]);
  });
}
