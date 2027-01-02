// World units are CSS pixels at 100%. Each position is the center of an
// artifact. Glance, window and full screen share that one persistent anchor.
export const glance = { w: 288, h: 154 };
const pairWidth = 162, tripleWidth = 104;
const faceHeight = w => w * glance.h / glance.w;
export const faceSize = item => item.faceWidth === glance.w ? glance : { w: item.faceWidth, h: faceHeight(item.faceWidth) };
export const windowLimit = 3;
export const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
const size = item => item.live ? item : faceSize(item);
const gap = 46;
const caption = 44;
const minZoom = 0.005;
const safe = value => Number.isFinite(value) && Math.abs(value) <= 1e7;

// Solve a damped spring analytically. Retargeting keeps the current velocity,
// even when a finger reverses an opening or interrupts a return to the canvas.
export class Motion {
  constructor(value) {
    this.value = value;
    this.velocity = {};
  }

  toward(goal, rate = 27) {
    this.goal = goal;
    this.rate = rate;
    return this;
  }

  stop() {
    this.goal = null;
    this.velocity = {};
  }

  finish() {
    Object.assign(this.value, this.goal);
    this.stop();
  }

  advance(seconds) {
    if (!this.goal) return false;
    const dt = Math.min(0.05, Math.max(0, seconds));
    const k = this.rate;
    const decay = Math.exp(-k * dt);
    let moving = false;
    for (const key in this.goal) {
      const delta = this.value[key] - this.goal[key];
      const speed = this.velocity[key] || 0;
      const term = (speed + k * delta) * dt;
      const next = (delta + term) * decay;
      const velocity = (speed - k * term) * decay;
      const epsilon = key === 'zoom' || key === 'reveal' || key === 'cover' || key === 'scale' ? 0.0001 : 0.1;
      if (Math.abs(next) < epsilon && Math.abs(velocity) < epsilon * 24) {
        this.value[key] = this.goal[key];
        this.velocity[key] = 0;
      } else {
        this.value[key] = this.goal[key] + next;
        this.velocity[key] = velocity;
        moving = true;
      }
    }
    if (!moving) this.stop();
    return moving;
  }
}

// Pick the arrangement that leaves the most room for each item. A short
// column can take another glance while its neighbor holds a tall window.
function pack(items, columns) {
  const bins = Array.from({ length: columns }, () => ({ width: 0, height: 0, slots: [] }));
  // At overview scale almost all rows are the same height. Round-robin
  // placement keeps startup linear even for very wide, large galleries.
  for (const [i, item] of items.entries()) {
    const bin = items.length > 60 ? bins[i % columns] : bins.reduce((a, b) => a.height <= b.height ? a : b);
    const { w, h } = size(item);
    bin.width = Math.max(bin.width, w);
    bin.slots.push({ item, y: bin.height + h / 2 });
    bin.height += h + (item.live ? 0 : caption) + gap;
  }
  let x = 0, height = 0;
  const slots = [];
  for (const bin of bins) {
    height = Math.max(height, bin.height - gap);
    for (const slot of bin.slots) {
      slots.push({ item: slot.item, x: x + bin.width / 2, y: slot.y - (bin.height - gap) / 2 });
    }
    x += bin.width + gap;
  }
  return { w: x - gap, h: height, slots };
}

// A phone window gets a full row. Vary the number of glances per row
// before shrinking an interactive document and its touch targets.
function phoneLayout(items, height) {
  const live = items.filter(i => i.live);
  const faces = items.filter(i => !i.live);
  const slots = [];
  let y = 0;
  const rowGap = 16;
  for (const item of live) {
    slots.push({ item, x: 0, y: y + item.h / 2 });
    y += item.h + rowGap;
  }
  let index = 0;
  function row(count) {
    const width = [0, glance.w, pairWidth, tripleWidth][count];
    const h = faceHeight(width);
    for (let j = 0; j < count; j++) {
      const item = faces[index++];
      item.faceWidth = width;
      slots.push({ item, x: (j - (count - 1) / 2) * (width + 18), y: y + h / 2 });
    }
    y += h + caption + rowGap;
  }
  const count = faces.length;
  const compact = count > 6 || (live.length > 0 && count >= 5);
  const bookends = !live.length && (count === 4 || (count === 6 && height >= 600));
  if (compact) {
    // Seven glances, for example, are two pairs and a row of three.
    while ((count - index) % 3) row(2);
    while (index < count) row(3);
  } else {
    if (bookends || count % 2) row(1);
    while (count - index >= 2) row(2);
    if (bookends) row(1);
  }
  return slots;
}

