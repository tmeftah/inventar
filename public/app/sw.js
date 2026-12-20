// Service worker of the counter app:
// - app-shell cache, so the app opens without network;
// - background sync, so counts queued in IndexedDB are sent as soon as the network is back,
//   even if the app was closed in the meantime (Chrome/Android).
// The API is never cached here: counts are queued in IndexedDB by app.js.
const CACHE = 'inventar-shell-v14';
const SHELL = ['/', '/app.css', '/app.js', '/manifest.webmanifest', '/icon.svg', '/icon-192.png',
  '/fonts/hyperlegible-next.woff2', '/fonts/hyperlegible-next-ext.woff2', '/fonts/hyperlegible-mono.woff2'];
// Scanner fallback for phones without a native BarcodeDetector. Cached up front (best effort),
// so scanning also works offline on those phones the very first time.
const OPTIONAL = ['/vendor/barcode/ponyfill.js', '/vendor/zxing/zxing_reader.wasm'];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then(async (c) => {
      await c.addAll(SHELL);
      await Promise.all(OPTIONAL.map((u) => c.add(u).catch(() => {})));
      await self.skipWaiting();
    })
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Stale-while-revalidate: instant start from cache, refreshed in the background for next time.
function swr(request, key) {
  return caches.open(CACHE).then((cache) =>
    cache.match(key || request).then((cached) => {
      const fresh = fetch(request)
        .then((res) => {
          if (res.ok) cache.put(key || request, res.clone());
          return res;
        })
        .catch(() => cached || Response.error());
      return cached || fresh;
    })
  );
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/admin')) return;
  if (e.request.mode === 'navigate') return e.respondWith(swr(e.request, '/'));
  if (SHELL.includes(url.pathname) || url.pathname.startsWith('/vendor/barcode/') || url.pathname.startsWith('/vendor/zxing/')) {
    e.respondWith(swr(e.request));
  }
});

// ------------------------------------------------------------------ background sync
// Same IndexedDB as app.js ("inventar" v1). The page stores the token and device id in "kv".
function openDb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open('inventar', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('kv');
      const s = d.createObjectStore('counts', { keyPath: 'uid' });
      s.createIndex('st', 'st');
      s.createIndex('at', 'countedAt');
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function tx(db, store, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    let out;
    const req = fn(t.objectStore(store));
    if (req) req.onsuccess = () => (out = req.result);
    t.oncomplete = () => resolve(out);
    t.onerror = t.onabort = () => reject(t.error);
  });
}

async function flushOutbox() {
  const db = await openDb();
  try {
    const token = await tx(db, 'kv', 'readonly', (s) => s.get('token'));
    const device = await tx(db, 'kv', 'readonly', (s) => s.get('device'));
    if (!token || !device) return; // not logged in: the page asks for the access code
    for (let round = 0; round < 50; round++) {
      const items = ((await tx(db, 'counts', 'readonly', (s) => s.index('st').getAll('p'))) || []).slice(0, 500);
      const deletes = ((await tx(db, 'counts', 'readonly', (s) => s.index('st').getAll('d'))) || []).slice(0, 500).map((c) => c.uid);
      if (!items.length && !deletes.length) break;
      // A network error rejects here: the browser then retries the sync later on its own.
      const res = await fetch('/api/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({
          device,
          items: items.map((c) => ({ uid: c.uid, productId: c.productId, code: c.code, barcode: c.barcode, areaId: c.areaId, counter: c.counter, qty: c.qty, note: c.note, countedAt: c.countedAt })),
          deletes,
        }),
        cache: 'no-store',
      });
      if (res.status === 401) return; // access code changed: the page asks for it again
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const r = await res.json();
      const accepted = new Set(r.accepted);
      const rejected = new Set(r.rejected);
      await tx(db, 'counts', 'readwrite', (s) => {
        for (const c of items) {
          const req = s.get(c.uid);
          req.onsuccess = () => {
            const cur = req.result;
            if (!cur || cur.st !== 'p') return; // deleted meanwhile: the delete goes out next round
            if (accepted.has(c.uid)) cur.st = 's';
            else if (rejected.has(c.uid)) cur.st = 'x';
            else return;
            s.put(cur);
          };
        }
        for (const u of r.deleted) s.delete(u);
      });
      // Tell open pages to refresh their "to send" counter.
      const clients = await self.clients.matchAll({ type: 'window' });
      for (const c of clients) c.postMessage({ type: 'synced' });
    }
  } finally {
    db.close();
  }
}

self.addEventListener('sync', (e) => {
  if (e.tag === 'outbox') e.waitUntil(flushOutbox());
});
