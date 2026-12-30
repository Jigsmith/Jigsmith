// The simulation has no browser dependencies. Coordinates are CSS pixels;
// only the camera knows the conversion from the table to the screen.
export const width = 328, height = 224;
const pitchX = width + 52, pitchY = height + 42;
const restingDistance = .1; // CSS pixels on screen, independent of zoom.
const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const midpoint = (a, b) => ({x: (a.x + b.x) / 2, y: (a.y + b.y) / 2});

class Spring {
  constructor(value = 0) { this.set(value); }
  set(value) {
    this.value = this.target = value;
    this.speed = 0;
  }

  // The renderer always paints this step. Report whether another is needed.
  step(dt, reduced, tolerance = restingDistance) {
    const delta = this.value - this.target;
    if (!delta && !this.speed) return false;
    if (reduced || (Math.abs(delta) < tolerance && Math.abs(this.speed) < tolerance * 16)) {
      this.set(this.target);
      return false;
    }
    // Slightly underdamped. Substeps keep fast springs stable on slow frames.
    this.speed += (-720 * delta - 39 * this.speed) * dt;
    this.value += this.speed * dt;
    return true;
  }
}

export class World {
  constructor(ids, w, h, reduced = false, view = null) {
    this.reduced = reduced;
    this.cards = ids.map(id => ({id, x: new Spring(), y: new Spring(), tilt: new Spring(), lift: new Spring()}));
    this.pointers = new Map();
    this.undo = [];
    this.redo = [];
    this.x = new Spring();
    this.y = new Spring();
    this.zoom = new Spring(1);
    this.resize(w, h, view);
  }

  resize(w, h, view = this.view()) {
    if (this.w) this.cancel();
    this.w = w;
    this.h = h;
    if (view?.fallback && !this.cards.some(card => card.id === view.id)) view = view.fallback;
    this.naturalColumns = Math.min(Math.max(1, this.cards.length), w < 625 ? 1 : w < 990 ? 2 : w > 1520 && this.cards.length > 6 ? 4 : 3);
    this.home(Boolean(view?.fitted));
    const anchor = view?.id && this.cards.find(card => card.id === view.id);
    if (anchor) {
      const z = clamp(view.zoom ?? this.initial, this.minimum, 2.25);
      this.aim(view.x * w - anchor.x.target * z, view.y * h - anchor.y.target * z, z);
    }
    for (const card of this.cards) {
      for (const spring of [card.x, card.y, card.tilt, card.lift]) spring.set(spring.target);
    }
    for (const spring of [this.x, this.y, this.zoom]) spring.set(spring.target);
  }

  // Browser chrome, a keyboard and rotation can all change the viewport.
  // Keep the nearest artifact in the same part of the screen across reflow.
  // An untouched page still starts at the beginning, even if columns change.
  view(survivors) {
    if (this.fitted && this.zoom.target === this.fit) return { fitted: true };
    const original = this.zoom.target === this.initial;
    const top = Math.max(this.h / 2, this.tableHeight * this.initial / 2 + 16);
    if (original && Math.abs(this.y.target - top) < 3 && this.x.target === this.w / 2) return;
    let nearest, best = Infinity;
    for (const card of this.cards) {
      if (survivors && !survivors.has(card.id)) continue;
      const x = this.x.value + card.x.value * this.zoom.value;
      const y = this.y.value + card.y.value * this.zoom.value;
      const d = Math.hypot(x - this.w / 2, y - this.h / 2);
      if (d < best) {
        best = d;
        nearest = { id: card.id, x: x / this.w, y: y / this.h,
          zoom: original ? null : this.zoom.target, fitted: this.fitted };
      }
    }
    return nearest;
  }

  // Opening a favorite can promote it to the first page. Keep a second
  // anchor only if the card about to move is the one positioning the view.
  returnView(opening) {
    const view = this.view();
    if (view?.id === opening) {
      const others = new Set(this.cards.map(card => card.id));
      others.delete(opening);
      view.fallback = this.view(others);
    }
    return view;
  }

  layout(columns) {
    const rows = Math.max(1, Math.ceil(this.cards.length / columns));
    const tableWidth = (columns - 1) * pitchX + width;
    const tableHeight = (rows - 1) * pitchY + height;
    const fit = Math.min(1.2, (this.w - 38) / tableWidth, (this.h - 32) / tableHeight);
    return {columns, rows, tableWidth, tableHeight, fit};
  }

  home(fit) {
    if (this.pointers.size) return;
    this.fitted = fit;
    // A narrow phone's tall single column would shrink to illegible dots.
    // Find the arrangement that gives each artifact the most room instead.
    let layout = this.layout(this.naturalColumns);
    if (fit) {
      for (let n = 1; n <= this.cards.length; n++) {
        const candidate = this.layout(n);
        if (candidate.fit > layout.fit) layout = candidate;
      }
    }
    Object.assign(this, layout);
    this.minimum = Math.max(.1, Math.min(.45, this.fit));
    this.initial = Math.min(1, (this.w - 40) / this.tableWidth);
    if (this.rows === 2 && this.columns >= 2) this.initial = Math.min(this.initial, Math.max(.75, (this.h - 26) / this.tableHeight));
    this.zoom.target = Math.max(this.minimum, fit ? this.fit : this.initial);
    this.x.target = this.w / 2;
    this.y.target = Math.max(this.h / 2, this.tableHeight * this.zoom.target / 2 + 16);
    this.arrange();
  }

