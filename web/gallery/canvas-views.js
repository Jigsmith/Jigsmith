import { bounds, clamp, faceSize, glance } from './canvas-world.js';
import { artifactURL, getGlance, mountViewer } from './canvas-documents.js';

export const el = id => document.getElementById(id);
export const clone = id => el(id).content.firstElementChild.cloneNode(true);
const maxPreviews = 8;
const overscan = 120;
const overviewTint = hue => 'hsl(' + hue + ' 48% 78%)';
const percent = new Intl.NumberFormat(document.documentElement.lang, { style: 'percent' });
const translate = (x, y) => 'translate3d(' + x + 'px,' + y + 'px,0)';
const centered = ' translate(-50%,-50%)';

function dispose(node) {
  node?.dispatchEvent(new Event('jigsmith:widget-dispose'));
  node?.remove();
}

function release(view) {
  view.request?.abort();
  view.request = null;
  dispose(view.preview);
  dispose(view.previous);
  view.preview = null;
  view.previous = null;
  view.well.classList.remove('has-frame', 'widget-failed');
}

// An old request may finish after a glance leaves the canvas or a second
// edit supersedes it. Only the current response may replace the preview.
async function preview(view, image = true) {
  view.request?.abort();
  const request = view.request = new AbortController();
  let node;
  try {
    node = await getGlance(view.item, request.signal, image);
  } catch {
    // The monogram and normal launch button remain usable offline.
  }
  if (request.signal.aborted) return;
  // A saved edit can change the glance. Keep its previous paint underneath
  // the replacement until the normal widget health signal arrives.
  dispose(view.previous);
  view.previous = view.preview;
  function retire() {
    if (view.preview !== node) return;
    dispose(view.previous);
    view.previous = null;
  }
  view.preview = node;
  view.well.classList.remove('widget-failed');
  view.well.classList.toggle('has-frame', !!node);
  if (!node) return retire();
  node.addEventListener('jigsmith:widget-failed', () => {
    if (view.preview !== node) return;
    // Abort retires the previous paint as well. Keep the request slot so
    // ordinary canvas updates cannot retry in a loop. The missing preview
    // will compare stale against the next viewer's revision.
    request.abort();
    dispose(node);
    view.preview = null;
  }, { once: true });
  if (view.previous) {
    node.addEventListener(node.tagName === 'IMG' ? 'load' : '__avresolved', retire, { once: true });
    request.signal.addEventListener('abort', retire, { once: true });
  }
  if (node.tagName === 'IMG' && image) {
    node.addEventListener('error', () => {
      if (view.preview === node) preview(view, false);
    }, { once: true });
  }
  node.loading = 'eager';
  view.well.append(node);
  node.dispatchEvent(new Event('jigsmith:widget-mounted', { bubbles: true }));
}

function makeView(item, plane) {
  const root = clone('piece');
  root.dataset.id = item.id;
  root.setAttribute('aria-label', item.title);
  const face = root.querySelector('.face');
  const caption = root.querySelector('.caption');
  const well = face.querySelector('.card-widget');
  const button = face.querySelector('.launch');
  button.setAttribute('aria-label', item.title);
  caption.querySelector('.name').textContent = item.title;
  well.style.setProperty('--tile-hue', item.hue);
  well.querySelector('.card-widget-monogram').textContent = item.initials;
  plane.append(root);
  return { item, root, face, caption, well, button };
}

function onScreen(item, { camera, width, height }) {
  return Math.abs(item.x - camera.x) < (item.w + width / camera.zoom) / 2 &&
    Math.abs(item.y - camera.y) < (item.h + height / camera.zoom) / 2;
}

function createWindow(view, invalidate) {
  const shell = view.shell = clone('window');
  const host = view.host = shell.querySelector('.runner');
  shell.querySelector('.handle span').textContent = view.item.title;
  shell.querySelector('.details').href = artifactURL(view.item);
  view.root.append(shell);
  const problem = shell.querySelector('.problem');
  function load() {
    if (view.shell !== shell) return;
    if (view.viewer) {
      view.viewer.dispose();
      problem.hidden = true;
      view.ready = false;
      shell.classList.remove('ready', 'failed');
      invalidate();
    }
    view.viewer = mountViewer(view.item, host, success => {
      if (view.shell !== shell) return;
      problem.hidden = success;
      view.ready = true;
      shell.classList.toggle('failed', !success);
      shell.classList.add('ready');
      invalidate();
    });
  }
  shell.querySelector('.retry').onclick = load;
  view.launch = load;
}

