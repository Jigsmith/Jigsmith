import { clearGalleryPreviews } from './gallery-previews.js';

// A pull reuses the current space's form for the query, filters and error UI.
export function initializeGalleryRefresh(root, form, events, search) {
  const indicator = root.querySelector('[data-gallery-refresh]');
  if (!indicator) return;
  const main = indicator.closest('main');
  const status = indicator.querySelector('[role=status]');
  const phone = matchMedia('(max-width: 767px)');
  const threshold = 80;
  let start, active;

  function show(phase) {
    if (main.dataset.refresh === phase) return;
    main.dataset.refresh = phase;
    status.textContent = status.dataset[phase];
  }

  function reset() {
    start = null;
    delete main.dataset.refresh;
    main.style.removeProperty('--pull-offset');
    indicator.style.removeProperty('--pull-progress');
    status.textContent = '';
  }

  events.on(form, 'htmx:before:request', event => {
    if (active === true) active = event.detail.ctx;
  });
  events.on(form, 'htmx:finally:request', event => {
    if (active !== event.detail.ctx) return;
    active = null;
    reset();
  });
  // If a search removes the touched card, its touchend won't reach main.
  events.on(root, 'htmx:after:swap', () => {
    if (start && !start.target.isConnected) reset();
  });

  events.on(main, 'touchstart', event => {
    if (start) reset();
    if (!phone.matches || active || window.scrollY > 0 || event.touches.length !== 1 ||
        event.target.closest('button, input, textarea, select, dialog, [contenteditable], [role=menu], .capability-wrap')) return;
    start = event.touches[0];
  }, { passive: true });

  function move(event) {
    if (!start) return;
    const touch = event.touches[0];
    if (event.touches.length !== 1 || touch.identifier !== start.identifier ||
        window.scrollY > 0 || !event.cancelable) return reset();
    const dy = touch.clientY - start.clientY;
    if (dy <= 0 || dy <= Math.abs(touch.clientX - start.clientX)) return reset();
    event.preventDefault();
    // Follow the finger at first, then resist longer pulls. The content
    // travels 48px at the release threshold and never more than 120px.
    const offset = 120 * dy / (120 + dy);
    show(dy >= threshold ? 'release' : 'pull');
    main.style.setProperty('--pull-offset', offset + 'px');
    indicator.style.setProperty('--pull-progress', Math.min(dy / threshold, 1));
  }

  // Only a pull from the top needs to cancel a native scroll. Arm the
  // listener before the gesture starts and let the browser scroll freely
  // everywhere else.
  let stopMove;
  function trackTop() {
    if (phone.matches && window.scrollY <= 0) {
      stopMove ??= events.on(main, 'touchmove', move, { passive: false });
    } else if (stopMove) {
      stopMove();
      stopMove = null;
      if (start) reset();
    }
  }
  events.on(phone, 'change', trackTop);
  events.on(window, 'scroll', trackTop, { passive: true });
  trackTop();

  events.on(main, 'touchcancel', () => { if (start) reset(); });
  events.on(main, 'touchend', event => {
    if (!start) return;
    if (event.touches.length || !phone.matches || window.scrollY > 0 || main.dataset.refresh !== 'release') return reset();
    start = null;
    active = true;
    main.style.removeProperty('--pull-offset');
    show('loading');
    clearGalleryPreviews();
    search();
  });
}
