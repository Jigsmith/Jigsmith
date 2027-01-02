import { formatList, msg } from './messages.js';
import { consumeOutsidePress } from './outside-press.js';

// Match only the token at a collapsed caret. Addresses, paths, URLs and
// selected text are ordinary prose. The chosen token alone is replaced.
function promptToken(text, start, end) {
  if (start !== end || start == null || /[\p{L}\p{N}_/@-]/u.test(text.slice(start, start + 1))) return null;
  const match = /(?:^|\s)([@/])([\p{L}\p{N}_-]*)$/u.exec(text.slice(0, start));
  if (!match) return null;
  const [, trigger, query] = match;
  return { kind: trigger === '@' ? 'apps' : 'commands', query, start: start - query.length - 1, end };
}

// One set of attachments travels with the draft. An account opened from
// Connections is already in the markup. Other chips come from the same
// directory. Only stable references travel to the next page or the API.
export function connectPromptBox({ root, fields, initial, onCommand }) {
  const tags = root.querySelector?.('#prompt-tags');
  const menu = root.querySelector?.('#prompt-menu');
  const options = menu?.querySelector('#prompt-options');
  const search = menu?.querySelector('#prompt-search');
  const context = root.querySelector?.('#prompt-context');
  const announcement = root.querySelector?.('#prompt-announcement');
  const buttons = [...root.querySelectorAll('[data-prompt-open]')];
  const lifetime = new AbortController();
  const listen = (target, type, handler, capture = false) =>
    target?.addEventListener(type, handler, { capture, signal: lifetime.signal });
  const apps = new Map();
  const chips = new Map();
  const initialRef = initial && 'linked:' + initial.dataset.connectionId;
  let refs = initial ? [initialRef] : [];
  let field = null;
  let locked = false;
  let popup = null;

  if (initial) registerChip(initialRef, initial);
  if (options) {
    options.append(root.querySelector('#prompt-commands').content);
    for (const [index, option] of [...options.children].entries()) {
      option.id = 'prompt-option-' + index;
      const { appRef, command } = option.dataset;
      if (appRef) apps.set(appRef, option);
      if (command) option.querySelector('kbd').textContent = msg('prompt.shortcut', { command });
      listen(option, 'click', () => choose(option));
    }
    // A click on an option must not move the native caret before selection.
    listen(options, 'mousedown', event => event.preventDefault());
    listen(search, 'input', filter);
    listen(menu.querySelector('[data-prompt-close]'), 'click', () => close(true));
    for (const button of buttons) {
      listen(button, 'click', () => {
        if (popup?.button === button) close(true);
        else open(button.dataset.promptOpen, { button });
      });
    }
    // A tap on Build or Send while choosing an app dismisses the picker.
    // Only a second press can submit the draft underneath it.
    const contains = target => target === field || menu.contains(target) || buttons.some(button => button.contains(target));
    const release = consumeOutsidePress({ isOpen: () => !!popup, contains, dismiss: close });
    lifetime.signal.addEventListener('abort', release, { once: true });
    listen(document, 'focusin', event => {
      if (popup && !contains(event.target)) close();
    });
    listen(document, 'keydown', navigate, true);
    listen(window, 'resize', position);
    listen(window, 'scroll', position, true);
    listen(window.visualViewport, 'resize', position);
    listen(window.visualViewport, 'scroll', position);
    listen(window, 'pagehide', () => close());
  }
  for (const input of fields) {
    listen(input, 'input', event => {
      if (!options || input !== field || document.activeElement !== field || event.isComposing) return;
      const token = promptToken(field.value, field.selectionStart, field.selectionEnd);
      if (token && (token.kind !== 'apps' || apps.size)) open(token.kind, { token });
      else close();
    });
    listen(input, 'keydown', event => {
      if (input !== field || event.key !== 'Backspace' || event.isComposing || event.keyCode === 229) return;
      if (locked || !refs.length || input.selectionStart !== 0 || input.selectionEnd !== 0) return;
      event.preventDefault();
      remove(refs.at(-1));
    });
    listen(input, 'click', () => close());
  }

  function label(ref) {
    return apps.get(ref)?.dataset.appLabel || msg('prompt.unavailable');
  }

  function registerChip(ref, chip) {
    chips.set(ref, chip);
    listen(chip, 'click', () => remove(ref));
  }

  function makeChip(ref) {
    const chip = root.querySelector('#prompt-chip').content.firstElementChild.cloneNode(true);
    chip.dataset.appRef = ref;
    const icon = apps.get(ref)?.querySelector('.connection-icon');
    const text = chip.querySelector('.prompt-chip-label');
    if (icon) text.before(icon.cloneNode(true));
    text.textContent = label(ref);
    chip.title = msg('prompt.remove', { app: label(ref) });
    chip.setAttribute('aria-label', chip.title);
    registerChip(ref, chip);
  }

  function renderTags() {
    for (const ref of refs) if (!chips.has(ref)) makeChip(ref);
    for (const [ref, chip] of chips) {
      chip.hidden = !field || !refs.includes(ref);
      chip.disabled = locked;
    }
    if (!tags) return;
    tags.hidden = !field || !refs.length;
    if (context) context.textContent = tags.hidden ? '' : msg('prompt.context', { apps: formatList(refs.map(label)) });
    if (tags.hidden) return;
    if (tags.parentNode !== field.parentNode) field.before(tags);
    // Chip order is Backspace order, even after removing and re-adding one.
    const visible = [...tags.children].filter(chip => !chip.hidden);
    if (refs.some((ref, i) => visible[i] !== chips.get(ref))) {
      for (const ref of refs) tags.append(chips.get(ref));
      tags.scrollTop = tags.scrollHeight;
    }
  }

  function remove(ref) {
    if (!field || locked) return;
    refs = refs.filter(other => other !== ref);
    renderTags();
    if (announcement) announcement.textContent = msg('prompt.removed', { app: label(ref) });
    field.focus();
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function show(next, busy = false) {
    if (field === next && locked === busy) return;
    if (field !== next || busy) close();
    field = next;
    locked = busy;
    for (const button of buttons) button.disabled = locked || !field;
    renderTags();
  }

  function restore(draft) {
    refs = draft.connectionId ? ['linked:' + draft.connectionId] : [...(draft.connectionRefs || [])];
    renderTags();
  }

  function snapshot() {
    if (!refs.length) return {};
    // Preserve the existing single-link contract, including queued requests.
    if (refs.length === 1 && refs[0].startsWith('linked:')) {
      return { connectionId: refs[0].slice('linked:'.length) };
    }
    return { connectionRefs: [...refs] };
  }

  function open(kind, { token, button } = {}) {
    if (!field || locked) return;
    if (popup && (popup.kind !== kind || popup.button !== button)) close();
    if (!popup) {
      menu.hidden = false;
      menu.showPopover?.();
      search.value = '';
      search.hidden = kind !== 'apps' || !!token;
      for (const title of menu.querySelectorAll('[data-prompt-heading]')) {
        title.hidden = title.dataset.promptHeading !== kind;
      }
      menu.querySelector('#prompt-scope').hidden = kind !== 'apps';
      // Typed shortcuts keep the caret. For a button-opened list, the
      // listbox itself (or its search input) announces the active option.
      const owner = token ? field : search.hidden ? options : search;
      popup = { kind, owner, button, token };
      button?.setAttribute('aria-expanded', 'true');
      if (owner !== options) {
        owner.setAttribute('aria-controls', options.id);
        owner.setAttribute('aria-autocomplete', 'list');
      }
      position();
      owner.focus({ preventScroll: true });
    }
    popup.token = token;
    filter();
  }

  function close(refocus = false) {
    if (!popup) return;
    const { owner, button, current } = popup;
    current?.setAttribute('aria-selected', 'false');
    popup = null;
    owner.removeAttribute('aria-activedescendant');
    if (owner !== options) {
      owner.removeAttribute('aria-controls');
      owner.removeAttribute('aria-autocomplete');
    }
    button?.setAttribute('aria-expanded', 'false');
    menu.hidePopover?.();
    menu.hidden = true;
    if (refocus) (button || field).focus({ preventScroll: true });
  }

  function filter() {
    const normalize = value => value.toLowerCase().replace(/\s+/g, '');
    const query = normalize(popup.token?.query ?? search.value);
    const matching = [];
    for (const option of options.children) {
      const { appRef, appLabel, command } = option.dataset;
      const eligible = popup.kind === 'apps' ? appRef && !refs.includes(appRef) : command;
      const haystack = appLabel || option.textContent;
      option.hidden = !eligible || !normalize(haystack).includes(query);
      if (!option.hidden) matching.push(option);
    }
    popup.matching = matching;
    menu.querySelector('#prompt-empty').hidden = matching.length > 0;
    activate(0);
    position();
  }

  function activate(index) {
    const { matching, owner } = popup;
    popup.current?.setAttribute('aria-selected', 'false');
    popup.current = matching.length ? matching[(index + matching.length) % matching.length] : null;
    if (!popup.current) {
      owner.removeAttribute('aria-activedescendant');
      return;
    }
    popup.current.setAttribute('aria-selected', 'true');
    owner.setAttribute('aria-activedescendant', popup.current.id);
    popup.current.scrollIntoView({ block: 'nearest' });
  }

  function navigate(event) {
    if (!popup || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
    const { owner, matching, current } = popup;
    if (event.key === 'Escape') {
      event.preventDefault();
      close(true);
      return;
    }
    if (event.target !== owner) return;
    if (event.key === 'Tab' || event.key === 'ArrowLeft' || event.key === 'ArrowRight' ||
        event.key === 'Home' || event.key === 'End' || (event.shiftKey && event.key === 'Enter')) {
      if (owner === field || event.key === 'Tab') close();
      return;
    }
    const select = event.key === 'Enter' || (owner === options && event.key === ' ');
    if (!select && !['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    // Both Modify surfaces normally send on Enter (the reply form captures
    // it). A picker key must never reach either submit handler.
    event.preventDefault();
    event.stopImmediatePropagation();
    if (select) {
      if (current) choose(current);
      else close(true);
    } else if (matching.length) {
      activate(matching.indexOf(current) + (event.key === 'ArrowDown' ? 1 : -1));
    }
  }

  function choose(option) {
    if (!popup || locked || !field || option.hidden) return;
    const { token, button } = popup;
    const { appRef, command } = option.dataset;
    close();
    if (token) {
      // Don't delete prose if a selection change or dictation moved the caret.
      const now = promptToken(field.value, field.selectionStart, field.selectionEnd);
      if (!now || now.start !== token.start || now.end !== token.end || now.query !== token.query || now.kind !== token.kind) return;
      field.setRangeText('', token.start, token.end, 'end');
    }
    if (appRef) {
      refs.push(appRef);
      renderTags();
      announcement.textContent = msg('prompt.attached', { app: label(appRef) });
    }
    field.dispatchEvent(new Event('input', { bubbles: true }));
    if (command === 'connect') {
      open('apps', { button });
      return;
    }
    field.focus({ preventScroll: true });
    if (command) onCommand(command);
  }

  // A top-layer picker escapes the transformed artifact bar. Stay on the
  // writing side of a phone keyboard and reverse direction near an edge.
  function position() {
    if (!popup) return;
    const anchor = (popup.button || field).getBoundingClientRect();
    const viewport = window.visualViewport;
    const top = (viewport?.offsetTop || 0) + 8;
    const bottom = top + (viewport?.height || window.innerHeight) - 16;
    const left = (viewport?.offsetLeft || 0) + 8;
    const right = left + (viewport?.width || window.innerWidth) - 16;
    const above = anchor.top - top - 6;
    const below = bottom - anchor.bottom - 6;
    const up = above > below && below < 300;
    // The artifact bar drops below the keyboard when focus moves to
    // search. Keep even a short, filtered list inside the visual viewport.
    menu.style.maxWidth = (right - left) + 'px';
    menu.style.maxHeight = Math.min(bottom - top, Math.max(100, up ? above : below)) + 'px';
    menu.style.left = Math.max(left, Math.min(anchor.left, right - menu.offsetWidth)) + 'px';
    const y = up ? anchor.top - menu.offsetHeight - 6 : anchor.bottom + 6;
    menu.style.top = Math.max(top, Math.min(y, bottom - menu.offsetHeight)) + 'px';
  }

  show(fields[0]);
  return {
    show, close, snapshot, restore,
    hasApps: () => refs.length > 0,
    dispose() {
      close();
      lifetime.abort();
      for (const chip of chips.values()) if (chip !== initial) chip.remove();
    }
  };
}