// A uniform crop keeps the title bar and the user's place in the document
// in view while the lower edge folds up towards the much shorter glance.
function mask(view, pose, dx, dy, zoom) {
  const scale = Math.max(pose.w / view.w, pose.h / view.h, 0.001);
  const x = Math.max(0, (view.w - pose.w / scale) / 2);
  const bottom = Math.max(0, view.h - pose.h / scale);
  const style = view.shell.style;
  style.transform = translate(dx, dy + bottom * scale / zoom / 2) + centered + ' scale(' + scale / zoom + ')';
  style.clipPath = 'inset(0 ' + x + 'px ' + bottom + 'px round ' + pose.r / scale + 'px)';
  style.borderRadius = '0';
}

function unmask(node) {
  node.style.transform = node.style.clipPath = node.style.borderRadius = node.style.opacity = '';
}

function layoutWindow(view, size, full) {
  if (view.w !== size.w || view.h !== size.h) {
    view.w = size.w;
    view.h = size.h;
    view.shell.style.width = size.w + 'px';
    view.shell.style.height = size.h + 'px';
  }
  view.shell.classList.toggle('full', full);
}

// Resize the chrome around a stable guest viewport. Resizing an iframe on
// every frame would also run arbitrary artifact layout and resize handlers.
// Subtract the current chrome using the runner's own percentage height.
const handoff = 0.18;
function travel(view, world, full) {
  const { host, item } = view;
  const style = host.style;
  host.classList.add('travel');
  // A single column on a phone can keep the same document viewport all
  // the way home. Catching it then costs no guest resize or second lift.
  const column = Math.abs(item.w - world.width) <= world.width * 0.2 && item.h <= world.available.h;
  host.classList.toggle('column', column);
  if (column) {
    style.setProperty('--travel-width', world.width + 'px');
    style.setProperty('--travel-height', world.height + 'px');
    style.setProperty('--travel-scale', view.w / world.width);
    return;
  }
  // A desktop document can change layout completely at window width.
  // Switch while moving and include the strip still visible at handoff.
  const w = full ? world.width : item.w;
  const h = full ? world.height : item.h + Math.max(0, world.height - item.h) * handoff;
  style.setProperty('--travel-width', w + 'px');
  style.setProperty('--travel-crop', (h - view.h) + 'px');
  style.setProperty('--travel-scale', Math.max(view.w / w, view.h / h));
}

