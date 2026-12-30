import { World, width, height } from './workbench-world.js';
import { initializeGalleryWidgets } from './gallery-widgets.js';
import { managesGallerySession } from './gallery-picture-cache.js';

const $ = selector => document.querySelector(selector);
const stage = $('.stage'), plane = $('.plane'), slot = $('.slot');
const search = $('input[type=search]'), alert = $('[role=alert]');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const percent = new Intl.NumberFormat(document.documentElement.lang, {style:'percent'});
const position = new Intl.NumberFormat(document.documentElement.lang);
const maxLivePreviews = 8;
const controls = Object.fromEntries([...document.querySelectorAll('[data-act]')].map(node => [node.dataset.act,node]));
const partition = document.documentElement.dataset.pictureSession || '';
const pendingStars = new Set();
let starRevision = 0;
let world, deck, nodes, bounds, storageKey;
let frame, previous, hold, dismissal, request, debounce;
let overview, starredOnly, lastSlot, lastUndo, lastRedo;
let events = [], lastDrag, lastZoom, lastPlane, lastTargetSize;
let touchInput = false;

// Input, timers and completions wake a single sleeping loop. Only simulation
// time is bounded after a stall. Pointer coordinates never lag by a tick.
function send(event) {
  events.push(event);
  if (!frame) frame = requestAnimationFrame(tick);
}

function tick(now) {
  const queue = events;
  events = [];
  for (const event of queue) handle(event);
  const moving = world.step(previous ? (now - previous) / 1000 : 1/60);
  paint();
  previous = moving ? now : 0;
  frame = moving || events.length ? requestAnimationFrame(tick) : 0;
}

// The camera excludes the floating controls, but the artwork can continue
// behind them. Read layout only on resize and when a new page arrives.
function viewport() {
  const {width,height,left,top} = stage.getBoundingClientRect();
  return {width,height:height - parseFloat(getComputedStyle(stage).paddingBottom),left,top};
}

function paint() {
  const z = world.zoom.value;
  const camera = `translate(${world.x.value}px,${world.y.value}px) scale(${z})`;
  if (camera !== lastPlane) plane.style.transform = lastPlane = camera;
  // At small sizes the title is more useful than a miniature document.
  // Hide wells before zooming out so the observer never opens a page of frames.
  const compact = world.overview;
  if (overview !== compact) {
    overview = compact;
    plane.classList.toggle('overview',compact);
  }
  if (z !== lastZoom) {
    // Keep the hit area at least 44 screen pixels. Change layout at a few
    // scale thresholds only, never on each frame of a pinch.
    const size = z >= 1 ? 44 : z >= .85 ? 52 : z >= .7 ? 64 : 106;
    if (size !== lastTargetSize) {
      plane.style.setProperty('--target-size', size + 'px');
      plane.classList.toggle('small', size === 106);
      lastTargetSize = size;
    }
    const label = percent.format(z);
    if (label !== controls.reset.textContent) controls.reset.textContent = label;
    if (controls.in.disabled !== (z >= 2.25)) controls.in.disabled = z >= 2.25;
    if (controls.out.disabled !== (z <= world.minimum)) controls.out.disabled = z <= world.minimum;
    lastZoom = z;
  }
  if (lastDrag !== world.drag) {
    if (lastDrag) nodes.get(lastDrag.id)?.classList.remove('held');
    lastDrag = world.drag;
    slot.hidden = !lastDrag;
    if (lastDrag) nodes.get(lastDrag.id).classList.add('held');
  }
  const index = world.drag ? world.cards.indexOf(world.drag) : -1;
  if (index >= 0 && index !== lastSlot) {
    const landing = world.slot(index);
    slot.style.transform = `translate(${landing.x - width/2}px,${landing.y - height/2}px)`;
  }
  lastSlot = index;
  for (const card of world.cards) {
    const x = card.x.value, y = card.y.value, angle = card.tilt.value, lift = card.lift.value;
    if (card.px === x && card.py === y && card.angle === angle && card.scale === lift) continue;
    card.px = x; card.py = y; card.angle = angle; card.scale = lift;
    nodes.get(card.id).style.transform =
      `translate(${x-width/2}px,${y-height/2 - lift*8}px) rotate(${angle}deg) scale(${1 + lift*.045})`;
  }
  if (lastUndo !== !world.undo.length) controls.undo.disabled = lastUndo = !world.undo.length;
  if (lastRedo !== !world.redo.length) controls.redo.disabled = lastRedo = !world.redo.length;
}

