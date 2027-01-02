import { managesGallerySession } from './gallery-picture-cache.js';

const session = document.documentElement.dataset.pictureSession;
function retire() {
  document.documentElement.hidden = true;
  location.reload();
}

// The gallery login guard normally covers account changes, including
// cached pages. HTTP development origins cannot use the picture cache.
if (!managesGallerySession) {
  window.addEventListener('pagehide', event => {
    if (event.persisted) document.documentElement.hidden = true;
  });
  window.addEventListener('pageshow', event => { if (event.persisted) retire(); });
  if (session) document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState !== 'visible') return;
    const root = document.documentElement;
    root.classList.add('checking-gallery-login');
    try {
      const response = await window.apiFetch('/gallery/session', {
        method: 'HEAD', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(3000),
      });
      if (response.status === 204 && response.headers.get('X-Jigsmith-Gallery-Session') === session) {
        root.classList.remove('checking-gallery-login');
        return;
      }
    } catch { /* Re-enter the authenticated listing if the check failed. */ }
    retire();
  });
}

// Keep all authority inside Jigsmith's existing pages. A glance is a
// read-only gallery preview. A window is a viewer with its own isolated
// guest, state transport, access checks and consent prompts.
export function artifactURL(item) {
  return '/artifacts/' + encodeURIComponent(item.id);
}

export async function getGlance(item, signal, image = true) {
  const headers = { 'HX-Request': 'true' };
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
  return template?.content.firstElementChild;
}

export function mountViewer(item, container, ready) {
  const frame = document.createElement('iframe');
  frame.title = item.title;
  frame.src = artifactURL(item) + '?canvas=1';
  let reported;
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
    report(true);
  }
  // A running artifact can answer the viewer's document check before
  // subresources finish. Load still covers first-use reviews and failures.
  frame.addEventListener('jigsmith:canvas-ready', checkViewer);
  frame.addEventListener('load', checkViewer);
  container.replaceChildren(frame);
  return {
    dispose: () => clearTimeout(timeout),
    canRelease: () => frame.contentDocument?.dispatchEvent(new Event('jigsmith:canvas-release', { cancelable: true })) !== false,
    takeChanges() {
      const body = frame.contentDocument?.body;
      if (!body?.hasAttribute('data-canvas-changed')) return false;
      body.removeAttribute('data-canvas-changed');
      return true;
    },
  };
}