function paintFlight(view, world, flight) {
  const { item, face, caption, shell, root } = view;
  const pose = flight.motion.value;
  const { x, y } = world.screen(item);
  const zoom = world.camera.zoom;
  const dx = (pose.x - x) / zoom;
  const dy = (pose.y - y) / zoom;
  const full = flight.full;
  const hint = flight.held && pose.cover < 0.97;
  if (hint && !root.classList.contains('target')) {
    const size = item.live ? item : faceSize(item);
    root.style.setProperty('--home-width', size.w + 'px');
    root.style.setProperty('--home-height', size.h + 'px');
  }
  root.classList.toggle('target', hint);
  root.classList.toggle('commit', hint && flight.dismiss);
  face.inert = caption.inert = true;
  const running = !!flight.motion.goal || flight.held || flight.to !== 'focus';
  const reveal = clamp(pose.reveal, 0, 1);
  const phase = item.live && full ? pose.cover : reveal;
  const aperture = { ...pose, r: pose.r + 72 * phase * (1 - phase) };
  // Switch content late in the collapse. A long cross-fade superimposes
  // two different sets of text and makes the landing feel out of focus.
  const alpha = clamp((reveal - 0.066) / 0.08, 0, 1);
  face.hidden = !!view.ready && alpha >= 1;
  caption.hidden = reveal >= 0.035;
  if (!caption.hidden) caption.style.opacity = 1 - reveal / 0.035;
  if (!face.hidden) {
    // Resize only the matte. Scaling a landscape preview to cover a tall
    // phone wastes several screens of backing pixels outside the clip.
    face.classList.add('travel');
    face.style.width = pose.w + 'px';
    face.style.height = pose.h + 'px';
    face.style.transform = translate(dx, dy) + centered + ' scale(' + 1 / zoom + ')';
    face.style.borderRadius = aperture.r + 'px';
    const fit = Math.min(pose.w / glance.w, pose.h / glance.h, 1.26);
    view.well.style.transform = 'scale(' + fit + ')';
    view.well.style.borderRadius = Math.min(18, reveal * 90) + 'px';
  }
  if (!shell) return;
  shell.hidden = false;
  shell.classList.toggle('pinned', item.live);
  shell.classList.toggle('moving', running);
  const traveling = full && item.live && running && flight.to !== 'glance';
  if (!traveling) view.host.classList.remove('travel', 'lifting', 'column');
  if (traveling) {
    const scale = Math.max(0.01, pose.scale);
    const expanded = flight.to === 'focus' || pose.cover >= handoff;
    layoutWindow(view, { w: Math.round(pose.w / scale), h: Math.round(pose.h / scale) }, expanded);
    travel(view, world, expanded);
    view.host.classList.toggle('lifting', !!flight.liftFrames);
    shell.style.transform = translate(dx, dy) + centered + ' scale(' + scale / zoom + ')';
    shell.style.clipPath = '';
    shell.style.borderRadius = aperture.r / scale + 'px';
  } else if (running && full && !view.ready && !flight.held && flight.to === 'focus') {
    // The preview already carries the motion. Let a cold document load at
    // its final size without also animating an empty second surface.
    layoutWindow(view, { w: world.width, h: world.height }, true);
    shell.style.transform = translate((world.width / 2 - x) / zoom, (world.height / 2 - y) / zoom)
      + centered + ' scale(' + 1 / zoom + ')';
    shell.style.clipPath = shell.style.borderRadius = '';
    shell.style.opacity = clamp((reveal - 0.87) / 0.12, 0, 1);
    return;
  } else if (running) {
    layoutWindow(view, full ? { w: world.width, h: world.height } : item, full);
    mask(view, aperture, dx, dy, zoom);
  } else {
    layoutWindow(view, { w: world.width, h: world.height }, true);
    unmask(shell);
    shell.style.transform = translate(dx, dy) + centered + ' scale(' + 1 / zoom + ')';
  }
  shell.style.opacity = alpha;
}

function paintRest(view) {
  const { face, caption, shell, item } = view;
  view.root.classList.remove('target', 'commit');
  face.hidden = item.live && view.ready;
  face.inert = caption.inert = caption.hidden = item.live;
  caption.style.opacity = '';
  view.well.style.transform = view.well.style.borderRadius = '';
  unmask(face);
  face.classList.remove('travel');
  face.style.width = face.style.height = '';
  if (shell) {
    unmask(shell);
    view.host.classList.remove('travel', 'lifting', 'column');
    shell.classList.remove('moving');
    layoutWindow(view, item, false);
  }
}

export class Surface {
  constructor(world, invalidate) {
    this.world = world;
    this.invalidate = invalidate;
    this.views = new Map();
    this.plane = el('plane');
    this.shade = el('shade');
    this.map = el('map');
    this.overview = el('overview');
    this.paper = el('paper');
    this.ink = getComputedStyle(document.body).color;
  }

  ensure(item) {
    let view = this.views.get(item);
    if (!view) {
      view = makeView(item, this.plane);
      this.views.set(item, view);
    }
    return view;
  }

  lift(item, pose) {
    const view = this.views.get(item);
    if (!item.live || !view?.viewer || view.shell.classList.contains('full') || view.host.classList.contains('column')) return;
    const k = 1.055;
    return { ...pose, w: pose.w * k, h: pose.h * k, scale: pose.scale * k, cover: 0.2 };
  }

  releaseWindow(item) {
    const view = this.views.get(item);
    if (!view?.shell) return;
    // A save or a change from another device can arrive during the spring,
    // after we started preparing the glance but before we release the guest.
    this.prepareGlance(item);
    view.viewer?.dispose();
    view.shell.remove();
    view.shell = view.host = view.w = view.h = view.viewer = view.launch = null;
    view.ready = false;
  }

  prepareGlance(item) {
    const view = this.views.get(item);
    if (!view) return;
    // A new viewer may know about a creation or removal since the initial
    // listing. A missing revision alone says nothing about availability.
    item.glance = view.viewer?.hasGlance ?? item.glance;
    if (!item.glance) {
      if (view.request) release(view);
      return;
    }
    if (view.viewer?.takeChanges(view.preview) || !view.request) preview(view);
  }