// Keep a live preview in place only when the server returns its same
// viewer-specific reuse key. Reparenting an iframe restarts the document.
function receiveCards(next) {
  const incoming = new Map();
  for (const article of next.querySelectorAll('.card')) {
    const id = article.dataset.id;
    const current = nodes?.get(id);
    const key = article.querySelector('.card-widget').dataset.widgetKey;
    if (key && current?.querySelector('.card-widget').dataset.widgetKey === key &&
        current.querySelector('a').textContent === article.querySelector('a').textContent &&
        !current.querySelector('.widget-failed')) {
      const star = article.querySelector('.star');
      if (star) current.querySelector('.star')?.setAttribute('aria-pressed',star.getAttribute('aria-pressed'));
      incoming.set(id,current);
    } else {
      incoming.set(id,article);
      if (deck) deck.append(article);
    }
  }
  if (deck) {
    for (const [id,article] of nodes) if (incoming.get(id) !== article) article.remove();
    Object.assign(deck.dataset,next.dataset);
  } else {
    deck = next;
  }
  nodes = incoming;
}

function install(next) {
  if (next.dataset.partition !== partition) { retire(); return; }
  const first = !deck;
  const refresh = !first && ['query','offset','starred'].every(key => deck.dataset[key] === next.dataset[key]);
  const oldCards = new Map(world?.cards.map(card => [card.id,card]));
  receiveCards(next);
  starredOnly = deck.dataset.starred === 'true';
  const ids = [...nodes.keys()];
  lastZoom = null;
  storageKey = 'jigsmith-workbench/' + partition + '/' + deck.dataset.starred + '/' + deck.dataset.offset;
  if (!deck.dataset.query) {
    try {
      const ranks = new Map(JSON.parse(localStorage.getItem(storageKey) || '[]').map((id,i) => [id,i]));
      ids.sort((a,b) => (ranks.get(a) ?? -1) - (ranks.get(b) ?? -1));
    } catch { /* A restricted browser still has a working table. */ }
  }
  bounds = viewport();
  const previousWorld = world;
  const saved = first && history.state?.workbench;
  const view = refresh ? world.view(nodes) : saved?.partition === partition ? saved.view : null;
  world = new World(ids,bounds.width,bounds.height,reduced.matches,view);
  // A search or star filter changes destinations, not the identities of
  // surviving cards. Start from their previous position in screen space.
  if (previousWorld && !world.reduced) {
    for (const card of world.cards) {
      const old = oldCards.get(card.id);
      if (!old) continue;
      const x = previousWorld.x.value + old.x.value * previousWorld.zoom.value;
      const y = previousWorld.y.value + old.y.value * previousWorld.zoom.value;
      if (x < 0 || x > bounds.width || y < 0 || y > bounds.height) continue;
      card.x.value = (x - world.x.value) / world.zoom.value;
      card.y.value = (y - world.y.value) / world.zoom.value;
    }
  }
  if (lastDrag) nodes.get(lastDrag.id)?.classList.remove('held');
  lastDrag = null;
  slot.hidden = true;
  for (const filter of document.querySelectorAll('.filters button')) {
    filter.setAttribute('aria-pressed', (filter.dataset.filter === 'starred') === (deck.dataset.starred === 'true'));
  }
  $('.paging').replaceChildren(next.querySelector('[data-pages]').content);
  $('.empty').hidden = !!ids.length;
  $('.empty p').textContent = next.querySelector('[data-empty]')?.content.textContent || '';
  $('.empty button').hidden = !deck.dataset.query && deck.dataset.starred !== 'true';
  $('.dock').hidden = !ids.length;
  $('.hint').hidden = ids.length < 2;
  paint();
  // Observe the clipping surface itself. A small lead gives the next card
  // time to draw before the user reaches it, including during a fast fling.
  if (first) initializeGalleryWidgets(deck,stage,maxLivePreviews);
  window.htmx.process(deck);
}