  // Large overviews are for finding a title. A wide monitor can fit the
  // entire page above the usual scale threshold, including 24 live frames.
  get overview() {
    const scale = Math.min(this.zoom.value, this.zoom.target);
    if (this.cards.length <= 10) return scale < .42;
    return scale < .7 || (this.fitted && scale <= this.fit);
  }

  slot(i) {
    const row = Math.floor(i / this.columns);
    const count = Math.min(this.columns, this.cards.length - row * this.columns);
    return {x: (i % this.columns - (count - 1) / 2) * pitchX, y: (row - (this.rows - 1) / 2) * pitchY};
  }

  arrange() {
    this.cards.forEach((card, index) => {
      if (card === this.drag) return;
      const slot = this.slot(index);
      card.x.target = slot.x;
      card.y.target = slot.y;
      // Only the card in hand rotates. Translating flat neighbors avoids
      // resampling every preview and its shadow during each displacement.
      card.tilt.target = 0;
      card.lift.target = 0;
    });
  }

  // Limit how far a throw can travel. A finger can pull past the edge,
  // but the camera always settles with content on screen.
  bound(value, size, extent, scale, pulling = false) {
    const edge = Math.max(0, (extent * scale - size) / 2 + 18);
    const center = size / 2;
    const stop = clamp(value, center - edge, center + edge);
    return pulling ? stop + (value - stop) * .29 : stop;
  }

  aim(x, y, z, direct = false) {
    this.zoom.target = z;
    this.x.target = this.bound(x, this.w, this.tableWidth, z, direct);
    this.y.target = this.bound(y, this.h, this.tableHeight, z, direct);
    if (direct) for (const s of [this.x, this.y, this.zoom]) s.set(s.target);
  }

  magnify(factor, x = this.w / 2, y = this.h / 2) {
    if (this.pointers.size) return;
    const z = clamp(this.zoom.target * factor, this.minimum, 2.25);
    const ratio = z / this.zoom.target;
    this.aim(x + (this.x.target - x) * ratio, y + (this.y.target - y) * ratio, z);
  }

  reveal(card, control) {
    const z = this.zoom.target;
    function axis(camera, center, extent, viewport, offset, size) {
      const detail = control && extent*z + 24 > viewport;
      const margin = Math.min(viewport/2, (detail ? size : extent)*z/2 + 12);
      const point = (center + (detail ? offset : 0))*z;
      return clamp(camera, margin - point, viewport - margin - point);
    }
    this.aim(axis(this.x.target,card.x.target,width,this.w,control?.x,control?.width),
      axis(this.y.target,card.y.target,height,this.h,control?.y,control?.height), z);
  }

  down(p) {
    if (this.pointers.size >= 2) return;
    // The first tap catches a moving table. Only a stationary tap opens
    // the artifact. Ignore the final subpixel tail of a settling spring.
    this.braking = p.touch && (Math.hypot(this.x.target-this.x.value, this.y.target-this.y.value) > 5 ||
      Math.hypot(this.x.speed,this.y.speed) > 90 || Math.abs(this.zoom.target-this.zoom.value) > .02);
    this.pointers.set(p.id, p);
    this.x.set(this.x.value);
    this.y.set(this.y.value);
    this.zoom.set(this.zoom.value);
    if (this.pointers.size === 2) {
      this.drop(true);
      const [a,b] = this.pointers.values();
      this.pinch = {origin: midpoint(a,b), span: Math.max(1,distance(a,b)), zoom:this.zoom.value, x:this.x.value, y:this.y.value};
      this.moved = true;
      return;
    }
    // Stopping a fling consumes a tap. A deliberate hold can still lift
    // the card and a drag from its grip can start immediately.
    this.moved = false;
    this.begin(p);
    if (p.card && !this.reduced) p.card.lift.target = -.32;
  }

  begin(p) {
    this.start = p;
    this.origin = {x:this.x.value, y:this.y.value};
    this.vx = this.vy = 0;
  }

  lift() {
    if (this.drag || this.pinch || !this.start?.card) return;
    this.drag = this.start.card;
    this.moved = true;
    this.before = this.cards.slice();
    this.grabX = this.drag.x.value - (this.start.x - this.x.value) / this.zoom.value;
    this.grabY = this.drag.y.value - (this.start.y - this.y.value) / this.zoom.value;
    this.drag.lift.target = 1;
    this.follow(this.start);
  }

