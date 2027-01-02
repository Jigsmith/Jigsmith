import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPageScript, nativeDialog, recordingApi } from './testdom.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../internal/api/assets/gallery/trash.js');

async function load(responses) {
  const api = recordingApi(responses);
  const changes = [];
  const page = loadPageScript([], { apiFetch: api.apiFetch });
  const dialog = nativeDialog(page, page.byId('trash-delete-modal'));
  page.document.body.addEventListener('jigsmith:trash-changed', () => changes.push('changed'));
  await page.loadModule(SCRIPT);
  const click = (attribute, dataset) => {
    const button = { dataset, disabled: false };
    return page.byId('trash').dispatchEvent({ type: 'click', target: { closest: query => query === `[${attribute}]` ? button : null } });
  };
  return {
    ...page, dialog, changes,
    requests: () => api.calls.map(call => call.method + ' ' + call.path),
    status: () => page.byId('trash-status').textContent,
    restore: () => click('data-trash-restore', { trashRestore: 'a/1', title: 'Map' }),
    remove: () => click('data-trash-delete', { trashDelete: 'a/1', title: 'Map' }),
    confirm: () => page.byId('trash-delete-confirm').dispatchEvent({ type: 'click' }),
  };
}

test('restoring says so and refreshes the list', async () => {
  const page = await load([{ ok: true, status: 204 }]);
  await page.restore();
  assert.deepEqual(page.requests(), ['POST /api/trash/a%2F1/restore']);
  assert.equal(page.status(), '“Map” is back in your gallery.');
  assert.deepEqual(page.changes, ['changed']);
});

test('deleting permanently waits for confirmation', async () => {
  const page = await load([{ ok: true, status: 204 }]);
  await page.remove();
  assert.equal(page.dialog.open, true);
  assert.match(page.byId('trash-delete-body').textContent, /“Map” will be erased/);
  assert.deepEqual(page.requests(), []);
  await page.confirm();
  assert.deepEqual(page.requests(), ['DELETE /api/trash/a%2F1']);
  assert.equal(page.dialog.open, false);
  assert.equal(page.status(), '“Map” was deleted permanently.');
  assert.deepEqual(page.changes, ['changed']);
});

test('an artifact another tab already dealt with refreshes the list', async () => {
  const page = await load([{ ok: false, status: 404 }]);
  await page.restore();
  assert.equal(page.status(), 'That artifact is no longer in the trash.');
  assert.deepEqual(page.changes, ['changed']);
});

test('a failure keeps the list and says what failed', async () => {
  const page = await load([{ ok: false, status: 500 }]);
  await page.restore();
  assert.equal(page.status(), 'Couldn’t restore “Map”. Try again.');
  assert.deepEqual(page.changes, []);
});
