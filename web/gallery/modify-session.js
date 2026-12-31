/* Modify mode's agent session: admission, the conversation stream, questions
 * and Stop (Exh-64uv, package D).
 *
 * One artifact, one bounded session, one prompt in flight. Send claims a
 * session prepared by session-preparation.js (eager startup on explicit entry,
 * 90-second deadline, late startup disposed) and admits the change through
 * `beforeSend`, the version preflight package E owns. A second request waits in
 * a single removable slot; it is sent automatically only after a settle that
 * this page can prove was its own, quiet turn. Anything uncertain — a dropped
 * stream, a Stop, a POST whose answer was lost, a prompt this page did not send
 * — holds the slot for the person (design §0.1, §2).
 *
 * The stream is the existing agent session SSE: a single-use ticket per
 * connection, a fresh ticket per reconnect, exponential backoff.
 *
 * Two shapes leave this module:
 *   onRun({phase, sessionId, queued, pending, stageLabel?})   — A's run state
 *   onFinished({draftId, sessionId, startSeq, artifactSaved, widgetSaved, homeWidgetSaved,
 *               stateChanged, permissionSaved, themeSaved, outcome, complete, anchor})     — E's outcome
 * and `submit(draft)` answers `{kind:"accepted"|"queued"|"held"|"rejected",
 * message?}`, which is how C knows whether to clear the submitted text.
 *
 * It also owns the run's own controls, because it owns the run: Stop is live
 * exactly while a turn is in flight, and the queue's Restore/Send exactly while
 * its slot is held for review. Nothing else knows those two facts.
 *
 * Two entry points besides Send (Exh-xj41, package C) read a conversation
 * instead of writing one:
 *
 *   attachExisting(sessionId)  watch a run the server validated and another tab
 *                              started, through the same ticket/SSE path, which
 *                              creates no session and deletes none; and
 *   resume({conversationId, rollbackTo, expectedHead, historyMessages})
 *                              continue a kept conversation, restoring a version
 *                              first when History asked for one.
 *
 * Private mode (Exh-uf6a): the server holds a conversation's choice about
 * saved data, and `privacy` (modify-privacy.js) shows what it reports — on a
 * start, an attach, a continue, a ticket, and the `jigsmith_privacy` line that
 * opens every stream and follows every change. `setPrivate(enabled)` is the
 * toggle's press: it changes the choice of this page's conversation, starting
 * one first if there is none. Each request remembers what the toggle meant when
 * the person sent it and the prompt names that (`expect_private_state`); the
 * server refuses a prompt sent under anything else, and the request is held to
 * send again. A press still on its way settles before a prompt leaves, so the
 * ordinary press-then-send is not refused.
 *
 * An observer owns nothing: it never prompts, never queues and never Stops, so
 * `submit` answers a pending question (lead decision 2) and refuses everything
 * else. That ownership is stated in every `onRun` payload (`observing`), so the
 * shell's chrome and this module cannot disagree about who is driving.
 */
import { rememberConnectionChat, returningConnectionChat, finishConnectionReview } from './connection-return.js';
import { formatList, msg } from './messages.js';
import { apiFetch, apiEventSource } from './api-module.js';
import { createSessionPreparation } from './session-preparation.js';
import { createTranscript, messageTextOf } from './modify-conversation.js';
import { requestID } from './request-id.js';

// --- The prompt contract (design §3) ---------------------------------------
// The person's words travel as `message`; each mark travels as its own
// `snippets` entry, which the server hands to the model as a tool result. The
// bounds below are the contract, not a suggestion: a large selection must not
// turn into an unbounded prompt, and nothing captured inside the artifact is
// ever spliced into the message where the model would read it as instruction.
const MAX_MARKS = 8;
// A mark may carry a bounded raster of what it points at (Exh-xj41, package E).
// The API's limits are the ones below (internal/api/agentprompt.go); an image
// over them is dropped rather than failing the whole request, because the words
// and the descriptors are still a complete request.
const MAX_IMAGES = 8;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 16 * 1024 * 1024;
const MARK_IMAGE_MIME = 'image/png';
const SNIPPET_BUDGET_BYTES = 64 * 1024;
const MAX_ELEMENTS = 4;
const SELECTOR_MAX_CHARACTERS = 512;
const TEXT_MAX_CHARACTERS = 200;
const OUTER_HTML_MAX_CHARACTERS = 2000;
const CLASS_MAX_CHARACTERS = 80;
const MAX_CLASSES = 8;
const TAG_MAX_CHARACTERS = 40;
const ID_MAX_CHARACTERS = 120;
// The one note a marked request may carry beyond the person's words: some of the
// marks did not fit the snippet budget, and the model should know that the
// picture it has is partial. It is not the person's sentence — transcripts strip
// it, server and page alike.
const TRIMMED_NOTE = '(Some marked context was trimmed to fit this request.)';

const EVENTS_RETRY_MS = 1000;
const EVENTS_RETRY_MAX_MS = 15000;
const TICKET_REFRESH_TIMEOUT_MS = 10000;
const PROMPT_TIMEOUT_MS = 60000;
const PRIVACY_CHANGE_TIMEOUT_MS = 10000;
const QUESTION_MOUNT_TIMEOUT_MS = 8000;
const QUESTION_POLL_MS = 80;
const SUBMISSION_ID_HEADER = 'X-Jigsmith-Submission-ID';
const SUBMISSION_STATUS_HEADER = 'X-Jigsmith-Submission-Status';
const SUBMISSION_REPLAYED_HEADER = 'X-Jigsmith-Submission-Replayed';
const TERMINAL_SUBMISSION_STATUSES = new Set(['done', 'stopped', 'failed']);
const ADMITTED_SUBMISSION_STATUSES = new Set(['accepted', 'done', 'stopped', 'failed']);
const DEFINITIVE_REFUSAL_STATUSES = new Set([400, 403, 413, 415, 422]);
const ATTACHMENT_RESELECTION_CODES = new Set([
  'attachment_missing', 'attachment_unavailable', 'attachment_corrupt', 'attachment_not_found'
]);
// Events the server publishes only after Pi has accepted the turn. A stamped
// reference error or guard block is not acceptance evidence.
const SUBMISSION_ACCEPTANCE_EVENTS = new Set([
  'agent_start', 'agent_settled', 'jigsmith_interaction',
  'jigsmith_artifact_saved', 'jigsmith_widget_saved', 'jigsmith_home_widget_saved',
  'jigsmith_state_changed', 'jigsmith_connection_requested', 'jigsmith_diagnostics_requested'
]);

const QUEUED_STATUS = msg("modify.session.sendsWhenThisChangeSettles");
const ASKING_HELD = msg("modify.session.jigsmithIsWaitingForYourAnswer");
const HELD_STATUS = msg("modify.session.waitingForYouToConfirmSending");
const UNCERTAIN_STATUS = msg("modify.session.theRequestMayNotHaveReached");

const OBSERVING_NOTICE = msg("modify.session.watchingAConversationAnotherTabIs");
const RELOADED_NOTICE = msg("modify.session.reconnectedToYourConversation");
const OBSERVING_READ_ONLY = msg("modify.session.thisConversationIsBeingRunSomewhere");
const SHARED_BUSY = msg("modify.session.thatConversationIsStillRunningIn");
const SWITCH_BUSY = msg("modify.session.finishOrStopTheChangeIn");
const SWITCH_PENDING = msg("modify.session.switchInProgress");
const HISTORY_READ_ONLY = msg('modify.session.historyReadOnly');
const PAGE_CLOSING = msg("modify.session.thisPageIsClosing");
const SLOT_BUSY = msg("modify.session.removeOrRestoreTheWaitingChange");
const ASKING_BUSY = msg("modify.session.answerOrSkipJigsmithSQuestion");
const STALE_CHOICE = msg("modify.session.theArtifactChangedSinceYouChose");
const RESTORE_UNCERTAIN = msg("modify.session.theRestoreMayNotHaveFinished");
const CREATE_UNCERTAIN = msg("modify.session.couldNotTellWhetherThatConversation");
const OBSERVER_LOST = msg("modify.session.lostTheConnectionToThisConversation");
// A watched run keeps retrying a short while, because the tab running it may be
// reconnecting too. After this many failures the conversation is over here:
// the person can still read what was kept of it.
const OBSERVER_RECONNECT_LIMIT = 3;

// --- Small pure helpers ----------------------------------------------------

function clip(value, max) {
  const text = typeof value === 'string' ? value : '';
  return text.length > max ? text.slice(0, max) : text;
}

function clipped(value, max) {
  return (typeof value === 'string' ? value : '').length > max;
}

// The budget is bytes, and a page script has no encoder it can rely on.
function utf8ByteLength(text) {
  let bytes = 0;
  for (const character of text) {
    const code = character.codePointAt(0);
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

function finiteOrZero(value) {
  return Number.isFinite(value) ? Math.round(value) : 0;
}

function boundedRect(rect) {
  return {
    x: finiteOrZero(rect?.x), y: finiteOrZero(rect?.y),
    width: finiteOrZero(rect?.width), height: finiteOrZero(rect?.height)
  };
}

function markLabel(mark) {
  return Number.isFinite(mark?.number) ? String(mark.number) : '?';
}

// What a base64 string decodes to, without decoding it: the caps are on the
// decoded image, and the encoded text is what the page already holds.
function base64DecodedBytes(data) {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return Math.floor(data.length * 3 / 4) - padding;
}

// The rasters that travel with a request: one per mark that has one, in mark
// order, within the API's three caps. A mark whose image is too large is left
// out and its descriptor still describes the target, so nothing is lost but the
// picture.
function buildImages(marks) {
  const images = [];
  let total = 0;
  for (const mark of marks) {
    if (images.length >= MAX_IMAGES) break;
    const image = mark?.image;
    if (!image || typeof image.data !== 'string' || !image.data) continue;
    const mimeType = typeof image.mimeType === 'string' ? image.mimeType : MARK_IMAGE_MIME;
    if (mimeType !== MARK_IMAGE_MIME) continue;
    const bytes = base64DecodedBytes(image.data);
    if (bytes <= 0 || bytes > MAX_IMAGE_BYTES) continue;
    if (total + bytes > MAX_TOTAL_IMAGE_BYTES) continue;
    total += bytes;
    images.push({ data: image.data, mime_type: mimeType });
  }
  return images;
}

// One descriptor, cut to the field caps. A cut field says so, so the model can
// tell incomplete context from complete context.
function boundedElement(element) {
  if (!element) return null;
  const bounded = {
    selector: clip(element.selector, SELECTOR_MAX_CHARACTERS),
    tag: clip(element.tag, TAG_MAX_CHARACTERS),
    id: clip(element.id, ID_MAX_CHARACTERS),
    classes: (Array.isArray(element.classes) ? element.classes : [])
      .slice(0, MAX_CLASSES).map(name => clip(name, CLASS_MAX_CHARACTERS)),
    text: clip(element.text, TEXT_MAX_CHARACTERS),
    outerHTML: clip(element.outerHTML, OUTER_HTML_MAX_CHARACTERS),
    rect: boundedRect(element.rect),
    coverage: Number.isFinite(element.coverage) ? element.coverage : 0
  };
  const trimmed = clipped(element.selector, SELECTOR_MAX_CHARACTERS)
    || clipped(element.tag, TAG_MAX_CHARACTERS)
    || clipped(element.text, TEXT_MAX_CHARACTERS)
    || clipped(element.outerHTML, OUTER_HTML_MAX_CHARACTERS)
    || (Array.isArray(element.classes)
      && (element.classes.length > MAX_CLASSES || element.classes.some(name => clipped(name, CLASS_MAX_CHARACTERS))));
  if (trimmed) bounded.truncated = true;
  return bounded;
}

// One mark as its own snippet string: its number (the same number the notes and
// the conversation use), the gesture, the viewport region and up to four
// descriptors. A mark that resolved no element is an explicit region-only
// entry rather than an empty list the model has to guess about.
function boundedMark(mark) {
  const elements = (Array.isArray(mark.elements) ? mark.elements : [])
    .slice(0, MAX_ELEMENTS).map(boundedElement).filter(Boolean);
  const bounded = {
    mark: mark.number,
    gesture: clip(mark.gesture, 40) || 'point',
    rect: boundedRect(mark.rect),
    elements
  };
  if (!elements.length) bounded.regionOnly = true;
  return bounded;
}

function buildSnippets(marks) {
  const snippets = [];
  let bytes = 0;
  let trimmed = false;
  for (const mark of marks) {
    const snippet = JSON.stringify(boundedMark(mark));
    const size = utf8ByteLength(snippet);
    if (snippets.length && bytes + size > SNIPPET_BUDGET_BYTES) { trimmed = true; break; }
    snippets.push(snippet);
    bytes += size;
  }
  if (bytes > SNIPPET_BUDGET_BYTES) trimmed = true;
  return { snippets, trimmed };
}

// What the person sees in their own bubble: their words, and a note only if a
// mark carries one (the compact field has none — a mark is context).
function spokenText(text, marks) {
  const lines = [];
  if (text) lines.push(text);
  for (const mark of marks) {
    const note = String(mark.note || '').trim();
    if (note) lines.push(msg("modify.session.markNote", { mark: markLabel(mark), note }));
  }
  return lines.join('\n');
}

// A queued change names its files compactly in the queue row. Only display
// names are shortened or cleaned; the draft keeps its original names for
// restore and the sent request. Control and bidi characters, paths and long
// names cannot turn the row into an unbounded or misleading label.
const QUEUE_FILE_NAMES_MAX = 2;
const QUEUE_FILE_NAME_MAX = 28;
function compactAttachmentName(value) {
  const cleaned = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ').trim();
  const leaf = cleaned.split(/[\\/]/).filter(Boolean).pop() || '';
  const name = leaf || msg('modify.attachments.unnamedFile');
  const chars = Array.from(name);
  return chars.length > QUEUE_FILE_NAME_MAX
    ? chars.slice(0, QUEUE_FILE_NAME_MAX - 1).join('').trimEnd() + '…'
    : name;
}

function queuedAttachmentNames(entry) {
  const draft = entry?.draft || {};
  const attachments = Array.isArray(draft.attachments) ? draft.attachments
    : (Array.isArray(entry?.attachments) ? entry.attachments : []);
  const names = attachments.map(item => compactAttachmentName(item?.name || item?.id));
  if (names.length <= QUEUE_FILE_NAMES_MAX) return names;
  return [...names.slice(0, QUEUE_FILE_NAMES_MAX),
    msg('modify.session.moreFiles', { count: names.length - QUEUE_FILE_NAMES_MAX })];
}

// Snapshot one draft attachment. A new file keeps the original File object so
// retries reuse the same bytes without reading or hashing them in the browser.
function snapshotAttachment(item) {
  if (!item || typeof item !== 'object') return null;
  if (item.file && typeof item.file === 'object') {
    return {
      ...item,
      file: item.file,
      name: String(item.name ?? item.file.name ?? ''),
      mime_type: String(item.mime_type ?? item.file.type ?? ''),
      size: Number.isFinite(item.size) ? item.size : (Number(item.file.size) || 0)
    };
  }
  if (item.id === undefined || item.id === null || item.id === '') return null;
  return { ...item, id: String(item.id) };
}

// Build the request one draft becomes, or refuse it with a reason the person
// can act on. Refusal keeps the draft; nothing is sent on a guess.
//
// The words are the request. Marks are context the person pointed at, so they
// are carried beside the text rather than as lines of their own. Nothing here
// says what a mark means to the model: the server appends its own selection
// notice to a prompt that carries one, and that is where the model is told the
// marks are numbered (Exh-xj41). An instruction composed here would travel as
// the person's own message — it was, and every transcript, observer tab and
// conversation title read it back as something they had typed.
function buildModifyRequest(draft) {
  const text = String(draft?.text || '').trim();
  const marks = (Array.isArray(draft?.marks) ? draft.marks : []).filter(Boolean);
  // Marks without words are not a request: the field keeps Send disabled until
  // there are words, and this refuses anything that reaches the session anyway.
  if (!text) return { ok: false, reason: msg("modify.session.typeWhatShouldChange") };
  const detached = marks.find(mark => mark.detached);
  if (detached) {
    return { ok: false, reason: msg("modify.session.markDetached", { mark: markLabel(detached) }) };
  }
  const carried = marks.slice(0, MAX_MARKS);

  const messageLines = [text];
  for (const mark of carried) {
    const note = String(mark.note || '').trim();
    if (note) messageLines.push(msg("modify.session.markNote", { mark: markLabel(mark), note }));
  }
  const { snippets, trimmed } = buildSnippets(carried);
  // The trimmed note is a paragraph of its own, the shape the server's notices
  // take, so transcripts can show the person's words without it.
  const message = messageLines.join('\n') + (trimmed ? '\n\n' + TRIMMED_NOTE : '');
  const images = buildImages(carried);
  const body = { message, images, snippets };
  if (draft.connectionId) body.connection_id = draft.connectionId;
  const hasSelection = Array.isArray(draft?.attachments);
  const attachments = hasSelection ? draft.attachments.map(snapshotAttachment).filter(Boolean) : undefined;
  const attachmentRevision = Number.isFinite(draft?.attachmentRevision) ? draft.attachmentRevision : 0;
  const snapshotDraft = hasSelection
    ? { ...draft, attachments: attachments.map(item => ({ ...item })), attachmentRevision }
    : draft;
  return {
    ok: true,
    draft: snapshotDraft,
    hasSelection,
    attachments,
    attachmentRevision,
    request: { draftId: draft?.id ?? null, message, body },
    display: spokenText(text, carried)
  };
}

// The server appends the fixed selection notice to a prompt that carries a
// selection, and the echoed message is that same text, so the submitted message
// is a prefix of what comes back.
function carriesSubmittedPrompt(echo, submitted) {
  const normalize = value => String(value || '').replace(/\r\n/g, '\n').trim();
  const left = normalize(echo);
  const right = normalize(submitted);
  if (!right) return !left;
  return left.startsWith(right);
}

// --- The session -----------------------------------------------------------

// onAdmitted(draft) runs when a queued request stops owning its marks: the send
// has carried them into the prompt, or the slot holding them was removed. Either
// way the composer has already dropped their notes, so the pen drops the marks.
// A fresh Send does not call it — the composer clears the marks it accepted.
//
// onObserverEnded(sessionId) runs once when a watched conversation can no longer
// be watched (its stream closed or expired) or when the person asks for its
// saved transcript. onExternalChange() runs when something changed the artifact
// without this page sending it — a confirmed restore, or a save observed while
// watching — so package E can catch the frame up.

// The zone get_current_time answers in (Exh-yv8y), read at send time so a
// queued prompt reports where the person is when it actually goes out.
function browserTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {
    return '';
  }
}

function newSubmissionId() {
  const source = globalThis.crypto;
  if (typeof source?.randomUUID === 'function') return source.randomUUID();
  return requestID();
}

function submissionStatusOf(response) {
  try {
    return String(response?.headers?.get?.(SUBMISSION_STATUS_HEADER) || '').trim().toLowerCase();
  } catch {
    return '';
  }
}

function submissionReplayed(response) {
  try {
    return String(response?.headers?.get?.(SUBMISSION_REPLAYED_HEADER) || '').trim().toLowerCase() === 'true';
  } catch {
    return false;
  }
}

// A refused header is the normal disposition. A 4xx validation error that
// predates the submission receipt has no header, but its structured error is
// still a definitive refusal: nothing was dispatched, so the draft stays
// editable with the server's actionable words instead of an uncertainty notice.
function definitivePromptRefusal(response, failure) {
  if (submissionStatusOf(response) === 'refused') return true;
  if (!response || response.ok || !DEFINITIVE_REFUSAL_STATUSES.has(Number(response.status))) return false;
  return typeof failure?.error === 'string' && failure.error.trim() !== '';
}

// One deadline covers response headers and, when a caller asks for it, the
// response body too. Prompt success is read from headers alone; tickets and
// error replies read their JSON under the same bound. Settling here also frees
// the caller if fetch ignores the abort.
function boundedRequest(url, options, { timeoutMs, readBody = response => !response?.ok }) {
  const controller = new AbortController();
  let response = null;
  let settled = false;
  let timer = null;
  let resolveRequest;
  const promise = new Promise(resolve => { resolveRequest = resolve; });
  const finish = result => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    resolveRequest(result);
  };
  timer = setTimeout(() => {
    controller.abort();
    finish({ response, data: null });
  }, timeoutMs);
  void (async () => {
    try {
      response = await apiFetch(url, { ...options, signal: controller.signal });
    } catch {
      finish({ response: null, data: null });
      return;
    }
    if (settled) return;
    if (!response) { finish({ response: null, data: null }); return; }
    const wantsBody = typeof readBody === 'function' ? readBody(response) : Boolean(readBody);
    if (!wantsBody) { finish({ response, data: null }); return; }
    try {
      const data = await response.json();
      finish({ response, data: data && typeof data === 'object' ? data : null });
    } catch {
      finish({ response, data: null });
    }
  })();
  return {
    promise,
    cancel() {
      controller.abort();
      finish({ response, data: null });
    }
  };
}

