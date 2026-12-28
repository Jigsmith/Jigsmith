import { focusAndReveal } from './focus-reveal.js';
import { capturePreview, fitsPreview, keepPreview, previewKey, takePreview } from './gallery-previews.js';

// Keep gallery previews near the viewport. Detaching an iframe destroys
// its live document. Both images and frames need fresh credentials on return.
export function initializeGalleryWidgets(root) {
  const selector = '[data-gallery-widget]';
  const widgets = new Map();
  const framesOnly = document.documentElement.dataset.widgetFramesOnly !== undefined;
  const scheme = window.matchMedia?.('(prefers-color-scheme: dark)');
  const forced = window.matchMedia?.('(forced-colors: active)');
  const sizes = window.ResizeObserver && new ResizeObserver(checkSize);
  let resized;
  function checkSize() {
    clearTimeout(resized);
    resized = setTimeout(() => {
      for (const widget of widgets.values()) {
        const { well, node } = widget;
        if (node?.tagName === 'CANVAS' && !fitsPreview(node, well)) refresh(widget);
      }
    }, 100);
  }
  const visibility = typeof IntersectionObserver === 'function' && new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const widget = widgets.get(entry.target);
      if (!widget || !entry.target.isConnected) continue;
      widget.visible = entry.isIntersecting;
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
      sizes?.unobserve(well);
      const kept = keepPreview(widget);
      node.dispatchEvent(new Event('jigsmith:widget-dispose'));
      node.remove();
      if (image && !kept) node.removeAttribute('src');
      if (widget.key) widget.node = null;
    }
    well.classList.remove('has-frame', 'widget-failed');
    widget.reload = true;
  }

  function restore(widget, node) {
    const picture = takePreview(widget, node);
    if (!picture) return false;
    const { well } = widget;
    widget.node = picture;
    widget.image = picture.tagName === 'IMG';
    well.classList.add('has-frame');
    well.append(picture);
    showReader(well);
    if (!widget.image) sizes?.observe(well);
    return true;
  }

  function mount(widget) {
    const { well, node, image, key } = widget;
    if (widget.refreshing || node?.parentNode === well) return;
    if (widget.fallback || (widget.reload && (key || !image))) {
      refresh(widget);
      return;
    }
    if (restore(widget, node)) return;
    if (widget.reload) {
      // Images can renew through their destination-checked redirect.
      node.src = well.dataset.widgetReload + '?r=' + performance.now();
    }
    well.classList.add('has-frame');
    well.append(node);
    node.dispatchEvent(new Event('jigsmith:widget-mounted', { bubbles: true }));
  }

  function beforeRequest(event) {
    const { ctx } = event.detail;
    const widget = widgets.get(ctx.sourceElement);
    if (widget?.key && !widget.fallback) {
      ctx.request.headers['X-Jigsmith-Preview'] = 'true';
      widget.previewRequest = ctx;
    }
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
    const { ctx, tasks } = event.detail;
    const widget = widgets.get(ctx.sourceElement);
    if (!widget) return;
    // htmx handles HX-Refresh before this point. Keep the monogram and
    // observer instead of swapping a transient error into the card.
    if (ctx.response.status >= 400 || (widget.previewRequest === ctx && widget.fallback)) {
      event.preventDefault();
      return;
    }
    // The response already contains a freshly authorized card. If the
    // key still matches, avoid a second observer cycle and a DOM swap.
    if (ctx !== widget.previewRequest || ctx.response.status !== 200 || !widget.visible ||
        !widget.well.isConnected || event.defaultPrevented || ctx.request.signal?.aborted) return;
    const next = tasks?.[0]?.fragment?.firstElementChild;
    if (!next?.matches(selector) || previewKey(next) !== widget.key) return;
    const node = next.querySelector('template[data-widget-preview]')?.content.firstElementChild;
    if (node && restore(widget, node)) event.preventDefault();
  }

  function refreshFinished(event) {
    const { ctx } = event.detail;
    const widget = widgets.get(ctx.sourceElement);
    if (!widget) return;
    widget.refreshing = false;
    if (widget.previewRequest === ctx) {
      widget.previewRequest = null;
      if (widget.fallback) {
        // A reader took priority during the access check. Let htmx finish
        // retiring that request before asking for the full document.
        queueMicrotask(() => refresh(widget));
        return;
      }
    }
    if (ctx.response?.status !== 204) return;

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
    if (widget) {
      widget.fallback = true;
      widget.previewRequest?.request.abort?.();
      refresh(widget);
    }
  }

  function showReader(well) {
    const button = well.closest('.card')?.querySelector('[data-widget-description]');
    if (button) button.hidden = false;
  }

  function connectReader(widget) {
    const { well, node, image, key } = widget;
    const button = well.closest('.card')?.querySelector('[data-widget-description]');
    if (!button) return;
    if (image) {
      button.hidden = framesOnly;
    } else if (node && key) {
      button.hidden = true;
      const capture = () => {
        if (node.parentNode !== well || !node.classList.contains('widget-ready')) return;
        capturePreview(node, well, canvas => {
          node.dispatchEvent(new Event('jigsmith:widget-dispose'));
          node.replaceWith(canvas);
          widget.node = canvas;
          sizes?.observe(well);
          showReader(well);
        });
      };
      if (node.dataset.widgetPicture !== undefined && node.classList.contains('widget-ready')) capture();
      else node.addEventListener('jigsmith:widget-picture', capture, { once: true });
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
      key: framesOnly ? '' : previewKey(well),
      fallback: image && (framesOnly || failed),
    };
    widgets.set(well, widget);
    connectReader(widget);
    if (failed) unmount(widget);
    if (!visibility) {
      widget.visible = true;
      if (template && node) node.loading = 'lazy';
      mount(widget);
    } else if (initial && template && node && !framesOnly) {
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
  root.addEventListener('htmx:before:request', beforeRequest);
  root.addEventListener('htmx:before:swap', beforeSwap);
  root.addEventListener('htmx:finally:request', refreshFinished);
  scheme?.addEventListener('change', checkSize);
  forced?.addEventListener('change', checkSize);
  window.addEventListener('resize', checkSize);
  visit(root, well => register(well, true));
  // A space switch and a scroll during startup both leave visible
  // templates. Measure them together before inserting any documents.
  const visible = Array.from(pending).filter(well => {
    const box = well.getBoundingClientRect();
    return box.bottom > 0 && box.top < window.innerHeight;
  });
  for (const well of visible) {
    const widget = widgets.get(well);
    pending.delete(well);
    widget.visible = true;
    widget.node.loading = 'eager';
    mount(widget);
    visibility.observe(well);
  }
  if (pending.size) {
    window.addEventListener('scroll', startNearby, { passive: true });
    window.addEventListener('resize', startNearby);
    if (document.readyState === 'complete') loaded();
    else window.addEventListener('load', loaded);
  }
  return disconnect;

  function disconnect() {
    root.removeEventListener('click', readGlance);
    root.removeEventListener('error', imageError, true);
    root.removeEventListener('htmx:before:request', beforeRequest);
    root.removeEventListener('htmx:before:swap', beforeSwap);
    root.removeEventListener('htmx:finally:request', refreshFinished);
    root.removeEventListener('htmx:after:process', process);
    removals.disconnect();
    sizes?.disconnect();
    scheme?.removeEventListener('change', checkSize);
    forced?.removeEventListener('change', checkSize);
    window.removeEventListener('resize', checkSize);
    clearTimeout(resized);
    widgets.forEach((_, well) => release(well));
    startNearby();
    if (visibility) visibility.disconnect();
  }
}
