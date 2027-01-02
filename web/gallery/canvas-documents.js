import './gallery-picture-cache.js';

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
    if (!doc?.body?.hasAttribute('data-canvas-window')) return report(false);
    if (doc.documentElement.dataset.pictureSession !== session) {
      retire();
      return;
    }
    if (doc.body.hasAttribute('data-canvas-glance')) hasGlance = doc.body.dataset.canvasGlance === 'true';
    report(true);
  }
  // A running artifact can answer the viewer's document check before
  // subresources finish. Load still covers first-use reviews and failures.
  frame.addEventListener('jigsmith:canvas-ready', checkViewer);
  frame.addEventListener('load', checkViewer);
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
    dispose: () => clearTimeout(timeout),
    canRelease: () => frame.contentDocument?.dispatchEvent(new Event('jigsmith:canvas-release', { cancelable: true })) !== false,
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
