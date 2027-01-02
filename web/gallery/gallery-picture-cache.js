// Only app-created PNGs cross visits. The app gets a different AES key for
// each authorized preview and login. Neither the key nor the PNG goes to disk
// in the clear. Failure anywhere here leaves the live sandbox alone.
const name = 'jigsmith-gallery-pictures';
// A successful write sets this hint. Empty stores should never delay a frame.
const ready = name + '-ready';
const lifetime = 7 * 24 * 60 * 60 * 1000;
const maxBytes = 256 * 1024;
const maxEntries = 128;
// Each capture is at most one megapixel. Keep at most 64 MiB of pixels
// for the next return in this document, alongside their encrypted records.
const maxRecent = 16;
const page = document.documentElement?.dataset;
const enabled = Boolean(window.crypto?.subtle && window.crypto.randomUUID && window.AbortSignal?.timeout);
// A canvas needs the same account checks even on an HTTP origin without
// Web Crypto. Picture storage remains optional.
const canvas = page?.canvas !== undefined;
const session = (enabled || canvas) && page?.pictureSession;
const issued = Number(page?.pictureTime);
const gallery = (enabled || canvas) && Number.isSafeInteger(issued) && issued > 0;
// Age includes navigation and delayed module loading. Creation excludes
// that interval so a slow load can never timestamp new pixels in the future.
const boot = gallery && performance.now();
const now = () => issued + Math.floor(Math.max(performance.now(), Date.now() - performance.timeOrigin));
let epoch;
let database;
let placeholders;
let hasPictures;

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// This marker has no decryption authority. Rotation invalidates pending work
// in other tabs, including a slow encode that finishes after a pull.
function readMarker() {
  try { return localStorage.getItem(name); } catch { return null; }
}

function current(version) {
  return version && version === epoch && readMarker() === version;
}

function reloadGallery() {
  document.documentElement.hidden = true;
  location.reload();
}

function replaceMarker(version) {
  try {
    localStorage.removeItem(ready);
    localStorage.setItem(name, version);
  } finally {
    try { indexedDB.deleteDatabase(name); } catch {}
  }
  return version;
}

// A sign-out marker prevents a delayed document from treating an old
// login as the first one in this browser. Only the server resolves conflicts.
function rotate(login) {
  return replaceMarker(login ? login + '.' + crypto.randomUUID() : 'signed-out');
}

export function forgetLoginPictures() {
  try {
    if (session && readMarker()?.startsWith(session + '.')) rotate('');
  } catch {}
}

async function open() {
  const version = epoch;
  const controller = new AbortController();
  const { signal } = controller;
  placeholders = controller;
  hasPictures = localStorage.getItem(ready) === version;
  const request = indexedDB.open(name, 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore('pictures').createIndex('created', 'created');
  };
  const db = await requestResult(request);
  if (signal.aborted || !current(version)) {
    db.close();
    return;
  }
  const recent = new Map();
  db.onclose = db.onversionchange = () => controller.abort();
  signal.addEventListener('abort', () => {
    recent.clear();
    db.close();
  }, { once: true });
  // Recheck age on every read. Keep sweeping while the page stays open,
  // including when there are no more writes to trigger eviction.
  function sweep() {
    if (signal.aborted || !current(version)) return;
    try {
      const cutoff = now() - lifetime;
      for (const [id, { record }] of recent) {
        if (record.created <= cutoff) recent.delete(id);
      }
      const store = db.transaction('pictures', 'readwrite').objectStore('pictures');
      removeOldest(store, IDBKeyRange.upperBound(cutoff));
      setTimeout(sweep, 60 * 60 * 1000);
    } catch { /* The browser can close the database at any time. */ }
  }
  setTimeout(sweep, 1000);
  return { db, recent, signal };
}