function save(card) {
  if (card) {
    // A drop never waits for the network, even for the spoken announcement.
    const message = $('#move-message').content.cloneNode(true);
    message.querySelector('[data-title]').textContent = nodes.get(card.id).querySelector('a').textContent;
    message.querySelector('[data-position]').textContent = position.format(world.cards.indexOf(card) + 1);
    $('#workbench-status').replaceChildren(message);
  }
  if (deck.dataset.query) return;
  try {
    localStorage.setItem(storageKey, JSON.stringify(world.cards.map(c => c.id)));
  } catch { notify('storage'); }
}

function notify(key) {
  alert.textContent = alert.dataset[key];
  alert.hidden = false;
  clearTimeout(dismissal);
  dismissal = setTimeout(() => send({type:'dismiss'}),4500);
}

function retire() {
  document.documentElement.hidden = true;
  location.reload();
}

function load(url, delay = 0) {
  clearTimeout(debounce);
  request?.abort();
  const controller = request = new AbortController();
  debounce = setTimeout(async () => {
    const revision = starRevision;
    try {
      const headers = {'X-Jigsmith-Workbench':'cards', 'HX-Request':'true'};
      if (partition) headers['X-Jigsmith-Gallery-Session'] = partition;
      const response = await fetch(url,{signal:controller.signal, headers});
      if (controller.signal.aborted) return;
      if (response.redirected || response.status === 401) { retire(); return; }
      if (!response.ok) throw Error();
      const template = document.createElement('template');
      template.innerHTML = await response.text();
      const next = template.content.querySelector('.deck');
      if (!next) throw Error();
      send({type:'results',controller,next,url,revision});
    } catch {
      if (!controller.signal.aborted) send({type:'results',controller});
    }
  },delay);
}

function filter(starred, delay) {
  const url = new URL('/workbench', location.href);
  if (starred) url.searchParams.set('starred','1');
  if (search.value.trim()) url.searchParams.set('q',search.value.trim());
  load(url,delay);
}

async function toggle(id,button) {
  if (pendingStars.has(id)) return;
  pendingStars.add(id);
  const starred = button.getAttribute('aria-pressed') !== 'true';
  button.setAttribute('aria-pressed',starred);
  try {
    // Start the write immediately, including when opening the artifact next.
    const result = await window.apiFetch('/api/artifacts/'+encodeURIComponent(id)+'/starred',{
      method:'PUT', body:JSON.stringify({starred}), keepalive:true,
    });
    if (result.redirected || result.status === 401) { retire(); return; }
    if (!result.ok) throw Error();
    send({type:'starred',id,starred});
  } catch {
    send({type:'starred',id,starred:!starred,failed:true});
  }
}

