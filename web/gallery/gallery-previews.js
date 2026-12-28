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
      const scale = Math.min(devicePixelRatio, 2);
      if (!bitmap.width || !bitmap.height || bitmap.width * bitmap.height > 1024 * 1024 ||
          Math.abs(bitmap.width - well.clientWidth * scale) > 2 ||
          Math.abs(bitmap.height - well.clientHeight * scale) > 2) return;
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.dataset.viewport = size;
      canvas.className = 'card-widget-snapshot widget-ready';
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', frame.title);
      const context = canvas.getContext('2d');
      if (!context) return;
      context.drawImage(bitmap, 0, 0);
      display(canvas);
    } finally {
      bitmap.close();
    }
  };
  // A sandboxed document has an opaque origin. Send only the empty return
  // channel and the name of the request, never state or a credential.
  frame.contentWindow.postMessage('jigsmith:glance', '*', [port2]);
}
