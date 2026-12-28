import { clearGalleryPreviews } from './gallery-previews.js';

// Pull and keyboard activation share the current space's search request.
// Its existing form owns the query, filters, cancellation and error UI.
export function initializeGalleryRefresh(root, form, events, search) {
  const control = root.querySelector('[data-gallery-refresh]');
  if (!control) return;
  const main = control.closest('main');
  const button = control.querySelector('button');
  const status = control.querySelector('[role=status]');
  const threshold = 80;
  let start, active;
  control.hidden = false;

  function reset() {
    start = null;
    control.removeAttribute('data-ready');
    control.style.removeProperty('--pull-angle');
    if (!active) status.textContent = '';
  }

  function refresh() {
    if (active) return;
    reset();
    active = true;
    button.setAttribute('aria-busy', 'true');
    status.textContent = status.dataset.loading;
    clearGalleryPreviews();
    search();
  }

  events.on(button, 'click', refresh);
  events.on(form, 'htmx:before:request', event => {
    if (active === true) active = event.detail.ctx;
  });
  events.on(form, 'htmx:finally:request', event => {
    if (active !== event.detail.ctx) return;
    active = null;
    button.removeAttribute('aria-busy');
    reset();
  });

  events.on(main, 'touchstart', event => {
    reset();
    if (active || window.scrollY > 0 || event.touches.length !== 1 ||
        event.target.closest('button, input, textarea, select, dialog, [contenteditable], [role=menu]')) return;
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
    const ready = dy >= threshold;
    control.toggleAttribute('data-ready', ready);
    control.style.setProperty('--pull-angle', 270 * Math.min(dy / threshold, 1) + 'deg');
    const label = ready ? status.dataset.release : status.dataset.pull;
    if (status.textContent !== label) status.textContent = label;
  }

  // Only a pull from the top needs to cancel a native scroll. Arm the
  // listener before the gesture starts and let the browser scroll freely
  // everywhere else.
  let stopMove;
  function trackTop() {
    if (window.scrollY <= 0) {
      stopMove ??= events.on(main, 'touchmove', move, { passive: false });
    } else if (stopMove) {
      stopMove();
      stopMove = null;
      if (start) reset();
    }
  }
  events.on(window, 'scroll', trackTop, { passive: true });
  trackTop();

  events.on(main, 'touchcancel', reset);
  events.on(main, 'touchend', event => {
    if (start && !event.touches.length && window.scrollY <= 0 && control.hasAttribute('data-ready')) refresh();
    else reset();
  });
}
