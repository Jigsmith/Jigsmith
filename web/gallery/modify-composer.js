// The Modify message field (design §1, §5 C). One field, always present in
// Modify: the words the person types or dictates, a chip per numbered mark, and
// the Mic and Send controls inside the same box.
//
// Marks are context, not a request. A chip is a token — its number in the same
// red circle the ink uses, and a removal control — and tapping the number writes
// that mark's name into the sentence at the caret ("make mark 2 green") and
// pulses the mark where it sits. A mark never needs a note of its own, and Send
// needs nothing but words, so nothing here can tell a person their draft is
// wrong before they have said anything.
//
// Everything here is a draft. The session module (D) decides whether a request
// is accepted, queued or held, and returns that decision from `submit`; this
// module freezes what was submitted, then clears only the words the send
// actually carried away and asks the mark service to drop the marks it took.
//
// Dictation lives in modify-voice.js: the browser's own recognition, whose audio
// may leave the device, so the first use says so once. The listening caption is
// the composer's and floats directly above the pill. The send gate, the run
// state and the pen handover are the shell's business, so all of that stays
// outside.

import { msg } from './messages.js';
import { connectModifyVoice, dictationRecognition, REQUEST_TARGET } from './modify-voice.js';
import {
  MAX_ATTACHMENT_FILES, MAX_IMAGE_BYTES, MAX_IMAGE_TOTAL_BYTES, MAX_TEXT_BYTES,
  attachmentFileDescriptor, attachmentMimeType, fileArray, formatBytes,
  isImageAttachment, normalizeSummaries, normalizeSummary, previewURLFor,
  releasePreview, releaseAttachmentFiles
} from './modify-attachments.js';

const SEND_LABEL = msg("modify.composer.send");
const QUEUE_LABEL = msg("modify.composer.queueChange");
const UNCERTAIN_NOTICE = msg("modify.session.theRequestMayNotHaveReached");
// The field grows with its text up to about five lines, then scrolls: a phone
// keyboard leaves room for a message, not for a page.
const AUTO_GROW_MAX_PX = 132;
// Long enough to read "Sending…" and stop it, short enough not to feel stuck.
const SEND_WINDOW_MS = 1000;
const SPEECH_NOTICE_KEY = 'exhibit.modifySpeechNotice';

let draftSerial = 0;
const nextDraftId = () => 'draft-' + (++draftSerial);

