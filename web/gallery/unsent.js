/* Words somebody typed and has not sent: a request to the agent, the answers to
 * its questions, a brief on New. A reload, a crashed page or a phone that closed
 * the app would otherwise take them.
 *
 * They belong to the login that wrote them, which the page names, and the next
 * login in the same tab starts with none. A browser also keeps them for the tab
 * only. The iPhone app deletes its pages' storage at sign-out, so there they
 * outlast the app closing. */

const KEY = 'jigsmith:unsent';
const KEPT = 20;   // oldest first out: an expired question is never sent

function storage() {
  return window.webkit?.messageHandlers?.jigsmithAI ? window.localStorage : window.sessionStorage;
}

function login() { return document.documentElement?.dataset?.pictureSession ?? ''; }

// Storage is optional: refused, full or unreadable, the page still works.
function read() {
  try {
    const kept = JSON.parse(storage().getItem(KEY));
    return new Map(kept.login === login() ? kept.words : []);
  } catch { return new Map(); }
}

export function unsent(name) { return read().get(name); }

const latest = new Map();   // a page repaints far more often than words change

// Keeps `value`, or forgets the name when there is nothing left to keep.
export function keepUnsent(name, value) {
  if (latest.has(name) && latest.get(name) === value) return;
  latest.set(name, value);
  const all = read();
  if (!value && !all.has(name)) return;
  all.delete(name);
  if (value) all.set(name, value);
  try { storage().setItem(KEY, JSON.stringify({ login: login(), words: [...all].slice(-KEPT) })); } catch { /* As above. */ }
}