export function bounds(items) {
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
  for (const item of items) {
    if (item.hidden) continue;
    const { w, h } = size(item);
    left = Math.min(left, item.x - w / 2);
    top = Math.min(top, item.y - h / 2);
    right = Math.max(right, item.x + w / 2);
    bottom = Math.max(bottom, item.y + h / 2 + (item.live ? 0 : caption));
  }
  return left === Infinity ? null : {
    x: (left + right) / 2, y: (top + bottom) / 2, w: right - left, h: bottom - top,
  };
}

function restore(item, saved) {
  if (!saved || !safe(saved.x) || !safe(saved.y)) return false;
  item.x = saved.x;
  item.y = saved.y;
  item.hidden = saved.hidden === true;
  if (safe(saved.faceWidth)) item.faceWidth = clamp(saved.faceWidth, tripleWidth, glance.w);
  item.z = safe(saved.z) && saved.z > 0 ? saved.z : 1;
  if (safe(saved.w) && safe(saved.h)) {
    item.w = clamp(saved.w, 300, 1200);
    item.h = clamp(saved.h, 228, 1000);
    item.sized = saved.sized === true;
  }
  return true;
}

export class World {
  constructor(entries, width, height, saved, reduced = false) {
    this.reduced = reduced;
    this.camera = { x: 0, y: 0, zoom: 1 };
    this.moves = new Map();
    this.layoutVersion = 0;
    this.past = [];
    this.future = [];
    this.front = 0;
    this.width = width;
    this.height = height;
    this.items = entries.map(entry => ({
      ...entry, live: false, hidden: false, sized: false, faceWidth: glance.w, x: 0, y: 0, w: 408, h: 388, z: ++this.front,
    }));
    this.byID = new Map(this.items.map(item => [item.id, item]));
    const previous = new Map(Array.isArray(saved?.items) ? saved.items.filter(item => item?.id).map(item => [item.id, item]) : []);
    const added = [];
    let live = 0;
    for (const item of this.items) {
      const record = previous.get(item.id);
      if (!restore(item, record)) added.push(item);
      else {
        this.front = Math.max(this.front, item.z);
        item.live = !item.hidden && record.live === true && live < windowLimit;
        if (item.live) live++;
      }
    }
    this.arranged = saved?.arranged === true;
    const c = saved?.camera;
    const restoreCamera = saved?.fitted === false && safe(c?.x) && safe(c.y) && safe(c.zoom);
    if (this.arranged || added.length === this.items.length) {
      const keepCamera = this.arranged && restoreCamera;
      this.arrange(true);
      if (keepCamera) this.fitted = false;
      else return;
    } else {
      // New arrivals don't disturb existing positions.
      const existing = bounds(this.items.filter(i => previous.has(i.id)));
      for (const [n, item] of added.entries()) {
        item.x = existing ? existing.x - existing.w / 2 + glance.w / 2 : 0;
        item.y = (existing ? existing.y + existing.h / 2 : 0) + gap + glance.h / 2 + n * (glance.h + caption + gap);
      }
      if (!restoreCamera) this.fit(true);
    }
    if (restoreCamera) Object.assign(this.camera, { x: c.x, y: c.y, zoom: clamp(c.zoom, minZoom, 2.5) });
  }

  // Space for the app header and the dock, even when the browser rotates.
  get available() {
    return { w: Math.max(160, this.width - (this.width < 650 ? 36 : 100)),
      h: Math.max(100, this.height - (this.height < 520 ? 132 : 180)) };
  }

  get origin() {
    const { x, y, zoom } = this.camera;
    return { x: this.width / 2 - x * zoom, y: this.height / 2 - y * zoom };
  }

  screen(item) {
    const { x, y } = this.origin;
    return { x: x + item.x * this.camera.zoom, y: y + item.y * this.camera.zoom };
  }

  world(x, y) {
    const origin = this.origin;
    return { x: (x - origin.x) / this.camera.zoom, y: (y - origin.y) / this.camera.zoom };
  }

  move(item, target, immediate = false) {
    if (immediate || this.reduced) {
      this.moves.delete(item);
      Object.assign(item, target);
      return;
    }
    const motion = this.moves.get(item) || new Motion(item);
    motion.coasting = false;
    this.moves.set(item, motion.toward(target));
  }

  finish() {
    for (const motion of this.moves.values()) motion.finish();
    this.moves.clear();
  }

  step(seconds) {
    if (this.reduced) this.finish();
    for (const [item, motion] of this.moves) {
      if (!motion.advance(seconds)) this.moves.delete(item);
    }
    return this.moves.size > 0;
  }

  // Velocities arrive in screen pixels/second. Exponential drag carries an
  // item at most a fraction of a viewport. No residual motion at rest.
  toss(item, vx, vy) {
    if (this.reduced || Math.hypot(vx, vy) < 90) return;
    const camera = item === this.camera;
    const k = camera ? 7.5 : 12;
    const limit = (camera ? 0.8 : 0.38) * Math.min(this.width, this.height) * k;
    const f = Math.min(1, limit / Math.hypot(vx, vy)) * (camera ? -1 : 1) / this.camera.zoom;
    const motion = new Motion(item);
    motion.coasting = true;
    motion.velocity = { x: vx * f, y: vy * f };
    this.moves.set(item, motion.toward({ x: item.x + vx * f / k, y: item.y + vy * f / k }, k));
  }