  // During motion keep the last set of live previews. No fetch, document
  // creation, or eviction is needed for intermediate camera positions.
  selectPreviews(priority) {
    const { world } = this;
    const picks = [];
    const { x, y, zoom } = world.camera;
    for (const view of this.views.values()) {
      const item = view.item;
      if (!item.glance || item.live || item.hidden || zoom < 0.24) continue;
      const dx = Math.abs(item.x - x) - faceSize(item).w / 2;
      const dy = Math.abs(item.y - y) - faceSize(item).h / 2;
      if (dx * zoom > world.width / 2 || dy * zoom > world.height / 2) continue;
      view.distance = item === priority ? -Infinity : dx + dy;
      picks.push(view);
    }
    const wanted = new Set(picks.sort((a, b) => a.distance - b.distance).slice(0, maxPreviews));
    for (const view of this.views.values()) {
      if (view.request && !wanted.has(view)) release(view);
    }
    for (const view of wanted) if (!view.request) preview(view);
  }

  paint(flight, drag, moving, priority) {
    const held = drag?.item;
    const { world, plane, shade } = this;
    const { width, height } = world;
    const { x, y } = world.origin;
    const k = world.camera.zoom;
    if (drag || this.guiding) {
      this.guiding = !!drag;
      this.line('vertical', drag?.guides?.vertical, k);
      this.line('horizontal', drag?.guides?.horizontal, k);
    }
    const cameraChanged = x !== this.x || y !== this.y || k !== this.zoom;
    if (cameraChanged) {
      this.x = x;
      this.y = y;
      this.zoom = k;
      plane.style.transform = translate(x, y) + ' scale(' + k + ')';
      // Translate a small repeating sheet. Its raster is independent of how
      // far the canvas extends and never grows to cover the whole world.
      this.paper.style.transform = translate(x % 28, y % 28);
      el('zoom').textContent = percent.format(k);
      plane.classList.toggle('distant', k < 0.6);
    }
    // Keep controls at finger size without resizing the guest on each
    // pinch frame. Below this scale, a tap expands the whole window.
    if (!moving && this.controlZoom !== k) {
      this.controlZoom = k;
      plane.style.setProperty('--hit', clamp(Math.ceil(44 / k), 44, 74) + 'px');
    }
    const focused = flight?.to === 'focus';
    const covering = !!flight?.full;
    const immersive = focused || (covering && flight.motion.value.cover > 0.28);
    if (this.immersive !== immersive) {
      this.immersive = immersive;
      el('chrome').inert = immersive;
      document.body.classList.toggle('immersive', immersive);
    }
    shade.hidden = !covering;
    if (covering) {
      shade.style.transform = translate(-x / k, -y / k) + ' scale(' + 1 / k + ')';
      shade.style.opacity = clamp(flight.motion.value.cover, 0, 1) * 0.58;
    }
    const editing = held || flight || world.moves.size > Number(world.moves.has(world.camera));
    if (editing || this.version !== world.layoutVersion) {
      this.version = world.layoutVersion;
      this.raster = this.extent = this.mapArea = null;
    }
    if (cameraChanged || !this.visible || !moving || world.moves.size) {
      this.visible = this.visibleItems(priority);
    }
    const visible = this.visible;
    if (held) visible.add(held);
    if (flight) visible.add(flight.item);
    for (const [item, view] of this.views) {
      if (visible.has(item) || item.live || view.shell) continue;
      release(view);
      view.root.remove();
      this.views.delete(item);
    }
    for (const item of visible) {
      const view = this.ensure(item);
      const active = item === flight?.item;
      const { root } = view;
      if (view.faceWidth !== item.faceWidth) {
        view.faceWidth = item.faceWidth;
        root.style.setProperty('--face-width', item.faceWidth + 'px');
        root.style.setProperty('--face-scale', item.faceWidth / glance.w);
        root.classList.toggle('small', item.faceWidth < 210);
        root.classList.toggle('tiny', item.faceWidth < 140);
      }
      if (view.x !== item.x || view.y !== item.y) {
        view.x = item.x;
        view.y = item.y;
        root.style.transform = translate(item.x, item.y);
      }
      const top = active && covering ? 2e7 : item.z;
      if (view.z !== top) root.style.zIndex = view.z = top;
      const inert = focused && !active;
      if (root.inert !== inert) root.inert = inert;
      root.classList.toggle('held', item === held);
      // Use the existing face for the first part of a cold launch. A
      // quick reversal needs neither window controls nor a new document.
      const launch = !active || (flight.to !== 'glance' && flight.motion.value.reveal > 0.72);
      if (!view.shell && (item.live || (active && launch))) createWindow(view, this.invalidate);
      if (active) paintFlight(view, world, flight);
      else if (!view.painted || view.active || view.live !== item.live || view.loaded !== view.ready ||
          view.w !== item.w && item.live || view.h !== item.h && item.live) paintRest(view);
      // A restored window owns its place immediately. Wait to load its
      // document until it enters the viewport. Once running it survives
      // every pan, including one that takes it completely out of sight.
      if (view.launch && launch && (active || (!moving && !inert && onScreen(item, world)))) {
        setTimeout(view.launch, 0);
        view.launch = null;
      }
      if (view.ready) view.viewer.setForeground(!moving && !inert);
      view.painted = true;
      view.live = item.live;
      view.loaded = view.ready;
      view.active = active;
    }
    if (!moving && !flight) this.selectPreviews(priority);
    if (!covering) this.drawMap();
    if (editing) this.raster = this.extent = this.mapArea = null;
    if (el('undo').disabled === !!world.past.length) el('undo').disabled = !world.past.length;
    if (el('redo').disabled === !!world.future.length) el('redo').disabled = !world.future.length;
  }