// pulseMark points the person's eye at the mark in the artifact (the shell's
// light); marks.highlight asks the pen to outline it in the frame.
export function connectModifyComposer({ root, marks, setPen, submit, openComposer, pulseMark }) {
  const byId = id => document.getElementById?.(id) || root?.querySelector?.('#' + id) || null;
  const composer = byId('modify-compose');
  const request = byId('modify-request');
  const requestHint = request?.placeholder;
  const reply = byId('modify-reply-text');
  const replyForm = byId('modify-reply');
  const replySend = root?.querySelector?.('#modify-reply button[type="submit"]')
    || replyForm?.querySelector?.('button[type="submit"]');
  const connection = byId('modify-connection');
  const notesRegion = byId('modify-notes');
  const chipTemplate = byId('modify-mark-chip');
  const micButton = byId('modify-mic');
  const sendButton = byId('modify-send');
  const status = byId('modify-draft-status');
  const disclosure = byId('modify-voice-disclosure');
  const caption = byId('modify-listening');
  const listeningLabel = byId('modify-listening-idle');
  const captionWords = byId('modify-listening-text');
  const stopDictation = byId('modify-listening-stop');
  const cancelDictationSend = byId('modify-listening-cancel');
  const attachmentSurfaces = [
    {
      reply: false,
      form: composer,
      bar: byId('modify-attachments'),
      list: byId('modify-attachment-list'),
      empty: byId('modify-attachments-empty'),
      clear: byId('modify-clear-attachments'),
      dropHint: byId('modify-drop-hint'),
      attach: byId('modify-attach'),
      input: byId('modify-file-input'),
      dragging: false
    },
    {
      reply: true,
      form: replyForm,
      bar: byId('modify-reply-attachments'),
      list: byId('modify-reply-attachment-list'),
      empty: byId('modify-reply-attachments-empty'),
      clear: byId('modify-reply-clear-attachments'),
      dropHint: byId('modify-reply-drop-hint'),
      attach: byId('modify-reply-attach'),
      input: byId('modify-reply-file-input'),
      dragging: false
    }
  ].filter(surface => surface.bar || surface.list || surface.attach || surface.input || surface.clear
    || surface.form);

  const speech = dictationRecognition(window);
  const voice = connectModifyVoice({
    recognition: speech.recognition,
    getText: () => (request ? request.value : ''),
    setText: (target, text) => writeRequest(text),
    onCommand: spokenCommand,
    onState: applyDictationState,
    onNotice: showVoiceNotice
  });

  const cleanups = [];
  let disposed = false;

  // The draft: the words and the run's identity. The marks themselves belong to
  // the mark service; this module only shows them.
  let draftId = nextDraftId();
  let connectionId = connection?.dataset.connectionId;
  let connectionField = null;
  let markState = { generation: null, versionSeq: null, resolving: false, marks: [] };
  let run = { phase: 'idle', queued: false, pending: [] };
  let layout = { intent: 'use', surface: 'artifact', pen: 'off' };
  let sending = false;
  let notice = '';
  let voiceNotice = '';
  let unseenNotice = '';         // a notice the page already shows elsewhere
  let sendWindow = null;
  let sentListeners = [];
  let captionState = { listening: false, target: null, text: '', level: 0 };
  let chipSignature = '';
  let chipElements = [];
  // Attachments (Exh-b81t): the server's confirmed active set and revision, plus
  // one optional explicit ordered selection. null selection inherits the active
  // set; an explicit selection (including []) is the person's own draft.
  let activeAttachments = [];
  let activeRevision = 0;
  let knownAttachments = new Map();
  let selection = null;
  let selectionRevision = 0;
  let selectionConversationId = null;
  let inheritOnEmpty = false;
  // One send freezes the attachment selection it carried, including no
  // selection, apart from the person's live selection. Server-driven active
  // changes cannot rewrite the submitted or uncertain draft through it.
  let pendingSubmission = null;
  let attachmentSignature = null;
  let conversationId = null;
  let draftFileSerial = 0;

  // --------------------------------------------------------------- wiring

  function listen(target, type, handler) {
    if (!target?.addEventListener) return;
    const guarded = event => {
      if (!disposed) return handler(event);
    };
    target.addEventListener(type, guarded);
    cleanups.push(() => target.removeEventListener(type, guarded));
  }

  // Listeners on elements this module creates and drops (a chip, its two
  // buttons) need only the disposed guard; only mounted elements are untied.
  function on(target, type, handler) {
    target?.addEventListener?.(type, event => {
      if (!disposed) return handler(event);
    });
  }

  listen(composer, 'submit', event => {
    event.preventDefault?.();
    void sendDraft();
  });
  listen(request, 'input', () => {
    notice = '';
    voiceNotice = '';
    autoGrow();
    paint();
  });
  listen(request, 'keydown', event => enterSends(event));
  if (connection) {
    listen(connection, 'click', removeConnection);
    for (const field of [request, reply]) {
      listen(field, 'keydown', event => {
        if (field !== connectionField || event.key !== 'Backspace' || event.isComposing || event.keyCode === 229) return;
        if (field.selectionStart !== 0 || field.selectionEnd !== 0) return;
        event.preventDefault();
        removeConnection();
      });
    }
  }
  listen(micButton, 'click', () => toggleDictation());
  // A backgrounded visit must not keep a microphone open, and Chrome ends a
  // continuous session when the tab is hidden.
  listen(document, 'visibilitychange', () => {
    if (document.visibilityState !== 'visible') voice.cancel();
  });
  listen(window, 'pagehide', () => voice.cancel());
  listen(document, 'jigsmith:agent-session-changed', onSessionChanged);
  listen(document, 'jigsmith:attachment-removed', event => {
    const detail = event?.detail || {};
    const ids = detail.attachmentIds ?? detail.attachmentId;
    if (ids) markAttachmentsUnavailable(ids);
  });
  if (speech.recognition) {
    if (micButton) {
      micButton.hidden = false;
      micButton.disabled = false;
    }
  } else if (micButton) {
    // Hidden controls are inert too: nothing can focus or press this one.
    micButton.hidden = true;
    micButton.disabled = true;
    micButton.setAttribute('aria-hidden', 'true');
    micButton.setAttribute('title', speech.reason);
  }

  listen(stopDictation, 'click', () => voice.stop());
  listen(cancelDictationSend, 'click', () => cancelSendWindow(msg("modify.composer.keptNothingWasSent")));

  // The words wrap anew when the field's width changes: the Private label
  // opening beside it, or the window. Its height is this module's own doing.
  if (request && typeof window.ResizeObserver === 'function') {
    let width;
    const observer = new window.ResizeObserver(() => {
      if (request.clientWidth === width) return;
      width = request.clientWidth;
      autoGrow();
    });
    observer.observe(request);
    cleanups.push(() => observer.disconnect());
  }

  attachFileSurfaces();
  setMarks(marks.getState?.() ?? null);
  autoGrow();
  paint();

  // --------------------------------------------------------------- the draft

  function draftAttachment(entry) {
    if (entry.file) {
      return { file: entry.file, name: entry.name, mime_type: entry.mime_type, size: entry.size };
    }
    return { id: String(entry.id), name: entry.name, mime_type: entry.mime_type, size: entry.size };
  }

  function savedEntries(list = activeAttachments) {
    return (Array.isArray(list) ? list : []).map(summary => {
      const latest = knownAttachments.get(summary.id) || summary;
      return {
        id: String(latest.id ?? summary.id),
        name: latest.name,
        mime_type: latest.mime_type,
        size: latest.size,
        ...(latest.unavailable ? { unavailable: true } : {})
      };
    });
  }

  function currentEntries() {
    if (pendingSubmission) return pendingSubmission.attachments || [];
    if (selection !== null) return selection;
    return savedEntries(activeAttachments);
  }

  function attachmentSnapshot() {
    if (pendingSubmission) {
      if (pendingSubmission.attachments === null) return null;
      return {
        attachments: pendingSubmission.attachments.map(draftAttachment),
        attachmentRevision: pendingSubmission.revision
      };
    }
    if (selection !== null) {
      return {
        attachments: selection.map(draftAttachment),
        attachmentRevision: selectionRevision
      };
    }
    if (activeAttachments.length > 0) {
      return {
        attachments: savedEntries(activeAttachments).map(draftAttachment),
        attachmentRevision: activeRevision
      };
    }
    return null;
  }

  // Freeze the attachment selection a send carries (or its absence) without
  // turning an inherited selection into the person's own replacement choice.
  // An explicit selection change drops the freeze so the person's edit wins.
  function capturePendingSelection() {
    if (pendingSubmission) return;
    if (selection !== null) {
      pendingSubmission = {
        attachments: selection.map(entry => ({ ...entry })),
        revision: selectionRevision
      };
    } else if (activeAttachments.length > 0) {
      pendingSubmission = {
        attachments: savedEntries(activeAttachments),
        revision: activeRevision
      };
    } else {
      pendingSubmission = { attachments: null, revision: null };
    }
  }

  function draft() {
    const snapshot = {
      id: draftId,
      text: request ? request.value.trim() : '',
      ...(connectionId && { connectionId }),
      // A mark travels as context for the agent; it has no note of its own any
      // more, and the draft keeps the field the prompt contract expects.
      marks: currentMarks().map(mark => ({ ...mark, note: '' })),
      frameGeneration: markState.generation,
      frameVersionSeq: markState.versionSeq
    };
    const attachments = attachmentSnapshot();
    if (attachments) {
      snapshot.attachments = attachments.attachments;
      snapshot.attachmentRevision = attachments.attachmentRevision;
    }
    return snapshot;
  }

  function currentMarks() {
    return Array.isArray(markState.marks) ? markState.marks : [];
  }

  function draftIsEmpty() {
    return !connectionId && selection === null
      && !(pendingSubmission?.attachments?.length)
      && (request ? String(request.value ?? '').trim() : '') === '';
  }

  function hasUnsentDraft() {
    return !draftIsEmpty() || currentMarks().length > 0;
  }

  // An explicit Clear keeps its [] selection on the wire, but an otherwise
  // empty composer may still accept a specific Restore in its place.
  function restoreTargetIsEmpty() {
    if (connectionId) return false;
    if ((request ? String(request.value ?? '').trim() : '') !== '') return false;
    if (pendingSubmission?.attachments?.length) return false;
    if (selection === null) return true;
    return Array.isArray(selection) && selection.length === 0 && currentMarks().length === 0;
  }

  // Words are the request. Marks and files are context, so their presence never
  // blocks a send and their absence never makes one. An unavailable selected file
  // does block sending until it is removed or replaced.
  function sendable(snapshot = draft()) {
    if (disposed || sending) return false;
    if (snapshot.text === '') return false;
    if (run.phase === 'sending') return false;
    // The session (D) owns one queue slot; a second request waits for it.
    if (run.queued && run.phase !== 'idle') return false;
    if (attachmentProblem()) return false;
    return true;
  }

  function attachmentProblem() {
    const missing = currentEntries().find(entry => entry.unavailable);
    return missing ? msg("modify.composer.attachmentUnavailable", { name: missing.name }) : '';
  }

  // Only what is worth a line: a missing file or a mark that points at a
  // document that has gone.
  function hint(snapshot) {
    const unavailable = attachmentProblem();
    if (unavailable) return unavailable;
    const stale = snapshot.marks.find(mark => mark.detached);
    return stale ? msg("modify.composer.markOutdated", { number: stale.number }) : '';
  }

  // ----------------------------------------------------------- attachments

  // The feature is an opt-in carried by the page's render (the two forms or the
  // conversation root). With it off the picker stays hidden and disabled, while
  // the conversation's already-active files remain visible and removable.
  function attachmentsEnabled() {
    const candidates = [root, composer, replyForm, byId('modify-mode'), byId('modify-pill'),
      byId('modify-conversation'), document.getElementById?.('modify-conversation')];
    return candidates.some(node => {
      const value = node?.dataset?.attachmentsEnabled;
      return value === 'true' || value === true;
    });
  }

  function clearChildren(element) {
    if (!element) return;
    if (typeof element.replaceChildren === 'function') {
      element.replaceChildren();
      return;
    }
    for (const child of [...(element.children || [])]) child.remove?.();
    element.textContent = '';
  }

  function fileListFromData(data) {
    if (!data) return [];
    const direct = fileArray(data.files);
    if (direct.length) return direct;
    const items = data.items ? Array.from(data.items) : [];
    return items.filter(item => item?.kind === 'file')
      .map(item => item.getAsFile?.()).filter(Boolean);
  }

  function clipboardFiles(event) {
    return fileListFromData(event?.clipboardData);
  }

  function dropFiles(event) {
    return fileListFromData(event?.dataTransfer);
  }

  function hasDroppedFiles(event) {
    if (dropFiles(event).length) return true;
    const types = event?.dataTransfer?.types;
    if (!types) return false;
    try { return Array.from(types).includes('Files'); } catch { return false; }
  }

  function addFiles(list) {
    if (disposed || sending || !attachmentsEnabled()) return false;
    const picked = fileArray(list);
    if (!picked.length) return false;
    const hadSelection = selection !== null;
    const previousRevision = selectionRevision;
    if (selection === null) {
      // A new selection replaces the conversation's active set.
      selection = [];
      inheritOnEmpty = true;
      selectionConversationId = conversationId;
    }
    let accepted = 0;
    let rejected = '';
    for (const raw of picked) {
      const descriptor = attachmentFileDescriptor(raw);
      if (!descriptor) {
        rejected = msg('modify.composer.unsupportedFile');
        continue;
      }
      if (selection.length >= MAX_ATTACHMENT_FILES) {
        rejected = msg('modify.composer.tooManyFiles', { count: MAX_ATTACHMENT_FILES });
        continue;
      }
      if (descriptor.kind === 'image') {
        if (descriptor.size > MAX_IMAGE_BYTES) {
          rejected = msg('modify.composer.imageTooLarge', { size: formatBytes(MAX_IMAGE_BYTES) });
          continue;
        }
        const total = selection.filter(isImageAttachment)
          .reduce((sum, item) => sum + (Number(item.size) || 0), 0);
        if (total + descriptor.size > MAX_IMAGE_TOTAL_BYTES) {
          rejected = msg('modify.composer.totalTooLarge', { size: formatBytes(MAX_IMAGE_TOTAL_BYTES) });
          continue;
        }
      } else {
        const total = selection.filter(item => !isImageAttachment(item))
          .reduce((sum, item) => sum + (Number(item.size) || 0), 0);
        if (total + descriptor.size > MAX_TEXT_BYTES) {
          rejected = msg('modify.composer.textTooLarge', { size: formatBytes(MAX_TEXT_BYTES) });
          continue;
        }
      }
      const entry = {
        key: 'file-' + (++draftFileSerial),
        file: descriptor.file,
        name: descriptor.name,
        mime_type: descriptor.mime_type,
        size: descriptor.size
      };
      if (descriptor.kind === 'image') previewURLFor(descriptor.file, true);
      selection.push(entry);
      accepted++;
    }
    if (accepted > 0) {
      pendingSubmission = null;
      selectionRevision = activeRevision;
      selectionConversationId = conversationId;
    } else if (!hadSelection) {
      selection = null;
      inheritOnEmpty = false;
      selectionConversationId = null;
    } else {
      selectionRevision = previousRevision;
    }
    notice = rejected;
    renderAttachments();
    paint();
    return accepted > 0;
  }

  function removeEntry(entry) {
    if (disposed || sending) return false;
    const displayed = currentEntries();
    if (selection === null) {
      selection = displayed.map(item => ({ ...item }));
      selectionConversationId = conversationId;
      inheritOnEmpty = false;
    }
    const index = selection.findIndex(item =>
      entry.file ? item.file === entry.file : String(item.id) === String(entry.id));
    if (index < 0) return false;
    pendingSubmission = null;
    const [removed] = selection.splice(index, 1);
    if (removed?.file) releasePreview(removed.file);
    const restoresInherited = inheritOnEmpty && selection.length === 0 && activeAttachments.length > 0;
    if (restoresInherited) {
      selection = null;
      selectionConversationId = null;
      inheritOnEmpty = false;
    } else {
      inheritOnEmpty = false;
      selectionRevision = activeRevision;
      selectionConversationId = conversationId;
      if (selection.length === 0 && activeAttachments.length === 0) {
        selection = null;
        selectionConversationId = null;
      }
    }
    notice = '';
    renderAttachments();
    paint();
    return true;
  }

  function clearAttachments() {
    if (disposed || sending) return false;
    const visible = currentEntries();
    pendingSubmission = null;
    for (const entry of selection || []) {
      if (entry.file) releasePreview(entry.file);
    }
    if (activeAttachments.length > 0) {
      selection = [];
      selectionRevision = activeRevision;
      selectionConversationId = conversationId;
      inheritOnEmpty = false;
    } else {
      selection = null;
      selectionConversationId = null;
      inheritOnEmpty = false;
    }
    notice = '';
    renderAttachments();
    paint();
    return visible.length > 0 || activeAttachments.length > 0;
  }

  // A saved file that could not be confirmed stays unavailable until the
  // person removes it or explicitly reselects it; cached metadata never clears
  // that review marker.
  function rememberSavedUnavailable(entry) {
    if (!entry || entry.file || entry.id === undefined || entry.id === null || entry.id === '') return entry;
    const known = knownAttachments.get(entry.id);
    if (!entry.unavailable && !known?.unavailable) return entry;
    if (!known?.unavailable) {
      knownAttachments.set(entry.id, { ...(known || entry), id: String(entry.id), unavailable: true });
    }
    return entry.unavailable ? entry : { ...entry, unavailable: true };
  }

  function savedDraftEntry(entry) {
    const marked = rememberSavedUnavailable(entry);
    const known = knownAttachments.get(entry.id);
    if (!known) return marked;
    return {
      id: String(entry.id),
      name: known.name,
      mime_type: known.mime_type,
      size: known.size,
      ...(marked.unavailable || known.unavailable ? { unavailable: true } : {})
    };
  }

  // Saved files from an involuntarily reset stream cannot be sent into its
  // replacement. Keep what the draft already showed as an explicit selection
  // marked unavailable, so it stays visible until removed or reselected
  // instead of disappearing when the old active set resets.
  function markDraftSavedUnavailable() {
    const entries = currentEntries();
    if (!entries.some(entry => !entry.file)) return false;
    // Inherited active files are not an unsent selection on their own: once an
    // accepted draft has cleared (and left the composer empty), the server's
    // reset must not turn its accepted files into blocking markers.
    if (selection === null && !hasUnsentDraft()) return false;
    selection = entries.map(entry => entry.file ? entry : { ...entry, unavailable: true });
    pendingSubmission = null;
    selectionConversationId = conversationId;
    for (const entry of selection) rememberSavedUnavailable(entry);
    return true;
  }

  function setAttachments(state = {}) {
    if (disposed) return;
    const source = Array.isArray(state) ? { attachments: state } : (state || {});
    const next = normalizeSummaries(source.attachments);
    const revision = Number(source.revision ?? source.attachment_revision);
    const lostSaved = source.lost ? markDraftSavedUnavailable() : false;
    activeAttachments = next;
    if (Number.isFinite(revision)) activeRevision = revision;
    for (const summary of next) {
      const known = knownAttachments.get(summary.id);
      knownAttachments.set(summary.id, known?.unavailable || summary.unavailable
        ? { ...summary, unavailable: true } : summary);
    }
    // Server state may carry newer metadata or a removal marker, but it never
    // rewrites the person's unsent selection or advances its revision.
    const refreshSaved = entries => entries.map(entry => entry.file ? entry : savedDraftEntry(entry));
    if (pendingSubmission?.attachments) {
      pendingSubmission = {
        ...pendingSubmission,
        attachments: refreshSaved(pendingSubmission.attachments)
      };
    }
    if (selection !== null) selection = refreshSaved(selection);
    if (lostSaved && Number.isFinite(revision)) selectionRevision = revision;
    renderAttachments();
    paint();
  }

  function markAttachmentsUnavailable(ids) {
    if (disposed) return false;
    const wanted = new Set((Array.isArray(ids) ? ids : [ids])
      .filter(Boolean).map(String));
    if (!wanted.size) return false;
    let changed = false;
    const mark = summary => {
      if (!summary || !wanted.has(String(summary.id)) || summary.unavailable) return summary;
      changed = true;
      return { ...summary, unavailable: true };
    };
    activeAttachments = activeAttachments.map(mark);
    for (const id of wanted) {
      const known = knownAttachments.get(id);
      if (known && !known.unavailable) knownAttachments.set(id, { ...known, unavailable: true });
      else if (!known) knownAttachments.set(id, { id, name: id, mime_type: '', size: 0, unavailable: true });
    }
    if (pendingSubmission?.attachments) {
      pendingSubmission = {
        ...pendingSubmission,
        attachments: pendingSubmission.attachments.map(entry => entry.file ? entry : mark(entry))
      };
    }
    if (selection !== null) {
      selection = selection.map(entry => entry.file ? entry : mark(entry));
    }
    if (!changed) return false;
    if (notice === msg('modify.attachments.unavailable')) notice = '';
    renderAttachments();
    paint();
    return true;
  }

  function reuseAttachments(summaries) {
    if (disposed || sending || !attachmentsEnabled()) return false;
    const raw = Array.isArray(summaries) ? summaries : [summaries];
    const normalized = normalizeSummaries(raw).filter(summary => !summary.unavailable);
    if (!normalized.length) return false;
    const localFiles = selection ? selection.filter(entry => entry.file) : [];
    selection = [
      ...normalized.map(summary => {
        knownAttachments.set(summary.id, summary);
        return { ...summary };
      }),
      ...localFiles
    ];
    pendingSubmission = null;
    selectionRevision = activeRevision;
    selectionConversationId = conversationId;
    inheritOnEmpty = false;
    notice = '';
    renderAttachments();
    paint();
    return true;
  }

  function onSessionChanged(event) {
    if (disposed) return;
    const next = event?.detail?.sessionId || null;
    const previous = conversationId;
    conversationId = next;
    if (previous !== next && previous !== null) pendingSubmission = null;
    // A selection made before this page knew the session starts in the session
    // that session id names; only a later switch to another one drops it.
    if (previous !== next && previous === null && selection !== null
        && selectionConversationId === null) selectionConversationId = next;
    if (previous === next || selection === null
      || selectionConversationId === next) return;
    // Saved IDs belong to their conversation; local browser files and saved
    // files held unavailable for review travel with the shared draft. Dropping
    // only the stale available saved selection keeps unsent words and files.
    const kept = selection.filter(entry => entry.file || entry.unavailable);
    selection = kept.length ? kept : null;
    selectionRevision = activeRevision;
    selectionConversationId = kept.length ? next : null;
    inheritOnEmpty = false;
    renderAttachments();
    paint();
  }

  function renderSurface(surface, entries, state) {
    const locked = state.sending || (surface.reply && state.asking);
    const showBar = state.showBar && !(surface.reply && state.asking);
    if (surface.bar) surface.bar.hidden = !showBar;
    if (surface.list) {
      clearChildren(surface.list);
      for (const entry of entries) {
        const chip = document.createElement('span');
        chip.className = 'modify-attachment-chip ' + (entry.file ? 'is-draft' : 'is-saved')
          + (entry.unavailable ? ' is-unavailable' : '');
        if (entry.file) chip.dataset.draftFileKey = entry.key;
        else chip.dataset.attachmentId = entry.id;
        if (entry.file && isImageAttachment(entry) && previewURLFor(entry.file)) {
          const image = document.createElement('img');
          image.className = 'modify-attachment-thumb';
          image.src = previewURLFor(entry.file);
          image.alt = '';
          image.setAttribute?.('draggable', 'false');
          chip.appendChild(image);
        } else {
          const icon = document.createElement('i');
          icon.className = 'ph ' + (isImageAttachment(entry) ? 'ph-image' : 'ph-file-arrow-down');
          icon.setAttribute?.('aria-hidden', 'true');
          chip.appendChild(icon);
        }
        const body = document.createElement('span');
        body.className = 'modify-attachment-body';
        const name = document.createElement('span');
        name.className = 'modify-attachment-name';
        name.textContent = entry.name;
        body.appendChild(name);
        const size = document.createElement('span');
        size.className = 'modify-attachment-size';
        size.textContent = entry.unavailable ? msg('modify.attachments.unavailable') : formatBytes(entry.size);
        body.appendChild(size);
        chip.appendChild(body);
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'modify-attachment-remove';
        remove.disabled = locked;
        remove.setAttribute?.('aria-label', entry.file
          ? msg('modify.composer.removeFile', { name: entry.name })
          : msg('modify.composer.stopUsing', { name: entry.name }));
        const glyph = document.createElement('i');
        glyph.className = 'ph ph-x';
        glyph.setAttribute?.('aria-hidden', 'true');
        remove.appendChild(glyph);
        on(remove, 'click', event => {
          event.preventDefault?.();
          event.stopPropagation?.();
          removeEntry(entry);
        });
        chip.appendChild(remove);
        surface.list.appendChild(chip);
      }
    }
    if (surface.empty) {
      surface.empty.hidden = !state.cleared;
      surface.empty.textContent = state.cleared ? msg('modify.composer.filesCleared') : '';
    }
    if (surface.clear) {
      surface.clear.hidden = locked || entries.length === 0;
      surface.clear.disabled = locked;
    }
    if (surface.attach) {
      surface.attach.hidden = !state.enabled;
      surface.attach.disabled = !state.enabled || locked;
    }
    if (surface.input) surface.input.disabled = !state.enabled || locked;
    if (surface.dropHint) {
      surface.dropHint.hidden = !(surface.dragging && state.enabled && !locked);
    }
    surface.form?.classList?.toggle?.('is-dragover', Boolean(surface.dragging && state.enabled && !locked));
  }

  function renderAttachments(force = false) {
    if (disposed) return;
    const enabled = attachmentsEnabled();
    const entries = currentEntries();
    const cleared = selection !== null && entries.length === 0 && activeAttachments.length > 0;
    const asking = run.phase === 'asking';
    const signature = JSON.stringify({
      enabled,
      sending,
      asking,
      dragging: attachmentSurfaces.map(surface => Boolean(surface.dragging)),
      cleared,
      entries: entries.map(entry => entry.file
        ? ['new', entry.key, entry.name, entry.mime_type, entry.size, previewURLFor(entry.file)]
        : ['saved', entry.id, entry.name, entry.mime_type, entry.size, Boolean(entry.unavailable)])
    });
    if (!force && signature === attachmentSignature) return;
    attachmentSignature = signature;
    const state = { enabled, sending, asking, cleared, showBar: entries.length > 0 || cleared };
    for (const surface of attachmentSurfaces) renderSurface(surface, entries, state);
  }

  function attachFileSurfaces() {
    for (const surface of attachmentSurfaces) {
      if (surface.attach && surface.input) {
        listen(surface.attach, 'click', event => {
          event.preventDefault?.();
          if (!attachmentsEnabled() || sending || (surface.reply && run.phase === 'asking')) return;
          surface.input.click?.();
        });
        listen(surface.input, 'change', () => {
          const files = fileArray(surface.input.files);
          if (files.length && attachmentsEnabled() && !sending
            && !(surface.reply && run.phase === 'asking')) addFiles(files);
          try { surface.input.value = ''; } catch { /* not a real input */ }
        });
      }
      if (surface.clear) {
        listen(surface.clear, 'click', event => {
          event.preventDefault?.();
          clearAttachments();
        });
      }
      if (surface.form) {
        const setDragging = value => {
          if (surface.dragging === value) return;
          surface.dragging = value;
          renderAttachments();
        };
        const active = () => attachmentsEnabled() && !sending && !(surface.reply && run.phase === 'asking');
        listen(surface.form, 'dragenter', event => {
          if (!hasDroppedFiles(event) || !active()) return;
          event.preventDefault?.();
          setDragging(true);
        });
        listen(surface.form, 'dragover', event => {
          if (!hasDroppedFiles(event) || !active()) return;
          event.preventDefault?.();
          try { if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'; } catch { /* read-only */ }
          setDragging(true);
        });
        listen(surface.form, 'dragleave', event => {
          if (!surface.dragging) return;
          if (event?.relatedTarget && surface.form.contains?.(event.relatedTarget)) return;
          setDragging(false);
        });
        listen(surface.form, 'drop', event => {
          const files = dropFiles(event);
          setDragging(false);
          if (!files.length || !active()) return;
          event.preventDefault?.();
          addFiles(files);
        });
      }
    }
    const pasteFiles = event => {
      const files = clipboardFiles(event);
      if (!files.length || !attachmentsEnabled() || sending) return;
      if (event?.currentTarget === replyForm && run.phase === 'asking') return;
      event.preventDefault?.();
      addFiles(files);
    };
    listen(request, 'paste', pasteFiles);
    if (reply && reply !== request) listen(reply, 'paste', pasteFiles);
  }

  // --------------------------------------------------------------- sending

  // The answer is the admission decision, which every caller but Send itself
  // ignores. New's build hand-off is that caller: it submits the brief once and
  // has to know whether it was accepted, queued, held or refused (modify-build.js).
  async function sendDraft() {
    if (!sendable()) {
      paint();
      const unavailable = attachmentProblem();
      if (unavailable) return { kind: 'rejected', message: unavailable };
      return { kind: 'skipped', message: msg("modify.composer.thereIsNothingToSendYet") };
    }
    cancelSendWindow('');
    // Freeze first, while the words are still where the person said them.
    voice.stop();
    capturePendingSelection();
    const submitted = draft();
    // The marks belong to this send until it says otherwise, so undo cannot take
    // one back from under a request that is already carrying it.
    const carried = submitted.marks.map(mark => mark.id);
    marks.hold?.(carried);
    sending = true;
    notice = '';
    paint();
    let result;
    try {
      result = await submit(submitted);
    } catch {
      result = { kind: 'rejected', message: msg("modify.sendFailed") };
    }
    if (disposed) return { kind: 'rejected', message: msg("modify.sendFailed") };
    sending = false;
    if (result?.kind === 'accepted' || result?.kind === 'queued') {
      for (const listener of sentListeners.splice(0)) listener();
    }
    // A queued request keeps holding its marks until it leaves the queue (the
    // session gives them up then); a refused or held one hands them back.
    if (result?.kind !== 'accepted' && result?.kind !== 'queued') marks.release?.(carried);
    if (result?.kind === 'accepted') {
      // A late acceptance may already have cleared this draft and started the
      // next one, or the person may have edited it since. Clear only the exact
      // draft this answer carried away; its marks still went with the request.
      if (submitted.id === draftId) {
        if (sameSubmittedDraft(submitted)) {
          clearAccepted(submitted);
          draftId = nextDraftId();
        } else {
          removeAcceptedMarks(submitted.marks);
        }
      }
      notice = '';
    } else if (result?.kind === 'queued') {
      // The queued request takes its marks and files with it when it is finally
      // sent, so the preview stays alive for restore and the queue's release.
      clearQueuedAttachments();
      clearWords(submitted);
      draftId = nextDraftId();
      notice = '';   // the queue card over the bar says it is waiting
    } else {
      // A refusal shown elsewhere on the page is still spoken here: nothing
      // else that is announced changes while the person is on this surface.
      unseenNotice = result?.announced ? result.message : '';
      if (result?.kind === 'held' && result.selectionReview) {
        // The person saw the held reselection and sent again; let the next
        // attempt validate against the current revision. An uncertain send
        // keeps its frozen selection and revision for a same-id retry.
        if (selection !== null && selectionRevision !== activeRevision) {
          selectionRevision = activeRevision;
        }
      }
      // A definitive refusal or a reviewed hold releases the frozen submission
      // so the editable draft sees the server's current selection again. Only
      // an uncertain hold keeps it, for the identical retry it names.
      if (result?.kind === 'rejected' || result?.review || result?.selectionReview) {
        pendingSubmission = null;
      }
      notice = result?.message || (result?.kind === 'held'
        ? msg("modify.composer.heldUntilYouReviewItYour")
        : msg("modify.sendFailed"));
    }
    paint();
    return result;
  }

  // Clear only what the send carried away: text that is still exactly what was
  // submitted, and — for an accepted send — the files and marks that went with
  // it. Mark state belongs to the pen, which is why a mark whose removal has
  // not landed yet simply stays on screen.
  function clearAccepted(submitted) {
    releaseAttachmentFiles(submitted.attachments);
    selection = null;
    pendingSubmission = null;
    selectionRevision = activeRevision;
    selectionConversationId = null;
    inheritOnEmpty = false;
    clearWords(submitted);
    for (const mark of submitted.marks) marks.remove?.(mark.id);
  }

  // A preview reload only detaches a mark, and its badge number is
  // presentation. Everything else identifies what the person drew.
  function markComparisonKey(mark) {
    if (!mark || typeof mark !== 'object') return '';
    const { id, note, generation, versionSeq, gesture, rect, elements, image } = mark;
    return JSON.stringify({
      id, note: String(note ?? ''), generation, versionSeq, gesture, rect, elements, image
    });
  }

  function sameMark(left, right) {
    if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
    return markComparisonKey(left) === markComparisonKey(right);
  }

  function sameMarkList(left, right) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((mark, index) => sameMark(mark, right[index]));
  }

  // A late acceptance still takes the marks it carried; a mark edited since
  // belongs to the person and stays.
  function removeAcceptedMarks(submittedMarks) {
    const currentById = new Map(currentMarks().map(mark => [mark.id, mark]));
    for (const mark of Array.isArray(submittedMarks) ? submittedMarks : []) {
      const current = currentById.get(mark?.id);
      if (current && sameMark(mark, current)) marks.remove?.(mark.id);
    }
  }

  function sameAttachmentList(left, right) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((entry, index) => {
      const other = right[index];
      if (!entry || !other) return false;
      if (Boolean(entry.file) !== Boolean(other.file)) return false;
      return entry.file ? entry.file === other.file : String(entry.id) === String(other.id);
    });
  }

  function sameSubmittedDraft(incoming) {
    if (!incoming || typeof incoming !== 'object' || incoming.id !== draftId) return false;
    const current = draft();
    if (current.text !== String(incoming.text ?? '').trim()) return false;
    if ((current.connectionId ?? null) !== (incoming.connectionId ?? null)) return false;
    const incomingMarks = Array.isArray(incoming.marks)
      ? incoming.marks.map(mark => ({ ...mark, note: '' })) : [];
    if (!sameMarkList(current.marks, incomingMarks)) return false;
    const currentAttachments = Array.isArray(current.attachments) ? current.attachments : [];
    const incomingAttachments = Array.isArray(incoming.attachments) ? incoming.attachments : [];
    return sameAttachmentList(currentAttachments, incomingAttachments);
  }

  // A held send accepted late clears its own unchanged draft and warning, once.
  // Anything edited since it left belongs to the person and stays put.
  function acceptDraft(incoming) {
    if (!incoming || typeof incoming !== 'object' || incoming.id !== draftId) return false;
    if (!sameSubmittedDraft(incoming)) {
      if (notice === UNCERTAIN_NOTICE) {
        notice = '';
        paint();
      }
      if (unseenNotice === UNCERTAIN_NOTICE) unseenNotice = '';
      return false;
    }
    clearAccepted(incoming);
    draftId = nextDraftId();
    notice = '';
    unseenNotice = '';
    paint();
    return true;
  }

  function clearQueuedAttachments() {
    selection = null;
    pendingSubmission = null;
    selectionRevision = activeRevision;
    selectionConversationId = null;
    inheritOnEmpty = false;
  }

  function clearWords(submitted) {
    if (submitted.connectionId === connectionId) connectionId = undefined;
    if (request && request.value.trim() === submitted.text) {
      request.value = '';
      autoGrow();
      // The conversation mirrors the draft through input events.
      if (typeof Event === 'function') request.dispatchEvent?.(new Event('input', { bubbles: true }));
    }
  }

  // ---------------------------------------------------------------- chips

  // What the empty field says: what is going on, or else what it is for.
  function syncHint() {
    if (!request) return;
    const working = run.phase === 'sending' || run.phase === 'working';
    request.placeholder = connectionField === request ? msg('modify.composer.askConnection')
      : working ? msg('modify.working') : requestHint;
  }

  // Move one pill with the shared draft. A question uses the reply field for
  // its own answer, so the attachment stays with the pending change.
  function syncConnection() {
    if (!connection) return;
    // The request already has its copy while admission is in flight.
    connection.disabled = sending;
    const inChat = layout.surface === 'conversation';
    const visible = connectionId && !(inChat && run.phase === 'asking');
    const field = visible ? (inChat ? reply : request) : null;
    if (field === connectionField) return;
    connectionField?.removeAttribute('aria-describedby');
    connectionField = field;
    connection.hidden = !field;
    if (!field) return;
    if (connection.parentNode !== field.parentNode) field.before(connection);
    field.setAttribute('aria-describedby', 'modify-connection-name');
  }

  function removeConnection() {
    const field = connectionField;
    if (!field || sending) return;
    connectionId = undefined;
    paint();
    field.focus();
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function syncChips() {
    const marksNow = currentMarks();
    if (notesRegion) notesRegion.hidden = marksNow.length === 0;
    const signature = marksNow
      .map(mark => [mark.id, mark.number, mark.detached ? 'stale' : 'live'].join(':'))
      .join('|');
    if (signature === chipSignature) return;
    chipSignature = signature;
    for (const chip of chipElements) chip.remove?.();
    chipElements = [];
    for (const mark of marksNow) {
      const chip = buildChip(mark);
      if (!chip) continue;
      chipElements.push(chip);
      notesRegion?.appendChild?.(chip);
    }
  }

  function buildChip(mark) {
    const chip = cloneChipTemplate();
    if (!chip) return null;
    chip.dataset.markId = mark.id;
    chip.classList.toggle('is-stale', Boolean(mark.detached));
    const label = chip.querySelector?.('[data-mark-label]');
    if (label) {
      label.textContent = String(mark.number);
      label.setAttribute('aria-label', msg("modify.composer.markLabel", { number: mark.number }));
      label.setAttribute('title', msg("modify.composer.insertMarkLabel", { number: mark.number }));
      on(label, 'click', event => {
        event.preventDefault?.();
        pointAt(mark);
      });
    }
    const remove = chip.querySelector?.('[data-mark-remove]');
    if (remove) {
      remove.setAttribute('aria-label', msg("modify.composer.removeMark", { number: mark.number }));
      on(remove, 'click', event => {
        event.preventDefault?.();
        event.stopPropagation?.();
        marks.remove?.(mark.id);
      });
    }
    return chip;
  }

  function cloneChipTemplate() {
    const template = chipTemplate?.content?.firstElementChild;
    if (template?.cloneNode) return template.cloneNode(true);
    return null;
  }

  // A chip is the fast way to say which mark a sentence is about: it pulses the
  // mark where it is drawn and writes the phrase the agent can be expected to
  // read ("mark 2"), once.
  function pointAt(mark) {
    pulseMark?.(mark.id);
    marks.highlight?.(mark.id);
    insertReference(mark);
    paint();
  }

  function insertReference(mark) {
    if (!request) return;
    const phrase = msg("modify.composer.markReference", { number: mark.number });
    const text = String(request.value ?? '');
    const named = new RegExp('\\b' + phrase.replace(/ /g, '\\s+') + '\\b', 'i');
    if (named.test(text)) return;
    const caret = Number.isFinite(request.selectionStart) ? request.selectionStart : text.length;
    const before = text.slice(0, caret);
    const after = text.slice(caret);
    const lead = before && !/\s$/.test(before) ? ' ' : '';
    const insertion = lead + phrase + ' ';
    request.value = before + insertion + after;
    const at = before.length + insertion.length;
    request.setSelectionRange?.(at, at);
    autoGrow();
  }

  // --------------------------------------------------------------- size

  // One line until the words need more, five lines at most: the pill grows
  // upward rather than covering the artifact, and then the field scrolls.
  function autoGrow() {
    if (!request?.style) return;
    // Measure from the natural height, not the last one set, or a field that
    // was emptied would keep the height of the message that left it.
    request.style.height = 'auto';
    const height = request.scrollHeight;
    if (!Number.isFinite(height) || height <= 0) return;
    const wanted = Math.min(height, AUTO_GROW_MAX_PX);
    request.style.height = wanted + 'px';
    request.style.overflowY = height > AUTO_GROW_MAX_PX ? 'auto' : 'hidden';
  }

  // --------------------------------------------------------------- dictation

  function writeRequest(text) {
    if (request && request.value !== text) request.value = text;
    autoGrow();
    paint();
  }

  function toggleDictation() {
    if (!speech.recognition) {
      notice = speech.reason;
      paint();
      return;
    }
    if (voice.listening) {
      voice.stop();
      if (disclosure) disclosure.hidden = true;
      return;
    }
    // The browser's speech service may receive the audio: said once, with the
    // first use, and remembered on this device. It is the only reason the
    // speech line is ever shown.
    if (disclosure) disclosure.hidden = !speechNotice();
    notice = '';
    voiceNotice = '';
    // Talking does not need the pen, and the pen owns the artifact surface.
    setPen?.(false);
    // Dictation goes into the field, so it is the thing to point the person at
    // where the pointer has no keyboard to raise.
    openComposer?.();
    voice.listen(REQUEST_TARGET);
    paint();
  }

  // Whether this is the first dictation on this device, remembered so the
  // disclosure is shown once rather than every time.
  function speechNotice() {
    try {
      if (window.localStorage?.getItem(SPEECH_NOTICE_KEY) === 'shown') return false;
      window.localStorage?.setItem(SPEECH_NOTICE_KEY, 'shown');
    } catch {
      // Storage can be unavailable; the notice is still shown this once.
    }
    return true;
  }

  function applyDictationState(state) {
    if (disposed) return;
    captionState = state;
    // The pill's Mic is pressed while it is listening, so the control and the
    // caption cannot disagree about whether the microphone is open.
    micButton?.setAttribute?.('aria-pressed', String(state.listening));
    // The speech notice belongs to the microphone being open: it goes when it
    // closes, and whether it appears again on the next press is the once-per-
    // device rule below.
    if (disclosure && !state.listening) disclosure.hidden = true;
    renderCaption();
  }

  function showVoiceNotice(message) {
    if (disposed) return;
    voiceNotice = message;
    renderCaption();
  }

  function spokenCommand({ kind }) {
    if (kind === 'send') startSendWindow();
  }

  // "send it" waits one second, visibly, so a misheard phrase cannot send a
  // request the person did not mean.
  function startSendWindow() {
    cancelSendWindow('');
    sendWindow = setTimeout(() => {
      sendWindow = null;
      renderCaption();
      void sendDraft();
    }, SEND_WINDOW_MS);
    renderCaption();
  }

  function cancelSendWindow(message) {
    if (sendWindow !== null) clearTimeout(sendWindow);
    sendWindow = null;
    if (message) notice = message;
    renderCaption();
    paint();
  }

  function sendWindowCancelQuietly() {
    if (sendWindow === null) return;
    clearTimeout(sendWindow);
    sendWindow = null;
    renderCaption();
  }

  // --------------------------------------------------------------- caption

  function captionText() {
    if (sendWindow !== null) return msg("modify.composer.sendingInASecondCancelTo");
    if (voiceNotice) return voiceNotice;
    return captionState.listening ? captionState.text : '';
  }

  function renderCaption() {
    if (!caption) return;
    const words = captionText();
    caption.hidden = disposed || (!captionState.listening && !words);
    caption.classList.toggle('is-listening', captionState.listening);
    stopDictation.hidden = !captionState.listening;
    cancelDictationSend.hidden = sendWindow === null;
    listeningLabel.hidden = !captionState.listening || Boolean(words);
    captionWords.textContent = words;
    caption.style?.setProperty?.('--modify-level', captionState.level.toFixed(2));
  }

  // --------------------------------------------------------------- painting

  function paint() {
    if (disposed) return;
    syncConnection();
    syncHint();
    const snapshot = draft();
    const ready = sendable(snapshot);
    if (replySend) replySend.disabled = run.phase !== 'asking' && !ready;
    const working = run.phase === 'working' || run.phase === 'asking';
    if (sendButton) {
      // Send has no visible word, so the label lives where an icon-only control
      // is read: its accessible name, its tooltip and the queue dot that says
      // the press would queue rather than send.
      const label = working ? QUEUE_LABEL : SEND_LABEL;
      sendButton.setAttribute('aria-label', label);
      sendButton.setAttribute('title', label);
      sendButton.classList.toggle('is-queued', working);
      sendButton.disabled = !ready;
      sendButton.setAttribute('aria-disabled', String(!ready));
    }
    renderAttachments();
    // A live region: rewrite it only when the words change, or a screen reader
    // may read the same sentence again on every keystroke.
    const line = sending ? msg("modify.sending") : (notice || hint(snapshot));
    if (status && status.textContent !== line) status.textContent = line;
    status?.classList.toggle('sr-only', line !== '' && line === unseenNotice);
    renderCaption();
  }

  // --------------------------------------------------------------- service

  function setLayout(next = {}) {
    layout = { ...layout, ...next };
    const inModifyArtifact = layout.intent === 'modify' && layout.surface === 'artifact';
    if (!inModifyArtifact) {
      // Leaving Modify, or opening the conversation, ends dictation rather than
      // leaving a microphone open behind another surface.
      cancelDictation();
    }
    paint();
    if (inModifyArtifact && connectionId) autoGrow();
  }

  // Close the microphone and take back a spoken send. The words stay in the draft.
  function cancelDictation() {
    voice.cancel();
    voiceNotice = '';
    sendWindowCancelQuietly();
  }

  function setMarks(state) {
    if (state) {
      markState = {
        generation: state.generation ?? null,
        versionSeq: state.versionSeq ?? null,
        resolving: Boolean(state.resolving),
        marks: Array.isArray(state.marks) ? state.marks : []
      };
    }
    syncChips();
    paint();
  }

  function setRun(next = {}) {
    run = {
      phase: next.phase ?? 'idle',
      queued: Boolean(next.queued),
      pending: Array.isArray(next.pending) ? next.pending : []
    };
    if (run.phase === 'asking') voice.stop();
    paint();
  }

  function restoreDraft(incoming) {
    if (!incoming || typeof incoming !== 'object') return false;
    // Never overwrite a draft the person is writing; restoring is for a draft
    // this composer itself lost (a held request, a failure, a surface swap).
    if (!restoreTargetIsEmpty() && incoming.id !== draftId) return false;
    voice.cancel();
    // The draft is the person's again, and so are the marks it was holding.
    marks.release?.((Array.isArray(incoming.marks) ? incoming.marks : []).map(mark => mark?.id));
    if (request) request.value = incoming.text ?? '';
    connectionId = incoming.connectionId;
    draftId = incoming.id ?? nextDraftId();
    if (Array.isArray(incoming.attachments)) {
      const restored = [];
      for (const raw of incoming.attachments) {
        if (!raw || typeof raw !== 'object') continue;
        if (raw.file && typeof raw.file === 'object') {
          const descriptor = attachmentFileDescriptor(raw.file);
          const name = String(raw.name ?? descriptor?.name ?? raw.file.name ?? '');
          const mime = attachmentMimeType(name, raw.mime_type ?? raw.file.type);
          const sizeValue = Number.isFinite(Number(raw.size)) ? Number(raw.size) : (Number(raw.file.size) || 0);
          if (isImageAttachment({ name, mime_type: mime })) previewURLFor(raw.file, true);
          restored.push({
            key: 'file-' + (++draftFileSerial),
            file: raw.file,
            name: name || msg('modify.attachments.unnamedFile'),
            mime_type: mime,
            size: Number.isFinite(sizeValue) && sizeValue >= 0 ? sizeValue : 0
          });
        } else if (raw.id !== undefined && raw.id !== null && raw.id !== '') {
          const id = String(raw.id);
          const known = knownAttachments.get(id);
          const base = known || normalizeSummary(raw) || { id, name: id, mime_type: '', size: 0 };
          const unavailable = Boolean(base.unavailable || raw.unavailable);
          if (unavailable && !known?.unavailable) {
            knownAttachments.set(id, { ...base, id, unavailable: true });
          }
          restored.push({
            id,
            name: base.name,
            mime_type: base.mime_type,
            size: base.size,
            ...(unavailable ? { unavailable: true } : {})
          });
        }
      }
      const keptPreviews = new Set(restored.filter(entry => entry.file)
        .map(entry => previewURLFor(entry.file)).filter(Boolean));
      for (const entry of selection || []) {
        if (!entry.file) continue;
        const url = previewURLFor(entry.file);
        if (!url || !keptPreviews.has(url)) releasePreview(entry.file);
      }
      selection = restored;
      pendingSubmission = null;
      const revision = Number(incoming.attachmentRevision);
      selectionRevision = Number.isFinite(revision) ? revision : activeRevision;
      selectionConversationId = conversationId;
      inheritOnEmpty = false;
    } else {
      for (const entry of selection || []) if (entry.file) releasePreview(entry.file);
      selection = null;
      pendingSubmission = null;
      selectionRevision = activeRevision;
      selectionConversationId = null;
      inheritOnEmpty = false;
    }
    notice = '';
    voiceNotice = '';
    autoGrow();
    renderAttachments(true);
    paint();
    // The conversation's reply is the same draft (Exh-xj41) and follows the
    // field's input events, so a restore is announced the way typing is.
    if (typeof Event === 'function') request?.dispatchEvent?.(new Event('input', { bubbles: true }));
    return true;
  }

  // A refusal held only to be spoken stops being true without a new send, when
  // a key is saved elsewhere.
  function forgetUnseenNotice() {
    if (!unseenNotice) return;
    if (notice === unseenNotice) notice = '';
    unseenNotice = '';
    paint();
  }

  // Calls `listener` once, when a draft next leaves: accepted or queued, from
  // whichever place it was written.
  function onceSent(listener) {
    sentListeners.push(listener);
  }

  function enterSends(event) {
    if (event.key !== 'Enter' || event.shiftKey) return;
    // Never take Enter away from an input method that is composing.
    if (event.isComposing || event.keyCode === 229) return;
    event.preventDefault?.();
    void sendDraft();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    sendWindowCancelQuietly();
    voice.dispose();
    for (const entry of selection || []) if (entry.file) releasePreview(entry.file);
    selection = null;
    pendingSubmission = null;
    for (const cleanup of cleanups.splice(0)) cleanup();
    for (const chip of chipElements) chip.remove?.();
    chipElements = [];
    if (caption) caption.hidden = true;
  }

  return {
    setLayout, cancelDictation, setMarks, setRun, restoreDraft, acceptDraft, sendDraft,
    onceSent, forgetUnseenNotice,
    setAttachments, markAttachmentsUnavailable, reuseAttachments,
    hasDraftAttachments: () => selection !== null || Boolean(pendingSubmission?.attachments?.length),
    hasConnection: () => !!connectionId, dispose
  };
}