export function connectModifySession({ root, artifactId, beforeSend, onRun, onFinished,
  onRestoreDraft, hasConnection, hasDraftAttachments, onQuestionReady, onAdmitted, onAttachments,
  onObserverEnded, onExternalChange, onConnectionReady, onKeyFound, privacy, readDiagnostics }) {
  const find = id => root?.querySelector?.('#' + id) || document.getElementById(id);
  const artifact = String(artifactId || '');
  const transcript = createTranscript({ messages: find('messages') });
  const ui = {
    connections: find('agent-connection-requests'),
    returnDraft: find('modify-return-draft'),
    returnMessage: find('modify-return-message'),
    returnRestore: find('modify-return-restore'),
    reply: find('modify-reply'),
    stop: find('modify-stop'),
    workspace: find('modify-workspace'),
    keyNeeded: find('modify-key-needed'),
    savedConversation: find('modify-view-saved-conversation'),
    queue: find('modify-queue'),
    queuePrompt: find('modify-queue-prompt'),
    queueStatus: find('modify-queue-status'),
    queueRemove: find('modify-queue-remove'),
    queueRestore: find('modify-queue-restore'),
    queueSend: find('modify-queue-send')
  };

  let sessionId = null;
  // Owner of the stream: this page sends through it, or merely watches it.
  let observing = false;
  let observedRunning = false;
  let observedSettled = false;
  let observedThrough = 0;       // running state from the ticket covers events through this sequence
  let observedIdlePending = false;
  let observerRetries = 0;
  let observerEnded = null;      // the session id onObserverEnded has already named
  let reloadedOwn = false;       // watching this page's own conversation after a reload
  let remembered = null;         // the session the address names (saved_session)
  let departingReview = null;    // the review this document left for
  let earlierReply = null;       // a reply the composer could not accept yet
  let watchedEnded = null;       // the conversation last watched, for its kept transcript
  let switching = null;          // a pending attach or resume owns this token
  const preparedCandidates = new Map(); // saved conversation ID -> process this page started
  let startupFailure = msg("modify.session.couldNotStartAnAgentSession");
  let keyRefused = false;        // the last start failed for want of a usable API key
  let keyRefusal = null;         // the conversation's one line saying so
  let phase = 'idle';            // idle | sending | working | asking
  let admitted = null;           // the request this page sent and has not seen settle
  let slot = null;               // { draft, request, display, held, reason }
  let admission = null;          // queued admission awaiting its answer: { entry, settled, accepted }
  let uncertainSubmission = null; // { id, signature, baseSignature, wire, sessionId, streamId, request, draft, display, draftId, startSeq }
  let heldDirectDraft = null;    // { submissionId, draft } a direct send whose answer stayed unknown
  let privacyReview = null;      // { submissionId, signature } a changed-privacy retry already held once
  let uncertainNoticedId = null;  // the request id whose uncertainty notice is already on screen
  let uncertainNotice = null;     // that notice's transcript row, taken back once accepted
  let droppingSession = null;     // the session whose final reconciliation is in flight
  let activeAttachments = [];    // server-confirmed ordered saved attachment summaries
  let attachmentRevision = 0;    // monotone revision from this live stream
  const fileIdentities = new WeakMap(); // immutable browser File -> stable id
  let nextFileIdentity = 0;
  let stageLabel = '';
  let leaving = false;
  let disposed = false;
  let gapReported = false;
  let replyBusy = false;
  let replySerial = 0;
  const pendingQuestions = new Map();   // requestId -> interaction kind
  const questionPolls = new Map();      // requestId -> timer id
  const savedThemes = new Set();        // theme interaction requests already announced
  const listeners = [];

  // An async answer belongs to the session and live stream it was asked for.
  // A resumed conversation keeps its session id across a replacement process,
  // so both the id and the stream must still match before applying its answer.
  function currentSessionStream(session, stream) {
    return !disposed && !leaving && sessionId === session && streamId === stream;
  }

  const preparation = createSessionPreparation({
    async start() {
      const response = await requestSession({ artifact_id: artifact });
      const started = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error(started.error || msg("modify.session.couldNotStartAnAgentSession"));
        error.status = response.status;
        throw error;
      }
      return started;
    },
    // An unclaimed session is closed in preparation; a claimed one is this
    // page's to close, which it does on pagehide and on dispose.
    close(session) { closeSession(session?.id); }
  });

  function sessionPath(id = sessionId) {
    return '/api/agent/sessions/' + encodeURIComponent(id);
  }

  function closeSession(id) {
    if (!id) return;
    apiFetch(sessionPath(id), { method: 'DELETE', keepalive: leaving }).catch(() => {});
  }

  function publishRun() {
    if (disposed) return;
    if (ui.returnDraft) ui.returnDraft.hidden = !earlierReply || earlierReply.sessionId !== sessionId;
    const reviewing = phase === 'asking' && pendingQuestions.values().next().value?.kind === 'permission';
    const label = stageLabel || (reviewing ? msg('modify.session.permissionReview') : '');
    stageLabel = '';
    if (typeof onRun !== 'function') return;
    onRun({ phase, sessionId, queued: !!slot, pending: [...pendingQuestions.keys()],
      observing, ...(label ? { stageLabel: label } : {}) });
  }

  // --- Attachments and submission identity (Exh-b81t) ------------------------
  // Ordinary JSON sends never enter the submission-id path. A multipart send
  // names its immutable draft before the first byte leaves, so matching SSE
  // echo, effects, interactions and settlement can be attributed to it. The
  // active set is whatever the live process last reported; stale reports never
  // rewind it, and a removed attachment arrives as a new revision too.
  function fileIdentity(file) {
    if (!file || typeof file !== 'object') return 'missing';
    let id = fileIdentities.get(file);
    if (!id) {
      id = ++nextFileIdentity;
      fileIdentities.set(file, id);
    }
    return id;
  }

  function attachmentKey(list) {
    return JSON.stringify((list || []).map(item => [
      item.id, item.name || '', item.mime_type || '', Number(item.size) || 0,
      Boolean(item.unavailable)
    ]));
  }

  function normalizeAttachments(list) {
    if (!Array.isArray(list)) return [];
    return list.filter(item => item && typeof item === 'object' && item.id)
      .map(item => ({ ...item }));
  }

  function unavailableAttachmentIDs(list) {
    return new Set((Array.isArray(list) ? list : [])
      .filter(item => item?.unavailable && item.id !== undefined && item.id !== null && item.id !== '')
      .map(item => String(item.id)));
  }

  function markSavedAttachmentsUnavailable(list, unavailable = new Set()) {
    let changed = false;
    const marked = (Array.isArray(list) ? list : []).map(item => {
      if (!item || item.file || item.id === undefined || item.id === null || item.id === '') return item;
      if (!item.unavailable && !unavailable.has(String(item.id))) return item;
      changed = true;
      return item.unavailable ? item : { ...item, unavailable: true };
    });
    return { marked, changed };
  }

  function announceAttachmentsUnavailable(ids) {
    if (!ids?.size || typeof document === 'undefined' || typeof CustomEvent !== 'function') return;
    for (const id of ids) {
      document.dispatchEvent(new CustomEvent('jigsmith:attachment-removed', {
        detail: { artifactId: artifact, sessionId, attachmentId: id, state: { unavailable: true } }
      }));
    }
  }

  function markEntryAttachmentsUnavailable(entry) {
    const ids = new Set();
    const mark = list => (Array.isArray(list) ? list : []).map(item => {
      if (!item || item.file || item.id === undefined || item.id === null || item.id === '') return item;
      ids.add(String(item.id));
      return item.unavailable ? item : { ...item, unavailable: true };
    });
    if (Array.isArray(entry?.attachments)) entry.attachments = mark(entry.attachments);
    if (entry?.draft && Array.isArray(entry.draft.attachments)) {
      entry.draft = { ...entry.draft, attachments: mark(entry.draft.attachments) };
    }
    return ids;
  }

  // A non-durable process loss ends the only stream that could confirm the
  // saved files its drafts name. Keep them in every held draft as unavailable
  // markers until the person removes or reselects them in the replacement
  // conversation; local browser files stay untouched.
  function markLostDraftsUnavailable() {
    for (const holder of [slot, heldDirectDraft, uncertainSubmission, admitted]) {
      if (holder?.draft) markEntryAttachmentsUnavailable(holder);
    }
  }

  function publishAttachments({ lost = false } = {}) {
    if (typeof onAttachments !== 'function') return;
    onAttachments({
      attachments: activeAttachments.map(item => ({ ...item })),
      revision: attachmentRevision,
      ...(lost ? { lost: true } : {})
    });
  }

  function reportAttachmentRemoval(ids) {
    const wanted = new Set((Array.isArray(ids) ? ids : [ids]).filter(Boolean).map(String));
    if (!wanted.size) return;
    let changed = false;
    const next = activeAttachments.map(item => {
      if (!wanted.has(item.id) || item.unavailable) return item;
      changed = true;
      return { ...item, unavailable: true };
    });
    if (changed) {
      activeAttachments = next;
      publishAttachments();
    }
    reviewQueuedAttachmentRemoval(wanted);
  }

  function reviewQueuedAttachmentRemoval(ids) {
    if (!slot || slot.retryOfUncertain) return;
    const draft = slot.draft || {};
    const attachments = Array.isArray(draft.attachments) ? draft.attachments : [];
    let affected = false;
    const marked = attachments.map(item => {
      if (!item || !item.id || !ids.has(String(item.id)) || item.unavailable) return item;
      affected = true;
      return { ...item, unavailable: true };
    });
    if (!affected) return;
    fillSlot({ ...slot, draft: { ...draft, attachments: marked } },
      { held: true, reason: slot.held ? slot.reason : HELD_STATUS, review: true });
  }

  function applyAttachments(list, revision, { reset = false, lost = false } = {}) {
    const next = normalizeAttachments(list);
    const hasRevision = revision !== undefined && revision !== null && Number.isFinite(Number(revision));
    const rev = hasRevision ? Number(revision) : undefined;
    if (!reset && rev !== undefined && rev < attachmentRevision) return false;
    // One revision names one set. A stale or conflicting report cannot replace
    // the set this page already saw; a newer revision, including a removal,
    // advances it.
    if (!reset && rev !== undefined && rev === attachmentRevision
        && attachmentKey(next) !== attachmentKey(activeAttachments)) return false;
    const nextRevision = rev !== undefined ? rev : (reset ? 0 : attachmentRevision);
    const changed = reset || nextRevision !== attachmentRevision
      || attachmentKey(next) !== attachmentKey(activeAttachments);
    activeAttachments = next;
    attachmentRevision = nextRevision;
    if (changed) {
      if (!reset) noteQueuedSelectionChange();
      publishAttachments({ lost });
    } else if (reset) {
      publishAttachments({ lost });
    }
    return changed;
  }

  function reportAttachments(source, { reset = false, lost = false } = {}) {
    if (!source || typeof source !== 'object') {
      if (reset) applyAttachments([], 0, { reset: true, lost });
      return;
    }
    const hasList = Array.isArray(source.attachments);
    const rawRevision = source.attachment_revision;
    const hasRevision = rawRevision !== undefined && rawRevision !== null
      && Number.isFinite(Number(rawRevision));
    const list = hasList ? source.attachments : (reset ? [] : activeAttachments);
    const revision = hasRevision ? rawRevision : (reset ? 0 : undefined);
    if (!reset && !hasList && !hasRevision) return;
    applyAttachments(list, revision, { reset, lost });
  }

  function noteQueuedSelectionChange() {
    if (!slot || slot.held || !slot.hasSelection || slot.retryOfUncertain) return;
    if (slot.attachmentRevision === attachmentRevision) return;
    fillSlot(slot, { held: true, reason: HELD_STATUS, review: true });
    publishRun();
  }

  function usesMultipart(entry) {
    if (!Array.isArray(entry?.attachments)) return false;
    return entry.attachments.length > 0 || activeAttachments.length > 0;
  }

  // Identity is the serialized prompt, the revision the draft was written
  // against and the ordered selection. A saved file is its id; a new file is
  // its immutable browser File identity, so the same filename with another File
  // rotates the id and no file bytes are read or hashed here.
  function selectionIdentity(entry, privacyIntent = entry.privacyIntent) {
    return JSON.stringify({
      prompt: entry.request.body,
      revision: entry.attachmentRevision,
      attachments: (entry.attachments || []).map(item => item.file
        ? ['file', fileIdentity(item.file), item.name || '', item.mime_type || '', Number(item.size) || 0]
        : ['saved', item.id]),
      privacy: typeof privacyIntent === 'boolean' ? privacyIntent : null
    });
  }

  function prepareSubmissionIntent(entry) {
    const signature = entry.hasSelection ? selectionIdentity(entry) : null;
    const baseSignature = entry.hasSelection ? selectionIdentity(entry, null) : null;
    entry.submissionBaseSignature = baseSignature;
    const memo = uncertainSubmission;
    const sameStream = memo && memo.sessionId === sessionId && memo.streamId === streamId;
    const matchesUncertain = signature !== null && sameStream && memo.signature === signature;
    const sameDraftDifferentPrivacy = signature !== null && sameStream && !matchesUncertain
      && memo.baseSignature === baseSignature;
    if (sameDraftDifferentPrivacy) {
      if (privacyReview && privacyReview.submissionId === memo.id && privacyReview.signature === signature) {
        privacyReview = null;
      } else {
        privacyReview = { submissionId: memo.id, signature };
        entry.privacyMismatch = true;
      }
      if (entry.privacyMismatch) {
        entry.submissionId = undefined;
        entry.submissionWire = null;
        entry.submissionSignature = undefined;
        entry.retryOfUncertain = false;
        return;
      }
    }
    if (!entry.multipart && !matchesUncertain) {
      privacyReview = null;
      if (sameDraftDifferentPrivacy) {
        uncertainSubmission = null;
        heldDirectDraft = null;
      }
      entry.submissionId = undefined;
      entry.submissionWire = null;
      entry.submissionSignature = undefined;
      entry.retryOfUncertain = false;
      return;
    }
    if (matchesUncertain) {
      privacyReview = null;
      entry.multipart = true;
      entry.submissionId = memo.id;
      entry.submissionWire = memo.wire;
      entry.submissionSignature = signature;
      entry.retryOfUncertain = true;
      return;
    }
    privacyReview = null;
    uncertainSubmission = null;
    heldDirectDraft = null;
    entry.submissionId = newSubmissionId();
    entry.submissionWire = null;
    entry.submissionSignature = signature;
    entry.retryOfUncertain = false;
  }

  // Freeze the request JSON (including the timezone), the original File objects
  // and their names. An unchanged retry sends this exact wire again.
  function freezeSubmissionWire(entry) {
    if (entry.submissionWire) return entry.submissionWire;
    const privacyIntent = typeof entry.privacyIntent === 'boolean' ? entry.privacyIntent : null;
    const expected = privacyIntent === null ? {} : { expect_private_state: privacyIntent };
    let fileIndex = 0;
    const files = [];
    const attachments = (entry.attachments || []).map(item => {
      if (!item.file) return { id: String(item.id) };
      const index = fileIndex++;
      files.push({ file: item.file, name: item.name });
      return { file: index };
    });
    entry.submissionWire = {
      request: JSON.stringify({
        ...entry.request.body,
        time_zone: browserTimeZone(),
        ...expected,
        attachment_revision: entry.attachmentRevision,
        attachments
      }),
      files,
      privacyIntent
    };
    return entry.submissionWire;
  }

  function privacyIntentMismatch(entry) {
    const intended = privacy?.intended;
    if (entry.submissionWire) {
      const expected = entry.submissionWire.privacyIntent;
      return (typeof entry.privacyIntent === 'boolean' && entry.privacyIntent !== expected)
        || (typeof intended === 'boolean' && intended !== expected);
    }
    return Boolean(privacy?.busy || privacy?.doubted)
      && typeof intended === 'boolean' && typeof entry.privacyIntent === 'boolean'
      && intended !== entry.privacyIntent;
  }

  function rememberUncertainSubmission(entry, run) {
    if (!entry.submissionId) return;
    uncertainSubmission = {
      id: entry.submissionId,
      signature: entry.submissionSignature,
      baseSignature: entry.submissionBaseSignature,
      wire: entry.submissionWire,
      sessionId: run.sessionId || sessionId,
      streamId,
      request: run.request,
      draft: run.draft,
      display: run.display,
      draftId: run.draftId,
      startSeq: run.startSeq
    };
  }

  function retireUncertainSubmission(submissionId) {
    if (!submissionId) return;
    if (uncertainSubmission?.id === submissionId) uncertainSubmission = null;
    if (privacyReview?.submissionId === submissionId) privacyReview = null;
  }

  function clearUncertainNotice(submissionId) {
    if (!submissionId || uncertainNoticedId !== submissionId) return;
    if (uncertainNotice) transcript.remove(uncertainNotice);
    uncertainNotice = null;
    uncertainNoticedId = null;
  }

  function clearUncertainSubmission(entry) {
    retireUncertainSubmission(entry.submissionId);
  }

  // A matching acceptance or ticket can arrive after the HTTP answer was lost
  // and the receipt still said unknown. Reopen live ownership once, from the
  // retained request, but never as a clean run: the queue stays held and no
  // Undo is offered. Phase is set by the caller that knows how the turn ended.
  function recoverUncertainRun(accepts) {
    const memo = uncertainSubmission;
    if (!memo?.id || observing || admitted || disposed || leaving) return null;
    if (sessionId !== memo.sessionId || streamId !== memo.streamId || !accepts(memo)) return null;
    const run = beginRun({
      draft: memo.draft,
      request: memo.request,
      display: memo.display,
      submissionId: memo.id
    }, memo.startSeq);
    run.streamId = memo.streamId;
    run.complete = false;
    run.recovered = true;
    recordSubmissionReceipt(run, 'accepted');
    rememberSession(run.sessionId);
    return run;
  }

  function resetSubmissionIntent(entry) {
    clearUncertainSubmission(entry);
    if (heldDirectDraft?.submissionId === entry.submissionId) heldDirectDraft = null;
    entry.submissionId = undefined;
    entry.submissionWire = null;
    entry.submissionSignature = undefined;
    entry.submissionBaseSignature = undefined;
    entry.retryOfUncertain = false;
  }

  function staleSelection(entry) {
    if (!entry?.hasSelection || entry.retryOfUncertain) return false;
    return entry.attachmentRevision !== attachmentRevision;
  }

  // Save and connection-request notices are body-level facts about this
  // artifact, so the panel's htmx fragments refresh whether this page sent the
  // turn or is watching one. Filtered here, because a session's events name the
  // artifact it is bound to and this page owns exactly one.
  function notifyPage(type, detail = {}) {
    const body = document.body;
    if (!body?.dispatchEvent) return;
    body.dispatchEvent(new CustomEvent(type, { detail: { artifactId: artifact, ...detail } }));
  }

  function announceSavedTheme(requestId) {
    if (requestId) {
      if (savedThemes.has(requestId)) return;
      savedThemes.add(requestId);
    }
    notifyPage('jigsmith:artifact-look-changed', requestId ? { requestId } : {});
  }

  function rememberThemeSaved(event) {
    const requestId = event.detail?.requestId;
    if (requestId) savedThemes.add(requestId);
  }

  function setPhase(next) {
    if (phase === next) return;
    phase = next;
    renderControls();
    publishRun();
  }

  // Stop belongs to the turn, so it is live exactly while one is in flight. It
  // is hidden rather than merely disabled: a control with nothing to stop must
  // not look as though it has. An observer has nothing to stop by definition.
  function renderControls() {
    if (ui.stop) ui.stop.hidden = observing || (phase !== 'sending' && phase !== 'working' && phase !== 'asking');
    // Send on a held row waits for the request in flight; a button that would
    // do nothing is not offered.
    if (ui.queueSend) ui.queueSend.hidden = !slot?.held || slot.review || !!admitted || observing || !!switching || !!admission;
  }

  // --- The queued / held slot (design §0.1 item 5, §2) ----------------------

  function queuedPrompt(entry) {
    const prompt = entry?.display || '';
    const names = Array.isArray(entry?.attachmentNames) ? entry.attachmentNames : [];
    if (!names.length) return prompt;
    return msg('modify.session.queuePromptWithFiles', {
      prompt, files: formatList(names)
    });
  }

  // The row is the only place a waiting request can be read or acted on, so it
  // states everything about it: what it says, why it is waiting, and the two
  // actions the person has once it is no longer going to send itself.
  function renderSlot() {
    const held = !!slot?.held;
    const awaitingAdmission = !!(slot && admission);
    if (ui.queue) {
      ui.queue.hidden = !slot;
      ui.queue.dataset.held = String(held);
    }
    if (ui.queuePrompt) ui.queuePrompt.textContent = queuedPrompt(slot);
    if (ui.queueStatus) {
      ui.queueStatus.textContent = !slot ? '' : awaitingAdmission ? msg("modify.sending")
        : held ? (slot.reason || HELD_STATUS) : QUEUED_STATUS;
    }
    if (ui.queueRestore) ui.queueRestore.hidden = !held || awaitingAdmission;
    if (ui.queueRemove) ui.queueRemove.disabled = awaitingAdmission;
    renderControls();
  }

  function fillSlot(entry, { held, reason, review = entry?.review === true }) {
    slot = { ...entry, held, reason: reason || '', review: Boolean(review) };
    if (!Array.isArray(slot.attachmentNames)) slot.attachmentNames = queuedAttachmentNames(slot);
    renderSlot();
    publishRun();
  }

  function releaseSlot() {
    slot = null;
    renderSlot();
  }

  // The request leaves the queue with whatever it was holding: the marks go with
  // it. Restore is the opposite case — the draft, notes and all, goes back to
  // the composer and its marks stay in the pen.
  function releaseSlotMarks(draft) {
    if (typeof onAdmitted === 'function') onAdmitted(draft);
  }

  // Send a request that has been waiting in the slot. The entry stays reserved
  // in the slot until its answer proves acceptance, so a delayed or lost answer
  // cannot leave a newer draft where this one used to be.
  async function admitSlot(entry) {
    if (admission) return { kind: 'held', message: UNCERTAIN_STATUS };
    const current = { entry, settled: false, accepted: false };
    admission = current;
    renderSlot();
    let result;
    try {
      result = await admit(entry);
    } finally {
      settleAdmission(current);
    }
    if (disposed || leaving) return result;
    if (current.accepted) {
      // An authoritative receipt already cleaned this admission and its slot;
      // a late HTTP answer must not touch a newer queued entry.
      return { kind: 'accepted' };
    }
    if (result.kind === 'accepted') {
      if (entry.submissionId) {
        releaseSubmissionSlot(entry.submissionId);
      } else if (slot && slot.draft === entry.draft) {
        const draft = slot.draft;
        releaseSlot();
        releaseSlotMarks(draft);
      }
    } else if (slot && slot.draft === entry.draft) {
      fillSlot(entry, { held: true, reason: result.announced ? '' : result.message, review: result.review === true || entry?.review === true });
    }
    renderSlot();
    publishRun();
    return result;
  }

  // A failure of any kind holds the waiting change: nothing advances on a guess
  // about what happened to the request before it (design §2).
  function holdQueuedSlot(reason) {
    if (slot && !slot.held) fillSlot(slot, { held: true, reason });
  }

  // A delayed callback may only hold work still waiting on this run: its own
  // queued entry, or the change that waited while this run was admitted.
  function slotWaitsForRun(entry, run) {
    if (!slot) return false;
    if (admitted === run) return true;
    return !!entry?.submissionId && slot.submissionId === entry.submissionId;
  }

  // --- Admission ------------------------------------------------------------

  function admissionRefusal() {
    if (disposed || leaving || suspended) return PAGE_CLOSING;
    if (switching) return SWITCH_PENDING;
    if (root?.dataset?.modifyReadingHistory === 'true') return HISTORY_READ_ONLY;
    return null;
  }

  async function gateFor(draft) {
    if (typeof beforeSend !== 'function') return { ok: true, headSeq: draft?.frameVersionSeq ?? null };
    let gate;
    try {
      gate = await beforeSend(draft);
    } catch (refusal) {
      // The preflight refuses with a reason the person can act on.
      return { ok: false, reason: refusal?.message || msg("modify.session.checkLatestFailed") };
    }
    if (!gate || typeof gate !== 'object') {
      return { ok: false, reason: msg("modify.session.checkLatestFailed") };
    }
    const marked = Array.isArray(draft?.marks) && draft.marks.length > 0;
    if (marked) {
      if (!Number.isFinite(gate.headSeq)) {
        return { ok: false, reason: msg("modify.session.checkLatestFailed") };
      }
      // Marks are captured against one document version. A version that is no
      // longer the head means the code they point at may have moved, and old
      // coordinates must never be resolved against new code (design §2, §5).
      const movedOn = gate.frameCurrent === false || draft.marks.some(mark =>
        mark && mark.versionSeq != null && mark.versionSeq !== gate.headSeq);
      if (movedOn) {
        return { ok: false, hold: true,
          reason: msg("modify.session.theArtifactChangedSinceYouMarked") };
      }
    }
    return { ok: true, headSeq: gate.headSeq ?? draft?.frameVersionSeq ?? null };
  }

  function beginRun(entry, headSeq) {
    admitted = {
      draft: entry.draft, draftId: entry.request.draftId,
      request: entry.request,
      display: entry.display,
      sessionId,
      submissionId: entry.submissionId || null,
      attachment: !!entry.submissionId,
      startSeq: headSeq,
      artifactSaved: false, widgetSaved: false, homeWidgetSaved: false, stateChanged: false,
      themeSaved: false, permissionSaved: false,
      complete: !entry.retryOfUncertain, echoMatched: false, submissionPositive: false, submissionStatus: '',
      pausedAccepted: false, releaseDeferred: false, external: false,
      stopRequested: false, failure: false, outcome: null, anchor: null, finished: false
    };
    return admitted;
  }

  function isAdmittedSubmissionStatus(status) {
    return ADMITTED_SUBMISSION_STATUSES.has(status);
  }

  function isTerminalSubmissionStatus(status) {
    return TERMINAL_SUBMISSION_STATUSES.has(status);
  }

  // A delayed ticket may answer after a newer ticket or live event already
  // proved acceptance. Keep the stronger receipt disposition; never let an
  // older unknown or refused answer take back positive evidence.
  function submissionStatusRank(status) {
    if (isTerminalSubmissionStatus(status)) return 3;
    if (status === 'accepted') return 2;
    if (status === 'refused') return 1;
    return 0;
  }

  function strongerSubmissionStatus(current, incoming) {
    const before = String(current || '').toLowerCase();
    const next = String(incoming || '').toLowerCase();
    if (!next) return before;
    if (!before || submissionStatusRank(next) > submissionStatusRank(before)) return next;
    return before;
  }

  function settleAdmission(current, accepted = false) {
    if (!current || current.settled) return false;
    current.settled = true;
    if (accepted) current.accepted = true;
    if (admission === current) admission = null;
    return true;
  }

  function releaseSubmissionSlot(submissionId) {
    if (!submissionId || !slot || slot.submissionId !== submissionId) return false;
    const draft = slot.draft;
    releaseSlot();
    releaseSlotMarks(draft);
    return true;
  }

  // One authoritative ownership transition for HTTP, reconnect tickets, echoes,
  // settlement and durable process loss. It retires matching uncertainty and
  // releases only the matching waiting row and admission ownership; another
  // queued change keeps its place and resources.
  function releaseAcceptedSubmission(submissionId) {
    if (!submissionId) return false;
    const direct = heldDirectDraft?.submissionId === submissionId ? heldDirectDraft : null;
    if (direct) heldDirectDraft = null;
    retireUncertainSubmission(submissionId);
    clearUncertainNotice(submissionId);
    let released = false;
    if (admission?.entry?.submissionId === submissionId && settleAdmission(admission, true)) {
      released = true;
    }
    if (releaseSubmissionSlot(submissionId)) released = true;
    if (direct) {
      if (typeof onAdmitted === 'function') onAdmitted(direct.draft, { direct: true });
      released = true;
    }
    if (released) {
      renderSlot();
      publishRun();
    }
    return released;
  }

  function recordSubmissionReceipt(run, incoming, { release = !run?.releaseDeferred } = {}) {
    if (!run?.submissionId) return '';
    const next = String(incoming || '').toLowerCase();
    if (!next) return run.submissionStatus || '';
    const status = strongerSubmissionStatus(run.submissionStatus, next);
    run.submissionStatus = status;
    if (isAdmittedSubmissionStatus(status)) run.submissionPositive = true;
    if (isAdmittedSubmissionStatus(next) && release) {
      releaseAcceptedSubmission(run.submissionId);
    }
    return status;
  }

  function submissionOwnerOf(record) {
    return typeof record?.submission_id === 'string' && record.submission_id
      ? record.submission_id : null;
  }

  function ownsSubmission(owner, run) {
    return owner === (run?.submissionId || null);
  }

  function ownsPausedQuestion(record, run) {
    return ownsSubmission(submissionOwnerOf(record), run);
  }

  // Match a paused waiter to the run that owns it, including an uncertain
  // submission whose HTTP answer was lost. A foreign or unowned marker never
  // creates ownership. Matching an admitted run is itself authoritative
  // acceptance of that submission: record the receipt once, release its held
  // draft, and keep it authoritative over late retry answers and lookups.
  function pausedWaiterOwner(record) {
    if (admitted && !admitted.finished) {
      if (!ownsPausedQuestion(record, admitted)) return null;
      if (!admitted.pausedAccepted) {
        admitted.pausedAccepted = true;
        recordSubmissionReceipt(admitted, 'accepted', { release: true });
        rememberSession(admitted.sessionId || sessionId);
      }
      return admitted;
    }
    if (!admitted && uncertainSubmission?.id && ownsPausedQuestion(record, { submissionId: uncertainSubmission.id })) {
      const recovered = recoverUncertainRun(memo => memo.id === submissionOwnerOf(record));
      if (recovered) recovered.pausedAccepted = true;
      return recovered;
    }
    return null;
  }

  function liveSubmissionId() {
    if (admitted?.submissionId) return admitted.submissionId;
    const memo = uncertainSubmission;
    if (memo?.id && (!memo.sessionId || memo.sessionId === sessionId)) return memo.id;
    return '';
  }

  function ticketQuery(submissionId = liveSubmissionId()) {
    const query = new URLSearchParams({ since: String(lastSequence) });
    if (streamId) query.set('stream_id', streamId);
    if (attachmentRows !== null) query.set('attach', '1');
    if (submissionId) {
      query.set('submission_id', submissionId);
      query.set('artifact_id', artifact);
    }
    return '?' + query;
  }

  function publishInteractionEvent(event) {
    document.dispatchEvent(new CustomEvent('jigsmith:agent-event', {
      detail: { sessionId, event }
    }));
  }

  // A reconnect snapshot speaks for the interactions the server actually owns.
  // A missing or empty submission id is an ordinary unowned question, never the
  // queried submission's, and rendering goes through the interaction renderer
  // so a question the page has not seen still mounts its card.
  function applyPendingInteractions(submission, streamSequence) {
    if (!submission?.id) return;
    // The snapshot speaks at the ticket's stream cursor, never at the receipt's
    // last state change. A delayed ticket older than what this page has already
    // read must not erase or reopen a live question.
    const cursor = Number(streamSequence);
    if (!Number.isFinite(cursor) || cursor < lastSequence
        || cursor < interactionSnapshotSequence) return;
    interactionSnapshotSequence = cursor;
    if (!Array.isArray(submission.pending_interactions)) return;
    const wanted = new Map();
    for (const raw of submission.pending_interactions) {
      if (!raw || typeof raw !== 'object' || !raw.requestId || raw.pending === false) continue;
      const submissionId = typeof raw.submission_id === 'string' && raw.submission_id
        ? raw.submission_id : null;
      wanted.set(raw.requestId, {
        ...raw, type: 'jigsmith_interaction', pending: true, submission_id: submissionId
      });
    }
    const removed = [];
    for (const [requestId, info] of [...pendingQuestions]) {
      if (info.submissionId !== submission.id || wanted.has(requestId)) continue;
      removed.push({
        type: 'jigsmith_interaction', requestId, kind: info.kind,
        pending: false, submission_id: submission.id
      });
    }
    for (const event of wanted.values()) {
      publishInteractionEvent(event);
      handleInteraction(event);
    }
    for (const event of removed) {
      publishInteractionEvent(event);
      handleInteraction(event);
    }
  }

  async function fetchSubmissionTicket(run) {
    if (!run?.submissionId || !run.sessionId) return null;
    const session = run.sessionId;
    const stream = run.streamId || streamId || null;
    const query = new URLSearchParams({
      stream_id: stream || '',
      since: String(lastSequence),
      submission_id: run.submissionId,
      artifact_id: artifact
    });
    const request = boundedRequest(sessionPath(session) + '/ticket?' + query,
      { method: 'POST' }, { timeoutMs: TICKET_REFRESH_TIMEOUT_MS,
        readBody: response => !!response?.ok || response?.status === 409 });
    const { response, data } = await request.promise;
    if (!currentSessionStream(session, stream)) return null;
    if (response?.status === 409 && data?.process_lost === true) {
      return { processLost: true, durable: data.durable === true };
    }
    if (!response?.ok) return null;
    reportAttachments(data);
    if (!data?.submission || data.submission.id !== run.submissionId) return null;
    return { ticket: data };
  }

  function applySubmissionTicket(run, submission, streamSequence) {
    if (!run || !run.submissionId || submission?.id !== run.submissionId) return null;
    const incoming = String(submission.status || '').toLowerCase();
    const status = recordSubmissionReceipt(run, incoming);
    if (run.finished) return status;
    applyPendingInteractions(submission, streamSequence);
    const terminal = isTerminalSubmissionStatus(status) ? status
      : isTerminalSubmissionStatus(incoming) ? incoming : '';
    if (terminal) {
      if (admitted === run) {
        run.complete = false;
        run.outcome = terminal;
        if (terminal === 'failed') run.failure = true;
        if (terminal === 'stopped') run.stopRequested = true;
        finishRun(run);
        refreshExternalChange();
      }
      return status;
    }
    if (status === 'accepted' && admitted === run
        && (phase === 'sending' || run.recovered) && !pendingQuestionForRun()) setPhase('working');
    return status;
  }

  async function refreshSubmissionStatus(run) {
    const result = await fetchSubmissionTicket(run);
    if (!result) return null;
    if (result.processLost) return result;
    return { status: applySubmissionTicket(run, result.ticket.submission, result.ticket.stream_sequence) };
  }

  // A retry of an uncertain submission keeps that submission's ownership until
  // matching acceptance or a definitive server refusal. A local check that
  // fails before the request leaves is not a refusal: the held draft and its
  // frozen selection stay attached to the original request id.
  function ownsUncertainSubmission(entry) {
    return Boolean(entry?.retryOfUncertain && entry.submissionId
      && uncertainSubmission?.id === entry.submissionId);
  }

  function ownsUncertainRetry(entry, run) {
    return Boolean(ownsUncertainSubmission(entry) && run?.submissionId
      && run.submissionId === entry.submissionId);
  }

  // Acceptance received while an admission awaits a local check is
  // authoritative: keep the accepted run (or its reconciled result) instead
  // of resetting it as a failed send.
  function acceptedBeforeDispatch(run) {
    if (!run?.submissionId || !(run.submissionPositive || run.pausedAccepted)) return null;
    if (run.finished) {
      return run.pausedAccepted
        ? { kind: 'accepted' }
        : (reconciledSubmissionResult(run) || { kind: 'accepted' });
    }
    if (admitted !== run) return null;
    setPhase(pendingQuestionForRun() ? 'asking' : 'working');
    return { kind: 'accepted' };
  }

  function failBeforeDispatch(run, entry, reason, { held = false, announced = false } = {}) {
    const accepted = acceptedBeforeDispatch(run);
    if (accepted) return accepted;
    if (admitted === run) admitted = null;
    setPhase('idle');
    holdQueuedSlot(announced ? '' : reason);
    publishRun();
    if (ownsUncertainRetry(entry, run)) {
      return { kind: 'held', message: reason, ...(announced ? { announced: true } : {}) };
    }
    const refused = rejectedSwitch(reason);
    return announced ? { ...refused, announced } : held ? { kind: 'held', message: reason } : refused;
  }

  // A retry owns the retained uncertainty only while it still names that
  // submission on this stream with the same frozen selection. Derive it on
  // admission for both a fresh retry and a waiting row that already carries
  // its submission id, before any gate can read it.
  function retainsUncertainSubmission(entry) {
    const memo = uncertainSubmission;
    if (!entry?.submissionId || !entry.submissionSignature || memo?.id !== entry.submissionId) return false;
    return memo.sessionId === sessionId && memo.streamId === streamId
      && memo.signature === entry.submissionSignature
      && entry.hasSelection && selectionIdentity(entry) === memo.signature;
  }

  // Fresh and queued requests share the same admission and version checks.
  async function admit(entry) {
    entry.retryOfUncertain = retainsUncertainSubmission(entry);
    const refusal = admissionRefusal();
    if (refusal) {
      return ownsUncertainSubmission(entry) ? { kind: 'held', message: refusal } : rejectedSwitch(refusal);
    }
    if (observing && !reclaimReloaded()) {
      return ownsUncertainSubmission(entry)
        ? { kind: 'held', message: OBSERVING_READ_ONLY }
        : { kind: 'rejected', message: OBSERVING_READ_ONLY };
    }
    if (entry.privacyMismatch) {
      return { kind: 'held', message: msg("modify.session.privacyChangeHeldThisMessage"), review: true };
    }
    if (sessionId && staleSelection(entry)) {
      return { kind: 'held', message: HELD_STATUS, review: true, selectionReview: true };
    }
    if (entry.multipart && !entry.submissionId) prepareSubmissionIntent(entry);
    const run = beginRun(entry, null);
    setPhase('sending');
    publishRun();

    const gate = await gateFor(entry.draft);
    const gateRefusal = admissionRefusal();
    const accepted = acceptedBeforeDispatch(run);
    if (accepted) return accepted;
    if (admitted !== run) return rejectedSwitch(gateRefusal || msg("modify.session.theConversationChangedTryAgain"));
    if (gateRefusal || !gate.ok) {
      return failBeforeDispatch(run, entry, gateRefusal || gate.reason,
        { held: !gateRefusal && gate.hold });
    }
    run.startSeq = gate.headSeq;

    const opened = await openSession();
    const startRefusal = admissionRefusal();
    const acceptedAfterOpen = acceptedBeforeDispatch(run);
    if (acceptedAfterOpen) return acceptedAfterOpen;
    if (admitted !== run) return rejectedSwitch(startRefusal || msg("modify.session.theConversationChangedTryAgain"));
    if (!opened || startRefusal) {
      // `announced`: the conversation and the key notices have said it, so
      // neither the queue row nor the caller repeats it.
      const announced = !startRefusal && keyRefused;
      return failBeforeDispatch(run, entry, startRefusal || startupFailure, { announced });
    }
    if (run.stopRequested) return failBeforeDispatch(run, entry, msg("modify.session.youStoppedThisChange"));
    // The first send is what starts the session, so the run learns its id now.
    run.sessionId = sessionId;
    return sendPrompt(run, entry);
  }

  // A completed process-loss reconciliation owns the answer, whether it
  // finished while the prompt request or its follow-up ticket was pending.
  // A finished run only proves acceptance when its own evidence does: a stamped
  // receipt for an attached send, or our matching echo for an ordinary one.
  function reconciledSubmissionResult(run) {
    if (!run?.finished) return null;
    if (run.outcome === 'unknown') {
      return { kind: 'held', message: UNCERTAIN_STATUS, review: true };
    }
    if (!TERMINAL_SUBMISSION_STATUSES.has(run.outcome)) return null;
    const accepted = run.submissionId
      ? run.submissionPositive
      : run.echoMatched && !run.external;
    return accepted ? { kind: 'accepted' } : null;
  }

  async function sendPrompt(run, entry) {
    run.streamId = streamId;
    const sentSession = run.sessionId;
    const sentStream = run.streamId;
    if (!entry.retryOfUncertain) entry.multipart = usesMultipart(entry);
    if (entry.multipart && !entry.submissionId) prepareSubmissionIntent(entry);
    // The session that just opened may have brought the attachment set (or
    // its revision), so an explicit clear becomes multipart here rather than
    // before the run was created. Keep the run's identity with its request.
    run.submissionId = entry.submissionId || null;
    run.attachment = !!entry.submissionId;
    const query = new URLSearchParams({ idle_only: '1' });
    if (Number.isInteger(run.startSeq)) query.set('draft_head', String(run.startSeq));
    if (streamId) query.set('stream_id', streamId);

    // A privacy change still on its way settles first, so a press made before
    // this left is what the turn runs under. Whether it took is the server's
    // to say: the prompt names what the person meant, below.
    await privacyWrite;
    const acceptedBeforeSend = acceptedBeforeDispatch(run);
    if (acceptedBeforeSend) return acceptedBeforeSend;
    if (disposed || leaving) {
      return ownsUncertainRetry(entry, run)
        ? failBeforeDispatch(run, entry, PAGE_CLOSING)
        : rejectedSwitch(PAGE_CLOSING);
    }
    if (admitted !== run || !currentSessionStream(sentSession, sentStream)) {
      if (ownsUncertainRetry(entry, run) && admitted === run) {
        return failBeforeDispatch(run, entry, msg("modify.session.theConversationChangedTryAgain"));
      }
      return rejectedSwitch(msg("modify.session.theConversationChangedTryAgain"));
    }
    if (run.stopRequested) {
      return failBeforeDispatch(run, entry, msg("modify.session.youStoppedThisChange"));
    }
    if (staleSelection(entry)) {
      admitted = null;
      setPhase('idle');
      holdQueuedSlot(HELD_STATUS);
      publishRun();
      return { kind: 'held', message: HELD_STATUS, review: true, selectionReview: true };
    }
    if (privacyIntentMismatch(entry)) {
      const message = msg("modify.session.privacyChangeHeldThisMessage");
      const intended = typeof privacy?.intended === 'boolean' ? privacy.intended : entry.privacyIntent;
      if (entry.submissionId && uncertainSubmission?.id === entry.submissionId && entry.hasSelection) {
        privacyReview = { submissionId: entry.submissionId, signature: selectionIdentity(entry, intended) };
      }
      if (admitted === run) {
        admitted = null;
        setPhase('idle');
        if (slotWaitsForRun(entry, run)) holdQueuedSlot(message);
        publishRun();
      }
      return { kind: 'held', message, review: true };
    }
    const expected = typeof entry.privacyIntent === 'boolean' ? { expect_private_state: entry.privacyIntent } : {};
    let requestOptions;
    if (entry.multipart) {
      const FormDataCtor = typeof window !== 'undefined' && typeof window.FormData === 'function'
        ? window.FormData : (typeof FormData === 'function' ? FormData : null);
      if (!FormDataCtor) {
        admitted = null;
        setPhase('idle');
        publishRun();
        return { kind: 'held', message: HELD_STATUS };
      }
      const wire = freezeSubmissionWire(entry);
      const form = new FormDataCtor();
      form.append('request', wire.request);
      for (const item of wire.files) form.append('files', item.file, item.name);
      requestOptions = {
        method: 'POST',
        headers: { [SUBMISSION_ID_HEADER]: entry.submissionId },
        body: form
      };
    } else {
      requestOptions = {
        method: 'POST',
        body: JSON.stringify({ ...entry.request.body, time_zone: browserTimeZone(), ...expected })
      };
    }
    const request = boundedRequest(sessionPath() + '/prompt?' + query,
      requestOptions, { timeoutMs: PROMPT_TIMEOUT_MS });
    run.submission = request.promise.then(result => result.response);
    const promptResult = await request.promise;
    const response = promptResult.response;
    const failure = promptResult.data || {};
    const uncertain = !response;
    const ordinaryRefusal = !run.submissionId && Boolean(response) && !response.ok;
    if (!currentSessionStream(sentSession, sentStream)) {
      // An explicit refusal still belongs to this send even after a same-prefix
      // foreign echo settled and the process closed.
      if (ordinaryRefusal) {
        return rejectedSwitch(failure.error || msg("modify.session.theAgentCouldNotAcceptThis"));
      }
      if (run.pausedAccepted) return { kind: 'accepted' };
      // Process-loss recovery may already have completed this send. Its durable
      // outcome is authoritative over a late HTTP failure.
      return reconciledSubmissionResult(run)
        || (response?.ok ? { kind: 'accepted' } : rejectedSwitch(PAGE_CLOSING));
    }
    if (failure.attachments !== undefined || failure.attachment_revision !== undefined) {
      reportAttachments(failure);
    }
    const attachmentDraft = !!entry.submissionId;
    if (attachmentDraft) {
      const markAccepted = (status = 'accepted', { release = true } = {}) => {
        recordSubmissionReceipt(run, status, { release });
        rememberSession(run.sessionId);
        if (admitted === run && phase === 'sending') setPhase('working');
      };
      if (run.pausedAccepted) {
        markAccepted();
        return { kind: 'accepted' };
      }
      if (response?.ok) {
        const status = submissionStatusOf(response);
        // A terminal or replayed receipt only proves what this process knew.
        // Reconcile through the ticket before releasing a queued draft so a
        // non-durable process loss can still hold its files for review.
        const reconcile = !run.finished
          && (isTerminalSubmissionStatus(status) || submissionReplayed(response));
        if (reconcile) run.releaseDeferred = true;
        markAccepted(isAdmittedSubmissionStatus(status) ? status : 'accepted', { release: !reconcile });
        if (reconcile) {
          const refreshed = await refreshSubmissionStatus(run);
          run.releaseDeferred = false;
          if (run.pausedAccepted) {
            markAccepted();
            return { kind: 'accepted' };
          }
          const reconciled = reconciledSubmissionResult(run);
          if (!currentSessionStream(sentSession, sentStream)) {
            return reconciled || rejectedSwitch(PAGE_CLOSING);
          }
          if (reconciled) {
            if (reconciled.kind === 'accepted') releaseAcceptedSubmission(entry.submissionId);
            return reconciled;
          }
          if (refreshed?.processLost) {
            const durable = refreshed.durable === true;
            dropSession(msg("modify.session.thisAgentSessionEndedYourNext"), {
              submissionId: entry.submissionId, durable
            });
            return durable ? { kind: 'accepted' }
              : { kind: 'held', message: UNCERTAIN_STATUS, review: true };
          }
          if (!refreshed?.status && isTerminalSubmissionStatus(status) && admitted === run && !run.finished) {
            applySubmissionTicket(run, { id: entry.submissionId, status });
          }
          releaseAcceptedSubmission(entry.submissionId);
          return reconciledSubmissionResult(run) || { kind: 'accepted' };
        }
        return reconciledSubmissionResult(run) || { kind: 'accepted' };
      }
      if (run.submissionPositive) {
        markAccepted();
        return { kind: 'accepted' };
      }
      if (response && definitivePromptRefusal(response, failure)) {
        resetSubmissionIntent(entry);
        if (failure.code === 'privacy_changed' && admitted === run && !disposed && !leaving) {
          reportPrivacy(failure);
          return holdUnsent(msg("modify.session.privacyChangeHeldThisMessage"));
        }
        if (ATTACHMENT_RESELECTION_CODES.has(String(failure.code || ''))) {
          const reason = msg("modify.session.reselectUnavailableFilesBeforeSending");
          const ids = markEntryAttachmentsUnavailable(entry);
          if (ids.size) reportAttachmentRemoval(ids);
          announceAttachmentsUnavailable(ids);
          if (admitted === run && !disposed && !leaving) {
            admitted = null;
            setPhase('idle');
            holdQueuedSlot(reason);
            publishRun();
          }
          return { kind: 'held', message: reason, review: true };
        }
        if (admitted === run && !disposed && !leaving) {
          admitted = null;
          setPhase('idle');
          holdQueuedSlot(msg("modify.session.thePreviousChangeWasNotAccepted"));
          publishRun();
        }
        return rejectedSwitch(failure.error || msg("modify.session.theAgentCouldNotAcceptThis"));
      }
      // A lost answer, unmarked 5xx/4xx or unknown disposition is uncertain.
      // Keep the draft and queue held, ask the existing ticket what the live
      // stream knows, and never dispatch a second prompt automatically.
      rememberUncertainSubmission(entry, run);
      if (slot && !slot.held) holdQueuedSlot(HELD_STATUS);
      const refreshed = await refreshSubmissionStatus(run);
      if (run.pausedAccepted) {
        markAccepted();
        return { kind: 'accepted' };
      }
      const reconciled = reconciledSubmissionResult(run);
      if (reconciled) return reconciled;
      if (!currentSessionStream(sentSession, sentStream)) {
        return rejectedSwitch(PAGE_CLOSING);
      }
      if (slotWaitsForRun(entry, run) && !slot.held) holdQueuedSlot(HELD_STATUS);
      if (refreshed?.processLost) {
        const durable = refreshed.durable === true;
        dropSession(msg("modify.session.thisAgentSessionEndedYourNext"), {
          submissionId: entry.submissionId, durable
        });
        return durable ? { kind: 'accepted' }
          : { kind: 'held', message: UNCERTAIN_STATUS, review: true };
      }
      const resolved = refreshed?.status ?? null;
      if (resolved === 'refused') {
        resetSubmissionIntent(entry);
        if (admitted === run) {
          admitted = null;
          setPhase('idle');
          holdQueuedSlot(msg("modify.session.thePreviousChangeWasNotAccepted"));
          publishRun();
        }
        return rejectedSwitch(msg("modify.session.thePreviousChangeWasNotAccepted"));
      }
      if (isAdmittedSubmissionStatus(resolved)) {
        run.complete = false;
        if (!run.finished) run.outcome = 'unknown';
        markAccepted();
        if (isTerminalSubmissionStatus(resolved) && admitted === run && !run.finished) {
          applySubmissionTicket(run, { id: entry.submissionId, status: resolved });
        }
        return { kind: 'accepted' };
      }
      if (run.submissionPositive) {
        // The strongest receipt may have arrived by reconnect, echo or
        // settlement while this older ticket was waiting; a later failure or
        // timeout must not downgrade it or close a mounted question.
        markAccepted();
        return { kind: 'accepted' };
      }
      run.complete = false;
      run.outcome = 'unknown';
      uncertainNoticedId = entry.submissionId;
      uncertainNotice = transcript.addNotice(UNCERTAIN_STATUS);
      if (admitted === run) {
        finishRun(run);
      } else if (slotWaitsForRun(entry, run) && !slot.held) {
        holdQueuedSlot(UNCERTAIN_STATUS);
      }
      return { kind: 'held', message: UNCERTAIN_STATUS };
    }
    if (response?.ok) {
      rememberSession(run.sessionId);
      // SSE can settle or open a question before the prompt response arrives.
      if (admitted === run && phase === 'sending') setPhase('working');
      return { kind: 'accepted' };
    }
    if (admitted !== run) {
      if (ordinaryRefusal) {
        return rejectedSwitch(failure.error || msg("modify.session.theAgentCouldNotAcceptThis"));
      }
      return { kind: 'held', message: UNCERTAIN_STATUS };
    }
    if (uncertain) {
      // Never retried automatically: the request may have landed, and the
      // stream may yet deliver its turn.
      admitted = null;
      run.complete = false;
      run.outcome = 'unknown';
      uncertainNoticedId = entry.submissionId;
      uncertainNotice = transcript.addNotice(UNCERTAIN_STATUS);
      holdQueuedSlot(UNCERTAIN_STATUS);
      finishRun(run);
      return { kind: 'held', message: UNCERTAIN_STATUS };
    }
    if (failure.code === 'privacy_changed' && admitted === run && !disposed && !leaving) {
      // The conversation is held to something the toggle did not show when the
      // person sent this: show what it is, and keep the request.
      reportPrivacy(failure);
      return holdUnsent(msg("modify.session.privacyChangeHeldThisMessage"));
    }
    if (admitted === run && !disposed && !leaving) {
      admitted = null;
      setPhase('idle');
      holdQueuedSlot(msg("modify.session.thePreviousChangeWasNotAccepted"));
      publishRun();
    }
    return rejectedSwitch(failure.error || msg("modify.session.theAgentCouldNotAcceptThis"));
  }

  // A request that did not leave goes back to wait, saying why.
  function holdUnsent(reason) {
    admitted = null;
    setPhase('idle');
    holdQueuedSlot(reason);
    publishRun();
    return rejectedSwitch(reason);
  }

  // The toggle's press. It changes this page's conversation, which starts one
  // first if there is none, as sending would; a watching page changes the
  // conversation it watches, since privacy only ever protects. The answer, and
  // the event every watching page hears, carry what the server now holds the
  // conversation to. If the change did not land, the toggle keeps showing what
  // it showed and the conversation says so.
  //
  // `privacyWrite` is the change on its way, published before anything is
  // awaited, so a prompt that leaves after the press — even one whose startup
  // began first — waits for it to settle.
  //
  // A press belongs to the conversation it was made in, or, made with none, to
  // the one it starts. Moving to another conversation, or to none, starts the
  // toggle over (`startPrivacyOver`): the press is forgotten, nothing waits for
  // it, and a press still waiting for its startup is not made at all.
  let privacyWrite = Promise.resolve();
  let privacyEpoch = 0;
  function setPrivate(enabled) {
    if (disposed) return Promise.resolve();
    privacyWrite = changePrivacy(enabled, privacyEpoch);
    return privacyWrite;
  }

  function startPrivacyOver(value, at) {
    privacyEpoch++;
    privacyWrite = Promise.resolve();
    privacy?.adopt(value, at);
  }

  async function changePrivacy(enabled, epoch) {
    if (!sessionId && !(await openSession())) {
      if (!disposed && epoch === privacyEpoch) transcript.addNotice(privacyNotChanged(enabled));
      return;
    }
    if (disposed || epoch !== privacyEpoch) return;
    const id = sessionId;
    const stream = streamId;
    // From the moment the change is asked for it may land, whatever becomes of
    // the answer, so the conversation is in use like one that has had a
    // prompt: the address names it, and a reload comes back to it rather than
    // closing it and the choice with it.
    if (!observing) rememberSession(id);
    const current = () => epoch === privacyEpoch && currentSessionStream(id, stream);
    let { answer, refused } = await askPrivacy(id, stream,
      { method: 'PUT', body: JSON.stringify({ private_state: enabled }) });
    // No answer at all: the change may have landed even so. Ask what holds
    // rather than say it failed.
    if (!answer && !refused && current()) ({ answer } = await askPrivacy(id, stream, { method: 'GET' }));
    if (!current()) return;
    if (answer) privacy?.settle(answer.private_state, answer.privacy_revision);
    // Whatever this request's fate, the toggle may already show the change:
    // from the answer, the stream, or another tab's press. In doubt it shows
    // neither, and a refusal leaves the earlier change as unknown as it was.
    if (!privacy?.doubted && privacy?.enabled === enabled) return;
    if ((answer || refused) && !privacy?.doubted) {
      transcript.addNotice(privacyNotChanged(enabled));
      return;
    }
    privacy?.doubt();
    transcript.addNotice(msg("modify.session.privacyUnconfirmed"));
  }

  // What a start, a ticket, a refused prompt or the stream says the
  // conversation is held to. While a change's outcome is in doubt it may
  // predate that change, so it only shows the server can be reached: ask again.
  function reportPrivacy({ private_state: value, privacy_revision: at }, prepared) {
    if (privacy?.show(value, at, prepared) === false) void resolvePrivacyDoubt();
  }

  function reportPreparation(started) {
    reportPrivacy(started, { id: started.stream_id || started.id, period: started.preview_period });
  }

  // A press made while this asks leaves the question behind, and its own
  // answer decides.
  async function resolvePrivacyDoubt() {
    if (!sessionId) return;
    const write = privacyWrite;
    const session = sessionId;
    const stream = streamId;
    const { answer } = await askPrivacy(session, stream, { method: 'GET' });
    if (answer && currentSessionStream(session, stream) && privacyWrite === write) {
      privacy.settle(answer.private_state, answer.privacy_revision);
    }
  }

  // One request about this conversation's privacy. It names the process as
  // well as the conversation: a continued conversation keeps its id, and
  // neither a change nor its answer may cross to the process that replaced
  // this one. One that takes too long is given up, so messages waiting on it
  // are not held. `answer` is what the server reports; `refused` is the
  // server's definite no. Neither means the outcome is unknown: no response,
  // or a 5xx, which a proxy may send after the change was made.
  const privacyRequests = new Set();
  async function askPrivacy(id, stream, options) {
    const controller = new AbortController();
    const request = { controller, timeout: setTimeout(() => controller.abort(), PRIVACY_CHANGE_TIMEOUT_MS) };
    privacyRequests.add(request);
    try {
      const response = await apiFetch(sessionPath(id) + '/privacy?' + new URLSearchParams({ stream_id: stream || '' }),
        { ...options, signal: controller.signal });
      if (!response.ok) return response.status >= 500 ? {} : { refused: true };
      const answer = await response.json();
      return typeof answer?.private_state === 'boolean' ? { answer } : {};
    } catch {
      return {};
    } finally {
      clearTimeout(request.timeout);
      privacyRequests.delete(request);
    }
  }

  function privacyNotChanged(enabled) {
    return enabled ? msg("modify.session.privateNotApplied") : msg("modify.session.privateOffNotApplied");
  }

  function reportStartFailure(error) {
    startupFailure = error?.message || startupFailure;
    keyRefused = error?.status === 412;
    // A retry that is refused for the key again moves the line, not adds one.
    if (keyRefused) dropKeyRefusal();
    const line = transcript.addError(startupFailure);
    if (keyRefused) keyRefusal = line;
    return startupFailure;
  }

  // Every session request goes through here, because its answer is also the
  // latest news about the key: the server refuses for want of one with 412
  // before it does anything else.
  async function requestSession(body) {
    const response = await apiFetch('/api/agent/sessions', { method: 'POST', body: JSON.stringify(body) });
    if (response.status === 412) setKeyNeeded(true);
    else if (response.ok) setKeyNeeded(false);
    return response;
  }

  // The notice and the conversation's Settings link say the same thing, and
  // only for as long as it is true (Exh-z0gc).
  let keyNews = 0;
  function setKeyNeeded(needed) {
    keyNews++;
    if (disposed) return;
    if (ui.keyNeeded) ui.keyNeeded.hidden = !needed;
    if (ui.workspace) ui.workspace.hidden = !needed;
    if (!needed) {
      dropKeyRefusal();
      onKeyFound?.();
    }
  }

  function dropKeyRefusal() {
    if (keyRefusal) transcript.remove(keyRefusal);
    keyRefusal = null;
  }

  // A key can be saved in another tab, or before Back restores this page.
  // Asking starts no session and sends nothing.
  async function recheckKey() {
    if (disposed || ui.keyNeeded?.hidden !== false) return;
    const asked = keyNews;
    try {
      const response = await apiFetch('/api/agent/key');
      const configured = response.ok && (await response.json()).configured;
      // A session request answered meanwhile knows better.
      if (configured && asked === keyNews) setKeyNeeded(false);
    } catch {
      // Still unknown, so the notice stays.
    }
  }

  // A press and a send can both need the conversation at once; they
  // share one startup rather than each adopting the same session.
  let opening = null;
  function openSession() {
    if (sessionId) return Promise.resolve(true);
    opening ||= claimSession().finally(() => { opening = null; });
    return opening;
  }

  async function claimSession() {
    try {
      const started = await preparation.claim();
      if (!started) return false;      // discarded while the startup was pending
      if (admissionRefusal()) {
        preparation.discard();
        return false;
      }
      preparation.release();
      adoptSession(started);
      return true;
    } catch (error) {
      if (!disposed && !leaving) reportStartFailure(error);
      return false;
    }
  }

  // --- Run completion -------------------------------------------------------

  function finishRun(run) {
    if (!run || run.finished) return;
    run.finished = true;
    if (admitted === run) admitted = null;
    const outcome = run.outcome || (run.stopRequested ? 'stopped' : run.failure ? 'failed' : 'done');
    run.outcome = outcome;
    const complete = run.complete && run.echoMatched && !run.external;
    const result = {
      draftId: run.draftId,
      sessionId: run.sessionId,
      startSeq: run.startSeq,
      artifactSaved: run.artifactSaved,
      widgetSaved: run.widgetSaved,
      homeWidgetSaved: run.homeWidgetSaved,
      stateChanged: run.stateChanged,
      permissionSaved: !!run.permissionSaved,
      themeSaved: run.themeSaved,
      outcome,
      complete,
      anchor: run.anchor || transcript.anchor()
    };
    // The server cancels a settled turn's questions. An attached run only
    // clears the questions attributed to its own submission; an ordinary run
    // only clears unowned questions, so foreign questions keep their cards and
    // missing ownership is never assumed to be this run's (Exh-b81t).
    if (run.submissionId) {
      for (const [id, info] of [...pendingQuestions]) {
        if (info.submissionId !== run.submissionId) continue;
        pendingQuestions.delete(id);
        stopQuestionPoll(id);
      }
    } else {
      for (const [id, info] of [...pendingQuestions]) {
        if (info.submissionId) continue;
        pendingQuestions.delete(id);
        stopQuestionPoll(id);
      }
    }
    // Only a settle this page can prove was its own, clean turn may advance the
    // queued change. A failure, a Stop, an incomplete stream or somebody else's
    // prompt holds it until the person says to send it (design §2).
    if (slot && !slot.held && (outcome !== 'done' || !complete)) {
      fillSlot(slot, { held: true, reason: heldReason(outcome, complete) });
    }
    if (run.submissionId && pendingQuestions.size) setPhase('asking');
    else setPhase('idle');
    publishRun();
    Promise.resolve()
      .then(() => (!disposed && !leaving ? onFinished?.(result) : undefined))
      .catch(() => {})
      .then(() => maybeAutoAdmit())
      .catch(() => {});
  }

  function heldReason(outcome, complete) {
    if (outcome === 'stopped') return msg("modify.session.youStoppedThisChange");
    if (outcome === 'failed' || outcome === 'unknown') return msg("modify.session.thePreviousChangeDidNotFinish");
    if (!complete) return msg("modify.session.thePreviousChangeCouldNotBe");
    return HELD_STATUS;
  }

  async function maybeAutoAdmit() {
    if (disposed || leaving || !slot || slot.held || admitted || phase !== 'idle' || admission) return;
    const refusal = admissionRefusal();
    if (refusal) {
      holdQueuedSlot(refusal);
      return;
    }
    await admitSlot(slot);
  }

  // --- The conversation stream ---------------------------------------------

  let eventSource = null;
  let retryMs = EVENTS_RETRY_MS;
  let retryTimer = null;
  let ticketController = null;
  // The replay cursor (Exh-j8wc): which process the stream belongs to, the last
  // retained event this page applied, and the transcript prefix it installed
  // and has not yet seen confirmed. A reconnect asks for what came after the
  // cursor, so nothing already on screen is drawn twice.
  let streamId = null;
  let lastSequence = 0;
  let interactionSnapshotSequence = 0;
  let attachmentRows = null;
  let suspended = false;         // in the back-forward cache: the session is kept

  function beginStream(started) {
    streamId = started?.stream_id ?? null;
    lastSequence = Number(started?.transcript_since) || 0;
    interactionSnapshotSequence = 0;
    attachmentRows = null;
  }

  function streamQuery() {
    const query = new URLSearchParams({ since: String(lastSequence) });
    if (streamId) query.set('stream_id', streamId);
    if (attachmentRows !== null) query.set('attach', '1');
    return '?' + query;
  }

  function closeEvents() {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    if (ticketController) { ticketController.cancel(); ticketController = null; }
    if (eventSource) { eventSource.close(); eventSource = null; }
  }

  function connectEvents(ticket) {
    const watching = sessionId;
    if (suspended) return;
    const source = apiEventSource(sessionPath(watching) + '/events' + streamQuery(), ticket);
    eventSource = source;
    // The role is not part of the stream's identity: a watched conversation
    // that becomes this page's own (after its turn settles, or a reload's)
    // keeps reading the same stream. Every change of conversation closes it.
    const current = () => eventSource === source && sessionId === watching;
    source.onopen = () => {
      if (!current()) return;
      retryMs = EVENTS_RETRY_MS;
      observerRetries = 0;
      gapReported = false;
    };
    const receive = (event) => {
      if (!current()) return;
      const attachment = event.type === 'jigsmith_attachment';
      let payload;
      try { payload = JSON.parse(event.data); } catch { return; }
      // Once an event has been applied the prefix is confirmed; a later stream
      // cannot replace rows the page may have built on.
      if (attachment && attachmentRows === null) return;
      // What the conversation is held to is ordered by its own revision, not
      // the cursor: the line that opens every stream carries no id.
      if (payload?.type === 'jigsmith_privacy') {
        reportPrivacy(payload);
        if (!event.lastEventId) return;
      }
      if (payload?.type === 'jigsmith_message') {
        // A coalesced Markdown snapshot carries no id of its own: it updates an
        // open block without advancing the cursor.
        if (transcript.assistantOpen()) handleEvent(payload);
        return;
      }
      const sequence = Number(event.lastEventId);
      if (sequence > 0) {
        if (sequence <= lastSequence) return;
        lastSequence = sequence;
      }
      if (attachment) {
        // Retention passed the prefix's cursor between the ticket and this
        // stream: the server's settled rows replace the ones installed.
        if (typeof payload === 'string') {
          transcript.replaceRows(attachmentRows, payload);
          announceThemeMarkup(payload);
        }
        attachmentRows = null;
        // Replacement can skip the settle newer than the ticket's state. Read
        // a fresh state before making this conversation writable.
        if (observing && sequence > observedThrough) reconnectEvents({ quiet: true });
        else completeObservedReplay();
        return;
      }
      if (sequence > 0) attachmentRows = null;
      handleEvent(payload, sequence);
      completeObservedReplay();
    };
    source.onmessage = receive;
    if (attachmentRows !== null) source.addEventListener?.('jigsmith_attachment', receive);
    source.onerror = () => { if (current()) reconnectEvents(); };
  }

  // A gap is both a fact about this run and a rule about what may follow it:
  // nothing this page does automatically, and no save or Undo attributable to
  // it (design §0.1 item 1, §5). The reconnect resumes after the cursor
  // (Exh-j8wc), so what this page already read about the turn — its echo
  // included — stands, and only what came after is replayed.
  function noteStreamGap() {
    const run = admitted;
    if (run && !run.finished) run.complete = false;
    if (slot && !slot.held) fillSlot(slot, { held: true, reason: msg("modify.session.heldAfterDisconnect") });
    if (!gapReported) transcript.addNotice(msg("modify.session.lostTheConnectionToTheAgent"));
    gapReported = true;
    publishRun();
  }

  function reconnectEvents({ quiet = false } = {}) {
    if (suspended || !sessionId || retryTimer || disposed || leaving) return;
    if (observing) {
      observedSettled = false;
      observedIdlePending = false;
    }
    if (!quiet) noteStreamGap();
    closeEvents();
    // A watched run is over here once its stream stops coming back: this page
    // may not start it again, and must not delete it either.
    if (observing && ++observerRetries > OBSERVER_RECONNECT_LIMIT) {
      const ended = sessionId;
      endObservation(OBSERVER_LOST);
      reportObservationEnded(ended);
      return;
    }
    const wait = retryMs;
    retryMs = Math.min(retryMs * 2, EVENTS_RETRY_MAX_MS);
    retryTimer = setTimeout(async () => {
      retryTimer = null;
      if (!sessionId) return;
      const watching = sessionId;
      const watchingStream = streamId;
      const submissionId = liveSubmissionId();
      const request = boundedRequest(sessionPath(watching) + '/ticket' + ticketQuery(submissionId),
        { method: 'POST' }, { timeoutMs: TICKET_REFRESH_TIMEOUT_MS,
          readBody: response => !!response?.ok || response?.status === 409 || response?.status === 404 });
      ticketController = request;
      const { response, data } = await request.promise;
      if (ticketController !== request) return;
      ticketController = null;
      if (!currentSessionStream(watching, watchingStream)) return;
      if (!response || !response.ok) {
        // A matching paused waiter outlives its reaped process. Keep the
        // conversation (and any attached submission id) so the answer can
        // resume it, instead of treating the 404 as process loss. An uncertain
        // submission is recovered before ownership is checked.
        if (data?.code === 'question_paused' && data.stream_id === streamId && data.request_id) {
          const owner = pausedWaiterOwner(data);
          if (owner) {
            if (pauseQuestion(data.request_id) || owner.paused === data.request_id) return;
            if (!owner.finished) {
              await restorePausedWaiter(data, watching);
              return;
            }
          }
        }
        if (response?.status === 409 && data?.process_lost === true) {
          dropSession(msg("modify.session.thisAgentSessionEndedYourNext"), {
            submissionId, durable: data.durable === true
          });
          return;
        }
        // 404 means the session is gone (closed or reaped), and 409 that the
        // native app now runs the conversation (Exh-uf6a): either way it is
        // no longer this page's, so stop retrying.
        if (response && (response.status === 404 || response.status === 409)) {
          handleEvent({ type: 'jigsmith_session_closed' });
          return;
        }
        reconnectEvents();
        return;
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)
          || typeof data.sse_ticket !== 'string' || !data.sse_ticket) {
        reconnectEvents();
        return;
      }
      if (admitted?.submissionId && data.submission?.id === admitted.submissionId) {
        applySubmissionTicket(admitted, data.submission, data.stream_sequence);
      } else if (data.submission?.id && data.submission.id === uncertainSubmission?.id) {
        const recovered = recoverUncertainRun(memo => memo.id === data.submission.id
          && isAdmittedSubmissionStatus(String(data.submission.status || '').toLowerCase()));
        if (recovered) applySubmissionTicket(recovered, data.submission, data.stream_sequence);
        else applyPendingInteractions(data.submission, data.stream_sequence);
      }
      reportAttachments(data);
      reportPrivacy(data);
      if (observing) readObservedSnapshot(data);
      connectEvents(data.sse_ticket);
      completeObservedReplay();
    }, wait);
  }

  // A pending question belongs after the conversation that led to it. After an
  // observer's reset the replay rebuilds that conversation below the surviving
  // card (the questions module's, kept with any half-written answer), so each
  // replayed event moves the card back to the end.
  function keepQuestionsLast() {
    const list = find('messages');
    const cards = Array.from(list?.querySelectorAll?.('.agent-questions[data-pending="true"]') || []);
    for (const card of cards) {
      if (card.parentNode !== list || list.lastElementChild === card) continue;
      // Moving a node takes focus out of it; an answer being typed keeps its
      // focus and caret.
      const active = document.activeElement;
      const inside = active && card.contains?.(active);
      const start = inside ? active.selectionStart : null;
      const end = inside ? active.selectionEnd : null;
      list.appendChild(card);
      if (inside) {
        active.focus?.({ preventScroll: true });
        if (start != null) active.setSelectionRange?.(start, end);
      }
    }
  }

  // What an observer's transcript is before any of its stream has been read:
  // the settled rows the attachment carried, then what this page is doing.
  function announceThemeMarkup(html) {
    if (typeof html === 'string' && html.includes('data-theme-outcome="saved"')) {
      notifyPage('jigsmith:artifact-look-changed');
    }
  }

  function installObservedTranscript(attached, notice) {
    transcript.clear();
    const html = attached?.transcript_html || '';
    attachmentRows = transcript.installRows(html);
    announceThemeMarkup(html);
    transcript.addNotice(notice);
  }

  // The page's address names the conversation it is sending into, so a reload
  // can attach to the same running process instead of closing it (Exh-f6ok).
  // Only a conversation this page owns is recorded; watching one leaves the
  // address it arrived with.
  function rememberSession(id) {
    const location = window.location;
    if (!location?.href || typeof window.history?.replaceState !== 'function') return;
    let url;
    try { url = new URL(location.href); } catch { return; }
    if (id) {
      url.searchParams.delete('live');
      url.searchParams.delete('conversation');
      url.searchParams.set('saved_session', id);
    } else {
      url.searchParams.delete('saved_session');
    }
    if (url.href !== location.href) window.history.replaceState(window.history.state, '', url);
    remembered = id || null;
  }

  function adoptSession(started) {
    const previous = sessionId;
    sessionId = started.id;
    // A new conversation is the one a press made with none was for, so that
    // press carries on; one replacing another conversation starts over.
    if (previous) startPrivacyOver(started.private_state, started.privacy_revision);
    else reportPreparation(started);
    beginStream(started);
    reportAttachments(started, { reset: true });
    if (remembered && remembered !== sessionId) rememberSession(null);
    clearQuestions();
    if (previous) {
      transcript.clear();
      transcript.addNotice(msg("modify.session.thisIsANewConversationThe"));
    }
    document.dispatchEvent(new CustomEvent('jigsmith:agent-session-changed',
      { detail: { sessionId, previousSessionId: previous } }));
    connectEvents(started.sse_ticket);
    publishRun();
  }

  // Leaving the observer role, or never entering it: what a watched stream said
  // about its turn is not a fact about the next one.
  function leaveObservation() {
    observing = false;
    reloadedOwn = false;
    observedRunning = false;
    observedSettled = false;
    observedThrough = 0;
    observedIdlePending = false;
    observerRetries = 0;
    if (ui.savedConversation) ui.savedConversation.hidden = true;
  }

  function clearQuestions() {
    pendingQuestions.clear();
    for (const timer of questionPolls.values()) clearTimeout(timer);
    questionPolls.clear();
    savedThemes.clear();
  }

  // Watch a conversation this page did not start (Exh-xj41). Its transcript is
  // whatever the stream replays, which is why the retained backlog has to be
  // rich enough to rebuild a turn; nothing is created, prompted or deleted.
  //
  // A reload of this page's own conversation (Exh-f6ok) attaches the same way,
  // because the turn it left running is still the process's, but the session
  // stays this page's: once that turn has settled the page writes to it again.
  function adoptObserved(id, attached, { reloaded = false } = {}) {
    const previous = sessionId;
    const owned = previous && !observing;
    closeEvents();
    leaveObservation();
    sessionId = id;
    observing = true;
    reloadedOwn = reloaded;
    startPrivacyOver(attached.private_state, attached.privacy_revision);
    observerEnded = null;
    watchedEnded = null;
    clearQuestions();
    beginStream(attached);
    reportAttachments(attached, { reset: true });
    installObservedTranscript(attached, reloaded ? RELOADED_NOTICE : OBSERVING_NOTICE);
    if (reloaded) rememberSession(id);
    else if (remembered) rememberSession(null);
    document.dispatchEvent(new CustomEvent('jigsmith:agent-session-changed',
      { detail: { sessionId, previousSessionId: previous } }));
    releasePrevious(previous, owned);
    readObservedSnapshot(attached);
    renderControls();
    connectEvents(attached.sse_ticket);
    completeObservedReplay();
    publishRun();
  }

  // A reloaded page takes its conversation back once no turn of it is running:
  // its own Stop and Send return, and the session is closed with the page again.
  function reclaimReloaded() {
    if (!observing || !reloadedOwn || !observedSettled || switching || pendingQuestions.size || !eventSource) return false;
    leaveObservation();
    renderControls();
    publishRun();
    return true;
  }

  // Continue a kept conversation in the session the server has just resumed.
  // The transcript is seeded from the server-rendered messages History was
  // showing — the authenticated render of what was persisted — so they are
  // cloned rather than rebuilt, and the new turn appends to them.
  function adoptResumed(started, historyMessages) {
    const previous = sessionId;
    const owned = previous && !observing;
    closeEvents();
    leaveObservation();
    sessionId = started.id;
    startPrivacyOver(started.private_state, started.privacy_revision);
    beginStream(started);
    reportAttachments(started, { reset: true });
    clearQuestions();
    transcript.clear();
    // The process's own starting transcript is the boundary its replay begins
    // after (Exh-j8wc), so it is what the conversation shows; History's render
    // of the same messages is the fallback when the server sent none.
    if (typeof started.transcript_html === 'string' && started.transcript_html.trim()) {
      attachmentRows = transcript.installRows(started.transcript_html);
      announceThemeMarkup(started.transcript_html);
    } else {
      transcript.seed(historyMessages);
    }
    rememberSession(sessionId);
    document.dispatchEvent(new CustomEvent('jigsmith:agent-session-changed',
      { detail: { sessionId, previousSessionId: previous } }));
    releasePrevious(previous, owned);
    renderControls();
    if (started.paused_question) {
      restoreQuestion(started.paused_question);
      return;
    }
    connectEvents(started.sse_ticket);
    setPhase('idle');
    publishRun();
  }

  // One conversation in place of another: a startup this page began for a
  // conversation nobody sent into is no longer needed, and a session this page
  // owned is closed the way the page used to close its own chat when it moved on
  // (Exh-xj41). What this page was only *watching* is somebody else's, and the
  // candidate that was just adopted is the one being continued — neither is ever
  // deleted here.
  function releasePrevious(previous, owned) {
    preparation.discard();
    // A resume can hand back the session this page was already in, so the
    // adopted id itself is never closed.
    if (owned && previous && previous !== sessionId) closeSession(previous);
  }

  // Stop watching, keeping what the transcript has and offering the kept
  // conversation in its place. The session itself is untouched: it belongs to
  // whoever is running it.
  function endObservation(reason) {
    if (!observing || !sessionId) return;
    const ended = sessionId;
    watchedEnded = ended;
    closeEvents();
    if (remembered === ended) rememberSession(null);
    leaveObservation();
    sessionId = null;
    startPrivacyOver();
    // An ended observation takes the old stream's saved selections with it;
    // keep any remaining unsent draft files visible as unavailable.
    reportAttachments({}, { reset: true, lost: true });
    clearQuestions();
    document.dispatchEvent(new CustomEvent('jigsmith:agent-session-changed',
      { detail: { sessionId: null, previousSessionId: ended } }));
    if (reason) {
      // Nothing more can arrive here, but what was kept of the conversation
      // can still be read, and that is the way on.
      transcript.addNotice(reason);
      if (ui.savedConversation) ui.savedConversation.hidden = false;
    }
    refreshExternalChange();
    setPhase('idle');
    publishRun();
  }

  // Named once per watched conversation, whichever way it ended, so a shell that
  // opens the kept transcript in answer cannot be asked to open it twice. The
  // person's own View saved conversation press is the exception: it is a fresh
  // instruction, and it reaches the shell even after the stream already did.
  function reportObservationEnded(sessionIdToReport, forced = false) {
    const ended = sessionIdToReport || sessionId || watchedEnded;
    if (!ended) return;
    if (!forced && observerEnded === ended) return;
    observerEnded = ended;
    if (typeof onObserverEnded === 'function') onObserverEnded(ended);
  }

  // The saved transcript is the only evidence after a process is gone. The
  // existing ticket route answers with process_lost once it cannot mint a
  // ticket for this old stream; both identifiers are required.
  async function lookupLostSubmission(session, stream, submissionId) {
    if (!session || !submissionId) return null;
    const query = new URLSearchParams({
      stream_id: stream || '',
      since: String(lastSequence),
      submission_id: submissionId,
      artifact_id: artifact
    });
    const request = boundedRequest(sessionPath(session) + '/ticket?' + query,
      { method: 'POST' }, { timeoutMs: TICKET_REFRESH_TIMEOUT_MS,
        readBody: response => !!response?.ok || response?.status === 409 });
    const { response, data } = await request.promise;
    if (!currentSessionStream(session, stream)) return null;
    if (response?.status === 409 && data?.process_lost === true) {
      return { processLost: true, durable: data.durable === true };
    }
    if (response?.ok && data?.submission?.id === submissionId) return { ticket: data };
    return null;
  }

  function finishDropSession(reason, { submissionId = null, durable = false } = {}) {
    if (!sessionId) return;
    const ended = sessionId;
    const accepted = Boolean(submissionId) && durable === true;
    const unknown = Boolean(submissionId) && !accepted;
    closeEvents();
    sessionId = null;
    droppingSession = null;
    startPrivacyOver();
    // Resolve authoritative acceptance while the composer still has the
    // selection it compares against, then keep every remaining unsent saved
    // selection visible as unavailable across the involuntary reset. The
    // composer distinguishes an emptied accepted draft from a remaining draft.
    if (accepted) releaseAcceptedSubmission(submissionId);
    markLostDraftsUnavailable();
    reportAttachments({}, { reset: true, lost: true });
    // Keep any unresolved question card in the conversation for review, but
    // retire its live blocking state with the process that asked it.
    clearQuestions();
    const run = admitted;
    if (run) {
      if (accepted && run.submissionId === submissionId) {
        // The saved user entry proves durable acceptance, not a clean live
        // stream: the settled artifact is refreshed, but no Undo is promised.
        run.complete = false;
        run.outcome = 'done';
        run.submissionPositive = true;
        run.submissionStatus = strongerSubmissionStatus(run.submissionStatus, 'done');
      } else {
        // The turn may still have committed something; this page cannot know.
        run.complete = false;
        run.outcome ||= 'unknown';
      }
      finishRun(run);
    }
    if (accepted) refreshExternalChange();
    if (unknown && uncertainNoticedId !== submissionId) {
      uncertainNotice = transcript.addNotice(UNCERTAIN_STATUS);
    }
    if (unknown) uncertainNoticedId = submissionId;
    if (slot) {
      fillSlot(slot, {
        held: true,
        review: true,
        reason: slot.reason || (accepted ? heldReason('done', false) : UNCERTAIN_STATUS)
      });
    }
    if (remembered === ended) rememberSession(null);
    document.dispatchEvent(new CustomEvent('jigsmith:agent-session-changed',
      { detail: { sessionId: null, previousSessionId: ended } }));
    if (reason) transcript.addNotice(reason);
    setPhase('idle');
    publishRun();
  }

  function dropSession(reason, options = {}) {
    if (!sessionId) return;
    const ended = sessionId;
    if (droppingSession === ended) return;
    const target = options.submissionId !== undefined ? options.submissionId : liveSubmissionId();
    const endedStream = streamId;
    if (target && options.durable === undefined) {
      droppingSession = ended;
      closeEvents();
      void lookupLostSubmission(ended, endedStream, target).then(result => {
        if (droppingSession === ended) droppingSession = null;
        if (!currentSessionStream(ended, endedStream)) return;
        finishDropSession(reason, { submissionId: target, durable: result?.durable === true });
      }).catch(() => {
        if (droppingSession === ended) droppingSession = null;
        if (currentSessionStream(ended, endedStream)) {
          finishDropSession(reason, { submissionId: target, durable: false });
        }
      });
      return;
    }
    finishDropSession(reason, { ...options, submissionId: target });
  }

  function userEchoAttachmentState(ev) {
    if (ev?.type !== 'message_end' || ev?.message?.role !== 'user') return null;
    for (const source of [ev, ev.message]) {
      if (!source || typeof source !== 'object') continue;
      if (Array.isArray(source.attachments) || source.attachment_revision !== undefined) return source;
    }
    return null;
  }

  function handleEvent(ev, sequence = 0) {
    if (!sessionId) return;
    const recovered = recoverUncertainRun(memo => ev?.submission_id === memo.id && submissionAcceptanceEvent(ev));
    if (recovered && ev.type !== 'agent_settled'
        && !(ev.type === 'jigsmith_interaction' && ev.pending)) setPhase('working');
    const echoAttachments = ev?.type === 'jigsmith_attachments' ? ev : userEchoAttachmentState(ev);
    if (echoAttachments) reportAttachments(echoAttachments);
    if (admitted && admitted.submissionId && ev?.submission_id === admitted.submissionId
        && submissionAcceptanceEvent(ev)) {
      recordSubmissionReceipt(admitted, 'accepted');
    }
    if (ev.type === 'jigsmith_question_paused' && pauseQuestion(ev.requestId)) return;
    const echo = ev.type === 'message_end' && ev.message?.role === 'user' ? messageTextOf(ev.message) : null;
    const userText = echo === null ? undefined : matchEcho(echo, ev);
    document.dispatchEvent(new CustomEvent('jigsmith:agent-event', { detail: { sessionId, event: ev } }));
    transcript.renderEvent(ev, { userText });
    if (observing) keepQuestionsLast();
    bookkeep(ev, observing && sequence > 0 && sequence <= observedThrough);
    if (admitted && !admitted.finished) admitted.anchor = transcript.anchor() || admitted.anchor;
  }

  // Acceptance evidence is the accepted echo and the events the server stamps
  // only after admitting the prompt. An attributed reference failure is an
  // error report, not an admission.
  function submissionAcceptanceEvent(ev) {
    if (!ev || typeof ev !== 'object') return false;
    if (ev.type === 'message_end') return ev.message?.role === 'user';
    return SUBMISSION_ACCEPTANCE_EVENTS.has(ev.type);
  }

  // Only events the server stamped with this run's submission id belong to an
  // attached send. An ordinary run has no id, so any stamped event is another
  // tab's attached turn, never this one.
  function eventMatchesRun(ev, run = admitted) {
    if (!run) return false;
    if (!run.submissionId) return !ev?.submission_id;
    return ev?.submission_id === run.submissionId;
  }

  // The server echoes the prompt this page sent. Anything else that reaches the
  // conversation while a turn is in flight is somebody's external work, and
  // makes this run unfit for automatic sending or Undo (design §4, §5). After a
  // gap the replay re-delivers earlier turns' prompts too, so an unmatched
  // prompt there is not evidence of anything and is left unattributed.
  function matchEcho(text, ev) {
    const run = admitted;
    if (!run || run.finished) return undefined;
    if (run.submissionId) {
      if (ev?.submission_id !== run.submissionId) {
        if (run.complete) noteExternalWork();
        return undefined;
      }
      if (run.echoMatched) return undefined;
      if (!carriesSubmittedPrompt(text, run.request.message)) {
        if (run.complete) noteExternalWork();
        return undefined;
      }
      run.echoMatched = true;
      return run.display;
    }
    if (ev?.submission_id) {
      if (run.complete) noteExternalWork();
      return undefined;
    }
    if (run.echoMatched) { noteExternalWork(); return undefined; }
    if (!carriesSubmittedPrompt(text, run.request.message)) {
      if (run.complete) noteExternalWork();
      return undefined;
    }
    run.echoMatched = true;
    return run.display;
  }

  function noteExternalWork() {
    const run = admitted;
    if (!run || run.external) return;
    run.external = true;
    run.complete = false;
    if (slot && !slot.held) fillSlot(slot, { held: true, reason: msg("modify.session.anotherRequestReachedThisConversation") });
    transcript.addNotice(msg("modify.session.anotherRequestReachedThisConversationThis"));
  }

  // Watching a live conversation in another tab never volunteers that
  // tab's preview. Check again after the cross-frame round trip, when the
  // person could have stopped the turn or changed their privacy choice.
  async function answerDiagnostics(event) {
    const run = admitted;
    const stream = streamId;
    const since = privacy?.diagnosticsSince?.(event.privacy_revision);
    const current = () => !disposed && !leaving && !suspended && !observing && stream && stream === streamId &&
      run?.echoMatched && admitted === run && run.sessionId === sessionId && !run.finished && !run.external &&
      !run.stopRequested && !run.gapped && eventMatchesRun(event, run) &&
      since === privacy.diagnosticsSince(event.privacy_revision);
    if (since == null || !readDiagnostics || !current()) return;
    try {
      // Two tabs can submit identical text. An echo may arrive before the
      // losing tab gets its busy response. Only the accepted page can reply.
      if (!(await run.submission)?.ok || !current()) return;
      const result = await readDiagnostics(since);
      if (!result || !current()) return;
      await apiFetch(sessionPath() + '/diagnostics?' + new URLSearchParams({ stream_id: stream }), {
        method: 'POST', headers: { 'X-Jigsmith-State-Channel': result.channel },
        body: JSON.stringify({ request_id: event.request_id, preview: result.preview })
      });
    } catch {
      // The server bounds the wait and reports unavailable. Never retry a
      // read against another document.
    }
  }

  function bookkeep(ev, historical) {
    switch (ev.type) {
      case 'tool_execution_end': {
        const result = ev.result?.details;
        if (admitted?.echoMatched && !ev.isError && result?.jigsmith === 'questions_answered' &&
            !result.blocked && !result.expired && Array.isArray(result.questions)) {
          (admitted.exchanges ||= new Map()).set(ev.toolCallId, questionExchange(result.questions, result));
        }
        break;
      }
      case 'jigsmith_diagnostics_requested':
        void answerDiagnostics(ev);
        break;
      case 'agent_start':
        if (admitted && !admitted.finished) {
          if (eventMatchesRun(ev, admitted)) setPhase('working');
        }
        // A replayed start is how an observer learns the run is still going.
        else if (observing && !historical) { observedRunning = true; observedSettled = false; setPhase('working'); }
        break;
      case 'agent_end': {
        if (!admitted || admitted.finished || ev.willRetry) break;
        if (ev?.submission_id && !eventMatchesRun(ev, admitted)) break;
        // Failed messages may be retried automatically; only the last one counts.
        const message = ev.messages?.findLast?.(item => item.role === 'assistant');
        if (message?.stopReason === 'error') admitted.failure = true;
        break;
      }
      case 'jigsmith_stream_gap':
        // Retention dropped events this page never read. The block being
        // streamed may come back whole in what follows, and the run cannot be
        // vouched for: its echo may be among what was lost (design §0.1 item 1).
        transcript.dropOpenAssistant();
        transcript.addNotice(msg("modify.session.someEarlierLiveUpdatesAreNo"));
        if (admitted && !admitted.finished) { admitted.complete = false; admitted.gapped = true; }
        // What was lost may include a turn's start. A watching page assumes one
        // is running until a settle says otherwise, so a reload never sends
        // into it.
        if (observing && !historical) {
          observedRunning = true;
          observedSettled = false;
          setPhase('working');
        }
        break;
      case 'agent_settled':
        // A settle closes this run only when it belongs to it: our own turn, or
        // the foreign turn this page saw. The cursor means nothing earlier is
        // replayed, but a turn whose echo was lost to retention still settles
        // here (design §0.1 item 1). An attached run requires the server's
        // submission stamp, so a foreign settlement cannot close it.
        if (admitted) {
          if (admitted.submissionId) {
            if (ev.submission_id === admitted.submissionId) finishRun(admitted);
          } else if (eventMatchesRun(ev)
              && (admitted.echoMatched || admitted.external || admitted.gapped)) {
            finishRun(admitted);
          }
        } else if (observing && !historical) {
          noteObservedSettle();
        }
        break;
      case 'jigsmith_interaction': {
        const mine = eventMatchesRun(ev);
        if (admitted?.echoMatched && mine && ev.kind === 'permission' && ev.decisionCommitted &&
            !ev.pending && ev.state !== 'cancelled') admitted.permissionSaved = true;
        handleInteraction(ev);
        // Let the interaction settle and the shell restore its prior surface
        // before the refresh policy decides whether automatic loading is
        // allowed (Use mode must wait for a deliberate Load update).
        if (ev.kind === 'theme' && (ev.state === 'completed' || ev.deliveryPending === true || ev.committed === true)) {
          if (admitted?.echoMatched && mine) admitted.themeSaved = true;
          announceSavedTheme(ev.requestId);
        }
        break;
      }
      case 'jigsmith_artifact_saved': {
        const mine = eventMatchesRun(ev);
        if (ev.artifactId === artifact) {
          notifyPage('jigsmith:artifact-saved');
        }
        if (admitted?.echoMatched && mine && ev.artifactId === artifact) admitted.artifactSaved = true;
        break;
      }
      case 'jigsmith_widget_saved':
        if (admitted?.echoMatched && eventMatchesRun(ev) && (!ev.artifactId || ev.artifactId === artifact)) admitted.widgetSaved = true;
        break;
      case 'jigsmith_home_widget_saved':
        if (ev.artifactId === artifact) {
          notifyPage('jigsmith:home-widget-saved');
          if (admitted?.echoMatched && eventMatchesRun(ev)) admitted.homeWidgetSaved = true;
        }
        break;
      case 'jigsmith_state_changed':
        if (admitted?.echoMatched && eventMatchesRun(ev) && (!ev.artifactId || ev.artifactId === artifact)) admitted.stateChanged = true;
        break;
      case 'jigsmith_connection_requested':
        if (ev.artifactId === artifact) {
          if (!historical) revealRequest = ev.requestId;
          notifyPage('jigsmith:connection-requested');
        }
        break;
      case 'jigsmith_spend_cap':
      case 'extension_error':
        if (admitted && (!ev?.submission_id || eventMatchesRun(ev, admitted))) admitted.failure = true;
        break;
      case 'jigsmith_session_closed':
        if (observing) {
          const watched = sessionId;
          endObservation(msg("modify.session.thisConversationEndedWhatWasKept"));
          reportObservationEnded(watched);
        } else {
          dropSession(msg("modify.session.thisAgentSessionEndedYourNext"));
        }
        break;
    }
  }

  function readObservedSnapshot(data) {
    if (typeof data.running !== 'boolean') return;
    observedThrough = Math.max(lastSequence, Number(data.stream_sequence) || 0);
    observedRunning = data.running;
    observedSettled = false;
    observedIdlePending = !data.running;
    if (observedRunning) settleQuestionPhase();
  }

  function completeObservedReplay() {
    if (!observing || !observedIdlePending || lastSequence < observedThrough) return;
    observedIdlePending = false;
    markObservedIdle();
  }

  function refreshExternalChange() {
    if (!disposed && !leaving && !suspended) onExternalChange?.();
  }

  // A settle or idle snapshot is a chance to check the head even if retention
  // discarded the save. The outcome service compares against its frame baseline.
  function markObservedIdle() {
    observedRunning = false;
    observedSettled = true;
    settleQuestionPhase();
    refreshExternalChange();
  }

  function noteObservedSettle() {
    markObservedIdle();
    reclaimReloaded();
  }

  // --- Questions and other interactions ------------------------------------

  // Every typed interaction the agent waits on (questions, a private API
  // connector approval) is the run's asking phase; agent-interactions.js mounts
  // its card. Only a question can be answered from the reply box: free text is
  // never an approval (Exh-leka, #317).
  function handleInteraction(ev) {
    const requestId = ev.requestId;
    if (!requestId) return;
    if (!ev.pending || ev.blocking === false) {
      pendingQuestions.delete(requestId);
      stopQuestionPoll(requestId);
      settleQuestionPhase();
      return;
    }
    const submissionId = typeof ev.submission_id === 'string' && ev.submission_id ? ev.submission_id : null;
    pendingQuestions.set(requestId, { kind: ev.kind || 'questions', submissionId });
    const foreign = Boolean(admitted && (admitted.submissionId
      ? submissionId !== admitted.submissionId : submissionId));
    if ((admitted || observing) && !foreign) setPhase('asking');
    publishRun();
    watchQuestionMount(requestId);
  }

  function pendingQuestionForRun() {
    if (!admitted) return pendingQuestions.size > 0;
    for (const info of pendingQuestions.values()) {
      if (admitted.submissionId) {
        if (info.submissionId === admitted.submissionId) return true;
      } else if (!info.submissionId) {
        return true;
      }
    }
    return false;
  }

  // After a question settles the run is whatever it was: a turn in flight, an
  // observed turn still going, or nothing. An attached run ignores a foreign
  // question when deciding its own phase.
  function settleQuestionPhase() {
    if (pendingQuestionForRun()) setPhase('asking');
    else if (admitted || (observing && observedRunning)) setPhase('working');
    else setPhase('idle');
    publishRun();
  }

  function stopQuestionPoll(requestId) {
    const timer = questionPolls.get(requestId);
    if (timer) clearTimeout(timer);
    questionPolls.delete(requestId);
  }

  // onQuestionReady comes after the form is actually in the page, because A
  // decides both focus and the surface it forces. The retry control is the
  // target when the form could not be loaded.
  function watchQuestionMount(requestId) {
    const watching = sessionId;
    const deadline = Date.now() + QUESTION_MOUNT_TIMEOUT_MS;
    const poll = () => {
      questionPolls.delete(requestId);
      if (disposed || leaving || sessionId !== watching || !pendingQuestions.has(requestId)) return;
      const card = document.getElementById('agent-interaction-' + requestId);
      if (card?.querySelector?.('form')) {
        onQuestionReady?.({ sessionId: watching, requestId,
          focusTarget: '#agent-interaction-' + requestId + (card.querySelector?.('legend') ? ' legend' : '') });
        return;
      }
      const loadError = document.getElementById('interaction-load-error');
      const retry = document.getElementById('interaction-retry');
      if (retry && loadError && !loadError.hidden) {
        onQuestionReady?.({ sessionId: watching, requestId, focusTarget: '#interaction-retry' });
        return;
      }
      if (Date.now() >= deadline) return;
      questionPolls.set(requestId, setTimeout(poll, QUESTION_POLL_MS));
    };
    questionPolls.set(requestId, setTimeout(poll, 0));
  }

  // Use only completed replies the tool reported after screening. The
  // question may have come from another tab, or its POST response been lost.
  function questionExchange(questions, response) {
    const prompt = item => msg('agentQuestions.question', { question: item.question });
    if (response.message || !response.answers?.length) {
      return [...questions.map(prompt), response.message || msg('agentQuestions.skipped')].join('\n');
    }
    return response.answers.map(answer => {
      const question = questions.find(item => item.id === answer.id);
      if (!question) return '';
      const choices = (answer.selected || []).map(label => {
        const option = question.options?.find(item => item.label === label);
        return [label, option?.description].filter(Boolean).join('\n');
      });
      return [prompt(question), ...choices, answer.text].filter(Boolean).join('\n');
    }).join('\n\n');
  }

  function mountQuestionCard(id, html, submissionId) {
    const messages = find('messages');
    window.htmx.swap({ sourceElement: messages, target: messages, text: html, swap: 'beforeend settle:0' });
    handleInteraction({ requestId: id, kind: 'questions', pending: true,
      ...(submissionId ? { submission_id: submissionId } : {}) });
  }

  function mergePriorExchanges(run, previous) {
    if (!Array.isArray(previous) || !previous.length) return;
    const merged = new Map();
    for (const reply of previous) {
      if (!reply || typeof reply !== 'object' || !reply.toolCallId) continue;
      merged.set(reply.toolCallId, questionExchange(reply.questions || [], reply));
    }
    for (const [id, exchange] of run.exchanges || []) {
      if (!merged.has(id)) merged.set(id, exchange);
    }
    run.exchanges = merged;
  }

  function restoreQuestion({ request_id: id, html, prompt, previous, head }) {
    const draft = { text: prompt.message, marks: [] };
    const request = { message: prompt.message, body: prompt };
    const run = beginRun({ draft, request, display: prompt.message }, head);
    run.complete = false;
    run.paused = id;
    run.attachmentReviewRequired = prompt?.attachment_review_required === true;
    run.exchanges = new Map();
    mergePriorExchanges(run, previous);
    mountQuestionCard(id, html, run.submissionId);
  }

  // A sleeping owner can reconnect after the question paused and its process
  // was reaped, without ever having mounted the card. Restore the same live
  // run from the paused History snapshot; if that is unavailable, release the
  // conversation so History can continue it instead of retrying forever.
  async function restorePausedWaiter(pausedTicket, watching) {
    const run = admitted && !admitted.finished ? admitted : null;
    if (!run) return;
    const request = boundedRequest('/api/agent/sessions', {
      method: 'POST',
      body: JSON.stringify({
        artifact_id: artifact, resume_session_id: watching,
        history_question_stream: pausedTicket.stream_id
      })
    }, { timeoutMs: TICKET_REFRESH_TIMEOUT_MS, readBody: () => true });
    const { response, data: candidate } = await request.promise;
    if (disposed || leaving || suspended || sessionId !== watching
        || streamId !== pausedTicket.stream_id || admitted !== run || run.finished) return;
    const paused = candidate?.paused_question;
    if (!response?.ok || !paused || typeof paused.html !== 'string'
        || candidate.id !== watching || candidate.stream_id !== pausedTicket.stream_id
        || paused.request_id !== pausedTicket.request_id || run.stopRequested
        || !ownsPausedQuestion(pausedTicket, run) || !ownsPausedQuestion(paused, run)) {
      retireUncertainSubmission(run.submissionId);
      run.complete = false;
      run.outcome ||= run.stopRequested ? 'stopped' : 'unknown';
      dropSession(msg("modify.session.questionCouldNotBeRestored"), { submissionId: null });
      return;
    }
    reportPrivacy(candidate);
    run.paused = pausedTicket.request_id;
    run.attachmentReviewRequired ||= paused.prompt?.attachment_review_required === true;
    mergePriorExchanges(run, paused.previous);
    mountQuestionCard(pausedTicket.request_id, paused.html, run.submissionId);
  }

  // Leave the mounted form (and its unsent draft) alone when the old process
  // expires. A reply still goes to the owner endpoint, which confirms the
  // exact idle waiter even if the browser slept through the stream event.
  function pauseQuestion(id) {
    const pending = pendingQuestions.get(id);
    if (!admitted || observing || admitted.stopRequested || admitted.external ||
        pending?.kind !== 'questions' || !ownsSubmission(pending.submissionId, admitted) || !streamId ||
        !document.getElementById('agent-interaction-' + id)?.querySelector('form')) return false;
    closeEvents();
    admitted.paused = id;
    return true;
  }

  function resumeQuestion({ detail }) {
    if (detail.sessionId !== sessionId || detail.streamId !== streamId) return;
    if (admitted?.retryQuestion !== detail.requestId && !pauseQuestion(detail.requestId)) return;
    detail.response = restartTurn(admitted, detail);
  }

  function questionHasAttachments(run) {
    return Boolean(run?.attachmentReviewRequired || run?.attachment || run?.submissionId
      || (Array.isArray(run?.draft?.attachments) && run.draft.attachments.length > 0));
  }

  function questionRestartMessage(run, questions, responseBody) {
    const reply = questionExchange(questions, responseBody);
    const previous = run.request;
    const message = [previous.message, ...(run.exchanges?.values() || []), reply].join('\n\n');
    return { reply, previous, message };
  }

  // A file-bearing question cannot be answered by resending its words alone:
  // the attachment selection belongs to the original send. Hold the complete
  // prompt and answer for explicit review/reselection instead of silently
  // dropping the files.
  function holdQuestionForReview(run, message, restoredMarker, unavailableIDs = new Set()) {
    const base = run.draft || {};
    let attachments = null;
    let needsReselect = restoredMarker;
    if (Array.isArray(base.attachments)) {
      const result = markSavedAttachmentsUnavailable(base.attachments, unavailableIDs);
      attachments = result.marked;
      needsReselect ||= result.changed;
    }
    const reason = msg(needsReselect
      ? 'modify.session.reviewAndReselectFilesBeforeSending'
      : 'modify.session.reviewFilesBeforeSending');
    const reviewDraft = {
      ...base,
      ...(attachments ? { attachments, attachmentRevision } : {}),
      // A reviewed question is a new waiting draft. Reusing the interrupted
      // draft's id would let an explicit Restore overwrite later edits the
      // composer still holds under that same id.
      id: 'paused-question-' + newSubmissionId(),
      text: message,
      marks: []
    };
    const built = buildModifyRequest(reviewDraft);
    const entry = built.ok ? {
      draft: built.draft,
      request: built.request,
      display: built.display,
      ...(built.hasSelection ? {
        hasSelection: true,
        attachments: built.attachments,
        attachmentRevision: built.attachmentRevision
      } : {})
    } : null;
    clearQuestions();
    admitted = null;
    run.finished = true;
    run.paused = null;
    run.retryQuestion = null;
    run.attachmentReviewRequired = false;
    // restartTurn refuses to restart while another change owns the slot, so
    // the reviewed draft always has the waiting place to itself here.
    if (entry) {
      fillSlot(entry, { held: true, review: true, reason });
    }
    transcript.addNotice(reason);
    setPhase('idle');
    publishRun();
    return { ok: false, retired: true, message: reason };
  }

  async function restartTurn(run, { requestId, questions, responseBody }) {
    const process = streamId;
    const current = () => admitted === run && !run.stopRequested && !admissionRefusal() && streamId === process;
    const fileReview = questionHasAttachments(run);
    const unavailableIDs = unavailableAttachmentIDs(activeAttachments);
    // The composer removed accepted marks from the pen. The immutable
    // snippets and images still describe the head checked on the first send.
    const gate = fileReview ? { ok: true, headSeq: run.startSeq } : await gateFor({ ...run.draft, marks: [] });
    const marked = run.draft.marks?.length || run.request.body.snippets?.length || run.request.body.images?.length;
    if (!fileReview && marked && gate.ok && gate.headSeq !== run.startSeq) {
      return { ok: false, message: msg("modify.session.theArtifactChangedSinceYouMarked") };
    }
    if (!current() || !gate.ok) return { ok: false, message: gate.reason };
    // A paused file-bearing question is held for review in the one waiting
    // slot. While another change owns that slot, keep the question and its
    // answer on the paused waiter so the person can remove or restore the
    // waiting change and retry; restarting the process here would consume the
    // paused marker and leave nowhere to put the reviewed draft.
    const busySlotRefusal = () => ({ ok: false, retryStream: streamId,
      message: msg("modify.session.removeOrRestoreTheWaitingChangeBeforeAnswering") });
    if (fileReview && slot) return busySlotRefusal();
    await privacyWrite;
    if (!current()) return { ok: false };
    if (fileReview && slot) return busySlotRefusal();
    run.startSeq = gate.headSeq ?? run.startSeq;
    const intent = privacy?.intended;
    if (!run.retryQuestion) {
      const response = await requestSession({
        artifact_id: artifact, resume_session_id: sessionId, idle_question_stream: streamId
      });
      const started = await response.json().catch(() => ({}));
      if (response.status !== 201 || started.id !== run.sessionId || !started.stream_id || !started.sse_ticket) {
        return { ok: false, message: started.error };
      }
      if (!current()) {
        await apiFetch(sessionPath(started.id) + '?' + new URLSearchParams({ stream_id: started.stream_id }), { method: 'DELETE' });
        return { ok: false };
      }
      beginStream(started);
      // A replacement process starts with its own empty selection revision,
      // not the reaped stream's. Reset before holding the reviewed draft or
      // its old expected revision would reject every resend as stale; any
      // separate unsent draft keeps its saved files as unavailable.
      reportAttachments(started, { reset: true, lost: true });
      for (const id of unavailableAttachmentIDs(activeAttachments)) unavailableIDs.add(id);
      startPrivacyOver(started.private_state, started.privacy_revision);
      connectEvents(started.sse_ticket);
    }
    if (fileReview) {
      const restoredMarker = run.attachmentReviewRequired === true && !run.attachment;
      const { message } = questionRestartMessage(run, questions, responseBody);
      return holdQuestionForReview(run, message, restoredMarker, unavailableIDs);
    }
    // Resume the last settled history. The interrupted turn isn't in that
    // history, so supply the original request, its attachments and the reply.
    // A partial turn may already have changed the artifact.
    const { reply, previous, message } = questionRestartMessage(run, questions, responseBody);
    run.request = { ...previous, message, body: { ...previous.body, message } };
    run.display = reply;
    run.complete = false;
    run.echoMatched = false;
    run.paused = null;
    run.retryQuestion = null;
    const exchanges = run.exchanges;
    run.exchanges = null;
    clearQuestions();
    setPhase('sending');
    publishRun();
    const result = await sendPrompt(run, { request: run.request, privacyIntent: intent });
    if (result.kind === 'accepted') return { ok: true };
    // A definite refusal leaves the question editable on the new session.
    // Keep the one queued change independent, and never replay a send whose
    // outcome is unknown.
    if (result.kind === 'rejected' && !admitted && !run.finished && !run.stopRequested &&
        !disposed && !leaving && sessionId === run.sessionId) {
      admitted = run;
      run.request = previous;
      run.exchanges = exchanges;
      run.retryQuestion = requestId;
      pendingQuestions.set(requestId, { kind: 'questions', submissionId: run.submissionId || null });
      settleQuestionPhase();
      return { ok: false, retryStream: streamId, message: result.message };
    }
    return { ok: false, retired: true, message: result.message };
  }

  function onQuestionResolved(event) {
    const detail = event.detail || {};
    if (!sessionId || detail.sessionId !== sessionId || !detail.requestId) return;
    if (!pendingQuestions.has(detail.requestId)) return;
    if (admitted?.paused === detail.requestId) {
      dropSession(msg("modify.session.thisAgentSessionEndedYourNext"));
      return;
    }
    pendingQuestions.delete(detail.requestId);
    stopQuestionPoll(detail.requestId);
    settleQuestionPhase();
  }

  // A reply to a waiting agent goes through the question endpoint, never
  // through admission: a second prompt cannot answer a pending question, and a
  // question reply is not a change request.
  async function answerQuestion(entry) {
    const requestId = [...pendingQuestions].find(([, info]) => info.kind === 'questions')?.[0];
    if (!requestId) return { kind: 'rejected', message: msg("modify.session.respondToJigsmithSRequestIn") };
    const text = String(entry.draft?.text || '').trim();
    if (!text) return { kind: 'rejected', message: msg("modify.session.typeYourAnswerToTheAgent") };
    const detail = { sessionId, requestId, message: text, images: [], snippets: [] };
    const process = streamId;
    document.dispatchEvent(new CustomEvent('jigsmith:question-message', { detail }));
    if (!detail.response) return { kind: 'rejected', message: msg("modify.session.theQuestionIsStillLoadingTry") };
    setPhase('asking');
    publishRun();
    try {
      const accepted = await detail.response;
      if (!accepted) return { kind: 'rejected', message: msg("modify.session.couldNotSendYourAnswerTry") };
      if (!disposed && !leaving && sessionId === detail.sessionId && streamId === process) {
        pendingQuestions.delete(requestId);
        stopQuestionPoll(requestId);
        settleQuestionPhase();
      }
      return { kind: 'accepted' };
    } finally {
      publishRun();
    }
  }

  // --- Public surface -------------------------------------------------------

  async function prepare() {
    if (admissionRefusal() || observing) return false;
    if (sessionId) return true;
    try {
      const started = await preparation.prepare();
      // The toggle shows what the prepared conversation will be held to while
      // it is still the one a send would claim: the default may have changed
      // since the page was drawn.
      if (started && !sessionId && !observing && !disposed) {
        reportAttachments(started, { reset: true });
        reportPreparation(started);
      }
      return !!started && !admissionRefusal();
    } catch (error) {
      if (!admissionRefusal()) reportStartFailure(error);
      return false;
    }
  }

  async function submit(draft) {
    const refusal = admissionRefusal();
    if (refusal) return rejectedSwitch(refusal);
    const entry = buildModifyRequest(draft);
    if (!entry.ok) return { kind: 'rejected', message: entry.reason };
    // What the person meant this to run under, as the toggle stood when they sent
    // it; a request that waits in the queue keeps it.
    entry.privacyIntent = privacy?.intended;
    entry.multipart = usesMultipart(entry);
    // Watching somebody else's run, the one thing this page may still send is
    // an answer to the agent's own question (Exh-xj41 lead decision 2): the
    // question route is its own and cannot collide with the run. A reload of
    // this page's own conversation with no turn running is not watching: it
    // takes the conversation back here, because a trimmed replay may never
    // deliver the settle that would have done it (Exh-f6ok).
    const attached = entry.draft.connectionId || entry.draft.marks?.length || entry.hasSelection;
    if (observing && !reclaimReloaded()) {
      if (pendingQuestions.size && !attached) {
        return answerQuestion(entry);
      }
      return { kind: 'rejected', message: OBSERVING_READ_ONLY };
    }
    // A question is answered, not queued behind. Asking for a change while the
    // agent waits for an answer would answer the question with the request and
    // lose any marks or linked app attached to the draft.
    if (pendingQuestions.size) {
      if (attached) {
        return { kind: 'held', message: ASKING_HELD };
      }
      return answerQuestion(entry);
    }
    if (admitted) {
      if (slot) return { kind: 'rejected', message: msg("modify.session.oneChangeIsAlreadyWaitingRemove") };
      prepareSubmissionIntent(entry);
      if (entry.privacyMismatch) {
        return { kind: 'held', message: msg("modify.session.privacyChangeHeldThisMessage"), review: true };
      }
      if (staleSelection(entry)) {
        return { kind: 'held', message: HELD_STATUS, review: true, selectionReview: true };
      }
      fillSlot(entry, { held: false });
      return { kind: 'queued' };
    }
    if (slot) return { kind: 'rejected', message: msg("modify.session.changeAlreadyQueued") };
    prepareSubmissionIntent(entry);
    // A fresh send that could not be admitted leaves its draft in the composer:
    // putting a second copy in the queue row would fork the same request in two
    // places, and the composer's copy is the one the person can edit.
    const result = await admit(entry);
    if (result?.kind === 'held' && entry.submissionId && uncertainSubmission?.id === entry.submissionId) {
      heldDirectDraft = { submissionId: entry.submissionId, draft: entry.draft };
    } else if (heldDirectDraft?.submissionId === entry.submissionId) {
      heldDirectDraft = null;
    }
    publishRun();
    return result;
  }

  async function stop() {
    const run = admitted;
    // Stop is the run owner's control; an observer stops nothing.
    if (observing || !run || run.finished) return;
    run.stopRequested = true;
    if (run.retryQuestion || run.paused) {
      if (streamId) {
        void apiFetch(sessionPath() + '?' + new URLSearchParams({ stream_id: streamId }), { method: 'DELETE' }).catch(() => {});
      }
      run.outcome = 'stopped';
      dropSession(msg("modify.session.youStoppedThisChange"));
      return;
    }
    if (slot && !slot.held) fillSlot(slot, { held: true, reason: msg("modify.session.youStoppedThisChange") });
    stageLabel = msg("modify.session.stopping");
    publishRun();
    // Still starting, there is nothing to abort: the send sees the Stop
    // before its request leaves.
    if (!sessionId) return;
    try {
      const query = new URLSearchParams();
      if (run.submissionId) {
        query.set('stream_id', run.streamId || streamId || '');
        query.set('submission_id', run.submissionId);
      }
      const suffix = run.submissionId ? '?' + query : '';
      const request = boundedRequest(sessionPath() + '/abort' + suffix, { method: 'POST' },
        { timeoutMs: TICKET_REFRESH_TIMEOUT_MS, readBody: false });
      const { response } = await request.promise;
      if (!response) throw new Error('abort failed');
    } catch {
      if (!disposed && !leaving && admitted === run) {
        transcript.addError(msg("modify.session.couldNotReachTheAgentTo"));
      }
    }
  }

  // --- Reading somebody else's conversation (Exh-xj41) ----------------------

  function artifactPath() {
    return '/api/artifacts/' + encodeURIComponent(artifact);
  }

  function readVersionSeq() {
    return apiFetch(artifactPath(), { headers: { Accept: 'application/json' } })
      .then(response => response?.ok ? response.json() : null)
      .then(body => typeof body?.version_seq === 'number' ? body.version_seq : null)
      .catch(() => null);
  }

  // Watch the session the detail page validated for this owner and artifact
  // (Exh-xj41). A ticket is the whole attachment: this path creates no session
  // and deletes none, so introducing this tab to the run cannot change it.
  async function attachExisting(id, { reloaded = false } = {}) {
    const target = String(id || '').trim();
    if (disposed || leaving || suspended) return cancelledSwitch();
    if (!target) return { kind: 'missing' };
    if (switching) return rejectedSwitch(SWITCH_PENDING);
    // A conversation this page is already in needs no attachment.
    if (target === sessionId) return { kind: 'attached' };
    if (sessionId || admitted || slot) {
      return { kind: 'rejected', message: msg("modify.session.thisPageIsAlreadyInA") };
    }
    // A startup this page began for a conversation nobody sent into is not
    // needed once the person is watching somebody else's.
    const readingHistory = root?.dataset?.modifyReadingHistory === 'true';
    const change = beginSwitch(() => readingHistory === (root?.dataset?.modifyReadingHistory === 'true'));
    preparation.discard();
    privacy?.hold();
    const timeout = setTimeout(() => change.controller.abort(), TICKET_REFRESH_TIMEOUT_MS);
    try {
      const response = await apiFetch(sessionPath(target) + '/ticket',
        { method: 'POST', signal: change.controller.signal }).catch(() => null);
      const attached = response?.ok ? await response.json().catch(() => ({})) : null;
      if (!switchIsCurrent(change)) return cancelledSwitch();
      if (attached?.sse_ticket) {
        adoptObserved(target, attached, { reloaded });
        if (reloaded) restoreConnectionDraft(target);
        return { kind: 'attached' };
      }
      // The caller falls back to what was kept of the conversation.
      refreshExternalChange();
      if (!response || response.status === 404) return { kind: 'missing' };
      return rejectedSwitch(msg("modify.session.couldNotOpenThatConversation"));
    } finally {
      clearTimeout(timeout);
      privacy?.release();
      finishSwitch(change);
    }
  }

  function rejectedSwitch(message) {
    return { kind: 'rejected', message };
  }

  function cancelledSwitch() {
    return { ...rejectedSwitch(msg("modify.session.theConversationSwitchWasCancelled")), cancelled: true };
  }

  function beginSwitch(isCurrent) {
    switching = { isCurrent, controller: new AbortController() };
    renderControls();
    return switching;
  }

  function switchIsCurrent(change) {
    return switching === change && !change.cancelled && !disposed && !leaving && !suspended
      && pendingQuestions.size === 0 && change.isCurrent?.() !== false;
  }

  // The page is leaving: the switch must not land, nor hold the page up if it
  // comes back.
  function cancelSwitch() {
    if (!switching) return;
    switching.cancelled = true;
    switching.controller.abort();
  }

  function finishSwitch(change) {
    if (switching !== change) return;
    switching = null;
    if (!disposed && !leaving) renderControls();
  }

  // Continue a kept conversation (Exh-xj41): History has chosen one, maybe with
  // a version to restore first. Switching is serialized against everything this
  // page has in flight, because a new conversation and an old turn cannot share
  // one artifact.
  async function resume(request = {}) {
    const { conversationId, rollbackTo, expectedHead, historyMessages, isCurrent } = request;
    if (disposed || leaving || suspended) return cancelledSwitch();
    if (switching) return rejectedSwitch(SWITCH_PENDING);
    // Returning to this exact waiter just reveals its existing draft.
    if (admitted?.paused && conversationId === sessionId && !rollbackTo &&
        historyMessages?.dataset?.pausedStream === streamId) return { kind: 'continued' };
    // A waiting change is the more specific obstruction, so it is named first.
    if (slot) return rejectedSwitch(SLOT_BUSY);
    if (admitted) return rejectedSwitch(SWITCH_BUSY);
    if (pendingQuestions.size) return rejectedSwitch(ASKING_BUSY);
    const target = String(conversationId || '').trim();
    if (!target) return rejectedSwitch(msg("modify.session.thatConversationCouldNotBeFound"));
    // Versions start at 1; the History card spells "no rollback" as 0, so only
    // a positive sequence is a version to restore.
    const rollback = Number.isInteger(rollbackTo) && rollbackTo > 0 ? rollbackTo : null;

    const readingHistory = root?.dataset?.modifyReadingHistory === 'true';
    const change = beginSwitch(() => historyMessages?.isConnected !== false && isCurrent?.() !== false
      && (!readingHistory || root?.dataset?.modifyReadingHistory === 'true'));
    try {
      if (!switchIsCurrent(change)) return cancelledSwitch();
      // This page's own conversation: continue it where it is, restoring a
      // version first if History asked for one. A handed-off live session only
      // becomes writable once its stream shows the turn settled; until then the
      // tab that started it still owns the run.
      if (target === sessionId) {
        if (observing && (!observedSettled || (rollback !== null && !reloadedOwn))) return rejectedSwitch(SHARED_BUSY);
        if (rollback !== null) {
          const currentStream = streamId;
          const refused = await restoreFirst(change, rollback, expectedHead, async () =>
            (!currentStream || await idleTicket(target, currentStream))
              && target === sessionId && streamId === currentStream);
          if (refused) return refused;
          if (!switchIsCurrent(change) || target !== sessionId) return cancelledSwitch();
        }
        if (observing) {
          leaveObservation();
          renderControls();
          publishRun();
        }
        rememberSession(sessionId);
        restoreConnectionDraft(target);
        return { kind: 'continued' };
      }

      // The candidate comes first: a missing key or a failed startup must not
      // leave a restored artifact with no conversation to continue it in.
      let response = null;
      try {
        const paused = historyMessages?.dataset?.pausedStream;
        response = await requestSession({ artifact_id: artifact, resume_session_id: target,
          ...(paused ? { history_question_stream: paused } : {}) });
      } catch {
        if (!switchIsCurrent(change)) return cancelledSwitch();
        return { kind: 'uncertain', message: CREATE_UNCERTAIN };
      }
      const candidate = await response.json().catch(() => ({}));
      if (!switchIsCurrent(change)) return cancelledSwitch();
      if (!response.ok) return rejectedSwitch(candidate.error || msg("modify.session.couldNotContinueThatConversation"));
      if (candidate.paused_question && candidate.id === target &&
          candidate.stream_id === historyMessages?.dataset?.pausedStream) {
        if (rollback !== null) {
          const refused = await restoreFirst(change, rollback, expectedHead, async () => {
            // Another tab can answer while History checks the current head.
            // Recheck the marker without claiming it or starting a process.
            try {
              const check = await apiFetch(sessionPath(target) + '/ticket?' +
                new URLSearchParams({ stream_id: candidate.stream_id, since: '0' }), { method: 'POST' });
              const state = check.status === 404 && await check.json();
              return state?.code === 'question_paused' && state.stream_id === candidate.stream_id;
            } catch { return false; }
          });
          if (refused) return refused;
          if (!switchIsCurrent(change)) return cancelledSwitch();
        }
        adoptResumed(candidate, historyMessages);
        return { kind: 'continued' };
      }
      const candidateStream = candidate.stream_id;
      const preparedHere = candidate.id === target && candidateStream
        && preparedCandidates.get(target) === candidateStream
        && candidate.prepared === true && candidate.running === false;
      if (response.status === 200 && !preparedHere) {
        if (rollback !== null) return rejectedSwitch(SHARED_BUSY);
        if (!candidate.sse_ticket) return rejectedSwitch(msg("modify.session.couldNotOpenThatConversation"));
        adoptObserved(candidate.id || target, candidate);
        return { kind: 'observing', message: SHARED_BUSY };
      }
      if (!candidate.id || !candidate.sse_ticket) return rejectedSwitch(msg("modify.session.couldNotContinueThatConversation"));
      if (response.status === 201 && candidate.id === target && candidateStream
        && candidate.prepared === true && candidate.running === false) {
        preparedCandidates.set(target, candidateStream);
      }

      const candidateTicket = () => candidateStream
        ? idleTicket(candidate.id, candidateStream, { prepared: true })
        : candidate.sse_ticket;
      if (rollback !== null) {
        const refused = await restoreFirst(change, rollback, expectedHead, candidateTicket);
        if (refused) return refused;
      }
      if (!switchIsCurrent(change)) return cancelledSwitch();
      const ticket = await candidateTicket();
      if (!switchIsCurrent(change)) return cancelledSwitch();
      if (!ticket) {
        return rejectedSwitch(rollback === null ? SHARED_BUSY
          : msg("modify.session.theVersionWasRestoredButThe"));
      }
      preparedCandidates.delete(target);
      adoptResumed({ ...candidate, sse_ticket: ticket }, historyMessages);
      restoreConnectionDraft(target);
      return { kind: 'continued' };
    } finally {
      finishSwitch(change);
    }
  }

  async function idleTicket(id, process, { prepared = false } = {}) {
    const query = new URLSearchParams({ stream_id: process, since: '0' });
    try {
      const response = await apiFetch(sessionPath(id) + '/ticket?' + query, { method: 'POST' });
      const state = response.ok ? await response.json() : null;
      if (state?.stream_id === process && state.running === false && (!prepared || state.prepared === true)) {
        return state.sse_ticket;
      }
    } catch {
      // The lease could have expired or this tab could be offline.
    }
    return null;
  }

  // Restore the version History chose, or say why not. Returns a refusal in the
  // caller's result shape, or null once the artifact is at the chosen version.
  // The candidate session stays alive either way: it is a resumable conversation
  // another tab may already have attached to, so it is never deleted here.
  async function restoreFirst(change, seq, expectedHead, isIdle) {
    if (Number.isFinite(expectedHead)) {
      const head = await readVersionSeq();
      if (!switchIsCurrent(change)) return cancelledSwitch();
      if (head === null) return rejectedSwitch(msg("modify.session.checkLatestFailed"));
      if (head !== expectedHead) return { kind: 'stale', message: STALE_CHOICE };
    }
    const idle = await isIdle();
    if (!switchIsCurrent(change)) return cancelledSwitch();
    if (!idle) return rejectedSwitch(SHARED_BUSY);
    let response = null;
    try {
      response = await apiFetch(artifactPath() + '/versions/' + seq + '/restore', { method: 'POST' });
    } catch {
      // The answer was lost, so the head may or may not have moved. The frame is
      // caught up from the head the server actually has — the outcome service
      // re-reads the version before it touches the artifact (Exh-xj41) — and the
      // restore itself is never repeated here.
      refreshExternalChange();
      return switchIsCurrent(change) ? { kind: 'uncertain', message: RESTORE_UNCERTAIN } : cancelledSwitch();
    }
    if (response.ok) {
      refreshExternalChange();
      return null;
    }
    if (response.status === 409) {
      // The only benign conflict: the artifact is already where it was going,
      // which makes the choice a no-op rather than a failure.
      const conflict = await response.json().catch(() => ({}));
      if (conflict.code === 'already_current') {
        refreshExternalChange();
        return null;
      }
    }
    if (!switchIsCurrent(change)) return cancelledSwitch();
    return rejectedSwitch(msg("modify.session.restoreFailed", { version: seq }));
  }

  // --- Wiring ---------------------------------------------------------------

  function listen(target, type, handler) {
    if (!target?.addEventListener) return;
    target.addEventListener(type, handler);
    listeners.push(() => target.removeEventListener(type, handler));
  }

  // Keep the listener on the stable slot. Only a new agent suggestion should
  // scroll into view, never each refresh of the surrounding conversation.
  let revealRequest = null;
  function revealConnection() {
    if (!revealRequest) return;
    const row = Array.from(ui.connections.querySelectorAll('[data-connection-request]'))
      .find(item => item.dataset.connectionRequest === revealRequest);
    revealRequest = null;
    if (!row) return;
    onConnectionReady?.();
    row.scrollIntoView({ block: 'nearest' });
  }

  // If the live process expired during sign-in, History can still resume
  // the saved transcript. Both paths restore text only after attachment.
  function restoreConnectionDraft(id) {
    const saved = returningConnectionChat(artifact, id);
    if (!saved) return;
    // Continuing a transcript may give it a new session ID. Keep the earlier
    // reply available in that session even if the review marker later expires.
    earlierReply = { sessionId, handoff: saved.handoff, text: saved.draft };
    tryEarlierReply();
  }

  function tryEarlierReply() {
    if (!earlierReply || earlierReply.sessionId !== sessionId) return;
    const { text, handoff } = earlierReply;
    if (text && !onRestoreDraft?.({ text, marks: [] })) {
      ui.returnMessage.textContent = msg('modify.session.earlierReplySaved');
      ui.returnDraft.hidden = false;
      return;
    }
    earlierReply = null;
    ui.returnDraft.hidden = true;
    finishConnectionReview(artifact, handoff);
  }

  function confirmReview() {
    const losses = [];
    if (hasConnection?.()) losses.push(msg('modify.session.lossAttachment'));
    if (slot) losses.push(msg('modify.session.lossQueued'));
    if (find('modify-notes')?.hidden === false) losses.push(msg('modify.session.lossMarks'));
    if (hasDraftAttachments?.()) losses.push(msg('modify.session.lossFiles'));
    if (earlierReply) losses.push(msg('modify.session.lossEarlierReply'));
    if (!losses.length) return true;
    return window.confirm(msg('modify.session.confirmReview', { losses: formatList(losses) }));
  }

  function reviewConnection(event) {
    const review = event.target.closest('a');
    if (!review) return;
    const row = review.closest('[data-connection-request]');
    if (!row || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    // Only plain text can survive leaving this live preview. Never discard
    // a queued change, a mark, or a draft we couldn't save without asking.
    const draft = find('modify-request')?.value || '';
    if (!confirmReview()) {
      event.preventDefault();
      return;
    }
    const ownSession = remembered === sessionId ? sessionId : null;
    departingReview = rememberConnectionChat(artifact, row.dataset.provider, ownSession, draft);
    if (departingReview) {
      const destination = new URL(review.href);
      destination.searchParams.set('handoff', departingReview);
      review.href = destination.href;
    } else if (draft && !window.confirm(msg('modify.session.confirmUnsent'))) {
      event.preventDefault();
    }
  }

  function wireReply() {
    const form = ui.reply;
    const input = form?.querySelector?.('textarea');
    if (!input) return;
    const send = async () => {
      const text = String(input.value || '').trim();
      if (!text || replyBusy || disposed) return;
      replyBusy = true;
      try {
        const result = await submit({ id: 'modify-reply-' + (++replySerial), text, marks: [],
          frameGeneration: null, frameVersionSeq: null });
        if (disposed || leaving) return;
        if (result.kind === 'accepted' || result.kind === 'queued') {
          if (String(input.value || '').trim() === text) input.value = '';
        } else if (result.message) {
          transcript.addError(result.message);
        }
      } finally {
        replyBusy = false;
      }
    };
    listen(form, 'submit', event => { event.preventDefault?.(); return send(); });
    listen(input, 'keydown', event => {
      if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
      event.preventDefault?.();
      return send();
    });
    const button = form.querySelector('button[type="submit"], [data-modify-reply-send]');
    listen(button, 'click', event => { event.preventDefault?.(); return send(); });
  }

  function wireQueue() {
    listen(ui.queueRemove, 'click', () => {
      if (!slot || observing || admission) return;
      const removed = slot;
      releaseSlot();
      releaseSlotMarks(removed.draft);
      publishRun();
    });
    listen(ui.queueRestore, 'click', () => {
      if (!slot || observing || admission) return;
      const entry = slot;
      const restored = typeof onRestoreDraft === 'function' ? onRestoreDraft(entry.draft) : undefined;
      if (restored === false) {
        if (ui.queueStatus) ui.queueStatus.textContent = msg("modify.session.finishOrClearTheDraftIn");
        return;
      }
      if (entry.submissionId && uncertainSubmission?.id === entry.submissionId) {
        // The restored draft is now the direct held draft, so a late outcome
        // clears only this unchanged copy and never an edit or new draft.
        heldDirectDraft = { submissionId: entry.submissionId, draft: entry.draft };
      }
      releaseSlot();
      publishRun();
    });
    listen(ui.queueSend, 'click', async () => {
      if (!slot || admitted || observing || admission || admissionRefusal()) return;
      // Sending it again is sending it now, under the toggle as it stands.
      slot.privacyIntent = privacy?.intended;
      await admitSlot(slot);
    });
  }

  function onPageHide(event) {
    cancelSwitch();
    if (event?.persisted) {
      // The same document can come back from the back-forward cache with its
      // transcript and open turn (Exh-yxlw): keep the session and the cursor,
      // so the replay continues those rows.
      suspended = true;
      closeEvents();
      return;
    }
    leaving = true;
    closeEvents();
    clearQuestions();
    preparation.discard();
    // An unclaimed startup is closed, and so is a session nothing was sent
    // into. One the address names is left to the server's turn, idle and
    // capacity limits, because a pagehide is also a reload and the reload
    // attaches to it again (Exh-f6ok). A session this page only watched is
    // somebody else's to close.
    const kept = !event?.disposing && remembered && remembered === sessionId;
    if (!observing && !kept && !admitted?.paused) closeSession(sessionId);
  }

  function onPageShow(event) {
    leaving = false;
    suspended = false;
    if (!event?.persisted) return;
    recheckKey();
    // Browser Back restores this document and its live draft together.
    // Retire only the copy left by this particular review.
    finishConnectionReview(artifact, departingReview);
    departingReview = null;
    notifyPage('jigsmith:connections-changed');
    if (!sessionId) return;
    retryMs = EVENTS_RETRY_MS;
    reconnectEvents({ quiet: true });
  }

  // The person asking for the kept conversation: stop watching and name the
  // session once, so the shell can open its transcript.
  function onViewSavedConversation(event) {
    event?.preventDefault?.();
    if (switching) return;
    const ended = sessionId || watchedEnded;
    if (!ended) return;
    endObservation('');
    watchedEnded = ended;
    if (ui.savedConversation) ui.savedConversation.hidden = true;
    reportObservationEnded(ended, true);
  }

  listen(ui.returnRestore, 'click', tryEarlierReply);
  listen(ui.connections, 'click', reviewConnection);
  listen(ui.connections, 'connections:dismissed', () => {
    if (!leaving && document.activeElement === document.body) ui.reply?.querySelector('textarea')?.focus();
  });
  listen(ui.connections, 'htmx:after:swap', revealConnection);
  listen(ui.stop, 'click', event => { event.preventDefault?.(); return stop(); });
  listen(ui.savedConversation, 'click', onViewSavedConversation);
  listen(document, 'jigsmith:resume-question', resumeQuestion);
  listen(document, 'jigsmith:interaction-resolved', onQuestionResolved);
  listen(document.body, 'jigsmith:artifact-look-changed', rememberThemeSaved);
  listen(window, 'pagehide', onPageHide);
  listen(window, 'pageshow', onPageShow);
  listen(document, 'visibilitychange', () => {
    if (document.visibilityState === 'visible') recheckKey();
  });
  wireReply();
  wireQueue();
  renderControls();
  renderSlot();

  function dispose() {
    if (disposed) return;
    onPageHide({ disposing: true });
    disposed = true;
    for (const remove of listeners) remove();
    listeners.length = 0;
    for (const { controller, timeout } of privacyRequests) {
      clearTimeout(timeout);
      controller.abort();
    }
    privacyRequests.clear();
    transcript.dispose();
  }

  publishRun();
  return { prepare, submit, attachExisting, resume, setPrivate, reportAttachmentRemoval, dispose };
}