function removeOldest(store, range, count = Infinity) {
  const cursor = store.index('created').openKeyCursor(range);
  cursor.onsuccess = () => {
    const entry = cursor.result;
    if (!entry) return;
    store.delete(entry.primaryKey);
    if (--count > 0) entry.continue();
  };
}

// A login can land outside the app. Both the one-off change notification
// and Clerk's client update marker can request a check, never authorize it.
// The inline retry guard in gallery.tmpl checks the same two cookies.
function notifications() {
  const cookies = document.cookie;
  return {
    change: /(?:^|;\s*)jigsmith_gallery_recheck=([^;]+)/.exec(cookies)?.[1],
    client: /(?:^|;\s*)__client_uat=([^;]*)/.exec(cookies)?.[1],
  };
}

async function confirmedLogin(mayRenew) {
  // After sleep Clerk's short-lived token may need renewal. Use the same
  // one-retry client as other hosted API calls. For a conflicting listing
  // ask the server for the *current* user, independent of the page user.
  const renew = mayRenew && document.querySelector('meta[name="clerk-session-user"]')?.content && window.apiFetch;
  const response = await (renew || fetch)('/gallery/session', {
    method: 'HEAD', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout?.(renew ? 12000 : 2000),
  });
  if (response.status === 401) return null;
  if (response.status !== 204) throw new Error('Session check failed');
  return response.headers.get('X-Jigsmith-Gallery-Session');
}

let observed = {};
let returns = 0;
let checking;
let reconnect;

function loginChanged(signal) {
  return (signal.change && signal.change !== observed.change) || signal.client !== observed.client;
}

function conceal() {
  document.documentElement.classList.add('checking-gallery-login');
}

// Only call this with a matching listing or a stable server answer.
function syncPictures(login, previous) {
  window.removeEventListener('online', resume);
  if (!enabled) return;
  if (database && login === session && previous === epoch) return;
  if (login) {
    epoch = previous?.startsWith(login + '.') ? previous : rotate(login);
  } else if (previous === 'signed-out') {
    // WebKit can abandon a deletion requested by a departing page.
    indexedDB.deleteDatabase(name);
  } else {
    rotate('');
  }
  if (!gallery || login !== session) return;
  database = open().catch(() => undefined);
}

async function start(resuming = false) {
  let confirmed = false;
  try {
    if ((!enabled && !canvas) || (!session && !document.querySelector('script[data-sync-gallery-login]'))) return;
    const guarded = page?.checkGalleryLogin !== undefined;
    if (guarded) delete page.checkGalleryLogin;
    let conflict = guarded;
    for (;;) {
      const previous = readMarker();
      const signal = notifications();
      if (!session && !previous && !signal.change && !document.querySelector('meta[name="clerk-publishable-key"]')) return;
      const changed = resuming ? loginChanged(signal) : signal.change;
      const known = database ? epoch : observed.marker;
      conflict ||= !session || changed || (previous && previous !== known && !previous.startsWith(session + '.'));
      let answer = session;
      if (resuming || conflict || reconnect) {
        if (gallery && conflict && (!guarded || changed)) conceal();
        // An older response must never acknowledge a newer login. Recheck
        // both storage and cookies before applying any result, even a failure.
        const before = returns;
        answer = await confirmedLogin(!conflict).catch(() => undefined);
        if (before !== returns) continue;
        const latest = notifications();
        if (latest.change !== signal.change || latest.client !== signal.client || readMarker() !== previous) {
          if (gallery) conceal();
          conflict = true;
          continue;
        }
      }
      // Decide whether to retire the document before touching optional
      // storage. Even a full or disabled store cannot veto a login change.
      observed = { ...signal, marker: previous };
      if (answer !== undefined) {
        confirmed = answer === session;
        if (gallery && !confirmed) reloadGallery();
        reconnect?.close();
        reconnect = undefined;
        syncPictures(answer, previous);
      } else if (canvas && !guarded) {
        // A transient outage must not unload running windows, including
        // ones with in-flight saves. Stay concealed until an actual answer.
        conceal();
        window.addEventListener('online', resume, { once: true });
        reconnect = document.getElementById('canvas-reconnect');
        if (reconnect && !reconnect.open) {
          reconnect.oncancel = event => event.preventDefault();
          reconnect.querySelector('button').onclick = resume;
          reconnect.showModal();
        }
        return;
      } else if (!conflict && (!database || current(epoch))) {
        // A failed connection alone need not retire an admitted page.
        window.addEventListener('online', resume, { once: true });
        return;
      } else {
        // The early guard owns its bounded retry. Any later conflict
        // also needs a fresh authenticated document.
        if (gallery && !guarded) reloadGallery();
        // A failed check can disable pictures, but it cannot make distinct
        // logins equivalent. Retire other tabs even during a prolonged outage.
        // Retrying the same fallback keeps its marker and opens no database.
        database = undefined;
        observed.marker = !changed && previous?.startsWith('unconfirmed.')
          ? previous : replaceMarker('unconfirmed.' + crypto.randomUUID());
      }
      // Publish the new marker before acknowledging the notice. A storage
      // failure must leave the notice for another tab to process.
      if (signal.change && notifications().change === signal.change) {
        document.cookie = 'jigsmith_gallery_recheck=; Path=/; Max-Age=0; SameSite=Lax';
      }
      return confirmed;
    }
  } catch {
    // Private mode, unavailable storage and insecure origins are ordinary misses.
    database = undefined;
    return confirmed;
  }
}

