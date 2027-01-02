import { eventScope } from './event-scope.js';
import { focusAndReveal } from './focus-reveal.js';
import { capturePreview, claimPreview, keepPreview, preparePreview, previewKey, returnPreview, takePreview } from './gallery-previews.js';

// Keep gallery previews near the viewport. Detaching an iframe destroys
// its live document. Both images and frames need fresh credentials on return.
export function initializeGalleryWidgets(root) {
  const selector = '[data-gallery-widget]';
  const events = eventScope();
  const widgets = new Map();
  const framesOnly = document.documentElement.dataset.widgetFramesOnly !== undefined;
  const preloadMargin = 400;
  function onScreen(box, height = window.innerHeight) {
    return box?.bottom > 0 && box.top < height;
  }

  const visibility = typeof IntersectionObserver === 'function' && new IntersectionObserver((entries) => {
    // A jump can bring a whole screen back at once. Prioritize the
    // visible access checks over preloading adjacent rows as on first load.
    const height = window.innerHeight;
    const returning = entries.some(entry => entry.isIntersecting &&
      onScreen(entry.boundingClientRect, height) && !widgets.get(entry.target)?.node);
    for (const entry of entries) {
      const widget = widgets.get(entry.target);
      if (!widget || !entry.target.isConnected) continue;
      if (!entry.isIntersecting) {
        leave(widget);
      } else if (!widget.visible) {
        if (returning && !widget.node && !onScreen(entry.boundingClientRect, height)) {
          visibility.unobserve(entry.target);
          pending.add(entry.target);
        } else enter(widget);
      }
    }
    if (returning && pending.size) deferNearby();
  }, { rootMargin: preloadMargin + 'px 0px' });

  // A jump can cross the entire preload margin in one frame. Start the
  // visible access checks before painting the unloaded cards. The observer
  // handles ordinary scrolling without walking the grid on every movement.
  let lastScroll = window.scrollY;
  if (visibility) events.on(window, 'scroll', () => {
    const distance = Math.abs(window.scrollY - lastScroll);
    lastScroll = window.scrollY;
    if (distance < preloadMargin) return;
    const returning = [];
    for (const widget of widgets.values()) {
      if (!widget.visible && !widget.node && widget.key && !widget.fallback &&
          onScreen(widget.well.getBoundingClientRect())) returning.push(widget);
    }
    for (const widget of returning) {
      // Request a new observation even if the jump reverses before layout.
      visibility.unobserve(widget.well);
      visibility.observe(widget.well);
      enter(widget);
    }
  }, { passive: true });

  // Let the first screen settle before spending work on neighboring cards.
  // Short visits can skip those documents entirely. Scrolling or resizing
  // starts observing immediately, even while a slow frame holds up load.
  const preloadDelayMs = 300;
  const preload = eventScope();
  const pending = new Set();
  let preloadTimer;
  function startNearby() {
    preload.disconnect();
    clearTimeout(preloadTimer);
    pending.forEach(well => visibility.observe(well));
    pending.clear();
  }

  function loaded() {
    preloadTimer = setTimeout(startNearby, preloadDelayMs);
  }

  function leave(widget) {
    widget.visible = false;
    // A pending check belongs to the visit that requested it. Even a
    // successful response may be out of date on the next entry.
    if (widget.previewRequest) {
      widget.recheck = true;
      widget.previewRequest.request.abort();
    }
    unmount(widget);
  }

  function unmount(widget) {
    const { well, node } = widget;
    const mounted = node?.parentNode === well;
    const kept = mounted && keepPreview(widget);
    widget.template?.remove();
    widget.template = null;
    // Bootstrap can already have shown a picture and consumed the key
    // while the frame is still in a detached template.
    if (mounted || widget.key) node?.dispatchEvent(new Event('jigsmith:widget-dispose'));
    if (mounted) {
      node.remove();
      if (node.tagName === 'IMG' && !kept) node.removeAttribute('src');
    }
    widget.opening = false;
    widget.node = null;
    well.classList.remove('has-frame', 'widget-failed');
  }

  function restore(widget, node) {
    const picture = takePreview(widget, node);
    if (!picture) return false;
    const { well } = widget;
    well.classList.add('has-frame');
    well.append(picture);
    widget.node = picture;
    const button = well.closest('.card')?.querySelector('[data-widget-description]');
    if (button) button.hidden = false;
    return true;
  }

  function enter(widget) {
    widget.visible = true;
    const { well, node } = widget;
    if (widget.refreshing || widget.opening || node?.parentNode === well) return;
    if (widget.fallback || !node) {
      refresh(widget);
      return;
    }
    if (!restore(widget, node)) openPreview(widget);
  }

  function openPreview(widget) {
    const { well, node } = widget;
    function attach() {
      if (!well.isConnected || widget.node !== node || node.parentNode === well) return;
      widget.template?.remove();
      widget.template = null;
      widget.opening = false;
      well.classList.add('has-frame');
      well.append(node);
      node.dispatchEvent(new Event('jigsmith:widget-mounted', { bubbles: true }));
    }
    if (widget.showPrevious && widget.template) {
      widget.opening = true;
      returnPreview(node, well, widget.template, attach);
    } else attach();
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
    // An ordinary return already has a listener and needs no rescan.
    if (!well.dataset.htmxPowered) window.htmx.process(well);
    well.dispatchEvent(new Event('jigsmith:widget-refresh', { bubbles: true }));
  }

  function beforeSwap(event) {
    const { ctx, tasks } = event.detail;
    const widget = widgets.get(ctx.sourceElement);
    if (!widget) return;
    // htmx handles HX-Refresh before this point. Keep the monogram and
    // observer instead of swapping a transient error into the card.
    if (ctx.response.status >= 400 || ctx.request?.signal?.aborted ||
        (widget.previewRequest === ctx && (widget.recheck || widget.fallback))) {
      event.preventDefault();
      return;
    }
    // The response already contains a freshly authorized card. If the
    // key still matches, avoid a second observer cycle and a DOM swap.
    if (ctx !== widget.previewRequest || ctx.response.status !== 200 || !widget.visible ||
        !widget.well.isConnected || event.defaultPrevented) return;
    const next = tasks?.[0]?.fragment?.firstElementChild;
    if (!next?.matches(selector) || previewKey(next) !== widget.key) return;
    const template = next.querySelector('template[data-widget-preview]');
    const node = template?.content.firstElementChild;
    if (!node) return;
    if (restore(widget, node)) event.preventDefault();
    else if (claimPreview(node, next)) {
      // Take the fresh frame and its credentials directly from the response.
      // The existing well is already visible and observed.
      event.preventDefault();
      widget.node = node;
      widget.template = template;
      widget.showPrevious = true;
      widget.well.append(template);
      connectPreview(widget);
      openPreview(widget);
    }
  }

  function refreshFinished(event) {
    const { ctx } = event.detail;
    const widget = widgets.get(ctx.sourceElement);
    if (!widget) return;
    widget.refreshing = false;
    if (widget.previewRequest === ctx) {
      widget.previewRequest = null;
      if (widget.recheck || widget.fallback) {
        widget.recheck = false;
        // A fast return or a reader can arrive before htmx finishes
        // retiring the old check. Start one new request if still visible.
        queueMicrotask(() => { if (widget.visible) refresh(widget); });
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
    if (event.target.tagName !== 'IMG' || widget?.node !== event.target) return;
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

  function connectPreview(widget) {
    const { well, node, key } = widget;
    const button = well.closest('.card')?.querySelector('[data-widget-description]');
    if (node?.tagName === 'IMG') {
      if (button) button.hidden = framesOnly;
    } else if (node && key) {
      if (node.parentNode === well) preparePreview(node, well);
      if (button) button.hidden = true;
      const capture = () => capturePreview(node, well);
      if (node.dataset.widgetPicture !== undefined && node.classList.contains('widget-ready')) capture();
      else node.addEventListener('jigsmith:widget-picture', capture, { once: true });
    } else if (node && button) {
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
    // Keep the inert template as the anchor for a possible placeholder.
    const anchor = claimPreview(node, well) && template;
    if (!anchor) template?.remove();
    // A controller can reconnect to the same DOM after disconnect removed
    // its previews. The well still has its server-owned refresh URL.
    const image = node?.tagName === 'IMG';
    // An eager image can fail before the controller connects. Images
    // from an inert template have not made a request yet.
    const failed = image && !template && node.complete && !node.naturalWidth;
    const widget = {
      well, node, template: anchor, refreshing: false,
      // A distant card from the initial listing must not reveal old pixels
      // much later. A viewport refresh supplies its own fresh access check.
      showPrevious: !initial,
      key: framesOnly ? '' : previewKey(well),
      fallback: image && (framesOnly || failed),
    };
    widgets.set(well, widget);
    connectPreview(widget);
    if (failed) unmount(widget);
    if (!visibility) {
      if (template && node) node.loading = 'lazy';
      enter(widget);
    } else if (initial && !framesOnly && widget.node && (template || widget.key)) {
      // Include frames that bootstrap mounted while a picture was visible.
      pending.add(well);
    } else {
      visibility.observe(well);
    }
  }

  function release(well) {
    const widget = widgets.get(well);
    if (!widget) return;
    leave(widget);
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
  events.on(root, 'click', readGlance);
  events.on(root, 'error', imageError, true);
  events.on(root, 'htmx:after:process', event => visit(event.target, well => register(well)));
  events.on(root, 'htmx:before:request', beforeRequest);
  events.on(root, 'htmx:before:swap', beforeSwap);
  events.on(root, 'htmx:finally:request', refreshFinished);
  visit(root, well => register(well, true));
  // Measure the initial screen together, before inserting any documents.
  const visible = Array.from(pending).filter(well => onScreen(well.getBoundingClientRect()));
  for (const well of visible) {
    const widget = widgets.get(well);
    pending.delete(well);
    widget.showPrevious = true;
    if (widget.node.parentNode !== well) widget.node.loading = 'eager';
    enter(widget);
    visibility.observe(well);
  }
  // The page may have scrolled between bootstrap and connection. Retire
  // those pictures now, before a quick return can skip the first observation.
  for (const well of pending) {
    const widget = widgets.get(well);
    if (widget.node.parentNode === well || well.classList.contains('has-frame')) leave(widget);
  }
  if (pending.size) deferNearby();
  return disconnect;

  function deferNearby() {
    preload.disconnect();
    clearTimeout(preloadTimer);
    preload.on(window, 'scroll', startNearby, { passive: true });
    preload.on(window, 'resize', startNearby);
    if (document.readyState === 'complete') loaded();
    else preload.on(window, 'load', loaded);
  }

  function disconnect() {
    events.disconnect();
    removals.disconnect();
    widgets.forEach((_, well) => release(well));
    startNearby();
    if (visibility) visibility.disconnect();
  }
}
