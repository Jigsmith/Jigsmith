import assert from 'node:assert/strict';
import { readFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cases } from './cases.mjs';

const { chromium, firefox, webkit } = createRequire(new URL('../../e2e/package.json', import.meta.url))('@playwright/test');
const directory = resolve(process.argv[2] || 'bin/blood');
const engine = process.env.BROWSER || 'chromium';
const browser = await ({ chromium, firefox, webkit })[engine].launch();
const rows = [];
const errors = [];
// Alternate a state change and a reset so every invocation does useful work.
const cycles = {
  score: ['Home +1', 'Reset'],
  order: ['Tea +', 'Clear'],
  temp: ['Warmer', 'Reset'],
  quiz: ['5', 'Restart'],
  stock: ['Ship gold', 'Restock'],
};

function source(name, kind) {
  return new URL(kind === 'html' ? './html/' + name + '.html' : './apps/' + name + '.blood', import.meta.url);
}

function artifact(name, kind) {
  return kind === 'html' ? source(name, kind) : pathToFileURL(resolve(directory, name + '.html'));
}

// Capture the current canvas labels, discarding old values on redraw.
function observeLabels() {
  const proto = CanvasRenderingContext2D.prototype;
  const { clearRect, fillText } = proto;
  proto.clearRect = function (...args) {
    this.canvas.labels = [];
    return clearRect.apply(this, args);
  };
  proto.fillText = function (text, ...args) {
    if (!(args[2] > 0)) throw Error('Blood label has no width constraint: ' + text);
    (this.canvas.labels ??= []).push(text);
    return fillText.call(this, text, ...args);
  };
}

async function check(name, kind, width) {
  const page = await browser.newPage({ viewport: { width, height: 480 } });
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (request.url() !== artifact(name, kind).href) errors.push(request.url());
  });
  await page.addInitScript(observeLabels);
  await page.goto(artifact(name, kind).href);
  await page.waitForSelector('button, #error:not([hidden])', { timeout: 10000 });
  if (process.env.SCREENSHOTS) {
    mkdirSync(process.env.SCREENSHOTS, { recursive: true });
    await page.screenshot({ path: resolve(process.env.SCREENSHOTS, [name, kind, width].join('-') + '.png') });
  }
  const initial = cases[name][0];
  const changed = name === 'temp' ? ['Warmer', '21 C'] : cases[name].find(([label]) => label === cycles[name][0]);
  // Verify the synthetic click path used for timing as well as pointer input.
  const probe = [[cycles[name][0], ...changed.slice(1)], [cycles[name][1], ...initial.slice(1)]];
  for (const step of [initial, ...probe, ...cases[name].slice(1)]) {
    const [label, ...expected] = step;
    if (label) {
      const button = page.getByRole('button', { name: label, exact: true });
      const box = await button.boundingBox({ timeout: 2000 });
      assert(box && box.width && box.height && box.x >= 0 && box.y >= 0 &&
        box.x + box.width <= width + 1 && box.y + box.height <= 481, label + ' outside viewport ' + JSON.stringify(box));
      // The ui.web host hit-tests pointer input on the surface, above its ARIA mirror.
      if (probe.includes(step)) await button.evaluate(b => b.click());
      else await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    }
    const visible = await page.evaluate(() => [
      document.body.innerText, ...Array.from(document.querySelectorAll('canvas'), c => c.labels?.join(' ')),
    ].join(' ').replace(/\s+/g, ' ').trim());
    for (const value of expected) {
      assert((' ' + visible + ' ').includes(' ' + value + ' '), JSON.stringify({ name, kind, width, label, value, visible }));
    }
  }
  await page.close();
}

function median(values) {
  return values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
}

async function measure(name) {
  const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const ready = () => {
      if (document.readyState === 'loading' || !document.querySelector('button')) return;
      window.readyMs ??= performance.now();
      observer.disconnect();
    };
    const observer = new MutationObserver(ready);
    observer.observe(document, { childList: true, subtree: true });
    document.addEventListener('DOMContentLoaded', ready);
  });
  const samples = { html: [], blood: [] };
  const cycle = cycles[name];
  for (let round = 0; round <= 11; round++) {
    for (const kind of round % 2 ? ['blood', 'html'] : ['html', 'blood']) {
      await page.goto(artifact(name, kind).href);
      await page.waitForFunction(() => window.readyMs > 0 || document.querySelector('#error:not([hidden])'));
      const result = await page.evaluate(labels => {
        const error = document.getElementById('error');
        if (error && !error.hidden) throw Error(error.textContent);
        const buttons = labels.map(label => Array.from(document.querySelectorAll('button'))
          .find(b => (b.ariaLabel || b.textContent.trim()) === label));
        const start = performance.now();
        const repeats = 50;
        for (let i = 0; i < repeats; i++) {
          for (const b of buttons) {
            if (!b.isConnected || b.disabled) throw Error('Inactive benchmark button');
            b.click();
            void document.body.offsetHeight;
          }
        }
        const perClickUs = (performance.now() - start) * 1000 / (repeats * buttons.length);
        if (error && !error.hidden) throw Error(error.textContent);
        return [Number(window.readyMs.toFixed(2)), Number(perClickUs.toFixed(2))];
      }, cycle);
      if (round) samples[kind].push(result);
    }
  }
  for (const [kind, runs] of Object.entries(samples)) {
    const code = readFileSync(source(name, kind), 'utf8');
    const lines = s => s.split('\n').filter(line => line.trim()).length;
    rows.push({ name, kind, checks: cases[name].length * 2, clickProbes: 4, lines: lines(code),
      physicalLines: code.trimEnd().split('\n').length, sourceBytes: Buffer.byteLength(code),
      css: lines(code.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? ''),
      bytes: readFileSync(artifact(name, kind)).length,
      readyMs: median(runs.map(r => r[0])), clickUs: median(runs.map(r => r[1])), runs });
  }
  await page.close();
}

try {
  for (const name of Object.keys(cases)) {
    for (const kind of ['html', 'blood']) {
      for (const width of [360, 640]) await check(name, kind, width);
    }
    if (engine === 'chromium') await measure(name);
    else console.error(engine, name, 'passed');
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ engine, version: browser.version(), rows }, null, 2));
} finally {
  await browser.close();
}
