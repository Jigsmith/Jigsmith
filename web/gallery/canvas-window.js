// The trusted viewer still owns its own consent dialogs, relay and saved
// data. Load only the controllers present in this version of the page.
import { Application } from '../stimulus/stimulus.js';
import { observePageWrites } from './api-module.js';
import ModalController from './modal-controller.js';
import AccessReviewController from './access-review-controller.js';
import './detail.js';

// Keep each permission or account decision alive even if its prompt closes.
// Running a relay request or inference also uses POST, but those calls belong
// to the guest and must not keep a window open indefinitely.
observePageWrites((path, request) => {
  if (/^\/api\/artifacts\/[^/]+\/(relay|inference|opened)(\?|$)/.test(path)) return;
  const hold = event => event.preventDefault();
  const release = () => document.removeEventListener('jigsmith:canvas-release', hold);
  document.addEventListener('jigsmith:canvas-release', hold);
  request.then(release, release);
});

// Share the enclosing canvas's session renewal, without starting a second
// SDK or a second set of controllers in each window. The API client still
// checks this viewer's own server-rendered user before and after renewal.
async function connectSession() {
  if (!document.querySelector('meta[name="clerk-publishable-key"]')) return;
  const board = window.frameElement?.ownerDocument;
  if (board?.documentElement.hasAttribute('data-canvas') && board.defaultView.JigsmithClerk) {
    window.JigsmithClerk = board.defaultView.JigsmithClerk;
    return;
  }
  // An embedded-view URL may also be opened in a tab of its own.
  const { clerkClientAfterLoad } = await import('./clerk-client.js');
  clerkClientAfterLoad().catch(() => {});
}

// A guest can save from its very first script. Start it only after the
// host module and its classic credential and state clients have loaded.
// The review and relay controllers own their own deferred frame URLs.
async function start() {
  const body = document.body;
  const guest = document.getElementById('live-artifact-frame');
  body.dataset.canvasHost = 'starting';
  const [connections, relay] = await Promise.all([
    document.querySelector('#access-review') && import('./connections-controller.js'),
    body.matches('[data-controller~="relay-host"]') && import('./relay-host-controller.js'),
    connectSession(),
  ]);
  const app = Application.start();
  app.register('modal', ModalController);
  app.register('access-review', AccessReviewController);
  if (connections) app.register('connections', connections.default);
  if (relay) app.register('relay-host', relay.default);
  // Writable guests identify themselves to detail.js before becoming
  // interactive. A first-use review deliberately has no guest yet.
  if (!STATE_WRITABLE || guest.dataset.reviewSrc) body.dataset.canvasHost = 'ready';
  if (guest.dataset.canvasSrc) {
    guest.src = guest.dataset.canvasSrc;
    delete guest.dataset.canvasSrc;
  } else if (guest.dataset.reviewSrc) {
    window.frameElement?.dispatchEvent(new Event('jigsmith:canvas-ready'));
  }
}

if (window.apiFetch && window.apiStateFetch && window.JigsmithState?.write) {
  start().catch(() => {
    document.body.dataset.canvasHost = 'failed';
    window.frameElement?.dispatchEvent(new Event('jigsmith:canvas-ready'));
  });
}
