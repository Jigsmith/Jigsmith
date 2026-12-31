/* Words somebody typed and has not sent: a request to the agent, the answers to
 * its questions, a brief on New. A reload, a crashed page or a phone that closed
 * the app would otherwise take them.
 *
 * A browser keeps them for the tab, because the next person at a shared computer
 * may not be the one who wrote them. The iPhone app belongs to one account and
 * deletes its pages' storage at sign-out, so there they outlast the app closing. */

const KEY = 'jigsmith:unsent';
const KEPT = 20;   // oldest first out: an expired question is never sent

function storage() {
  return window.webkit?.messageHandlers?.jigsmithAI ? window.localStorage : window.sessionStorage;
}

// Storage is optional: refused, full or unreadable, the page still works.
function read() {
  try { return new Map(JSON.parse(storage().getItem(KEY)) ?? []); } catch { return new Map(); }
}

export function unsent(name) { return read().get(name); }

// Keeps `value`, or forgets the name when there is nothing left to keep.
export function keepUnsent(name, value) {
  const all = read();
  if (!value && !all.has(name)) return;
  all.delete(name);
  if (value) all.set(name, value);
  try { storage().setItem(KEY, JSON.stringify([...all].slice(-KEPT))); } catch { /* As above. */ }
}