  pin(point, x, y, zoom) {
    this.fitted = false;
    this.moves.delete(this.camera);
    this.camera.zoom = clamp(zoom, minZoom, 2.5);
    this.camera.x = point.x - (x - this.width / 2) / this.camera.zoom;
    this.camera.y = point.y - (y - this.height / 2) / this.camera.zoom;
  }

  zoomBy(ratio) {
    this.fitted = false;
    const next = this.moves.get(this.camera)?.goal?.zoom ?? this.camera.zoom;
    this.move(this.camera, { zoom: clamp(next * ratio, minZoom, 2.5) });
  }

  // The opposite corner of a resized window stays planted.
  resize(item, before, dx, dy) {
    item.sized = true;
    item.w = clamp(before.w + dx, 300, 1200);
    item.h = clamp(before.h + dy, 228, 1000);
    item.x = before.x + (item.w - before.w) / 2;
    item.y = before.y + (item.h - before.h) / 2;
  }

  fit(immediate = false) {
    const area = bounds(this.items);
    this.fitted = true;
    const { w, h } = this.available;
    if (area) this.move(this.camera, { x: area.x, y: area.y,
      zoom: clamp(Math.min(w / area.w, h / area.h), minZoom, 1.3) }, immediate);
  }

  reveal(item, center = false) {
    const destination = this.moves.get(item)?.goal ?? item;
    item.z = ++this.front;
    const { w, h } = this.available;
    const s = size({ ...item, ...destination });
    const zoom = Math.min(center ? 1 : Math.max(0.8, this.camera.zoom), w / s.w, h / (s.h + (item.live ? 0 : caption)));
    const dx = Math.max(0, (w / zoom - s.w) / 2);
    const dy = Math.max(0, (h / zoom - s.h - (item.live ? 0 : caption)) / 2);
    const cy = destination.y + (item.live ? 0 : caption / 2);
    const x = center ? destination.x : clamp(this.camera.x, destination.x - dx, destination.x + dx);
    const y = center ? cy : clamp(this.camera.y, cy - dy, cy + dy);
    this.fitted = false;
    this.move(this.camera, { x, y, zoom });
  }

  arrange(immediate = false, closing = null) {
    this.layoutVersion++;
    const { w, h } = this.available;
    const placed = this.items.filter(item => !item.hidden);
    if (!placed.length) return;
    const phone = this.width < 650 && h > w && placed.length <= 12;
    // Project the destination before changing a live window. Its guest
    // remains mounted until both the landing and the save check succeed.
    const visible = placed.map(item => ({
      id: item.id, live: item.live && item !== closing, faceWidth: glance.w,
      w: item.sized ? item.w : phone ? 354 : 408,
      h: item.sized ? item.h : phone ? 320 : 388,
    }));
    let slots;
    if (phone) slots = phoneLayout(visible, h);
    else {
      let score = -1;
      const ideal = Math.sqrt(visible.length * w * (glance.h + caption + gap) / (h * (glance.w + gap)));
      // Only try nearby aspect ratios, even for a gallery of thousands.
      const lo = clamp(Math.floor(ideal) - 2, 1, visible.length);
      const hi = clamp(Math.ceil(ideal) + 2, 1, visible.length);
      for (let n = lo; n <= hi; n++) {
        const layout = pack(visible, n);
        const scale = Math.min(w / layout.w, h / layout.h);
        if (scale > score) { slots = layout.slots; score = scale; }
      }
    }
    for (const { item: target, x, y } of slots) {
      target.x = x;
      target.y = y;
      const item = this.byID.get(target.id);
      item.w = target.w;
      item.h = target.h;
      this.move(item, { x, y, faceWidth: target.faceWidth }, immediate || visible.length > 60);
    }
    const area = bounds(visible);
    this.arranged = this.fitted = true;
    this.move(this.camera, { x: area.x, y: area.y, zoom: clamp(Math.min(w / area.w, h / area.h), minZoom, 1.3) }, immediate);
  }

  snapshot() {
    // A pan through a ten-thousand-item automatic layout is still just a
    // camera change. Store only exceptions until someone moves a piece.
    const saved = this.arranged ? this.items.filter(item => item.live || item.sized || item.hidden) : this.items;
    return { camera: { ...this.camera }, fitted: !!this.fitted, arranged: this.arranged,
      items: saved.map(({ id, x, y, w, h, z, live, sized, hidden, faceWidth }) => ({
        id, x, y, w, h, z, live: live || undefined, sized: sized || undefined,
        hidden: hidden || undefined, faceWidth: faceWidth !== glance.w ? faceWidth : undefined,
      })) };
  }

