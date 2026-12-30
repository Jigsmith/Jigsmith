import { eventScope } from './event-scope.js';
import { clearSavedPictures, loadPicture, pictureAccess, savePicture } from './gallery-picture-cache.js';

// Only static images can return without a new render. Live documents always
// reload, even if their previous pixels are available for the handoff.
const pictures = new Map();
let generation = 0;
const previewMedia = ['(prefers-color-scheme: dark)', '(forced-colors: active)']
  .map(query => window.matchMedia?.(query)).filter(Boolean);

export function clearGalleryPreviews() {
  clearSavedPictures();
  generation++;
  pictures.clear();
}

export function previewKey(well) {
  if (!well.dataset.widgetKey) return '';
  return generation + '/' + well.dataset.widgetKey;
}

export function keepPreview(widget) {
  const { key, node, well } = widget;
  if (!key || key !== previewKey(well) || widget.fallback) return false;
  // The owner's default palette can change independently of the artifact.
  if (node.tagName !== 'IMG' || node.dataset?.themedImage !== undefined || !node.complete || !node.naturalWidth) return false;
  pictures.delete(key);
  pictures.set(key, node);
  if (pictures.size > 256) pictures.delete(pictures.keys().next().value);
  return true;
}

function viewport(well) {
  // The Studio theme adds a one-pixel border on each side of the card.
  // Bind to the allocated column so switching themes can still show the
  // last picture while the new document paints.
  const width = well.closest('.card')?.offsetWidth ?? well.clientWidth;
  return [width, well.clientHeight, devicePixelRatio, ...previewMedia.map(media => media.matches)].join('/');
}

// The node comes from a fresh listing or owner/recipient access check.
export function takePreview(widget, node = widget.node) {
  const { key, well } = widget;
  const picture = pictures.get(key);
  if (!picture || node.tagName !== 'IMG' || key !== previewKey(well)) return;
  pictures.delete(key);
  picture.alt = node.alt;
  return picture;
}

const accessByFrame = new WeakMap();

function canvasFor(bitmap, well, size, previous = false) {
  const scale = Math.min(devicePixelRatio, 2);
  const width = bitmap.displayWidth ?? bitmap.width;
  const height = bitmap.displayHeight ?? bitmap.height;
  if (!width || !height || width * height > 1024 * 1024 ||
      Math.abs(width - well.clientWidth * scale) > (previous ? 2 + 2 * scale : 2) ||
      Math.abs(height - well.clientHeight * scale) > 2) return;
  if (previous && bitmap.tagName === 'CANVAS') return bitmap;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.dataset.viewport = size;
  const context = canvas.getContext('2d');
  if (!context) return;
  context.drawImage(bitmap, 0, 0);
  return canvas;
}

// Claim the listing key even for an initially distant card. A later scroll
// can save a fresh capture, but must never disclose old pixels on its own.
export function claimPreview(frame, well) {
  if (frame?.tagName !== 'IFRAME' || !well.dataset.pictureKey) return;
  accessByFrame.set(frame, pictureAccess(well));
  return true;
}

export async function preparePreview(frame, well, template) {
  claimPreview(frame, well);
  const access = await accessByFrame.get(frame);
  if (!access || access.started || frame.classList.contains('widget-ready')) return;
  access.started = true;
  const size = viewport(well);
  const key = previewKey(well);
  return loadPicture(access, size).then(saved => {
    if (!saved) return;
    const { bitmap, expiresIn, signal } = saved;
    try {
      if (signal.aborted || !well.isConnected || (frame.parentNode !== well && template?.parentNode !== well) || key !== previewKey(well) ||
          frame.classList.contains('widget-ready') || well.classList.contains('widget-failed') ||
          size !== viewport(well)) return;
      const canvas = canvasFor(bitmap, well, size, true);
      if (!canvas) return;
      canvas.className = 'card-widget-previous';
      canvas.setAttribute('aria-hidden', 'true');
      const events = eventScope();
      const cancelDeadline = pictureDeadline(frame, expiresIn, remove);
      const observer = window.ResizeObserver && new ResizeObserver(checkSize);
      function checkSize() {
        if (canvas.dataset.viewport !== viewport(well)) remove();
      }
      function resolved() {
        // Health can precede the final data. On failure reveal the fallback
        // immediately. Otherwise wait for the draw signal or the short cap.
        if (!frame.classList.contains('widget-ready')) remove();
      }
      function remove() {
        cancelDeadline();
        observer?.disconnect();
        events.disconnect();
        // A slow frame can still be transparent when the picture expires.
        // Restore its normal monogram until the guest reports health.
        if (canvas.parentNode === well && !frame.classList.contains('widget-ready')) {
          well.classList.remove('has-frame');
        }
        canvas.remove();
      }
      events.on(signal, 'abort', remove);
      observer?.observe(well);
      for (const media of previewMedia) events.on(media, 'change', remove);
      events.on(window, 'resize', checkSize);
      events.on(frame, '__avresolved', resolved);
      events.on(frame, 'jigsmith:widget-dispose', remove);
      events.on(frame, 'jigsmith:widget-picture', remove);
      well.classList.add('has-frame');
      (frame.parentNode === well ? frame : template).before(canvas);
      return true;
    } finally {
      bitmap.close?.();
    }
  }).catch(() => {}); // A miss leaves the live render in charge.
}

