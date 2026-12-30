// Runs in the opaque glance document, never on the app origin. The gallery
// asks once, after the health check and the first draw signal.
// Only a finished bitmap crosses the channel. Failure leaves the original
// sandbox in place.
function galleryPreview(appOrigin, id, waitForGlance) {
  if (parent !== top || parent === window) return;
  // A closed shadow tree cannot be discovered from its host after creation.
  // Remember only that one was attached. Its fallback text may be obsolete.
  let usedShadow = false;
  if (Element.prototype.attachShadow) {
    Element.prototype.attachShadow = new Proxy(Element.prototype.attachShadow, {
      apply(attach, host, args) {
        const root = Reflect.apply(attach, host, args);
        usedShadow = true;
        return root;
      },
    });
  }

  // Authors with asynchronous work can identify their first complete draw.
  // Older glances get a best-effort picture after load. A picture is only a
  // brief placeholder on the next visit, never a replacement for this frame.
  function ready() {
    addEventListener('message', receive);
    parent.postMessage({ __avWidget: true, status: 'picture' }, appOrigin);
  }
  if (waitForGlance) document.addEventListener('jigsmith:glance-ready', ready, { once: true });
  else addEventListener('load', () => requestAnimationFrame(() => requestAnimationFrame(ready)), { once: true });
  function receive(event) {
    if (event.source !== parent || event.origin !== appOrigin ||
        event.data !== 'jigsmith:glance' || !event.ports.length) return;
    removeEventListener('message', receive);
    const [port] = event.ports;
    // The receiver closes its port on reply, timeout or disposal. Closing
    // here can discard a queued transferable before Firefox delivers it.
    paint().then(bitmap => {
      if (bitmap) port.postMessage({ id, bitmap }, [bitmap]);
      else port.postMessage(null);
    }).catch(() => port.postMessage(null));
  }

  function includeStyle(target, style) {
    for (const name of style) target.properties.add(name);
    if (style.display) target.displays.add(style.display);
  }

  // Only ask for properties the author or the base stylesheet actually
  // sets. Copy their resolved values in this viewport. Replaying selectors
  // in a different document can change :root, inheritance and media queries.
  function collectProperties(rules, byElement) {
    for (const rule of rules) {
      if (window.CSSLayerBlockRule && rule instanceof CSSLayerBlockRule) {
        if (!collectProperties(rule.cssRules, byElement)) return false;
        continue;
      }
      if (rule instanceof CSSMediaRule) {
        if (matchMedia(rule.conditionText).matches && !collectProperties(rule.cssRules, byElement)) return false;
        continue;
      }
      // A reset may include *::before and *::after. They only paint when
      // a rule gives them content. Other pseudo-elements need the original.
      if (!(rule instanceof CSSStyleRule) || rule.cssRules?.length || rule.style.content ||
          /::(?!(before|after)\b)|:(first-letter|first-line)\b/i.test(rule.selectorText)) return false;
      for (const el of document.querySelectorAll(rule.selectorText)) {
        const target = byElement.get(el);
        if (target) includeStyle(target, rule.style);
      }
    }
    return true;
  }

  // A document propagates the root or body background to the entire
  // viewport. An image paints each element's own box. Only accept simple,
  // full-size boxes with a uniform background. Clipping, masks, transforms
  // or rounded corners can otherwise remove the backing behind a value.
  function fillsCanvas(el, styles, properties) {
    const box = el.getBoundingClientRect();
    if (box.x || box.y || Math.abs(box.width - innerWidth) >= 1 || Math.abs(box.height - innerHeight) >= 1 ||
        styles.backgroundImage !== 'none' || styles.backgroundClip !== 'border-box' ||
        styles.boxSizing !== 'border-box' || styles.overflowX !== 'hidden' || styles.overflowY !== 'hidden' ||
        !['static', 'relative'].includes(styles.position)) return false;
    if (styles.display !== 'block' && (el !== document.body || !['flex', 'grid'].includes(styles.display))) return false;
    const simple = new Set(['box-sizing', 'color', 'color-scheme', 'display', 'height', 'width', 'position',
      'line-height', 'letter-spacing', 'white-space', 'white-space-collapse', 'text-wrap-mode', 'text-align',
      'text-transform', '-webkit-font-smoothing', 'text-size-adjust', '-webkit-text-size-adjust']);
    for (const property of properties) {
      if (property.startsWith('--') || /^(background|font|margin|padding|overflow)-/.test(property)) continue;
      if (!simple.has(property)) return false;
    }
    return true;
  }

  function snapshot() {
    const byElement = new Map();
    for (const el of document.querySelectorAll('html, body, body *')) {
      const target = { properties: new Set(), displays: new Set() };
      includeStyle(target, el.style);
      byElement.set(el, target);
    }
    for (const sheet of document.styleSheets) {
      if (sheet.disabled || (sheet.media.length && !matchMedia(sheet.media.mediaText).matches)) continue;
      if (!collectProperties(sheet.cssRules, byElement)) return;
    }
    for (const [el, target] of byElement) {
      const { properties, displays } = target;
      // Cloning a scroll container would show its first value again.
      if (el.scrollLeft || el.scrollTop) return;
      const styles = getComputedStyle(el);
      if ((el === document.documentElement || el === document.body) && !fillsCanvas(el, styles, properties)) return;
      // A clamped -webkit-box can report display:flow-root. Replaying
      // that value would push subsequent content off the card. Preserve
      // both the line count and an unambiguous authored display.
      const clamp = styles.getPropertyValue('-webkit-line-clamp');
      if (clamp && clamp !== 'none') {
        if (!/^[1-9][0-9]*$/.test(clamp) || displays.size !== 1 || !displays.has('-webkit-box')) return;
        target.clamp = clamp;
      }
      // A percentage translation needs the laid-out box to resolve its
      // matrix. Without a query container, cqw/cqh fall back to the
      // viewport and can change text sizes throughout the subtree.
      if (styles.position === 'fixed' || styles.position === 'sticky' ||
          (styles.containerType && styles.containerType !== 'normal')) return;
      for (const name of properties) {
        // Preserve a rotated icon using its laid-out matrix. Translations
        // can depend on a box that changes during the second layout.
        if (name === 'transform' && styles.transform !== 'none') {
          const matrix = new DOMMatrixReadOnly(styles.transform);
          if (!matrix.is2D || matrix.e || matrix.f) return;
          target.transform = styles.transform;
          continue;
        }
        if (/^(?:-webkit-)?(?:transform|translate|rotate|scale|perspective|offset-path|zoom|content-visibility)$/.test(name)) return;
      }
      // Drawing a local SVG can omit shadows or scale their offsets
      // differently. A shadow can be the only visible part of a value.
      if (styles.textShadow !== 'none' || styles.boxShadow !== 'none' || styles.filter !== 'none') return;
      // The image has a different root stacking context. A negative layer
      // can end up behind a background that the document propagated.
      if (Number(styles.zIndex) < 0) return;
    }

    // With a layout box, getComputedStyle reports used dimensions. Copying
    // a width already reduced by flexbox can shrink it twice. Read the
    // computed inputs (including auto and percentages) without layout boxes.
    // This runs synchronously inside the guest, with no DOM edits or paint
    // between installing and removing the temporary sheet.
    const sheet = new CSSStyleSheet();
    sheet.replaceSync('html { display: none !important }');
    try {
      document.adoptedStyleSheets = [sheet];
      if (getComputedStyle(document.documentElement).display !== 'none') return;
      // fillsCanvas verified that the original root was a block.
      byElement.get(document.documentElement).properties.delete('display');
      return copyStyles(byElement);
    } finally {
      document.adoptedStyleSheets = [];
    }
  }

  function copyStyles(byElement) {
    // Import into an inert document. Omit all scripts (including the storage
    // preamble) and styles from the serialized picture.
    const doc = document.implementation.createHTMLDocument('');
    const html = doc.importNode(document.documentElement, true);
    const copies = [html, ...html.querySelectorAll('body, body *')];
    let i = 0;
    for (const [el, { properties, clamp, transform }] of byElement) {
      const styles = getComputedStyle(el);
      const copy = copies[i++];
      // Unitless line heights are inherited as ratios. Sizes in vw/vh can
      // also resolve differently when drawing a high-DPI image in Firefox.
      properties.add('line-height');
      properties.add('font-size');
      // SVG presentation attributes can refer to custom properties from a
      // stylesheet. Resolve them on the original element before removing it.
      if (el instanceof SVGElement) {
        for (const { name, value } of el.attributes) {
          // SVG coordinates may be attributes with no computed CSS
          // equivalent. Keep lengths tied to font metrics, viewport or
          // container size in their original coordinate system.
          if (/[0-9.](?:r?(?:em|ex|cap|ch|ic|lh)|(?:[sdl]?v|cq)(?:w|h|i|b|min|max))\b/i.test(value)) return;
          if (name === 'style' || !/var\(/i.test(value)) continue;
          // Paint attributes have a computed CSS value. Geometry such
          // as x on a text node can return a default unrelated to the
          // displayed position, so never infer it from CSS.
          if (!['color', 'fill', 'stroke'].includes(name) || !styles.getPropertyValue(name)) return;
          properties.add(name);
        }
      }
      copy.removeAttribute('style');
      for (const property of properties) {
        copy.style.setProperty(property, styles.getPropertyValue(property));
      }
      if (transform) copy.style.transform = transform;
      if (clamp) {
        // WebKit serializes the property as "line-clamp: 2 -webkit-legacy",
        // which its image parser does not apply. Keep the original syntax.
        copy.setAttribute('style', copy.style.cssText + ';display:-webkit-box;-webkit-line-clamp:' + clamp);
      }
    }
    html.querySelectorAll('script, style, noscript, base, meta').forEach(node => node.remove());
    return html;
  }

  async function paint() {
    // Only snapshot text, simple containers and SVG shapes. Controls,
    // external resources and drawing surfaces need their original document.
    const width = innerWidth, height = innerHeight;
    const scale = Math.min(devicePixelRatio, 2);
    if (!window.createImageBitmap || usedShadow || !width || !height || scrollX || scrollY ||
        width * height * scale * scale > 1024 * 1024 ||
        document.compatMode !== 'CSS1Compat' || document.adoptedStyleSheets.length ||
        (document.activeElement && document.activeElement !== document.body) ||
        document.fonts?.size || document.getAnimations().length ||
        document.querySelector('[popover], [is]') ||
        matchMedia('(forced-colors: active)').matches) return;
    // Metadata can determine the canvas and ink even while the root's
    // computed color-scheme still reports normal. Reproduce only the
    // unconditional adaptive declaration when stripping metadata.
    const meta = document.querySelectorAll('meta[name="color-scheme" i]');
    if (meta.length && (meta.length !== 1 || !meta[0].matches('[content="light dark" i]:not([media])'))) return;
    const elements = document.querySelectorAll('*');
    if (elements.length > 512) return;
    const supported = new Set(('html head title meta style script noscript body div span p b strong i em small br ' +
      'main section header footer article aside h1 h2 h3 h4 h5 h6 ul ol li dl dt dd time code pre sup sub label ' +
      'svg g path rect circle ellipse line polyline polygon text tspan').split(' '));
    for (const el of elements) {
      if (!supported.has(el.localName) || el.shadowRoot) return;
    }

    const html = snapshot();
    if (!html) return;
    const rootScheme = getComputedStyle(document.documentElement).colorScheme;
    const scheme = rootScheme === 'normal' && meta.length ? ['light', 'dark'] : rootScheme.split(/\s+/);
    if (scheme.some(word => !['normal', 'only', 'light', 'dark'].includes(word))) return;
    const dark = matchMedia('(prefers-color-scheme: dark)').matches;
    const ink = scheme.includes('dark') && (dark || !scheme.includes('light')) ? 'dark' : 'light';
    html.style.colorScheme = ink;
    const content = new XMLSerializer().serializeToString(html);
    if (content.length > 128 * 1024 || /url\(/i.test(content)) return;
    // A frame with a different scheme gets an opaque document canvas.
    const backing = dark === (ink === 'dark') ? '' :
      '<rect width="100%" height="100%" style="color-scheme:' + ink + ';fill:Canvas"/>';
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height +
      '">' + backing + '<foreignObject width="100%" height="100%">' + content + '</foreignObject></svg>';
    const image = new Image();
    image.style.colorScheme = ink;
    image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    return createImageBitmap(canvas);
  }
}