// A second notification during a check is handled by the same loop.
// Even a tab suspended during the initial check has one place to unhide.
function checkLogin(resuming) {
  checking ??= start(resuming).finally(() => {
    checking = undefined;
    if (gallery && !reconnect) document.documentElement.classList.remove('checking-gallery-login');
  });
  return checking;
}

export const started = checkLogin(false);

function resume() {
  if (!document.documentElement.hidden) checkLogin(true);
}

if (gallery || canvas) {
  // A frozen document must get a new authenticated listing before reappearing.
  window.addEventListener('pagehide', event => {
    placeholders?.abort();
    if (event.persisted) document.documentElement.hidden = true;
  });
  window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
}
if (gallery) {
  window.addEventListener('storage', event => {
    if (event.key !== name && event.key !== null) return;
    if (event.storageArea !== localStorage || current(epoch)) return;
    placeholders?.abort();
    if (readMarker()?.startsWith(session + '.')) checkLogin(false);
    else if (canvas) {
      // Even a nested error page can publish an unconfirmed marker after
      // a failed check. Verify it before giving up the running documents.
      conceal();
      returns++;
      resume();
    } else reloadGallery();
  });

  function checkRedirect() {
    try {
      const signal = notifications();
      if (loginChanged(signal)) {
        conceal();
        resume();
      }
    } catch { /* A browser may deny cookie access. */ }
  }
  window.addEventListener('focus', checkRedirect);
  // Keep an unchanged page painted during a normal tab switch or hosted
  // token renewal. Conceal a long-suspended local tab while checking for
  // missed notices. An explicit login change always conceals it in start().
  let away = document.visibilityState === 'hidden' ? Date.now() : undefined;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') {
      away = Date.now();
      return;
    }
    const elapsed = Date.now() - away;
    away = undefined;
    returns++;
    if (!enabled || (!(elapsed >= 0 && elapsed < 60000) && !document.querySelector('meta[name="clerk-session-user"]')?.content)) {
      conceal();
    }
    resume();
  });
  if (window.cookieStore) window.cookieStore.addEventListener('change', checkRedirect);
  else if (enabled) setInterval(checkRedirect, 2000);
}

export function clearSavedPictures() {
  placeholders?.abort();
  if (!database || !current(epoch)) return;
  try {
    epoch = rotate(session);
    database = open().catch(() => undefined);
  } catch { database = undefined; }
}