  line(axis, guide, zoom) {
    const node = el(axis);
    node.hidden = !guide;
    if (!guide) return;
    const x = axis === 'vertical';
    const start = guide.start - 10 / zoom, length = guide.end - start + 10 / zoom;
    node.style.transform = x ? translate(guide.at, start) : translate(start, guide.at);
    node.style.width = (x ? 1.5 / zoom : length) + 'px';
    node.style.height = (x ? length : 1.5 / zoom) + 'px';
  }

  visibleItems(priority) {
    const { items, width, height, camera } = this.world;
    const z = camera.zoom;
    // Move and scale the previous picture under the fingers. Refresh at
    // the overscan edge or a change in detail. A complete picture can pan
    // any distance without asking the renderer for another draw.
    const previous = this.raster;
    if (previous && previous.priority === priority && previous.width === width && previous.height === height) {
      const ratio = z / previous.zoom;
      const dx = this.x - (previous.x + overscan) * ratio;
      const dy = this.y - (previous.y + overscan) * ratio;
      const sharp = ratio === 1 || (z < 0.22 && previous.zoom < 0.22 && ratio >= 0.6 && ratio <= 1.6);
      const covers = dx <= 0 && dy <= 0 && dx + (width + 2 * overscan) * ratio >= width &&
        dy + (height + 2 * overscan) * ratio >= height;
      if (sharp && (previous.complete || covers)) {
        this.overview.style.transform = translate(dx, dy) + ' scale(' + ratio + ')';
        return previous.live;
      }
    }
    this.raster = null;
    const visible = new Set();
    const halfWidth = (width / 2 + overscan) / z + glance.w / 2;
    const halfHeight = (height / 2 + overscan) / z + glance.h / 2;
    let count = 0;
    for (const item of items) {
      if (item.hidden) continue;
      count++;
      if (item.live || (Math.abs(item.x - camera.x) < halfWidth && Math.abs(item.y - camera.y) < halfHeight)) visible.add(item);
    }
    el('empty').hidden = count !== 0;
    // A broad overview is one bounded bitmap instead of thousands of DOM
    // trees. Its hit tests still use the very same world coordinates.
    const simplified = visible.size > 56 || z < 0.22;
    this.overview.hidden = !simplified;
    if (simplified) {
      const sheetWidth = width + 2 * overscan, sheetHeight = height + 2 * overscan;
      // Cap the backing store at two megapixels, even on a 4K display.
      const resolution = Math.min(1, Math.sqrt(2e6 / (sheetWidth * sheetHeight)));
      const ctx = this.context(this.overview, Math.floor(sheetWidth * resolution), Math.floor(sheetHeight * resolution));
      ctx.setTransform(resolution, 0, 0, resolution, 0, 0);
      this.overview.style.width = sheetWidth + 'px';
      this.overview.style.height = sheetHeight + 'px';
      this.overview.style.transform = translate(-overscan, -overscan);
      const area = this.extent ??= bounds(items);
      const complete = area && (Math.abs(area.x - camera.x) + area.w / 2) * z <= width / 2 + overscan &&
        (Math.abs(area.y - camera.y) + area.h / 2) * z <= height / 2 + overscan;
      this.raster = { width, height, x: this.x, y: this.y, zoom: z, complete, priority, live: visible };
      ctx.font = '600 11px system-ui';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      // Thousands of tiny marks share the gallery palette. Batch by hue
      // so the drawing context changes paint only once per swatch.
      const swatches = z * glance.w < 28 ? new Map() : null;
      for (const item of visible) {
        // Even at 100% a large monitor can fit more than the DOM budget.
        // Keep a search result interactive above its bitmap neighbors.
        if (item.live || (item === priority && z >= 0.22)) continue;
        visible.delete(item);
        if (swatches) {
          if (!swatches.has(item.hue)) swatches.set(item.hue, []);
          swatches.get(item.hue).push(item);
          continue;
        }
        const x = this.x + overscan + item.x * z;
        const y = this.y + overscan + item.y * z;
        const w = faceSize(item).w * z, h = faceSize(item).h * z;
        ctx.fillStyle = overviewTint(item.hue);
        if (w < 28) {
          ctx.fillRect(x - w / 2, y - h / 2, w, h);
          continue;
        }
        ctx.beginPath();
        ctx.roundRect(x - w / 2, y - h / 2, w, h, Math.min(10, w * 0.1));
        ctx.fill();
        ctx.fillStyle = '#1f2a1c';
        ctx.fillText(w > 100 ? item.title : item.initials, x, y, w - 8);
      }
      if (swatches) for (const [hue, group] of swatches) {
        ctx.fillStyle = overviewTint(hue);
        for (const item of group) {
          const { w, h } = faceSize(item);
          ctx.fillRect(this.x + overscan + (item.x - w / 2) * z, this.y + overscan + (item.y - h / 2) * z, w * z, h * z);
        }
      }
    } else if (this.overview.width > 300) {
      this.overview.width = this.overview.height = 0;
    }
    return visible;
  }