  remember(items) {
    this.layoutVersion++;
    // Ordinary moves get thirty undos. Repacking a large library can
    // touch thousands of positions at once, so bound retained data too.
    let positions = items.length;
    for (const change of this.past) positions += change.length;
    while (this.past.length && (this.past.length >= 30 || positions > 16000)) {
      positions -= this.past.shift().length;
    }
    this.future.length = 0;
    this.past.push(items.map(placement));
    this.arranged = this.fitted = false;
  }

  undo(redo = false) {
    const from = redo ? this.future : this.past;
    const to = redo ? this.past : this.future;
    if (!from.length) return;
    this.layoutVersion++;
    this.finish();
    const change = from.pop();
    const reverse = [];
    for (const position of change) {
      const item = this.byID.get(position.id);
      reverse.push(placement(item));
      // Layout history cannot close a live document behind someone's back.
      item.hidden = !item.live && position.hidden;
      item.w = position.w;
      item.h = position.h;
      item.sized = position.sized;
      this.move(item, { x: position.x, y: position.y, faceWidth: position.faceWidth }, change.length > 60);
    }
    to.push(reverse);
    this.arranged = this.fitted = false;
    if (change.length > 1) {
      this.finish();
      this.fit();
    }
  }

  // The same screen-space rectangle drives both masks during a handoff.
  box(item, mode) {
    if (mode === 'focus') return {
      x: this.width / 2, y: this.height / 2, w: this.width, h: this.height, r: 0, reveal: 1, cover: 1, scale: 1,
    };
    const live = mode === 'window';
    const { w, h } = live ? item : faceSize(item);
    const k = this.camera.zoom;
    return { ...this.screen(item), w: w * k, h: h * k, r: (live ? 20 : clamp(w * 0.09, 10, 20)) * k,
      reveal: live ? 1 : 0, cover: 0, scale: k };
  }
}

export function placement({ id, x, y, w, h, hidden, faceWidth, sized }) {
  return { id, x, y, w, h, hidden, faceWidth, sized };
}

// Snap each slow axis independently. A fast horizontal throw can travel
// along a row, but never sticks to a column it happens to pass through.
export function align(item, neighbors, zoom, vx, vy) {
  const a = size(item);
  let vertical, horizontal;
  const range = 6 / zoom;
  for (const other of neighbors) {
    if (other === item || other.hidden) continue;
    const b = size(other);
    for (const edge of [0, -0.5, 0.5]) {
      const dx = other.x - item.x + edge * (b.w - a.w);
      const dy = other.y - item.y + edge * (b.h - a.h);
      if (Math.abs(vx) < 360 && Math.abs(dx) < (vertical?.distance ?? range)) {
        vertical = { distance: Math.abs(dx), dx, at: other.x + edge * b.w,
          start: other.y - b.h / 2, end: other.y + b.h / 2 };
      }
      if (Math.abs(vy) < 360 && Math.abs(dy) < (horizontal?.distance ?? range)) {
        horizontal = { distance: Math.abs(dy), dy, at: other.y + edge * b.h,
          start: other.x - b.w / 2, end: other.x + b.w / 2 };
      }
    }
  }
  if (vertical) item.x += vertical.dx;
  if (horizontal) item.y += horizontal.dy;
  if (vertical) {
    vertical.start = Math.min(vertical.start, item.y - a.h / 2);
    vertical.end = Math.max(vertical.end, item.y + a.h / 2);
  }
  if (horizontal) {
    horizontal.start = Math.min(horizontal.start, item.x - a.w / 2);
    horizontal.end = Math.max(horizontal.end, item.x + a.w / 2);
  }
  return { vertical, horizontal };
}

// An edge gesture can be held indefinitely. Progress follows the touch,
// with resistance at the far end and no timer deciding when to close.
export function pull(start, dx, dy, direction) {
  const distance = Math.max(0, dy * direction);
  const progress = 1 - Math.exp(-distance / Math.max(120, start.h * 0.39));
  const scale = 1 - progress * 0.58;
  const offset = distance ? dy * 0.39 : -direction * 36 * (1 - Math.exp(-Math.abs(dy) / 75));
  return { ...start, x: start.x + dx * 0.78, y: start.y + offset,
    w: start.w * scale, h: start.h * scale, r: start.r + progress * 42, scale: start.scale * scale,
    cover: start.cover * (1 - progress * 0.92) };
}

export function shouldDismiss(dy, vy, direction, height) {
  const distance = dy * direction, speed = vy * direction;
  return speed > -320 && distance > 8 &&
    (speed > 580 || distance + speed * 0.09 > Math.min(138, height * 0.18));
}
