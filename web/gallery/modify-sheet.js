/* The conversation on a phone: a sheet over the artifact.
 *
 * The artifact stays where it is. The conversation rises over it from the
 * message bar, and one handle on its top edge sizes it: closed (the edge is the
 * bar's own), half the window, or full, which leaves a strip of the artifact
 * showing to go back to. A drag follows the finger and lands on the nearest
 * size; a tap opens it, then goes between half and full.
 *
 * Only the sheet's top edge ever moves. A conversation is anchored to the foot of
 * the window, so a move uncovers its words rather than carrying them; what is
 * read from its start (History) hangs from the edge instead. Either way it is
 * laid out at its tallest for as long as the edge is moving, and at its real
 * size once it rests. The stylesheet draws both from a few custom properties
 * (modify-shell.css, "the sheet"); this module only sets them.
 */
import { pointerVelocity } from './modify-float.js';

const STRIP_PX = 44;              // of the artifact, over a full sheet
const HALF_SHARE = 0.44;          // of the window, over a half one
const SHORT_WINDOW_PX = 480;      // has no half worth reading in
const FADED_IN_PX = 96;           // off the bar, by when the words are all there
const DRAG_SLOP_PX = 6;
const MOVING_VELOCITY = 0.12;     // px per ms: let go faster than this, it goes that way
const TRAVEL_MS = 340;
const TRAVEL_LEAST_MS = 180;
// How much faster than its average the easing sets off (modify-shell.css).
const EASE_START = 3;

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

/* `handle` and `header` are what can be dragged; `ground` is the sheet's paper,
 * whose top is the edge; `scroller` holds the words. `barTop()` is where the bar
 * begins and `safeTop()` the window's unusable top; `hangs()` says the words are
 * read from their start, and `inUse()` that this window has a sheet at all.
 * `onOpen` and `onClose` ask the shell to change surface, which answers through
 * `show`; `onRest` follows every move. */