function handle(e) {
  switch (e.type) {
    case 'down':
      world.down({...e,card:world.cards.find(c => c.id === e.artifact)});
      clearTimeout(hold);
      if (e.touch && e.artifact && !world.pinch) hold = setTimeout(() => send({type:'hold',start:e.time}),260);
      break;
    case 'hold':
      if (!world.moved && world.start?.time === e.start) world.lift();
      break;
    case 'move':
      world.move(e);
      if (world.moved) clearTimeout(hold);
      break;
    case 'up': {
      clearTimeout(hold);
      const card = world.drag;
      const tap = world.start?.id === e.id && !world.moved && !world.braking && e.tap;
      if (world.up(e)) save(card);
      else if (tap?.isConnected) tap.click();
      break;
    }
    case 'cancel': clearTimeout(hold); world.cancel(); break;
    case 'resize': {
      const before = bounds;
      bounds = viewport();
      if (bounds.width === before.width && bounds.height === before.height && world.reduced === reduced.matches) break;
      world.reduced = reduced.matches;
      world.resize(bounds.width,bounds.height);
      revealFocus();
      break;
    }
    case 'wheel':
      if (world.pointers.size) break;
      if (e.zoom) world.magnify(Math.exp(-e.dy*.006),e.x,e.y);
      else world.aim(world.x.target-e.dx,world.y.target-e.dy,world.zoom.target);
      break;
    case 'fit': case 'reset': world.home(e.type === 'fit'); break;
    case 'out': case 'in': world.magnify(e.type === 'in' ? 1.25 : .8); break;
    case 'undo': case 'redo':
      if (!world.pointers.size) {
        world.history(e.type === 'undo');
        save();
        revealFocus();
      }
      break;
    case 'help': $('dialog').showModal(); break;
    case 'dismiss': alert.hidden = true; break;
    case 'focus': case 'shift': {
      const card = world.cards.find(c => c.id === e.id);
      if (!card || world.pointers.size) break;
      const from = world.cards.indexOf(card), to = from + e.dx + e.dy * world.columns;
      if (e.type === 'shift' && to >= 0 && to < world.cards.length) {
        world.remember(world.cards.slice());
        world.insert(from,to);
        save(card);
      }
      world.reveal(card,e.control);
      break;
    }
    case 'filter':
      if (e.value === 'clear') search.value = '';
      else if (!request && starredOnly === (e.value === 'starred')) break;
      starredOnly = e.value === 'starred';
      filter(starredOnly);
      break;
    case 'search': filter(starredOnly,e.delay); break;
    case 'page': load(e.url); break;
    case 'results':
      if (request !== e.controller) break;
      request = null;
      if (!e.next) { starredOnly = deck.dataset.starred === 'true'; notify('error'); break; }
      // A late list response must not overwrite a confirmed star change.
      if (e.revision !== starRevision) { load(e.url); break; }
      history.replaceState(null,'',e.url);
      install(e.next);
      break;
    case 'star': toggle(e.id,e.button); break;
    case 'starred':
      pendingStars.delete(e.id);
      starRevision++;
      nodes.get(e.id)?.querySelector('.star')?.setAttribute('aria-pressed',e.starred);
      if (e.failed) notify('starError');
      else if (!request && deck.dataset.starred === 'true') load(location.href);
      break;
  }
}

install($('.deck'));
const observer = new ResizeObserver(() => send({type:'resize'}));
observer.observe(stage);
reduced.addEventListener('change', () => send({type:'resize'}));
window.addEventListener('blur', () => send({type:'cancel'}));
if (partition) {
  deck.addEventListener('htmx:before:request', event => {
    event.detail.ctx.request.headers['X-Jigsmith-Gallery-Session'] = partition;
  });
}
if (!managesGallerySession) {
  window.addEventListener('pagehide', e => { if (e.persisted) document.documentElement.hidden = true; });
  window.addEventListener('pageshow', e => { if (e.persisted) retire(); });
  // Non-secure development origins cannot use the encrypted picture cache.
  // Check the session directly when such a tab becomes visible again.
  if (partition) document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState !== 'visible') return;
    const root = document.documentElement;
    root.classList.add('checking-gallery-login');
    try {
      const response = await fetch('/gallery/session',{method:'HEAD',cache:'no-store',signal:AbortSignal.timeout(3000)});
      if (response.status === 204 && response.headers.get('X-Jigsmith-Gallery-Session') === partition) {
        root.classList.remove('checking-gallery-login');
        return;
      }
    } catch { /* Re-enter the authenticated page on an uncertain result. */ }
    retire();
  });
}

