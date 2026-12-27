import { focusAndReveal } from './focus-reveal.js';

// Keep gallery previews near the viewport. Detaching an iframe destroys
// its live document. Both images and frames need fresh credentials on return.
export function initializeGalleryWidgets(root) {
  const selector = '[data-gallery-widget]';
  const widgets = new Map();
  const framesOnly = document.documentElement.dataset.widgetFramesOnly !== undefined;
  const visibility = typeof IntersectionObserver === 'function' && new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const widget = widgets.get(entry.target);
      if (!widget || !entry.target.isConnected) continue;
      if (entry.isIntersecting) mount(widget);
      else unmount(widget);
    }
  }, { rootMargin: '400px 0px' });

  // Let the first screen settle before spending work on neighboring cards.
  // Short visits can skip those documents entirely. Scrolling or resizing
  // starts observing immediately, even while a slow frame holds up load.
  const preloadDelayMs = 300;
  const pending = new Set();
  let preloadTimer;
  function startNearby() {
    window.removeEventListener('load', loaded);
    window.removeEventListener('scroll', startNearby);
    window.removeEventListener('resize', startNearby);
    clearTimeout(preloadTimer);
    pending.forEach(well => visibility.observe(well));
    pending.clear();
  }

  function loaded() {
    preloadTimer = setTimeout(startNearby, preloadDelayMs);
  }

  function unmount(widget) {
    const { well, node, image } = widget;
    // An initially distant card may never have mounted. Its original
    // credential can still expire before it first approaches the viewport.
    if (node?.parentNode === well) {
      node.dispatchEvent(new Event('jigsmith:widget-dispose'));
      node.remove();
      if (image) node.removeAttribute('src');
    }
    well.classList.remove('has-frame', 'widget-failed');
    widget.reload = true;
  }

  function mount(widget) {
    const { well, node, image } = widget;
    if (widget.refreshing || node?.parentNode === well) return;
    if (widget.fallback || (widget.reload && !image)) {
      refresh(widget);
      return;
    }
    if (widget.reload) {
      // Images can renew through their destination-checked redirect.
      node.src = well.dataset.widgetReload + '?r=' + performance.now();
    }
    well.classList.add('has-frame');
    well.append(node);
    node.dispatchEvent(new Event('jigsmith:widget-mounted', { bubbles: true }));
  }

  function visit(node, callback) {
    if (node.matches?.(selector)) callback(node);
    node.querySelectorAll?.(selector).forEach(well => callback(well));
  }

  // Recreate a failed image or a returning frame with current permissions.
  function refresh(widget) {
    const { well } = widget;
    if (!well.isConnected || widget.refreshing) return;
    // Keep observing this well until htmx replaces it. If a request fails
    // or gets canceled, scrolling back can retry with the current wrapper.
    widget.refreshing = true;
    unmount(widget);
    // Eager images can fail before htmx processes the initial document.
    // process() initializes this well and skips already wired elements.
    window.htmx.process(well);
    well.dispatchEvent(new Event('jigsmith:widget-refresh', { bubbles: true }));
  }

  function beforeSwap(event) {
    const { ctx } = event.detail;
    // htmx handles HX-Refresh before this point. Keep the monogram and
    // observer instead of swapping a transient error into the card.
    if (widgets.has(ctx.sourceElement) && ctx.response.status >= 400) event.preventDefault();
  }

  function refreshFinished(event) {
    const { sourceElement, response } = event.detail.ctx;
    const widget = widgets.get(sourceElement);
    if (!widget) return;
    widget.refreshing = false;
    if (response?.status !== 204) return;

    // The server confirmed removal. Keep observing the monogram and
    // request a readable frame if the glance returns on the same card.
    widget.fallback = true;
    const card = widget.well.closest('.card');
    const button = card?.querySelector('[data-widget-description]');
    if (!button) return;
    if (document.activeElement === button) focusAndReveal(card.querySelector('.card-title'));
    button.remove();
  }

  function imageError(event) {
    const widget = widgets.get(event.target.parentNode);
    if (!widget?.image || widget.node !== event.target) return;
    widget.fallback = true;
    refresh(widget);
  }

  // An image does not expose its document's accessibility tree. Request
  // the original, policy-checked frame without copying any guest content
  // into the app. The button stays outside the swap so a failure can retry.
  function readGlance(event) {
    const button = event.target.closest('[data-widget-description]');
    const widget = button && widgets.get(button.closest('.card').querySelector(selector));
    if (widget) refresh(widget);
  }

  function connectReader({ well, node, image }) {
    const button = well.closest('.card')?.querySelector('[data-widget-description]');
    if (!button) return;
    if (image) {
      button.hidden = framesOnly;
    } else if (node) {
      node.addEventListener('__avresolved', () => {
        if (node.parentNode !== well || !node.classList.contains('widget-ready')) return;
        // Stay in the gallery, even if the glance has since gained a
        // script. Never move focus into the guest or pull it back from
        // a reader who has already moved on.
        if (document.activeElement === button) {
          well.tabIndex = -1;
          well.setAttribute('role', 'group');
          well.setAttribute('aria-label', node.title);
          focusAndReveal(well);
        }
        button.remove();
      }, { once: true });
    }
  }

  function register(well, initial = false) {
    if (widgets.has(well)) return;
    const template = well.querySelector('template[data-widget-preview]');
    const node = template?.content.firstElementChild || well.querySelector('.card-widget-frame, .card-widget-image');
    template?.remove();
    // A controller can reconnect to the same DOM after disconnect removed
    // its previews. The well still has its server-owned refresh URL.
    const image = node?.tagName === 'IMG';
    // An eager image can fail before the controller connects. Images
    // from an inert template have not made a request yet.
    const failed = image && !template && node.complete && !node.naturalWidth;
    const widget = {
      well, node, image, reload: !node, refreshing: false,
      fallback: image && (framesOnly || failed),
    };
    widgets.set(well, widget);
    connectReader(widget);
    if (failed) unmount(widget);
    if (!visibility) {
      if (template && node) node.loading = 'lazy';
      mount(widget);
    } else if (initial && template && !framesOnly && document.readyState !== 'complete') {
      pending.add(well);
    } else {
      visibility.observe(well);
    }
  }

  function release(well) {
    const widget = widgets.get(well);
    if (!widget) return;
    unmount(widget);
    if (visibility) visibility.unobserve(well);
    pending.delete(well);
    widgets.delete(well);
  }

  // Search removes cards; the observer and cached iframe must not retain them.
  // Watching the parent also handles replacement of this entire gallery.
  const removals = new MutationObserver((records) => {
    if (!root.isConnected) return disconnect();
    for (const record of records) {
      for (const node of record.removedNodes) {
        visit(node, (well) => { if (!well.isConnected) release(well); });
      }
    }
  });
  removals.observe(root, { childList: true, subtree: true });
  if (root.parentNode) removals.observe(root.parentNode, { childList: true });
  const process = event => visit(event.target, register);
  root.addEventListener('click', readGlance);
  root.addEventListener('error', imageError, true);
  root.addEventListener('htmx:after:process', process);
  root.addEventListener('htmx:before:swap', beforeSwap);
  root.addEventListener('htmx:finally:request', refreshFinished);
  visit(root, well => register(well, true));
  if (pending.size) {
    // The user may already have scrolled between parsing the grid and
    // downloading this controller. Check once after registration so a
    // slow first preview cannot keep the new viewport waiting for load.
    const moved = Array.from(pending).some(well => {
      const box = well.getBoundingClientRect();
      return box.bottom > 0 && box.top < window.innerHeight;
    });
    if (moved) startNearby();
    else {
      window.addEventListener('load', loaded);
      window.addEventListener('scroll', startNearby, { passive: true });
      window.addEventListener('resize', startNearby);
    }
  }
  return disconnect;

  function disconnect() {
    root.removeEventListener('click', readGlance);
    root.removeEventListener('error', imageError, true);
    root.removeEventListener('htmx:before:swap', beforeSwap);
    root.removeEventListener('htmx:finally:request', refreshFinished);
    root.removeEventListener('htmx:after:process', process);
    removals.disconnect();
    widgets.forEach((_, well) => release(well));
    startNearby();
    if (visibility) visibility.disconnect();
  }
}
