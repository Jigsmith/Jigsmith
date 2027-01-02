/* Package D's session: one startup, one prompt in flight, the single queued
 * slot, questions and Stop (Exh-64uv, design §2 and §5).
 *
 * Drives the shipped module (web/gallery/modify-session.js) through
 * web/gallery/testdom.mjs with a mocked credential client and a mocked
 * EventSource, so the tests exercise the file a browser gets rather than a
 * copy of its logic. Nothing here waits on a real timer: the module's
 * setTimeout is a clock the test advances. */
import { test } from 'node:test';
import { webcrypto } from 'node:crypto';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { loadPageScript } from './testdom.mjs';
import { connectModifyPrivacy } from './modify-privacy.js';
import { diagnosticsTime } from './modify-diagnostics.js';

const modulePath = fileURLToPath(new URL('./modify-session.js', import.meta.url));
const composerPath = fileURLToPath(new URL('./modify-composer.js', import.meta.url));

const json = (status, body = {}, headers = {}) => {
  const values = Object.fromEntries(Object.entries(headers)
    .map(([name, value]) => [name.toLowerCase(), String(value)]));
  return {
    ok: status < 400,
    status,
    headers: { get: name => values[String(name).toLowerCase()] ?? null },
    json: async () => body
  };
};
// Long enough for a request nobody is awaiting to be read and acted on.
const answered = () => new Promise(resolve => setImmediate(resolve));

function clock() {
  const timers = new Map();
  let serial = 0;
  let now = 0;
  const flush = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };
  return {
    setTimeout(fn, delay = 0) {
      const id = ++serial;
      timers.set(id, { fn, at: now + Math.max(0, delay) });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    async advance(milliseconds = 0) {
      const target = now + milliseconds;
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        now = due[1].at;
        timers.delete(due[0]);
        due[1].fn();
        await flush();
      }
      now = target;
      await flush();
    },
    pending: () => timers.size
  };
}

// One mocked agent API: what the session creates, prompts, aborts and mints
// tickets against, plus the two reads a continued conversation makes (the head
// it checked, and the restore it asked for). Every call is logged so a test can
// assert on the wire.
function agentApi() {
  const calls = [];
  const overrides = {};
  const answer = (name, call) => (overrides[name] || (() => json(200)))(call);
  const apiFetch = async (url, options = {}) => {
    // The stream cursor (Exh-j8wc) rides as a query; the route is the path.
    const [path, query = ''] = String(url).split('?');
    const call = { path, query, method: options.method || 'GET', body: options.body,
      headers: options.headers || {}, signal: options.signal };
    calls.push(call);
    if (call.method === 'POST' && path === '/api/agent/sessions') {
      return (overrides.create || (() => json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1' })))(call);
    }
    if (call.method === 'POST' && path.endsWith('/ticket')) {
      return (overrides.ticket || (() => json(201, { sse_ticket: 'ticket-2' })))(call);
    }
    if (call.method === 'POST' && path.endsWith('/prompt')) return answer('prompt', call);
    if (call.method === 'POST' && path.endsWith('/abort')) return answer('abort', call);
    if (call.method === 'PUT' && path.endsWith('/privacy')) return answer('privacy', call);
    if (call.method === 'GET' && path.endsWith('/privacy')) return answer('privacyReport', call);
    if (call.method === 'POST' && path.includes('/versions/') && path.endsWith('/restore')) {
      return answer('restore', call);
    }
    if (call.method === 'GET' && path === '/api/artifacts/art-1') {
      return (overrides.artifact || (() => json(200, { version_seq: 7 })))(call);
    }
    if (call.method === 'DELETE') return answer('close', call);
    if (path === '/api/agent/key') return answer('key', call);
    return json(200);
  };
  return {
    apiFetch, calls,
    set(name, handler) { overrides[name] = handler; },
    posts: suffix => calls.filter(call => call.method === 'POST' && (!suffix || call.path.endsWith(suffix))),
    creates: () => calls.filter(call => call.method === 'POST' && call.path === '/api/agent/sessions'),
    tickets: () => calls.filter(call => call.method === 'POST' && call.path.endsWith('/ticket')),
    restores: () => calls.filter(call => call.method === 'POST' && call.path.endsWith('/restore')),
    deletes: () => calls.filter(call => call.method === 'DELETE'),
    prompts: () => calls.filter(call => call.method === 'POST' && call.path.endsWith('/prompt')),
    promptBodies: () => calls.filter(call => call.method === 'POST' && call.path.endsWith('/prompt'))
      .map(call => typeof call.body === 'string'
        ? JSON.parse(call.body) : JSON.parse(call.body.get('request'))),
    promptHeaders: () => calls.filter(call => call.method === 'POST' && call.path.endsWith('/prompt'))
      .map(call => call.headers || {}),
    bodies: suffix => calls.filter(call => call.method === 'POST' && call.path.endsWith(suffix))
      .map(call => JSON.parse(call.body))
  };
}

// A stand-in for api.js's ticket-bearing EventSource: one object per connect,
// so a test can see every reconnection and deliver events to the current one.
function eventStreams() {
  const sources = [];
  function apiEventSource(url, ticket) {
    const [path, query = ''] = String(url).split('?');
    const named = {};
    const source = {
      path, query, ticket, closed: false,
      close() { source.closed = true; },
      open() { source.onopen?.(); },
      addEventListener(type, fn) { named[type] = fn; },
      // `id` is the SSE record's id (the replay cursor); a named record reaches
      // only its addEventListener listener, as in a browser.
      deliver(event, { id, type } = {}) {
        const record = { data: typeof event === 'string' ? event : JSON.stringify(event),
          lastEventId: id === undefined ? '' : String(id), type: type || 'message' };
        if (type && type !== 'message') named[type]?.(record);
        else source.onmessage?.(record);
      },
      fail() { source.onerror?.(); }
    };
    sources.push(source);
    return source;
  }
  return { apiEventSource, sources, latest: () => sources[sources.length - 1] };
}

// The conversation's reply control is a form with a textarea and a button. The
// harness creates elements on demand rather than parsing A's markup, so the
// test supplies the two lookups the module makes.
function wireReply(page) {
  const form = page.byId('modify-reply');
  const input = page.byId('modify-reply-input');
  const button = page.byId('modify-reply-send');
  form.querySelector = selector => {
    if (selector === 'textarea') return input;
    if (selector.includes('button')) return button;
    return null;
  };
  return { form, input, button };
}

async function harness(options = {}) {
  const api = agentApi();
  for (const [name, handler] of Object.entries(options.responses || {})) api.set(name, handler);
  const streams = eventStreams();
  const ticks = clock();
  const runs = [];
  const finished = [];
  const ready = [];
  const restored = [];
  const admitted = [];
  const swaps = [];
  const observerEnds = [];
  const externalChanges = [];
  const attachmentStates = [];
  let finishedGate = null;

  const page = loadPageScript([], {
    sessionStorage: options.sessionStorage,
    crypto: { getRandomValues: bytes => webcrypto.getRandomValues(bytes) },
    apiFetch: api.apiFetch,
    apiEventSource: streams.apiEventSource,
    AbortController,
    FormData,
    File,
    ...(options.intl ? { Intl: options.intl } : {}),
    setTimeout: ticks.setTimeout,
    clearTimeout: ticks.clearTimeout,
    htmx: { swap(args) { swaps.push(args); } }
  }, {
    'interaction-load-error': { hidden: true },
    'modify-notes': { hidden: true },
    'modify-return-draft': { hidden: true },
    'modify-queue': { hidden: true },
    'modify-workspace': { hidden: true },
    'modify-key-needed': { hidden: true },
    'modify-view-saved-conversation': { hidden: true }
  });
  const history = page.window.history;
  history.state = options.historyState ?? null;
  history.replaceState = (state, title, url) => {
    history.state = state;
    page.window.location.href = String(url);
  };
  const reply = wireReply(page);
  const questionCards = new Map();
  const byId = page.document.getElementById;
  page.document.getElementById = id => questionCards.get(id) || byId(id);

  const module = await page.loadModule(modulePath);
  const session = module.connectModifySession({
    root: page.byId('modify-mode'),
    artifactId: 'art-1',
    beforeSend: options.beforeSend || (async () => ({ headSeq: 7, frameCurrent: true })),
    onRun: run => runs.push(run),
    onFinished: result => {
      finished.push(result);
      return finishedGate ? finishedGate.promise : undefined;
    },
    onRestoreDraft: draft => { restored.push(draft); return options.restore?.(draft) ?? true; },
    hasConnection: options.hasConnection,
    hasDraftAttachments: options.hasDraftAttachments,
    privacy: options.privacy,
    readDiagnostics: options.readDiagnostics,
    onQuestionReady: question => ready.push(question),
    onAdmitted: (draft, meta) => {
      admitted.push(draft);
      options.onAdmitted?.(draft, meta);
    },
    onAttachments: state => {
      attachmentStates.push(state);
      options.onAttachments?.(state);
    },
    onObserverEnded: id => observerEnds.push(id),
    onExternalChange: () => externalChanges.push(true),
    onKeyFound: options.onKeyFound
  });

  const settle = async () => { for (let i = 0; i < 5; i++) await ticks.advance(0); };
  const stream = () => {
    const source = streams.latest();
    assert.ok(source, 'the session must be connected to a stream');
    return source;
  };
  const emit = event => stream().deliver(event);
  const echo = (text, timestamp = 1) => emit({
    type: 'message_end',
    message: { role: 'user', content: [{ type: 'text', text }], timestamp }
  });
  const queueRow = {
    hidden: () => page.byId('modify-queue').hidden,
    prompt: () => page.byId('modify-queue-prompt').textContent,
    status: () => page.byId('modify-queue-status').textContent,
    restoreHidden: () => page.byId('modify-queue-restore').hidden,
    sendHidden: () => page.byId('modify-queue-send').hidden,
    remove: () => page.byId('modify-queue-remove').click(),
    restore: () => page.byId('modify-queue-restore').click(),
    send: () => page.byId('modify-queue-send').click(),
    sendHidden: () => page.byId('modify-queue-send').hidden
  };
  const stopHidden = () => page.byId('modify-stop').hidden;
  const savedButton = () => page.byId('modify-view-saved-conversation');
  const messages = () => page.byId('messages').children;
  return {
    page, api, streams, ticks, runs, finished, ready, restored, admitted, swaps,
    observerEnds, externalChanges, attachmentStates, savedButton, messages,
    session, settle,
    reply, questionCards, queueRow, stopHidden, emit, echo, stream,
    setFinishedGate(gate) { finishedGate = gate; },
    lastRun: () => runs[runs.length - 1],
    dispose: () => session.dispose()
  };
}

function draft(text, marks = []) {
  return { id: 'draft-1', text, marks, frameGeneration: 1, frameVersionSeq: 7 };
}

async function attachComposer(h) {
  const { connectModifyComposer } = await h.page.loadModule(composerPath);
  h.page.byId('modify-mode').dataset.attachmentsEnabled = 'true';
  let state = { generation: 1, versionSeq: 7, resolving: false, marks: [] };
  const marks = {
    getState: () => state,
    hold() {}, release() {}, highlight() {}, remove(id) {
      state = { ...state, marks: state.marks.filter(mark => mark.id !== id) };
    }
  };
  const composer = connectModifyComposer({
    root: h.page.byId('modify-mode'), marks,
    submit: draft => h.session.submit(draft)
  });
  composer.setAttachments(h.attachmentStates.at(-1) || { attachments: [], revision: 0 });
  return composer;
}

function attachedDraft(text, attachments = [{ id: 'file-1', name: 'notes.txt', mime_type: 'text/plain', size: 12 }]) {
  return { ...draft(text), id: 'attached-draft-1', attachments, attachmentRevision: 0 };
}

function multipartOf(call) {
  if (!call.body || typeof call.body === 'string') return null;
  return {
    request: JSON.parse(call.body.get('request')),
    files: call.body.getAll('files').map(file => ({
      name: file.name, type: file.type, size: file.size, text: () => file.text()
    }))
  };
}

function acceptedSubmission(status = 'accepted', { replayed = false } = {}) {
  return {
    ok: true,
    status: 202,
    headers: {
      get: name => {
        const key = String(name).toLowerCase();
        if (key === 'x-jigsmith-submission-status') return status;
        if (replayed && key === 'x-jigsmith-submission-replayed') return 'true';
        return null;
      }
    },
    json: () => { throw new Error('a 202 answer body must not be read'); }
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

// History's saved transcript: server-rendered message elements the panel was
// showing. testdom does not parse or clone markup, so a seeded message is a
// stand-in that records being cloned and, later, removed.
function historyBox(texts) {
  const node = text => ({
    id: '',
    textContent: text,
    children: [],
    removed: false,
    cloneNode() { return { ...node(text) }; },
    remove() { this.removed = true; }
  });
  return { children: texts.map(node) };
}

// A base64 body of `bytes` decoded bytes, for the image caps: four characters
// per three bytes, rounded up to a whole group. The client never decodes these,
// so the characters only have to be base64-shaped.
const imageData = bytes => 'A'.repeat(Math.ceil(bytes / 3) * 4);
const MIB = 1024 * 1024;

// --- one startup, one prompt in flight -------------------------------------

for (const [period, initialRevision] of [['', 0], [undefined, 0], ['later', 0], ['initial', 0], ['initial', 1], ['', 1]]) {
  const label = period === undefined ? 'missing' : period || 'empty';
  test(`after an unused session expires, check the replacement (${label} period, revision ${initialRevision} → 0)`, async t => {
    const root = { dataset: { previewPeriod: 'initial' }, querySelector: () => ({}) };
    const privacy = connectModifyPrivacy({ root });
    t.after(() => privacy.dispose());
    const time = t.mock.method(performance, 'now', () => 100);
    let starts = 0;
    const h = await harness({ privacy, responses: {
      create: () => json(201, {
        id: 'session-' + ++starts, artifact_id: 'art-1', sse_ticket: 'ticket-' + starts,
        private_state: false, privacy_revision: starts === 1 ? initialRevision : 0,
        preview_period: starts === 1 ? 'initial' : period
      })
    } });
    t.after(() => h.dispose());
    assert.equal(await h.session.prepare(), true);
    const first = initialRevision === 0 ? 0 : diagnosticsTime();
    assert.equal(privacy.diagnosticsSince(initialRevision), first);
    await h.ticks.advance(90_001);
    time.mock.mockImplementation(() => 100_000);
    await h.session.submit(draft('debug'));
    assert.equal(starts, 2);
    const cutoff = period === 'initial' ? first : diagnosticsTime();
    assert.equal(privacy.diagnosticsSince(0), cutoff);
    time.mock.mockImplementation(() => 101_000);
    h.emit({ type: 'jigsmith_privacy', private_state: false, privacy_revision: 0 });
    assert.equal(privacy.diagnosticsSince(0), cutoff, 'an ordinary stream report keeps the cutoff');
  });
}

test('Modify prepares one session and Send claims it instead of starting another', async () => {
  const h = await harness();
  assert.equal(await h.session.prepare(), true);
  assert.equal(await h.session.prepare(), true, 'preparation is coalesced');
  assert.equal(h.api.posts('/api/agent/sessions').length, 1);

  const result = await h.session.submit(draft('Rename the heading to “To read”'));
  assert.equal(result.kind, 'accepted');
  assert.equal(h.api.posts('/api/agent/sessions').length, 1, 'Send claimed the prepared session');
  // time_zone is the browser's, for get_current_time (Exh-yv8y).
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  assert.deepEqual(h.api.promptBodies(), [{ message: 'Rename the heading to “To read”', images: [], snippets: [], time_zone: zone }]);
  assert.equal(h.lastRun().phase, 'working');
  assert.equal(h.lastRun().sessionId, 'session-1');
  h.dispose();
});

test('a second Send waits in the one slot and a third is refused', async () => {
  const h = await harness();
  await h.session.submit(draft('First change'));
  const second = await h.session.submit(draft('Second change'));
  assert.equal(second.kind, 'queued');
  assert.equal(h.api.prompts().length, 1, 'no second prompt while the turn runs');
  assert.equal(h.queueRow.hidden(), false);
  assert.equal(h.queueRow.status(), 'Sends if the current change succeeds.');

  const third = await h.session.submit(draft('Third change'));
  assert.equal(third.kind, 'rejected');
  assert.equal(third.message, 'One change is already waiting. Try again after it’s sent or removed.');
  assert.equal(h.api.prompts().length, 1);
  h.dispose();
});

test('a clean settle advances the queued text-only change once the outcome is handled', async () => {
  const h = await harness();
  const gate = deferred();
  h.setFinishedGate(gate);
  await h.session.submit(draft('First change'));
  await h.session.submit(draft('Second change'));

  h.echo('First change');
  h.emit({ type: 'agent_start' });
  h.emit({ type: 'agent_settled' });
  await h.settle();

  assert.equal(h.finished.length, 1);
  assert.equal(h.finished[0].outcome, 'done');
  assert.equal(h.finished[0].complete, true);
  assert.equal(h.finished[0].startSeq, 7);
  assert.equal(h.finished[0].sessionId, 'session-1', 'the first send started the session, and its result names it for Undo');
  assert.equal(h.finished[0].draftId, 'draft-1');
  assert.match(h.finished[0].anchor, /^modify-message-/);
  assert.equal(h.api.prompts().length, 1, 'auto-admission waits for onFinished');

  gate.resolve();
  await h.settle();
  assert.deepEqual(h.api.promptBodies().map(body => body.message), ['First change', 'Second change']);
  assert.equal(h.queueRow.hidden(), true, 'the slot was consumed');
  h.dispose();
});

test('the echoed prompt is drawn once, as the person wrote it', async () => {
  const h = await harness();
  await h.session.submit(draft('Change the heading'));
  h.echo('Change the heading\n\n(The user selected 1 element in the artifact preview — read it with get_selection.)');
  h.echo('Change the heading\n\n(The user selected 1 element in the artifact preview — read it with get_selection.)');
  await h.settle();
  const bubbles = h.page.byId('messages').children.filter(node => node.classList?.contains('modify-message-user'));
  assert.equal(bubbles.length, 1, 'a replayed echo is not drawn twice');
  assert.equal(bubbles[0].textContent, 'Change the heading');
  h.dispose();
});

// --- holding queued work ---------------------------------------------------

test('a dropped stream holds the queue and reports the run as incomplete', async () => {
  const h = await harness();
  await h.session.submit(draft('First change'));
  await h.session.submit(draft('Second change'));
  h.echo('First change');

  h.stream().fail();
  await h.settle();
  assert.equal(h.queueRow.hidden(), false);
  assert.equal(h.queueRow.status(), 'Lost the connection to the agent. This change won’t send automatically.');
  assert.equal(h.lastRun().phase, 'working', 'a lost connection is not an idle result');

  // The reconnect replays the backlog: this turn has to prove itself again.
  await h.ticks.advance(1000);
  assert.equal(h.streams.sources.length, 2, 'a fresh ticket reconnects the stream');
  h.echo('First change');
  h.emit({ type: 'agent_settled' });
  await h.settle();

  assert.equal(h.finished.length, 1);
  assert.equal(h.finished[0].complete, false);
  assert.equal(h.api.prompts().length, 1, 'nothing is sent automatically after a gap');
  assert.equal(h.queueRow.hidden(), false, 'the queued change is still waiting');
  h.dispose();
});

test('an unmatched prompt makes the turn foreign: no Undo, no automatic send', async () => {
  const h = await harness();
  await h.session.submit(draft('First change'));
  await h.session.submit(draft('Second change'));
  h.echo('Something another tab asked for');
  h.emit({ type: 'agent_settled' });
  await h.settle();

  assert.equal(h.finished.length, 1);
  assert.equal(h.finished[0].complete, false);
  assert.equal(h.finished[0].outcome, 'done');
  assert.equal(h.api.prompts().length, 1);
  h.dispose();
});

test('a failed turn holds queued work for the person', async () => {
  const h = await harness();
  await h.session.submit(draft('First change'));
  await h.session.submit(draft('Second change'));
  h.echo('First change');
  h.emit({ type: 'agent_end', willRetry: false,
    messages: [{ role: 'assistant', stopReason: 'error', errorMessage: 'provider exploded' }] });
  h.emit({ type: 'agent_settled' });
  await h.settle();

  assert.equal(h.finished[0].outcome, 'failed');
  assert.equal(h.queueRow.hidden(), false);
  assert.equal(h.queueRow.status(), 'The previous change may be incomplete. Check the artifact before sending this change.');
  assert.equal(h.api.prompts().length, 1);
  h.dispose();
});

test('a refused admission returns to idle with the draft kept', async () => {
  const h = await harness({ responses: { prompt: () => json(502, { error: 'The agent is not running.' }) } });
  const result = await h.session.submit(draft('First change'));
  assert.equal(result.kind, 'rejected');
  assert.equal(result.message, 'The agent is not running.');
  assert.equal(h.lastRun().phase, 'idle');
  h.dispose();
});

test('a POST whose answer was lost is held, never retried on its own', async () => {
  const h = await harness({ responses: { prompt: () => { throw new Error('network down'); } } });
  const result = await h.session.submit(draft('First change'));
  assert.equal(result.kind, 'held');
  assert.match(result.message, /may not have reached the agent/);
  assert.equal(h.finished[0].outcome, 'unknown');
  assert.equal(h.finished[0].complete, false);
  // The composer kept the draft, so the queue row stays empty: the same request
  // in two places is two things to keep in step.
  assert.equal(h.queueRow.hidden(), true);
  await h.settle();
  assert.equal(h.api.prompts().length, 1, 'an unknown POST is never repeated');
  h.dispose();
});

// --- marks and the admission gate ------------------------------------------

test('a marked request whose frame moved on is held instead of sent', async () => {
  const h = await harness();
  const mark = { id: 'm1', number: 1, generation: 2, versionSeq: 5, gesture: 'arrow',
    rect: { x: 4, y: 8, width: 40, height: 12 }, elements: [], detached: false, note: 'Rename this' };
  const result = await h.session.submit(draft('Rename this', [mark]));
  assert.equal(result.kind, 'held');
  assert.match(result.message, /changed since you marked it/);
  assert.equal(h.api.prompts().length, 0, 'stale marks are never resolved against new code');
  h.dispose();
});

test('an attached connection travels beside the words and cannot send a blank request', async () => {
  const h = await harness();
  const attached = { ...draft('  '), connectionId: 'work-calendar' };
  await h.session.submit(attached);
  assert.equal(h.api.prompts().length, 0);
  const result = await h.session.submit({ ...attached, text: 'Add my meetings' });
  assert.equal(result.kind, 'accepted');
  const body = h.api.promptBodies()[0];
  assert.equal(body.message, 'Add my meetings');
  assert.equal(body.connection_id, 'work-calendar');
  h.dispose();
});

test('the prompt is the words and the bounded snippets, never an instruction of this page’s own', async () => {
  const h = await harness();
  const mark = {
    id: 'm2', number: 2, generation: 1, versionSeq: 7, gesture: 'arrow',
    rect: { x: 1.4, y: 2.6, width: 30, height: 12 },
    elements: [{ selector: '#heading', tag: 'h1', id: 'heading', classes: ['title'],
      text: 'Up next', outerHTML: '<h1 id="heading">Up next</h1>',
      rect: { x: 1, y: 2, width: 30, height: 12 }, coverage: 0.9, detached: false }],
    note: ''
  };
  const result = await h.session.submit(draft('Keep the rest as it is.', [mark]));
  assert.equal(result.kind, 'accepted');
  const body = h.api.promptBodies()[0];
  assert.equal(body.message, 'Keep the rest as it is.',
    'a mark with no note is context, not a line of its own — and not a line of this page’s either');
  assert.doesNotMatch(body.message, /Mark 2:/);
  // The model is still told the marks are numbered and that the edit should be
  // surgical; the server says it in its selection notice, which it strips again
  // on the way back out (Exh-xj41). An instruction composed here would travel as
  // the person’s own words.
  assert.doesNotMatch(body.message, /get_selection|numbered/);
  assert.equal(body.snippets.length, 1);
  const snippet = JSON.parse(body.snippets[0]);
  assert.equal(snippet.mark, 2);
  assert.equal(snippet.gesture, 'arrow');
  assert.deepEqual({ ...snippet.rect }, { x: 1, y: 3, width: 30, height: 12 });
  assert.equal(snippet.elements[0].text, 'Up next');
  assert.equal(snippet.elements[0].selector, '#heading');
  h.dispose();
});

test('a note a mark still carries is listed, and words alone carry nothing else', async () => {
  const h = await harness();
  const noted = { id: 'm4', number: 4, generation: 1, versionSeq: 7, gesture: 'point',
    rect: { x: 1, y: 2, width: 3, height: 4 }, elements: [], detached: false, note: 'Rename this' };
  await h.session.submit(draft('Fix the heading', [noted]));
  assert.equal(h.api.promptBodies()[0].message, [
    'Fix the heading',
    'Mark 4: Rename this'
  ].join('\n'));

  h.dispose();

  const words = await harness();
  await words.session.submit(draft('Make the headings match'));
  assert.equal(words.api.promptBodies()[0].message, 'Make the headings match');
  words.dispose();
});

test('a request with no words is refused until it says what to change', async () => {
  const h = await harness();
  const empty = await h.session.submit(draft('   '));
  assert.equal(empty.kind, 'rejected');
  assert.match(empty.message, /Type a message first/);
  const marked = await h.session.submit(draft('', [{ id: 'm2', number: 2, generation: 1, versionSeq: 7,
    rect: { x: 0, y: 0, width: 1, height: 1 }, elements: [], detached: false, note: '' }]));
  assert.equal(marked.kind, 'rejected', 'marks are context: they are not a request on their own');
  assert.match(marked.message, /Type a message first/);
  const detached = await h.session.submit(draft('Rename it', [{ id: 'm1', number: 1, detached: true, note: '' }]));
  assert.equal(detached.kind, 'rejected');
  assert.match(detached.message, /no longer on screen/);
  assert.equal(h.api.calls.length, 0, 'a refused draft spends nothing');
  h.dispose();
});

test('a request that is sent from the slot gives its marks up; one restored does not', async () => {
  const h = await harness();
  const mark = { id: 'm7', number: 7, generation: 1, versionSeq: 7, gesture: 'point',
    rect: { x: 1, y: 1, width: 4, height: 4 }, elements: [], detached: false, note: 'Rename it' };
  await h.session.submit(draft('First change'));
  const queued = await h.session.submit(draft('Rename it', [mark]));
  assert.equal(queued.kind, 'queued');

  // The queued request keeps its marks in the pen, so the marks gate can still
  // check them against the head when it is finally admitted (design §2).
  h.echo('First change');
  h.emit({ type: 'agent_settled' });
  await h.settle();

  assert.equal(h.api.prompts().length, 2, 'the clean settle sent the queued request');
  assert.equal(h.admitted.length, 1);
  assert.deepEqual(h.admitted[0].marks.map(item => item.id), ['m7'],
    'the pen is told which marks the send carried away');
  h.dispose();
});

// --- one copy of a draft ---------------------------------------------------

test('a request that could not be admitted keeps its draft and fills no queue row', async () => {
  const h = await harness({ responses: { prompt: () => json(502, { error: 'The agent is not running.' }) } });
  const result = await h.session.submit(draft('First change'));

  assert.equal(result.kind, 'rejected');
  assert.equal(h.queueRow.hidden(), true, 'the composer still has the draft; a second copy would fork it');
  h.dispose();
});

// --- questions ------------------------------------------------------------

test('a pending question pauses the run, and the reply goes through the question endpoint', async () => {
  const h = await harness();
  await h.session.submit(draft('Change the heading'));
  h.echo('Change the heading');

  h.questionCards.set('agent-interaction-q1', { querySelector: selector => selector === 'form' || selector === 'legend' ? {} : null });
  h.emit({ type: 'jigsmith_interaction', kind: 'questions', blocking: true, requestId: 'q1', pending: true });
  await h.settle();
  assert.equal(h.lastRun().phase, 'asking');
  assert.deepEqual([...h.lastRun().pending], ['q1']);
  assert.equal(h.ready.length, 1);
  assert.deepEqual({ ...h.ready[0] }, { sessionId: 'session-1', requestId: 'q1',
    focusTarget: '#agent-interaction-q1 legend' });

  // agent-questions-controller.js owns the answer endpoint: it answers the event with a
  // promise for its own POST.
  const asked = [];
  h.page.document.addEventListener('jigsmith:question-message', event => {
    asked.push(event.detail);
    event.detail.response = Promise.resolve(true);
  });
  const reply = await h.session.submit(draft('Use “To read”'));
  assert.equal(reply.kind, 'accepted');
  assert.equal(asked.length, 1);
  assert.equal(asked[0].sessionId, 'session-1');
  assert.equal(asked[0].requestId, 'q1');
  assert.equal(asked[0].message, 'Use “To read”');
  assert.deepEqual([...asked[0].images], []);
  assert.deepEqual([...asked[0].snippets], [], 'a question reply carries no selection');
  assert.equal(h.api.prompts().length, 1, 'a question reply is not a second prompt');

  h.emit({ type: 'jigsmith_interaction', kind: 'questions', blocking: true, requestId: 'q1', pending: false });
  await h.settle();
  assert.equal(h.lastRun().phase, 'working');
  h.dispose();
});

test('a resolved question returns the run to work even before its event arrives', async () => {
  const h = await harness();
  await h.session.submit(draft('Change the heading'));
  h.questionCards.set('agent-interaction-q1', { querySelector: () => ({}) });
  h.emit({ type: 'jigsmith_interaction', kind: 'questions', blocking: true, requestId: 'q1', pending: true });
  await h.settle();
  assert.equal(h.lastRun().phase, 'asking');
  await h.page.document.dispatchEvent({ type: 'jigsmith:interaction-resolved',
    detail: { sessionId: 'session-1', requestId: 'q1' } });
  await h.settle();
  assert.equal(h.lastRun().phase, 'working');
  h.dispose();
});

// A question is answered, not queued behind. A request that carries marks must
// not become the answer: answering it would send the words and silently drop
// the marks the person pointed at, so it is held instead.
test('a marked request waits while the agent is asking rather than answering for it', async () => {
  const h = await harness();
  await h.session.submit(draft('Change the heading'));
  h.echo('Change the heading');
  h.questionCards.set('agent-interaction-q1', { querySelector: () => ({}) });
  h.emit({ type: 'jigsmith_interaction', kind: 'questions', blocking: true, requestId: 'q1', pending: true });
  await h.settle();

  const asked = [];
  h.page.document.addEventListener('jigsmith:question-message', event => {
    asked.push(event.detail);
    event.detail.response = Promise.resolve(true);
  });
  const mark = { id: 'm1', number: 1, generation: 1, versionSeq: 7, gesture: 'arrow',
    rect: { x: 0, y: 0, width: 10, height: 10 }, elements: [], detached: false, note: 'Rename this' };
  const marked = await h.session.submit(draft('Rename this', [mark]));

  const attached = await h.session.submit({ ...draft('Show the meetings'), connectionId: 'calendar' });
  assert.equal(attached.kind, 'held');
  assert.equal(marked.kind, 'held');
  assert.match(marked.message, /waiting for your answer/);
  assert.equal(asked.length, 0, 'the question is not answered with a change request');
  assert.equal(h.api.prompts().length, 1, 'and nothing else is sent');
  assert.equal(h.lastRun().phase, 'asking', 'the question is still the agent’s question');

  // Words alone are still the answer they look like.
  const answer = await h.session.submit(draft('Use “To read”'));
  assert.equal(answer.kind, 'accepted');
  assert.equal(asked.length, 1);
  h.dispose();
});


test('an attached change waits while a question is pending instead of answering it', async () => {
  const h = await harness();
  await h.session.submit(draft('Change the heading'));
  h.echo('Change the heading');
  h.questionCards.set('agent-interaction-q1', { querySelector: () => ({}) });
  h.emit({ type: 'jigsmith_interaction', kind: 'questions', blocking: true, requestId: 'q1', pending: true });
  await h.settle();

  const asked = [];
  h.page.document.addEventListener('jigsmith:question-message', event => {
    asked.push(event.detail);
    event.detail.response = Promise.resolve(true);
  });
  const attached = await h.session.submit({
    ...draft('Show this screenshot'), id: 'attached-question', attachmentRevision: 0,
    attachments: [{ id: 'att-1', name: 'shot.png', mime_type: 'image/png', size: 10 }]
  });
  assert.equal(attached.kind, 'held');
  assert.match(attached.message, /waiting for your answer/);
  assert.equal(asked.length, 0, 'an attached change is not sent as the question answer');
  assert.equal(h.api.prompts().length, 1, 'and nothing else is sent');

  const answer = await h.session.submit(draft('Use the first option'));
  assert.equal(answer.kind, 'accepted');
  assert.equal(asked.length, 1);
  assert.equal(h.api.prompts().length, 1);
  h.dispose();
});

// --- the run's own controls ------------------------------------------------

// Stop, and the queue's two review actions, are rendered hidden by the markup and
// nothing else un-hides them, so these assert `hidden` on the controls themselves
// rather than clicking a button the person could never see.
test('Stop is visible while a turn is in flight and hidden once it settles', async () => {
  const h = await harness();
  assert.equal(h.stopHidden(), true, 'nothing to stop before the first send');

  await h.session.submit(draft('First change'));
  assert.equal(h.stopHidden(), false, 'a running turn can be stopped');

  h.echo('First change');
  h.emit({ type: 'agent_settled' });
  await h.settle();
  assert.equal(h.stopHidden(), true, 'and the settled turn cannot');
  h.dispose();
});

test('a waiting request shows its own words, and held offers its two review actions', async () => {
  const h = await harness();
  await h.session.submit(draft('First change'));
  assert.equal(h.queueRow.hidden(), true, 'nothing waits yet');

  await h.session.submit(draft('Rename the heading to “To read”'));
  assert.equal(h.queueRow.hidden(), false);
  assert.equal(h.queueRow.prompt(), 'Rename the heading to “To read”', 'the row says what is waiting');
  assert.equal(h.queueRow.restoreHidden(), true, 'a queued request is still going to send itself');
  assert.equal(h.queueRow.sendHidden(), true);

  h.echo('First change');
  h.emit({ type: 'agent_end', willRetry: false,
    messages: [{ role: 'assistant', stopReason: 'error', errorMessage: 'provider exploded' }] });
  h.emit({ type: 'agent_settled' });
  await h.settle();

  assert.equal(h.queueRow.hidden(), false, 'a held request stays where the person can act on it');
  assert.equal(h.queueRow.prompt(), 'Rename the heading to “To read”');
  assert.equal(h.queueRow.restoreHidden(), false, 'held work can go back to the composer…');
  assert.equal(h.queueRow.sendHidden(), false, '…or be sent after review');
  assert.equal(h.queueRow.status(), 'The previous change may be incomplete. Check the artifact before sending this change.');
  h.dispose();
});

// --- Stop and the slot's own actions ---------------------------------------

test('Stop aborts the turn, waits for the settle and reports a stopped run', async () => {
  const h = await harness();
  await h.session.submit(draft('First change'));
  await h.session.submit(draft('Second change'));
  h.echo('First change');

  await h.page.byId('modify-stop').click();
  await h.settle();
  assert.equal(h.api.posts('/abort').length, 1);
  assert.match(h.queueRow.status(), /stopped this change/);
  assert.equal(h.lastRun().phase, 'working', 'Stop waits for the settle');
  assert.equal(h.queueRow.sendHidden(), true, 'held, but Send waits for the turn still in flight');

  h.emit({ type: 'agent_settled' });
  await h.settle();
  assert.equal(h.finished[0].outcome, 'stopped');
  assert.equal(h.queueRow.hidden(), false);
  assert.equal(h.queueRow.sendHidden(), false, 'once it settles, the held request can be sent');
  assert.equal(h.api.prompts().length, 1);
  h.dispose();
});

test('a draft in the message box keeps the queued change available for another restore attempt', async () => {
  const h = await harness({ restore: () => false });
  await h.session.submit(draft('First change'));
  await h.session.submit(draft('Second change'));
  h.echo('First change');
  h.emit({ type: 'agent_end', willRetry: false,
    messages: [{ role: 'assistant', stopReason: 'error', errorMessage: 'provider unavailable' }] });
  h.emit({ type: 'agent_settled' });
  await h.settle();

  await h.queueRow.restore();
  assert.equal(h.queueRow.status(), 'Copy any text you want to keep. Clear the message box and remove any attached app, then try again.');
  assert.equal(h.queueRow.prompt(), 'Second change');
  assert.equal(h.queueRow.restoreHidden(), false);
  assert.equal(h.api.prompts().length, 1);
  h.dispose();
});

test('a held queued request can be restored to the composer or removed', async () => {
  const h = await harness();
  await h.session.submit(draft('First change'));
  await h.session.submit(draft('Second change'));
  h.echo('First change');
  // A failure holds the request that was waiting behind it, which is when its
  // own two actions become live.
  h.emit({ type: 'agent_end', willRetry: false,
    messages: [{ role: 'assistant', stopReason: 'error', errorMessage: 'provider exploded' }] });
  h.emit({ type: 'agent_settled' });
  await h.settle();
  assert.equal(h.queueRow.restoreHidden(), false);
  assert.equal(h.queueRow.sendHidden(), false);

  await h.queueRow.restore();
  await h.settle();
  assert.equal(h.restored.length, 1);
  assert.equal(h.restored[0].text, 'Second change');
  assert.equal(h.queueRow.hidden(), true, 'restoring clears the slot');
  assert.deepEqual(h.admitted, [], 'restoring gives the marks back, it does not send them');

  await h.session.submit(draft('Third change'));
  await h.session.submit(draft('Fourth change'));
  assert.equal(h.queueRow.hidden(), false, 'the next request takes the empty slot');
  await h.queueRow.remove();
  await h.settle();
  assert.equal(h.queueRow.hidden(), true, 'removing clears the slot');
  assert.equal(h.restored.length, 1, 'removing does not restore a draft');
  assert.deepEqual(h.admitted.map(item => item.text), ['Fourth change'],
    'a removed request gives up its marks like a sent one');
  h.dispose();
});

test('the transcript draws the server’s Markdown and every tool step as one quiet row', async () => {
  const h = await harness();
  await h.session.submit(draft('Change the heading'));
  h.echo('Change the heading');
  h.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Editing' },
    jigsmithMessageHTML: '<div><p>Editing</p></div>' });
  assert.equal(h.swaps.length, 1);
  assert.equal(h.swaps[0].text, '<div><p>Editing</p></div>');
  assert.equal(h.swaps[0].swap, 'innerHTML settle:0');

  h.emit({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'get_selection', args: {} });
  h.emit({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'get_selection', args: {} });
  h.emit({ type: 'tool_execution_end', toolCallId: 'call-1', isError: false });
  const rows = h.page.byId('messages').children.filter(node => node.classList?.contains('modify-message-tool'));
  assert.equal(rows.length, 1, 'a replayed tool call is one row');
  assert.equal(rows[0].textContent, 'Reading selection');
  assert.equal(rows[0].classList.contains('is-done'), true);

  h.emit({ type: 'tool_execution_start', toolCallId: 'call-2', toolName: 'ask_user', args: {} });
  assert.equal(h.page.byId('messages').children.length, 3, 'the question card is not a tool row');
  h.dispose();
});

test('the agent page is offered only when the agent has no key to start with', async () => {
  const h = await harness({ responses: { create: () => json(412, { error: 'Add an API key to use the agent.' }) } });
  assert.equal(h.page.byId('modify-workspace').hidden, true, 'the conversation is this panel, not a second page');
  await h.session.submit(draft('Change the heading'));
  assert.equal(h.page.byId('modify-workspace').hidden, false, 'a missing key is set up on the agent page');
  assert.equal(h.page.byId('modify-key-needed').hidden, false);
  h.dispose();
});

test('the missing-key notice goes once a session can be prepared', async () => {
  const h = await harness();
  h.page.byId('modify-key-needed').hidden = false;
  h.page.byId('modify-workspace').hidden = false;
  await h.session.prepare();
  assert.equal(h.page.byId('modify-key-needed').hidden, true);
  assert.equal(h.page.byId('modify-workspace').hidden, true);
  h.dispose();
});

test('returning after saving a key elsewhere takes the notice down, and sends nothing', async () => {
  for (const comeBack of [
    h => h.page.setVisibility('visible'),
    h => h.page.dispatchOnWindow('pageshow', { persisted: true })
  ]) {
    let found = 0;
    const h = await harness({ responses: { key: () => json(200, { configured: true }) },
      onKeyFound: () => found++ });
    h.page.byId('modify-key-needed').hidden = false;
    h.page.byId('modify-workspace').hidden = false;
    await comeBack(h);
    await answered();
    assert.deepEqual(h.api.calls.map(call => `${call.method} ${call.path}`), ['GET /api/agent/key']);
    assert.equal(h.page.byId('modify-key-needed').hidden, true);
    assert.equal(h.page.byId('modify-workspace').hidden, true);
    assert.equal(found, 1, 'whatever else still says the key is missing hears of it');
    h.dispose();
  }
});

test('a key check that answers late changes nothing a newer refusal or a closed page settled', async () => {
  for (const meanwhile of [
    h => h.session.submit(draft('Change the heading')),
    h => h.dispose()
  ]) {
    let answer;
    const h = await harness({ responses: {
      key: () => new Promise(resolve => { answer = resolve; }),
      create: () => json(412, { error: 'Add an API key to use the agent.' })
    } });
    h.page.byId('modify-key-needed').hidden = false;
    await h.page.setVisibility('visible');
    await meanwhile(h);
    answer(json(200, { configured: true }));
    await answered();
    assert.equal(h.page.byId('modify-key-needed').hidden, false);
    h.dispose();
  }
});

test('continuing a saved conversation keeps the missing-key notice true', async () => {
  for (const [created, hidden] of [
    [json(201, { id: 'session-2', artifact_id: 'art-1', sse_ticket: 'ticket-2' }), true],
    [json(412, { error: 'Add an API key to use the agent.' }), false]
  ]) {
    const h = await harness({ responses: { create: () => created } });
    h.page.byId('modify-key-needed').hidden = hidden ? false : true;
    await h.session.resume({ conversationId: 'session-1' });
    assert.equal(h.page.byId('modify-key-needed').hidden, hidden);
    assert.equal(h.page.byId('modify-workspace').hidden, hidden);
    h.dispose();
  }
});

test('a missing key is said once however often a send is refused', async () => {
  let keyed = false;
  const h = await harness({ responses: { create: () => keyed
    ? json(201, { id: 'session-1' })
    : json(412, { error: 'Add an API key to use the agent.' }) } });
  const lines = () => h.page.byId('messages').children.map(node => node.textContent);

  for (const text of ['Change the heading', 'Change the heading']) {
    assert.equal((await h.session.submit(draft(text))).announced, true);
  }
  assert.deepEqual(lines(), ['Add an API key to use the agent.']);

  keyed = true;
  assert.equal((await h.session.submit(draft('Change the heading'))).kind, 'accepted');
  assert.ok(!lines().includes('Add an API key to use the agent.'), 'no longer true, so no longer said');
  h.dispose();
});

test('a change held by a missing key does not repeat the reason in its row', async () => {
  const create = deferred();
  const h = await harness({ responses: { create: () => create.promise } });
  const first = h.session.submit(draft('Change the heading'));
  assert.equal((await h.session.submit(draft('And the footer'))).kind, 'queued');
  create.resolve(json(412, { error: 'Add an API key to use the agent.' }));
  await first;
  const status = () => h.page.byId('modify-queue-status').textContent;
  assert.ok(status() && !status().includes('API key'), 'held, in words of its own');

  await h.page.byId('modify-queue-send').click();
  await h.settle();
  assert.ok(status() && !status().includes('API key'), 'and again after a second refusal');
  h.dispose();
});

test('closing the page releases the session and stops reconnecting', async () => {
  const h = await harness();
  await h.session.prepare();
  await h.page.dispatchOnWindow('pagehide');
  assert.equal(h.api.calls.filter(call => call.method === 'DELETE').length, 1);
  h.dispose();
});

// --- private saved data (Exh-uf6a) ------------------------------------------

test('an unavailable preview is not shown as a successful check', async () => {
  const h = await harness();
  await h.session.submit(draft('check my preview'));
  h.echo('check my preview');
  h.emit({ type: 'tool_execution_start', toolCallId: 'read', toolName: 'get_diagnostics', args: {} });
  h.emit({ type: 'tool_execution_end', toolCallId: 'read', isError: false,
    result: { details: { jigsmith: 'diagnostics_unavailable' } } });
  assert.equal(h.messages().at(-1).textContent, 'Couldn’t reach the live preview');
  assert.equal(h.messages().at(-1).classList.contains('is-done'), false);
  h.dispose();
});

test('a repeated tool ID belongs to the new turn, including a Private refusal', async () => {
  const h = await harness();
  const start = { type: 'tool_execution_start', toolCallId: 'read', toolName: 'get_diagnostics', args: {} };
  for (const outcome of ['diagnostics_read', 'diagnostics_unavailable', 'state_private']) {
    await h.session.submit(draft(outcome));
    h.emit({ type: 'agent_start' });
    h.echo(outcome);
    h.emit(start);
    h.emit(start); // replayed within this turn
    h.emit({ ...start, type: 'tool_execution_end', isError: outcome === 'state_private',
      result: { details: { jigsmith: outcome } } });
    h.emit({ type: 'agent_settled', ok: true });
  }
  const rows = h.messages().filter(row => row.classList.contains('modify-message-tool'));
  assert.equal(rows.length, 3);
  assert.ok(rows[0].classList.contains('is-done'));
  assert.equal(rows[1].textContent, 'Couldn’t reach the live preview');
  assert.ok(rows[2].classList.contains('is-failed'));
  assert.ok(h.messages().some(row => row.textContent.includes('Private mode kept the agent from reading preview errors')));
  h.dispose();
});

test('only the page with a matching active turn answers a preview query, with privacy checked again after reading', async () => {
  const pending = deferred();
  const privacy = privacyStub(false);
  privacy.diagnosticsSince = at => !privacy.enabled && at === 0 ? 123 : null;
  const reads = [];
  const response = { channel: 'viewer', preview: { version: 7, events: [] } };
  const h = await harness({ privacy, readDiagnostics(since) {
    reads.push(since);
    return reads.length === 1 ? response : pending.promise;
  }, responses: {
    create: () => json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1',
      stream_id: 'stream-1', private_state: false, privacy_revision: 0 })
  } });
  const request = id => h.emit({ type: 'jigsmith_diagnostics_requested', request_id: id, privacy_revision: 0 });
  await h.session.submit(draft('debug'));
  request('early');
  assert.deepEqual(reads, []);
  h.echo('debug');
  request('active');
  await h.settle();
  assert.deepEqual(h.api.bodies('/diagnostics'), [{ request_id: 'active', preview: response.preview }]);
  assert.equal(h.api.posts('/diagnostics')[0].query, 'stream_id=stream-1');
  assert.equal(h.api.promptBodies()[0].preview, undefined);
  request('pending');
  await h.settle();
  h.emit({ type: 'jigsmith_privacy', private_state: true, privacy_revision: 1 });
  pending.resolve(response);
  request('private');
  await h.settle();
  h.emit({ type: 'agent_settled', ok: true });
  privacy.enabled = false;
  request('late');
  await h.settle();
  assert.deepEqual(reads, [123, 123]);
  assert.equal(h.api.posts('/diagnostics').length, 1);
  h.dispose();
});

test('a tab whose identical prompt was refused does not send its own preview', async () => {
  const privacy = privacyStub(false);
  privacy.diagnosticsSince = () => 0;
  const admission = deferred();
  let reads = 0;
  const h = await harness({ privacy, readDiagnostics() { reads++; }, responses: {
    create: () => json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1',
      stream_id: 'stream-1', private_state: false, privacy_revision: 0 }),
    prompt: () => admission.promise
  } });
  const send = h.session.submit(draft('same prompt'));
  await h.settle();
  h.echo('same prompt');
  h.emit({ type: 'jigsmith_diagnostics_requested', request_id: 'other-tab', privacy_revision: 0 });
  await h.settle();
  admission.resolve(json(409));
  await send;
  await h.settle();
  assert.equal(reads, 0);
  h.dispose();
});

// What modify-privacy.js gives the session: what the person means a message
// to run under, and the two ways it hears what the server holds the
// conversation to.
function privacyStub(intended) {
  const calls = [];
  const stub = {
    calls, intended, enabled: undefined, doubted: false,
    show(value, at) { return !stub.doubted && (stub.settle(value, at), true); },
    settle(value, at) { calls.push(['show', value, at]); stub.enabled = value; stub.doubted = false; },
    adopt(value, at) { calls.push(['adopt', value, at]); stub.doubted = false; },
    hold() { calls.push(['hold']); },
    release() { calls.push(['release']); },
    doubt() { calls.push(['doubt']); stub.doubted = true; }
  };
  return stub;
}

const privacyPuts = h => h.api.calls.filter(call => call.method === 'PUT' && call.path.endsWith('/privacy'));
const notices = h => h.messages().filter(node => node.classList?.contains('modify-message-notice')).map(node => node.textContent);

test('a press with no conversation starts one and changes that, and prompts cannot change the choice', async () => {
  const privacy = privacyStub();
  const h = await harness({ privacy, responses: {
    create: () => json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', private_state: false, privacy_revision: 0 }),
    privacy: call => json(200, { private_state: JSON.parse(call.body).private_state, privacy_revision: 1 })
  } });
  h.page.window.location.href = 'https://app.test/artifacts/art-1?modify=1';
  await h.session.setPrivate(true);
  assert.deepEqual(privacyPuts(h).map(call => [call.path, JSON.parse(call.body)]),
    [['/api/agent/sessions/session-1/privacy', { private_state: true }]]);
  assert.deepEqual(privacy.calls, [['show', false, 0], ['show', true, 1]], 'the toggle shows what the server reports');
  assert.equal(new URL(h.page.window.location.href).searchParams.get('saved_session'), 'session-1',
    'a conversation holding a choice is named by the address, so a reload comes back to it rather than closing it');

  await h.session.submit(draft('Tidy the layout'));
  assert.equal(h.api.calls.filter(call => call.method === 'POST' && call.path === '/api/agent/sessions').length, 1,
    'the send continues the conversation the press started');
  assert.equal('private_state' in h.api.promptBodies()[0], false);
  h.dispose();
});

test('a press and a send made together share one startup', async () => {
  const privacy = privacyStub();
  const h = await harness({ privacy, responses: {
    privacy: call => json(200, { private_state: JSON.parse(call.body).private_state, privacy_revision: 1 })
  } });
  const changing = h.session.setPrivate(true);
  const sending = h.session.submit(draft('Tidy the layout'));
  await changing;
  await sending;
  assert.equal(h.api.calls.filter(call => call.method === 'POST' && call.path === '/api/agent/sessions').length, 1);
  assert.ok(!privacy.calls.some(([kind]) => kind === 'adopt'),
    'the conversation the press started is the one it was for, so the press is not forgotten');
  h.dispose();
});

test('moving to another conversation forgets a lock change made for the last one', async () => {
  const privacy = privacyStub();
  const answer = deferred();
  const h = await harness({ privacy, responses: { privacy: () => answer.promise } });
  await h.session.submit(draft('Tidy the layout'));
  h.echo('Tidy the layout');
  h.emit({ type: 'agent_settled', ok: true });
  await h.settle();
  h.session.setPrivate(true);
  await h.settle();

  h.api.set('create', () => json(201, { id: 'session-2', artifact_id: 'art-1', sse_ticket: 'ticket-2',
    private_state: false, privacy_revision: 0 }));
  assert.equal((await h.session.resume({ conversationId: 'kept-1' })).kind, 'continued');
  assert.deepEqual(privacy.calls.at(-1), ['adopt', false, 0]);
  assert.equal((await h.session.submit(draft('Summarize my entries'))).kind, 'accepted',
    'its first message does not wait for a change meant for another conversation');
  answer.resolve(json(200, { private_state: true, privacy_revision: 1 }));
  await h.settle();
  assert.deepEqual(privacy.calls.at(-1), ['adopt', false, 0], 'nor does that change’s answer reach the toggle');
  h.dispose();
});

test('a prompt sent while a lock change is on its way waits for it, so its turn is held to it', async () => {
  const privacy = privacyStub();
  const answer = deferred();
  const h = await harness({ privacy, responses: { privacy: () => answer.promise } });
  await h.session.submit(draft('Tidy the layout'));
  h.echo('Tidy the layout');
  h.emit({ type: 'agent_settled', ok: true });
  await h.settle();

  const changing = h.session.setPrivate(true);
  await h.settle();
  const sending = h.session.submit(draft('Summarize my entries'));
  await h.settle();
  const order = () => h.api.calls.filter(call => call.path.endsWith('/prompt') || call.path.endsWith('/privacy')).map(call => call.method);
  assert.deepEqual(order(), ['POST', 'PUT'], 'the second prompt has not left');
  answer.resolve(json(200, { private_state: true, privacy_revision: 1 }));
  await changing;
  await sending;
  assert.deepEqual(order(), ['POST', 'PUT', 'POST']);
  h.dispose();
});

test('a change that gets no answer asks what holds, and says it is unknown only when that fails too', async () => {
  const privacy = privacyStub();
  const lost = () => Promise.reject(new TypeError('network'));
  const h = await harness({ privacy, responses: { privacy: lost,
    create: () => json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1' }) } });
  await h.session.submit(draft('Tidy the layout'));

  h.api.set('privacyReport', () => json(200, { private_state: true, privacy_revision: 2 }));
  await h.session.setPrivate(true);
  assert.deepEqual(privacy.calls.at(-1), ['show', true, 2], 'it landed after all');
  assert.equal(h.api.calls.filter(call => call.method === 'GET' && call.path.endsWith('/privacy'))[0].query,
    'stream_id=stream-1', 'asked of the same process');

  h.api.set('privacyReport', () => json(200, { private_state: true, privacy_revision: 2 }));
  await h.session.setPrivate(false);
  h.api.set('privacyReport', lost);
  await h.session.setPrivate(false);
  assert.deepEqual(notices(h), [
    'Private mode couldn’t be turned off. The Private button shows what the agent can use. Try again.',
    'Jigsmith couldn’t confirm whether private mode changed, so the agent may be able to use saved data. Press Private to turn it on.'
  ]);

  assert.deepEqual(privacy.calls.at(-1), ['doubt'], 'and the page stops claiming either setting');

  // A proxy's 504 may come after the change was made: unknown, not refused.
  h.api.set('privacy', () => json(504));
  h.api.set('privacyReport', () => json(200, { private_state: false, privacy_revision: 3 }));
  await h.session.setPrivate(false);
  assert.deepEqual(privacy.calls.at(-1), ['show', false, 3]);
  assert.equal(notices(h).length, 2, 'it landed, so nothing more is said');
  h.dispose();
});

test('in doubt, a late report asks the server again, and a refused retry is said', async () => {
  const privacy = privacyStub();
  const lost = () => Promise.reject(new TypeError('network'));
  const h = await harness({ privacy, responses: { privacy: lost, privacyReport: lost,
    create: () => json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
      private_state: true, privacy_revision: 1 }) } });
  await h.session.submit(draft('Tidy the layout'));
  await h.session.setPrivate(false);
  assert.equal(privacy.doubted, true);

  h.api.set('privacy', () => json(403));
  await h.session.setPrivate(true);
  assert.equal(notices(h).length, 2, 'the retry is not silent');
  assert.match(notices(h).at(-1), /^Jigsmith couldn’t confirm whether private mode changed/);
  assert.equal(privacy.doubted, true, 'a refusal says nothing about the earlier change');

  // The report left before the change landed; asked now, the server says off.
  h.api.set('privacyReport', () => json(200, { private_state: false, privacy_revision: 2 }));
  h.emit({ type: 'jigsmith_privacy', private_state: true, privacy_revision: 1 });
  await h.settle();
  assert.deepEqual(privacy.calls.at(-1), ['show', false, 2]);
  assert.ok(!privacy.calls.slice(privacy.calls.findIndex(([name]) => name === 'doubt'))
    .some(([name, value]) => name === 'show' && value === true), 'the old report was never shown');
  h.dispose();
});

test('leaving the page gives up an attachment that never answers, so a return is not held by it', async () => {
  const privacy = privacyStub();
  const h = await harness({ privacy });
  h.api.set('ticket', call => new Promise((_, reject) =>
    call.signal.addEventListener('abort', () => reject(new Error('aborted')))));
  const attaching = h.session.attachExisting('session-9');
  await h.settle();
  await h.page.dispatchOnWindow('pagehide', { persisted: true });
  assert.equal((await attaching).cancelled, true);
  assert.deepEqual(privacy.calls, [['hold'], ['release']]);
  h.dispose();
});

test('a privacy change still on its way when the page closes leaves no timer behind', async () => {
  const privacy = privacyStub();
  const h = await harness({ privacy, responses: { privacy: () => new Promise(() => {}) } });
  await h.session.submit(draft('Tidy the layout'));
  const before = h.ticks.pending();
  h.session.setPrivate(true);
  await h.settle();
  assert.equal(h.ticks.pending(), before + 1, 'the change is timed');
  h.dispose();
  assert.equal(h.ticks.pending(), before);
});

test('a conversation the native app now runs is no longer this page’s, and it stops reconnecting', async () => {
  const h = await harness();
  await h.session.submit(draft('Tidy the layout'));
  h.echo('Tidy the layout');
  h.emit({ type: 'agent_settled', ok: true });
  await h.settle();
  h.api.set('ticket', () => json(409, { error: 'This conversation is active on another device.' }));
  h.stream().fail();
  await h.ticks.advance(1000);
  await h.settle();
  const asked = h.api.tickets().length;
  assert.equal(h.lastRun().sessionId, null);
  assert.ok(h.messages().some(node => node.textContent === 'This agent session ended. Your next message starts a new one.'));
  await h.ticks.advance(60000);
  await h.settle();
  assert.equal(h.api.tickets().length, asked, 'no more reconnects');
  h.dispose();
});

test('a press keeps its conversation from the moment it is asked for, whatever becomes of the answer', async () => {
  const privacy = privacyStub();
  const answer = deferred();
  const h = await harness({ privacy, responses: {
    create: () => json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
      private_state: false, privacy_revision: 0 }),
    privacy: () => answer.promise,
    privacyReport: () => json(504)
  } });
  h.page.window.location.href = 'https://app.test/artifacts/art-1?modify=1';
  const changing = h.session.setPrivate(true);
  await h.settle();
  assert.equal(new URL(h.page.window.location.href).searchParams.get('saved_session'), 'session-1',
    'the change may land before its answer comes back, so a reload comes back to the conversation');

  h.emit({ type: 'jigsmith_privacy', private_state: true, privacy_revision: 1 });
  answer.resolve(json(504));
  await changing;
  assert.deepEqual(notices(h), [], 'the stream confirmed the change, so nothing is said though both requests failed');
  assert.equal(new URL(h.page.window.location.href).searchParams.get('saved_session'), 'session-1');
  await h.page.dispatchOnWindow('pagehide', { persisted: false });
  assert.deepEqual(h.api.deletes(), [], 'leaving does not close the conversation, and the choice with it');
  h.dispose();
});

test('a prepared conversation shows what it will be held to before anything is sent', async () => {
  const privacy = privacyStub();
  const h = await harness({ privacy, responses: {
    create: () => json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', private_state: false, privacy_revision: 0 })
  } });
  assert.equal(await h.session.prepare(), true);
  assert.deepEqual(privacy.calls, [['show', false, 0]], 'a default changed since the page was drawn reaches the toggle');
  h.dispose();
});

test('a privacy change that does not land leaves the toggle as it was and says so', async () => {
  const privacy = privacyStub();
  const h = await harness({ privacy, responses: { privacy: () => json(404) } });
  await h.session.submit(draft('Tidy the layout'));
  await h.session.setPrivate(true);
  await h.session.setPrivate(false);
  assert.deepEqual(notices(h), [
    'Private mode couldn’t be turned on. The Private button shows what the agent can use. Try again.',
    'Private mode couldn’t be turned off. The Private button shows what the agent can use. Try again.'
  ]);
  assert.deepEqual(privacy.calls.filter(([kind]) => kind === 'show'), [['show', undefined, undefined]],
    'nothing unconfirmed is shown: only what the conversation reported when it started');
  h.dispose();
});

test('a watching page follows the conversation’s privacy, may protect it, and lets go when it ends', async () => {
  const privacy = privacyStub();
  const h = await harness({ privacy, responses: {
    privacy: call => json(200, { private_state: JSON.parse(call.body).private_state, privacy_revision: 5 })
  } });
  h.api.set('ticket', () => json(201, { sse_ticket: 'ticket-live', private_state: true, privacy_revision: 3 }));
  await h.session.attachExisting('session-9');
  assert.deepEqual(privacy.calls, [['hold'], ['adopt', true, 3], ['release']],
    'the toggle claims nothing until it hears what that conversation is held to');

  h.emit({ type: 'jigsmith_privacy', private_state: false, privacy_revision: 4 });
  assert.deepEqual(privacy.calls.at(-1), ['show', false, 4], 'a change from another tab reaches this one');

  await h.session.setPrivate(true);
  assert.deepEqual(privacyPuts(h).map(call => call.path), ['/api/agent/sessions/session-9/privacy'],
    'privacy only ever protects, so any page watching may change it');
  assert.deepEqual(privacy.calls.at(-1), ['show', true, 5]);

  h.emit({ type: 'jigsmith_session_closed' });
  await h.settle();
  assert.deepEqual(privacy.calls.at(-1), ['adopt', undefined, undefined], 'no conversation: the artifact’s default again');
  h.dispose();
});

test('a send whose startup began first still waits for a press made meanwhile', async () => {
  const privacy = privacyStub();
  const started = deferred();
  const h = await harness({ privacy, responses: {
    create: () => started.promise,
    privacy: call => json(200, { private_state: JSON.parse(call.body).private_state, privacy_revision: 1 })
  } });
  const sending = h.session.submit(draft('Summarize my entries'));
  await h.settle();
  const changing = h.session.setPrivate(true);
  started.resolve(json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
    private_state: false, privacy_revision: 0 }));
  await changing;
  await sending;
  const order = h.api.calls.filter(call => call.path.endsWith('/prompt') || call.path.endsWith('/privacy'));
  assert.deepEqual(order.map(call => call.method), ['PUT', 'POST'], 'the press lands before the prompt leaves');
  assert.equal(new URLSearchParams(order[0].query).get('stream_id'), 'stream-1', 'the change names the process it is for');
  h.dispose();
});

test('a prompt names what the toggle meant, and one the server refuses for it is kept', async () => {
  const privacy = privacyStub(true);
  const h = await harness({ privacy, responses: {
    prompt: () => json(409, { code: 'privacy_changed', error: 'Private mode changed.', private_state: false, privacy_revision: 3 })
  } });
  const result = await h.session.submit(draft('Summarize my entries'));
  assert.equal(h.api.promptBodies()[0].expect_private_state, true, 'sent meaning private');
  assert.equal(result.kind, 'rejected');
  assert.equal(result.message,
    'This message wasn’t sent, because private mode changed or didn’t switch as shown when you sent it. Check the Private button and send it again.');
  assert.deepEqual(privacy.calls.at(-1), ['show', false, 3], 'the toggle shows what the conversation is held to');
  assert.equal(h.lastRun().phase, 'idle');
  h.dispose();
});

test('a queued request keeps what the toggle meant when it was sent', async () => {
  const privacy = privacyStub(false);
  const h = await harness({ privacy });
  await h.session.submit(draft('Tidy the layout'));
  privacy.intended = true;
  assert.equal((await h.session.submit(draft('Summarize my entries'))).kind, 'queued');
  privacy.intended = false;
  h.echo('Tidy the layout');
  h.emit({ type: 'agent_settled', ok: true });
  await h.settle();
  assert.deepEqual(h.api.promptBodies().map(body => body.expect_private_state), [false, true]);
  h.dispose();
});

test('Stop pressed while the conversation starts, or while a lock change settles, keeps the request', async () => {
  const privacy = privacyStub();
  const started = deferred();
  const answer = deferred();
  const h = await harness({ privacy, responses: { create: () => started.promise, privacy: () => answer.promise } });
  const starting = h.session.submit(draft('Tidy the layout'));
  await h.settle();
  await h.page.byId('modify-stop').click();
  started.resolve(json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1' }));
  const first = await starting;
  assert.equal(first.kind, 'rejected');
  assert.equal(first.message, 'You stopped this change.');
  assert.equal(h.api.prompts().length, 0, 'nothing left');
  assert.equal(h.api.posts('/abort').length, 0, 'and there was nothing to abort');

  const changing = h.session.setPrivate(true);
  const waiting = h.session.submit(draft('Summarize my entries'));
  await h.settle();
  await h.page.byId('modify-stop').click();
  await h.settle();
  answer.resolve(json(200, { private_state: true, privacy_revision: 1 }));
  await changing;
  const second = await waiting;
  assert.equal(second.message, 'You stopped this change.');
  assert.equal(h.api.prompts().length, 0);
  h.dispose();
});

test('the line that opens a stream says what the conversation is held to', async () => {
  const privacy = privacyStub();
  const h = await harness({ privacy });
  await h.session.submit(draft('Tidy the layout'));
  h.emit({ type: 'jigsmith_privacy', private_state: true, privacy_revision: 2 });
  assert.deepEqual(privacy.calls.at(-1), ['show', true, 2]);
  h.stream().deliver({ type: 'jigsmith_privacy', private_state: false, privacy_revision: 3 }, { id: 4 });
  assert.deepEqual(privacy.calls.at(-1), ['show', false, 3], 'and a change on the stream, which has an id');
  h.dispose();
});

test('a private refusal reads as the person’s choice, never as the model’s instruction', async () => {
  const h = await harness();
  await h.session.submit(draft('Summarize my entries'));
  h.echo('Summarize my entries');
  h.emit({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'get_state', args: {} });
  h.emit({ type: 'tool_execution_end', toolCallId: 'call-1', isError: true, result: {
    content: [{ type: 'text', text: 'The owner keeps this artifact’s saved data private from agents. Do not retry.' }],
    details: { jigsmith: 'state_private' }
  } });
  const kinds = h.messages().map(node => ['tool', 'notice', 'error'].find(kind => node.classList?.contains('modify-message-' + kind)));
  assert.deepEqual(kinds.filter(Boolean), ['tool', 'notice']);
  assert.equal(h.messages().at(-1).textContent, 'Blocked: the agent tried to use saved data while it’s private.');
  assert.ok(!h.messages().some(node => /Do not retry/.test(node.textContent || '')));
  h.dispose();
});

// --- watching a conversation another tab is running (Exh-xj41) -------------

// attachExisting is the Activity live link: the detail page has already
// validated the session against this owner and artifact, so all that is left is
// a ticket. No session is created, nothing is prompted, nothing is deleted.
test('attaching to a live conversation spends one ticket and creates nothing', async () => {
  const h = await harness();
  h.api.set('ticket', () => json(201, { sse_ticket: 'ticket-live' }));

  assert.deepEqual({ ...await h.session.attachExisting('session-9') }, { kind: 'attached' });

  assert.deepEqual(h.api.tickets().map(call => call.path), ['/api/agent/sessions/session-9/ticket']);
  assert.deepEqual(h.api.creates(), [], 'a live attach never starts a session');
  assert.equal(h.stream().path, '/api/agent/sessions/session-9/events');
  assert.equal(h.stream().ticket, 'ticket-live');
  assert.equal(h.lastRun().observing, true);
  assert.equal(h.lastRun().sessionId, 'session-9');

  // The retained backlog is the transcript: replaying it is how this tab shows
  // a run that began before it arrived.
  h.echo('An earlier request', 5);
  h.emit({ type: 'agent_start' });
  await h.settle();
  assert.equal(h.lastRun().phase, 'working', 'a replayed start says the run is still going');
  h.emit({ type: 'agent_settled' });
  await h.settle();

  const bubbles = h.messages().filter(node => node.classList?.contains('modify-message-user'));
  assert.equal(bubbles.length, 1);
  assert.equal(bubbles[0].textContent, 'An earlier request');
  assert.equal(h.lastRun().phase, 'idle');

  // Read-only: no prompt, no queue, no Stop.
  const refused = await h.session.submit(draft('Change it'));
  assert.equal(refused.kind, 'rejected');
  assert.equal(h.api.prompts().length, 0);
  assert.equal(h.queueRow.hidden(), true, 'a watched run has no queue of its own');
  assert.equal(h.stopHidden(), true, 'Stop belongs to whoever is running the turn');

  h.dispose();
  assert.deepEqual(h.api.deletes(), [], 'leaving a watched run never closes it');
});

test('attaching to a conversation that has gone reports it as missing', async () => {
  const h = await harness({ responses: { ticket: () => json(404, { error: 'session not found' }) } });

  assert.deepEqual({ ...await h.session.attachExisting('expired') }, { kind: 'missing' });
  assert.equal(h.streams.sources.length, 0, 'nothing to watch means no stream');
  assert.deepEqual(h.api.deletes(), []);
  h.dispose();
});

test('a ticket the server refuses leaves the page as it was', async () => {
  const h = await harness({ responses: { ticket: () => json(503, { error: 'agent support is not enabled' }) } });

  const result = await h.session.attachExisting('session-9');

  assert.equal(result.kind, 'rejected');
  assert.equal(h.streams.sources.length, 0);
  assert.equal(h.lastRun().sessionId, null);
  h.dispose();
});

test('a page already in a conversation does not attach to another', async () => {
  const h = await harness();
  await h.session.submit(draft('First change'));

  const refused = await h.session.attachExisting('session-9');

  assert.equal(refused.kind, 'rejected');
  assert.deepEqual(h.api.tickets(), [], 'the refusal came before any request');
  h.dispose();
});

test('a watched stream that stops coming back ends the observation and keeps the conversation', async () => {
  const h = await harness();
  h.api.set('ticket', () => json(201, { sse_ticket: 'ticket-live' }));
  await h.session.attachExisting('session-9');

  // Every reconnect after the first failure: the session is gone.
  h.api.set('ticket', () => json(404, { error: 'gone' }));
  h.stream().fail();
  await h.ticks.advance(1000);
  await h.settle();

  assert.deepEqual(h.observerEnds, ['session-9'], 'the shell is told once, with the id it can read');
  assert.equal(h.savedButton().hidden, false, 'and offered the kept conversation');
  assert.equal(h.lastRun().observing, false);
  assert.equal(h.lastRun().sessionId, null);
  assert.deepEqual(h.api.deletes(), [], 'a watched session is never deleted here');
  assert.equal(h.externalChanges.length, 1, 'fallback checks for a version change in the events we missed');
  h.dispose();
});

test('a reconnect keeps watching the same run instead of taking it over', async () => {
  const h = await harness();
  h.api.set('ticket', () => json(201, { sse_ticket: 'ticket-live' }));
  await h.session.attachExisting('session-9');

  h.stream().fail();
  await h.ticks.advance(1000);
  await h.settle();

  assert.equal(h.streams.sources.length, 2, 'a fresh ticket reconnects the stream');
  h.echo('A replay after the gap', 9);
  h.emit({ type: 'agent_settled' });
  await h.settle();
  assert.equal(h.lastRun().observing, true, 'a gap does not make this page the owner');
  assert.equal(h.api.prompts().length, 0);
  h.dispose();
});

// The retained backlog is the whole of what a watching tab shows, so a reconnect
// replays every turn it already drew. The transcript is rebuilt from that replay
// rather than added to — otherwise every bubble and every notice appears twice
// (Exh-xj41).
const watchedReply = {
  type: 'message_update',
  assistantMessageEvent: { type: 'text_delta', delta: 'Editing' },
  jigsmithMessageHTML: '<div><p>Editing</p></div>'
};

test('a watching page attaches after the server’s prefix and resumes after its cursor (Exh-j8wc)', async () => {
  const h = await harness();
  h.api.set('ticket', () => json(201, { sse_ticket: 'ticket-live', stream_id: 'stream-9',
    transcript_since: 4, transcript_html: '<div class="msg user">Settled earlier</div>' }));
  await h.session.attachExisting('session-9');

  assert.equal(h.api.tickets()[0].query, '', 'the first ticket asks for the baseline');
  const query = () => new URLSearchParams(h.stream().query);
  assert.equal(query().get('since'), '4', 'the stream resumes after the prefix');
  assert.equal(query().get('stream_id'), 'stream-9');
  assert.equal(query().get('attach'), '1', 'the installed prefix may still be replaced');
  assert.equal(h.swaps.at(-1)?.text, '<div class="msg user">Settled earlier</div>');

  h.stream().deliver({ type: 'message_end',
    message: { role: 'user', content: [{ type: 'text', text: 'An earlier request' }], timestamp: 9 } }, { id: 5 });
  h.stream().deliver(watchedReply, { id: 6 });
  h.stream().deliver({ type: 'jigsmith_artifact_saved', artifactId: 'art-1', action: 'updated' }, { id: 7 });
  await h.settle();

  const of = kind => h.page.byId('messages').children.filter(node => node.classList?.contains('modify-message-' + kind));
  const notices = () => of('notice').map(node => node.textContent);
  assert.equal(of('user').length, 1);
  assert.equal(of('assistant').length, 1);
  assert.deepEqual(notices(), [
    'This conversation is running in another tab. You can answer Jigsmith’s questions here.',
    'Saved a change to the artifact.'
  ]);

  h.stream().fail();
  await h.ticks.advance(1000);
  await h.settle();
  const ticket = new URLSearchParams(h.api.tickets().at(-1).query);
  assert.equal(ticket.get('since'), '7', 'the reconnect ticket names the cursor, so no baseline is sent');
  assert.equal(query().get('since'), '7');
  assert.equal(query().get('attach'), null, 'an applied event confirmed the prefix');

  // Anything at or before the cursor is not drawn again.
  h.stream().deliver({ type: 'jigsmith_artifact_saved', artifactId: 'art-1', action: 'updated' }, { id: 7 });
  h.stream().deliver({ type: 'jigsmith_widget_saved', artifactId: 'art-1' }, { id: 8 });
  await h.settle();
  assert.equal(of('user').length, 1, 'the prompt is still one bubble');
  assert.equal(of('assistant').length, 1, 'and the reply is one reply');
  assert.equal(notices().filter(text => text === 'Saved a change to the artifact.').length, 1,
    'a record at the cursor is not a second copy');
  assert.ok(notices().includes('Saved the glance.'), 'what came after the cursor is applied');
  h.dispose();
});

test('a stale prefix is replaced by the stream’s attachment, keeping what the page added', async () => {
  const h = await harness();
  h.api.set('ticket', () => json(201, { sse_ticket: 'ticket-live', stream_id: 'stream-9',
    transcript_since: 4, transcript_html: '<div>old</div>' }));
  await h.session.attachExisting('session-9');
  const installed = h.swaps.length;
  h.stream().deliver(JSON.stringify('<div>settled</div>'), { id: 12, type: 'jigsmith_attachment' });
  await h.settle();
  assert.equal(h.swaps.length, installed + 1);
  assert.equal(h.swaps.at(-1).text, '<div>settled</div>');
  assert.equal(h.swaps.at(-1).swap, 'afterbegin settle:0');
  // Once replaced the prefix is spoken for: a second attachment is ignored.
  h.stream().deliver(JSON.stringify('<div>again</div>'), { id: 13, type: 'jigsmith_attachment' });
  await h.settle();
  assert.equal(h.swaps.length, installed + 1);
  h.dispose();
});

test('a retention gap drops the partial block and no longer vouches for the run', async () => {
  const h = await harness();
  await h.session.submit(draft('Make the header blue'));
  await h.settle();
  h.echo('Make the header blue');
  h.emit(watchedReply);
  await h.settle();
  const of = kind => h.page.byId('messages').children.filter(node => node.classList?.contains('modify-message-' + kind));
  assert.equal(of('assistant').length, 1);
  h.stream().deliver({ type: 'jigsmith_stream_gap' }, { id: 20 });
  await h.settle();
  assert.equal(of('assistant').length, 0, 'the partial reply goes; the suffix may repeat it whole');
  assert.ok(of('notice').some(node => node.textContent === 'Some earlier updates were missed.'));
  h.stream().deliver({ type: 'agent_settled' }, { id: 21 });
  await h.settle();
  assert.equal(h.finished.length, 1, 'the run still settles');
  assert.equal(h.finished[0].complete, false, 'but it is not attributed for Undo');
  h.dispose();
});

test('the agent’s question is answerable while watching, through the question endpoint', async () => {
  const h = await harness();
  h.api.set('ticket', () => json(201, { sse_ticket: 'ticket-live' }));
  await h.session.attachExisting('session-9');

  h.questionCards.set('agent-interaction-q1', { querySelector: () => ({}) });
  h.emit({ type: 'jigsmith_interaction', kind: 'questions', blocking: true, requestId: 'q1', pending: true });
  await h.settle();

  assert.equal(h.lastRun().phase, 'asking', 'the panel says an answer is needed');
  assert.equal(h.lastRun().observing, true);
  assert.equal(h.ready.length, 1, 'and the question is mounted and focused like any other');

  const asked = [];
  h.page.document.addEventListener('jigsmith:question-message', event => {
    asked.push(event.detail);
    event.detail.response = Promise.resolve(true);
  });
  const answer = await h.session.submit(draft('Use the second option'));

  assert.equal(answer.kind, 'accepted');
  assert.equal(asked.length, 1);
  assert.equal(asked[0].sessionId, 'session-9');
  assert.equal(asked[0].requestId, 'q1');
  assert.equal(h.api.prompts().length, 0, 'an answer to a question is not a prompt');

  // A change request is still not this page's to send.
  const mark = { id: 'm1', number: 1, generation: 1, versionSeq: 7, gesture: 'arrow',
    rect: { x: 0, y: 0, width: 10, height: 10 }, elements: [], detached: false, note: '' };
  h.emit({ type: 'jigsmith_interaction', kind: 'questions', blocking: true, requestId: 'q2', pending: true });
  await h.settle();
  const attached = await h.session.submit({ ...draft('Show the meetings'), connectionId: 'calendar' });
  assert.equal(attached.kind, 'rejected');
  const refused = await h.session.submit(draft('Rename it', [mark]));
  assert.equal(refused.kind, 'rejected');
  assert.equal(asked.length, 1);
  h.dispose();
});

test('an observed save refreshes the notices at once and the frame at the settle', async () => {
  const h = await harness();
  const saved = [];
  const requested = [];
  h.page.document.body.addEventListener('jigsmith:artifact-saved', event => saved.push(event.detail));
  h.page.document.body.addEventListener('jigsmith:connection-requested', event => requested.push(event.detail));
  h.api.set('ticket', () => json(201, { sse_ticket: 'ticket-live' }));
  await h.session.attachExisting('session-9');

  h.emit({ type: 'agent_start' });
  h.emit({ type: 'jigsmith_artifact_saved', artifactId: 'art-1', action: 'updated' });
  h.emit({ type: 'jigsmith_connection_requested', artifactId: 'other', requestId: 'foreign' });
  h.emit({ type: 'jigsmith_connection_requested', artifactId: 'art-1', provider: 'basic', requestId: 'mine' });
  const slot = h.page.byId('agent-connection-requests');
  const revealed = [];
  slot.querySelectorAll = () => ['foreign', 'mine'].map(id => ({
    dataset: { connectionRequest: id }, scrollIntoView: () => revealed.push(id)
  }));
  await slot.dispatchEvent({ type: 'htmx:after:swap' });
  await slot.dispatchEvent({ type: 'htmx:after:swap' });
  assert.deepEqual(revealed, ['mine'], 'only the newly requested suggestion is brought into view');

  // Spread, because these objects were built in the page's realm.
  assert.deepEqual(saved.map(detail => ({ ...detail })), [{ artifactId: 'art-1' }],
    'the notices are scoped to this artifact');
  assert.deepEqual(requested.map(detail => ({ ...detail })), [{ artifactId: 'art-1' }]);
  assert.deepEqual(h.externalChanges, [], 'a save mid-turn does not reload the frame under the run');

  h.emit({ type: 'agent_settled' });
  await h.settle();

  assert.equal(h.externalChanges.length, 1, 'the saved change is caught up at the settle');
  assert.deepEqual(h.finished, [], 'an observed save is not a turn this page sent');
  h.dispose();
});

test('View saved conversation stops watching and names the session once', async () => {
  const h = await harness();
  h.api.set('ticket', () => json(201, { sse_ticket: 'ticket-live' }));
  await h.session.attachExisting('session-9');

  await h.savedButton().click();
  await h.settle();

  assert.deepEqual(h.observerEnds, ['session-9']);
  assert.equal(h.stream().closed, true, 'the watcher lets go of the stream');
  assert.equal(h.savedButton().hidden, true);
  assert.deepEqual(h.api.deletes(), []);
  h.dispose();
});

test('View saved conversation still reaches the shell after the stream already ended', async () => {
  const h = await harness();
  h.api.set('ticket', () => json(201, { sse_ticket: 'ticket-live' }));
  await h.session.attachExisting('session-9');
  h.api.set('ticket', () => json(404, { error: 'gone' }));
  h.stream().fail();
  await h.ticks.advance(1000);
  await h.settle();
  assert.deepEqual(h.observerEnds, ['session-9'], 'the end was reported once');

  // The button is the person's own instruction to read what was kept, so it is
  // a fresh answer to the shell even though the end was already announced.
  await h.savedButton().click();
  await h.settle();

  assert.deepEqual(h.observerEnds, ['session-9', 'session-9']);
  assert.deepEqual(h.api.deletes(), []);
  h.dispose();
});

// --- continuing a kept conversation (Exh-xj41) -----------------------------

function reviewStorage() {
  const values = new Map();
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
    saved: () => JSON.parse(values.get('exhibit:connection-return') ?? null)
  };
}

async function reviewConnection(h, text, confirm = () => true) {
  h.page.byId('modify-request').value = text;
  h.page.window.confirm = confirm;
  const row = { dataset: { provider: 'bearer', connectionRequest: 'request-events' } };
  const link = {
    href: 'https://app.test/connections?artifact=art-1&request=request-events&connection=events#connection-access',
    closest: selector => selector === 'a' ? link : row
  };
  let prevented = false;
  await h.page.byId('agent-connection-requests').dispatchEvent({
    type: 'click', target: link, preventDefault() { prevented = true; }
  });
  return { url: new URL(link.href), prevented };
}

async function enterReview(sessionStorage, historyState) {
  const h = await harness({ sessionStorage, historyState });
  h.page.window.location.href = 'https://app.test/artifacts/art-1';
  await h.session.resume({ conversationId: 'original', historyMessages: historyBox(['Earlier']) });
  const visit = await reviewConnection(h, 'Include the team');
  return { h, visit };
}

test('only the selected review can return to the conversation, even if another site uses the same sign-in method', async () => {
  const sessionStorage = reviewStorage();
  const { h, visit } = await enterReview(sessionStorage);
  const saved = sessionStorage.saved();
  assert.equal(visit.prevented, false);
  assert.match(saved.handoff, /^[0-9a-f-]{36}$/);
  assert.equal(visit.url.searchParams.get('handoff'), saved.handoff);
  assert.equal(visit.url.hash, '#connection-access');
  assert.equal(visit.url.searchParams.get('connection'), 'events');
  assert.doesNotMatch(visit.url.href, /Include|session-1/);
  const destination = loadPageScript([], { sessionStorage });
  const { connectionChatFor } = await destination.loadModule(fileURLToPath(new URL('./connection-return.js', import.meta.url)));
  assert.equal(connectionChatFor('art-1', 'bearer', saved.handoff), 'session-1');
  assert.equal(connectionChatFor('art-1', 'bearer', 'different-review'), null);
  assert.equal(connectionChatFor('art-1', 'bearer', ''), null);
  assert.equal(connectionChatFor('art-2', 'bearer', saved.handoff), null);
  assert.equal(connectionChatFor('art-1', 'github', saved.handoff), null);
  h.dispose();
});

test('leaving for review warns before losing an attached app, even when the question UI hides the pill', async () => {
  const sessionStorage = reviewStorage();
  const h = await harness({ sessionStorage, hasConnection: () => true });
  h.page.window.location.href = 'https://app.test/artifacts/art-1';
  await h.session.resume({ conversationId: 'original' });
  const declined = await reviewConnection(h, 'Include the team', message => {
    assert.match(message, /attachment/);
    assert.doesNotMatch(message, /queued|marks/);
    return false;
  });
  assert.ok(declined.prevented);
  assert.equal(sessionStorage.saved(), null);
  const accepted = await reviewConnection(h, 'Include the team');
  assert.equal(accepted.prevented, false);
  assert.equal(sessionStorage.saved().draft, 'Include the team');
  h.dispose();
});


test('leaving for review warns about explicit draft files, including a file-only draft', async () => {
  const sessionStorage = reviewStorage();
  const messages = [];
  const h = await harness({ sessionStorage, hasDraftAttachments: () => true });
  h.page.window.location.href = 'https://app.test/artifacts/art-1';
  await h.session.resume({ conversationId: 'original' });
  const declined = await reviewConnection(h, '', message => {
    messages.push(message);
    return false;
  });
  assert.ok(declined.prevented);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /attached files/);
  assert.doesNotMatch(messages[0], /queued|marks/);
  assert.equal(sessionStorage.saved(), null);
  const accepted = await reviewConnection(h, '', () => true);
  assert.equal(accepted.prevented, false);
  h.dispose();

  const cleanStorage = reviewStorage();
  const calls = [];
  const g = await harness({ sessionStorage: cleanStorage, hasDraftAttachments: () => false });
  g.page.window.location.href = 'https://app.test/artifacts/art-1';
  await g.session.resume({ conversationId: 'original' });
  const clean = await reviewConnection(g, '', message => {
    calls.push(message);
    return true;
  });
  assert.equal(clean.prevented, false);
  assert.deepEqual(calls, [], 'automatic active follow-ups do not trigger a draft-file warning');
  assert.ok(cleanStorage.saved());
  g.dispose();
});

test('review cannot put an observed conversation’s draft into the previous one', async () => {
  const sessionStorage = reviewStorage();
  const h = await harness({ sessionStorage });
  h.page.window.location.href = 'https://app.test/artifacts/art-1';
  await h.session.resume({ conversationId: 'original' });
  assert.match(h.page.window.location.href, /saved_session=session-1/);
  h.api.set('create', () => json(200, { id: 'session-2', sse_ticket: 'ticket-new', running: true }));
  assert.equal((await h.session.resume({ conversationId: 'session-2' })).kind, 'observing');
  assert.doesNotMatch(h.page.window.location.href, /saved_session=session-1/);
  assert.ok((await reviewConnection(h, 'Reply to the second chat', () => false)).prevented);
  assert.equal(sessionStorage.saved(), null);
  h.dispose();
});

test('Back without a cached document restores the original reply once and preserves other history state', async () => {
  const sessionStorage = reviewStorage();
  const { h: original } = await enterReview(sessionStorage, { gallery: 'favorites' });
  const { href } = original.page.window.location;
  const { state } = original.page.window.history;
  assert.doesNotMatch(href, /handoff=|Include/);
  assert.equal(state.connectionReview, sessionStorage.saved().handoff);
  assert.equal(state.gallery, 'favorites');
  await original.page.dispatchOnWindow('pagehide', { persisted: false });

  const back = await harness({ sessionStorage, historyState: state });
  back.page.window.location.href = href;
  await back.session.attachExisting('session-1', { reloaded: true });
  assert.equal(back.restored[0]?.text, 'Include the team');
  assert.equal(back.page.window.history.state.gallery, 'favorites');
  assert.equal(back.page.window.history.state.connectionReview, undefined);
  assert.equal(back.page.window.location.href, href);
  assert.equal(sessionStorage.saved(), null);

  // Even the original entry's now-stale marker cannot replay a spent draft.
  const again = await harness({ sessionStorage, historyState: state });
  again.page.window.location.href = href;
  await again.session.attachExisting('session-1', { reloaded: true });
  assert.equal(again.restored.length, 0);
  assert.equal(again.page.window.history.state.connectionReview, undefined);
  original.dispose();
  back.dispose();
  again.dispose();
});

test('a cached review page keeps its own reply and consumes only its own saved copy', async () => {
  for (const superseded of [false, true]) {
    const sessionStorage = reviewStorage();
    const { h } = await enterReview(sessionStorage);
    const saved = sessionStorage.saved();
    assert.ok(saved.handoff);
    await h.page.dispatchOnWindow('pagehide', { persisted: true });
    if (superseded) sessionStorage.setItem('exhibit:connection-return', JSON.stringify({ ...saved, handoff: 'other' }));
    await h.page.dispatchOnWindow('pageshow', { persisted: true });
    assert.equal(h.page.byId('modify-request').value, saved.draft);
    assert.equal(h.page.window.history.state?.connectionReview, undefined);
    assert.equal(sessionStorage.saved()?.handoff, superseded ? 'other' : undefined);
    h.dispose();
  }
});

test('returning through History restores only the matching review and never sends the reply', async () => {
  for (const [handoff, id, restored] of [['other', 'session-1', false], ['match', 'other', false], ['match', 'session-1', true]]) {
    const sessionStorage = reviewStorage();
    const { h: original } = await enterReview(sessionStorage);
    const saved = sessionStorage.saved();
    original.dispose();
    const h = await harness({ sessionStorage });
    const token = handoff === 'match' ? saved.handoff : handoff;
    h.page.window.location.href = 'https://app.test/artifacts/art-1?conversation=session-1&handoff=' + token;
    const result = await h.session.resume({ conversationId: id, historyMessages: historyBox(['Earlier']) });
    assert.equal(result.kind, 'continued');
    assert.equal(h.restored[0]?.text, restored ? saved.draft : undefined);
    assert.equal(!sessionStorage.saved(), restored);
    if (restored) assert.doesNotMatch(h.page.window.location.href, /handoff=/);
    assert.equal(h.api.prompts().length, 0);
    h.dispose();
  }
});

test('a refused reply restore stays recoverable while the person finishes a newer draft', async () => {
  const sessionStorage = reviewStorage();
  const { h: original } = await enterReview(sessionStorage);
  const saved = sessionStorage.saved();
  original.dispose();
  let busy = true;
  const h = await harness({ sessionStorage, restore: () => !busy });
  h.page.window.location.href = 'https://app.test/artifacts/art-1?saved_session=session-1&handoff=' + saved.handoff;
  await h.session.attachExisting('session-1', { reloaded: true });
  const banner = h.page.byId('modify-return-draft');
  assert.equal(banner.hidden, false);
  assert.equal(sessionStorage.saved().draft, 'Include the team');
  await h.page.byId('modify-return-restore').click();
  assert.equal(banner.hidden, false, 'a second refusal keeps the earlier reply');
  const attempts = h.restored.length;
  // The original link expires, but the open session can still recover its text.
  sessionStorage.setItem('exhibit:connection-return', JSON.stringify({ ...saved, time: 0 }));
  busy = false;
  await h.page.byId('modify-return-restore').click();
  assert.equal(h.restored.length, attempts + 1);
  assert.equal(h.restored.at(-1).text, saved.draft);
  assert.equal(banner.hidden, true);
  assert.equal(sessionStorage.saved(), null);
  assert.doesNotMatch(h.page.window.location.href, /handoff=/);
  assert.equal(h.api.prompts().length, 0);
  h.dispose();
});

test('continuing creates the resumed session, seeds History’s transcript and sends no prompt', async () => {
  const h = await harness();
  const changes = [];
  h.page.document.addEventListener('jigsmith:agent-session-changed', event => changes.push(event.detail));
  h.api.set('create', () => json(201, { id: 'session-2', artifact_id: 'art-1', sse_ticket: 'ticket-2' }));

  const result = await h.session.resume({
    conversationId: 'session-1',
    historyMessages: historyBox(['Earlier words', 'An earlier reply'])
  });

  assert.equal(result.kind, 'continued');
  assert.deepEqual(JSON.parse(h.api.creates()[0].body),
    { artifact_id: 'art-1', resume_session_id: 'session-1' });
  assert.deepEqual(h.api.prompts(), [], 'continuing sends no prompt');
  assert.deepEqual(h.api.restores(), [], 'and no restore when there is no version to go back to');
  assert.deepEqual(h.messages().map(node => node.textContent), ['Earlier words', 'An earlier reply']);
  assert.equal(h.stream().path, '/api/agent/sessions/session-2/events');
  assert.deepEqual(changes.map(detail => ({ ...detail })),
    [{ sessionId: 'session-2', previousSessionId: null }]);
  assert.equal(h.lastRun().observing, false, 'a continued conversation is this page’s to write');

  const sent = await h.session.submit(draft('The next change'));
  assert.equal(sent.kind, 'accepted');
  assert.deepEqual(h.api.prompts().map(call => call.path), ['/api/agent/sessions/session-2/prompt']);
  h.dispose();
});

// History's "Continue this conversation" sends rollbackTo: 0, which means no
// version to go back to; a restore of version 0 was posted once (Exh-xj41).
test('continuing without a rollback never restores, even when History says 0', async () => {
  const h = await harness();
  h.api.set('create', () => json(201, { id: 'session-2', artifact_id: 'art-1', sse_ticket: 'ticket-2' }));
  const result = await h.session.resume({
    conversationId: 'session-1', rollbackTo: 0, expectedHead: 3,
    historyMessages: historyBox(['Earlier words'])
  });
  assert.equal(result.kind, 'continued');
  assert.deepEqual(h.api.restores(), [], 'no restore');
  h.dispose();
});

test('a conversation another tab is already running opens as an observer', async () => {
  const h = await harness({ responses: { create: () => json(200, { id: 'session-1', sse_ticket: 'ticket-1' }) } });

  const result = await h.session.resume({ conversationId: 'session-1' });

  assert.equal(result.kind, 'observing');
  assert.match(result.message, /running in another tab/);
  assert.equal(h.lastRun().observing, true);
  assert.equal(h.lastRun().sessionId, 'session-1');
  assert.deepEqual(h.api.prompts(), []);
  h.dispose();
});

// One conversation in place of another (Exh-xj41). The page used to close its own
// chat when it moved on, and the page's own session is still its to close: a
// session left behind would sit until the idle reaper took it. What the page was
// only watching belongs to whoever is running it, and the candidate being
// continued may already be another tab's — neither is ever deleted.
test('continuing another conversation closes the session this page owned', async () => {
  const h = await harness();
  await h.session.submit(draft('First change'));
  h.echo('First change');
  h.emit({ type: 'agent_settled' });
  await h.settle();
  h.api.set('create', () => json(201, { id: 'session-2', sse_ticket: 'ticket-2' }));

  const result = await h.session.resume({
    conversationId: 'kept-1', historyMessages: historyBox(['Earlier words'])
  });

  assert.equal(result.kind, 'continued');
  assert.deepEqual(h.api.deletes().map(call => call.path), ['/api/agent/sessions/session-1'],
    'the page’s own finished conversation is closed as the page moves on');
  assert.equal(h.lastRun().sessionId, 'session-2');
  h.dispose();
});

test('watching another conversation closes the session this page owned, not the watched one', async () => {
  const h = await harness();
  await h.session.submit(draft('First change'));
  h.echo('First change');
  h.emit({ type: 'agent_settled' });
  await h.settle();
  h.api.set('create', () => json(200, { id: 'someone-else', sse_ticket: 'ticket-2' }));

  const result = await h.session.resume({ conversationId: 'kept-1' });

  assert.equal(result.kind, 'observing');
  assert.deepEqual(h.api.deletes().map(call => call.path), ['/api/agent/sessions/session-1']);
  h.dispose();
});

test('continuing from a watched conversation never deletes what it was watching', async () => {
  const h = await harness();
  h.api.set('ticket', () => json(201, { sse_ticket: 'ticket-live' }));
  await h.session.attachExisting('session-9');
  h.api.set('create', () => json(201, { id: 'session-2', sse_ticket: 'ticket-2' }));

  const result = await h.session.resume({
    conversationId: 'kept-1', historyMessages: historyBox(['Earlier words'])
  });

  assert.equal(result.kind, 'continued');
  assert.deepEqual(h.api.deletes(), [], 'a watched session is somebody else’s to close');
  h.dispose();
});

// A startup this page began for a conversation nobody sent into is not needed
// once another conversation is in place.
test('adopting another conversation discards a startup nobody sent into', async () => {
  const h = await harness();
  await h.session.prepare();
  h.api.set('create', () => json(201, { id: 'session-2', sse_ticket: 'ticket-2' }));

  const result = await h.session.resume({
    conversationId: 'kept-1', historyMessages: historyBox(['Earlier words'])
  });

  assert.equal(result.kind, 'continued');
  assert.deepEqual(h.api.deletes().map(call => call.path), ['/api/agent/sessions/session-1'],
    'the unused startup is closed rather than left for the idle reaper');
  h.dispose();
});

// The conversation already on this page can still go back a version: the
// restore is about the artifact, not about which conversation is open.
test('a rollback inside the current conversation restores without a new session', async () => {
  const h = await harness();
  h.api.set('restore', () => json(200, {}));
  await h.session.submit(draft('Change the heading'));
  h.echo('Change the heading');
  h.emit({ type: 'agent_settled' });
  await h.settle();

  const result = await h.session.resume({ conversationId: 'session-1', rollbackTo: 6, expectedHead: 7 });

  assert.equal(result.kind, 'continued');
  assert.deepEqual(h.api.restores().map(call => call.path), ['/api/artifacts/art-1/versions/6/restore']);
  assert.equal(h.api.creates().length, 1, 'the session it already has is the one it continues');
  assert.equal(h.externalChanges.length, 1);
  h.dispose();
});

// A restore under somebody else's live run would fight the tab that is writing.
test('a rollback onto a conversation another tab is running is refused', async () => {
  const h = await harness({ responses: { create: () => json(200, { id: 'session-1', sse_ticket: 'ticket-1' }) } });

  const result = await h.session.resume({ conversationId: 'session-1', rollbackTo: 4, expectedHead: 7 });

  assert.equal(result.kind, 'rejected');
  assert.match(result.message, /still running|Stop it there/);
  assert.deepEqual(h.api.restores(), []);
  assert.equal(h.streams.sources.length, 0, 'and the page stays where it was');
  h.dispose();
});

// A handed-off live session is writable only once its stream proves the turn
// settled: until then the tab that started it is the one driving.
test('a watched session becomes this page’s only after it settles', async () => {
  const h = await harness({ responses: { create: () => json(200, { id: 'session-1', sse_ticket: 'ticket-1' }) } });
  await h.session.resume({ conversationId: 'session-1' });
  assert.equal(h.lastRun().observing, true);

  const early = await h.session.resume({ conversationId: 'session-1' });
  assert.equal(early.kind, 'rejected');
  assert.match(early.message, /still running/);

  h.emit({ type: 'agent_settled' });
  await h.settle();

  const settled = await h.session.resume({ conversationId: 'session-1' });
  assert.equal(settled.kind, 'continued');
  assert.equal(h.lastRun().observing, false);
  const sent = await h.session.submit(draft('Next change'));
  assert.equal(sent.kind, 'accepted');
  assert.equal(h.api.prompts().length, 1);
  // The stream it was watching is now its own: the next turn's events land.
  h.echo('Next change', 2);
  h.emit({ type: 'agent_settled' });
  await h.settle();
  assert.equal(h.finished.length, 1, 'the turn it sent settles on the stream it already had');
  h.dispose();
});

test('a rollback starts the candidate first, then restores the chosen version', async () => {
  const h = await harness({ responses: { create: () => json(201, { id: 'session-2', sse_ticket: 'ticket-2' }) } });

  const result = await h.session.resume({
    conversationId: 'session-1', rollbackTo: 7, expectedHead: 7,
    historyMessages: historyBox(['Words from before'])
  });

  assert.equal(result.kind, 'continued');
  const order = h.api.calls.map(call => call.method + ' ' + call.path);
  assert.deepEqual(order, [
    'POST /api/agent/sessions',
    'GET /api/artifacts/art-1',
    'POST /api/artifacts/art-1/versions/7/restore'
  ], 'the candidate exists before the artifact changes, so a failed startup cannot strand it');
  assert.equal(h.externalChanges.length, 1, 'the restored body is caught up by the outcome service');
  assert.deepEqual(h.messages().map(node => node.textContent), ['Words from before']);
  assert.deepEqual(h.api.prompts(), []);
  h.dispose();
});

// The head the person was looking at when they chose is the expectation; a head
// that moved since is a different artifact, and choosing again is the answer.
test('a head that moved since the choice is stale, and nothing is restored', async () => {
  const h = await harness({
    responses: {
      create: () => json(201, { id: 'session-2', sse_ticket: 'ticket-2' }),
      artifact: () => json(200, { version_seq: 9 })
    }
  });

  const result = await h.session.resume({ conversationId: 'session-1', rollbackTo: 5, expectedHead: 7 });

  assert.equal(result.kind, 'stale');
  assert.match(result.message, /changed since you chose/);
  // The choice is re-read in place, so the words say to choose again rather than
  // sending the person back to a panel they never left (Exh-xj41).
  assert.match(result.message, /Choose again/);
  assert.deepEqual(h.api.restores(), []);
  assert.equal(h.streams.sources.length, 0, 'the page stays on History');
  assert.deepEqual(h.api.deletes(), [], 'the resumable candidate another tab may hold is never deleted');
  h.dispose();
});

test('a version that is already current makes the choice a no-op instead of a failure', async () => {
  const h = await harness({
    responses: {
      create: () => json(201, { id: 'session-2', sse_ticket: 'ticket-2' }),
      restore: () => json(409, { code: 'already_current' })
    }
  });

  const result = await h.session.resume({ conversationId: 'session-1', rollbackTo: 7, expectedHead: 7 });

  assert.equal(result.kind, 'continued');
  assert.equal(h.externalChanges.length, 1);
  h.dispose();
});

test('a refused restore keeps the conversation where it was', async () => {
  const h = await harness({
    responses: {
      create: () => json(201, { id: 'session-2', sse_ticket: 'ticket-2' }),
      restore: () => json(409, { code: 'head_changed' })
    }
  });

  const result = await h.session.resume({ conversationId: 'session-1', rollbackTo: 5, expectedHead: 7 });

  assert.equal(result.kind, 'rejected');
  assert.match(result.message, /Could not restore v5/);
  assert.equal(h.streams.sources.length, 0);
  assert.equal(h.lastRun().sessionId, null);
  h.dispose();
});

test('a restore whose answer was lost is reported as uncertain and never retried', async () => {
  const h = await harness({
    responses: {
      create: () => json(201, { id: 'session-2', sse_ticket: 'ticket-2' }),
      restore: () => { throw new Error('network down'); }
    }
  });

  const result = await h.session.resume({ conversationId: 'session-1', rollbackTo: 5, expectedHead: 7 });

  assert.equal(result.kind, 'uncertain');
  assert.match(result.message, /may not have finished/);
  assert.equal(h.api.restores().length, 1, 'an unknown restore is never repeated automatically');
  // The head may have moved even though the answer did not come back, so the
  // frame is caught up from what the server actually has (Exh-xj41).
  assert.equal(h.externalChanges.length, 1, 'an uncertain restore still refreshes the frame');
  h.dispose();
});

test('a start whose answer was lost is uncertain rather than a new conversation', async () => {
  const h = await harness({ responses: { create: () => { throw new Error('offline'); } } });

  const result = await h.session.resume({ conversationId: 'session-1' });

  assert.equal(result.kind, 'uncertain');
  assert.equal(h.streams.sources.length, 0);
  h.dispose();
});

test('switching waits for everything this page has in flight', async () => {
  const h = await harness();
  await h.session.submit(draft('First change'));
  const running = await h.session.resume({ conversationId: 'session-1' });
  assert.equal(running.kind, 'rejected');
  assert.equal(running.message, 'Wait for the current change to finish or stop it before switching conversations.');

  await h.session.submit(draft('Second change'));
  const queued = await h.session.resume({ conversationId: 'session-1' });
  assert.equal(queued.kind, 'rejected');
  assert.match(queued.message, /Remove or restore/);

  h.dispose();

  // An observed run can be waiting on an answer with nothing of this page's in
  // flight, and that is still not a moment to switch.
  const asking = await harness();
  asking.api.set('ticket', () => json(201, { sse_ticket: 'ticket-live' }));
  await asking.session.attachExisting('session-1');
  asking.questionCards.set('agent-interaction-q1', { querySelector: () => ({}) });
  asking.emit({ type: 'jigsmith_interaction', kind: 'questions', blocking: true, requestId: 'q1', pending: true });
  await asking.settle();
  const answered = await asking.session.resume({ conversationId: 'session-1' });
  assert.equal(answered.kind, 'rejected');
  assert.match(answered.message, /question/);
  asking.dispose();
});

test('one switch at a time, and a late result does not take over a page that is leaving', async () => {
  const h = await harness();
  let release = () => {};
  h.api.set('create', () => new Promise(resolve => { release = resolve; }));

  const pending = h.session.resume({ conversationId: 'session-1' });
  const second = await h.session.resume({ conversationId: 'session-1' });
  assert.equal(second.kind, 'rejected');
  assert.match(second.message, /already switching conversations/);

  await h.page.dispatchOnWindow('pagehide');
  release(json(201, { id: 'session-2', sse_ticket: 'ticket-2' }));
  const late = await pending;

  assert.equal(late.kind, 'rejected');
  assert.equal(h.streams.sources.length, 0, 'a conversation started after the page left is not adopted');
  h.dispose();
});

// --- the marks' rasters travel with the request (Exh-xj41) ------------------

function markedDraft(images) {
  const marks = images.map((image, index) => ({
    id: 'm' + (index + 1), number: index + 1, generation: 1, versionSeq: 7, gesture: 'arrow',
    rect: { x: 0, y: 0, width: 10, height: 10 }, elements: [], detached: false, note: '',
    image
  }));
  return draft('Rename the heading', marks);
}

test('a mark’s raster travels beside the words, in the API’s image shape', async () => {
  const h = await harness();
  const data = imageData(3000);

  const result = await h.session.submit(markedDraft([{ data, mimeType: 'image/png' }]));

  assert.equal(result.kind, 'accepted');
  assert.deepEqual(h.api.promptBodies()[0].images, [{ data, mime_type: 'image/png' }]);
  h.dispose();
});

test('a raster over the size caps is dropped and the request still goes', async () => {
  const h = await harness();
  const oversize = imageData(5 * MIB + 1);   // one byte over the per-image cap
  const wrongType = { data: imageData(300), mimeType: 'image/jpeg' };

  await h.session.submit(markedDraft([{ data: oversize, mimeType: 'image/png' }, wrongType]));

  assert.deepEqual(h.api.promptBodies()[0].images, [],
    'an image the API would refuse is left out rather than failing the whole request');
  h.dispose();
});

test('at most eight rasters travel, and no more than sixteen mebibytes of them', async () => {
  const h = await harness();
  // Three images just under the per-image cap plus one that fills the rest of
  // the 16 MiB budget to a byte under it: a fourth byte could not fit.
  const almostFive = 5 * MIB - 2;
  const theRest = 1048581;

  await h.session.submit(markedDraft([
    { data: imageData(almostFive), mimeType: 'image/png' },
    { data: imageData(almostFive), mimeType: 'image/png' },
    { data: imageData(almostFive), mimeType: 'image/png' },
    { data: imageData(theRest), mimeType: 'image/png' },
    { data: imageData(3), mimeType: 'image/png' }
  ]));
  assert.equal(h.api.promptBodies()[0].images.length, 4,
    'the fifth would take the request past the total, so it is left out');
  h.dispose();

  const many = await harness();
  await many.session.submit(markedDraft(
    Array.from({ length: 9 }, () => ({ data: imageData(300), mimeType: 'image/png' }))));
  assert.equal(many.api.promptBodies()[0].images.length, 8);
  many.dispose();
});

test('a request with no rasters sends an empty image list', async () => {
  const h = await harness();

  await h.session.submit(draft('Make the headings match'));

  assert.deepEqual(h.api.promptBodies()[0].images, []);
  h.dispose();
});

test('a watched echo shows the person’s words without the notes the model was given', async () => {
  const { withoutHostNotes } = await import('./modify-conversation.js');
  const resume = '(This conversation is being continued. The artifact may have changed since you last read it. Use the freshly prepared get_artifact tool result for this prompt; if none is available, call get_artifact before changing anything.)';
  const notice = '(The user selected 2 elements in the artifact preview — read them with get_selection. The marks are numbered, so make small targeted edits.)';
  const earlierNotice = '(The user selected 2 elements in the artifact preview — read them with get_selection.)';
  const trimmed = '(Some marked context was trimmed to fit this request.)';
  const attached = '(The user attached the linked service "Google Calendar" to this message.)';
  assert.equal(withoutHostNotes('My day\n\n' + attached + '\n\n' + notice + '\n\n' + resume), 'My day');

  assert.equal(withoutHostNotes('Make it blue\n\n' + resume), 'Make it blue');
  assert.equal(withoutHostNotes('Make it blue\n\n' + notice + '\n\n' + resume), 'Make it blue');
  assert.equal(withoutHostNotes('Make it blue\n\n' + earlierNotice), 'Make it blue',
    'a conversation kept before the notice gained its second sentence reads the same');
  // The page’s own note sits in the message the person sent, ahead of the
  // server’s notice, and both come off.
  assert.equal(withoutHostNotes('Make it blue\n\n' + trimmed + '\n\n' + notice), 'Make it blue');
  assert.equal(withoutHostNotes('Make it blue\n\n' + trimmed), 'Make it blue');
  assert.equal(withoutHostNotes('Keep (this) as it is'), 'Keep (this) as it is');
});

// What the person sees is the request this page really sends, less the notes:
// built here rather than by hand, so a change to how the message is joined is
// caught (review round 2: a single newline left the trimmed note in place).
test('a trimmed request reads back as the person’s words alone', async () => {
  const { withoutHostNotes } = await import('./modify-conversation.js');
  const h = await harness();
  const big = 'x'.repeat(1990);
  const marks = Array.from({ length: 8 }, (_, i) => ({
    id: 'm' + i, number: i + 1, generation: 1, versionSeq: 7, gesture: 'circle',
    rect: { x: 0, y: 0, width: 10, height: 10 },
    elements: Array.from({ length: 4 }, (_, j) => ({ selector: '#e' + i + j, tag: 'div', id: 'e' + i + j, classes: [],
      text: big.slice(0, 190), outerHTML: '<div>' + big + '</div>', rect: { x: 0, y: 0, width: 10, height: 10 },
      coverage: 0.5, detached: false })),
    note: ''
  }));
  await h.session.submit(draft('Tidy these up', marks));
  const sent = h.api.promptBodies()[0].message;
  assert.match(sent, /trimmed/, 'the budget was exceeded, so the note is there for the model');
  const notice = '(The user selected 8 elements in the artifact preview — read them with get_selection. The marks are numbered, so make small targeted edits.)';
  assert.equal(withoutHostNotes(sent + '\n\n' + notice), 'Tidy these up');
  h.dispose();
});

// --- main's agent-panel fixes, carried into Modify (merge of origin/main) -----

test('an API connector approval is the asking phase, and the reply box cannot approve it', async () => {
  const h = await harness();
  await h.session.submit(draft('Connect my calendar'));
  h.echo('Connect my calendar');
  h.questionCards.set('agent-interaction-c1', { querySelector: selector => selector === 'form' ? {} : null });
  h.emit({ type: 'jigsmith_interaction', kind: 'api-connector', blocking: true, requestId: 'c1', pending: true });
  await h.settle();
  assert.equal(h.lastRun().phase, 'asking');
  assert.equal(h.ready.at(-1).focusTarget, '#agent-interaction-c1', 'a card with no legend is focused whole');

  const asked = [];
  h.page.document.addEventListener('jigsmith:question-message', event => asked.push(event.detail));
  const reply = await h.session.submit(draft('yes, approve it'));
  assert.equal(reply.kind, 'rejected', 'free text is never an approval');
  assert.equal(asked.length, 0);

  await h.page.document.dispatchEvent({ type: 'jigsmith:interaction-resolved',
    detail: { sessionId: 'session-1', requestId: 'c1' } });
  await h.settle();
  assert.equal(h.lastRun().phase, 'working');
  h.dispose();
});

test('a sent conversation is recorded in the address, and a reload leaves it running (Exh-f6ok)', async () => {
  const h = await harness();
  h.page.window.location.href = 'https://app.test/artifacts/art-1?modify=1';
  await h.session.submit(draft('Change the heading'));
  await h.settle();
  const url = new URL(h.page.window.location.href);
  assert.equal(url.searchParams.get('saved_session'), 'session-1');

  await h.page.dispatchOnWindow('pagehide', { persisted: false });
  assert.equal(h.api.deletes().length, 0, 'a reload must not close the turn it is about to reattach to');
  h.dispose();
});

test('a reloaded page watches its running turn, then takes the conversation back', async () => {
  const h = await harness();
  h.page.window.location.href = 'https://app.test/artifacts/art-1?saved_session=session-7';
  h.api.set('ticket', () => json(201, { sse_ticket: 'ticket-r', stream_id: 'stream-7', transcript_since: 3,
    transcript_html: '<div class="msg user">Change the heading</div>', running: true, stream_sequence: 4 }));
  assert.equal((await h.session.attachExisting('session-7', { reloaded: true })).kind, 'attached');
  const notices = () => h.messages().filter(node => node.classList?.contains('modify-message-notice')).map(node => node.textContent);
  assert.deepEqual(notices(), ['Reconnected to your conversation.']);
  assert.equal(h.lastRun().observing, true);

  h.stream().deliver({ type: 'agent_start' }, { id: 4 });
  await h.settle();
  assert.equal(h.lastRun().phase, 'working', 'the turn it left is still running');
  const early = await h.session.submit(draft('Another change'));
  assert.equal(early.kind, 'rejected', 'nothing is sent into a turn this page did not start');

  h.stream().deliver({ type: 'agent_settled' }, { id: 5 });
  await h.settle();
  assert.equal(h.lastRun().observing, false, 'once it settles the conversation is this page’s again');
  const next = await h.session.submit(draft('Another change'));
  assert.equal(next.kind, 'accepted');
  assert.deepEqual(h.api.prompts().map(call => call.path), ['/api/agent/sessions/session-7/prompt']);
  assert.deepEqual(h.api.creates(), [], 'and no second session is started');
  h.dispose();
});

test('the back-forward cache keeps the session and resumes after the cursor (Exh-yxlw)', async () => {
  const h = await harness();
  h.api.set('create', () => json(201, { id: 'session-1', sse_ticket: 'ticket-1', stream_id: 'stream-1' }));
  await h.session.submit(draft('Change the heading'));
  h.stream().deliver({ type: 'agent_start' }, { id: 2 });
  await h.settle();
  const first = h.stream();

  await h.page.dispatchOnWindow('pagehide', { persisted: true });
  assert.equal(first.closed, true, 'the stream closes while the page is cached');
  assert.equal(h.api.deletes().length, 0, 'the session is kept');

  await h.page.dispatchOnWindow('pageshow', { persisted: true });
  await h.ticks.advance(1000);
  await h.settle();
  const ticket = new URLSearchParams(h.api.tickets().at(-1).query);
  assert.equal(ticket.get('since'), '2');
  assert.equal(ticket.get('stream_id'), 'stream-1');
  assert.notEqual(h.stream(), first, 'and a new stream picks up where it left off');
  assert.ok(!h.messages().some(node => /Lost the connection/.test(node.textContent || '')),
    'a page coming back from the cache did not lose anything');
  h.dispose();
});

test('a composition-ending Enter in the reply never sends (Exh-k6c2)', async () => {
  const h = await harness();
  h.reply.input.value = 'こんにちは';
  let prevented = 0;
  await h.reply.input.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: false, keyCode: 229,
    preventDefault: () => { prevented++; } });
  await h.settle();
  assert.equal(prevented, 0, 'the key belongs to the input method');
  assert.equal(h.api.prompts().length, 0);
  await h.reply.input.dispatchEvent({ type: 'keydown', key: 'Enter', keyCode: 13, preventDefault: () => { prevented++; } });
  await h.settle();
  assert.equal(prevented, 1, 'a plain Enter still sends');
  h.dispose();
});

test('a reloaded page whose replay was trimmed takes an idle conversation back on its first send', async () => {
  // Once retention has trimmed the backlog the attachment is the settled
  // transcript and nothing replays after it: no settle ever arrives.
  const h = await harness();
  h.page.window.location.href = 'https://app.test/artifacts/art-1?saved_session=session-7';
  h.api.set('ticket', () => json(201, { sse_ticket: 'ticket-r', stream_id: 'stream-7', transcript_since: 40,
    transcript_html: '<div class="msg user">Earlier</div>', running: false, stream_sequence: 40 }));
  await h.session.attachExisting('session-7', { reloaded: true });
  await h.settle();
  assert.equal(h.lastRun().observing, true);

  const sent = await h.session.submit(draft('Another change'));
  assert.equal(sent.kind, 'accepted');
  assert.deepEqual(h.api.prompts().map(call => call.path), ['/api/agent/sessions/session-7/prompt']);
  assert.deepEqual(h.api.creates(), []);
  assert.equal(h.lastRun().observing, false);
  h.dispose();
});

test('a watched conversation from another tab is never taken over by a send', async () => {
  const h = await harness();
  h.api.set('ticket', () => json(201, { sse_ticket: 'ticket-live', stream_id: 's9', transcript_since: 0 }));
  await h.session.attachExisting('session-9');
  const sent = await h.session.submit(draft('Another change'));
  assert.equal(sent.kind, 'rejected');
  assert.equal(h.api.prompts().length, 0);
  h.dispose();
});

test('a reloaded page never sends into the turn it left running, before or after a gap', async () => {
  // The server says the turn is running; the replay has not arrived yet.
  const h = await harness();
  h.api.set('ticket', () => json(201, { sse_ticket: 'ticket-r', stream_id: 'stream-7', transcript_since: 40,
    transcript_html: '', running: true, stream_sequence: 40 }));
  await h.session.attachExisting('session-7', { reloaded: true });
  assert.equal(h.lastRun().phase, 'working', 'the running turn shows at once');
  const early = await h.session.submit(draft('Another change'));
  assert.equal(early.kind, 'rejected');
  assert.equal(h.api.prompts().length, 0, 'nothing is steered into the running turn');
  h.stream().deliver({ type: 'agent_settled' }, { id: 41 });
  await h.settle();
  assert.equal((await h.session.submit(draft('Another change'))).kind, 'accepted');
  h.dispose();

  // Idle at attach, but retention then drops events: a turn may have started.
  const g = await harness();
  g.api.set('ticket', () => json(201, { sse_ticket: 'ticket-r', stream_id: 'stream-7', transcript_since: 40,
    transcript_html: '', running: false, stream_sequence: 40 }));
  await g.session.attachExisting('session-7', { reloaded: true });
  g.stream().deliver({ type: 'jigsmith_stream_gap' }, { id: 60 });
  await g.settle();
  assert.equal((await g.session.submit(draft('Another change'))).kind, 'rejected');
  assert.equal(g.api.prompts().length, 0);
  g.stream().deliver({ type: 'agent_settled' }, { id: 61 });
  await g.settle();
  assert.equal((await g.session.submit(draft('Another change'))).kind, 'accepted');
  g.dispose();
});

test('a historical settle cannot reclaim an active later turn after reload', async () => {
  const h = await harness();
  h.api.set('ticket', () => json(201, { sse_ticket: 'ticket', stream_id: 'stream',
    transcript_since: 0, transcript_html: '', running: true, stream_sequence: 3 }));
  await h.session.attachExisting('session-7', { reloaded: true });
  h.stream().deliver({ type: 'agent_start' }, { id: 1 });
  h.stream().deliver({ type: 'agent_settled' }, { id: 2 });
  assert.equal(h.lastRun().observing, true);
  assert.equal(h.lastRun().phase, 'working');
  assert.equal((await h.session.resume({ conversationId: 'session-7' })).kind, 'rejected');
  h.stream().deliver({ type: 'agent_start' }, { id: 3 });
  assert.equal((await h.session.submit(draft('Unsafe follow-up'))).kind, 'rejected');
  assert.equal(h.api.prompts().length, 0);
  assert.deepEqual(h.externalChanges, []);

  h.stream().deliver({ type: 'agent_settled' }, { id: 4 });
  assert.equal((await h.session.submit(draft('Safe follow-up'))).kind, 'accepted');
  const query = new URLSearchParams(h.api.prompts()[0].query);
  assert.equal(query.get('idle_only'), '1');
  assert.equal(query.get('stream_id'), 'stream');
  assert.equal(h.externalChanges.length, 1);
  h.dispose();
});

test('a watched settle checks frame freshness when retention lost the save', async () => {
  const h = await harness();
  h.api.set('ticket', () => json(201, { sse_ticket: 'ticket', stream_id: 'stream',
    transcript_since: 0, transcript_html: '', running: true, stream_sequence: 41 }));
  await h.session.attachExisting('session-7');
  h.stream().deliver({ type: 'jigsmith_stream_gap' }, { id: 41 });
  h.stream().deliver({ type: 'agent_settled' }, { id: 42 });
  await h.settle();
  assert.equal(h.externalChanges.length, 1);
  assert.deepEqual(h.finished, []);
  h.dispose();
});

test('an idle reconnect snapshot covers a settle missed in the back-forward cache', async () => {
  const h = await harness();
  h.api.set('ticket', () => json(201, { sse_ticket: 'ticket', stream_id: 'stream',
    transcript_since: 0, transcript_html: '', running: true, stream_sequence: 1 }));
  await h.session.attachExisting('session-7', { reloaded: true });
  h.stream().deliver({ type: 'agent_start' }, { id: 1 });
  await h.page.dispatchOnWindow('pagehide', { persisted: true });
  await h.page.dispatchOnWindow('pageshow', { persisted: true });

  h.api.set('ticket', () => json(201, { sse_ticket: 'ticket-2', stream_id: 'stream',
    running: false, stream_sequence: 42 }));
  await h.ticks.advance(1000);
  assert.equal((await h.session.submit(draft('Before replay'))).kind, 'rejected');
  h.stream().deliver({ type: 'jigsmith_stream_gap' }, { id: 41 });
  h.stream().deliver({ type: 'jigsmith_source_prepared' }, { id: 42 });
  assert.equal(h.externalChanges.length, 1);
  assert.equal((await h.session.submit(draft('After replay'))).kind, 'accepted');
  assert.equal(h.api.deletes().length, 0);
  h.dispose();
});

const preparedRetry = { id: 'session-7', stream_id: 'stream-7', sse_ticket: 'ticket-7',
  running: false, stream_sequence: 0, prepared: true };
const rollbackChoice = { conversationId: 'session-7', rollbackTo: 4, expectedHead: 6 };

test('stale rollback retry reuses the idle process started by this tab under its preparation lease', async () => {
  const h = await harness();
  h.api.set('create', () => json(h.api.creates().length === 1 ? 201 : 200, preparedRetry));
  h.api.set('ticket', () => json(201, preparedRetry));
  assert.equal((await h.session.resume(rollbackChoice)).kind, 'stale');
  const retry = await h.session.resume({ ...rollbackChoice, expectedHead: 7 });
  assert.equal(retry.kind, 'continued', retry.message);
  assert.equal(h.api.restores().length, 1);
  assert.equal(h.lastRun().sessionId, 'session-7');
  assert.deepEqual(h.api.deletes(), []);
  h.dispose();
});

test('a stale rollback retry refuses a replacement, running, or already claimed candidate', async () => {
  for (const change of [{ stream_id: 'replacement' }, { running: true, prepared: false }, { prepared: false }]) {
    const h = await harness();
    h.api.set('create', () => h.api.creates().length === 1
      ? json(201, preparedRetry)
      : json(200, { ...preparedRetry, ...change }));
    assert.equal((await h.session.resume(rollbackChoice)).kind, 'stale');
    const retried = await h.session.resume({ ...rollbackChoice, expectedHead: 7 });
    assert.equal(retried.kind, 'rejected');
    assert.deepEqual(h.api.restores(), []);
    assert.deepEqual(h.api.deletes(), []);
    assert.equal(h.lastRun().sessionId, null);
    h.dispose();
  }
});

test('a candidate claimed during the head check cannot be rolled back', async () => {
  const h = await harness();
  h.api.set('create', () => json(201, preparedRetry));
  h.api.set('ticket', () => json(201, { ...preparedRetry, prepared: false, running: true }));
  const result = await h.session.resume({ ...rollbackChoice, expectedHead: 7 });
  assert.equal(result.kind, 'rejected');
  assert.deepEqual(h.api.restores(), []);
  assert.deepEqual(h.api.deletes(), []);
  assert.equal(h.lastRun().sessionId, null);
  h.dispose();
});

test('a pending History continuation blocks sends through creation and restore', async () => {
  const candidate = deferred();
  const restoring = deferred();
  const h = await harness();
  h.api.set('create', call => JSON.parse(call.body).resume_session_id
    ? candidate.promise
    : json(201, { id: 'session-1', sse_ticket: 'ticket-1' }));
  h.api.set('restore', () => restoring.promise);
  const switching = h.session.resume({ conversationId: 'kept', rollbackTo: 4, expectedHead: 7 });
  const sending = await h.session.submit(draft('An unrelated change'));
  candidate.resolve(json(201, { id: 'kept', sse_ticket: 'ticket-2' }));
  await h.settle();
  assert.equal(h.api.restores().length, 1);
  assert.equal((await h.session.submit(draft('Another change'))).kind, 'rejected');
  assert.equal(await h.session.prepare(), false);
  restoring.resolve(json(200));
  assert.equal((await switching).kind, 'continued');
  assert.equal(sending.kind, 'rejected');
  assert.equal(h.api.prompts().length, 0);
  assert.equal(h.queueRow.hidden(), true);
  h.dispose();
});

test('a pending live or reload attachment blocks both sending and queueing', async () => {
  for (const reloaded of [false, true]) {
    const pending = deferred();
    const h = await harness();
    h.api.set('ticket', () => pending.promise);
    const attaching = h.session.attachExisting('session-7', { reloaded });
    const sending = await h.session.submit(draft('An unrelated change'));
    pending.resolve(json(201, { sse_ticket: 'ticket', stream_id: 'stream', running: true, stream_sequence: 1 }));
    assert.equal((await attaching).kind, 'attached');
    assert.equal(sending.kind, 'rejected');
    assert.equal(h.api.prompts().length, 0);
    assert.equal(h.api.creates().length, 0);
    assert.equal(h.queueRow.hidden(), true);
    h.dispose();
  }
});

test('a late resident response cannot attach after leaving the page', async () => {
  const h = await harness();
  const body = deferred();
  h.api.set('create', () => ({ ok: true, status: 200, json: () => body.promise }));
  const switching = h.session.resume({ conversationId: 'session-7' });
  await h.settle();
  await h.page.dispatchOnWindow('pagehide');
  body.resolve({ id: 'session-7', sse_ticket: 'ticket', running: true, stream_sequence: 1 });
  assert.equal((await switching).cancelled, true);
  assert.deepEqual(h.streams.sources, []);
  h.dispose();
});

test('leaving the selected History transcript cancels a pending restore before it writes', async () => {
  const head = deferred();
  const h = await harness({ responses: { artifact: () => head.promise,
    create: () => json(201, preparedRetry) } });
  const historyMessages = historyBox(['Earlier words']);
  historyMessages.isConnected = true;
  const switching = h.session.resume({ ...rollbackChoice, expectedHead: 7, historyMessages });
  await h.settle();
  historyMessages.isConnected = false;
  head.resolve(json(200, { version_seq: 7 }));
  assert.equal((await switching).cancelled, true);
  assert.deepEqual(h.api.restores(), []);
  assert.deepEqual(h.streams.sources, []);
  h.dispose();
});

test("a theme choice is saved without pretending the artifact version changed", async () => {
  const h = await harness();
  const events = [];
  h.page.document.body.addEventListener('jigsmith:artifact-look-changed', event => events.push(event.detail.artifactId));
  await h.session.submit(draft('Change the theme'));
  h.echo('Change the theme');
  h.emit({ type: 'agent_start' });
  h.emit({ type: 'jigsmith_interaction', kind: 'theme', blocking: true, requestId: 't1', pending: false, state: 'completed' });
  h.emit({ type: 'jigsmith_interaction', kind: 'theme', blocking: true, requestId: 't1', pending: false, state: 'completed' });
  h.emit({ type: 'agent_settled' });
  await h.settle();
  assert.deepEqual(events, ['art-1']);
  assert.equal(h.finished[0].themeSaved, true);
  assert.equal(h.finished[0].artifactSaved, false);
  assert.equal(h.finished[0].widgetSaved, false);
  assert.equal(h.finished[0].stateChanged, false);
  h.dispose();
});

test('a direct theme save notice suppresses its later SSE notice', async () => {
  const h = await harness();
  await h.session.submit(draft('Change the theme'));
  h.echo('Change the theme');
  h.emit({ type: 'agent_start' });
  const events = [];
  h.page.document.body.addEventListener('jigsmith:artifact-look-changed', event => events.push(event.detail));
  await h.page.document.body.dispatchEvent({
    type: 'jigsmith:artifact-look-changed', detail: { requestId: 't1' }
  });
  h.emit({ type: 'jigsmith_interaction', kind: 'theme', blocking: true, requestId: 't1', pending: false, state: 'completed' });
  assert.equal(events.length, 1);
  assert.equal(events[0].requestId, 't1');
  h.dispose();
});

test('only a saved theme summary in an attachment announces the artifact look change', async () => {
  for (const [outcome, expected] of [['saved', ['art-1']], ['unchanged', []], ['closed', []]]) {
    const h = await harness();
    h.api.set('ticket', () => json(201, { sse_ticket: 'ticket', stream_id: 'stream',
      transcript_html: `<section class="agent-questions agent-theme" data-theme-outcome="${outcome}"></section>`,
      running: false, stream_sequence: 0 }));
    const events = [];
    h.page.document.body.addEventListener('jigsmith:artifact-look-changed', event => events.push(event.detail.artifactId));
    await h.session.attachExisting('session-7', { reloaded: true });
    assert.deepEqual(events, expected);
    h.dispose();
  }
});

test('an expired committed theme still notifies the page', async () => {
  const h = await harness();
  await h.session.submit(draft('Change the theme'));
  h.echo('Change the theme');
  h.emit({ type: 'agent_start' });
  const events = [];
  h.page.document.body.addEventListener('jigsmith:artifact-look-changed', event => events.push(event.detail.artifactId));
  h.emit({ type: 'jigsmith_interaction', kind: 'theme', blocking: true, requestId: 't1', pending: false, state: 'expired', committed: true });
  assert.deepEqual(events, ['art-1']);
  h.dispose();
});

test('a theme change in a reconnect snapshot still notifies the page', async () => {
  const h = await harness();
  h.api.set('ticket', () => json(201, { sse_ticket: 'ticket', stream_id: 'stream',
    transcript_since: 0, transcript_html: '', running: true, stream_sequence: 5 }));
  await h.session.attachExisting('session-7', { reloaded: true });
  const events = [];
  h.page.document.body.addEventListener('jigsmith:artifact-look-changed', event => events.push(event.detail.artifactId));
  // Sequence 5 is inside the snapshot the observer already accounted for.
  h.stream().deliver({ type: 'jigsmith_interaction', kind: 'theme', blocking: true, requestId: 't1', pending: false, state: 'completed' }, { id: 5 });
  h.stream().deliver({ type: 'jigsmith_interaction', kind: 'theme', blocking: true, requestId: 't1', pending: false, state: 'completed' }, { id: 5 });
  assert.deepEqual(events, ['art-1']);
  h.dispose();
});

test('native widget saves notify this tool independently of the gallery card', async () => {
  const h = await harness();
  const events = [];
  h.page.document.body.addEventListener('jigsmith:home-widget-saved', event => events.push(event.detail.artifactId));
  await h.session.submit(draft('Add a Home Screen widget'));
  h.echo('Add a Home Screen widget');
  h.emit({ type: 'agent_start' });
  h.emit({ type: 'jigsmith_home_widget_saved', artifactId: 'other' });
  h.emit({ type: 'jigsmith_home_widget_saved', artifactId: 'art-1' });
  h.emit({ type: 'agent_settled' });
  await h.settle();
  assert.deepEqual(events, ['art-1']);
  assert.equal(h.finished[0].homeWidgetSaved, true);
  assert.equal(h.finished[0].widgetSaved, false);
  h.dispose();
});

test('idle question waits for a reply before restarting the same conversation', async () => {
  const h = await harness({ responses: { create: () => json(201, {
    id: 'session-1', stream_id: 'old', sse_ticket: 'first'
  }) } });
  await h.session.submit(draft('Change the heading'));
  h.echo('Change the heading');
  h.questionCards.set('agent-interaction-q1', { querySelector: () => ({}) });
  h.emit({ type: 'jigsmith_interaction', kind: 'questions', requestId: 'q1', pending: true });
  h.emit({ type: 'jigsmith_question_paused', requestId: 'q1' });
  assert.equal(h.stream().closed, true);
  const shown = await h.session.resume({ conversationId: 'session-1', historyMessages: { dataset: { pausedStream: 'old' } } });
  assert.equal(shown.kind, 'continued');
  assert.equal(h.lastRun().phase, 'asking');
  assert.equal(h.api.creates().length, 1);
  h.api.set('create', () => json(201, { id: 'session-1', stream_id: 'new', sse_ticket: 'again' }));
  const detail = { sessionId: 'session-1', streamId: 'old', requestId: 'q1',
    questions: [{ id: 'title', question: 'Which title?' }], responseBody: { action: 'message', message: 'My library' } };
  await h.page.document.dispatchEvent({ type: 'jigsmith:resume-question', detail });
  assert.ok((await detail.response).ok);
  assert.deepEqual(JSON.parse(h.api.creates()[1].body), {
    artifact_id: 'art-1', resume_session_id: 'session-1', idle_question_stream: 'old'
  });
  const message = h.api.promptBodies()[1].message;
  for (const text of ['Change the heading', 'Which title?', 'My library']) assert.ok(message.includes(text));
  assert.match(h.api.prompts()[1].query, /stream_id=new/);
  assert.equal(h.lastRun().phase, 'working');
  h.dispose();
});

test('a sleeping tab can recover a missed pause, and Stop cancels the pending restart', async () => {
  const h = await harness({ responses: {
    create: () => json(201, { id: 'session-1', stream_id: 'old', sse_ticket: 'first' }),
    ticket: () => json(404, { code: 'question_paused', stream_id: 'old', request_id: 'q1' })
  } });
  await h.session.submit(draft('Change the heading'));
  h.echo('Change the heading');
  h.questionCards.set('agent-interaction-q1', { querySelector: () => ({}) });
  h.emit({ type: 'jigsmith_interaction', kind: 'questions', requestId: 'q1', pending: true });
  h.stream().fail();
  await h.ticks.advance(1000);
  await h.settle();
  assert.equal(h.api.tickets().length, 1);
  assert.equal(h.lastRun().phase, 'asking');
  const detail = { sessionId: 'session-1', streamId: 'old', requestId: 'q1',
    questions: [{ id: 'title', question: 'Which title?' }], responseBody: { action: 'skip' } };
  h.api.set('create', () => json(503, { error: 'Unavailable' }));
  await h.page.document.dispatchEvent({ type: 'jigsmith:resume-question', detail });
  assert.equal((await detail.response).message, 'Unavailable');
  assert.equal(h.lastRun().phase, 'asking');
  await h.page.byId('modify-stop').click();
  assert.equal(h.lastRun().phase, 'idle');
  assert.equal(h.api.prompts().length, 1);
  assert.equal(h.api.posts('/abort').length, 0);
  h.dispose();
});

test('a sleeping attached tab keeps its paused question on reconnect and can answer', async () => {
  let creates = 0;
  const h = await harness({ responses: {
    create: () => {
      creates++;
      return creates === 1
        ? json(201, { id: 'session-1', artifact_id: 'art-1', stream_id: 'old', sse_ticket: 'first',
          attachments: [], attachment_revision: 0 })
        : json(201, { id: 'session-1', artifact_id: 'art-1', stream_id: 'new', sse_ticket: 'again',
          attachments: [], attachment_revision: 0 });
    },
    ticket: call => {
      const query = new URLSearchParams(call.query);
      return query.get('submission_id')
        ? json(404, { code: 'question_paused', stream_id: 'old', request_id: 'q1',
          submission_id: query.get('submission_id') })
        : json(201, { sse_ticket: 'ticket-2' });
    },
    prompt: () => acceptedSubmission()
  } });
  const first = await h.session.submit(attachedDraft('Change with file'));
  assert.equal(first.kind, 'accepted');
  const firstId = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  h.emit({ type: 'message_end',
    message: { role: 'user', content: [{ type: 'text', text: 'Change with file' }], timestamp: 1 },
    attachments: [{ id: 'file-1', name: 'notes.txt', mime_type: 'text/plain', size: 12 }],
    attachment_revision: 1, submission_id: firstId });
  h.questionCards.set('agent-interaction-q1', { querySelector: () => ({}) });
  h.emit({ type: 'jigsmith_interaction', kind: 'questions', blocking: true,
    requestId: 'q1', pending: true, submission_id: firstId });
  h.stream().fail();
  await h.ticks.advance(1000);
  await h.settle();
  const ticket = h.api.tickets()[0];
  assert.equal(new URLSearchParams(ticket.query).get('submission_id'), firstId);
  assert.equal(h.lastRun().phase, 'asking', 'the paused question is not mistaken for process loss');
  assert.equal(h.lastRun().sessionId, 'session-1');

  const detail = { sessionId: 'session-1', streamId: 'old', requestId: 'q1',
    questions: [{ id: 'title', question: 'Which title?' }],
    responseBody: { action: 'message', message: 'My answer' } };
  await h.page.document.dispatchEvent({ type: 'jigsmith:resume-question', detail });
  const result = await detail.response;
  assert.ok(result, 'the answer still reaches the paused waiter after reconnect');
  assert.equal(result.retired, true);
  assert.equal(creates, 2);
  assert.equal(h.queueRow.hidden(), false);
  assert.match(h.queueRow.prompt(), /Change with file/);
  assert.match(h.queueRow.prompt(), /My answer/);
  h.dispose();
});

test('a sleeping attached tab restores an unseen paused question from History and can answer', async () => {
  let creates = 0;
  let firstId = '';
  const h = await harness({ responses: {
    create: call => {
      const body = JSON.parse(call.body);
      if (body.history_question_stream) {
        return json(200, { id: 'session-1', stream_id: 'old', private_state: false, privacy_revision: 0,
          paused_question: { request_id: 'q1', submission_id: firstId,
            prompt: { message: 'Change with file', images: [], snippets: [],
            attachment_review_required: true }, html: '<form></form>', head: 7 } });
      }
      creates++;
      return creates === 1
        ? json(201, { id: 'session-1', artifact_id: 'art-1', stream_id: 'old', sse_ticket: 'first',
          attachments: [], attachment_revision: 0 })
        : json(201, { id: 'session-1', artifact_id: 'art-1', stream_id: 'new', sse_ticket: 'again',
          attachments: [], attachment_revision: 0 });
    },
    ticket: call => {
      const query = new URLSearchParams(call.query);
      return query.get('submission_id')
        ? json(404, { code: 'question_paused', stream_id: 'old', request_id: 'q1',
          submission_id: query.get('submission_id') })
        : json(201, { sse_ticket: 'ticket-2' });
    },
    prompt: () => acceptedSubmission()
  } });
  const first = await h.session.submit(attachedDraft('Change with file'));
  assert.equal(first.kind, 'accepted');
  firstId = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  h.emit({ type: 'message_end',
    message: { role: 'user', content: [{ type: 'text', text: 'Change with file' }], timestamp: 1 },
    attachments: [{ id: 'file-1', name: 'notes.txt', mime_type: 'text/plain', size: 12 }],
    attachment_revision: 1, submission_id: firstId });
  h.questionCards.set('agent-interaction-q1', { querySelector: selector => selector === 'form' ? {} : null });
  h.stream().fail();
  await h.ticks.advance(1000);
  await h.settle();
  const paused = h.api.creates().find(call => JSON.parse(call.body).history_question_stream);
  assert.ok(paused, 'paused History restores the unseen waiter');
  assert.equal(JSON.parse(paused.body).resume_session_id, 'session-1');
  assert.equal(JSON.parse(paused.body).history_question_stream, 'old');
  assert.equal(h.swaps.at(-1).text, '<form></form>');
  assert.equal(h.lastRun().phase, 'asking');
  assert.deepEqual([...h.lastRun().pending], ['q1']);
  assert.equal(h.stopHidden(), false);
  assert.equal(h.ticks.pending(), 0, 'no reconnect timer remains');

  const detail = { sessionId: 'session-1', streamId: 'old', requestId: 'q1',
    questions: [{ id: 'title', question: 'Which title?' }],
    responseBody: { action: 'message', message: 'My answer' } };
  await h.page.document.dispatchEvent({ type: 'jigsmith:resume-question', detail });
  const result = await detail.response;
  assert.equal(result.retired, true);
  assert.match(result.message, /Review/);
  assert.equal(h.api.prompts().length, 1);
  assert.equal(h.queueRow.hidden(), false);
  assert.match(h.queueRow.prompt(), /Change with file/);
  assert.match(h.queueRow.prompt(), /My answer/);
  h.dispose();
});

test('a missing paused question releases the conversation so History can continue it', async () => {
  let creates = 0;
  let historyAttempts = 0;
  const h = await harness({ responses: {
    create: call => {
      const body = JSON.parse(call.body);
      if (body.history_question_stream) {
        historyAttempts++;
        if (historyAttempts === 1) return json(503, { error: 'Unavailable' });
        return json(200, { id: 'session-1', stream_id: 'old', private_state: false, privacy_revision: 0,
          paused_question: { request_id: 'q1', prompt: { message: 'Plan meals', images: [], snippets: [] },
            html: '<form></form>', head: 7 } });
      }
      creates++;
      return json(201, { id: 'session-1', artifact_id: 'art-1', stream_id: 'old', sse_ticket: 'first',
        attachments: [], attachment_revision: 0 });
    },
    ticket: call => {
      const query = new URLSearchParams(call.query);
      return query.get('submission_id')
        ? json(404, { code: 'question_paused', stream_id: 'old', request_id: 'q1',
          submission_id: query.get('submission_id') })
        : json(201, { sse_ticket: 'ticket-2' });
    },
    prompt: () => acceptedSubmission()
  } });
  assert.equal((await h.session.submit(attachedDraft('Plan meals'))).kind, 'accepted');
  const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  h.emit({ type: 'message_end',
    message: { role: 'user', content: [{ type: 'text', text: 'Plan meals' }], timestamp: 1 },
    submission_id: id });
  h.questionCards.set('agent-interaction-q1', { querySelector: selector => selector === 'form' ? {} : null });
  h.stream().fail();
  await h.ticks.advance(1000);
  await h.settle();
  assert.equal(historyAttempts, 1);
  assert.ok(notices(h).some(text => /waiting question could not be restored/.test(text)));
  assert.equal(h.lastRun().sessionId, null, 'the stranded run is released for recovery');
  assert.equal(h.lastRun().phase, 'idle');
  assert.equal(h.stopHidden(), true);
  assert.equal(h.ticks.pending(), 0, 'no reconnect timer keeps retrying');

  const shown = await h.session.resume({
    conversationId: 'session-1',
    historyMessages: { ...historyBox(['Plan meals']), dataset: { pausedStream: 'old' } }
  });
  assert.equal(shown.kind, 'continued');
  assert.equal(h.lastRun().phase, 'asking');
  assert.deepEqual([...h.lastRun().pending], ['q1']);
  assert.equal(h.swaps.at(-1).text, '<form></form>');
  h.dispose();
});

test('a sleeping attached tab refuses another turn’s paused question marker', async () => {
  let tickets = 0;
  const h = await harness({ responses: {
    create: () => json(201, { id: 'session-1', artifact_id: 'art-1', stream_id: 'stream-1',
      sse_ticket: 'ticket-1', attachments: [], attachment_revision: 0 }),
    prompt: () => acceptedSubmission(),
    ticket: call => {
      const query = new URLSearchParams(call.query);
      tickets++;
      if (tickets === 1) {
        return json(404, { code: 'question_paused', stream_id: 'stream-1', request_id: 'q-other',
          submission_id: 'another-submission' });
      }
      return json(409, { process_lost: true, durable: false });
    }
  } });
  await h.session.submit(attachedDraft('My change'));
  const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  h.emit({ type: 'message_end', message: { role: 'user', content: 'My change', timestamp: 1 },
    submission_id: id });
  h.stream().fail();
  await h.ticks.advance(1000);
  await h.settle();
  const query = new URLSearchParams(h.api.tickets()[0].query);
  assert.equal(query.get('submission_id'), id);
  assert.equal(h.swaps.length, 0, 'another turn’s paused marker never mounts a card');
  assert.equal(h.lastRun().phase, 'idle');
  assert.equal(h.lastRun().sessionId, null, 'mismatch falls back to normal process-loss handling');
  h.dispose();
});

test('recovering an attached paused waiter rejects a History snapshot for another submission', async () => {
  let firstId = '';
  const h = await harness({ responses: {
    create: call => {
      const body = JSON.parse(call.body);
      if (body.history_question_stream) {
        return json(200, { id: 'session-1', stream_id: 'stream-1', private_state: false, privacy_revision: 0,
          paused_question: { request_id: 'q1', submission_id: 'another-submission',
            prompt: { message: 'Change with file', images: [], snippets: [],
              attachment_review_required: true }, html: '<form>wrong</form>', head: 7 } });
      }
      return json(201, { id: 'session-1', artifact_id: 'art-1', stream_id: 'stream-1',
        sse_ticket: 'ticket-1', attachments: [], attachment_revision: 0 });
    },
    prompt: () => acceptedSubmission(),
    ticket: call => {
      const query = new URLSearchParams(call.query);
      return query.get('submission_id')
        ? json(404, { code: 'question_paused', stream_id: 'stream-1', request_id: 'q1',
          submission_id: query.get('submission_id') })
        : json(201, { sse_ticket: 'ticket-2' });
    }
  } });
  await h.session.submit(attachedDraft('Change with file'));
  firstId = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  h.emit({ type: 'message_end', message: { role: 'user', content: 'Change with file', timestamp: 1 },
    submission_id: firstId });
  h.stream().fail();
  await h.ticks.advance(1000);
  await h.settle();
  assert.equal(h.swaps.length, 0, 'a History snapshot without matching submission ownership is refused');
  assert.equal(h.lastRun().sessionId, null);
  assert.equal(h.lastRun().phase, 'idle');
  assert.ok(notices(h).some(text => /waiting question could not be restored/.test(text)));
  h.dispose();
});

test('a stale ticket snapshot cannot erase a newer live question', async () => {
  const ticketGate = deferred();
  const h = await harness({ responses: {
    create: () => json(201, { id: 'session-1', artifact_id: 'art-1', stream_id: 'stream-1',
      sse_ticket: 'ticket-1', attachments: [], attachment_revision: 0 }),
    prompt: () => Promise.reject(new Error('network down')),
    ticket: call => {
      const query = new URLSearchParams(call.query);
      return query.get('submission_id') ? ticketGate.promise : json(201, { sse_ticket: 'ticket-2' });
    }
  } });
  let settled = null;
  const pending = h.session.submit(attachedDraft('Ask the new question')).then(result => {
    settled = result;
    return result;
  });
  await h.settle();
  const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  h.questionCards.set('agent-interaction-q-new', { querySelector: selector => selector === 'form' ? {} : null });
  h.stream().deliver({ type: 'jigsmith_interaction', kind: 'questions', blocking: true,
    requestId: 'q-new', pending: true, submission_id: id }, { id: 18 });
  await h.settle();
  assert.equal(h.lastRun().phase, 'asking');

  ticketGate.resolve(json(201, {
    sse_ticket: 'ticket-2', stream_id: 'stream-1', running: true, stream_sequence: 13,
    submission: { id, status: 'accepted', sequence: 18, pending_interactions: [] }
  }));
  await h.settle();
  assert.equal((await pending).kind, 'accepted');
  assert.equal(settled.kind, 'accepted');
  assert.equal(h.lastRun().phase, 'asking', 'the older snapshot does not clear the live question');
  assert.deepEqual([...h.lastRun().pending], ['q-new']);

  h.stream().deliver({ type: 'jigsmith_interaction', kind: 'questions', blocking: true,
    requestId: 'q-new', pending: false, submission_id: id }, { id: 19 });
  await h.settle();
  assert.equal(h.lastRun().phase, 'working');
  assert.deepEqual([...h.lastRun().pending], []);
  h.dispose();
});

test('a ticket interaction snapshot is ordered by stream sequence, not receipt sequence', async () => {
  let submissionId = '';
  const h = await harness({ responses: {
    create: () => json(201, { id: 'session-1', artifact_id: 'art-1', stream_id: 'stream-1',
      sse_ticket: 'ticket-1', attachments: [], attachment_revision: 0 }),
    prompt: () => acceptedSubmission(),
    ticket: call => {
      const query = new URLSearchParams(call.query);
      if (query.get('submission_id') !== submissionId) return json(201, { sse_ticket: 'ticket-2' });
      return json(201, {
        sse_ticket: 'ticket-2', stream_id: 'stream-1', running: true, stream_sequence: 18,
        submission: { id: submissionId, status: 'accepted', sequence: 1,
          pending_interactions: [{
            type: 'jigsmith_interaction', kind: 'questions', blocking: true,
            requestId: 'q-fresh', pending: true, submission_id: submissionId, revision: 1
          }] }
      });
    }
  } });
  h.questionCards.set('agent-interaction-q-fresh', {
    querySelector: selector => selector === 'form' || selector === 'legend' ? {} : null
  });
  await h.session.submit(attachedDraft('Unseen fresh question'));
  submissionId = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  h.stream().fail();
  await h.ticks.advance(1000);
  await h.settle();
  assert.equal(h.lastRun().phase, 'asking');
  assert.deepEqual([...h.lastRun().pending], ['q-fresh']);
  h.dispose();
});

test('an older unknown ticket cannot take back a newer accepted reconnect', async () => {
  const oldGate = deferred();
  const reconnectGate = deferred();
  let tickets = 0;
  let submissionId = '';
  const h = await harness({ responses: {
    create: () => json(201, { id: 'session-1', artifact_id: 'art-1', stream_id: 'stream-1',
      sse_ticket: 'ticket-1', attachments: [], attachment_revision: 0 }),
    prompt: () => Promise.reject(new Error('network down')),
    ticket: call => {
      const query = new URLSearchParams(call.query);
      if (!query.get('submission_id')) return json(201, { sse_ticket: 'ticket-2' });
      tickets++;
      return tickets === 1 ? oldGate.promise : reconnectGate.promise;
    }
  } });
  let settled = null;
  const pending = h.session.submit(attachedDraft('Keep the acceptance')).then(result => {
    settled = result;
    return result;
  });
  await h.settle();
  submissionId = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  assert.equal(tickets, 1);
  h.questionCards.set('agent-interaction-q-accepted', {
    querySelector: selector => selector === 'form' ? {} : null
  });
  h.stream().fail();
  await h.ticks.advance(1000);
  await h.settle();
  assert.equal(tickets, 2);

  reconnectGate.resolve(json(201, {
    sse_ticket: 'ticket-3', stream_id: 'stream-1', running: true, stream_sequence: 5,
    submission: { id: submissionId, status: 'accepted', sequence: 5,
      pending_interactions: [{
        type: 'jigsmith_interaction', kind: 'questions', blocking: true,
        requestId: 'q-accepted', pending: true, submission_id: submissionId, revision: 1
      }] }
  }));
  await h.settle();
  assert.equal(h.lastRun().phase, 'asking');

  oldGate.resolve(json(201, {
    sse_ticket: 'ticket-old', stream_id: 'stream-1', running: true, stream_sequence: 2,
    submission: { id: submissionId, status: 'unknown', sequence: 0, pending_interactions: [] }
  }));
  await h.settle();
  assert.equal((await pending).kind, 'accepted');
  assert.equal(settled.kind, 'accepted');
  assert.equal(h.lastRun().phase, 'asking');
  assert.deepEqual([...h.lastRun().pending], ['q-accepted']);
  assert.equal(notices(h).some(text => /may not have reached/.test(text)), false);
  assert.equal(h.finished.length, 0);
  h.emit({ type: 'jigsmith_interaction', kind: 'questions', blocking: true,
    requestId: 'q-accepted', pending: false, submission_id: submissionId });
  await h.settle();
  assert.equal(h.lastRun().phase, 'working');
  h.dispose();
});

test('recovering an unseen paused question retains earlier answers in review', async () => {
  let creates = 0;
  let firstId = '';
  const h = await harness({ responses: {
    create: call => {
      const body = JSON.parse(call.body);
      if (body.history_question_stream) {
        return json(200, { id: 'session-1', stream_id: 'old', private_state: false, privacy_revision: 0,
          paused_question: {
            request_id: 'q1', submission_id: firstId,
            prompt: { message: 'Change with file', images: [], snippets: [],
              attachment_review_required: true },
            previous: [{
              id: 'q-old', toolCallId: 'call-old',
              questions: [{ id: 'layout', question: 'Which old layout?' }],
              answers: [{ id: 'layout', selected: ['Grid'], text: '' }]
            }],
            html: '<form></form>', head: 7
          } });
      }
      creates++;
      return creates === 1
        ? json(201, { id: 'session-1', artifact_id: 'art-1', stream_id: 'old', sse_ticket: 'first',
          attachments: [], attachment_revision: 0 })
        : json(201, { id: 'session-1', artifact_id: 'art-1', stream_id: 'new', sse_ticket: 'again',
          attachments: [], attachment_revision: 0 });
    },
    ticket: call => {
      const query = new URLSearchParams(call.query);
      return query.get('submission_id')
        ? json(404, { code: 'question_paused', stream_id: 'old', request_id: 'q1',
          submission_id: query.get('submission_id') })
        : json(201, { sse_ticket: 'ticket-2' });
    },
    prompt: () => acceptedSubmission()
  } });
  await h.session.submit(attachedDraft('Change with file'));
  firstId = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  h.emit({ type: 'message_end', message: { role: 'user', content: 'Change with file', timestamp: 1 },
    attachments: [{ id: 'file-1', name: 'notes.txt', mime_type: 'text/plain', size: 12 }],
    attachment_revision: 1, submission_id: firstId });
  h.questionCards.set('agent-interaction-q1', {
    querySelector: selector => selector === 'form' ? {} : null
  });
  h.stream().fail();
  await h.ticks.advance(1000);
  await h.settle();
  assert.equal(h.lastRun().phase, 'asking');

  const detail = { sessionId: 'session-1', streamId: 'old', requestId: 'q1',
    questions: [{ id: 'title', question: 'Which new title?' }],
    responseBody: { action: 'answer', answers: [{ id: 'title', text: 'My title' }] } };
  await h.page.document.dispatchEvent(new CustomEvent('jigsmith:resume-question', { detail }));
  const result = await detail.response;
  assert.equal(result.retired, true);
  assert.match(h.queueRow.prompt(), /Which old layout\?/);
  assert.match(h.queueRow.prompt(), /Grid/);
  assert.match(h.queueRow.prompt(), /Which new title\?/);
  assert.match(h.queueRow.prompt(), /My title/);
  h.dispose();
});

test('a restored History question remains answerable after opening independently', async () => {
  const h = await harness({ responses: {
    create: call => {
      const body = JSON.parse(call.body);
      if (body.history_question_stream) {
        return json(200, { id: 'saved', stream_id: 'old', private_state: false, privacy_revision: 0,
          paused_question: { request_id: 'q1', prompt: { message: 'Plan meals', images: [], snippets: [] },
            previous: [{ id: 'q-old', toolCallId: 'call-old',
              questions: [{ id: 'diet', question: 'Which diet?' }],
              answers: [{ id: 'diet', selected: [], text: 'Vegetarian' }] }],
            html: '<form></form>', head: 5 } });
      }
      return json(201, { id: 'saved', stream_id: 'new', sse_ticket: 'again',
        private_state: false, privacy_revision: 0 });
    },
    prompt: () => json(202, { accepted: true })
  } });
  h.questionCards.set('agent-interaction-q1', { querySelector: () => ({}) });
  const shown = await h.session.resume({
    conversationId: 'saved',
    historyMessages: { ...historyBox(['Plan meals']), dataset: { pausedStream: 'old' } }
  });
  assert.equal(shown.kind, 'continued');
  assert.equal(h.lastRun().phase, 'asking');
  const detail = { sessionId: 'saved', streamId: 'old', requestId: 'q1',
    questions: [{ id: 'title', question: 'Which title?' }],
    responseBody: { action: 'message', message: 'Dinner' } };
  await h.page.document.dispatchEvent({ type: 'jigsmith:resume-question', detail });
  assert.ok((await detail.response).ok);
  assert.equal(h.api.prompts().length, 1);
  const body = h.api.promptBodies()[0];
  assert.match(body.message, /Plan meals/);
  assert.match(body.message, /Which diet\?/);
  assert.match(body.message, /Vegetarian/);
  assert.match(body.message, /Which title\?/);
  assert.match(body.message, /Dinner/);
  h.dispose();
});

test('a late matching acceptance after an unknown receipt restores question ownership and paused answers', async () => {
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
      attachments: [], attachment_revision: 0
    }),
    prompt: () => Promise.reject(new Error('network down')),
    ticket: call => {
      const query = new URLSearchParams(call.query);
      if (query.get('submission_id')) {
        return json(201, {
          sse_ticket: 'ticket-2', stream_id: 'stream-1', running: false, stream_sequence: 0,
          submission: { id: query.get('submission_id'), status: 'unknown', sequence: 0 }
        });
      }
      return json(201, { sse_ticket: 'ticket-2' });
    }
  } });
  const first = await h.session.submit(attachedDraft('Recover the question'));
  assert.equal(first.kind, 'held');
  assert.equal(h.finished.length, 1);
  assert.equal(h.finished[0].outcome, 'unknown');
  assert.equal(h.lastRun().phase, 'idle');
  const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];

  h.emit({ type: 'message_end',
    message: { role: 'user', content: [{ type: 'text', text: 'Recover the question' }], timestamp: 1 },
    submission_id: id });
  await h.settle();
  assert.equal(h.lastRun().phase, 'working');
  assert.equal(h.stopHidden(), false, 'late acceptance restores Stop');
  h.questionCards.set('agent-interaction-q1', { querySelector: selector => selector === 'form' ? {} : null });
  h.emit({ type: 'jigsmith_interaction', kind: 'questions', blocking: true,
    requestId: 'q1', pending: true, submission_id: id });
  await h.settle();
  assert.equal(h.lastRun().phase, 'asking');
  assert.deepEqual([...h.lastRun().pending], ['q1']);
  assert.equal(h.api.prompts().length, 1, 'late acceptance never retries the prompt');
  assert.equal(h.queueRow.hidden(), true);

  const detail = { sessionId: 'session-1', streamId: 'stream-1', requestId: 'q1',
    questions: [{ id: 'title', question: 'Which title?' }],
    responseBody: { action: 'message', message: 'My answer' } };
  await h.page.document.dispatchEvent(new CustomEvent('jigsmith:resume-question', { detail }));
  const result = await detail.response;
  assert.equal(result.retired, true);
  assert.match(result.message, /Review/);
  assert.equal(h.queueRow.hidden(), false, 'the recovered question stays in the waiting place');
  assert.equal(h.api.prompts().length, 1);
  h.dispose();
});

test('a recovered uncertain run stops and settles without advancing the queue or offering Undo', async () => {
  const ticketGate = deferred();
  let promptCalls = 0;
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
      attachments: [], attachment_revision: 0
    }),
    prompt: () => {
      promptCalls++;
      return promptCalls === 1 ? Promise.reject(new Error('network down')) : acceptedSubmission();
    },
    ticket: call => {
      const query = new URLSearchParams(call.query);
      if (query.get('submission_id')) return ticketGate.promise;
      return json(201, { sse_ticket: 'ticket-2' });
    }
  } });
  const first = h.session.submit(attachedDraft('First recovered'));
  await h.settle();
  const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  assert.equal((await h.session.submit(draft('Second waiting'))).kind, 'queued');
  ticketGate.resolve(json(201, {
    sse_ticket: 'ticket-2', stream_id: 'stream-1', running: false, stream_sequence: 0,
    submission: { id, status: 'unknown', sequence: 0 }
  }));
  assert.equal((await first).kind, 'held');
  assert.equal(h.queueRow.hidden(), false);
  assert.match(h.queueRow.status(), /Waiting for you to confirm/);

  h.emit({ type: 'message_end',
    message: { role: 'user', content: [{ type: 'text', text: 'First recovered' }], timestamp: 1 },
    submission_id: id });
  await h.settle();
  assert.equal(h.lastRun().phase, 'working');
  await h.page.byId('modify-stop').click();
  await h.settle();
  const abort = h.api.posts('/abort')[0];
  assert.ok(abort, 'Stop targets the recovered submission');
  assert.equal(new URLSearchParams(abort.query).get('submission_id'), id);
  assert.equal(new URLSearchParams(abort.query).get('stream_id'), 'stream-1');
  h.emit({ type: 'agent_settled', submission_id: id });
  await h.settle();
  assert.equal(h.finished.at(-1).outcome, 'stopped');
  assert.equal(h.finished.at(-1).complete, false);
  assert.equal(h.lastRun().phase, 'idle');
  assert.equal(h.queueRow.hidden(), false);
  assert.equal(h.api.prompts().length, 1, 'the queued change never sends itself');
  h.dispose();
});

test('process exit after a recovered late acceptance reconciles its uncertain submission', async () => {
  let lost = false;
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
      attachments: [], attachment_revision: 0
    }),
    prompt: () => Promise.reject(new Error('network down')),
    ticket: call => {
      const query = new URLSearchParams(call.query);
      if (!query.get('submission_id')) return json(201, { sse_ticket: 'ticket-2' });
      if (lost) return json(409, { process_lost: true, durable: false });
      return json(201, {
        sse_ticket: 'ticket-2', stream_id: 'stream-1', running: false, stream_sequence: 0,
        submission: { id: query.get('submission_id'), status: 'unknown', sequence: 0 }
      });
    }
  } });
  assert.equal((await h.session.submit(attachedDraft('Recover then exit'))).kind, 'held');
  assert.equal(h.finished.length, 1);
  const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  h.emit({ type: 'message_end',
    message: { role: 'user', content: [{ type: 'text', text: 'Recover then exit' }], timestamp: 1 },
    submission_id: id });
  await h.settle();
  assert.equal(h.lastRun().phase, 'working');
  lost = true;
  h.emit({ type: 'jigsmith_session_closed' });
  await h.settle();
  const lookups = h.api.tickets().filter(call => new URLSearchParams(call.query).get('submission_id') === id);
  assert.equal(lookups.length, 2, 'process exit looks up the recovered submission');
  assert.equal(new URLSearchParams(lookups[1].query).get('stream_id'), 'stream-1');
  assert.equal(h.lastRun().sessionId, null);
  assert.equal(h.lastRun().phase, 'idle');
  assert.equal(h.finished.at(-1).outcome, 'unknown');
  assert.equal(h.finished.at(-1).complete, false);
  assert.equal(h.api.prompts().length, 1);
  h.dispose();
});

test('a marked restart retains earlier answers and a queued change through a refused send', async () => {
  let headSeq = 7, cleared = false;
  const h = await harness({ beforeSend: async draft => {
    if (cleared && draft.marks.length) throw new Error('These marks have left the pen');
    return { headSeq, frameCurrent: true };
  }, responses: { create: () => json(201, { id: 'session-1', stream_id: 'old', sse_ticket: 'first' }) } });
  const mark = { id: 'm7', number: 7, generation: 1, versionSeq: 7, gesture: 'point',
    rect: { x: 1, y: 1, width: 4, height: 4 }, elements: [], note: 'Rename it' };
  await h.session.submit(draft('First change', [mark]));
  cleared = true;
  h.echo(h.api.promptBodies()[0].message);
  assert.equal((await h.session.submit(draft('Second change'))).kind, 'queued');
  h.emit({ type: 'tool_execution_end', toolCallId: 'a', result: { details: {
    jigsmith: 'questions_answered', questions: [{ id: 'view', question: 'Which layout?',
      options: [{ label: 'Grid', description: 'Two columns' }] }], answers: [{ id: 'view', selected: ['Grid'] }]
  } } });
  h.emit({ type: 'tool_execution_end', toolCallId: 'b', result: { details: {
    jigsmith: 'questions_answered', questions: [], message: 'Keep the colors'
  } } });
  h.questionCards.set('agent-interaction-q1', { querySelector: () => ({}) });
  h.emit({ type: 'jigsmith_interaction', kind: 'questions', requestId: 'q1', pending: true });
  h.emit({ type: 'jigsmith_question_paused', requestId: 'q1' });
  const reply = async (streamId, text) => {
    const detail = { sessionId: 'session-1', streamId, requestId: 'q1',
      questions: [{ id: 'title', question: 'Which title?' }],
      responseBody: { action: 'answer', answers: [{ id: 'title', text }] } };
    await h.page.document.dispatchEvent({ type: 'jigsmith:resume-question', detail });
    return detail.response;
  };
  headSeq = 8;
  assert.equal((await reply('old', 'First title')).ok, false);
  assert.equal(h.api.creates().length, 1);
  headSeq = 7;
  h.api.set('create', () => json(201, { id: 'session-1', stream_id: 'new', sse_ticket: 'again' }));
  h.api.set('prompt', () => json(429, { error: 'Try later' }));
  assert.equal((await reply('old', 'First title')).retryStream, 'new');
  assert.equal(h.lastRun().phase, 'asking');
  assert.equal(h.queueRow.prompt(), 'Second change');
  h.api.set('prompt', () => json(202));
  assert.ok((await reply('new', 'Final title')).ok);
  assert.equal(h.api.creates().length, 2);
  const body = h.api.promptBodies()[2];
  assert.deepEqual(body.snippets, h.api.promptBodies()[0].snippets);
  assert.match(body.message, /Grid.*Two columns.*Keep the colors.*Final title/s);
  assert.doesNotMatch(body.message, /First title/);
  assert.equal(h.queueRow.prompt(), 'Second change');
  h.dispose();
});

test('History preserves a paused question across a failed restore and restores the privacy override', async () => {
  const reports = [];
  const h = await harness({ privacy: { adopt: (...args) => reports.push(args) }, responses: {
    create: () => json(200, { id: 'saved', stream_id: 'old', private_state: true, privacy_revision: 2,
      paused_question: { request_id: 'q1', prompt: { message: 'Plan meals' }, html: '<form></form>', head: 5 } }),
    ticket: () => json(404, { code: 'question_paused', stream_id: 'old' }),
    restore: () => json(500)
  } });
  const historyMessages = { ...historyBox(['Plan meals']), dataset: { pausedStream: 'old' } };
  const request = { conversationId: 'saved', historyMessages, rollbackTo: 5, expectedHead: 7 };
  assert.equal((await h.session.resume(request)).kind, 'rejected');
  assert.equal(h.api.restores().length, 1);
  assert.equal(h.api.prompts().length, 0);
  h.api.set('restore', () => json(200));
  assert.equal((await h.session.resume(request)).kind, 'continued');
  assert.deepEqual(reports.at(-1), [true, 2]);
  assert.equal(h.lastRun().phase, 'asking');
  assert.equal(h.swaps.at(-1).text, '<form></form>');
  assert.ok(h.api.creates().every(call => JSON.parse(call.body).history_question_stream === 'old'));
  assert.equal(h.api.prompts().length, 0);
  h.dispose();
});

test('ordinary JSON sends keep no submission header or abort query', async () => {
  const h = await harness({ responses: {
    create: () => json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1' })
  } });
  const result = await h.session.submit(draft('Plain change'));
  assert.equal(result.kind, 'accepted');
  assert.deepEqual(h.api.promptHeaders()[0], {});
  await h.page.byId('modify-stop').click();
  await h.settle();
  assert.equal(h.api.posts('/abort')[0].query, '');
  h.dispose();
});

test('an attached draft names its send before HTTP and matches early SSE events', async () => {
  const promptGate = deferred();
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1',
      stream_id: 'stream-1', running: false, stream_sequence: 0
    }),
    prompt: () => promptGate.promise
  } });
  const pending = h.session.submit(attachedDraft('Make it blue'));
  await h.settle();
  assert.equal(h.api.prompts().length, 1, 'HTTP left only after the id was chosen');
  const headers = h.api.promptHeaders()[0];
  const id = headers['X-Jigsmith-Submission-ID'];
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const query = new URLSearchParams(h.api.prompts()[0].query);
  assert.equal(query.get('idle_only'), '1');
  assert.equal(query.get('stream_id'), 'stream-1');
  assert.equal(query.get('submission_id'), null);
  const multipart = multipartOf(h.api.prompts()[0]);
  assert.equal(multipart.request.message, 'Make it blue');
  assert.equal(multipart.request.attachment_revision, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(multipart.request.attachments)), [{ id: 'file-1' }]);
  assert.equal(multipart.files.length, 0);

  h.emit({ type: 'message_end', message: { role: 'user', content: 'Make it blue', timestamp: 11 }, submission_id: id });
  h.emit({ type: 'agent_settled', submission_id: id });
  await h.settle();
  assert.equal(h.finished.length, 1);
  assert.equal(h.finished[0].outcome, 'done');
  assert.equal(h.finished[0].complete, true);
  const bubbles = h.page.byId('messages').children.filter(node => node.classList?.contains('modify-message-user'));
  assert.equal(bubbles.length, 1);

  promptGate.resolve(acceptedSubmission());
  const result = await pending;
  await h.settle();
  assert.equal(result.kind, 'accepted');
  assert.equal(h.finished.length, 1, 'a late HTTP answer does not reopen a finished run');
  assert.equal(h.lastRun().phase, 'idle');
  assert.equal(h.api.prompts().length, 1);
  h.dispose();
});

test('a lost attached prompt answer refreshes through the ticket and holds the queue', async () => {
  const ticketGate = deferred();
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
    }),
    prompt: () => Promise.reject(new Error('network down')),
    ticket: call => {
      const query = new URLSearchParams(call.query);
      if (query.get('submission_id')) return ticketGate.promise;
      return json(201, { sse_ticket: 'ticket-2' });
    }
  } });
  const first = h.session.submit(attachedDraft('First attached change'));
  await h.settle();
  const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  assert.ok(id);
  const queued = await h.session.submit(attachedDraft('Second queued change'));
  assert.equal(queued.kind, 'queued');
  const ticketCall = h.api.tickets().find(call => new URLSearchParams(call.query).get('submission_id') === id);
  assert.ok(ticketCall, 'the lost answer asks the existing ticket');
  assert.equal(new URLSearchParams(ticketCall.query).get('stream_id'), 'stream-1');

  ticketGate.resolve(json(201, {
    sse_ticket: 'ticket-2', running: true, stream_sequence: 1,
    submission: { id, status: 'accepted', sequence: 1 }
  }));
  const result = await first;
  await h.settle();
  assert.equal(result.kind, 'accepted');
  assert.equal(h.lastRun().phase, 'working');
  assert.equal(h.queueRow.hidden(), false);
  assert.equal(h.queueRow.status(), 'Waiting for you to confirm sending this change.');

  h.emit({ type: 'message_end', message: { role: 'user', content: 'First attached change', timestamp: 1 }, submission_id: id });
  h.emit({ type: 'agent_settled', submission_id: id });
  await h.settle();
  assert.equal(h.finished.length, 1);
  assert.equal(h.finished[0].complete, false, 'a lost answer is not a complete stream');
  assert.equal(h.queueRow.hidden(), false);
  assert.equal(h.api.prompts().length, 1, 'the queued change never sends itself after uncertainty');
  h.dispose();
});

test('an uncertain attached draft reuses its exact id and frozen wire on retry', async () => {
  let promptCalls = 0;
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
    }),
    prompt: () => {
      promptCalls++;
      if (promptCalls === 1) return Promise.reject(new Error('network down'));
      return acceptedSubmission();
    },
    ticket: call => {
      const query = new URLSearchParams(call.query);
      if (query.get('submission_id')) return json(503, { error: 'unavailable' });
      return json(201, { sse_ticket: 'ticket-2' });
    }
  } });
  const first = await h.session.submit(attachedDraft('Retry me'));
  assert.equal(first.kind, 'held');
  assert.equal(h.finished[0].outcome, 'unknown');
  const firstCall = h.api.prompts()[0];
  const firstId = firstCall.headers['X-Jigsmith-Submission-ID'];

  const second = await h.session.submit(attachedDraft('Retry me'));
  assert.equal(second.kind, 'accepted');
  assert.equal(h.api.prompts().length, 2);
  const secondCall = h.api.prompts()[1];
  assert.equal(secondCall.headers['X-Jigsmith-Submission-ID'], firstId, 'unchanged retry keeps the id');
  assert.equal(secondCall.body.get('request'), firstCall.body.get('request'),
    'unchanged retry keeps the exact frozen request JSON');
  h.dispose();
});

test('an edited attached draft starts a new submission id', async () => {
  let promptCalls = 0;
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
    }),
    prompt: () => {
      promptCalls++;
      return promptCalls === 1 ? Promise.reject(new Error('lost')) : acceptedSubmission();
    },
    ticket: call => {
      const query = new URLSearchParams(call.query);
      if (query.get('submission_id')) return json(503, { error: 'unavailable' });
      return json(201, { sse_ticket: 'ticket-2' });
    }
  } });
  const first = await h.session.submit(attachedDraft('Original words'));
  assert.equal(first.kind, 'held');
  const firstId = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  const second = await h.session.submit(attachedDraft('Changed words'));
  assert.equal(second.kind, 'accepted');
  const secondId = h.api.promptHeaders()[1]['X-Jigsmith-Submission-ID'];
  assert.notEqual(secondId, firstId, 'a material edit is a new intent');
  h.dispose();
});

test('a queued attached draft keeps its own id and one bounded slot while admission waits', async () => {
  const firstGate = deferred();
  let promptCalls = 0;
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
    }),
    prompt: () => {
      promptCalls++;
      return promptCalls === 1 ? firstGate.promise : acceptedSubmission();
    }
  } });
  const first = h.session.submit(attachedDraft('First attached'));
  await h.settle();
  const firstId = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  const queued = await h.session.submit(attachedDraft('Second attached'));
  assert.equal(queued.kind, 'queued');
  const third = await h.session.submit(attachedDraft('Third attached'));
  assert.equal(third.kind, 'rejected', 'the one slot stays reserved through admission');
  assert.equal(h.api.prompts().length, 1);

  firstGate.resolve(acceptedSubmission());
  await first;
  h.emit({ type: 'message_end', message: { role: 'user', content: 'First attached', timestamp: 1 }, submission_id: firstId });
  h.emit({ type: 'agent_settled', submission_id: firstId });
  await h.settle();
  await h.settle();
  assert.equal(h.api.prompts().length, 2, 'a clean settle advances the queued attachment');
  const secondId = h.api.promptHeaders()[1]['X-Jigsmith-Submission-ID'];
  assert.ok(secondId);
  assert.notEqual(secondId, firstId, 'each queued intent has its own id');
  assert.equal(h.api.promptBodies()[1].message, 'Second attached');
  h.dispose();
});

test('a definitively refused attached send keeps its draft and the next send uses a new id', async () => {
  let promptCalls = 0;
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
    }),
    prompt: () => {
      promptCalls++;
      if (promptCalls === 1) return json(409, { error: 'Not accepted' }, { 'X-Jigsmith-Submission-Status': 'refused' });
      return acceptedSubmission();
    }
  } });
  const first = await h.session.submit(attachedDraft('Try once'));
  assert.equal(first.kind, 'rejected');
  assert.match(first.message, /Not accepted/);
  assert.equal(h.api.prompts().length, 1);
  const firstId = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  const second = await h.session.submit(attachedDraft('Try once'));
  assert.equal(second.kind, 'accepted');
  assert.notEqual(h.api.promptHeaders()[1]['X-Jigsmith-Submission-ID'], firstId,
    'a definitive refusal makes rotation safe');
  h.dispose();
});

test('a foreign turn or question is not attributed to an attached run', async () => {
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
    }),
    prompt: () => acceptedSubmission()
  } });
  const result = await h.session.submit(attachedDraft('Attached change'));
  assert.equal(result.kind, 'accepted');
  const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];

  h.emit({ type: 'message_end', message: { role: 'user', content: 'Attached change', timestamp: 1 }, submission_id: 'other-submission' });
  h.emit({ type: 'agent_settled', submission_id: 'other-submission' });
  h.emit({ type: 'jigsmith_interaction', kind: 'questions', blocking: true, requestId: 'q-foreign', pending: true, submission_id: 'other-submission' });
  await h.settle();
  assert.equal(h.finished.length, 0, 'a foreign turn does not close our run');
  assert.equal(h.lastRun().phase, 'working', 'a foreign question does not put our run in asking');
  assert.equal(h.lastRun().pending.includes('q-foreign'), true);

  h.emit({ type: 'message_end', message: { role: 'user', content: 'Attached change', timestamp: 2 }, submission_id: id });
  h.emit({ type: 'agent_settled', submission_id: id });
  await h.settle();
  assert.equal(h.finished.length, 1);
  assert.equal(h.finished[0].complete, false, 'the foreign echo made this run external');
  assert.equal(h.lastRun().phase, 'asking', 'our settlement does not clear a foreign question');
  assert.equal(h.lastRun().pending.includes('q-foreign'), true);
  h.dispose();
});

test('Stop names the attached run and settles as stopped', async () => {
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-9'
    }),
    prompt: () => acceptedSubmission()
  } });
  const result = await h.session.submit(attachedDraft('Stop me'));
  assert.equal(result.kind, 'accepted');
  const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  await h.page.byId('modify-stop').click();
  await h.settle();
  const abort = h.api.posts('/abort')[0];
  assert.ok(abort);
  const query = new URLSearchParams(abort.query);
  assert.equal(query.get('stream_id'), 'stream-9');
  assert.equal(query.get('submission_id'), id);

  h.emit({ type: 'agent_settled', submission_id: id });
  await h.settle();
  assert.equal(h.finished[0].outcome, 'stopped');
  h.dispose();
});

test('a trimmed reconnect resolves an attached run through the existing ticket and holds the queue', async () => {
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-7'
    }),
    prompt: () => acceptedSubmission(),
    ticket: call => {
      const query = new URLSearchParams(call.query);
      if (query.get('submission_id')) {
        return json(201, {
          sse_ticket: 'ticket-2', stream_id: 'stream-7', running: false, stream_sequence: 6,
          submission: { id: query.get('submission_id'), status: 'done', sequence: 6 }
        });
      }
      return json(201, { sse_ticket: 'ticket-2' });
    }
  } });
  await h.session.submit(attachedDraft('First attached'));
  const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  await h.session.submit(draft('Queued ordinary'));
  h.emit({ type: 'message_end', message: { role: 'user', content: 'First attached', timestamp: 1 }, submission_id: id });
  h.stream().fail();
  await h.ticks.advance(1000);
  await h.settle();
  const ticket = h.api.tickets().find(call => new URLSearchParams(call.query).get('submission_id'));
  assert.ok(ticket);
  assert.equal(new URLSearchParams(ticket.query).get('stream_id'), 'stream-7');
  assert.equal(h.finished.length, 1);
  assert.equal(h.finished[0].outcome, 'done');
  assert.equal(h.finished[0].complete, false, 'trimmed replay cannot prove a complete run');
  assert.equal(h.externalChanges.length > 0, true, 'the page refreshes the settled artifact');
  assert.equal(h.queueRow.hidden(), false);
  assert.equal(h.queueRow.sendHidden(), false, 'the held change waits for the person');
  assert.equal(h.api.prompts().length, 1, 'the queued change never advances automatically');
  h.dispose();
});


// --- bounded submission requests and late evidence (Exh-b81t) ---------------

test('an attached prompt whose headers never arrive times out and is held as uncertain', async () => {
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
    }),
    prompt: () => new Promise(() => {}),
    ticket: () => json(201, { sse_ticket: 'ticket-2' })
  } });
  let settled = null;
  const pending = h.session.submit(attachedDraft('Never answers')).then(result => { settled = result; return result; });
  await h.settle();
  const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  assert.ok(id);
  assert.equal(settled, null, 'no headers have arrived yet');

  await h.ticks.advance(60000);
  await h.settle();
  const result = await pending;
  assert.equal(result.kind, 'held');
  assert.match(result.message, /may not have reached/);
  assert.equal(h.finished[0].outcome, 'unknown');
  assert.equal(h.finished[0].complete, false);
  assert.equal(h.api.prompts().length, 1);
  const ticket = h.api.tickets().find(call => new URLSearchParams(call.query).get('submission_id') === id);
  assert.ok(ticket, 'the lost answer refreshes through the ticket');
  assert.equal(new URLSearchParams(ticket.query).get('stream_id'), 'stream-1');
  assert.ok(notices(h).some(text => /may not have reached/.test(text)));
  assert.equal(h.ticks.pending(), 0);
  h.dispose();
});

for (const loss of ['reject', 'timeout']) {
  for (const evidence of ['echo', 'settled']) {
    test(`a late prompt ${loss} after matching ${evidence} stays accepted`, async () => {
      const gate = deferred();
      const h = await harness({ responses: {
        create: () => json(201, {
          id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
        }),
        prompt: () => gate.promise,
        ticket: call => {
          const query = new URLSearchParams(call.query);
          if (query.get('submission_id')) return json(503, { error: 'unavailable' });
          return json(201, { sse_ticket: 'ticket-2' });
        }
      } });
      let settled = null;
      const pending = h.session.submit(attachedDraft('Change the heading')).then(result => { settled = result; return result; });
      await h.settle();
      const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
      assert.ok(id);

      h.emit({ type: 'message_end', message: { role: 'user', content: 'Change the heading', timestamp: 11 }, submission_id: id });
      if (evidence === 'settled') h.emit({ type: 'agent_settled', submission_id: id });
      await h.settle();
      if (evidence === 'settled') {
        assert.equal(h.finished.length, 1);
        assert.equal(h.finished[0].outcome, 'done');
        assert.equal(h.finished[0].complete, true);
        assert.equal(h.lastRun().phase, 'idle');
      } else {
        assert.equal(h.finished.length, 0);
        assert.equal(h.lastRun().phase, 'sending');
      }

      if (loss === 'reject') gate.reject(new Error('network down'));
      else await h.ticks.advance(60000);
      await h.settle();
      const result = await pending;
      assert.equal(result.kind, 'accepted');
      assert.equal(settled.kind, 'accepted');
      assert.equal(h.api.prompts().length, 1);
      assert.equal(notices(h).some(text => /may not have reached/.test(text)), false,
        'positive matching SSE evidence is not downgraded by the late loss');
      assert.equal(h.api.tickets().some(call => new URLSearchParams(call.query).get('submission_id') === id), false,
        'matching evidence needs no ticket refresh');

      if (evidence === 'echo') {
        assert.equal(h.lastRun().phase, 'working');
        h.emit({ type: 'agent_settled', submission_id: id });
        await h.settle();
      }
      assert.equal(h.finished.length, 1);
      assert.equal(h.finished[0].outcome, 'done');
      assert.equal(h.finished[0].complete, true);
      assert.equal(h.ticks.pending(), 0);
      h.dispose();
    });
  }
}

test('matching SSE evidence arriving during a ticket wait is not downgraded by an unknown ticket', async () => {
  const ticketGate = deferred();
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
    }),
    prompt: () => Promise.reject(new Error('network down')),
    ticket: call => {
      const query = new URLSearchParams(call.query);
      if (query.get('submission_id')) return ticketGate.promise;
      return json(201, { sse_ticket: 'ticket-2' });
    }
  } });
  let settled = null;
  const pending = h.session.submit(attachedDraft('Second evidence')).then(result => { settled = result; return result; });
  await h.settle();
  const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  assert.ok(id);
  assert.equal(settled, null, 'the ticket refresh is still pending');

  h.emit({ type: 'message_end', message: { role: 'user', content: 'Second evidence', timestamp: 11 }, submission_id: id });
  h.emit({ type: 'agent_settled', submission_id: id });
  await h.settle();
  assert.equal(h.finished.length, 1);
  assert.equal(h.finished[0].outcome, 'done');
  assert.equal(h.finished[0].complete, true);

  ticketGate.resolve(json(503, { error: 'unavailable' }));
  await h.settle();
  const result = await pending;
  assert.equal(result.kind, 'accepted');
  assert.equal(notices(h).some(text => /may not have reached/.test(text)), false);
  assert.equal(h.finished.length, 1);
  assert.equal(h.finished[0].complete, true);
  h.dispose();
});

test('a refusal with a stalled body still refuses within the prompt deadline', async () => {
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
    }),
    prompt: () => ({
      ok: false,
      status: 409,
      headers: { get: name => String(name).toLowerCase() === 'x-jigsmith-submission-status' ? 'refused' : null },
      json: () => new Promise(() => {})
    })
  } });
  let settled = null;
  const pending = h.session.submit(attachedDraft('Refuse me')).then(result => { settled = result; return result; });
  await h.settle();
  const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  assert.ok(id);
  assert.equal(settled, null, 'the refusal body read is still pending');

  await h.ticks.advance(60000);
  await h.settle();
  const result = await pending;
  assert.equal(result.kind, 'rejected');
  assert.match(result.message, /could not accept/);
  assert.equal(h.lastRun().phase, 'idle');
  assert.equal(h.api.tickets().some(call => new URLSearchParams(call.query).get('submission_id') === id), false,
    'a definitive refusal does not ask the ticket');
  assert.equal(h.ticks.pending(), 0);

  h.api.set('prompt', () => acceptedSubmission());
  const next = await h.session.submit(attachedDraft('Refuse me'));
  assert.equal(next.kind, 'accepted');
  assert.notEqual(h.api.promptHeaders()[1]['X-Jigsmith-Submission-ID'], id,
    'a definitive refusal allows a new submission id');
  h.dispose();
});

test('a submission ticket body read is bounded by the ticket deadline', async () => {
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
    }),
    prompt: () => Promise.reject(new Error('network down')),
    ticket: call => {
      const query = new URLSearchParams(call.query);
      if (query.get('submission_id')) {
        return {
          ok: true,
          status: 201,
          headers: { get: () => null },
          json: () => new Promise(() => {})
        };
      }
      return json(201, { sse_ticket: 'ticket-2' });
    }
  } });
  let settled = null;
  const pending = h.session.submit(attachedDraft('Lost answer')).then(result => { settled = result; return result; });
  await h.settle();
  const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  assert.ok(id);
  const ticket = h.api.tickets().find(call => new URLSearchParams(call.query).get('submission_id') === id);
  assert.ok(ticket);
  assert.equal(settled, null, 'the ticket response body is still pending');

  await h.ticks.advance(10000);
  await h.settle();
  const result = await pending;
  assert.equal(result.kind, 'held');
  assert.equal(h.finished[0].outcome, 'unknown');
  assert.equal(h.finished[0].complete, false);
  assert.ok(notices(h).some(text => /may not have reached/.test(text)));
  assert.equal(h.ticks.pending(), 0);
  h.dispose();
});

for (const [kind, makeDraft] of [['ordinary', () => draft('Plain answer')], ['attached', () => attachedDraft('Attached answer')]]) {
  test(`a ${kind} prompt resolves on 202 headers without waiting for its body`, async () => {
    let bodyRead = false;
    const h = await harness({ responses: {
      create: () => json(201, {
        id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
      }),
      prompt: () => ({
        ok: true,
        status: 202,
        headers: { get: name => String(name).toLowerCase() === 'x-jigsmith-submission-status' ? 'accepted' : null },
        json: () => { bodyRead = true; return new Promise(() => {}); }
      })
    } });
    const result = await h.session.submit(makeDraft());
    assert.equal(result.kind, 'accepted');
    assert.equal(bodyRead, false, 'a success body is never read');
    assert.equal(h.ticks.pending(), 0, 'the prompt deadline is cleared when its headers arrive');
    h.dispose();
  });
}

test('a queued attached entry is not lost while its headers wait for a newer draft', async () => {
  const secondGate = deferred();
  let promptCalls = 0;
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
    }),
    prompt: () => {
      promptCalls++;
      if (promptCalls === 1) return json(202, { accepted: true });
      return secondGate.promise;
    },
    ticket: call => {
      const query = new URLSearchParams(call.query);
      if (query.get('submission_id')) return json(503, { error: 'unavailable' });
      return json(201, { sse_ticket: 'ticket-2' });
    }
  } });
  assert.equal((await h.session.submit(draft('First ordinary'))).kind, 'accepted');
  assert.equal((await h.session.submit(attachedDraft('Queued attached'))).kind, 'queued');
  h.echo('First ordinary');
  h.emit({ type: 'agent_settled' });
  await h.settle();
  await h.settle();
  assert.equal(h.api.prompts().length, 2, 'the queued attached send left');
  const secondId = h.api.promptHeaders()[1]['X-Jigsmith-Submission-ID'];
  assert.ok(secondId);
  assert.equal(h.queueRow.hidden(), false, 'the queued entry stays reserved while its headers wait');
  assert.equal(h.queueRow.prompt(), 'Queued attached — files: notes.txt');

  const newer = await h.session.submit(attachedDraft('Newer attached'));
  assert.equal(newer.kind, 'rejected');
  assert.match(newer.message, /already waiting/);
  assert.equal(h.api.prompts().length, 2, 'the newer draft cannot displace or send the queued entry');
  assert.equal(h.queueRow.prompt(), 'Queued attached — files: notes.txt');

  secondGate.reject(new Error('network down'));
  await h.settle();
  await h.settle();
  assert.equal(h.queueRow.hidden(), false);
  assert.equal(h.queueRow.prompt(), 'Queued attached — files: notes.txt');
  assert.equal(h.queueRow.status(), 'The request may not have reached the agent. Check the conversation before sending it again.');
  assert.equal(h.queueRow.restoreHidden(), false);
  await h.queueRow.restore();
  assert.equal(h.restored.at(-1).text, 'Queued attached');
  assert.equal(h.api.prompts().length, 2);
  h.dispose();
});

// --- smaller browser attachment transport (Exh-b81t) -----------------------

test('a mixed selection sends saved ids and new files in draft order as multipart', async () => {
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
      attachments: [{ id: 'saved-1', name: 'shot.png', mime_type: 'image/png', size: 10 }],
      attachment_revision: 4
    })
  } });
  const csv = new File(['a,b\n1,2\n'], 'rows.csv', { type: 'text/csv' });
  const notes = new File(['hello'], 'notes.txt', { type: 'text/plain' });
  const mark = { id: 'm1', number: 1, generation: 1, versionSeq: 7, gesture: 'point',
    rect: { x: 0, y: 0, width: 1, height: 1 }, elements: [], detached: false, note: 'Rename this' };
  const result = await h.session.submit({
    ...draft('Compare these', [mark]),
    id: 'mixed-draft', attachmentRevision: 4,
    attachments: [
      { id: 'saved-1', name: 'shot.png', mime_type: 'image/png', size: 10 },
      { file: csv, name: 'rows.csv', mime_type: 'text/csv', size: 8 },
      { file: notes, name: 'notes.txt', mime_type: 'text/plain', size: 5 }
    ]
  });
  assert.equal(result.kind, 'accepted');
  const call = h.api.prompts()[0];
  assert.ok(call.headers['X-Jigsmith-Submission-ID']);
  const { request, files } = multipartOf(call);
  assert.equal(request.message, 'Compare these\nMark 1: Rename this');
  assert.equal(request.attachment_revision, 4);
  assert.deepEqual(JSON.parse(JSON.stringify(request.attachments)),
    [{ id: 'saved-1' }, { file: 0 }, { file: 1 }]);
  assert.deepEqual(files.map(file => [file.name, file.type, file.size]), [
    ['rows.csv', 'text/csv', 8],
    ['notes.txt', 'text/plain', 5]
  ]);
  assert.equal(await files[0].text(), 'a,b\n1,2\n');
  assert.equal(await files[1].text(), 'hello');
  h.dispose();
});

test('an explicit empty selection clears active files through multipart, then stays JSON when none are active', async () => {
  const seen = [];
  const h = await harness({ onAttachments: state => seen.push(state), responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
      attachments: [{ id: 'att-1', name: 'one.txt', mime_type: 'text/plain', size: 3 }],
      attachment_revision: 2
    })
  } });
  const clear = await h.session.submit({
    ...draft('Use none'), attachmentRevision: 2, attachments: []
  });
  assert.equal(clear.kind, 'accepted');
  const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  assert.ok(id);
  const { request, files } = multipartOf(h.api.prompts()[0]);
  assert.deepEqual(JSON.parse(JSON.stringify(request.attachments)), []);
  assert.equal(request.attachment_revision, 2);
  assert.equal(files.length, 0);

  h.emit({ type: 'message_end', message: { role: 'user', content: 'Use none', timestamp: 1 },
    attachments: [], attachment_revision: 3, attachments_inherited: false, submission_id: id });
  h.emit({ type: 'agent_settled', submission_id: id });
  await h.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(seen.at(-1))), { attachments: [], revision: 3 });

  const next = await h.session.submit({
    ...draft('After clearing'), attachmentRevision: 3, attachments: []
  });
  assert.equal(next.kind, 'accepted');
  assert.equal(typeof h.api.prompts()[1].body, 'string');
  const body = JSON.parse(h.api.prompts()[1].body);
  assert.equal(body.message, 'After clearing');
  assert.equal('attachments' in body, false);
  assert.equal('attachment_revision' in body, false);
  assert.deepEqual(h.api.promptHeaders()[1], {});
  h.dispose();
});

test('a changed File with the same name rotates the id, while an unchanged retry freezes its request including timezone', async () => {
  let zone = 'UTC';
  const intl = { DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: zone }) }) };
  let promptCalls = 0;
  const h = await harness({ intl, responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
    }),
    prompt: () => {
      promptCalls++;
      if (promptCalls === 1) return Promise.reject(new Error('network down'));
      return acceptedSubmission();
    },
    ticket: call => {
      const query = new URLSearchParams(call.query);
      if (query.get('submission_id')) return json(503, { error: 'unavailable' });
      return json(201, { sse_ticket: 'ticket-2' });
    }
  } });
  const firstFile = new File(['same bytes'], 'rows.csv', { type: 'text/csv' });
  const hiddenMark = draft('Retry me');
  const snapshot = {
    ...hiddenMark, id: 'frozen-draft', attachmentRevision: 0,
    attachments: [{ file: firstFile, name: 'rows.csv', mime_type: 'text/csv', size: 10 }]
  };
  const first = await h.session.submit(snapshot);
  assert.equal(first.kind, 'held');
  const firstCall = h.api.prompts()[0];
  const firstId = firstCall.headers['X-Jigsmith-Submission-ID'];
  assert.equal(JSON.parse(firstCall.body.get('request')).time_zone, 'UTC');

  zone = 'Europe/Oslo';
  const retry = await h.session.submit(snapshot);
  assert.equal(retry.kind, 'accepted');
  const secondCall = h.api.prompts()[1];
  assert.equal(secondCall.headers['X-Jigsmith-Submission-ID'], firstId);
  assert.equal(secondCall.body.get('request'), firstCall.body.get('request'),
    'the retry keeps the original request JSON, including its timezone');
  assert.equal(await multipartOf(secondCall).files[0].text(), 'same bytes');

  const otherFile = new File(['same bytes'], 'rows.csv', { type: 'text/csv' });
  h.emit({ type: 'message_end', message: { role: 'user', content: 'Retry me', timestamp: 1 },
    submission_id: secondCall.headers['X-Jigsmith-Submission-ID'] });
  h.emit({ type: 'agent_settled', submission_id: secondCall.headers['X-Jigsmith-Submission-ID'] });
  await h.settle();

  const changed = await h.session.submit({
    ...snapshot, attachments: [{ file: otherFile, name: 'rows.csv', mime_type: 'text/csv', size: 10 }]
  });
  assert.equal(changed.kind, 'accepted');
  assert.notEqual(h.api.promptHeaders()[2]['X-Jigsmith-Submission-ID'], firstId,
    'another File with the same filename is a different intent');
  h.dispose();
});

test('a queued selection keeps its files and marks when held by a stale cross-tab revision', async () => {
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
      attachments: [{ id: 'att-1', name: 'shot.png', mime_type: 'image/png', size: 10 }],
      attachment_revision: 1
    })
  } });
  const first = await h.session.submit({
    ...draft('First change'), attachmentRevision: 1,
    attachments: [{ id: 'att-1', name: 'shot.png', mime_type: 'image/png', size: 10 }]
  });
  assert.equal(first.kind, 'accepted');
  const firstId = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  const mark = { id: 'm2', number: 2, generation: 1, versionSeq: 7, gesture: 'point',
    rect: { x: 0, y: 0, width: 1, height: 1 }, elements: [], detached: false, note: 'Keep this' };
  const queued = await h.session.submit({
    ...draft('Second queued', [mark]), id: 'queued-stale', attachmentRevision: 1,
    attachments: [{ id: 'att-1', name: 'shot.png', mime_type: 'image/png', size: 10 }]
  });
  assert.equal(queued.kind, 'queued');

  h.emit({ type: 'message_end', message: { role: 'user', content: 'Another change', timestamp: 5 },
    attachments: [{ id: 'att-2', name: 'other.csv', mime_type: 'text/csv', size: 12 }],
    attachment_revision: 2 });
  assert.equal(h.queueRow.status(), 'Waiting for you to confirm sending this change.');
  assert.equal(h.queueRow.sendHidden(), true);

  h.emit({ type: 'message_end', message: { role: 'user', content: 'First change', timestamp: 1 },
    submission_id: firstId });
  h.emit({ type: 'agent_settled', submission_id: firstId });
  await h.settle();
  assert.equal(h.api.prompts().length, 1, 'the stale queued change does not send itself');

  await h.queueRow.restore();
  assert.equal(h.restored.length, 1);
  assert.equal(h.restored[0].attachmentRevision, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(h.restored[0].attachments)),
    [{ id: 'att-1', name: 'shot.png', mime_type: 'image/png', size: 10 }]);
  assert.equal(h.restored[0].marks.length, 1);
  assert.equal(h.restored[0].marks[0].note, 'Keep this');
  const held = await h.session.submit(h.restored[0]);
  assert.equal(held.kind, 'held');
  assert.equal(h.api.prompts().length, 1, 'a stale fresh selection is held before HTTP');

  const updated = await h.session.submit({
    ...h.restored[0], attachmentRevision: 2,
    attachments: [{ id: 'att-2', name: 'other.csv', mime_type: 'text/csv', size: 12 }]
  });
  assert.equal(updated.kind, 'accepted');
  const { request } = multipartOf(h.api.prompts()[1]);
  assert.equal(request.attachment_revision, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(request.attachments)), [{ id: 'att-2' }]);
  h.dispose();
});

test('a queued change shows compact safe file names while keeping its text and restored names', async () => {
  const h = await harness();
  await h.session.submit(draft('First change'));
  const longBase = 'A'.repeat(40) + '.csv';
  const originalNames = ['folder/' + longBase, 'bad\nname.txt', 'shot.png'];
  const attachments = [
    { id: 'att-1', name: originalNames[0], mime_type: 'text/csv', size: 44 },
    { id: 'att-2', name: originalNames[1], mime_type: 'text/plain', size: 4 },
    { id: 'att-3', name: originalNames[2], mime_type: 'image/png', size: 10 }
  ];
  const queued = await h.session.submit({
    ...draft('Second change'), id: 'queued-files', attachmentRevision: 0, attachments
  });
  assert.equal(queued.kind, 'queued');

  const prompt = h.queueRow.prompt();
  assert.match(prompt, /^Second change/);
  assert.match(prompt, /A{27}…/);
  assert.match(prompt, /bad name\.txt/);
  assert.match(prompt, /1 more file/);
  assert.doesNotMatch(prompt, /folder\//);
  assert.doesNotMatch(prompt, new RegExp(longBase));

  h.echo('First change');
  h.emit({ type: 'agent_end', willRetry: false,
    messages: [{ role: 'assistant', stopReason: 'error', errorMessage: 'provider down' }] });
  h.emit({ type: 'agent_settled' });
  await h.settle();
  assert.equal(h.queueRow.restoreHidden(), false);

  await h.queueRow.restore();
  assert.equal(h.restored.length, 1);
  assert.equal(h.restored[0].text, 'Second change', 'normal text is unchanged');
  assert.deepEqual(h.restored[0].attachments.map(item => item.name), originalNames,
    'the draft keeps the original names for restore');
  assert.equal(h.queueRow.hidden(), true);
  h.dispose();
});

test('removing a queued file holds the change for review and keeps it visible as unavailable on restore', async () => {
  const active = { id: 'att-1', name: 'shot.png', mime_type: 'image/png', size: 10 };
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
      attachments: [active], attachment_revision: 1
    })
  } });
  const first = await h.session.submit({
    ...draft('First change'), attachmentRevision: 1, attachments: [active]
  });
  assert.equal(first.kind, 'accepted');
  const queued = await h.session.submit({
    ...draft('Second change'), id: 'queued-removed', attachmentRevision: 1, attachments: [active]
  });
  assert.equal(queued.kind, 'queued');
  const firstId = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  assert.ok(firstId);

  h.session.reportAttachmentRemoval('att-1');
  assert.equal(h.queueRow.status(), 'Waiting for you to confirm sending this change.');
  assert.equal(h.queueRow.sendHidden(), true);
  assert.match(h.queueRow.prompt(), /shot\.png/);

  h.emit({ type: 'message_end', message: { role: 'user', content: 'First change', timestamp: 1 },
    submission_id: firstId });
  h.emit({ type: 'agent_settled', submission_id: firstId });
  await h.settle();
  assert.equal(h.api.prompts().length, 1, 'the stale queued change does not send itself');

  await h.queueRow.restore();
  assert.equal(h.restored.length, 1);
  assert.equal(h.restored[0].attachments[0].name, 'shot.png');
  assert.equal(h.restored[0].attachments[0].unavailable, true,
    'the restored draft shows the removed file as unavailable');
  h.dispose();
});

test('the active set follows open, ticket and accepted echoes, ignoring stale revisions and reflecting removal', async () => {
  const seen = [];
  let reconnect = false;
  const h = await harness({ onAttachments: state => seen.push(state), responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
      attachments: [{ id: 'att-1', name: 'one.txt', mime_type: 'text/plain', size: 3 }],
      attachment_revision: 2
    }),
    ticket: () => {
      reconnect = true;
      return json(201, {
        sse_ticket: 'ticket-2', stream_id: 'stream-1', running: false, stream_sequence: 5,
        attachments: [{ id: 'att-5', name: 'five.txt', mime_type: 'text/plain', size: 5 }],
        attachment_revision: 5
      });
    }
  } });
  await h.session.prepare();
  assert.deepEqual(JSON.parse(JSON.stringify(seen.at(-1))), {
    attachments: [{ id: 'att-1', name: 'one.txt', mime_type: 'text/plain', size: 3 }],
    revision: 2
  });
  await h.session.submit(draft('Start'));
  const one = { id: 'att-1', name: 'one.txt', mime_type: 'text/plain', size: 3 };
  const three = { id: 'att-3', name: 'three.txt', mime_type: 'text/plain', size: 5 };
  h.emit({ type: 'message_end', message: { role: 'user', content: 'Start', timestamp: 1 },
    attachments: [one, three], attachment_revision: 3 });
  assert.deepEqual(JSON.parse(JSON.stringify(seen.at(-1))), {
    attachments: [one, three], revision: 3
  });
  h.emit({ type: 'message_end', message: { role: 'user', content: 'Older', timestamp: 2 },
    attachments: [one], attachment_revision: 2 });
  assert.equal(seen.at(-1).revision, 3, 'an older report cannot rewind the active set');
  h.emit({ type: 'message_end', message: { role: 'user', content: 'Conflict', timestamp: 3 },
    attachments: [one], attachment_revision: 3 });
  assert.equal(seen.at(-1).attachments.length, 2, 'one revision cannot name two sets');
  h.emit({ type: 'message_end', message: { role: 'user', content: 'Cleared', timestamp: 4 },
    attachments: [], attachment_revision: 4 });
  assert.deepEqual(JSON.parse(JSON.stringify(seen.at(-1))), { attachments: [], revision: 4 });

  h.stream().fail();
  await h.ticks.advance(1000);
  await h.settle();
  assert.equal(reconnect, true);
  assert.deepEqual(JSON.parse(JSON.stringify(seen.at(-1))), {
    attachments: [{ id: 'att-5', name: 'five.txt', mime_type: 'text/plain', size: 5 }],
    revision: 5
  });
  await h.session.reportAttachmentRemoval('att-5');
  assert.equal(seen.at(-1).attachments[0].unavailable, true);
  assert.equal(seen.at(-1).revision, 5);
  h.dispose();
});

test('a cold resume starts without the previous process files', async () => {
  let creates = 0;
  const h = await harness({ responses: {
    create: call => {
      creates++;
      if (JSON.parse(call.body).resume_session_id) {
        return json(201, { id: 'session-2', artifact_id: 'art-1', sse_ticket: 'ticket-2',
          attachments: [], attachment_revision: 0 });
      }
      return json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
        attachments: [{ id: 'att-old', name: 'old.txt', mime_type: 'text/plain', size: 3 }],
        attachment_revision: 3 });
    }
  } });
  await h.session.prepare();
  assert.equal(h.attachmentStates.at(-1).revision, 3);
  const resumed = await h.session.resume({
    conversationId: 'session-1', historyMessages: historyBox(['Earlier words'])
  });
  assert.equal(resumed.kind, 'continued');
  assert.equal(creates, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(h.attachmentStates.at(-1))),
    { attachments: [], revision: 0 });

  const result = await h.session.submit(draft('After resume'));
  assert.equal(result.kind, 'accepted');
  assert.equal(typeof h.api.prompts()[0].body, 'string');
  const body = JSON.parse(h.api.prompts()[0].body);
  assert.equal('attachments' in body, false);
  assert.equal('attachment_revision' in body, false);
  assert.deepEqual(h.api.promptHeaders()[0], {});
  h.dispose();
});
// --- review regressions for the smaller attachment lifecycle (Exh-b81t) ----

test('a foreign stamped turn or question cannot claim an ordinary send', async () => {
  const refused = deferred();
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
    }),
    prompt: () => refused.promise
  } });
  const pending = h.session.submit(draft('Make it blue'));
  await h.settle();
  h.emit({ type: 'message_end',
    message: { role: 'user', content: [{ type: 'text', text: 'Make it blue' }], timestamp: 1 },
    submission_id: 'other-submission' });
  h.emit({ type: 'jigsmith_artifact_saved', artifactId: 'art-1', action: 'updated',
    submission_id: 'other-submission' });
  h.emit({ type: 'agent_end', willRetry: false,
    messages: [{ role: 'assistant', stopReason: 'error', errorMessage: 'foreign' }],
    submission_id: 'other-submission' });
  h.emit({ type: 'extension_error', error: 'foreign', submission_id: 'other-submission' });
  h.emit({ type: 'agent_settled', submission_id: 'other-submission' });
  await h.settle();
  assert.equal(h.finished.length, 0, 'a foreign settlement never closes an ordinary run');
  assert.equal(h.lastRun().phase, 'sending');
  assert.ok(notices(h).some(text => /Another request reached/.test(text)),
    'the foreign turn still marks this ordinary run as externally worked on');

  h.questionCards.set('agent-interaction-q-foreign', {
    querySelector: selector => selector === 'form' ? {} : null
  });
  h.emit({ type: 'jigsmith_interaction', kind: 'questions', blocking: true,
    requestId: 'q-foreign', pending: true, submission_id: 'other-submission' });
  await h.settle();
  assert.equal(h.lastRun().phase, 'sending', 'a foreign question does not make this run ask');
  assert.ok(h.lastRun().pending.includes('q-foreign'), 'the foreign question stays visible');

  refused.resolve(json(409, { error: 'Not accepted' },
    { 'X-Jigsmith-Submission-Status': 'refused' }));
  const result = await pending;
  assert.equal(result.kind, 'rejected');
  assert.equal(h.finished.length, 0, 'the foreign turn never became a completed result');
  h.dispose();
});

for (const [label, failureResponse] of [
  ['a stalled body', () => ({ ok: true, status: 201, headers: { get: () => null },
    json: () => new Promise(() => {}) })],
  ['invalid JSON', () => ({ ok: true, status: 201, headers: { get: () => null },
    json: async () => { throw new Error('bad JSON'); } })]
]) {
  test(`a reconnect ticket with ${label} retries instead of stranding the run`, async () => {
    let ticketCalls = 0;
    const h = await harness({ responses: {
      create: () => json(201, {
        id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
      }),
      prompt: () => acceptedSubmission(),
      ticket: () => {
        ticketCalls++;
        if (ticketCalls === 1) return failureResponse();
        return json(201, { sse_ticket: 'ticket-2', stream_id: 'stream-1',
          running: true, stream_sequence: 1 });
      }
    } });
    const result = await h.session.submit(attachedDraft('Keep running'));
    assert.equal(result.kind, 'accepted');
    h.stream().fail();
    await h.ticks.advance(1000);
    if (label === 'a stalled body') await h.ticks.advance(10000);
    await h.settle();
    assert.equal(ticketCalls, 1);
    assert.equal(h.streams.sources.length, 1, 'no stream opens without a ticket');
    assert.ok(h.ticks.pending() > 0, 'another reconnect is scheduled');
    assert.equal(h.lastRun().phase, 'working', 'the run is not permanently stranded');

    await h.ticks.advance(2000);
    await h.settle();
    assert.equal(ticketCalls, 2);
    assert.equal(h.streams.sources.length, 2);
    assert.equal(h.streams.latest().ticket, 'ticket-2');
    h.dispose();
  });
}

test('a reconnect ticket restores and clears its pending interaction snapshot', async () => {
  let tickets = 0;
  let submissionId = '';
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
    }),
    prompt: () => acceptedSubmission(),
    ticket: call => {
      tickets++;
      const query = new URLSearchParams(call.query);
      assert.equal(query.get('submission_id'), submissionId);
      assert.equal(query.get('stream_id'), 'stream-1');
      assert.equal(query.get('artifact_id'), 'art-1');
      return json(201, {
        sse_ticket: 'ticket-' + (tickets + 1), stream_id: 'stream-1',
        running: true, stream_sequence: 1,
        submission: {
          id: submissionId, status: 'accepted', sequence: 1,
          pending_interactions: tickets === 1
            ? [{ type: 'jigsmith_interaction', kind: 'questions', blocking: true,
              requestId: 'q-snapshot', pending: true, submission_id: submissionId,
              revision: 1 }]
            : []
        }
      });
    }
  } });
  const result = await h.session.submit(attachedDraft('Ask before continuing'));
  assert.equal(result.kind, 'accepted');
  submissionId = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  h.questionCards.set('agent-interaction-q-snapshot', {
    querySelector: selector => selector === 'form' ? {} : null
  });

  h.emit({ type: 'jigsmith_interaction', kind: 'questions', blocking: true,
    requestId: 'q-old', pending: true, submission_id: submissionId });
  await h.settle();
  assert.ok(h.lastRun().pending.includes('q-old'));

  h.stream().fail();
  await h.ticks.advance(1000);
  await h.settle();
  assert.deepEqual([...h.lastRun().pending], ['q-snapshot']);
  assert.equal(h.lastRun().phase, 'asking');

  h.stream().fail();
  await h.ticks.advance(2000);
  await h.settle();
  assert.deepEqual([...h.lastRun().pending], [], 'an empty snapshot clears the stale question');
  assert.equal(h.lastRun().phase, 'working');
  h.dispose();
});

for (const durable of [true, false]) {
  test(`a lost attached send on a replaced process recovers durable=${durable} from History`, async () => {
    const h = await harness({ responses: {
      create: () => json(201, {
        id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
      }),
      prompt: () => Promise.reject(new Error('network down')),
      ticket: call => {
        const query = new URLSearchParams(call.query);
        if (query.get('submission_id')) return json(409, { process_lost: true, durable });
        return json(201, { sse_ticket: 'ticket-2' });
      }
    } });
    const result = await h.session.submit(attachedDraft('Lost but maybe saved'));
    await h.settle();
    const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
    const lookup = h.api.tickets().find(call => new URLSearchParams(call.query).get('submission_id') === id);
    assert.ok(lookup, 'the lost answer asked the ticket route by submission id');
    const query = new URLSearchParams(lookup.query);
    assert.equal(query.get('stream_id'), 'stream-1');
    assert.equal(query.get('artifact_id'), 'art-1');
    assert.equal(h.finished.length, 1);
    assert.equal(h.finished[0].outcome, durable ? 'done' : 'unknown');
    assert.equal(h.finished[0].complete, false, 'a lost process never promises Undo');
    assert.equal(h.lastRun().sessionId, null, 'the replaced process is dropped');

    if (durable) {
      assert.equal(result.kind, 'accepted');
      assert.equal(h.externalChanges.length > 0, true, 'the settled result refreshes the artifact');
      assert.equal(notices(h).some(text => /may not have reached/.test(text)), false);
    } else {
      assert.equal(result.kind, 'held');
      assert.match(result.message, /may not have reached/);
      assert.ok(notices(h).some(text => /may not have reached/.test(text)),
        'an uncertain lost process says the outcome is unknown');
    }
    h.dispose();
  });
}

for (const durable of [true, false]) {
  test(`an attached process loss publishes lost attachment state durable=${durable}`, async () => {
    const active = [{ id: 'att-1', name: 'notes.txt', mime_type: 'text/plain', size: 5 }];
    const h = await harness({ responses: {
      create: () => json(201, {
        id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
        attachments: active, attachment_revision: 1
      }),
      prompt: () => Promise.reject(new Error('network down')),
      ticket: call => new URLSearchParams(call.query).get('submission_id')
        ? json(409, { process_lost: true, durable })
        : json(201, { sse_ticket: 'ticket-2' })
    } });
    const result = await h.session.submit({
      ...attachedDraft('Lost with saved file', active), attachmentRevision: 1
    });
    await h.settle();
    const last = h.attachmentStates.at(-1);
    assert.equal(last.lost, true, 'the composer decides whether any remaining draft needs preserving');
    assert.deepEqual(JSON.parse(JSON.stringify(last.attachments)), []);
    if (durable) {
      assert.equal(result.kind, 'accepted', 'a durable acceptance still succeeds normally');
      assert.equal(h.finished[0].outcome, 'done');
    } else {
      assert.equal(result.kind, 'held', 'a non-durable loss stays uncertain');
      assert.equal(h.finished[0].outcome, 'unknown');
    }
    h.dispose();
  });
}

test('a process lost after an accepted attached turn preserves its question and holds the queue', async () => {
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
    }),
    prompt: () => acceptedSubmission(),
    ticket: call => {
      const query = new URLSearchParams(call.query);
      if (query.get('submission_id')) return json(409, { process_lost: true, durable: false });
      return json(201, { sse_ticket: 'ticket-2' });
    }
  } });
  const active = [{ id: 'att-1', name: 'notes.txt', mime_type: 'text/plain', size: 5 }];
  const first = await h.session.submit({
    ...draft('First change'), attachmentRevision: 0, attachments: active
  });
  assert.equal(first.kind, 'accepted');
  const firstId = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  const queued = await h.session.submit({
    ...draft('Second change'), id: 'queued-second', attachmentRevision: 0, attachments: active
  });
  assert.equal(queued.kind, 'queued');
  h.questionCards.set('agent-interaction-q-keep', {
    querySelector: selector => selector === 'form' ? {} : null
  });
  const questionCard = h.page.document.createElement('section');
  questionCard.dataset.interactionId = 'q-keep';
  questionCard.dataset.pending = 'true';
  questionCard.textContent = 'Which option?';
  h.page.byId('messages').appendChild(questionCard);
  h.emit({ type: 'jigsmith_interaction', kind: 'questions', blocking: true,
    requestId: 'q-keep', pending: true, submission_id: firstId });
  await h.settle();
  assert.equal(h.lastRun().phase, 'asking');

  h.emit({ type: 'jigsmith_session_closed' });
  await h.settle();
  const lookup = h.api.tickets().find(call => new URLSearchParams(call.query).get('submission_id') === firstId);
  assert.ok(lookup, 'process loss looks the submission up by id');
  const query = new URLSearchParams(lookup.query);
  assert.equal(query.get('stream_id'), 'stream-1');
  assert.equal(query.get('artifact_id'), 'art-1');
  assert.equal(h.finished[0].outcome, 'unknown');
  assert.equal(h.finished[0].complete, false);
  assert.equal(h.lastRun().sessionId, null);
  assert.equal(h.queueRow.hidden(), false);
  assert.equal(h.queueRow.sendHidden(), true, 'the queued change requires review before another send');
  assert.equal(h.queueRow.restoreHidden(), false);
  assert.deepEqual([...h.lastRun().pending], [],
    'the unresolved question retires its live blocking state with the lost process');
  assert.equal(h.lastRun().phase, 'idle');
  assert.equal(h.messages().includes(questionCard), true,
    'the unresolved question card stays in the conversation for review');
  assert.equal(questionCard.textContent, 'Which option?');
  h.dispose();
});

test('a live attachment snapshot advances the active revision and holds a queued selection', async () => {
  const active = { id: 'att-1', name: 'shot.png', mime_type: 'image/png', size: 10 };
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
      attachments: [active], attachment_revision: 1
    })
  } });
  const first = await h.session.submit({
    ...draft('First change'), attachmentRevision: 1, attachments: [active]
  });
  assert.equal(first.kind, 'accepted');
  const queued = await h.session.submit({
    ...draft('Second change'), id: 'queued-removed', attachmentRevision: 1, attachments: [active]
  });
  assert.equal(queued.kind, 'queued');

  const removed = { ...active, unavailable: true };
  h.emit({ type: 'jigsmith_attachments', attachments: [removed], attachment_revision: 2 });
  assert.deepEqual(JSON.parse(JSON.stringify(h.attachmentStates.at(-1))),
    { attachments: [removed], revision: 2 });
  assert.equal(h.queueRow.status(), 'Waiting for you to confirm sending this change.');
  assert.equal(h.queueRow.sendHidden(), true);

  h.emit({ type: 'jigsmith_attachments', attachments: [], attachment_revision: 3 });
  assert.deepEqual(JSON.parse(JSON.stringify(h.attachmentStates.at(-1))),
    { attachments: [], revision: 3 }, 'an authoritative clear lands immediately');
  h.dispose();
});

test('an invalid attachment refusal keeps its actionable error and the draft editable', async () => {
  let promptCalls = 0;
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
    }),
    prompt: () => {
      promptCalls++;
      if (promptCalls === 1) {
        return json(400, { error: 'The file is not valid UTF-8.', code: 'invalid_attachment' });
      }
      return acceptedSubmission();
    }
  } });
  const first = await h.session.submit(attachedDraft('Use this file'));
  assert.equal(first.kind, 'rejected');
  assert.equal(first.message, 'The file is not valid UTF-8.');
  assert.equal(h.lastRun().phase, 'idle');
  assert.equal(notices(h).some(text => /may not have reached/.test(text)), false,
    'a definite validation refusal is not hidden behind uncertainty');
  assert.equal(h.api.tickets().some(call => new URLSearchParams(call.query).get('submission_id')), false,
    'a validation refusal does not ask the ticket route');

  const second = await h.session.submit(attachedDraft('Use this file'));
  assert.equal(second.kind, 'accepted');
  assert.notEqual(h.api.promptHeaders()[1]['X-Jigsmith-Submission-ID'],
    h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'],
    'the preserved draft can be sent again as a new request');
  h.dispose();
});

// --- review regressions: acceptance, process loss and reconnect ownership ---

for (const timing of ['pre-echo', 'post-echo']) {
  test(`an attributed attachment failure ${timing} a refusal is not acceptance`, async () => {
    const promptGate = deferred();
    const h = await harness({ responses: {
      create: () => json(201, {
        id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
      }),
      prompt: () => promptGate.promise
    } });
    let settled = null;
    const pending = h.session.submit(attachedDraft('Check the failure'))
      .then(result => { settled = result; return result; });
    await h.settle();
    const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
    assert.ok(id);
    if (timing === 'post-echo') {
      h.emit({ type: 'message_end', message: { role: 'user', content: 'Check the failure', timestamp: 11 },
        submission_id: id });
      await h.settle();
    }
    h.emit({ type: 'extension_error', error: 'attachment processing failed',
      attachment_failure: 'manifest', submission_id: id });
    await h.settle();
    promptGate.resolve(json(409, { error: 'Not accepted' },
      { 'X-Jigsmith-Submission-Status': 'refused' }));
    await h.settle();
    const result = await pending;
    if (timing === 'pre-echo') {
      assert.equal(result.kind, 'rejected', 'a refusal before the accepted echo is not overridden by its failure report');
      assert.equal(settled.kind, 'rejected');
      assert.match(result.message, /Not accepted/);
      assert.equal(h.lastRun().phase, 'idle');
      assert.equal(h.finished.length, 0);
      assert.equal(h.api.tickets().some(call => new URLSearchParams(call.query).get('submission_id') === id), false,
        'a definitive refusal needs no ticket refresh');
    } else {
      assert.equal(result.kind, 'accepted', 'the accepted echo remains positive evidence after a later failure');
      assert.equal(h.lastRun().phase, 'working');
      h.emit({ type: 'agent_settled', submission_id: id });
      await h.settle();
      assert.equal(h.finished.length, 1);
    }
    h.dispose();
  });
}

for (const lateFailure of ['reject', 'refused']) {
  test(`a durable acceptance is authoritative over a delayed HTTP ${lateFailure}`, async () => {
    const promptGate = deferred();
    const h = await harness({ responses: {
      create: () => json(201, {
        id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
      }),
      prompt: () => promptGate.promise,
      ticket: call => {
        const query = new URLSearchParams(call.query);
        if (query.get('submission_id')) return json(409, { process_lost: true, durable: true });
        return json(201, { sse_ticket: 'ticket-2' });
      }
    } });
    let resolved = null;
    const pending = h.session.submit(attachedDraft('Durable before failure'))
      .then(result => { resolved = result; return result; });
    await h.settle();
    const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
    assert.ok(id);

    h.emit({ type: 'jigsmith_session_closed' });
    await h.settle();
    assert.equal(h.finished.length, 1);
    assert.equal(h.finished[0].outcome, 'done');
    assert.equal(h.finished[0].complete, false);
    assert.equal(h.lastRun().sessionId, null);
    assert.equal(resolved, null, 'the prompt HTTP answer is still outstanding');

    if (lateFailure === 'reject') promptGate.reject(new Error('network down'));
    else promptGate.resolve(json(409, { error: 'Not accepted' },
      { 'X-Jigsmith-Submission-Status': 'refused' }));
    await h.settle();
    const result = await pending;
    assert.equal(result.kind, 'accepted', 'the completed reconciliation wins over the late HTTP failure');
    assert.equal(h.finished.length, 1);
    assert.equal(h.finished[0].outcome, 'done');
    h.dispose();
  });
}

test('an unknown process loss stays held over a delayed HTTP failure', async () => {
  const promptGate = deferred();
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
    }),
    prompt: () => promptGate.promise,
    ticket: call => {
      const query = new URLSearchParams(call.query);
      if (query.get('submission_id')) return json(409, { process_lost: true, durable: false });
      return json(201, { sse_ticket: 'ticket-2' });
    }
  } });
  const pending = h.session.submit(attachedDraft('Unknown before failure'));
  await h.settle();
  h.emit({ type: 'jigsmith_session_closed' });
  await h.settle();
  assert.equal(h.finished.length, 1);
  assert.equal(h.finished[0].outcome, 'unknown');

  promptGate.reject(new Error('network down'));
  await h.settle();
  const result = await pending;
  assert.equal(result.kind, 'held');
  assert.match(result.message, /may not have reached/);
  assert.equal(h.finished.length, 1);
  h.dispose();
});

for (const wait of ['prompt', 'ticket']) {
  for (const outcome of ['done', 'failed', 'stopped']) {
    test(`an accepted ${outcome} settlement survives session closure during a delayed ${wait} wait`, async () => {
      const promptGate = deferred();
      const ticketGate = deferred();
      let submissionTickets = 0;
      const h = await harness({ responses: {
        create: () => json(201, {
          id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
        }),
        prompt: () => wait === 'prompt' ? promptGate.promise : Promise.reject(new Error('network down')),
        ticket: call => {
          const query = new URLSearchParams(call.query);
          if (!query.get('submission_id')) return json(201, { sse_ticket: 'ticket-2' });
          submissionTickets++;
          return ticketGate.promise;
        }
      } });
      const pending = h.session.submit(attachedDraft('Accepted in flight', [{
        file: new File(['hello'], 'notes.txt', { type: 'text/plain' }),
        name: 'notes.txt', mime_type: 'text/plain', size: 5
      }]));
      await h.settle();
      const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
      assert.ok(id);
      if (wait === 'ticket') {
        assert.equal(submissionTickets, 1, 'the failed prompt waits for its reconciliation ticket');
      }

      h.emit({ type: 'message_end',
        message: { role: 'user', content: 'Accepted in flight', timestamp: 11 },
        submission_id: id });
      h.emit({ type: 'jigsmith_artifact_saved', artifactId: 'art-1', action: 'updated', submission_id: id });
      if (outcome === 'failed') {
        h.emit({ type: 'extension_error', error: 'attachment processing failed',
          attachment_failure: 'manifest', submission_id: id });
      }
      if (outcome === 'stopped') {
        await h.page.byId('modify-stop').click();
        await h.settle();
      }
      h.emit({ type: 'agent_settled', submission_id: id });
      await h.settle();
      assert.equal(h.finished.length, 1);
      assert.equal(h.finished[0].outcome, outcome);
      assert.equal(h.finished[0].complete, true);

      h.emit({ type: 'jigsmith_session_closed' });
      await h.settle();
      assert.equal(h.lastRun().sessionId, null);

      if (wait === 'prompt') promptGate.reject(new Error('network down'));
      else ticketGate.resolve(json(503, { error: 'unavailable' }));
      await h.settle();
      const result = await pending;
      assert.equal(result.kind, 'accepted',
        'the accepted live settlement wins over the session closure and late failure');
      assert.equal(h.api.prompts().length, 1, 'the accepted draft is never submitted twice');
      assert.equal(h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'], id);
      assert.equal(h.finished.length, 1);
      h.dispose();
    });
  }
}

test('a foreign settlement does not accept a send refused after session closure', async () => {
  const promptGate = deferred();
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
    }),
    prompt: () => promptGate.promise
  } });
  const pending = h.session.submit(draft('Busy elsewhere'));
  await h.settle();
  h.echo('Another change');
  h.emit({ type: 'agent_settled' });
  await h.settle();
  assert.equal(h.finished.length, 1);
  assert.equal(h.finished[0].outcome, 'done');
  assert.equal(h.finished[0].complete, false);

  h.emit({ type: 'jigsmith_session_closed' });
  await h.settle();
  promptGate.resolve(json(409, { error: 'The agent is already working.' }));
  await h.settle();
  const result = await pending;
  assert.equal(result.kind, 'rejected', 'the foreign turn did not accept this send');
  assert.equal(h.api.prompts().length, 1);
  h.dispose();
});

for (const [label, makeDraft] of [
  ['plain', () => draft('Plain after loss')],
  ['attached', () => attachedDraft('Attached after loss')]
]) {
  test(`a process lost with an unanswered question still accepts ${label === 'attached' ? 'an' : 'a'} ${label} send`, async () => {
    let creates = 0;
    const h = await harness({ responses: {
      create: () => {
        creates++;
        return json(201, {
          id: 'session-' + creates, artifact_id: 'art-1',
          sse_ticket: 'ticket-' + creates, stream_id: 'stream-' + creates
        });
      },
      prompt: () => acceptedSubmission(),
      ticket: call => {
        const query = new URLSearchParams(call.query);
        if (query.get('submission_id')) return json(409, { process_lost: true, durable: false });
        return json(201, { sse_ticket: 'ticket-2' });
      }
    } });
    const first = await h.session.submit(attachedDraft('First change'));
    assert.equal(first.kind, 'accepted');
    const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
    h.questionCards.set('agent-interaction-q-loss', {
      querySelector: selector => selector === 'form' ? {} : null
    });
    h.emit({ type: 'jigsmith_interaction', kind: 'questions', blocking: true,
      requestId: 'q-loss', pending: true, submission_id: id });
    await h.settle();
    assert.equal(h.lastRun().phase, 'asking');

    h.emit({ type: 'jigsmith_session_closed' });
    await h.settle();
    assert.equal(h.lastRun().sessionId, null);
    assert.equal(h.lastRun().phase, 'idle');
    assert.deepEqual([...h.lastRun().pending], []);

    const asked = [];
    h.page.document.addEventListener('jigsmith:question-message', event => asked.push(event.detail));
    const second = await h.session.submit(makeDraft());
    assert.equal(second.kind, 'accepted', 'the retired question does not block a new send');
    assert.equal(asked.length, 0);
    assert.equal(h.api.prompts().length, 2);
    h.dispose();
  });
}

test('a process lost with an unanswered question allows resuming another conversation', async () => {
  let creates = 0;
  const h = await harness({ responses: {
    create: call => {
      creates++;
      if (creates === 1) {
        return json(201, {
          id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
        });
      }
      return json(201, { id: 'session-2', artifact_id: 'art-1', sse_ticket: 'ticket-2' });
    },
    prompt: () => acceptedSubmission(),
    ticket: call => {
      const query = new URLSearchParams(call.query);
      if (query.get('submission_id')) return json(409, { process_lost: true, durable: false });
      return json(201, { sse_ticket: 'ticket-2' });
    }
  } });
  await h.session.submit(attachedDraft('First change'));
  const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  h.questionCards.set('agent-interaction-q-resume', {
    querySelector: selector => selector === 'form' ? {} : null
  });
  h.emit({ type: 'jigsmith_interaction', kind: 'questions', blocking: true,
    requestId: 'q-resume', pending: true, submission_id: id });
  await h.settle();
  h.emit({ type: 'jigsmith_session_closed' });
  await h.settle();
  assert.equal(h.lastRun().phase, 'idle');

  const resumed = await h.session.resume({
    conversationId: 'kept-1', historyMessages: historyBox(['Earlier words'])
  });
  assert.equal(resumed.kind, 'continued', 'the retired question does not reject a resume');
  assert.equal(creates, 2);
  h.dispose();
});

test('a trimmed reconnect mounts an unseen owned question through the interaction renderer', async () => {
  let tickets = 0;
  let submissionId = '';
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
    }),
    prompt: () => acceptedSubmission(),
    ticket: call => {
      tickets++;
      const query = new URLSearchParams(call.query);
      if (query.get('submission_id') !== submissionId) return json(201, { sse_ticket: 'ticket-2' });
      return json(201, {
        sse_ticket: 'ticket-' + (tickets + 1), stream_id: 'stream-1',
        running: true, stream_sequence: 1,
        submission: {
          id: submissionId, status: 'accepted', sequence: 1,
          pending_interactions: [{
            type: 'jigsmith_interaction', kind: 'questions', blocking: true,
            requestId: 'q-unseen', pending: true, submission_id: submissionId, revision: 1
          }]
        }
      });
    }
  } });
  const mounted = [];
  h.page.document.addEventListener('jigsmith:agent-event', event => {
    const ev = event.detail?.event;
    if (ev?.type !== 'jigsmith_interaction' || ev.requestId !== 'q-unseen' || !ev.pending) return;
    mounted.push({ ...ev });
    h.questionCards.set('agent-interaction-q-unseen', {
      querySelector: selector => selector === 'form' || selector === 'legend' ? {} : null
    });
  });
  const result = await h.session.submit(attachedDraft('Unseen question'));
  assert.equal(result.kind, 'accepted');
  submissionId = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  assert.equal(h.lastRun().pending.includes('q-unseen'), false, 'no question card exists before the snapshot');

  h.stream().fail();
  await h.ticks.advance(1000);
  await h.settle();
  assert.equal(mounted.length, 1, 'the snapshot dispatches the event that mounts the card');
  assert.equal(mounted[0].submission_id, submissionId);
  assert.ok(h.lastRun().pending.includes('q-unseen'));
  assert.equal(h.lastRun().phase, 'asking');
  assert.ok(h.ready.some(item => item.requestId === 'q-unseen'),
    'the restarted mount watcher reaches the rendered card');
  h.dispose();
});

test('reconnect snapshots keep foreign and unowned question ownership through a terminal ticket', async () => {
  let tickets = 0;
  let submissionId = '';
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
    }),
    prompt: () => acceptedSubmission(),
    ticket: call => {
      const query = new URLSearchParams(call.query);
      if (query.get('submission_id') !== submissionId) return json(201, { sse_ticket: 'ticket-2' });
      tickets++;
      return json(201, {
        sse_ticket: 'ticket-' + (tickets + 1), stream_id: 'stream-1',
        running: tickets === 1, stream_sequence: tickets,
        submission: {
          id: submissionId, status: tickets === 1 ? 'accepted' : 'done', sequence: tickets,
          pending_interactions: tickets === 1 ? [
            { type: 'jigsmith_interaction', kind: 'questions', blocking: true,
              requestId: 'q-foreign', pending: true, submission_id: 'submission-B', revision: 1 },
            { type: 'jigsmith_interaction', kind: 'questions', blocking: true,
              requestId: 'q-unowned', pending: true, revision: 1 }
          ] : []
        }
      });
    }
  } });
  const seen = [];
  h.page.document.addEventListener('jigsmith:agent-event', event => {
    const ev = event.detail?.event;
    if (ev?.type === 'jigsmith_interaction' && ev.pending) seen.push({ ...ev });
  });
  const result = await h.session.submit(attachedDraft('Own question only'));
  assert.equal(result.kind, 'accepted');
  submissionId = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];

  h.stream().fail();
  await h.ticks.advance(1000);
  await h.settle();
  const foreign = seen.find(ev => ev.requestId === 'q-foreign');
  const unowned = seen.find(ev => ev.requestId === 'q-unowned');
  assert.equal(foreign?.submission_id, 'submission-B');
  assert.equal(unowned?.submission_id, null, 'a missing submission id is unowned, never the queried submission');
  assert.ok(h.lastRun().pending.includes('q-foreign'));
  assert.ok(h.lastRun().pending.includes('q-unowned'));

  h.stream().fail();
  await h.ticks.advance(2000);
  await h.settle();
  assert.equal(h.finished.length, 1);
  assert.equal(h.finished[0].outcome, 'done');
  assert.ok(h.lastRun().pending.includes('q-foreign'), 'terminal A does not clear B’s question');
  assert.ok(h.lastRun().pending.includes('q-unowned'), 'terminal A does not claim an unowned question');
  h.dispose();
});

for (const mode of ['failure', 'terminal']) {
  for (const durable of [true, false]) {
    test(`a delayed ${mode} reconciliation ticket honors a completed process-loss lookup durable=${durable}`, async () => {
      const promptGate = deferred();
      const ticketGate = deferred();
      let reconciliationTickets = 0;
      const h = await harness({ responses: {
        create: () => json(201, {
          id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
        }),
        prompt: () => mode === 'failure' ? Promise.reject(new Error('network down')) : promptGate.promise,
        ticket: call => {
          const query = new URLSearchParams(call.query);
          if (!query.get('submission_id')) return json(201, { sse_ticket: 'ticket-2' });
          reconciliationTickets++;
          if (reconciliationTickets === 1) return ticketGate.promise;
          return json(409, { process_lost: true, durable });
        }
      } });
      let settled = null;
      const pending = h.session.submit(attachedDraft('Reconcile me'))
        .then(result => { settled = result; return result; });
      await h.settle();
      if (mode === 'terminal') {
        const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
        assert.ok(id);
        promptGate.resolve(acceptedSubmission('failed'));
        await h.settle();
      }
      assert.equal(reconciliationTickets, 1);
      assert.equal(settled, null, 'the prompt request waits for its own reconciliation ticket');

      h.emit({ type: 'jigsmith_session_closed' });
      await h.settle();
      assert.equal(h.finished.length, 1);
      assert.equal(h.finished[0].outcome, durable ? 'done' : 'unknown');
      assert.equal(h.lastRun().sessionId, null);

      ticketGate.resolve(json(503, { error: 'unavailable' }));
      await h.settle();
      const result = await pending;
      if (durable) {
        assert.equal(result.kind, 'accepted', 'the completed reconciliation wins over the delayed ticket');
      } else {
        assert.equal(result.kind, 'held', 'an unaccepted process loss is never returned as accepted');
        assert.match(result.message, /may not have reached/);
      }
      assert.equal(h.finished.length, 1);
      assert.equal(h.api.prompts().length, 1);
      h.dispose();
    });
  }
}

test('a live paused file-bearing question is held for review instead of resending text alone', async () => {
  let creates = 0;
  const h = await harness({ responses: {
    create: () => {
      creates++;
      return creates === 1
        ? json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'first', stream_id: 'old',
          attachments: [], attachment_revision: 0 })
        : json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'again', stream_id: 'new',
          attachments: [], attachment_revision: 0 });
    },
    prompt: () => acceptedSubmission()
  } });
  const first = await h.session.submit(attachedDraft('Change with file'));
  assert.equal(first.kind, 'accepted');
  const firstId = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  h.emit({ type: 'message_end',
    message: { role: 'user', content: [{ type: 'text', text: 'Change with file' }], timestamp: 1 },
    attachments: [{ id: 'file-1', name: 'notes.txt', mime_type: 'text/plain', size: 12 }],
    attachment_revision: 1, submission_id: firstId });
  assert.equal(h.attachmentStates.at(-1).revision, 1, 'the accepted echo advanced the old stream');
  h.questionCards.set('agent-interaction-q1', { querySelector: () => ({}) });
  h.emit({ type: 'jigsmith_interaction', kind: 'questions', blocking: true,
    requestId: 'q1', pending: true, submission_id: firstId });
  h.emit({ type: 'jigsmith_question_paused', requestId: 'q1' });
  assert.equal(h.lastRun().phase, 'asking');

  const detail = { sessionId: 'session-1', streamId: 'old', requestId: 'q1',
    questions: [{ id: 'title', question: 'Which title?' }],
    responseBody: { action: 'message', message: 'My answer' } };
  await h.page.document.dispatchEvent({ type: 'jigsmith:resume-question', detail });
  const result = await detail.response;
  assert.equal(result.ok, false);
  assert.equal(result.retired, true);
  assert.match(result.message, /Review/);
  assert.equal(h.api.prompts().length, 1, 'the attached question never restarts as text alone');
  assert.equal(creates, 2, 'the paused process is replaced without sending a prompt');
  assert.deepEqual(JSON.parse(JSON.stringify(h.attachmentStates.at(-1))),
    { attachments: [], revision: 0, lost: true }, 'the replacement process resets selection state');
  assert.equal(h.queueRow.hidden(), false);
  assert.equal(h.queueRow.restoreHidden(), false);
  assert.equal(h.queueRow.sendHidden(), true, 'the person must review before sending');
  assert.match(h.queueRow.prompt(), /Change with file/);
  assert.match(h.queueRow.prompt(), /My answer/);
  assert.match(h.queueRow.prompt(), /notes\.txt/);
  assert.equal(h.lastRun().phase, 'idle');
  assert.deepEqual([...h.lastRun().pending], []);
  assert.ok(notices(h).some(text => /Review/.test(text)));

  await h.queueRow.restore();
  assert.equal(h.queueRow.hidden(), true);
  assert.equal(h.restored.length, 1);
  assert.match(h.restored[0].text, /Change with file/);
  assert.match(h.restored[0].text, /My answer/);
  assert.equal(h.restored[0].attachments[0].id, 'file-1');
  assert.equal(h.restored[0].attachmentRevision, 0, 'the reviewed draft expects the new stream revision');
  assert.notEqual(h.restored[0].id, 'attached-draft-1',
    'the reviewed question has a distinct draft identity');
  const resent = await h.session.submit(h.restored[0]);
  assert.equal(resent.kind, 'accepted');
  assert.equal(h.api.prompts().length, 2);
  const resend = h.api.prompts()[1];
  assert.notEqual(resend.headers['X-Jigsmith-Submission-ID'], firstId,
    'reviewing the draft creates a new submission intent');
  const multipart = multipartOf(resend);
  assert.ok(multipart, 'the reviewed resend keeps the multipart transport');
  assert.equal(multipart.request.attachment_revision, 0);
  assert.match(multipart.request.message, /Change with file/);
  assert.match(multipart.request.message, /My answer/);
  assert.deepEqual(JSON.parse(JSON.stringify(multipart.request.attachments)), [{ id: 'file-1' }]);
  h.dispose();
});

test('a restored paused question marked for attachment review requires files to be reselected', async () => {
  let creates = 0;
  const h = await harness({ responses: {
    create: call => {
      creates++;
      const body = JSON.parse(call.body);
      if (body.history_question_stream) {
        return json(200, { id: 'saved', stream_id: 'old', private_state: false, privacy_revision: 0,
          paused_question: { request_id: 'q1', prompt: { message: 'Change with file', images: [],
            snippets: [], attachment_review_required: true }, html: '<form></form>', head: 5 } });
      }
      return json(201, { id: 'saved', stream_id: 'new', sse_ticket: 'again',
        private_state: false, privacy_revision: 0 });
    },
    prompt: () => acceptedSubmission()
  } });
  h.questionCards.set('agent-interaction-q1', { querySelector: () => ({}) });
  const shown = await h.session.resume({
    conversationId: 'saved',
    historyMessages: { ...historyBox(['Change with file']), dataset: { pausedStream: 'old' } }
  });
  assert.equal(shown.kind, 'continued');
  assert.equal(h.lastRun().phase, 'asking');

  const detail = { sessionId: 'saved', streamId: 'old', requestId: 'q1',
    questions: [{ id: 'size', question: 'How large?' }],
    responseBody: { action: 'message', message: 'Use the small size' } };
  await h.page.document.dispatchEvent({ type: 'jigsmith:resume-question', detail });
  const result = await detail.response;
  assert.equal(result.ok, false);
  assert.equal(result.retired, true);
  assert.match(result.message, /reselect/);
  assert.equal(h.api.prompts().length, 0, 'a restored file-bearing question never resends as text alone');
  assert.equal(h.queueRow.hidden(), false);
  assert.equal(h.queueRow.restoreHidden(), false);
  assert.equal(h.queueRow.sendHidden(), true);
  assert.match(h.queueRow.prompt(), /Change with file/);
  assert.match(h.queueRow.prompt(), /Use the small size/);
  assert.equal(h.lastRun().phase, 'idle');
  assert.deepEqual([...h.lastRun().pending], []);
  assert.equal(creates, 2, 'the paused process is resumed before review');

  await h.queueRow.restore();
  assert.equal(h.restored.length, 1);
  assert.match(h.restored[0].text, /Change with file/);
  assert.match(h.restored[0].text, /Use the small size/);
  const reselected = { ...h.restored[0],
    attachments: [{ id: 'file-1', name: 'notes.txt', mime_type: 'text/plain', size: 12 }],
    attachmentRevision: 0 };
  const sent = await h.session.submit(reselected);
  assert.equal(sent.kind, 'accepted');
  const multipart = multipartOf(h.api.prompts()[0]);
  assert.ok(multipart, 'the reselected draft sends as multipart');
  assert.match(multipart.request.message, /Use the small size/);
  assert.deepEqual(JSON.parse(JSON.stringify(multipart.request.attachments)), [{ id: 'file-1' }]);
  h.dispose();
});

test('a paused attached question marks a file removed while waiting as unavailable for reselection', async () => {
  let creates = 0;
  const h = await harness({ responses: {
    create: () => {
      creates++;
      return creates === 1
        ? json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'first', stream_id: 'old',
          attachments: [], attachment_revision: 0 })
        : json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'again', stream_id: 'new',
          attachments: [], attachment_revision: 0 });
    },
    prompt: () => acceptedSubmission()
  } });
  assert.equal((await h.session.submit(attachedDraft('Change with file'))).kind, 'accepted');
  const firstId = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  h.emit({ type: 'message_end',
    message: { role: 'user', content: [{ type: 'text', text: 'Change with file' }], timestamp: 1 },
    attachments: [{ id: 'file-1', name: 'notes.txt', mime_type: 'text/plain', size: 12 }],
    attachment_revision: 1, submission_id: firstId });
  h.questionCards.set('agent-interaction-q1', { querySelector: () => ({}) });
  h.emit({ type: 'jigsmith_interaction', kind: 'questions', blocking: true,
    requestId: 'q1', pending: true, submission_id: firstId });
  h.emit({ type: 'jigsmith_question_paused', requestId: 'q1' });
  h.session.reportAttachmentRemoval('file-1');
  const detail = { sessionId: 'session-1', streamId: 'old', requestId: 'q1',
    questions: [{ id: 'title', question: 'Which title?' }],
    responseBody: { action: 'message', message: 'My answer' } };
  await h.page.document.dispatchEvent({ type: 'jigsmith:resume-question', detail });
  const result = await detail.response;
  assert.equal(result.ok, false);
  assert.match(result.message, /reselect/);
  assert.equal(h.queueRow.sendHidden(), true, 'a non-reusable file blocks sending');
  await h.queueRow.restore();
  assert.equal(h.restored[0].attachmentRevision, 0);
  assert.equal(h.restored[0].attachments[0].id, 'file-1');
  assert.equal(h.restored[0].attachments[0].unavailable, true);
  h.dispose();
});

for (const [label, status, code] of [
  ['an expired staged file', 400, 'attachment_missing'],
  ['an inaccessible saved file', 409, 'attachment_unavailable']
]) {
  test(`a reviewed attached resend with ${label} holds for actionable reselection`, async () => {
    let creates = 0;
    const h = await harness({ responses: {
      create: () => {
        creates++;
        return creates === 1
          ? json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'first', stream_id: 'old',
            attachments: [], attachment_revision: 0 })
          : json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'again', stream_id: 'new',
            attachments: [], attachment_revision: 0 });
      },
      prompt: () => acceptedSubmission()
    } });
    assert.equal((await h.session.submit(attachedDraft('Change with file'))).kind, 'accepted');
    const firstId = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
    h.emit({ type: 'message_end',
      message: { role: 'user', content: [{ type: 'text', text: 'Change with file' }], timestamp: 1 },
      attachments: [{ id: 'file-1', name: 'notes.txt', mime_type: 'text/plain', size: 12 }],
      attachment_revision: 1, submission_id: firstId });
    h.questionCards.set('agent-interaction-q1', { querySelector: () => ({}) });
    h.emit({ type: 'jigsmith_interaction', kind: 'questions', blocking: true,
      requestId: 'q1', pending: true, submission_id: firstId });
    h.emit({ type: 'jigsmith_question_paused', requestId: 'q1' });
    const detail = { sessionId: 'session-1', streamId: 'old', requestId: 'q1',
      questions: [{ id: 'title', question: 'Which title?' }],
      responseBody: { action: 'message', message: 'My answer' } };
    await h.page.document.dispatchEvent({ type: 'jigsmith:resume-question', detail });
    assert.equal((await detail.response).retired, true);
    await h.queueRow.restore();
    h.api.set('prompt', () => json(status, { error: 'Not found', code },
      { 'X-Jigsmith-Submission-Status': 'refused' }));
    const removed = [];
    h.page.document.addEventListener('jigsmith:attachment-removed', event => removed.push(event.detail));
    const resent = await h.session.submit(h.restored[0]);
    assert.equal(resent.kind, 'held');
    assert.equal(resent.review, true);
    assert.match(resent.message, /no longer available/);
    assert.equal(removed.length, 1);
    assert.equal(removed[0].attachmentId, 'file-1');
    assert.equal(h.api.prompts().length, 2);
    h.dispose();
  });
}

test('an occupied slot keeps a paused attached question and its answer for retry', async () => {
  let creates = 0;
  let restoreDeclined = true;
  const h = await harness({
    restore: () => !restoreDeclined,
    responses: {
      create: () => {
        creates++;
        return creates === 1
          ? json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'first', stream_id: 'old' })
          : json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'again', stream_id: 'new' });
      },
      prompt: () => acceptedSubmission()
    }
  });
  assert.equal((await h.session.submit(attachedDraft('Change with file'))).kind, 'accepted');
  const firstId = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  assert.equal((await h.session.submit(draft('Waiting change'))).kind, 'queued');
  assert.equal(h.queueRow.prompt(), 'Waiting change');
  h.questionCards.set('agent-interaction-q1', { querySelector: () => ({}) });
  h.emit({ type: 'jigsmith_interaction', kind: 'questions', blocking: true,
    requestId: 'q1', pending: true, submission_id: firstId });
  h.emit({ type: 'jigsmith_question_paused', requestId: 'q1' });
  assert.equal(h.lastRun().phase, 'asking');

  const detail = { sessionId: 'session-1', streamId: 'old', requestId: 'q1',
    questions: [{ id: 'title', question: 'Which title?' }],
    responseBody: { action: 'message', message: 'My answer' } };
  await h.page.document.dispatchEvent(new CustomEvent('jigsmith:resume-question', { detail }));
  const refused = await detail.response;
  assert.equal(refused.ok, false);
  assert.notEqual(refused.retired, true, 'the question stays available to retry');
  assert.equal(refused.retryStream, 'old');
  assert.match(refused.message, /Remove or restore the waiting change/);
  assert.equal(creates, 1, 'the paused process is not restarted while the slot is occupied');
  assert.equal(h.api.prompts().length, 1);
  assert.equal(h.queueRow.hidden(), false);
  assert.equal(h.queueRow.prompt(), 'Waiting change', 'the waiting change keeps its place');
  assert.equal(h.restored.length, 0, 'the composer draft is never overwritten or offered a declined restore');
  assert.equal(h.lastRun().phase, 'asking');
  assert.deepEqual([...h.lastRun().pending], ['q1']);

  h.queueRow.remove();
  assert.equal(h.queueRow.hidden(), true);
  const retry = { ...detail, response: undefined };
  await h.page.document.dispatchEvent(new CustomEvent('jigsmith:resume-question', { detail: retry }));
  const held = await retry.response;
  assert.equal(held.ok, false);
  assert.equal(held.retired, true);
  assert.match(held.message, /Review/);
  assert.equal(creates, 2);
  assert.equal(h.api.prompts().length, 1, 'nothing is sent automatically');
  assert.equal(h.queueRow.hidden(), false);
  assert.equal(h.queueRow.sendHidden(), true, 'the reviewed question waits for the person');
  assert.match(h.queueRow.prompt(), /Change with file/);
  assert.match(h.queueRow.prompt(), /My answer/);
  assert.match(h.queueRow.prompt(), /notes\.txt/);
  assert.equal(h.restored.length, 0);

  restoreDeclined = false;
  await h.queueRow.restore();
  assert.equal(h.restored.length, 1);
  assert.match(h.restored[0].text, /Change with file/);
  assert.match(h.restored[0].text, /My answer/);
  assert.equal(h.restored[0].attachments[0].id, 'file-1');
  h.dispose();
});

// --- receipt consolidation regressions (Exh-b81t) --------------------------

for (const failure of ['reject', 'timeout']) {
  test(`an older reconciliation ${failure} cannot erase an accepted reconnect question`, async () => {
    const firstTicket = deferred();
    let submissionTickets = 0;
    const h = await harness({ responses: {
      create: () => json(201, {
        id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
      }),
      prompt: () => Promise.reject(new Error('network down')),
      ticket: call => {
        const query = new URLSearchParams(call.query);
        const submissionId = query.get('submission_id');
        if (!submissionId) return json(201, { sse_ticket: 'ticket-2' });
        submissionTickets++;
        if (submissionTickets === 1) return firstTicket.promise;
        return json(201, {
          sse_ticket: 'ticket-3', stream_id: 'stream-1', running: true, stream_sequence: 1,
          submission: {
            id: submissionId, status: 'accepted', sequence: 1,
            pending_interactions: [{
              type: 'jigsmith_interaction', kind: 'questions', blocking: true,
              requestId: 'q1', pending: true, submission_id: submissionId, revision: 1
            }]
          }
        });
      }
    } });
    let settled = null;
    const pending = h.session.submit(attachedDraft('Question after reconnect'))
      .then(result => { settled = result; return result; });
    await h.settle();
    const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
    assert.ok(id);
    assert.equal(submissionTickets, 1);
    h.questionCards.set('agent-interaction-q1', {
      querySelector: selector => selector === 'form' || selector === 'legend' ? {} : null
    });
    h.stream().fail();
    await h.ticks.advance(1000);
    await h.settle();
    assert.equal(h.lastRun().phase, 'asking');
    assert.ok(h.lastRun().pending.includes('q1'));

    if (failure === 'reject') firstTicket.reject(new Error('network down'));
    else await h.ticks.advance(10000);
    await h.settle();
    const result = await pending;
    assert.equal(result.kind, 'accepted');
    assert.equal(settled.kind, 'accepted');
    assert.equal(h.lastRun().phase, 'asking');
    assert.ok(h.lastRun().pending.includes('q1'));
    assert.equal(h.stopHidden(), false);
    assert.equal(notices(h).some(text => /may not have reached/.test(text)), false);
    h.dispose();
  });
}

test('terminal reconciliation retires uncertainty so replay does not finish a submission twice', async () => {
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
    }),
    prompt: () => Promise.reject(new Error('network down')),
    ticket: call => {
      const query = new URLSearchParams(call.query);
      const submissionId = query.get('submission_id');
      if (!submissionId) return json(201, { sse_ticket: 'ticket-2' });
      return json(201, {
        sse_ticket: 'ticket-2', stream_id: 'stream-1', running: false, stream_sequence: 1,
        submission: { id: submissionId, status: 'done', sequence: 1 }
      });
    }
  } });
  assert.equal((await h.session.submit(attachedDraft('Settle once'))).kind, 'accepted');
  const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  assert.equal(h.finished.length, 1);
  assert.equal(h.finished[0].outcome, 'done');

  h.emit({ type: 'message_end', message: { role: 'user', content: 'Settle once', timestamp: 1 }, submission_id: id });
  h.emit({ type: 'agent_settled', submission_id: id });
  await h.settle();
  assert.equal(h.finished.length, 1, 'a replay does not reopen the finished submission');
  assert.equal(h.lastRun().phase, 'idle');
  h.dispose();
});

test('a stopped reconnect retires uncertainty before replay and never returns to working', async () => {
  const firstTicket = deferred();
  let submissionTickets = 0;
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
    }),
    prompt: () => Promise.reject(new Error('network down')),
    ticket: call => {
      const query = new URLSearchParams(call.query);
      const submissionId = query.get('submission_id');
      if (!submissionId) return json(201, { sse_ticket: 'ticket-2' });
      submissionTickets++;
      if (submissionTickets === 1) return firstTicket.promise;
      return json(201, {
        sse_ticket: 'ticket-3', stream_id: 'stream-1', running: false, stream_sequence: 1,
        submission: { id: submissionId, status: 'stopped', sequence: 1 }
      });
    }
  } });
  let settled = null;
  const pending = h.session.submit(attachedDraft('Stop once'))
    .then(result => { settled = result; return result; });
  await h.settle();
  const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  assert.ok(id);
  h.stream().fail();
  await h.ticks.advance(1000);
  await h.settle();
  assert.equal(h.finished.length, 1);
  assert.equal(h.finished[0].outcome, 'stopped');

  firstTicket.reject(new Error('network down'));
  await h.settle();
  const result = await pending;
  assert.equal(result.kind, 'accepted');
  assert.equal(settled.kind, 'accepted');
  const runsAtStop = h.runs.length;
  h.emit({ type: 'message_end', message: { role: 'user', content: 'Stop once', timestamp: 1 }, submission_id: id });
  h.emit({ type: 'agent_settled', submission_id: id });
  await h.settle();
  assert.equal(h.finished.length, 1, 'the stopped terminal receipt stays authoritative');
  assert.equal(h.finished[0].outcome, 'stopped');
  assert.equal(h.runs.slice(runsAtStop).some(run => run.phase === 'working'), false);
  assert.equal(h.lastRun().phase, 'idle');
  h.dispose();
});

test('late acceptance releases its queued upload while a distinct waiting change stays', async () => {
  let promptCalls = 0;
  const uploaded = new File(['hello'], 'notes.txt', { type: 'text/plain' });
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
      attachments: [], attachment_revision: 0
    }),
    prompt: () => {
      promptCalls++;
      if (promptCalls === 1) return acceptedSubmission();
      if (promptCalls === 2) return Promise.reject(new Error('network down'));
      return acceptedSubmission();
    },
    ticket: call => {
      const query = new URLSearchParams(call.query);
      if (query.get('submission_id')) return json(503, { error: 'unavailable' });
      return json(201, { sse_ticket: 'ticket-2' });
    }
  } });
  assert.equal((await h.session.submit(draft('First ordinary'))).kind, 'accepted');
  const upload = {
    ...attachedDraft('Uploaded draft', [{ file: uploaded, name: 'notes.txt', mime_type: 'text/plain', size: 5 }]),
    id: 'upload-draft'
  };
  assert.equal((await h.session.submit(upload)).kind, 'queued');
  h.echo('First ordinary');
  h.emit({ type: 'agent_settled' });
  await h.settle();
  await h.settle();
  await h.settle();
  assert.equal(h.api.prompts().length, 2);
  const id = h.api.promptHeaders()[1]['X-Jigsmith-Submission-ID'];
  assert.ok(id);
  assert.equal(h.queueRow.hidden(), false);
  assert.match(h.queueRow.status(), /may not have reached/);
  assert.match(h.queueRow.prompt(), /Uploaded draft/);

  h.emit({ type: 'message_end',
    message: { role: 'user', content: [{ type: 'text', text: 'Uploaded draft' }], timestamp: 3 },
    submission_id: id });
  await h.settle();
  assert.equal(h.queueRow.hidden(), true, 'the matching acceptance releases its own queued draft');
  assert.equal(h.admitted.some(item => item.id === 'upload-draft'), true,
    'its held marks and browser files are released');

  assert.equal((await h.session.submit(draft('Distinct waiting change'))).kind, 'queued');
  h.emit({ type: 'agent_settled', submission_id: id });
  await h.settle();
  assert.equal(h.queueRow.hidden(), false);
  assert.equal(h.queueRow.prompt(), 'Distinct waiting change');
  assert.equal(h.finished.at(-1).outcome, 'done');
  h.queueRow.remove();
  assert.equal((await h.session.submit(attachedDraft('Next change'))).kind, 'accepted');
  h.dispose();
});

// --- queue ownership regressions (Exh-b81t) --------------------------------

for (const timing of ['before-settlement', 'after-settlement']) {
  test(`a delayed accepted HTTP ${timing} does not strand the next queued change`, async () => {
    const uploadGate = deferred();
    const thirdGate = deferred();
    let promptCalls = 0;
    const h = await harness({ responses: {
      create: () => json(201, {
        id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
      }),
      prompt: () => {
        promptCalls++;
        if (promptCalls === 1) return acceptedSubmission();
        return promptCalls === 2 ? uploadGate.promise : thirdGate.promise;
      }
    } });
    assert.equal((await h.session.submit({ ...draft('First change'), id: 'first-draft' })).kind, 'accepted');
    const upload = {
      ...attachedDraft('Uploaded change', [{ file: new File(['hello'], 'notes.txt', { type: 'text/plain' }),
        name: 'notes.txt', mime_type: 'text/plain', size: 5 }]),
      id: 'upload-draft'
    };
    assert.equal((await h.session.submit(upload)).kind, 'queued');
    h.echo('First change');
    h.emit({ type: 'agent_settled' });
    await h.settle();
    await h.settle();
    assert.equal(h.api.prompts().length, 2);
    const uploadId = h.api.promptHeaders()[1]['X-Jigsmith-Submission-ID'];
    assert.ok(uploadId);

    h.emit({ type: 'message_end',
      message: { role: 'user', content: [{ type: 'text', text: 'Uploaded change' }], timestamp: 2 },
      submission_id: uploadId });
    await h.settle();
    assert.equal(h.queueRow.hidden(), true, 'echo acceptance releases the upload slot while HTTP waits');
    const third = {
      ...attachedDraft('Third change', [{ id: 'saved-3', name: 'third.txt', mime_type: 'text/plain', size: 5 }]),
      id: 'third-draft'
    };
    assert.equal((await h.session.submit(third)).kind, 'queued');
    assert.equal(h.queueRow.prompt(), 'Third change — files: third.txt');

    if (timing === 'before-settlement') {
      uploadGate.resolve(acceptedSubmission());
      await h.settle();
      assert.equal(h.api.prompts().length, 2, 'the upload is still running');
    }
    h.emit({ type: 'agent_settled', submission_id: uploadId });
    await h.settle();
    await h.settle();
    const uploadFinished = h.finished.find(item => item.draftId === 'upload-draft');
    assert.equal(uploadFinished?.outcome, 'done');
    assert.equal(uploadFinished?.complete, true, 'Undo stays available for the clean upload');
    assert.equal(h.api.prompts().length, 3, 'the third change advances after settlement');
    assert.equal(h.queueRow.hidden(), false, 'the third change keeps its own reserved slot');
    assert.equal(h.queueRow.prompt(), 'Third change — files: third.txt');
    assert.equal(h.queueRow.status(), 'Sending…');

    if (timing === 'after-settlement') {
      uploadGate.resolve(acceptedSubmission());
      await h.settle();
      assert.equal(h.api.prompts().length, 3,
        'the delayed upload HTTP answer neither admits again nor discards the third change');
      assert.equal(h.queueRow.prompt(), 'Third change — files: third.txt');
      assert.equal(h.queueRow.status(), 'Sending…');
    }
    thirdGate.resolve(acceptedSubmission());
    await h.settle();
    assert.equal(h.queueRow.hidden(), true);
    assert.equal(h.admitted.filter(item => item.id === 'upload-draft').length, 1,
      'the upload releases its marks once');
    assert.equal(h.admitted.filter(item => item.id === 'third-draft').length, 1,
      'the third change releases its own marks once');
    const thirdId = h.api.promptHeaders()[2]['X-Jigsmith-Submission-ID'];
    assert.ok(thirdId && thirdId !== uploadId);
    h.emit({ type: 'message_end',
      message: { role: 'user', content: [{ type: 'text', text: 'Third change' }], timestamp: 3 },
      submission_id: thirdId });
    h.emit({ type: 'agent_settled', submission_id: thirdId });
    await h.settle();
    const thirdFinished = h.finished.find(item => item.draftId === 'third-draft');
    assert.equal(thirdFinished?.outcome, 'done');
    assert.equal(thirdFinished?.complete, true);
    assert.equal(h.api.prompts().length, 3);
    h.dispose();
  });
}

for (const durable of [true, false]) {
  test(`a queued upload with durable=${durable} process loss after unknown is cleaned once`, async () => {
    let lost = false;
    let promptCalls = 0;
    let creates = 0;
    const h = await harness({ responses: {
      create: () => {
        creates++;
        return json(201, {
          id: 'session-' + creates, artifact_id: 'art-1',
          sse_ticket: 'ticket-' + creates, stream_id: 'stream-' + creates,
          attachments: [], attachment_revision: 0
        });
      },
      prompt: () => {
        promptCalls++;
        if (promptCalls === 1) return acceptedSubmission();
        return lost ? acceptedSubmission() : Promise.reject(new Error('network down'));
      },
      ticket: call => {
        const query = new URLSearchParams(call.query);
        if (!query.get('submission_id')) return json(201, { sse_ticket: 'ticket-2' });
        if (lost) return json(409, { process_lost: true, durable });
        return json(503, { error: 'unavailable' });
      }
    } });
    assert.equal((await h.session.submit(draft('First change'))).kind, 'accepted');
    const upload = {
      ...attachedDraft('Unknown upload', [{ file: new File(['hello'], 'notes.txt', { type: 'text/plain' }),
        name: 'notes.txt', mime_type: 'text/plain', size: 5 }]),
      id: 'unknown-upload'
    };
    assert.equal((await h.session.submit(upload)).kind, 'queued');
    h.echo('First change');
    h.emit({ type: 'agent_settled' });
    await h.settle();
    await h.settle();
    await h.settle();
    assert.equal(h.api.prompts().length, 2);
    const uploadId = h.api.promptHeaders()[1]['X-Jigsmith-Submission-ID'];
    assert.ok(uploadId);
    assert.equal(h.queueRow.hidden(), false);
    assert.match(h.queueRow.status(), /may not have reached/);
    assert.equal(h.finished.find(item => item.draftId === 'unknown-upload')?.outcome, 'unknown');

    lost = true;
    h.stream().fail();
    await h.ticks.advance(1000);
    await h.settle();
    await h.settle();
    assert.ok(h.api.tickets().some(call => new URLSearchParams(call.query).get('submission_id') === uploadId
      && new URLSearchParams(call.query).get('stream_id') === 'stream-1'));
    if (durable) {
      assert.equal(h.queueRow.hidden(), true, 'durable acceptance releases its own queued upload');
      assert.equal(h.admitted.filter(item => item.id === 'unknown-upload').length, 1,
        'its marks and files are released once');
      const next = await h.session.submit(draft('After durable'));
      assert.equal(next.kind, 'accepted', 'the accepted upload no longer blocks later sends');
      assert.equal(h.api.prompts().length, 3);
    } else {
      assert.equal(h.queueRow.hidden(), false);
      assert.equal(h.queueRow.prompt(), 'Unknown upload — files: notes.txt');
      assert.equal(h.queueRow.status(), 'The request may not have reached the agent. Check the conversation before sending it again.');
      assert.equal(h.queueRow.sendHidden(), true);
      assert.equal(h.queueRow.restoreHidden(), false);
      const next = await h.session.submit(draft('Blocked by held upload'));
      assert.equal(next.kind, 'rejected');
      assert.match(next.message, /change is waiting/);
      assert.equal(h.api.prompts().length, 2);
    }
    h.dispose();
  });
}

test('durable acceptance releases its queued upload while a distinct waiting draft stays held', async () => {
  const active = [{ id: 'att-1', name: 'notes.txt', mime_type: 'text/plain', size: 5 }];
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
      attachments: [], attachment_revision: 0
    }),
    prompt: () => acceptedSubmission(),
    ticket: call => {
      const query = new URLSearchParams(call.query);
      if (query.get('submission_id')) return json(409, { process_lost: true, durable: true });
      return json(201, { sse_ticket: 'ticket-2' });
    }
  } });
  assert.equal((await h.session.submit({
    ...draft('First change'), attachmentRevision: 0, attachments: active
  })).kind, 'accepted');
  const firstId = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  assert.equal((await h.session.submit({
    ...attachedDraft('Distinct waiting', active), id: 'distinct-draft'
  })).kind, 'queued');

  h.emit({ type: 'jigsmith_session_closed' });
  await h.settle();
  assert.ok(h.api.tickets().some(call => new URLSearchParams(call.query).get('submission_id') === firstId));
  assert.equal(h.finished[0].outcome, 'done');
  assert.equal(h.finished[0].complete, false);
  assert.equal(h.queueRow.hidden(), false, 'the distinct waiting draft is preserved');
  assert.equal(h.queueRow.prompt(), 'Distinct waiting — files: notes.txt');
  assert.equal(h.queueRow.sendHidden(), true, 'process loss still requires review');
  assert.equal(h.queueRow.restoreHidden(), false);
  assert.equal(h.admitted.length, 0, 'the accepted submission does not release the distinct draft');
  h.dispose();
});

// --- admission ordering regressions (Exh-b81t) ------------------------------

test('an explicit retry after a queued upload refusal binds its regenerated id', async () => {
  const retryGate = deferred();
  const thirdGate = deferred();
  let promptCalls = 0;
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
    }),
    prompt: () => {
      promptCalls++;
      if (promptCalls === 1) return acceptedSubmission();
      if (promptCalls === 2) {
        return json(409, { error: 'Not accepted' }, { 'X-Jigsmith-Submission-Status': 'refused' });
      }
      return promptCalls === 3 ? retryGate.promise : thirdGate.promise;
    }
  } });
  assert.equal((await h.session.submit({ ...draft('First change'), id: 'first-draft' })).kind, 'accepted');
  const upload = {
    ...attachedDraft('Uploaded retry', [{ file: new File(['hello'], 'notes.txt', { type: 'text/plain' }),
      name: 'notes.txt', mime_type: 'text/plain', size: 5 }]),
    id: 'upload-draft'
  };
  assert.equal((await h.session.submit(upload)).kind, 'queued');
  h.echo('First change');
  h.emit({ type: 'agent_settled' });
  await h.settle(); await h.settle(); await h.settle();
  assert.equal(h.api.prompts().length, 2);
  const refusedId = h.api.promptHeaders()[1]['X-Jigsmith-Submission-ID'];
  assert.ok(refusedId);
  assert.equal(h.queueRow.hidden(), false);
  assert.equal(h.queueRow.sendHidden(), false, 'the refusal holds the queued upload for retry');

  const retrySend = h.queueRow.send();
  await h.settle(); await h.settle();
  assert.equal(h.api.prompts().length, 3);
  const retryId = h.api.promptHeaders()[2]['X-Jigsmith-Submission-ID'];
  assert.ok(retryId && retryId !== refusedId, 'the retry owns a regenerated submission id');

  h.emit({ type: 'message_end',
    message: { role: 'user', content: 'Uploaded retry', timestamp: 2 }, submission_id: retryId });
  await h.settle();
  assert.equal(h.queueRow.hidden(), true, 'the matching echo releases the retried upload');
  const third = {
    ...attachedDraft('Third change', [{ id: 'saved-3', name: 'third.txt', mime_type: 'text/plain', size: 5 }]),
    id: 'third-draft'
  };
  assert.equal((await h.session.submit(third)).kind, 'queued');
  h.questionCards.set('agent-interaction-q-retry', {
    querySelector: selector => selector === 'form' ? {} : null
  });
  h.emit({ type: 'jigsmith_interaction', kind: 'questions', blocking: true,
    requestId: 'q-retry', pending: true, submission_id: retryId });
  h.emit({ type: 'jigsmith_interaction', kind: 'questions', blocking: true,
    requestId: 'q-retry', pending: false, submission_id: retryId });
  await h.settle();
  assert.equal(h.api.prompts().length, 3, 'the third change waits for a clean settlement');

  h.emit({ type: 'agent_settled', submission_id: retryId });
  await h.settle(); await h.settle(); await h.settle();
  assert.equal(h.api.prompts().length, 4, 'the third change advances after the clean settlement');
  const thirdId = h.api.promptHeaders()[3]['X-Jigsmith-Submission-ID'];
  assert.ok(thirdId && thirdId !== retryId && thirdId !== refusedId);
  assert.equal(h.queueRow.prompt(), 'Third change — files: third.txt');
  assert.equal(h.queueRow.status(), 'Sending…');

  retryGate.resolve(acceptedSubmission());
  await h.settle();
  await retrySend;
  assert.equal(h.api.prompts().length, 4, 'the delayed HTTP answer neither admits nor displaces the third change');
  assert.equal(h.queueRow.prompt(), 'Third change — files: third.txt');
  assert.equal(h.queueRow.status(), 'Sending…');

  thirdGate.resolve(acceptedSubmission());
  await h.settle();
  assert.equal(h.queueRow.hidden(), true);
  assert.equal(h.admitted.filter(item => item.id === 'upload-draft').length, 1,
    'the retried upload releases its files once');
  assert.equal(h.admitted.filter(item => item.id === 'third-draft').length, 1,
    'the third change releases its own files once');
  h.emit({ type: 'message_end',
    message: { role: 'user', content: 'Third change', timestamp: 3 }, submission_id: thirdId });
  h.emit({ type: 'agent_settled', submission_id: thirdId });
  await h.settle();
  assert.equal(h.finished.find(item => item.draftId === 'third-draft')?.complete, true);
  h.dispose();
});

for (const httpBeforeFinish of [true, false]) {
  test(`a delayed HTTP acceptance waits for unresolved onFinished (${httpBeforeFinish ? 'HTTP first' : 'finish first'})`, async () => {
    const uploadGate = deferred();
    const thirdGate = deferred();
    const finishedGate = deferred();
    let promptCalls = 0;
    const h = await harness({ responses: {
      create: () => json(201, {
        id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
      }),
      prompt: () => {
        promptCalls++;
        if (promptCalls === 1) return acceptedSubmission();
        return promptCalls === 2 ? uploadGate.promise : thirdGate.promise;
      }
    } });
    assert.equal((await h.session.submit({ ...draft('First change'), id: 'first-draft' })).kind, 'accepted');
    const upload = {
      ...attachedDraft('Uploaded change', [{ file: new File(['hello'], 'notes.txt', { type: 'text/plain' }),
        name: 'notes.txt', mime_type: 'text/plain', size: 5 }]),
      id: 'upload-draft'
    };
    assert.equal((await h.session.submit(upload)).kind, 'queued');
    h.echo('First change');
    h.emit({ type: 'agent_settled' });
    await h.settle(); await h.settle(); await h.settle();
    assert.equal(h.api.prompts().length, 2);
    const uploadId = h.api.promptHeaders()[1]['X-Jigsmith-Submission-ID'];
    assert.ok(uploadId);
    h.setFinishedGate(finishedGate);

    h.emit({ type: 'message_end',
      message: { role: 'user', content: 'Uploaded change', timestamp: 2 }, submission_id: uploadId });
    h.emit({ type: 'jigsmith_artifact_saved', artifactId: 'art-1', action: 'updated', submission_id: uploadId });
    await h.settle();
    const third = {
      ...attachedDraft('Third change', [{ id: 'saved-3', name: 'third.txt', mime_type: 'text/plain', size: 5 }]),
      id: 'third-draft'
    };
    assert.equal((await h.session.submit(third)).kind, 'queued');
    h.emit({ type: 'agent_settled', submission_id: uploadId });
    await h.settle(); await h.settle();
    assert.equal(h.finished.find(item => item.draftId === 'upload-draft')?.artifactSaved, true);
    assert.equal(h.api.prompts().length, 2, 'the third change waits for onFinished');

    if (httpBeforeFinish) {
      uploadGate.resolve(acceptedSubmission());
      await h.settle(); await h.settle();
      assert.equal(h.api.prompts().length, 2,
        'a delayed HTTP acceptance cannot dispatch before onFinished resolves');
      finishedGate.resolve();
      await h.settle(); await h.settle();
    } else {
      finishedGate.resolve();
      await h.settle(); await h.settle();
      assert.equal(h.api.prompts().length, 3, 'the completion gate advances the third change');
      uploadGate.resolve(acceptedSubmission());
      await h.settle(); await h.settle();
      assert.equal(h.api.prompts().length, 3,
        'a late HTTP acceptance does not dispatch the third change twice');
    }
    assert.equal(h.api.prompts().length, 3, 'the third change dispatches once after the gate');
    assert.equal(h.queueRow.prompt(), 'Third change — files: third.txt');
    assert.equal(h.queueRow.status(), 'Sending…');
    thirdGate.resolve(acceptedSubmission());
    await h.settle();
    assert.equal(h.queueRow.hidden(), true);
    assert.equal(h.admitted.filter(item => item.id === 'upload-draft').length, 1);
    assert.equal(h.admitted.filter(item => item.id === 'third-draft').length, 1);
    h.dispose();
  });
}

for (const mode of [
  { label: 'terminal', status: 'done', replayed: false, echo: false },
  { label: 'replayed', status: 'accepted', replayed: true, echo: false },
  { label: 'terminal plus echo while reconciling', status: 'done', replayed: false, echo: true }
]) {
  for (const durable of [true, false]) {
    test(`a queued upload with ${mode.label} ${durable ? 'releases' : 'is preserved'} after process loss durable=${durable}`, async () => {
      const receiptGate = deferred();
      let promptCalls = 0;
      const h = await harness({ responses: {
        create: () => json(201, {
          id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
        }),
        prompt: () => {
          promptCalls++;
          return promptCalls === 1
            ? acceptedSubmission()
            : acceptedSubmission(mode.status, { replayed: mode.replayed });
        },
        ticket: call => {
          const query = new URLSearchParams(call.query);
          if (!query.get('submission_id')) return json(201, { sse_ticket: 'ticket-2' });
          return receiptGate.promise;
        }
      } });
      assert.equal((await h.session.submit({ ...draft('First change'), id: 'first-draft' })).kind, 'accepted');
      const upload = {
        ...attachedDraft('Uploaded change', [{ file: new File(['hello'], 'notes.txt', { type: 'text/plain' }),
          name: 'notes.txt', mime_type: 'text/plain', size: 5 }]),
        id: 'upload-draft'
      };
      assert.equal((await h.session.submit(upload)).kind, 'queued');
      h.echo('First change');
      h.emit({ type: 'agent_settled' });
      await h.settle(); await h.settle(); await h.settle();
      assert.equal(h.api.prompts().length, 2);
      const uploadId = h.api.promptHeaders()[1]['X-Jigsmith-Submission-ID'];
      assert.ok(uploadId);
      const lookup = h.api.tickets().find(call =>
        new URLSearchParams(call.query).get('submission_id') === uploadId);
      assert.ok(lookup, 'the terminal or replayed receipt asks the ticket route before releasing the draft');
      if (mode.echo) {
        h.emit({ type: 'message_end',
          message: { role: 'user', content: 'Uploaded change', timestamp: 2 }, submission_id: uploadId });
        await h.settle();
      }
      assert.equal(h.queueRow.hidden(), false, 'the queued draft stays reserved through reconciliation');
      assert.equal(h.queueRow.prompt(), 'Uploaded change — files: notes.txt');
      assert.equal(h.admitted.filter(item => item.id === 'upload-draft').length, 0);

      receiptGate.resolve(json(409, { process_lost: true, durable }));
      await h.settle(); await h.settle(); await h.settle();
      const finished = h.finished.find(item => item.draftId === 'upload-draft');
      if (durable) {
        assert.equal(h.queueRow.hidden(), true, 'durable acceptance releases its own queued upload');
        assert.equal(h.admitted.filter(item => item.id === 'upload-draft').length, 1);
        assert.equal(finished?.outcome, 'done');
        assert.equal(finished?.complete, false);
        assert.equal((await h.session.submit(draft('After durable'))).kind, 'accepted');
      } else {
        assert.equal(h.queueRow.hidden(), false);
        assert.equal(h.queueRow.prompt(), 'Uploaded change — files: notes.txt');
        assert.equal(h.queueRow.status(), 'The request may not have reached the agent. Check the conversation before sending it again.');
        assert.equal(h.queueRow.restoreHidden(), false);
        assert.equal(h.queueRow.sendHidden(), true);
        assert.equal(h.admitted.filter(item => item.id === 'upload-draft').length, 0);
        assert.equal(finished?.outcome, 'unknown');
        assert.equal(finished?.complete, false);
        const next = await h.session.submit(draft('Blocked by held upload'));
        assert.equal(next.kind, 'rejected');
        assert.equal(h.api.prompts().length, 2);
        await h.queueRow.restore();
        assert.equal(h.restored.at(-1).text, 'Uploaded change');
        assert.equal(h.restored.at(-1).attachments[0].name, 'notes.txt');
      }
      h.dispose();
    });
  }
}

test('a stale ticket for queued A cannot hold the next queued change after B', async () => {
  const aPrompt = deferred();
  const aTicket = deferred();
  const cPrompt = deferred();
  let promptCalls = 0;
  let aId = '';
  const h = await harness({ responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
      attachments: [], attachment_revision: 0
    }),
    prompt: () => {
      promptCalls++;
      if (promptCalls === 1) return acceptedSubmission();
      if (promptCalls === 2) return aPrompt.promise;
      if (promptCalls === 3) return acceptedSubmission();
      return cPrompt.promise;
    },
    ticket: call => {
      const query = new URLSearchParams(call.query);
      return query.get('submission_id') === aId ? aTicket.promise : json(201, { sse_ticket: 'ticket-2' });
    }
  } });
  assert.equal((await h.session.submit(draft('First change'))).kind, 'accepted');
  const queuedA = {
    ...attachedDraft('Queued A', [{ id: 'saved-a', name: 'a.txt', mime_type: 'text/plain', size: 5 }]),
    id: 'a-draft'
  };
  assert.equal((await h.session.submit(queuedA)).kind, 'queued');
  h.echo('First change');
  h.emit({ type: 'agent_settled' });
  await h.settle(); await h.settle(); await h.settle();
  assert.equal(promptCalls, 2);
  aId = h.api.promptHeaders()[1]['X-Jigsmith-Submission-ID'];
  assert.ok(aId);
  aPrompt.reject(new Error('network down'));
  await h.settle();
  assert.ok(h.api.tickets().some(call => new URLSearchParams(call.query).get('submission_id') === aId),
    'A is waiting on its reconciliation ticket');

  h.emit({ type: 'message_end',
    message: { role: 'user', content: [{ type: 'text', text: 'Queued A' }], timestamp: 2 },
    submission_id: aId });
  h.emit({ type: 'agent_settled', submission_id: aId });
  await h.settle(); await h.settle(); await h.settle();
  assert.equal(h.queueRow.hidden(), true, 'A’s echo and settlement release its slot');

  const b = {
    ...attachedDraft('B change', [{ id: 'saved-b', name: 'b.txt', mime_type: 'text/plain', size: 5 }]),
    id: 'b-draft'
  };
  assert.equal((await h.session.submit(b)).kind, 'accepted');
  assert.equal(promptCalls, 3);
  const c = {
    ...attachedDraft('Queued C', [{ id: 'saved-c', name: 'c.txt', mime_type: 'text/plain', size: 5 }]),
    id: 'c-draft'
  };
  assert.equal((await h.session.submit(c)).kind, 'queued');
  assert.equal(h.queueRow.status(), 'Sends if the current change succeeds.');

  aTicket.resolve(json(503, { error: 'unavailable' }));
  await h.settle(); await h.settle();
  assert.equal(h.queueRow.status(), 'Sends if the current change succeeds.',
    'A’s delayed ticket does not hold C');

  const bId = h.api.promptHeaders()[2]['X-Jigsmith-Submission-ID'];
  h.emit({ type: 'message_end',
    message: { role: 'user', content: [{ type: 'text', text: 'B change' }], timestamp: 3 },
    submission_id: bId });
  h.emit({ type: 'agent_settled', submission_id: bId });
  await h.settle(); await h.settle(); await h.settle();
  assert.equal(promptCalls, 4, 'C advances after B settles cleanly');
  assert.equal(h.queueRow.prompt(), 'Queued C — files: c.txt');
  assert.equal(h.queueRow.status(), 'Sending…');
  cPrompt.resolve(acceptedSubmission());
  await h.settle();
  assert.equal(h.queueRow.hidden(), true);
  h.dispose();
});

// --- R12 regressions (Exh-b81t) ---------------------------------------------

for (const [from, to] of [[false, true], [true, false]]) {
  test(`a changed privacy (${from}->${to}) holds an uncertain attached retry without rotating its id`, async () => {
    let promptCalls = 0;
    const privacy = privacyStub(from);
    const h = await harness({ privacy, responses: {
      create: () => json(201, {
        id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
        attachments: [], attachment_revision: 0, private_state: from, privacy_revision: 0
      }),
      prompt: () => {
        promptCalls++;
        return promptCalls === 1 ? Promise.reject(new Error('network down')) : acceptedSubmission();
      },
      ticket: call => {
        const query = new URLSearchParams(call.query);
        return query.get('submission_id')
          ? json(201, { sse_ticket: 'ticket-2', stream_id: 'stream-1', running: false, stream_sequence: 0,
            submission: { id: query.get('submission_id'), status: 'unknown', sequence: 0 } })
          : json(201, { sse_ticket: 'ticket-2' });
      }
    } });
    assert.equal((await h.session.submit(attachedDraft('Changed privacy'))).kind, 'held');
    const oldId = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
    assert.equal(h.api.promptBodies()[0].expect_private_state, from);
    privacy.intended = to;
    const held = await h.session.submit(attachedDraft('Changed privacy'));
    assert.equal(held.kind, 'held');
    assert.match(held.message, /private mode changed/);
    assert.equal(h.api.prompts().length, 1, 'the mismatched frozen request is not sent');
    const reviewed = await h.session.submit(attachedDraft('Changed privacy'));
    assert.equal(reviewed.kind, 'accepted');
    assert.equal(h.api.prompts().length, 2);
    const newId = h.api.promptHeaders()[1]['X-Jigsmith-Submission-ID'];
    assert.ok(newId && newId !== oldId, 'only the explicitly reviewed send starts a new intent');
    assert.equal(h.api.promptBodies()[1].expect_private_state, to);
    h.dispose();
  });
}

test('a matching paused waiter recovers an uncertain direct submission before ownership', async () => {
  let firstId = '';
  let paused = false;
  let creates = 0;
  const h = await harness({ responses: {
    create: call => {
      const body = JSON.parse(call.body);
      if (body.history_question_stream) {
        return json(200, { id: 'session-1', stream_id: 'stream-1', private_state: false, privacy_revision: 0,
          paused_question: {
            request_id: 'q1', submission_id: firstId,
            prompt: { message: 'Change with file', images: [], snippets: [], attachment_review_required: true },
            html: '<form></form>', head: 7
          } });
      }
      creates++;
      return json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
        attachments: [], attachment_revision: 0 });
    },
    prompt: () => Promise.reject(new Error('network down')),
    ticket: call => {
      const query = new URLSearchParams(call.query);
      const submissionId = query.get('submission_id');
      if (!submissionId) return json(201, { sse_ticket: 'ticket-2' });
      if (!firstId) firstId = submissionId;
      if (paused) {
        return json(404, { code: 'question_paused', stream_id: 'stream-1', request_id: 'q1',
          submission_id: firstId });
      }
      return json(201, { sse_ticket: 'ticket-2', stream_id: 'stream-1', running: false, stream_sequence: 0,
        submission: { id: submissionId, status: 'unknown', sequence: 0 } });
    }
  } });
  assert.equal((await h.session.submit(attachedDraft('Change with file'))).kind, 'held');
  assert.equal(h.api.prompts().length, 1);
  paused = true;
  h.stream().fail();
  await h.ticks.advance(1000);
  await h.settle();
  assert.equal(creates, 1, 'the paused History snapshot reuses the conversation without a replacement');
  assert.equal(h.swaps.at(-1)?.text, '<form></form>');
  assert.equal(h.lastRun().phase, 'asking');
  assert.deepEqual([...h.lastRun().pending], ['q1']);
  assert.equal(h.admitted.filter(item => item.id === 'attached-draft-1').length, 1,
    'the recovered acceptance releases its held direct draft once');
  assert.equal(h.api.prompts().length, 1, 'recovery never posts a duplicate prompt');
  h.dispose();
});

test('a matching paused waiter releases its uncertain queued upload before restoring the question', async () => {
  let firstId = '';
  let paused = false;
  let creates = 0;
  let promptCalls = 0;
  const h = await harness({ responses: {
    create: call => {
      const body = JSON.parse(call.body);
      if (body.history_question_stream) {
        return json(200, { id: 'session-1', stream_id: 'stream-1', private_state: false, privacy_revision: 0,
          paused_question: {
            request_id: 'q1', submission_id: firstId,
            prompt: { message: 'Queued upload', images: [], snippets: [], attachment_review_required: true },
            html: '<form>queued</form>', head: 7
          } });
      }
      creates++;
      return json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
        attachments: [], attachment_revision: 0 });
    },
    prompt: () => {
      promptCalls++;
      if (promptCalls === 1) return acceptedSubmission();
      return Promise.reject(new Error('network down'));
    },
    ticket: call => {
      const query = new URLSearchParams(call.query);
      const submissionId = query.get('submission_id');
      if (!submissionId) return json(201, { sse_ticket: 'ticket-2' });
      if (!firstId) firstId = submissionId;
      if (paused) {
        return json(404, { code: 'question_paused', stream_id: 'stream-1', request_id: 'q1',
          submission_id: firstId });
      }
      return json(201, { sse_ticket: 'ticket-2', stream_id: 'stream-1', running: false, stream_sequence: 0,
        submission: { id: submissionId, status: 'unknown', sequence: 0 } });
    }
  } });
  assert.equal((await h.session.submit({ ...draft('First'), id: 'first-draft' })).kind, 'accepted');
  const upload = { ...attachedDraft('Queued upload'), id: 'queued-upload' };
  assert.equal((await h.session.submit(upload)).kind, 'queued');
  h.echo('First');
  h.emit({ type: 'agent_settled' });
  await h.settle(); await h.settle(); await h.settle();
  assert.equal(h.api.prompts().length, 2);
  assert.equal(h.queueRow.hidden(), false);
  assert.match(h.queueRow.status(), /may not have reached/);
  paused = true;
  h.stream().fail();
  await h.ticks.advance(1000);
  await h.settle();
  assert.equal(creates, 1);
  assert.equal(h.swaps.at(-1)?.text, '<form>queued</form>');
  assert.equal(h.queueRow.hidden(), true, 'the recovered queued upload leaves the waiting slot');
  assert.equal(h.admitted.filter(item => item.id === 'queued-upload').length, 1,
    'its files and marks are released once');
  assert.equal(h.lastRun().phase, 'asking');
  assert.equal(h.api.prompts().length, 2, 'no duplicate upload is posted');
  h.dispose();
});

test('a paused waiter for another submission never recovers an uncertain submission', async () => {
  let firstId = '';
  let paused = false;
  let creates = 0;
  const h = await harness({ responses: {
    create: () => {
      creates++;
      return json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
        attachments: [], attachment_revision: 0 });
    },
    prompt: () => Promise.reject(new Error('network down')),
    ticket: call => {
      const query = new URLSearchParams(call.query);
      const submissionId = query.get('submission_id');
      if (!submissionId) return json(201, { sse_ticket: 'ticket-2' });
      if (!firstId) firstId = submissionId;
      if (paused) {
        return json(404, { code: 'question_paused', stream_id: 'stream-1', request_id: 'q1',
          submission_id: 'foreign-submission' });
      }
      return json(201, { sse_ticket: 'ticket-2', stream_id: 'stream-1', running: false, stream_sequence: 0,
        submission: { id: submissionId, status: 'unknown', sequence: 0 } });
    }
  } });
  assert.equal((await h.session.submit(attachedDraft('Foreign waiter'))).kind, 'held');
  paused = true;
  h.stream().fail();
  await h.ticks.advance(1000);
  await h.settle();
  assert.equal(creates, 1, 'no History restore is attempted for a foreign paused marker');
  assert.equal(h.swaps.length, 0);
  assert.equal(h.admitted.length, 0, 'the foreign waiter never releases this submission');
  assert.equal(h.lastRun().sessionId, null);
  assert.equal(h.api.prompts().length, 1);
  h.dispose();
});

test('a fresh attached send holds when a failed toggle leaves the intended privacy changed', async () => {
  const privacy = privacyStub(false);
  privacy.enabled = true;
  privacy.busy = true;
  privacy.intended = false;
  const put = deferred();
  const h = await harness({ privacy, responses: {
    create: () => json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
      attachments: [], attachment_revision: 0, private_state: true, privacy_revision: 0 }),
    privacy: () => put.promise,
    privacyReport: () => Promise.reject(new Error('network down')),
    prompt: () => acceptedSubmission()
  } });
  const changing = h.session.setPrivate(false);
  const sending = h.session.submit(attachedDraft('Toggle off privately'));
  await h.settle();
  privacy.intended = true;
  privacy.doubted = true;
  privacy.busy = false;
  put.reject(new Error('network down'));
  await changing;
  const held = await sending;
  assert.equal(held.kind, 'held');
  assert.match(held.message, /private mode changed/);
  assert.equal(h.api.prompts().length, 0, 'the stale off expectation never leaves under doubt');
  const retried = await h.session.submit(attachedDraft('Toggle off privately'));
  assert.equal(retried.kind, 'accepted');
  assert.equal(h.api.prompts().length, 1);
  assert.equal(h.api.promptBodies()[0].expect_private_state, true);
  h.dispose();
});

// --- R17 regressions (Exh-b81t) ---------------------------------------------

test('a delayed ticket from a replaced stream cannot rewind the new stream attachments', async () => {
  const ticketGate = deferred();
  let creates = 0;
  const oldAttachment = { id: 'att-old', name: 'old.txt', mime_type: 'text/plain', size: 3 };
  const h = await harness({ responses: {
    create: () => {
      creates++;
      return creates === 1
        ? json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
          attachments: [], attachment_revision: 0 })
        : json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-2', stream_id: 'stream-2',
          prepared: true, running: false, attachments: [], attachment_revision: 0 });
    },
    prompt: () => Promise.reject(new Error('network down')),
    ticket: call => {
      const query = new URLSearchParams(call.query);
      if (query.get('submission_id')) return ticketGate.promise;
      if (query.get('stream_id') === 'stream-2') {
        return json(201, { sse_ticket: 'ticket-2', stream_id: 'stream-2', prepared: true,
          running: false, attachments: [], attachment_revision: 0 });
      }
      return json(201, { sse_ticket: 'ticket-2' });
    }
  } });
  let settled = null;
  const pending = h.session.submit(attachedDraft('Upload revision'))
    .then(result => { settled = result; return result; });
  await h.settle();
  const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  assert.ok(id);
  h.emit({ type: 'message_end',
    message: { role: 'user', content: [{ type: 'text', text: 'Upload revision' }], timestamp: 1,
      attachments: [oldAttachment], attachment_revision: 1 },
    submission_id: id });
  h.emit({ type: 'agent_settled', submission_id: id });
  await h.settle();
  assert.equal(h.attachmentStates.at(-1).revision, 1);

  h.emit({ type: 'jigsmith_session_closed' });
  await h.settle();
  const resumed = await h.session.resume({
    conversationId: 'session-1', historyMessages: historyBox(['Earlier words'])
  });
  assert.equal(resumed.kind, 'continued', resumed.message);
  assert.deepEqual(JSON.parse(JSON.stringify(h.attachmentStates.at(-1))),
    { attachments: [], revision: 0 });

  ticketGate.resolve(json(201, {
    sse_ticket: 'ticket-old', stream_id: 'stream-1', running: false, stream_sequence: 2,
    attachments: [oldAttachment], attachment_revision: 1,
    submission: { id, status: 'done', sequence: 2 }
  }));
  await h.settle();
  const result = await pending;
  assert.equal(result.kind, 'accepted', 'the old settled admission still returns its outcome');
  assert.equal(settled.kind, 'accepted');
  assert.deepEqual(JSON.parse(JSON.stringify(h.attachmentStates.at(-1))),
    { attachments: [], revision: 0 }, 'the replacement stream keeps its selection');
  assert.equal(h.lastRun().phase, 'idle');
  h.dispose();
});

test('a delayed old-stream prompt response cannot mutate a replacement stream', async () => {
  const promptGate = deferred();
  let creates = 0;
  const lateAttachment = { id: 'att-late', name: 'late.txt', mime_type: 'text/plain', size: 4 };
  const h = await harness({ responses: {
    create: () => {
      creates++;
      return creates === 1
        ? json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
          attachments: [], attachment_revision: 0 })
        : json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-2', stream_id: 'stream-2',
          prepared: true, running: false, attachments: [], attachment_revision: 0 });
    },
    prompt: () => promptGate.promise,
    ticket: call => {
      const query = new URLSearchParams(call.query);
      if (query.get('stream_id') === 'stream-2') {
        return json(201, { sse_ticket: 'ticket-2', stream_id: 'stream-2', prepared: true,
          running: false, attachments: [], attachment_revision: 0 });
      }
      return json(201, { sse_ticket: 'ticket-2' });
    }
  } });
  const pending = h.session.submit(attachedDraft('Settled on the old stream'));
  await h.settle();
  const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  assert.ok(id);
  h.emit({ type: 'message_end',
    message: { role: 'user', content: [{ type: 'text', text: 'Settled on the old stream' }], timestamp: 1 },
    submission_id: id });
  h.emit({ type: 'agent_settled', submission_id: id });
  await h.settle();
  assert.equal(h.finished[0].outcome, 'done');

  h.emit({ type: 'jigsmith_session_closed' });
  await h.settle();
  assert.equal((await h.session.resume({
    conversationId: 'session-1', historyMessages: historyBox(['Earlier words'])
  })).kind, 'continued');
  promptGate.resolve(json(409, {
    error: 'Not accepted', attachments: [lateAttachment], attachment_revision: 1
  }, { 'X-Jigsmith-Submission-Status': 'refused' }));
  await h.settle();
  const result = await pending;
  assert.equal(result.kind, 'accepted', 'the settled old admission keeps its outcome');
  assert.deepEqual(JSON.parse(JSON.stringify(h.attachmentStates.at(-1))),
    { attachments: [], revision: 0 }, 'the late failure cannot change the replacement selection');
  assert.equal(h.lastRun().phase, 'idle');
  h.dispose();
});

for (const foreignEcho of ['Change', 'Change the title']) {
  for (const closed of [false, true]) {
    test(`an explicit ordinary refusal survives ${foreignEcho === 'Change' ? 'a same' : 'a same-prefix'} foreign echo${closed ? ' and closure' : ''}`, async () => {
      const promptGate = deferred();
      const h = await harness({ responses: {
        create: () => json(201, {
          id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1'
        }),
        prompt: () => promptGate.promise
      } });
      const pending = h.session.submit(draft('Change'));
      await h.settle();
      h.echo(foreignEcho);
      h.emit({ type: 'agent_settled' });
      await h.settle();
      if (closed) {
        h.emit({ type: 'jigsmith_session_closed' });
        await h.settle();
      }
      promptGate.resolve(json(409, { error: 'The agent is already working.' }));
      await h.settle();
      const result = await pending;
      assert.equal(result.kind, 'rejected');
      assert.equal(result.message, 'The agent is already working.');
      assert.equal(h.api.prompts().length, 1);
      h.dispose();
    });
  }
}

// --- R18 regressions (Exh-b81t) ---------------------------------------------

for (const wait of ['prompt', 'ticket']) {
  for (const ownership of ['direct', 'queued']) {
    for (const answerTiming of ['before-lookup', 'after-lookup']) {
      for (const lookup of ['404', 'timeout']) {
        test(`a paused waiter keeps an uncertain ${ownership} retry accepted when its ${wait} ${lookup === '404' ? '404' : 'timeout'} arrives ${answerTiming}`, async () => {
          let firstId = '';
          let pausedReady = false;
          let historyOpens = 0;
          let creates = 0;
          let promptCalls = 0;
          let submissionTickets = 0;
          const retryWait = deferred();
          const queued = ownership === 'queued';
          const draftId = queued ? 'queued-upload' : 'attached-draft-1';
          const retryPromptCall = queued ? 3 : 2;
          const h = await harness({ responses: {
            create: call => {
              const body = JSON.parse(call.body);
              if (body.history_question_stream) {
                historyOpens++;
                return json(200, { id: 'session-1', stream_id: 'stream-1', private_state: false,
                  privacy_revision: 0, paused_question: {
                    request_id: 'q1', submission_id: firstId,
                    prompt: { message: 'Change with file', images: [], snippets: [],
                      attachment_review_required: true },
                    html: '<form>paused</form>', head: 7
                  } });
              }
              if (body.idle_question_stream) {
                creates++;
                return json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-new',
                  stream_id: 'stream-2', attachments: [], attachment_revision: 0 });
              }
              creates++;
              return json(201, { id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1',
                stream_id: 'stream-1', attachments: [], attachment_revision: 0 });
            },
            prompt: () => {
              promptCalls++;
              if (queued && promptCalls === 1) return acceptedSubmission();
              if (wait === 'prompt' && promptCalls === retryPromptCall) return retryWait.promise;
              return Promise.reject(new Error('network down'));
            },
            ticket: call => {
              const query = new URLSearchParams(call.query);
              const submissionId = query.get('submission_id');
              if (!submissionId) return json(201, { sse_ticket: 'ticket-2' });
              if (!firstId) firstId = submissionId;
              submissionTickets++;
              if (pausedReady) {
                return json(404, { code: 'question_paused', stream_id: 'stream-1', request_id: 'q1',
                  submission_id: firstId });
              }
              if (submissionTickets === 1) {
                return json(201, { sse_ticket: 'ticket-2', stream_id: 'stream-1', running: false,
                  stream_sequence: 0, submission: { id: submissionId, status: 'unknown', sequence: 0 } });
              }
              return retryWait.promise;
            }
          } });
          h.questionCards.set('agent-interaction-q1', {
            querySelector: selector => selector === 'form' ? {} : null
          });

          let retry;
          if (queued) {
            assert.equal((await h.session.submit({ ...draft('First'), id: 'first-draft' })).kind, 'accepted');
            const upload = { ...attachedDraft('Change with file'), id: draftId };
            assert.equal((await h.session.submit(upload)).kind, 'queued');
            h.echo('First');
            h.emit({ type: 'agent_settled' });
            await h.settle(); await h.settle(); await h.settle();
            assert.equal(promptCalls, 2);
            h.stream().fail();
            retry = h.queueRow.send();
          } else {
            assert.equal((await h.session.submit(attachedDraft('Change with file'))).kind, 'held');
            assert.equal(promptCalls, 1);
            h.stream().fail();
            retry = h.session.submit(attachedDraft('Change with file'));
          }
          await h.settle();
          assert.equal(firstId, h.api.promptHeaders()[queued ? 1 : 0]['X-Jigsmith-Submission-ID']);
          assert.equal(h.api.promptHeaders()[queued ? 2 : 1]['X-Jigsmith-Submission-ID'], firstId,
            'the retry keeps its original submission id');
          assert.equal(submissionTickets, wait === 'prompt' ? 1 : 2,
            `the retry ${wait} is outstanding while reconnecting`);

          pausedReady = true;
          await h.ticks.advance(1000);
          await h.settle();
          assert.equal(historyOpens, 1, 'the matching paused waiter restores its History question');
          assert.equal(h.swaps.at(-1)?.text, '<form>paused</form>');
          assert.equal(h.lastRun().phase, 'asking');
          assert.deepEqual([...h.lastRun().pending], ['q1']);
          assert.equal(h.queueRow.hidden(), true,
            'the accepted original draft releases once before the question');
          assert.equal(h.admitted.filter(item => item.id === draftId).length, 1,
            'the accepted retry releases its own draft once');

          const answer = async () => {
            const detail = { sessionId: 'session-1', streamId: 'stream-1', requestId: 'q1',
              questions: [{ id: 'title', question: 'Which title?' }],
              responseBody: { action: 'message', message: 'My answer' } };
            await h.page.document.dispatchEvent(new CustomEvent('jigsmith:resume-question', { detail }));
            const result = await detail.response;
            assert.equal(result.retired, true);
            assert.equal(creates, 2, 'answering restarts the paused conversation');
            assert.equal(h.lastRun().phase, 'idle');
            assert.match(h.queueRow.prompt(), /Change with file/);
            assert.match(h.queueRow.prompt(), /My answer/);
          };
          const finishWait = async () => {
            if (lookup === '404') {
              retryWait.resolve(json(404, { code: 'question_paused', stream_id: 'stream-1',
                request_id: 'q1', submission_id: firstId }));
            } else {
              await h.ticks.advance(wait === 'prompt' ? 60000 : 10000);
            }
            await h.settle();
            const result = await retry;
            if (!queued) {
              assert.equal(result.kind, 'accepted', `the paused waiter acceptance outlives its ${wait}`);
            }
            assert.equal(h.admitted.filter(item => item.id === draftId).length, 1,
              'a delayed completion never releases the reviewed draft or its marks again');
          };

          if (answerTiming === 'before-lookup') {
            await answer();
            assert.equal(h.api.prompts().length, queued ? 3 : 2, 'answering a file-bearing question never resends');
            await finishWait();
            assert.equal(h.queueRow.hidden(), false);
            assert.match(h.queueRow.prompt(), /Change with file/);
            assert.match(h.queueRow.prompt(), /My answer/);
          } else {
            await finishWait();
            assert.equal(h.lastRun().phase, 'asking', 'a delayed 404 or timeout never closes the question');
            assert.equal(h.stopHidden(), false);
            assert.deepEqual([...h.lastRun().pending], ['q1']);
            await answer();
            assert.equal(h.swaps.at(-1)?.text, '<form>paused</form>',
              'History Continue never reports success without restoring the waiter');
          }
          assert.equal(h.api.prompts().length, queued ? 3 : 2, 'the same-id retry never dispatches again');
          h.dispose();
        });
      }
    }
  }
}


// --- R20 lifecycle regressions (Exh-b81t): user edits vs active updates -------

for (const change of ['replacement', 'clear']) {
  for (const delivery of ['delayed-http', 'terminal-ticket']) {
    test(`a late accepted saved follow-up clears after a foreign ${change} (${delivery})`, async () => {
      const promptGate = deferred();
      const saved = { id: 'saved-1', name: 'notes.txt', mime_type: 'text/plain', size: 5 };
      const replacement = { id: 'saved-2', name: 'other.csv', mime_type: 'text/csv', size: 8 };
      let composer;
      const h = await harness({
        onAttachments: state => composer?.setAttachments?.(state),
        responses: {
          create: () => json(201, {
            id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
            attachments: [saved], attachment_revision: 1
          }),
          prompt: () => delivery === 'delayed-http'
            ? promptGate.promise : Promise.reject(new Error('network down')),
          ticket: call => {
            const query = new URLSearchParams(call.query);
            if (!query.get('submission_id')) return json(201, { sse_ticket: 'ticket-2' });
            return json(201, {
              sse_ticket: 'ticket-2', stream_id: 'stream-1', running: false, stream_sequence: 0,
              attachments: change === 'replacement' ? [replacement] : [],
              attachment_revision: 2,
              submission: { id: query.get('submission_id'), status: 'done', sequence: 0 }
            });
          }
        }
      });
      assert.equal(await h.session.prepare(), true);
      composer = await attachComposer(h);
      h.page.byId('modify-request').value = 'Follow up';
      const sending = composer.sendDraft();
      await h.settle();
      const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
      if (delivery === 'delayed-http') {
        h.emit({ type: 'message_end', message: { role: 'user', content: 'Follow up', timestamp: 1 }, submission_id: id });
        h.emit({ type: 'agent_settled', submission_id: id });
        h.emit({ type: 'jigsmith_attachments',
          attachments: change === 'replacement' ? [replacement] : [], attachment_revision: 2 });
        promptGate.resolve(acceptedSubmission());
      }
      assert.equal((await sending).kind, 'accepted');
      await h.settle();
      assert.equal(h.page.byId('modify-request').value, '', 'the accepted words clear once');
      assert.equal(await composer.sendDraft().then(result => result.kind), 'skipped');
      assert.equal(h.api.prompts().length, 1, 'no duplicate prompt is offered');
      composer.dispose();
      h.dispose();
    });
  }
}

for (const [name, active, prepare] of [
  ['ordinary', null, composer => composer.restoreDraft({
    id: 'ordinary-draft', text: 'Retry ordinary', marks: []
  })],
  ['local', null, composer => composer.restoreDraft({
    id: 'local-draft', text: 'Retry local', marks: [],
    attachments: [{ file: new File(['hello'], 'local.txt', { type: 'text/plain' }),
      name: 'local.txt', mime_type: 'text/plain', size: 5 }],
    attachmentRevision: 0
  })],
  ['saved inherited', { id: 'saved-1', name: 'notes.txt', mime_type: 'text/plain', size: 5 },
    composer => composer.restoreDraft({
      id: 'saved-draft', text: 'Retry saved', marks: []
    })],
  ['explicit clear', { id: 'saved-1', name: 'notes.txt', mime_type: 'text/plain', size: 5 },
    composer => composer.restoreDraft({
      id: 'clear-draft', text: 'Retry clear', marks: [], attachments: [], attachmentRevision: 1
    })]
]) {
  for (const change of ['replacement', 'clear']) {
    test(`${name} uncertain upload retry through the composer keeps its id and wire after foreign ${change}`, async () => {
      const replacement = { id: 'saved-2', name: 'other.csv', mime_type: 'text/csv', size: 8 };
      let promptCalls = 0;
      let composer;
      const h = await harness({
        onAttachments: state => composer?.setAttachments?.(state),
        responses: {
          create: () => json(201, {
            id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
            attachments: active ? [active] : [], attachment_revision: active ? 1 : 0
          }),
          prompt: () => {
            promptCalls++;
            return promptCalls === 1 ? Promise.reject(new Error('network down')) : acceptedSubmission();
          },
          ticket: call => {
            const query = new URLSearchParams(call.query);
            if (!query.get('submission_id')) return json(201, { sse_ticket: 'ticket-2' });
            return json(201, {
              sse_ticket: 'ticket-2', stream_id: 'stream-1', running: false, stream_sequence: 0,
              attachments: change === 'replacement' ? [replacement] : [],
              attachment_revision: active ? 2 : 1,
              submission: { id: query.get('submission_id'), status: 'unknown', sequence: 0 }
            });
          }
        }
      });
      assert.equal(await h.session.prepare(), true);
      composer = await attachComposer(h);
      assert.equal(prepare(composer), true);
      const first = await composer.sendDraft();
      assert.equal(first.kind, 'held');
      const firstCall = h.api.prompts()[0];
      const firstId = firstCall.headers['X-Jigsmith-Submission-ID'];
      const firstWire = firstCall.body?.get?.('request') ?? firstCall.body;
      const retry = await composer.sendDraft();
      assert.equal(retry.kind, 'accepted');
      assert.equal(h.api.prompts().length, 2);
      const secondCall = h.api.prompts()[1];
      assert.equal(secondCall.headers['X-Jigsmith-Submission-ID'], firstId,
        'the unchanged retry keeps its submission id');
      assert.equal(secondCall.body?.get?.('request') ?? secondCall.body, firstWire,
        'the unchanged retry keeps its frozen wire or ordinary body');
      if (name === 'ordinary') assert.equal(typeof secondCall.body, 'string');
      composer.dispose();
      h.dispose();
    });
  }
}

// --- R21 selection lifecycle regressions (Exh-b81t) -------------------------

test('a refused empty selection through the composer shows newly active files for the next send', async () => {
  const added = { id: 'saved-new', name: 'other.png', mime_type: 'image/png', size: 14 };
  let promptCalls = 0;
  let composer;
  const h = await harness({
    onAttachments: state => composer?.setAttachments?.(state),
    responses: {
      create: () => json(201, {
        id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
        attachments: [], attachment_revision: 0
      }),
      prompt: () => {
        promptCalls++;
        if (promptCalls === 1) {
          return json(409, {
            error: 'The attached files changed.', code: 'attachment_changed',
            attachments: [added], attachment_revision: 1
          }, { 'X-Jigsmith-Submission-Status': 'refused' });
        }
        return acceptedSubmission();
      }
    }
  });
  assert.equal(await h.session.prepare(), true);
  composer = await attachComposer(h);
  h.page.byId('modify-request').value = 'Use what is there';
  assert.equal((await composer.sendDraft()).kind, 'rejected');
  await h.settle();
  assert.equal(h.page.byId('modify-request').value, 'Use what is there');
  assert.equal(h.page.byId('modify-attachment-list').children.length, 1);
  assert.equal(h.page.byId('modify-clear-attachments').hidden, false);
  assert.equal((await composer.sendDraft()).kind, 'accepted');
  const second = h.api.prompts()[1];
  assert.ok(second.headers['X-Jigsmith-Submission-ID']);
  const request = JSON.parse(second.body.get('request'));
  assert.equal(request.attachment_revision, 1);
  assert.deepEqual(request.attachments, [{ id: 'saved-new' }]);
  composer.dispose();
  h.dispose();
});

test('a refused inherited follow-up through the composer lets a picked file replace it', async () => {
  const inherited = { id: 'saved-old', name: 'notes.txt', mime_type: 'text/plain', size: 5 };
  let promptCalls = 0;
  let composer;
  const h = await harness({
    onAttachments: state => composer?.setAttachments?.(state),
    responses: {
      create: () => json(201, {
        id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
        attachments: [inherited], attachment_revision: 1
      }),
      prompt: () => {
        promptCalls++;
        if (promptCalls === 1) {
          return json(409, { error: 'Not accepted' }, { 'X-Jigsmith-Submission-Status': 'refused' });
        }
        return acceptedSubmission();
      }
    }
  });
  assert.equal(await h.session.prepare(), true);
  composer = await attachComposer(h);
  h.page.byId('modify-request').value = 'Follow up';
  assert.equal((await composer.sendDraft()).kind, 'rejected');
  await h.settle();
  const input = h.page.byId('modify-file-input');
  input.files = [new File(['hello'], 'new.txt', { type: 'text/plain' })];
  await input.dispatchEvent({ type: 'change' });
  assert.equal((await composer.sendDraft()).kind, 'accepted');
  const request = JSON.parse(h.api.prompts()[1].body.get('request'));
  assert.deepEqual(request.attachments, [{ file: 0 }]);
  composer.dispose();
  h.dispose();
});

// --- R22 retry-before-dispatch lifecycle regressions (Exh-b81t) -------------

for (const change of ['none', 'replacement', 'clear']) {
  test(`a failed retry preflight keeps the uncertain upload through late acceptance after active ${change}`, async () => {
    const original = { id: 'saved-1', name: 'notes.txt', mime_type: 'text/plain', size: 5 };
    const replacement = { id: 'saved-2', name: 'other.csv', mime_type: 'text/csv', size: 8 };
    let failPreflight = false;
    let composer;
    const h = await harness({
      beforeSend: async () => failPreflight ? null : { headSeq: 7, frameCurrent: true },
      onAttachments: state => composer?.setAttachments?.(state),
      onAdmitted: (draft, meta = {}) => { if (meta.direct) composer?.acceptDraft?.(draft); },
      responses: {
        create: () => json(201, {
          id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
          attachments: [original], attachment_revision: 1
        }),
        prompt: () => Promise.reject(new Error('network down')),
        ticket: call => {
          const query = new URLSearchParams(call.query);
          if (!query.get('submission_id')) return json(201, { sse_ticket: 'ticket-2' });
          return json(201, {
            sse_ticket: 'ticket-2', stream_id: 'stream-1', running: false, stream_sequence: 0,
            attachments: [original], attachment_revision: 1,
            submission: { id: query.get('submission_id'), status: 'unknown', sequence: 0 }
          });
        }
      }
    });
    assert.equal(await h.session.prepare(), true);
    composer = await attachComposer(h);
    h.page.byId('modify-request').value = 'Check the file';
    assert.equal((await composer.sendDraft()).kind, 'held');
    const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
    const wire = h.api.prompts()[0].body.get('request');

    failPreflight = true;
    const retry = await composer.sendDraft();
    assert.equal(retry.kind, 'held', 'a failed local preflight is not a server refusal');
    assert.equal(h.api.prompts().length, 1, 'the failed retry dispatches nothing');
    assert.equal(h.page.byId('modify-request').value, 'Check the file');

    if (change !== 'none') {
      h.emit({ type: 'jigsmith_attachments',
        attachments: change === 'replacement' ? [replacement] : [], attachment_revision: 2 });
      await h.settle();
      assert.equal(h.page.byId('modify-attachment-list').children[0]?.dataset?.attachmentId, 'saved-1',
        'the foreign active change cannot rewrite the held retry selection');
    }

    h.emit({ type: 'message_end',
      message: { role: 'user', content: 'Check the file', timestamp: 1 }, submission_id: id });
    h.emit({ type: 'agent_settled', submission_id: id });
    await h.settle();
    assert.equal(h.page.byId('modify-request').value, '', 'late acceptance clears the unchanged draft once');
    assert.equal((await composer.sendDraft()).kind, 'skipped',
      'the accepted draft cannot be sent again under a fresh id');
    assert.equal(h.api.prompts().length, 1);
    assert.equal(h.api.prompts()[0].headers['X-Jigsmith-Submission-ID'], id);
    assert.equal(h.api.prompts()[0].body.get('request'), wire);
    composer.dispose();
    h.dispose();
  });
}

// Bring an uncertain upload (direct from the composer or originally queued) to
// the point where its next retry can start behind a controllable gate.
async function uncertainUploadForRetry({ retryPath, privacy = privacyStub(false) } = {}) {
  const original = { id: 'saved-1', name: 'notes.txt', mime_type: 'text/plain', size: 5 };
  let composer;
  let gate = null;
  let h;
  h = await harness({
    privacy,
    beforeSend: async () => gate ? gate.promise : { headSeq: 7, frameCurrent: true },
    onAttachments: state => composer?.setAttachments?.(state),
    onAdmitted: (draft, meta = {}) => { if (meta.direct) composer?.acceptDraft?.(draft); },
    responses: {
      create: () => json(201, {
        id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
        attachments: [original], attachment_revision: 1,
        private_state: false, privacy_revision: 0
      }),
      prompt: () => {
        const calls = h.api.prompts().length;
        if (retryPath === 'queued' && calls === 1) return acceptedSubmission();
        return calls === (retryPath === 'queued' ? 2 : 1)
          ? Promise.reject(new Error('network down')) : acceptedSubmission();
      },
      ticket: call => {
        const query = new URLSearchParams(call.query);
        if (!query.get('submission_id')) return json(201, { sse_ticket: 'ticket-2' });
        return json(201, {
          sse_ticket: 'ticket-2', stream_id: 'stream-1', running: false, stream_sequence: 0,
          attachments: [original], attachment_revision: 1,
          submission: { id: query.get('submission_id'), status: 'unknown', sequence: 0 }
        });
      }
    }
  });
  let id;
  if (retryPath === 'direct') {
    assert.equal(await h.session.prepare(), true);
    composer = await attachComposer(h);
    h.page.byId('modify-request').value = 'Change with file';
    assert.equal((await composer.sendDraft()).kind, 'held');
    id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];
  } else {
    assert.equal((await h.session.submit(draft('First ordinary'))).kind, 'accepted');
    const upload = { ...attachedDraft('Change with file', [original]),
      id: 'queued-upload', attachmentRevision: 1 };
    assert.equal((await h.session.submit(upload)).kind, 'queued');
    h.echo('First ordinary');
    h.emit({ type: 'agent_settled' });
    await h.settle(); await h.settle(); await h.settle();
    assert.equal(h.api.prompts().length, 2);
    id = h.api.promptHeaders()[1]['X-Jigsmith-Submission-ID'];
    assert.equal(h.queueRow.hidden(), false, 'the uncertain upload waits in the queue');
  }
  return {
    h, composer, id, original, privacy,
    startRetry() {
      gate = deferred();
      return {
        sending: retryPath === 'direct' ? composer.sendDraft() : h.queueRow.send(),
        resolveGate: value => gate.resolve(value)
      };
    }
  };
}

// Shift the privacy toggle either to a pending press (its write still open) or
// through the stream's server-reported state. Both change what a retry means.
async function shiftPrivacy(h, privacy, mode) {
  assert.equal(privacy.intended, false);
  privacy.intended = true;
  if (mode === 'reported') {
    h.emit({ type: 'jigsmith_privacy', private_state: true, privacy_revision: 1 });
    await h.settle();
    assert.equal(privacy.enabled, true);
    return { finish: async () => {} };
  }
  privacy.busy = true;
  const answer = deferred();
  h.api.set('privacy', () => answer.promise);
  const changing = h.session.setPrivate(true);
  return {
    async finish() {
      answer.resolve(json(200, { private_state: true, privacy_revision: 1 }));
      await changing;
      privacy.busy = false;
    }
  };
}

for (const retryPath of ['direct', 'queued']) {
  test(`an accepted ${retryPath} retry during failed preflight settles incomplete and holds the queue`, async () => {
    const u = await uncertainUploadForRetry({ retryPath });
    const retry = u.startRetry();
    await u.h.settle();
    if (retryPath === 'direct') {
      assert.equal((await u.h.session.submit(draft('Queued follow-up'))).kind, 'queued');
    } else {
      assert.equal(u.h.api.prompts().length, 2, 'the waiting-row retry waits on its preflight');
    }
    u.h.emit({ type: 'message_end',
      message: { role: 'user', content: 'Change with file', timestamp: 1 }, submission_id: u.id });
    if (retryPath === 'queued') {
      assert.equal((await u.h.session.submit(draft('Queued follow-up'))).kind, 'queued');
    }
    u.h.emit({ type: 'jigsmith_artifact_saved', artifactId: 'art-1', action: 'updated', submission_id: u.id });
    u.h.emit({ type: 'agent_settled', submission_id: u.id });
    await u.h.settle();
    retry.resolveGate(null);
    await u.h.settle();
    const result = await retry.sending;
    if (retryPath === 'direct') assert.equal(result.kind, 'accepted', 'acceptance during preflight is honored');
    assert.equal(u.h.api.prompts().length, retryPath === 'direct' ? 1 : 2,
      'the failed retry dispatches nothing');
    assert.equal(u.h.finished.at(-1).outcome, 'done');
    assert.equal(u.h.finished.at(-1).complete, false, 'the retry stays incomplete and withholds Undo');
    assert.equal(u.h.queueRow.hidden(), false, 'the held queue stays for review');
    assert.equal(u.h.queueRow.prompt(), 'Queued follow-up');
    assert.equal(u.h.queueRow.sendHidden(), false);
    u.composer?.dispose();
    u.h.dispose();
  });
}

// R25: a privacy mismatch with an uncertain queued upload must never turn the
// original submission into a complete observed run or resend its frozen wire.
for (const retryPath of ['direct', 'queued']) {
  for (const toggle of ['pending', 'reported']) {
    test(`a ${toggle} privacy change holds a ${retryPath} uncertain retry and keeps late acceptance incomplete`, async () => {
      const pass = await uncertainUploadForRetry({ retryPath });
      let pending = retryPath === 'queued' ? await shiftPrivacy(pass.h, pass.privacy, toggle) : null;
      const passRetry = pass.startRetry();
      await pass.h.settle();
      if (retryPath === 'direct') pending = await shiftPrivacy(pass.h, pass.privacy, toggle);
      passRetry.resolveGate({ headSeq: 8, frameCurrent: true });
      await pass.h.settle();
      if (toggle === 'pending') {
        assert.equal(pass.h.api.prompts().length, retryPath === 'queued' ? 2 : 1,
          'the pending privacy write keeps the retry before dispatch');
        await pending.finish();
        await pass.h.settle();
      }
      const held = await passRetry.sending;
      if (retryPath === 'direct') {
        assert.equal(held.kind, 'held');
        assert.equal(held.review, true);
        assert.match(held.message, /private mode changed/);
      } else {
        assert.match(pass.h.queueRow.status(), /private mode changed/);
        assert.equal(pass.h.queueRow.sendHidden(), true, 'the mismatched retry needs review');
        assert.equal(pass.h.queueRow.restoreHidden(), false);
      }
      assert.equal(pass.h.api.prompts().length, retryPath === 'queued' ? 2 : 1,
        'the mismatched frozen request is never resent');

      const reviewed = retryPath === 'queued'
        ? (pass.h.queueRow.restore(), await pass.h.session.submit({
          ...attachedDraft('Change with file', [pass.original]), attachmentRevision: 1
        }))
        : await pass.composer.sendDraft();
      assert.equal(reviewed.kind, 'accepted');
      assert.equal(pass.h.api.promptHeaders().at(-1)['X-Jigsmith-Submission-ID'] !== pass.id, true,
        'only the explicitly reviewed send starts a new intent');
      assert.equal(pass.h.api.promptBodies().at(-1).expect_private_state, true);
      pass.composer?.dispose();
      pass.h.dispose();

      const fail = await uncertainUploadForRetry({ retryPath });
      const pendingFail = retryPath === 'queued' ? await shiftPrivacy(fail.h, fail.privacy, toggle) : null;
      const failRetry = fail.startRetry();
      await fail.h.settle();
      const pendingFailNow = retryPath === 'direct'
        ? await shiftPrivacy(fail.h, fail.privacy, toggle) : pendingFail;
      fail.h.emit({ type: 'message_end',
        message: { role: 'user', content: 'Change with file', timestamp: 1 }, submission_id: fail.id });
      fail.h.emit({ type: 'jigsmith_artifact_saved', artifactId: 'art-1', action: 'updated', submission_id: fail.id });
      fail.h.emit({ type: 'agent_settled', submission_id: fail.id });
      await fail.h.settle();
      failRetry.resolveGate(null);
      await fail.h.settle();
      const accepted = await failRetry.sending;
      if (retryPath === 'direct') assert.equal(accepted.kind, 'accepted');
      await pendingFailNow.finish();
      assert.equal(fail.h.api.prompts().length, retryPath === 'queued' ? 2 : 1,
        'no wrong-privacy or duplicate retry is dispatched');
      assert.equal(fail.h.finished.at(-1).outcome, 'done');
      assert.equal(fail.h.finished.at(-1).complete, false, 'Undo is withheld');
      assert.equal(fail.h.queueRow.hidden(), true, 'matching acceptance releases the queued upload');
      fail.composer?.dispose();
      fail.h.dispose();
    });
  }
}

test('matching acceptance during a failed retry preflight keeps the run, Stop and paused answer', async () => {
  const original = { id: 'saved-1', name: 'notes.txt', mime_type: 'text/plain', size: 5 };
  let gate = null;
  let composer;
  const h = await harness({
    beforeSend: async () => gate ? gate.promise : { headSeq: 7, frameCurrent: true },
    onAttachments: state => composer?.setAttachments?.(state),
    onAdmitted: (draft, meta = {}) => { if (meta.direct) composer?.acceptDraft?.(draft); },
    responses: {
      create: call => {
        const body = JSON.parse(call.body);
        if (body.idle_question_stream) {
          return json(201, {
            id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-2', stream_id: 'stream-2',
            attachments: [], attachment_revision: 0
          });
        }
        return json(201, {
          id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
          attachments: [original], attachment_revision: 1
        });
      },
      prompt: () => Promise.reject(new Error('network down')),
      ticket: call => {
        const query = new URLSearchParams(call.query);
        if (!query.get('submission_id')) return json(201, { sse_ticket: 'ticket-2' });
        return json(201, {
          sse_ticket: 'ticket-2', stream_id: 'stream-1', running: false, stream_sequence: 0,
          attachments: [original], attachment_revision: 1,
          submission: { id: query.get('submission_id'), status: 'unknown', sequence: 0 }
        });
      }
    }
  });
  assert.equal(await h.session.prepare(), true);
  composer = await attachComposer(h);
  h.page.byId('modify-request').value = 'Change with file';
  assert.equal((await composer.sendDraft()).kind, 'held');
  const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];

  gate = deferred();
  h.questionCards.set('agent-interaction-q1', { querySelector: selector => selector === 'form' ? {} : null });
  const sending = composer.sendDraft();
  await h.settle();
  assert.equal(h.api.prompts().length, 1, 'the retry is waiting on its preflight');

  h.emit({ type: 'message_end',
    message: { role: 'user', content: 'Change with file', timestamp: 1 }, submission_id: id });
  h.emit({ type: 'jigsmith_interaction', kind: 'questions', blocking: true,
    requestId: 'q1', pending: true, submission_id: id });
  await h.settle();
  h.emit({ type: 'jigsmith_question_paused', requestId: 'q1' });
  await h.settle();
  assert.equal(h.page.byId('modify-request').value, '', 'matching acceptance clears the retry draft during preflight');

  gate.resolve(null);
  await h.settle();
  const result = await sending;
  assert.equal(result.kind, 'accepted', 'acceptance during preflight is honored over the failed check');
  assert.equal(h.api.prompts().length, 1, 'the failed retry dispatches nothing');
  assert.equal(h.lastRun().phase, 'asking');
  assert.equal(h.stopHidden(), false, 'Stop stays with the accepted run');
  assert.deepEqual([...h.lastRun().pending], ['q1']);

  const detail = { sessionId: 'session-1', streamId: 'stream-1', requestId: 'q1',
    questions: [{ id: 'title', question: 'Which title?' }],
    responseBody: { action: 'message', message: 'My answer' } };
  await h.page.document.dispatchEvent(new CustomEvent('jigsmith:resume-question', { detail }));
  const answer = await detail.response;
  assert.ok(answer, 'the paused answer is not ignored');
  assert.equal(answer.retired, true);
  assert.match(answer.message, /Review/);
  composer.dispose();
  h.dispose();
});

test('matching acceptance during a retry privacy wait dispatches once', async () => {
  let promptCalls = 0;
  const privacy = privacyStub(false);
  const privacyGate = deferred();
  const h = await harness({ privacy, responses: {
    create: () => json(201, {
      id: 'session-1', artifact_id: 'art-1', sse_ticket: 'ticket-1', stream_id: 'stream-1',
      attachments: [], attachment_revision: 0, private_state: false, privacy_revision: 0
    }),
    prompt: () => {
      promptCalls++;
      return promptCalls === 1 ? Promise.reject(new Error('network down')) : acceptedSubmission();
    },
    ticket: call => {
      const query = new URLSearchParams(call.query);
      if (!query.get('submission_id')) return json(201, { sse_ticket: 'ticket-2' });
      return json(201, {
        sse_ticket: 'ticket-2', stream_id: 'stream-1', running: false, stream_sequence: 0,
        submission: { id: query.get('submission_id'), status: 'unknown', sequence: 0 }
      });
    },
    privacy: () => privacyGate.promise
  } });
  assert.equal((await h.session.submit(attachedDraft('Retry during privacy'))).kind, 'held');
  const id = h.api.promptHeaders()[0]['X-Jigsmith-Submission-ID'];

  const changing = h.session.setPrivate(true);
  const retry = h.session.submit(attachedDraft('Retry during privacy'));
  await h.settle();
  assert.equal(h.api.prompts().length, 1, 'the retry waits for the privacy write');

  h.emit({ type: 'message_end',
    message: { role: 'user', content: 'Retry during privacy', timestamp: 1 }, submission_id: id });
  await h.settle();
  privacyGate.resolve(json(200, { private_state: true, privacy_revision: 1 }));
  await changing;
  await h.settle();
  const result = await retry;
  assert.equal(result.kind, 'accepted');
  assert.equal(h.api.prompts().length, 1, 'the already accepted retry does not dispatch');
  assert.equal(h.lastRun().phase, 'working');
  assert.equal(h.stopHidden(), false);
  h.dispose();
});