  move(p) {
    const prev = this.pointers.get(p.id);
    if (!prev) return;
    this.pointers.set(p.id,p);
    if (this.pinch) {
      const [a,b] = this.pointers.values();
      const mid = midpoint(a,b), pin = this.pinch;
      const z = clamp(pin.zoom * distance(a,b) / pin.span, this.minimum, 2.25);
      this.aim(mid.x + (pin.x - pin.origin.x) * z / pin.zoom, mid.y + (pin.y - pin.origin.y) * z / pin.zoom, z, true);
      return;
    }
    const start = this.start;
    const elapsed = Math.max(4,p.time - prev.time);
    const weight = 1 - Math.exp(-elapsed / 32);
    this.vx += ((p.x-prev.x)/elapsed - this.vx) * weight;
    this.vy += ((p.y-prev.y)/elapsed - this.vy) * weight;
    if (!this.moved) {
      if (distance(p,start) < (start.touch ? 7 : 4)) return;
      if (start.card && (!start.touch || start.grip)) this.lift();
      this.moved = true;
    }
    if (!this.drag && start.card) start.card.lift.target = 0;
    if (this.drag) this.follow(p);
    else this.aim(this.origin.x + p.x - start.x, this.origin.y + p.y - start.y, this.zoom.value, true);
  }

  follow(p) {
    const card = this.drag;
    const z = this.zoom.value;
    card.x.set((p.x - this.x.value) / z + this.grabX);
    card.y.set((p.y - this.y.value) / z + this.grabY);
    card.tilt.target = this.reduced ? 0 : clamp(this.grabX / 34 + this.vx * 3, -7, 7);
    const current = this.cards.indexOf(card);
    const center = {x:card.x.value, y:card.y.value};
    let nearest = current, best = distance(center, this.slot(current)) - 22;
    for (let i=0; i<this.cards.length; i++) {
      const d = distance(center, this.slot(i));
      if (d < best) { nearest = i; best = d; }
    }
    if (nearest !== current) this.insert(current,nearest);
  }

  insert(from,to) {
    const [card] = this.cards.splice(from,1);
    this.cards.splice(to,0,card);
    this.arrange();
  }

  remember(before) {
    this.undo.push(before);
    if (this.undo.length > 40) this.undo.shift();
    this.redo.length = 0;
  }

  drop(cancel) {
    if (this.start?.card) this.start.card.lift.target = 0;
    if (!this.drag) return false;
    const changed = !cancel && this.before.indexOf(this.drag) !== this.cards.indexOf(this.drag);
    if (cancel) this.cards = this.before;
    if (changed) this.remember(this.before);
    this.drag = null;
    this.arrange();
    return changed;
  }

  up(p) {
    const prev = this.pointers.get(p.id);
    if (!prev) return;
    this.pointers.delete(p.id);
    if (this.pinch) {
      this.pinch = null;
      this.begin(this.pointers.values().next().value);
      return;
    }
    const throwTime = !this.reduced && this.moved && !this.drag && p.time - prev.time < 90 ? 145 : 0;
    this.aim(this.x.value + clamp(this.vx,-3,3)*throwTime, this.y.value + clamp(this.vy,-3,3)*throwTime, this.zoom.value);
    if (throwTime) {
      this.x.speed = (this.x.target - this.x.value) * 9;
      this.y.speed = (this.y.target - this.y.value) * 9;
    }
    const changed = this.drop(false);
    this.start = null;
    return changed;
  }

  cancel() {
    if (!this.pointers.size) return;
    this.moved = true;
    this.drop(true);
    this.start = this.pinch = null;
    this.pointers.clear();
    this.aim(this.x.value, this.y.value, this.zoom.value);
  }

  history(back) {
    const source = back ? this.undo : this.redo;
    if (!source.length || this.pointers.size) return;
    (back ? this.redo : this.undo).push(this.cards);
    this.cards = source.pop();
    this.arrange();
  }

  step(seconds) {
    let scrolling = false;
    seconds = clamp(seconds, 1/1000, .05);
    // Move the camera under a held card, even without fresh pointer events.
    if (this.drag) {
      const p = this.pointers.values().next().value;
      const speed = (n, size) => clamp((46-n)/46,0,1) - clamp((n-size+46)/46,0,1);
      const x = this.x.value, y = this.y.value;
      const z = this.zoom.value;
      this.x.set(this.bound(x + speed(p.x,this.w)*seconds*620, this.w,this.tableWidth,z));
      this.y.set(this.bound(y + speed(p.y,this.h)*seconds*620, this.h,this.tableHeight,z));
      if (x !== this.x.value || y !== this.y.value) {
        this.follow(p);
        scrolling = true;
      }
    }
    // Only the final substep determines whether the springs are still active.
    let moving = false;
    for (let left = seconds; left > 0; left -= 1/120) {
      moving = false;
      const dt = Math.min(left,1/120);
      const advance = (spring,tolerance) => { if (spring.step(dt,this.reduced,tolerance)) moving = true; };
      advance(this.zoom,.0001);
      advance(this.x); advance(this.y);
      const cardTolerance = restingDistance / this.zoom.value;
      for (const card of this.cards) {
        advance(card.x,cardTolerance); advance(card.y,cardTolerance);
        advance(card.tilt,.025); advance(card.lift,.001);
      }
    }
    return scrolling || moving;
  }
}