export function createSheet({
  root, handle, header, ground, scroller, listen,
  barTop, safeTop = () => 0, hangs = () => false, reducedMotion = () => false, inUse = () => true,
  onOpen, onClose, onRest = () => {}
}) {
  let stop = 'closed';            // where it is, or is on its way to
  let preferred = 'half';         // the size it opens at: the last one used
  let restingTop = null;          // the edge it was last laid out at, at rest
  let keyboard = 0;
  let travel = 0;                 // the timer of a move under way
  let drag = null;
  let dragsClick = false;         // the click a drag ends in is still to come
  let pulledOpen = false;         // the shell is opening it because of a drag

  const windowHeight = () => window.innerHeight || 0;

  // The edge's place at each size. Typing needs the room: the keyboard takes
  // the half the artifact was showing in, and so does a message as tall.
  function tops() {
    const full = safeTop() + STRIP_PX;
    const closed = barTop();
    const half = Math.round(windowHeight() * HALF_SHARE);
    const roomy = windowHeight() >= SHORT_WINDOW_PX && keyboard === 0 && closed - half >= FADED_IN_PX;
    return { closed, half: roomy ? half : full, full };
  }

  const set = (name, value) => root.style?.setProperty?.(name, value);

  // Lays the conversation out below `top`. The words keep their distance from the
  // foot, through a change of size and through being put away. Hanging ones keep
  // it from the edge, as far as there are words enough to fill the sheet. What
  // they keep is where the person left them: a layout too tall to allow it is
  // remembered only as such, and gives it back.
  let keptBelow = 0;              // scrolled past the foot
  let keptAbove = 0;              // scrolled past the edge
  let allowed = { above: 0, below: 0 }; // as much of them as the layout had room for
  let laidOutTop = 0;
  let scrollableAtZero = 0;       // how far they would scroll with the edge at 0
  let putAway = true;             // and the browser has forgotten the scroll
  const scrolled = () => ({
    above: scroller.scrollTop,
    below: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop
  });
  function layOut(top) {
    const visible = Boolean(scroller?.clientHeight);
    if (visible) {
      const now = scrolled();
      const movedSince = now.above !== allowed.above || now.below !== allowed.below;
      if (movedSince && !putAway) keptBelow = now.below;
      if (movedSince || putAway) keptAbove = now.above;
      scrollableAtZero = now.above + now.below - laidOutTop;
    }
    set('--sheet-top', `${top}px`);
    laidOutTop = top;
    if (visible) {
      if (hangs()) scroller.scrollTop = keptAbove;
      else scroller.scrollTop += scrolled().below - keptBelow;
      allowed = scrolled();
    }
    putAway = !visible;
  }

  // How far the words are from where they are laid out, with the edge at `top`.
  function wordsShift(top) {
    const lowered = top - tops().full;
    // They stand still, until there are none above left to uncover.
    if (!hangs()) return Math.min(Math.max(0, keptBelow - allowed.below), lowered) - lowered;
    return allowed.above - Math.min(keptAbove, Math.max(0, scrollableAtZero + top));
  }

  // Draws the edge at `top`. Just off the bar, the bar is gone before the words
  // come: two message fields are never read at once.
  function draw(top, risen = tops().closed - top) {
    set('--sheet-offset', `${Math.round((top - tops().full) * 10) / 10}px`);
    set('--sheet-shift', `${Math.round(wordsShift(top) * 10) / 10}px`);
    set('--sheet-ground', String(clamp(risen / 24, 0, 1)));
    set('--sheet-bar', String(1 - clamp(risen / 36, 0, 1)));
    set('--sheet-words', String(clamp((risen - 36) / (FADED_IN_PX - 36), 0, 1)));
  }
  // At a size, or on its way to one, it is all there however far that is.
  const drawAtStop = () => draw(tops()[stop], stop === 'closed' ? 0 : Infinity);

  const isMoving = () => Boolean(travel || drag?.moving || drag?.caught);
  // Full, or as good as: the keyboard can leave a half sheet no less.
  const coversArtifact = () => stop !== 'closed' && !isMoving() && tops()[stop] === tops().full;
  const edge = () => (isMoving() ? ground?.getBoundingClientRect?.().top : null) ?? tops()[stop];

  // Ready to move: laid out at its tallest and drawn where it already is.
  function loosen(from) {
    clearTimeout(travel);
    travel = 0;
    root.classList?.remove('modify-sheet-travelling', 'modify-sheet-covers');
    root.classList?.add('modify-sheet-moving');
    layOut(tops().full);
    draw(from);
  }

  function stopMoving() {
    clearTimeout(travel);
    travel = 0;
    root.classList?.remove('modify-sheet-travelling', 'modify-sheet-moving', 'modify-sheet-covers');
  }

  function rest() {
    stopMoving();
    restingTop = tops()[stop];
    drawAtStop();
    set('--sheet-offset', '0px');
    set('--sheet-shift', '0px');
    layOut(restingTop);
    root.dataset.sheet = stop;
    if (coversArtifact()) root.classList?.add('modify-sheet-covers');
    onRest();
  }

  // `velocity` is the finger's, in px per ms: the edge carries on at its speed.
  function travelTo(next, { velocity = 0, from = edge() } = {}) {
    stop = next;
    root.dataset.sheet = stop;
    const to = tops()[stop];
    if (reducedMotion() || Math.abs(to - from) < 1) { rest(); return; }
    loosen(from);
    ground?.getBoundingClientRect?.();           // drawn there before it sets off
    const toward = velocity * Math.sign(to - from);
    const ms = toward > 0 ? clamp((EASE_START * Math.abs(to - from)) / toward, TRAVEL_LEAST_MS, TRAVEL_MS) : TRAVEL_MS;
    set('--sheet-ms', `${Math.round(ms)}ms`);
    root.classList?.add('modify-sheet-travelling');
    drawAtStop();
    travel = setTimeout(rest, ms + 30);
  }

  // A size the person picked is the one it opens at next time.
  function choose(size, motion) {
    preferred = size;
    travelTo(size, motion);
  }

  // --------------------------------------------------------------- the drag
  function startDrag(event) {
    dragsClick = false;
    if (drag) {
      if (event.pointerId !== drag.id) endDrag(event, { cancelled: true });
      return;
    }
    if (event.button > 0 || !inUse()) return;
    drag = {
      id: event.pointerId, by: event.currentTarget ?? handle, from: stop,
      y0: event.clientY, top0: edge(), moving: false, samples: []
    };
    sample(event);
    // A quick mouse is off the handle, and over the artifact's frame, before it
    // has moved far enough to be a drag: the frame lets it pass (the stylesheet).
    // The header waits until then: what is on it still has to be pressed.
    root.classList?.add('modify-sheet-held');
    if (drag.by !== handle) return;
    capture();
    if (!travel) return;
    loosen(drag.top0);                           // caught on its way: it waits
    drag.caught = true;
  }

  function capture() {
    try { drag.by?.setPointerCapture?.(drag.id); } catch { /* already gone */ }
  }

  function sample(event) {
    drag.samples.push({ t: event.timeStamp, x: event.clientX, y: event.clientY });
    if (drag.samples.length > 16) drag.samples.shift();
  }

  function beginDrag(event) {
    // It sets off from rest: the slop is not made up in a jump, nor is more lost.
    drag.y0 += clamp(event.clientY - drag.y0, -DRAG_SLOP_PX, DRAG_SLOP_PX);
    drag.top0 = edge();
    drag.moving = true;
    capture();
    if (stop === 'closed') {
      pulledOpen = true;
      onOpen();
      pulledOpen = false;
    }
    loosen(drag.top0);
  }

  function moveDrag(event) {
    if (!drag || event.pointerId !== drag.id) return;
    sample(event);
    if (!drag.moving) {
      if (Math.abs(event.clientY - drag.y0) < DRAG_SLOP_PX) return;
      beginDrag(event);
    }
    event.preventDefault?.();
    const { closed, full } = tops();
    draw(clamp(drag.top0 + event.clientY - drag.y0, full, closed));
  }

  // Lets go of the sheet, and says where it was.
  function dropDrag() {
    const from = edge();
    if (!drag) return from;
    root.classList?.remove('modify-sheet-held');
    dragsClick = drag.moving;
    try { drag.by?.releasePointerCapture?.(drag.id); } catch { /* never captured */ }
    drag = null;
    return from;
  }

  function endDrag(event, { cancelled = false } = {}) {
    if (!drag || (!cancelled && event.pointerId !== drag.id)) return;
    const ended = drag;
    const from = dropDrag();
    if (!ended.moving) {                         // a tap: the click decides
      if (ended.caught) travelTo(stop, { from }); // from where it was going
      return;
    }
    const velocity = cancelled ? 0 : pointerVelocity(ended.samples, event.timeStamp).y;
    const next = cancelled ? ended.from : landing(from, velocity);
    if (next === 'closed') {
      travelTo('closed', { velocity, from });
      onClose();
    } else {
      choose(next, { velocity, from });
    }
  }

  // The nearest size. Let go while still moving, it is the next one that way,
  // however short or fast the pull was.
  function landing(from, velocity) {
    const places = Object.entries(tops());
    const ahead = places.filter(([, top]) => (top - from) * velocity > 0);
    const reachable = Math.abs(velocity) >= MOVING_VELOCITY && ahead.length ? ahead : places;
    return reachable.reduce((best, place) => (Math.abs(place[1] - from) < Math.abs(best[1] - from) ? place : best))[0];
  }

  function tap() {
    if (stop === 'closed') { onOpen(); return; }
    const { half, full } = tops();
    if (half === full) onClose();
    else choose(stop === 'half' ? 'full' : 'half');
  }

  for (const grip of [handle, header]) {
    listen(grip, 'pointerdown', startDrag);
    // A drag that ends on a control has not pressed it. A key's click is its own.
    listen(grip, 'click', (event) => {
      if (!dragsClick || event.detail === 0) return;
      dragsClick = false;
      event.preventDefault?.();
      event.stopImmediatePropagation?.();
    }, true);
  }
  // A press on the header can leave it before it is a drag, so the window follows it.
  listen(window, 'pointermove', moveDrag);
  listen(window, 'pointerup', endDrag);
  const cancelDrag = (event) => { if (event.pointerId === drag?.id) endDrag(event, { cancelled: true }); };
  listen(window, 'pointercancel', cancelDrag);
  // A finger is captured by what it lands on, which loses it as the header takes over.
  listen(window, 'lostpointercapture', (event) => { if (event.target === drag?.by) cancelDrag(event); });
  listen(handle, 'click', tap);
  // Around its controls the header is the handle too, which has little room there.
  listen(header, 'click', (event) => { if (inUse() && !event.target?.closest?.('button')) tap(); });
  listen(handle, 'keydown', (event) => {
    dragsClick = false;
    const step = { ArrowUp: 1, ArrowDown: -1 }[event.key];
    if (!step) return;
    event.preventDefault?.();
    const { half, full } = tops();
    const sizes = half === full ? ['closed', 'full'] : ['closed', 'half', 'full'];
    const at = sizes.includes(stop) ? sizes.indexOf(stop) : sizes.indexOf('full');
    const next = sizes[at + step];
    if (!next) return;
    if (next === 'closed') { onClose(); return; }
    preferred = next;
    if (stop === 'closed') onOpen();
    else travelTo(next);
  });

  // The window has no sheet now: whatever it was doing is over.
  function leave() {
    const settled = stop === 'closed' && !drag && !travel;
    dropDrag();
    stop = 'closed';
    if (!settled) rest();
  }

  return {
    // The conversation is open, or not. `size` asks for one; else the last used.
    // Whoever says so takes the sheet from a finger that has it, unless the
    // finger is what opened it. `still` opens it with no way up: it is just there.
    show(open, size = preferred, { still = false } = {}) {
      if (!inUse()) { leave(); return; }
      if (open === (stop !== 'closed')) return;
      if (pulledOpen) { stop = preferred; return; }
      const from = dropDrag();
      const next = open ? size : 'closed';
      travelTo(next, { from: open && still ? tops()[next] : from });
    },
    // Gives what is in it all the room there is.
    raise() { if (stop !== 'closed') travelTo('full', { from: dropDrag() }); },
    // The window, the bar or the keyboard changed.
    layout({ keyboardInset = keyboard } = {}) {
      keyboard = keyboardInset;
      if (stop === 'closed' || isMoving() || tops()[stop] === restingTop) return;
      travelTo(stop, { from: restingTop ?? tops()[stop] });
    },
    coversArtifact,
    isMoving,
    dispose() { dropDrag(); stopMoving(); }
  };
}
