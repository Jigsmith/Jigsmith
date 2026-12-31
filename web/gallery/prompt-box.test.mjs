import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadPageScript } from './testdom.mjs';

const path = fileURLToPath(new URL('./prompt-box.js', import.meta.url));
const box = await loadPageScript([]).loadModule(path, ['promptToken']);
const promptToken = (...args) => structuredClone(box.promptToken(...args));

test('only a complete shortcut at the caret can be replaced', () => {
  const text = '📅 Add @cale, then summarize';
  const end = text.indexOf(',');
  assert.deepEqual(promptToken(text, end, end), {
    kind: 'apps', query: 'cale', start: text.indexOf('@'), end
  });
  assert.equal(promptToken(text, end - 1, end - 1), null);
  assert.equal(promptToken(text, end - 2, end), null);
  assert.deepEqual(promptToken('/ti', 3, 3), { kind: 'commands', query: 'ti', start: 0, end: 3 });
  assert.deepEqual(promptToken('Notes\n@', 7, 7), { kind: 'apps', query: '', start: 6, end: 7 });
  assert.deepEqual(promptToken('@予定', 3, 3), { kind: 'apps', query: '予定', start: 0, end: 3 });
});

test('ordinary email addresses, dates, URLs and paths stay prose', () => {
  for (const text of ['max@example.org', 'https://example.org/@calendar', '1/4/26', 'use /usr/bin', 'one/two', 'abc@', '//', '@@']) {
    for (let caret = 1; caret <= text.length; caret++) {
      assert.equal(promptToken(text, caret, caret), null, text + ' at ' + caret);
    }
  }
});