function afterPaint() {
  return new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done))));
}

// The guest reports health from an animation frame. A busy tab can run
// the timeout just before delivering that message, leaving a blank card
// for one paint. Give it that paint, bounded by expiry even if drawing stops.
function pictureDeadline(frame, expiresIn, remove) {
  let active = true;
  const deadline = setTimeout(async () => {
    if (!frame.classList.contains('widget-ready') && !document.hidden) await afterPaint();
    // A draw, failure or expiry can finish the handoff during that paint.
    if (active) remove();
  }, 500);
  const expiry = setTimeout(remove, Math.min(expiresIn, 750));
  return () => {
    active = false;
    clearTimeout(deadline);
    clearTimeout(expiry);
  };
}

export async function firstScreen(templates, mount) {
  const shown = await Promise.all(templates.map(async ({ frame, well, template }) => {
    if (!well.isConnected) return;
    if (await preparePreview(frame, well, template)) return true;
    mount(template);
  }));
  // Give the browser a paint before the burst of iframe mounts. The
  // bootstrap timer still starts the frames if this tab stops painting.
  if (shown.some(Boolean)) await afterPaint();
}

// Returning cards get new credentials individually. Keep each frame inert
// until its authorized picture gets a paint, or start it at once on a miss.
export function returnPreview(frame, well, template, mount) {
  const timer = setTimeout(mount, 240);
  preparePreview(frame, well, template)
    .then(shown => shown && afterPaint())
    .finally(() => { clearTimeout(timer); mount(); });
}

// Ask exactly this opaque frame for one bitmap. No guest markup, URLs or
// instructions are interpreted on the app origin. The port is scoped to
// this mount, and its reply is just as untrusted as the original artwork.
export async function capturePreview(frame, well) {
  if (!window.ImageBitmap || !window.MessageChannel) return;
  const access = await accessByFrame.get(frame);
  if (!access) return;
  // Let the live screen paint before asking guests to measure and serialize
  // their layouts. Other cards may still be handing off their placeholders.
  await new Promise(resolve => requestAnimationFrame(() => {
    if (window.requestIdleCallback) requestIdleCallback(resolve, { timeout: 80 });
    else requestAnimationFrame(resolve);
  }));
  if (!well.isConnected || frame.parentNode !== well || !frame.classList.contains('widget-ready')) return;
  const { port1, port2 } = new MessageChannel();
  const size = viewport(well);
  const timer = setTimeout(close, 2500);
  function close() {
    clearTimeout(timer);
    port1.close();
    frame.removeEventListener('jigsmith:widget-dispose', close);
  }
  frame.addEventListener('jigsmith:widget-dispose', close);
  port1.onmessage = ({ data }) => {
    close();
    const bitmap = data?.bitmap;
    if (!(bitmap instanceof ImageBitmap)) return;
    try {
      if (data.id !== well.dataset.widgetKey || frame.parentNode !== well || !well.isConnected ||
          !frame.classList.contains('widget-ready') || size !== viewport(well)) return;
      const canvas = canvasFor(bitmap, well, size);
      if (!canvas) return;
      // Encode off-DOM. The sandbox stays visible and continues updating.
      savePicture(access, canvas).catch(() => {});
    } finally {
      bitmap.close();
    }
  };
  // A sandboxed document has an opaque origin. Send only the empty return
  // channel and the name of the request, never state or a credential.
  frame.contentWindow.postMessage('jigsmith:glance', '*', [port2]);
}
