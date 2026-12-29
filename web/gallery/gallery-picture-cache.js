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
const enabled = Boolean(window.crypto?.subtle && window.crypto.randomUUID && window.AbortSignal?.timeout);
const session = enabled && page?.pictureSession;
const issued = Number(page?.pictureTime);
const gallery = enabled && Number.isSafeInteger(issued) && issued > 0;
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

// A login can land outside the app. This one-bit notification can only
// ask for verification, never grant it.
const recheck = 'jigsmith_gallery_recheck';
function notified() {
  return document.cookie.split(';').some(item => item.trim() === recheck + '=1');
}

async function confirmedLogin() {
  const response = await fetch('/gallery/session', {
    method: 'HEAD', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(2000),
  });
  if (response.status === 401) return null;
  if (response.status !== 204) throw new Error('Session check failed');
  return response.headers.get('X-Jigsmith-Gallery-Session');
}

// A late response can be older than the cookie even if it started later
// than the sign-in POST. Only the session gate settles disagreements.
async function start(recheckLogin = false) {
  try {
    if (!enabled || (!session && !document.querySelector('script[data-sync-gallery-login]'))) return;
    const previous = localStorage.getItem(name);
    const check = notified();
    if (!session && !previous && !check) return;
    let login = session;
    // Even a browser with an empty store may have an old first listing
    // in flight when the user signs out or changes accounts.
    if (!login || check || recheckLogin || (previous && !previous.startsWith(login + '.'))) {
      try {
        login = await confirmedLogin();
      } catch {
        // Retire pending writes even if the check is unavailable. The
        // gallery bootstrap bounds retries on an initial conflict. An
        // already open gallery must also get a fresh document.
        if (previous !== 'signed-out' && localStorage.getItem(name) === previous) rotate('');
        if (recheckLogin && gallery) reloadGallery();
        return;
      } finally {
        if (check) document.cookie = recheck + '=; Path=/; Max-Age=0; SameSite=Lax';
      }
      if (localStorage.getItem(name) !== previous) return start();
    }
    if (database && login === session && previous === epoch) return epoch;
    if (!login) {
      // WebKit can abandon a deletion requested by a departing page.
      if (previous === 'signed-out') indexedDB.deleteDatabase(name);
      else rotate('');
    } else {
      epoch = previous?.startsWith(login + '.') ? previous : rotate(login);
    }
    if (!gallery) return;
    if (login !== session) return reloadGallery();
    database = open().catch(() => undefined);
    return epoch;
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
    if (event.key !== name && event.key !== null) return;
    if (event.storageArea !== localStorage || current(epoch)) return;
    placeholders?.abort();
    if (localStorage.getItem(name)?.startsWith(session + '.')) start();
    else reloadGallery();
  });

  // Clerk changes its existing client marker on sign-in. Like our own
  // redirect hint, this can only request a check against the server.
  function clerkMarker() {
    try { return /(?:^|;\s*)__client_uat=([^;]*)/.exec(document.cookie)?.[1]; }
    catch { return undefined; }
  }
  let client = clerkMarker();
  function checkRedirect() {
    try {
      const previous = client;
      client = clerkMarker();
      if (previous !== client || notified()) start(true);
    } catch { /* A browser may deny cookie access. */ }
  }
  window.addEventListener('focus', checkRedirect);
  // A suspended tab can outlive a notification. Verify on return even
  // when the redirect never reached an app page in the other tab.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) start(true);
  });
  if (window.cookieStore) window.cookieStore.addEventListener('change', checkRedirect);
  else setInterval(checkRedirect, 2000);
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
    const version = database ? epoch : await started;
    if (version) return { id: well.dataset.widgetKey, version, key, created };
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

export async function savePicture(permission, canvas) {
  const access = await permission;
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
