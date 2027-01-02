import './gallery-picture-cache.js';
import { watchStateChanges } from './state-feed.js';

const session = document.documentElement.dataset.pictureSession;
function retire() {
  document.documentElement.hidden = true;
  location.reload();
}

// Keep all authority inside Jigsmith's existing pages. A glance is a
// read-only gallery preview. A window is a viewer with its own isolated
// guest, state transport, access checks and consent prompts.
export function artifactURL(item) {
  return '/artifacts/' + encodeURIComponent(item.id);
}

// One stream serves the whole canvas. Rebuild its bounded list when
// windows join or leave. The server's ready event catches up with edits
// during the handoff. Coalesce viewers restored in the same burst.
const followers = new Map();
let stream, connectTimer;
function membershipChanged() {
  stream?.stop();
  stream = null;
  clearTimeout(connectTimer);
  if (followers.size) connectTimer = setTimeout(connectWindows, 40);
}

function connectWindows() {
  const slots = [...followers.values()];
  const url = new URL('/api' + artifactURL(slots[0].item) + '/state/events', location.origin);
  for (const slot of slots.slice(1)) url.searchParams.append('also', slot.item.id);
  function notify(index, handler) {
    for (const [i, slot] of slots.entries()) {
      if (index !== undefined && i !== index) continue;
      if (slot.frame.contentDocument === slot.doc) slot.handlers[handler]();
    }
  }
  stream = watchStateChanges({
    url: url.pathname + url.search,
    request: (path, { signal }) => window.apiStateStream(path, { signal, headers: { 'X-Jigsmith-Canvas': 'true' } }),
    onChange: index => notify(index, 'onChange'),
    onSetup: index => notify(index, 'onSetup'),
  });
}

export async function getGlance(item, signal, image = true) {
  const headers = { 'HX-Request': 'true', 'X-Jigsmith-Canvas': 'true' };
  if (session) headers['X-Jigsmith-Gallery-Session'] = session;
  if (image && window.CSSScopeRule) headers['X-Jigsmith-Preview'] = 'true';
  const response = await window.apiFetch(artifactURL(item) + '/widget/viewer/open', {
    signal, headers, redirect: 'error', cache: 'no-store',
  });
  if (response.status === 401) retire();
  if (!response.ok || response.status === 204) return null;
  const fragment = document.createElement('template');
  fragment.innerHTML = await response.text();
  const template = fragment.content.querySelector('template[data-widget-preview]');
  const node = template?.content.firstElementChild;
  if (node) node.dataset.canvasRevision = response.headers.get('X-Jigsmith-Canvas-Revision') || '';
  return node;
}

export function mountViewer(item, container, ready) {
  const frame = document.createElement('iframe');
  frame.title = item.title;
  frame.src = artifactURL(item) + '?canvas=1';
  let reported, compared, hasGlance;
  const timeout = setTimeout(() => report(false), 15000);
  function report(success) {
    clearTimeout(timeout);
    if (!frame.isConnected || reported === success) return;
    reported = success;
    ready(success);
  }
  function checkViewer() {
    if (!frame.isConnected) return;
    const doc = frame.contentDocument;
    if (followers.has(frame) && followers.get(frame).doc !== doc) unfollow();
    if (!doc?.body?.hasAttribute('data-canvas-window')) return report(false);
    if (doc.documentElement.dataset.pictureSession !== session) {
      retire();
      return;
    }
    // A module download can fail without failing the iframe's load event.
    if (doc.body.dataset.canvasHost === 'starting') return;
    if (doc.body.dataset.canvasHost !== 'ready') return report(false);
    if (doc.body.hasAttribute('data-canvas-glance')) hasGlance = doc.body.dataset.canvasGlance === 'true';
    report(true);
  }
  // A running artifact can answer the viewer's document check before
  // subresources finish. Load still covers first-use reviews and failures.
  frame.addEventListener('jigsmith:canvas-ready', checkViewer);
  frame.addEventListener('load', checkViewer);
  frame.addEventListener('jigsmith:canvas-follow', event => {
    const doc = frame.contentDocument;
    if (!doc?.body?.hasAttribute('data-canvas-window') || doc.documentElement.dataset.pictureSession !== session) return;
    event.detail.feed = { connected: () => stream?.connected() };
    followers.set(frame, { frame, doc, item, handlers: event.detail });
    membershipChanged();
  });
  function unfollow() {
    if (followers.delete(frame)) membershipChanged();
  }
  // A visible tab can still contain a covered, tiny or offscreen window.
  // Hit-test only when a review is about to be shown, and retry only
  // after the surface settles. A running guest never needs polling.
  let foreground = false, waiting = false;
  frame.addEventListener('jigsmith:canvas-review', event => {
    waiting = !foreground;
    if (foreground) {
      const { x, y, width, height } = frame.getBoundingClientRect();
      waiting = document.elementFromPoint(x + width / 2, y + height / 2) !== frame;
    }
    if (waiting) event.preventDefault();
  });
  container.replaceChildren(frame);
  return {
    get hasGlance() { return hasGlance; },
    setForeground(value) {
      foreground = value;
      if (!foreground || !waiting) return;
      waiting = false;
      frame.contentDocument?.dispatchEvent(new Event('jigsmith:canvas-settled'));
    },
    dispose() {
      clearTimeout(timeout);
      unfollow();
    },
    canRelease: () => frame.contentDocument?.dispatchEvent(new Event('jigsmith:canvas-release', { cancelable: true })) !== false,
    flush() {
      const detail = {};
      frame.contentDocument?.dispatchEvent(new CustomEvent('jigsmith:canvas-flush', { detail }));
      return detail.pending;
    },
    takeChanges(preview) {
      const body = frame.contentDocument?.body;
      if (!body) return false;
      const revision = body.dataset.canvasRevision;
      const stale = revision && revision !== compared && revision !== preview?.dataset.canvasRevision;
      compared = revision;
      const changed = body.hasAttribute('data-canvas-changed');
      body.removeAttribute('data-canvas-changed');
      return stale || changed;
    },
  };
}