// Only a fresh access check supplies the key. Import it without export permission,
// then keep it out of the DOM, History API and the render-origin iframe.
export async function pictureAccess(well) {
  const secret = well.dataset.pictureKey;
  delete well.dataset.pictureKey;
  if (!gallery || !secret || !well.dataset.widgetKey) return;
  const created = issued + Math.floor(performance.now() - boot);
  try {
    const key = crypto.subtle.importKey('jwk', { kty: 'oct', k: secret },
      'AES-GCM', false, ['encrypt', 'decrypt']).catch(() => undefined);
    // A new login can still be confirming while the first frames finish.
    // Hold only the imported key in memory until this document is admitted.
    if (!database) await started;
    if (database) return { id: well.dataset.widgetKey, version: epoch, key, created };
  } catch { /* Unavailable crypto is an ordinary miss. */ }
}

function parameters(access, viewport, created, iv) {
  // Bind even the cleartext expiry to this ciphertext. Never renew on read.
  const additionalData = new TextEncoder().encode(JSON.stringify([access.version, access.id, viewport, created]));
  return { name: 'AES-GCM', iv, additionalData };
}

async function decodePicture(png) {
  if (!window.ImageDecoder) return createImageBitmap(new Blob([png], { type: 'image/png' }));
  const decoder = new ImageDecoder({ data: png, type: 'image/png' });
  try {
    return (await decoder.decode()).image;
  } finally {
    decoder.close();
  }
}

export async function loadPicture(access, viewport) {
  if (!hasPictures || !current(access.version)) return;
  const cache = await database;
  if (!cache || !current(access.version)) return;
  // Consume a detached canvas at most once. Even a memory hit must open
  // the sealed record with the freshly issued key and matching viewport.
  const cached = cache.recent.get(access.id);
  cache.recent.delete(access.id);
  const record = cached?.record ?? await requestResult(
    cache.db.transaction('pictures').objectStore('pictures').get(access.id));
  if (!record) return;
  const { iv, created, data } = record;
  if (!Number.isSafeInteger(created) || created > now() || now() - created >= lifetime ||
      !(iv instanceof Uint8Array) || iv.length !== 12 ||
      !(data instanceof ArrayBuffer) || data.byteLength > maxBytes) return;
  const png = await crypto.subtle.decrypt(parameters(access, viewport, created, iv), await access.key, data);
  const bitmap = cached?.canvas ?? await decodePicture(png);
  const expiresIn = created + lifetime - now();
  if (current(access.version) && expiresIn > 0) return { bitmap, expiresIn, signal: cache.signal };
  bitmap.close?.();
}

export async function savePicture(access, canvas) {
  if (!access || !current(access.version)) return;
  const { created } = access;
  const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
  if (!png || png.size + 16 > maxBytes) return;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(parameters(access, canvas.dataset.viewport, created, iv),
    await access.key, await png.arrayBuffer());
  const cache = await database;
  if (!cache || !current(access.version) || now() - created >= lifetime) return;
  const store = cache.db.transaction('pictures', 'readwrite').objectStore('pictures');
  const existing = store.get(access.id);
  existing.onsuccess = () => {
    if (existing.result?.created > created && existing.result.created <= now()) return;
    const record = { iv, created, data };
    store.put(record, access.id);
    store.transaction.oncomplete = () => {
      if (cache.signal.aborted || !current(access.version)) return;
      const { recent } = cache;
      recent.delete(access.id);
      recent.set(access.id, { record, canvas });
      if (recent.size > maxRecent) recent.delete(recent.keys().next().value);
      if (hasPictures) return;
      try {
        localStorage.setItem(ready, access.version);
        hasPictures = true;
      } catch { /* A missing hint only costs a cold start. */ }
    };
    const count = store.count();
    count.onsuccess = () => {
      if (count.result > maxEntries) removeOldest(store, null, count.result - maxEntries);
    };
  };
}
