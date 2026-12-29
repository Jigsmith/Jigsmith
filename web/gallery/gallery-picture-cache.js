// Only app-created PNGs cross visits. The app gets a different AES key for
// each authorized preview and login. Neither the key nor the PNG goes to disk
// in the clear. Failure anywhere here leaves the live sandbox alone.
const name = 'jigsmith-gallery-pictures';
// A successful write sets this hint. Empty stores should never delay a frame.
const ready = name + '-ready';
const lifetime = 7 * 24 * 60 * 60 * 1000;
const maxBytes = 256 * 1024;
const maxEntries = 128;
const page = document.documentElement?.dataset;
const session = page?.pictureSession;
const issued = Number(page?.pictureTime);
const gallery = Number.isSafeInteger(issued) && issued > 0;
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
function current(version) {
  try {
    return version && version === epoch && localStorage.getItem(name) === version;
  } catch { return false; }
}

function reloadGallery() {
  document.documentElement.hidden = true;
  location.reload();
}

// A sign-out marker prevents a delayed document from treating an old
// login as the first one in this browser. Only the server resolves conflicts.
function rotate(login) {
  const version = login ? login + '.' + crypto.randomUUID() : 'signed-out';
  localStorage.removeItem(ready);
  localStorage.setItem(name, version);
  try { indexedDB.deleteDatabase(name); } catch {}
  return version;
}

export function forgetLoginPictures() {
  try {
    if (session && localStorage.getItem(name)?.startsWith(session + '.')) rotate('');
  } catch {}
}

async function open() {
  const version = epoch;
  placeholders = new AbortController();
  hasPictures = localStorage.getItem(ready) === version;
  const request = indexedDB.open(name, 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore('pictures').createIndex('created', 'created');
  };
  const db = await requestResult(request);
  db.onversionchange = () => db.close();
  if (!current(version)) {
    db.close();
    return;
  }
  // Recheck age on every read. Keep sweeping while the page stays open,
  // including when there are no more writes to trigger eviction.
  function sweep() {
    if (!current(version)) return;
    try {
      const store = db.transaction('pictures', 'readwrite').objectStore('pictures');
      removeOldest(store, IDBKeyRange.upperBound(now() - lifetime));
      setTimeout(sweep, 60 * 60 * 1000);
    } catch { /* The browser can close the database at any time. */ }
  }
  setTimeout(sweep, 1000);
  return db;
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

// A late navigation can be older than the cookie even if it started
// later than the sign-in POST. Consult the session gate on conflicts and
// on sign-in destinations without a session tag. A normal visit needs no
// extra request. A check that another tab superseded cannot change storage.
async function start() {
  try {
    if (!session && !document.querySelector?.('script[data-sync-gallery-login]')) return;
    const previous = localStorage.getItem(name);
    let login = session;
    if (!login || (previous && !previous.startsWith(login + '.'))) {
      const response = await fetch('/gallery/session', {
        method: 'HEAD', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(4000),
      });
      if (response.status !== 204 && response.status !== 401) return;
      login = response.headers.get('X-Jigsmith-Gallery-Session');
      if (localStorage.getItem(name) !== previous) return start();
    }
    if (!login) {
      // A deletion requested from a departing page can be abandoned by
      // WebKit. Finish it on the sign-out redirect, after the cookie is gone.
      if (previous === 'signed-out') indexedDB.deleteDatabase(name);
      else rotate('');
    } else {
      epoch = previous?.startsWith(login + '.') ? previous : rotate(login);
    }
    if (!gallery) return;
    if (login !== session) return reloadGallery();
    if (crypto.subtle) database = open().catch(() => undefined);
  } catch {
    // Private mode, unavailable storage and insecure origins are ordinary misses.
    database = undefined;
  }
}

export const started = start();

if (gallery) {
  // A frozen document must get a new authenticated listing before reappearing.
  window.addEventListener('pagehide', event => {
    database?.then(db => db?.close());
    if (event.persisted) document.documentElement.hidden = true;
  });
  window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
  window.addEventListener('storage', event => {
    if (!epoch || (event.key !== name && event.key !== null)) return;
    if (event.storageArea !== localStorage || current(epoch)) return;
    placeholders?.abort();
    if (localStorage.getItem(name)?.startsWith(session + '.')) start();
    else reloadGallery();
  });
}

export function clearSavedPictures() {
  placeholders?.abort();
  if (!database || !current(epoch)) return;
  try {
    epoch = rotate(session);
    database = open().catch(() => undefined);
  } catch { database = undefined; }
}

// Only a listing can supply the key. Import it without export permission,
// then keep it out of the DOM, History API and the render-origin iframe.
export function pictureAccess(well) {
  const secret = well.dataset.pictureKey;
  delete well.dataset.pictureKey;
  if (!database || !secret || !well.dataset.widgetKey) return;
  try {
    const key = crypto.subtle.importKey('jwk', { kty: 'oct', k: secret },
      'AES-GCM', false, ['encrypt', 'decrypt']).catch(() => undefined);
    return { id: well.dataset.widgetKey, version: epoch, key, created: issued + Math.floor(performance.now() - boot) };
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
  const db = await database;
  if (!db || !current(access.version)) return;
  const record = await requestResult(db.transaction('pictures').objectStore('pictures').get(access.id));
  if (!record) return;
  const { iv, created, data } = record;
  if (!Number.isSafeInteger(created) || created > now() || now() - created >= lifetime ||
      !(iv instanceof Uint8Array) || iv.length !== 12 ||
      !(data instanceof ArrayBuffer) || data.byteLength > maxBytes) return;
  const png = await crypto.subtle.decrypt(parameters(access, viewport, created, iv), await access.key, data);
  const bitmap = await decodePicture(png);
  const expiresIn = created + lifetime - now();
  if (current(access.version) && expiresIn > 0) return { bitmap, expiresIn, signal: placeholders.signal };
  bitmap.close();
}

export async function savePicture(access, canvas) {
  if (!access || !current(access.version)) return;
  const { created } = access;
  const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
  if (!png || png.size + 16 > maxBytes) return;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(parameters(access, canvas.dataset.viewport, created, iv),
    await access.key, await png.arrayBuffer());
  const db = await database;
  if (!db || !current(access.version) || now() - created >= lifetime) return;
  const store = db.transaction('pictures', 'readwrite').objectStore('pictures');
  const existing = store.get(access.id);
  existing.onsuccess = () => {
    if (existing.result?.created > created && existing.result.created <= now()) return;
    store.put({ iv, created, data }, access.id);
    if (!hasPictures) store.transaction.oncomplete = () => {
      if (hasPictures || !current(access.version)) return;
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