function point(type,e) {
  return {type,id:e.pointerId,x:e.clientX-bounds.left,y:e.clientY-bounds.top,time:e.timeStamp};
}
stage.addEventListener('pointerdown',e => {
  touchInput = e.pointerType === 'touch';
  if (e.button || e.metaKey || e.ctrlKey) return;
  // Buttons accept taps, but a swipe beginning over one should pan the
  // surface just like a swipe over the artwork. Never lift from a button.
  const card = e.target.closest('button') ? null : e.target.closest('.card');
  e.target.setPointerCapture(e.pointerId);
  send({...point('down',e),artifact:card?.dataset.id,grip:!!e.target.closest('.grip'),touch:touchInput});
});
stage.addEventListener('pointermove',e => {
  if (e.buttons) send(point('move',e));
});
stage.addEventListener('pointerup',e => {
  // The browser can drop the compatibility click after a swipe or resize.
  // A captured, stationary touch activates its original control on release.
  const up = point('up',e);
  if (e.pointerType === 'touch') up.tap = e.target.closest('button,a') || e.target.closest('.card')?.querySelector('a');
  send(up);
});
stage.addEventListener('pointercancel',() => send({type:'cancel'}));
stage.addEventListener('lostpointercapture',e => {
  if (e.buttons) send({type:'cancel'});
});
stage.addEventListener('contextmenu',e => { if (e.pointerType === 'touch') e.preventDefault(); });
stage.addEventListener('wheel',e => {
  e.preventDefault();
  const scale = e.deltaMode ? 18 : 1;
  send({...point('wheel',e),zoom:e.ctrlKey || e.metaKey,dx:e.deltaX*scale,dy:e.deltaY*scale});
},{passive:false});

stage.addEventListener('click',e => {
  const node = e.target.closest('.card');
  if (!node) return;
  // Keep keyboard and modified clicks native. A touch was handled on release,
  // and a mouse click can arrive in the same frame as the last motion.
  if (e.detail && !e.ctrlKey && !e.metaKey) {
    if (!touchInput && frame) { cancelAnimationFrame(frame); tick(performance.now()); }
    if (touchInput || world.moved) { e.preventDefault(); e.stopPropagation(); return; }
  }
  if (e.target.closest('button')) return;
  if (!e.target.closest('a')) { node.querySelector('a').click(); return; }
  // Browser Back should return to the same spot on a newly authenticated
  // page. Store only coordinates and IDs, never the gallery markup.
  try {
    const workbench = { partition, view: world.returnView(node.dataset.id) };
    history.replaceState({ ...history.state, workbench }, '');
  } catch { /* Navigation still works if history storage is restricted. */ }
},true);

function focusedControl(card, target) {
  // Coordinates relative to the card center, before camera scaling.
  const box = target.getBoundingClientRect(), base = card.getBoundingClientRect();
  const z = base.width / width;
  return {
    x:(box.left+box.width/2-base.left-base.width/2)/z,
    y:(box.top+box.height/2-base.top-base.height/2)/z,
    width:box.width/z,height:box.height/z,
  };
}
function revealFocus(target = stage.querySelector(':focus-visible')) {
  const card = target?.closest('.card');
  if (card) send({type:'focus',id:card.dataset.id,control:focusedControl(card,target)});
}
stage.addEventListener('focusin',e => {
  if (e.target.matches(':focus-visible')) revealFocus(e.target);
});
$('main').addEventListener('click',e => {
  const button = e.target.closest('button');
  if (button?.dataset.act) send({type:button.dataset.act});
  if (button?.dataset.filter) send({type:'filter',value:button.dataset.filter});
  if (button?.classList.contains('star')) send({type:'star',button,id:button.closest('.card').dataset.id});
  const page = e.target.closest('.paging a');
  if (page && !e.metaKey && !e.ctrlKey) { e.preventDefault(); send({type:'page',url:page.href}); }
});
search.addEventListener('input',() => send({type:'search',delay:135}));
search.form.addEventListener('submit',e => { e.preventDefault(); send({type:'search'}); search.blur(); });
document.addEventListener('keydown',e => {
  if ($('dialog').open || e.target === search) return;
  if (e.key === '/') { e.preventDefault(); search.focus(); return; }
  if (e.key === 'Escape') send({type:'cancel'});
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    send({type:e.shiftKey ? 'redo' : 'undo'});
  }
  const card = e.target.closest('.card');
  if (card && e.altKey && e.key.startsWith('Arrow')) {
    e.preventDefault();
    send({type:'shift',id:card.dataset.id,control:focusedControl(card,e.target),
      dx:Number(e.key==='ArrowRight')-Number(e.key==='ArrowLeft'),
      dy:Number(e.key==='ArrowDown')-Number(e.key==='ArrowUp')});
  }
});
