import { eventScope } from './event-scope.js';
import { clearSavedPictures, loadPicture, pictureAccess, savePicture } from './gallery-picture-cache.js';

// One visit is one gallery document, including its space and search swaps.
// Only detached pictures live here. No browsing contexts, storage or network.
// Budget roughly 64 MiB of RGBA pixels, with a separate cap for vector images.
const pictures = new Map();
let pixels = 0;
let generation = 0;

// The same media changes that invalidate a canvas must trigger a size check.
export const previewMedia = ['(prefers-color-scheme: dark)', '(forced-colors: active)']
  .map(query => window.matchMedia?.(query)).filter(Boolean);

export function clearGalleryPreviews() {
  clearSavedPictures();
  generation++;
  pictures.clear();
  pixels = 0;
}

function forget(key) {
  const previous = pictures.get(key);
  if (previous) pixels -= previous.cost;
  pictures.delete(key);
}

export function previewKey(well) {
  if (!well.dataset.widgetKey) return '';
  return generation + '/' + well.dataset.widgetKey;
}

export function keepPreview(widget) {
  const { key, node, well } = widget;
  if (!key || key !== previewKey(well) || widget.fallback) return false;
  const vector = node.tagName === 'IMG';
  if (vector ? !(node.complete && node.naturalWidth) : node.tagName !== 'CANVAS') return false;
  forget(key);
  const cost = vector ? 300 * 150 : node.width * node.height;
  pictures.set(key, { node, cost });
  pixels += cost;
  while (pixels > 16 * 1024 * 1024 || pictures.size > 256) forget(pictures.keys().next().value);
  return true;
}

export function fitsPreview(canvas, well) {
  return canvas.dataset.viewport === viewport(well);
}

function viewport(well) {
  return [well.clientWidth, well.clientHeight, devicePixelRatio, ...previewMedia.map(media => media.matches)].join('/');
}

// The node comes from a fresh listing or owner/recipient access check.
export function takePreview(widget, node = widget.node) {
  const { key, well } = widget;
  const cached = pictures.get(key);
  if (!cached || key !== previewKey(well)) return;
  forget(key);
  const picture = cached.node;
  const title = node.title || node.alt;
  if (picture.tagName === 'IMG') {
    picture.alt = title;
  } else {
    if (!fitsPreview(picture, well)) return;
    picture.setAttribute('aria-label', title);
  }
  return picture;
}

// The disk picture is a temporary placeholder. Never put it into the
// same-visit map or let it supply pixels for a new encrypted record.
const accessByFrame = new WeakMap();

function canvasFor(bitmap, well, size) {
  const scale = Math.min(devicePixelRatio, 2);
  const width = bitmap.displayWidth ?? bitmap.width;
  const height = bitmap.displayHeight ?? bitmap.height;
  if (!width || !height || width * height > 1024 * 1024 ||
      Math.abs(width - well.clientWidth * scale) > 2 ||
      Math.abs(height - well.clientHeight * scale) > 2) return;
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
  const access = pictureAccess(well);
  if (access) accessByFrame.set(frame, access);
}

export function preparePreview(frame, well, template) {
  claimPreview(frame, well);
  const access = accessByFrame.get(frame);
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
      const canvas = canvasFor(bitmap, well, size);
      if (!canvas) return;
      canvas.className = 'card-widget-previous';
      canvas.setAttribute('aria-hidden', 'true');
      // Remove on either successful completion or failure. A slow or no
      // longer compatible document must always regain its ordinary fallback.
      const events = eventScope();
      const timer = setTimeout(remove, Math.min(expiresIn, 6000));
      const observer = window.ResizeObserver && new ResizeObserver(checkSize);
      function checkSize() {
        if (!fitsPreview(canvas, well)) remove();
      }
      function resolved() {
        // A glance may opt in only for some states. Never cover a healthy
        // frame indefinitely if it skips its completion signal this time.
        if (frame.classList.contains('widget-ready')) readyTimer = setTimeout(remove, 150);
        else remove();
      }
      let readyTimer;
      function remove() {
        clearTimeout(timer);
        clearTimeout(readyTimer);
        observer?.disconnect();
        events.disconnect();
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
      bitmap.close();
    }
  }).catch(() => {}); // A miss leaves the live render in charge.
}

export async function firstScreen(templates, mount) {
  const shown = await Promise.all(templates.map(async ({ frame, well, template }) => {
    if (!well.isConnected) return;
    if (await preparePreview(frame, well, template)) return true;
    mount(template);
  }));
  if (shown.some(Boolean)) await new Promise(done => requestAnimationFrame(() => setTimeout(done)));
}

// Ask exactly this opaque frame for one bitmap. No guest markup, URLs or
// instructions are interpreted on the app origin. The port is scoped to
// this mount, and its reply is just as untrusted as the original artwork.
export function capturePreview(frame, well, display) {
  if (!window.ImageBitmap || !window.MessageChannel) return;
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
      canvas.className = 'card-widget-snapshot widget-ready';
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', frame.title);
      display(canvas);
      savePicture(accessByFrame.get(frame), canvas).catch(() => {});
    } finally {
      bitmap.close();
    }
  };
  // A sandboxed document has an opaque origin. Send only the empty return
  // channel and the name of the request, never state or a credential.
  frame.contentWindow.postMessage('jigsmith:glance', '*', [port2]);
}