  context(canvas, width, height) {
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const ctx = canvas.getContext('2d');
    ctx.resetTransform();
    ctx.clearRect(0, 0, width, height);
    return ctx;
  }

  drawMap() {
    const { world, map } = this;
    if (world.width < 760 || world.height < 480) {
      map.hidden = true;
      return;
    }
    const area = this.extent ??= bounds(world.items);
    const { x, y, zoom } = world.camera;
    const w = world.width / zoom, h = world.height / zoom;
    map.hidden = !area ||
      (Math.abs(area.x - x) + area.w / 2 <= w / 2 && Math.abs(area.y - y) + area.h / 2 <= h / 2);
    if (map.hidden) return;
    const ctx = this.context(map, 320, 204);
    const sx = area.w / 2 + Math.abs(x - area.x) + w / 2;
    const sy = area.h / 2 + Math.abs(y - area.y) + h / 2;
    const z = Math.min(284 / Math.max(sx, w, area.w), 168 / Math.max(sy, h, area.h));
    const left = Math.min(x - w / 2, area.x - area.w / 2);
    const right = Math.max(x + w / 2, area.x + area.w / 2);
    const top = Math.min(y - h / 2, area.y - area.h / 2);
    const bottom = Math.max(y + h / 2, area.y + area.h / 2);
    const ox = 160 - (right + left) * z / 2;
    const oy = 102 - (top + bottom) * z / 2;
    this.mapTransform = { ox, oy, z };
    if (this.mapArea !== area) {
      this.mapArea = area;
      this.mapPicture ??= document.createElement('canvas');
      const ink = this.context(this.mapPicture, 320, 204);
      const kx = 320 / area.w, ky = 204 / area.h;
      for (const item of world.items) {
        if (item.hidden) continue;
        const s = item.live ? item : faceSize(item);
        ink.fillStyle = 'hsl(' + item.hue + ' 48% 52%)';
        ink.fillRect(160 + (item.x - area.x - s.w / 2) * kx, 102 + (item.y - area.y - s.h / 2) * ky, s.w * kx, s.h * ky);
      }
    }
    ctx.globalAlpha = 0.55;
    ctx.drawImage(this.mapPicture, ox + (area.x - area.w / 2) * z, oy + (area.y - area.h / 2) * z, area.w * z, area.h * z);
    ctx.globalAlpha = 1;
    ctx.lineWidth = 3;
    ctx.strokeStyle = this.ink;
    ctx.strokeRect(ox + (x - w / 2) * z, oy + (y - h / 2) * z, w * z, h * z);
  }
}
