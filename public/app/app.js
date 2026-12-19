/* Inventar counter app: vanilla JS, no framework, built for entry-level Android phones.
 * - Product list cached in IndexedDB, searched in memory (works offline).
 * - Every count is written locally first, then synced in the background (outbox).
 * - Scanning uses the native BarcodeDetector (Chrome/Android); a WASM fallback loads only if missing.
 */
'use strict';

// ------------------------------------------------------------------ helpers
const $ = (id) => document.getElementById(id);
const LS = {
  get: (k, d = null) => { try { const v = localStorage.getItem('inv.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set: (k, v) => localStorage.setItem('inv.' + k, JSON.stringify(v)),
  del: (k) => localStorage.removeItem('inv.' + k),
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const fmtQty = (n) => (Number.isInteger(n) ? String(n) : String(Math.round(n * 1000) / 1000).replace('.', ','));
const fmtTime = (iso) => { const d = new Date(iso); return d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }); };
const parseQty = (s) => { const v = String(s).trim().replace(/\s/g, '').replace(',', '.').replace(/^[−–]/, '-'); return v === '' ? NaN : Number(v); };

let toastTimer;
function toast(msg, kind = '') {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast ' + kind;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), kind === 'bad' ? 3500 : 1800);
}

/** Yes/no dialog; with alertOnly, a message with a single OK button. */
function confirmBox(text, okLabel = 'OK', alertOnly = false) {
  return new Promise((resolve) => {
    $('confirm-text').textContent = text;
    $('confirm-yes').textContent = okLabel;
    $('confirm-no').hidden = alertOnly;
    $('confirm').hidden = false;
    const done = (v) => { $('confirm').hidden = true; $('confirm-yes').onclick = $('confirm-no').onclick = null; resolve(v); };
    $('confirm-yes').onclick = () => done(true);
    $('confirm-no').onclick = () => done(false);
  });
}

// Short beep + vibration on scan. AudioContext is created on the first tap (browser autoplay rules).
let audioCtx;
function feedback(ok = true) {
  try { navigator.vibrate && navigator.vibrate(ok ? 60 : [80, 60, 80]); } catch {}
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.frequency.value = ok ? 1800 : 400;
    g.gain.value = 0.08;
    o.connect(g).connect(audioCtx.destination);
    o.start();
    o.stop(audioCtx.currentTime + (ok ? 0.08 : 0.25));
  } catch {}
}

// ----------------------------------------------------------------- IndexedDB
const idb = {
  db: null,
  open() {
    return new Promise((resolve, reject) => {
      const r = indexedDB.open('inventar', 1);
      r.onupgradeneeded = () => {
        const d = r.result;
        d.createObjectStore('kv');
        const s = d.createObjectStore('counts', { keyPath: 'uid' });
        s.createIndex('st', 'st');
        s.createIndex('at', 'countedAt');
      };
      r.onsuccess = () => resolve((this.db = r.result));
      r.onerror = () => reject(r.error);
    });
  },
  run(store, mode, fn) {
    return new Promise((resolve, reject) => {
      const t = this.db.transaction(store, mode);
      let out;
      const req = fn(t.objectStore(store));
      if (req) req.onsuccess = () => (out = req.result);
      t.oncomplete = () => resolve(out);
      t.onerror = t.onabort = () => reject(t.error);
    });
  },
  get: (store, key) => idb.run(store, 'readonly', (s) => s.get(key)),
  put: (store, val, key) => idb.run(store, 'readwrite', (s) => (key === undefined ? s.put(val) : s.put(val, key))),
  del: (store, key) => idb.run(store, 'readwrite', (s) => s.delete(key)),
  all: (store) => idb.run(store, 'readonly', (s) => s.getAll()),
  byIndex: (store, index, value) => idb.run(store, 'readonly', (s) => s.index(index).getAll(value)),
};

// --------------------------------------------------------------------- state
const S = {
  token: LS.get('token'),
  device: LS.get('device') || (() => { const d = uid(); LS.set('device', d); return d; })(),
  name: LS.get('name', ''),
  area: LS.get('area'), // { id, name }
  areas: [],
  // products: rows = [id, code, designation, barcode, price, unit]
  products: { v: null, rows: [] },
  byBarcode: new Map(),
  byCode: new Map(),
  hay: null, // normalised search strings, built on first search
  recent: [], // newest first, this device only
  saleMode: LS.get('saleMode', false), // sales staff record sold items as negative quantities
  totals: new Map(), // "areaId|productKey" -> qty counted on this device
  syncing: false,
  online: navigator.onLine,
};

// ----------------------------------------------------------------------- API
class AuthError extends Error {}

async function api(path, opts = {}) {
  const headers = Object.assign({}, opts.headers);
  if (S.token) headers.Authorization = 'Bearer ' + S.token;
  if (opts.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.json);
  }
  // Without a timeout a request can hang for minutes on a bad Wi-Fi (connected, but the server is
  // unreachable), and nothing else would be sent meanwhile.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeout || 20000);
  let res;
  try {
    res = await fetch(path, { method: opts.method || (opts.body ? 'POST' : 'GET'), headers, body: opts.body, cache: 'no-store', signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 401 && path !== '/api/login') {
    setToken(null);
    throw new AuthError('unauthorized');
  }
  return res;
}

/** The token is also kept in IndexedDB, where the service worker reads it for background sync. */
function setToken(token) {
  S.token = token;
  if (token) LS.set('token', token);
  else LS.del('token');
  if (idb.db) (token ? idb.put('kv', token, 'token') : idb.del('kv', 'token')).catch(() => {});
}

/** Ask the service worker to send the outbox once the network is back, even if the app is closed. */
function requestBackgroundSync() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.ready
    .then((reg) => reg.sync && reg.sync.register('outbox'))
    .catch(() => {});
}

function handleAuthLost() {
  toast('Veuillez saisir à nouveau le code d\'accès', 'bad');
  show('s-pin');
}

// ------------------------------------------------------------------ screens
const screens = ['s-pin', 's-name', 's-area', 's-home', 's-scan'];
function show(id) {
  for (const s of screens) $(s).hidden = s !== id;
  if (id === 's-pin') setTimeout(() => $('pin').focus(), 50);
  if (id === 's-name') {
    $('name').value = S.name;
    const names = LS.get('names', []);
    $('names').innerHTML = names.map((n) => `<option value="${esc(n)}">`).join('');
    setTimeout(() => $('name').focus(), 50);
  }
  if (id === 's-area') renderAreas();
  if (id === 's-home') renderHome();
}

function nextScreen() {
  if (!S.token) return show('s-pin');
  if (!S.name) return show('s-name');
  if (!S.area) return show('s-area');
  show('s-home');
}

// ----------------------------------------------------------------- products
function indexProducts() {
  S.byBarcode = new Map();
  S.byCode = new Map();
  S.hay = null;
  const rows = S.products.rows;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    S.byCode.set(String(r[1]).toLowerCase(), i);
    if (r[3]) for (const b of String(r[3]).split('|')) if (b) S.byBarcode.set(b.trim(), i);
  }
  updateInfo();
  // Prepare the search index while the phone is idle, so even the first search is instant.
  const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 1500));
  idle(() => { if (!S.hay) buildHay(); });
}

// Fields are joined with \u0001 so a "*" wildcard never runs from one field into the next.
const SEP = '\u0001';

const decimals = (n) => { const s = String(n); return s.includes('.') ? s.split('.')[1].length : 0; };

/** A price with 3 decimals, never rounded: 12.5 -> "12.500", 9.4051 -> "9.4051". */
function priceText(p) {
  const n = Number(p);
  if (!Number.isFinite(n)) return String(p);
  return decimals(n) >= 3 ? String(n) : n.toFixed(3);
}

/** A price as it may be typed: 12.5 -> "12.5 12,5 12.50 12,50 12.500 12,500". */
function priceForms(p) {
  if (p === null || p === undefined || p === '') return '';
  const n = Number(p);
  const forms = new Set([String(p), priceText(p)]);
  if (Number.isFinite(n) && decimals(n) <= 2) forms.add(n.toFixed(2));
  return [...forms].map((f) => f + ' ' + f.replace('.', ',')).join(' ');
}

/** Every field the phone has is searchable: code, designation, barcodes, price, unit, other CSV columns. */
function buildHay() {
  const rows = S.products.rows;
  const hay = new Array(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    hay[i] = norm([r[1], r[2], r[3], priceForms(r[4]), r[5], r[6]].map((v) => v ?? '').join(SEP));
  }
  S.hay = hay;
}

const fmtPrice = (p) => (p === null || p === undefined || p === '' ? '' : priceText(p).replace('.', ','));

const MIN_SEARCH = 2;
/** Characters that really narrow the search (wildcards and spaces do not count). */
const searchLength = (q) => q.replace(/[\s*]/g, '').length;
const escRe = (s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

/** One search word -> test function.
 *  "kabel"  : contained anywhere.
 *  "r*du*"  : a word that starts with "r", followed later (same field) by "du". "*" = any characters.
 *  "*du*m4" : no anchor when the word starts with "*". */
function compileWord(w) {
  if (!w.includes('*')) return (h) => h.indexOf(w) !== -1;
  const body = w.split('*').filter(Boolean).map(escRe).join('[^\u0001]*');
  const re = new RegExp((w[0] === '*' ? '' : '(?:^|[^a-z0-9])') + body);
  return (h) => re.test(h);
}

async function loadProductsFromCache() {
  const cached = await idb.get('kv', 'products');
  if (cached && cached.rows) {
    S.products = cached;
    indexProducts();
  }
}

async function refreshProducts() {
  if (!S.token) return;
  try {
    // A list cached in an older row format has a different version, so it is downloaded again.
    const headers = S.products.v !== null && S.products.rows.length ? { 'If-None-Match': `"p${S.products.v}"` } : {};
    const res = await api('/api/products', { headers, timeout: 120000 }); // large list on slow networks
    if (res.status === 304) return;
    if (!res.ok) return;
    const data = await res.json();
    S.products = { v: data.v, rows: data.rows };
    indexProducts();
    await idb.put('kv', S.products, 'products');
  } catch (e) {
    if (e instanceof AuthError) handleAuthLost();
  }
}

/** Lookup by barcode, tolerating EAN-13 vs UPC-A (leading zero) differences. */
function findByBarcode(code) {
  code = String(code).trim();
  let i = S.byBarcode.get(code);
  if (i === undefined && code.length === 13 && code[0] === '0') i = S.byBarcode.get(code.slice(1));
  if (i === undefined && code.length === 12) i = S.byBarcode.get('0' + code);
  if (i === undefined) i = S.byCode.get(code.toLowerCase());
  return i === undefined ? null : S.products.rows[i];
}

function search(query) {
  const q = norm(query).trim();
  if (searchLength(q) < MIN_SEARCH) return [];
  if (!S.hay) buildHay();
  const tests = q.split(/\s+/).filter((w) => w.replace(/\*/g, '')).map(compileWord);
  const rows = S.products.rows;
  const hay = S.hay;
  const out = [];
  for (let i = 0; i < hay.length && out.length < 300; i++) {
    const h = hay[i];
    let ok = true;
    for (let t = 0; t < tests.length; t++) if (!tests[t](h)) { ok = false; break; }
    if (!ok) continue;
    const r = rows[i];
    const code = String(r[1]).toLowerCase();
    const score = code === q || String(r[3]).split('|').includes(q) ? 0 : code.startsWith(q) ? 1 : 2;
    out.push([score, i]);
  }
  out.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return out.slice(0, 50).map((x) => rows[x[1]]);
}

// ------------------------------------------------------------------- areas
async function refreshAreas() {
  try {
    const res = await api('/api/areas');
    if (!res.ok) return;
    S.areas = await res.json();
    await idb.put('kv', S.areas, 'areas');
    if (S.area) {
      const still = S.areas.find((a) => a.id === S.area.id);
      if (!still) {
        S.area = null;
        LS.del('area');
        toast('Votre zone a été supprimée : choisissez-en une autre', 'bad');
        if (!$('s-home').hidden || !$('s-scan').hidden) { stopScanner(); show('s-area'); }
      } else if (still.name !== S.area.name) {
        S.area = { id: still.id, name: still.name };
        LS.set('area', S.area);
        renderHeader();
      }
    }
    if (!$('s-area').hidden) renderAreas();
  } catch (e) {
    if (e instanceof AuthError) handleAuthLost();
  }
}

function renderAreas() {
  const f = norm($('area-filter').value);
  $('area-filter').hidden = S.areas.length < 12;
  const list = S.areas.filter((a) => !f || norm(a.name + ' ' + (a.code || '')).includes(f));
  $('area-list').innerHTML = list
    .map((a) => `<button class="item area-item" type="button" data-id="${a.id}"><span class="main"><span class="t">${esc(a.name)}</span>${a.code ? `<span class="s">${esc(a.code)}</span>` : ''}</span>${S.area && S.area.id === a.id ? '✓' : '›'}</button>`)
    .join('');
  $('area-empty').hidden = S.areas.length > 0;
  $('area-back').hidden = !S.area;
}

// ------------------------------------------------------------------ counts
const productKey = (c) => (c.productId ? 'p' + c.productId : 'b' + c.barcode);
const totalKey = (areaId, c) => areaId + '|' + productKey(c);

function addTotal(c, sign) {
  const k = totalKey(c.areaId, c);
  S.totals.set(k, (S.totals.get(k) || 0) + sign * c.qty);
}

async function loadCounts() {
  const all = await idb.all('counts');
  const live = all.filter((c) => c.st !== 'd');
  live.sort((a, b) => (a.countedAt < b.countedAt ? 1 : -1));
  S.recent = live;
  S.totals = new Map();
  for (const c of live) addTotal(c, 1);
  // House-keeping: forget synced entries older than 14 days.
  const cutoff = new Date(Date.now() - 14 * 864e5).toISOString();
  const old = all.filter((c) => c.st === 's' && c.countedAt < cutoff);
  if (old.length) {
    await idb.run('counts', 'readwrite', (s) => { for (const c of old) s.delete(c.uid); });
    S.recent = S.recent.filter((c) => c.countedAt >= cutoff || c.st !== 's');
  }
}

async function saveCount(product, barcode, qty, note = '') {
  const c = {
    uid: uid(),
    productId: product ? product[0] : null,
    code: product ? product[1] : '',
    designation: product ? product[2] : '',
    barcode: barcode || '',
    areaId: S.area.id,
    areaName: S.area.name,
    counter: S.name,
    qty,
    note, // 'Vente' for sales; otherwise empty (the admin can add notes in the grid)
    countedAt: new Date().toISOString(),
    st: 'p',
  };
  await idb.put('counts', c);
  S.recent.unshift(c);
  addTotal(c, 1);
  renderRecent();
  scheduleSync(300);
  return c;
}

async function deleteCount(c) {
  addTotal(c, -1);
  S.recent = S.recent.filter((x) => x.uid !== c.uid);
  if (c.st === 'x') {
    await idb.del('counts', c.uid); // rejected: never stored on the server
  } else {
    // Also for unsent entries: the service worker may be sending it right now. Deleting an entry
    // the server never received is harmless.
    c.st = 'd';
    await idb.put('counts', c);
    scheduleSync(300);
  }
  renderRecent();
}

// -------------------------------------------------------------------- sync
let syncTimer;
function scheduleSync(delay = 0) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(sync, delay);
}

async function sync() {
  if (S.syncing || !S.token) return;
  const pending = (await idb.byIndex('counts', 'st', 'p')).concat(await idb.byIndex('counts', 'st', 'd'));
  if (!pending.length) { renderSync(); return; }
  S.syncing = true;
  renderSync();
  const items = pending.filter((c) => c.st === 'p').slice(0, 500);
  const deletes = pending.filter((c) => c.st === 'd').slice(0, 500).map((c) => c.uid);
  try {
    const res = await api('/api/sync', {
      json: {
        device: S.device,
        items: items.map((c) => ({ uid: c.uid, productId: c.productId, code: c.code, barcode: c.barcode, areaId: c.areaId, counter: c.counter, qty: c.qty, note: c.note, countedAt: c.countedAt })),
        deletes,
      },
      timeout: 30000,
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const r = await res.json();
    const accepted = new Set(r.accepted);
    const rejected = new Set(r.rejected);
    await idb.run('counts', 'readwrite', (s) => {
      for (const c of items) {
        const req = s.get(c.uid);
        req.onsuccess = () => {
          const cur = req.result;
          if (!cur) return;
          if (cur.st === 'd') return; // deleted while in flight: the delete goes out next round
          if (accepted.has(c.uid)) cur.st = 's';
          else if (rejected.has(c.uid)) cur.st = 'x';
          s.put(cur);
        };
      }
      for (const u of r.deleted) s.delete(u);
    });
    for (const c of S.recent) {
      if (accepted.has(c.uid) && c.st === 'p') c.st = 's';
      else if (rejected.has(c.uid)) c.st = 'x';
    }
    S.online = true;
  } catch (e) {
    if (e instanceof AuthError) handleAuthLost();
    else {
      S.online = false;
      requestBackgroundSync(); // also sent if the app is closed before the network is back
    }
  } finally {
    S.syncing = false;
  }
  renderRecent();
  // Retry: quickly if there is more to send, slowly when offline.
  const left = (await idb.byIndex('counts', 'st', 'p')).length + (await idb.byIndex('counts', 'st', 'd')).length;
  if (left) scheduleSync(S.online ? 1000 : 15000);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pendingCount = async () => (await idb.byIndex('counts', 'st', 'p')).length + (await idb.byIndex('counts', 'st', 'd')).length;

/** Send everything still waiting, now. True only once the server has received all of it. */
async function flushAll() {
  for (let round = 0; round < 50; round++) {
    while (S.syncing) await sleep(200);
    if (!(await pendingCount())) return true;
    if (!S.token || !navigator.onLine) return false;
    await sync();
    if (!S.online || !S.token) return false;
  }
  return false;
}

/**
 * End of session: everything is sent to the server first, then the phone's list is emptied, so the next
 * session starts blank. Without network nothing is cleared and the session stays open: no count is lost.
 */
async function endSession() {
  const bad = S.recent.filter((c) => c.st === 'x').length;
  let msg = 'Terminer la session ? Vos saisies seront envoyées puis effacées de ce téléphone.';
  if (bad) msg += `\n${bad} saisie${bad > 1 ? 's' : ''} refusée${bad > 1 ? 's' : ''} par le serveur ${bad > 1 ? 'seront' : 'sera'} aussi effacée${bad > 1 ? 's' : ''}.`;
  if (!(await confirmBox(msg, 'Terminer'))) return;

  const btn = $('btn-end');
  btn.disabled = true;
  btn.textContent = 'Envoi en cours…';
  let ok = false;
  try { ok = await flushAll(); } catch {}
  btn.disabled = false;
  btn.textContent = 'Terminer la session';

  if (!ok) {
    if (!S.token) return; // access code asked again (handleAuthLost); the counts stay on the phone
    const left = await pendingCount().catch(() => 0);
    scheduleSync(15000);
    await confirmBox(
      `Pas de connexion au serveur. ${left} saisie${left > 1 ? 's' : ''} pas encore envoyée${left > 1 ? 's' : ''}.\n` +
        'La session reste ouverte et rien n\'est effacé. Réessayez quand le réseau est revenu.',
      'OK',
      true
    );
    return;
  }

  // Everything is on the server: forget it on the phone. Only sent ('s') and refused ('x') entries are
  // deleted, re-checked inside the transaction, so a count that is somehow still unsent is never lost.
  await idb.run('counts', 'readwrite', (s) => {
    const req = s.getAll();
    req.onsuccess = () => { for (const c of req.result) if (c.st === 's' || c.st === 'x') s.delete(c.uid); };
  });
  await loadCounts();
  renderRecent();
  S.name = '';
  S.area = null;
  LS.del('name');
  LS.del('area');
  toast('✓ Session terminée, toutes les saisies sont envoyées', 'good');
  show('s-name');
}

// ------------------------------------------------------------------- render
function renderHeader() {
  $('chip-name').textContent = S.name;
  $('chip-area').textContent = S.area ? S.area.name : '—';
  $('scan-area').textContent = S.area ? '📍 ' + S.area.name : '';
}

function renderSync() {
  const el = $('sync');
  const pending = S.recent.filter((c) => c.st === 'p').length;
  const bad = S.recent.filter((c) => c.st === 'x').length;
  if (bad) { el.textContent = `⚠ ${bad} refusée${bad > 1 ? 's' : ''}`; el.className = 'sync bad'; }
  else if (pending && !S.online) { el.textContent = `⚠ hors ligne · ${pending}`; el.className = 'sync bad'; }
  else if (pending || S.syncing) { el.textContent = `⟳ ${pending} à envoyer`; el.className = 'sync pending'; }
  else { el.textContent = '✓ synchronisé'; el.className = 'sync ok'; }
}

function renderRecent() {
  const list = S.recent.slice(0, 40);
  $('recent').innerHTML = list
    .map((c, i) => `<button class="item" type="button" data-i="${i}"><span class="dot ${c.st === 's' ? '' : c.st}"></span><span class="main"><span class="t">${esc(c.designation || 'Code-barres inconnu')}</span><span class="s">${esc(c.code || c.barcode)} · ${esc(c.areaName)} · ${fmtTime(c.countedAt)}</span></span><span class="q${c.qty < 0 ? ' neg' : ''}">${c.qty < 0 ? '−' + fmtQty(-c.qty) : fmtQty(c.qty)}${c.qty < 0 ? '<span class="tag">vente</span>' : ''}</span></button>`)
    .join('');
  $('recent-empty').hidden = list.length > 0;
  $('recent-count').textContent = S.recent.length ? `(${S.recent.length})` : '';
  renderSync();
}

function updateInfo() {
  $('info').textContent = `${S.products.rows.length.toLocaleString('fr-FR')} articles`;
}

function renderHome() {
  renderHeader();
  renderRecent();
  updateInfo();
}

let searchTimer;
function renderSearch() {
  const q = $('q').value;
  const has = q.trim().length > 0;
  $('results').hidden = !has;
  $('recent-wrap').hidden = has;
  if (!has) return;
  if (searchLength(q) < MIN_SEARCH) {
    $('results').innerHTML = '<p class="muted center-text">Tapez au moins 2 caractères.<br>Utilisez * comme joker, par ex. <b>r*du*</b></p>';
    return;
  }
  const found = search(q);
  $('results').innerHTML = found.length
    ? found.map((r) => `<button class="item" type="button" data-id="${r[0]}"><span class="main"><span class="t">${esc(r[2] || r[1])}</span><span class="s">${esc(r[1])}${r[3] ? ' · ' + esc(String(r[3]).replace(/\|/g, ', ')) : ''}${fmtPrice(r[4]) ? ' · ' + esc(fmtPrice(r[4])) + (r[5] ? ' / ' + esc(r[5]) : '') : ''}${r[6] ? ' · ' + esc(r[6]) : ''}</span></span>›</button>`).join('')
    : `<p class="muted center-text">Aucun article trouvé.</p>${/^\d{6,}$/.test(q.trim()) ? `<button class="item" type="button" data-unknown="${esc(q.trim())}"><span class="main"><span class="t">Compter ce code-barres inconnu</span><span class="s">${esc(q.trim())}</span></span>›</button>` : ''}`;
}

// --------------------------------------------------------------- qty sheet
let sheetCtx = null; // { product, barcode, fromScan }

function openSheet(product, barcode, fromScan) {
  sheetCtx = { product, barcode, fromScan };
  const here = S.area ? S.totals.get(totalKey(S.area.id, { productId: product ? product[0] : null, barcode })) : 0;
  if (product) {
    $('p-name').textContent = product[2] || product[1];
    $('p-name').className = 'p-name';
    const price = fmtPrice(product[4]) ? ' · ' + fmtPrice(product[4]) : '';
    $('p-meta').textContent = `${product[1]}${product[3] ? ' · ' + String(product[3]).replace(/\|/g, ', ') : ''}${price}${product[5] ? ' / ' + product[5] : ''}`;
  } else {
    $('p-name').textContent = 'Code-barres inconnu';
    $('p-name').className = 'p-name p-unknown';
    $('p-meta').textContent = barcode + ' — absent de la liste des articles. Vous pouvez quand même le compter.';
  }
  $('p-here').textContent = here ? `Déjà compté ici sur ce téléphone : ${here < 0 ? '−' + fmtQty(-here) : fmtQty(here)}` : '';
  $('qty').value = '';
  setSaleMode(S.saleMode);
  $('sheet').hidden = false;
  setTimeout(() => $('qty').focus(), 30);
}

function closeSheet() {
  $('sheet').hidden = true;
  $('qty').blur();
  const ctx = sheetCtx;
  sheetCtx = null;
  if (ctx && ctx.fromScan && !$('s-scan').hidden) resumeScanner();
}

/** Sale mode: the quantity typed is the number sold and is saved as a negative count. Remembered on the phone. */
function setSaleMode(on) {
  S.saleMode = !!on;
  LS.set('saleMode', S.saleMode);
  document.querySelectorAll('#q-mode button').forEach((b) => b.classList.toggle('on', (b.dataset.mode === 'sale') === S.saleMode));
  $('f-qty').classList.toggle('sale', S.saleMode);
  $('q-save').textContent = S.saleMode ? 'Enregistrer la vente' : 'Enregistrer';
  $('qty').placeholder = S.saleMode ? 'Qté vendue' : 'Qté';
}

async function submitSheet(e) {
  e.preventDefault();
  if (!sheetCtx) return;
  let qty = parseQty($('qty').value);
  // Count mode accepts 0 (nothing on the shelf) and a typed negative; a sale needs a quantity.
  if (!Number.isFinite(qty) || (S.saleMode && qty === 0)) { toast('Saisissez une quantité', 'bad'); $('qty').focus(); return; }
  if (S.saleMode) qty = -Math.abs(qty);
  if (Math.abs(qty) >= 100000 && !(await confirmBox(`La quantité ${fmtQty(qty)} est très élevée. Est-elle correcte ?`, 'Oui, enregistrer'))) { $('qty').focus(); return; }
  const ctx = sheetCtx;
  if (!ctx) return;
  await saveCount(ctx.product, ctx.barcode, qty, qty < 0 ? 'Vente' : '');
  const what = ctx.product ? ctx.product[2] || ctx.product[1] : ctx.barcode;
  toast(qty < 0 ? `✓ Vente : −${fmtQty(-qty)} × ${what}` : `✓ ${fmtQty(qty)} × ${what}`, 'good');
  if (!ctx.fromScan) { $('q').value = ''; renderSearch(); }
  closeSheet();
}

function stepQty(d) {
  const cur = parseQty($('qty').value);
  const c = Number.isFinite(cur) ? cur : 0;
  // Never step from a positive value into a negative one by accident (use the « Vente » switch).
  const next = c >= 0 ? Math.max(0, c + d) : c + d;
  $('qty').value = fmtQty(next);
}

// ----------------------------------------------------------------- scanner
const FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'code_93', 'itf', 'codabar', 'qr_code', 'data_matrix'];
const scan = {
  stream: null, detector: null, native: true, running: false, paused: false, last: '', lastAt: 0, canvas: null, wake: null, torch: false,
  // Manual mode (default): the camera only aims; the code in the frame is counted when the "Scanner" button
  // is pressed, so the worker can move from label to label without triggering on the way.
  auto: LS.get('scanAuto', false),
  seen: '', seenAt: 0, // last code found in the frame (manual mode), shown to the worker before they press
  armedUntil: 0, // button pressed with no code in the frame yet: take the next one found before this time
};
const SEEN_MS = 600; // a code counts as "in the frame" this long after its last detection

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error('Chargement impossible : ' + src));
    document.head.appendChild(s);
  });
}

async function getDetector() {
  if (scan.detector) return scan.detector;
  if ('BarcodeDetector' in window) {
    try {
      const supported = await window.BarcodeDetector.getSupportedFormats();
      const formats = FORMATS.filter((f) => supported.includes(f));
      if (formats.length) {
        scan.native = true;
        return (scan.detector = new window.BarcodeDetector({ formats }));
      }
    } catch {}
  }
  // Fallback (phones without Google Play Services, Firefox…): ZXing compiled to WebAssembly, served locally.
  $('scan-msg').textContent = 'Chargement du scanner…';
  await loadScript('/vendor/barcode/ponyfill.js');
  const api = window.BarcodeDetectionAPI;
  api.prepareZXingModule({
    overrides: { locateFile: (path, prefix) => (path.endsWith('.wasm') ? '/vendor/zxing/' + path : prefix + path) },
    fireImmediately: true,
  });
  scan.native = false;
  return (scan.detector = new api.BarcodeDetector({ formats: FORMATS }));
}

async function openScanner() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    toast(location.protocol === 'https:' ? 'Caméra non disponible sur cet appareil' : 'La caméra nécessite HTTPS', 'bad');
    return;
  }
  try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); } catch {} // unlock sound on this tap
  show('s-scan');
  $('scan-msg').textContent = 'Démarrage de la caméra…';
  try {
    await getDetector();
    await startCamera();
    applyScanMode();
    scan.running = true;
    scan.paused = false;
    tick();
  } catch (e) {
    stopScanner();
    show('s-home');
    toast(e && e.name === 'NotAllowedError' ? 'Accès à la caméra refusé' : 'Erreur caméra : ' + (e && e.message), 'bad');
  }
}

async function startCamera() {
  // 720p is plenty for barcodes and much lighter than full HD on old phones.
  scan.stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
  });
  const video = $('video');
  video.srcObject = scan.stream;
  await video.play();
  const track = scan.stream.getVideoTracks()[0];
  const caps = track.getCapabilities ? track.getCapabilities() : {};
  $('scan-torch').hidden = !caps.torch;
  scan.torch = false;
  $('scan-torch').classList.remove('on');
  if (caps.focusMode && caps.focusMode.includes('continuous')) {
    track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
  }
  try { scan.wake = navigator.wakeLock ? await navigator.wakeLock.request('screen') : null; } catch {}
}

function stopScanner() {
  scan.running = false;
  if (scan.stream) scan.stream.getTracks().forEach((t) => t.stop());
  scan.stream = null;
  $('video').srcObject = null;
  if (scan.wake) { scan.wake.release().catch(() => {}); scan.wake = null; }
}

function resumeScanner() {
  if (!scan.stream) return;
  scan.lastAt = Date.now(); // the label just counted is probably still in view: ignore it for a moment
  scan.paused = false;
  applyScanMode();
  $('video').play().catch(() => {});
  tick();
}

/**
 * The on-screen aiming rectangle (.frame), in video pixels. The video is shown with object-fit: cover,
 * so it is scaled and centred-cropped: undo that to know which part of the camera image is in the box.
 */
function frameRectInVideo(video) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return null;
  const vr = video.getBoundingClientRect();
  const fr = document.querySelector('#s-scan .frame').getBoundingClientRect();
  const scale = Math.max(vr.width / vw, vr.height / vh);
  const offX = (vr.width - vw * scale) / 2;
  const offY = (vr.height - vh * scale) / 2;
  const x0 = Math.max(0, (fr.left - vr.left - offX) / scale);
  const y0 = Math.max(0, (fr.top - vr.top - offY) / scale);
  const x1 = Math.min(vw, (fr.right - vr.left - offX) / scale);
  const y1 = Math.min(vh, (fr.bottom - vr.top - offY) / scale);
  if (x1 - x0 < 10 || y1 - y0 < 10) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * Only the part of the image inside the aiming rectangle is given to the decoder, so a barcode above or
 * below it (e.g. two labels stacked on a shelf) is never read. The fallback also gets it downscaled:
 * much faster on slow CPUs.
 */
function frameCrop(video) {
  const r = frameRectInVideo(video);
  if (!r) return null;
  const cw = Math.round(scan.native ? r.w : Math.min(r.w, 960));
  const ch = Math.round(r.h * (cw / r.w));
  if (!scan.canvas) scan.canvas = document.createElement('canvas');
  const c = scan.canvas;
  if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; }
  const ctx = c.getContext('2d', { willReadFrequently: !scan.native });
  ctx.drawImage(video, r.x, r.y, r.w, r.h, 0, 0, cw, ch);
  return scan.native ? c : ctx.getImageData(0, 0, cw, ch);
}

/** If several codes are inside the rectangle, take the one closest to the red line (its centre). */
function pickCode(codes, source) {
  if (codes.length < 2) return codes[0];
  const cy = source.height / 2;
  const dist = (b) => {
    const bb = b.boundingBox;
    return bb ? Math.abs(bb.y + bb.height / 2 - cy) : Infinity;
  };
  return codes.reduce((best, b) => (dist(b) < dist(best) ? b : best));
}

let ticking = false;
async function tick() {
  if (ticking || !scan.running || scan.paused) return;
  ticking = true;
  try {
    const video = $('video');
    if (video.readyState >= 2) {
      const source = frameCrop(video);
      const codes = source ? await scan.detector.detect(source) : [];
      const code = codes.length ? String(pickCode(codes, source).rawValue).trim() : '';
      if (scan.running && !scan.paused) {
        if (scan.auto) { if (code) onScanned(code); }
        else if (code && Date.now() < scan.armedUntil) onScanned(code, true);
        else if (code) setSeen(code);
        else if (scan.seen && Date.now() - scan.seenAt > SEEN_MS) setSeen('');
        if (!code && scan.armedUntil && Date.now() >= scan.armedUntil) {
          scan.armedUntil = 0;
          $('scan-msg').textContent = 'Aucun code dans le cadre';
        }
      }
    }
  } catch {}
  ticking = false;
  if (scan.running && !scan.paused) setTimeout(tick, scan.native ? 120 : 200);
}

/** Manual mode: show which code is in the frame, so the worker knows what the button will count. */
function setSeen(code) {
  const now = Date.now();
  if (code) scan.seenAt = now;
  if (code === scan.seen) return;
  scan.seen = code;
  $('s-scan').querySelector('.frame').classList.toggle('seen', !!code);
  if (scan.auto || scan.armedUntil > now) return;
  if (!code) { $('scan-msg').textContent = 'Placez le code-barres dans le cadre, puis appuyez sur Scanner'; return; }
  const p = findByBarcode(code);
  $('scan-msg').textContent = p ? '✓ ' + (p[2] || p[1]) : code + ' (inconnu)';
}

/** The "Scanner" button: count the code in the frame now, or the next one found within 2 s. */
function shoot() {
  if (!scan.running || scan.paused) return;
  if (scan.seen && Date.now() - scan.seenAt <= SEEN_MS) { onScanned(scan.seen, true); return; }
  scan.armedUntil = Date.now() + 2000;
  $('scan-msg').textContent = 'Recherche du code…';
}

function applyScanMode() {
  $('scan-mode').textContent = scan.auto ? 'AUTO' : 'MANUEL';
  $('scan-mode').classList.toggle('on', scan.auto);
  $('scan-shoot').hidden = scan.auto;
  scan.armedUntil = 0;
  scan.seen = '';
  $('s-scan').querySelector('.frame').classList.remove('seen');
  $('scan-msg').textContent = scan.auto ? 'Visez un code-barres avec la caméra' : 'Placez le code-barres dans le cadre, puis appuyez sur Scanner';
}

function toggleScanMode() {
  scan.auto = !scan.auto;
  LS.set('scanAuto', scan.auto);
  applyScanMode();
  toast(scan.auto ? 'Mode automatique : le code est lu dès qu’il est dans le cadre' : 'Mode manuel : appuyez sur Scanner pour lire le code');
}

function onScanned(raw, manual = false) {
  const code = String(raw).trim();
  if (!code) return;
  const now = Date.now();
  // Auto mode: ignore the same label for a moment after the scanner resumes, so it is not counted twice
  // by accident. A press of the button is deliberate, so it always counts.
  if (!manual && code === scan.last && now - scan.lastAt < 3000) return;
  scan.armedUntil = 0;
  scan.last = code;
  scan.lastAt = now;
  scan.paused = true;
  $('video').pause();
  const product = findByBarcode(code);
  feedback(!!product);
  openSheet(product, code, true);
}

async function toggleTorch() {
  const track = scan.stream && scan.stream.getVideoTracks()[0];
  if (!track) return;
  scan.torch = !scan.torch;
  try {
    await track.applyConstraints({ advanced: [{ torch: scan.torch }] });
    $('scan-torch').classList.toggle('on', scan.torch);
  } catch { scan.torch = false; }
}

// ----------------------------------------------------------------- events
function bind() {
  $('f-pin').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('pin-err').textContent = '';
    try {
      const res = await api('/api/login', { json: { pin: $('pin').value } });
      const data = await res.json();
      if (!res.ok) { $('pin-err').textContent = data.error || 'Erreur'; $('pin').select(); return; }
      setToken(data.token);
      $('pin').value = '';
      await Promise.all([refreshAreas(), refreshProducts()]);
      scheduleSync();
      nextScreen();
    } catch {
      $('pin-err').textContent = 'Pas de connexion au serveur';
    }
  });

  $('f-name').addEventListener('submit', (e) => {
    e.preventDefault();
    const n = $('name').value.trim().replace(/\s+/g, ' ');
    if (!n) return;
    S.name = n;
    LS.set('name', n);
    const names = [n, ...LS.get('names', []).filter((x) => x !== n)].slice(0, 10);
    LS.set('names', names);
    S.area ? show('s-home') : show('s-area');
  });

  $('area-list').addEventListener('click', (e) => {
    const b = e.target.closest('[data-id]');
    if (!b) return;
    const a = S.areas.find((x) => x.id === Number(b.dataset.id));
    S.area = { id: a.id, name: a.name };
    LS.set('area', S.area);
    show('s-home');
  });
  $('area-filter').addEventListener('input', renderAreas);
  $('area-back').addEventListener('click', () => show('s-home'));

  $('chip-name').addEventListener('click', () => show('s-name'));
  $('chip-area').addEventListener('click', () => { refreshAreas(); show('s-area'); });
  $('btn-scan').addEventListener('click', openScanner);
  $('btn-end').addEventListener('click', endSession);

  $('q').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(renderSearch, 120); });
  // Enter = exact match (also makes Bluetooth/keyboard barcode scanners work).
  $('q').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const v = $('q').value.trim();
    if (!v) return;
    const p = findByBarcode(v);
    if (p) { feedback(true); openSheet(p, /^\d+$/.test(v) ? v : '', false); return; }
    renderSearch();
    const first = search(v);
    if (first.length === 1) openSheet(first[0], '', false);
  });
  $('results').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.unknown) return openSheet(null, b.dataset.unknown, false);
    const i = S.products.rows.findIndex((r) => r[0] === Number(b.dataset.id));
    if (i !== -1) openSheet(S.products.rows[i], '', false);
  });
  $('recent').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-i]');
    if (!b) return;
    const c = S.recent[Number(b.dataset.i)];
    if (!c) return;
    const label = `${fmtQty(c.qty)} × ${c.designation || c.barcode} (${c.areaName}, ${fmtTime(c.countedAt)})`;
    if (await confirmBox(`Supprimer cette saisie ?\n${label}`, 'Supprimer')) {
      await deleteCount(c);
      toast('Saisie supprimée');
    }
  });

  $('f-qty').addEventListener('submit', submitSheet);
  $('q-cancel').addEventListener('click', closeSheet);
  $('q-mode').addEventListener('click', (e) => {
    const b = e.target.closest('[data-mode]');
    if (!b) return;
    setSaleMode(b.dataset.mode === 'sale');
    $('qty').focus();
  });
  $('f-qty').addEventListener('click', (e) => {
    const b = e.target.closest('[data-step]');
    if (b) stepQty(Number(b.dataset.step));
  });
  $('sheet').addEventListener('click', (e) => { if (e.target === $('sheet')) closeSheet(); });

  $('scan-close').addEventListener('click', () => { stopScanner(); show('s-home'); });
  $('scan-torch').addEventListener('click', toggleTorch);
  $('scan-mode').addEventListener('click', toggleScanMode);
  $('scan-shoot').addEventListener('click', shoot);
  $('scan-search').addEventListener('click', () => { stopScanner(); show('s-home'); $('q').focus(); });

  // Android back button: close sheet / scanner instead of leaving the app.
  history.pushState(null, '', location.href);
  window.addEventListener('popstate', () => {
    history.pushState(null, '', location.href);
    if (!$('confirm').hidden) $('confirm-no').click();
    else if (!$('sheet').hidden) closeSheet();
    else if (!$('s-scan').hidden) { stopScanner(); show('s-home'); }
    else if (!$('s-area').hidden && S.area) show('s-home');
    else if (!$('results').hidden) { $('q').value = ''; renderSearch(); }
  });

  // Release the camera when the app goes to background, restart when it comes back.
  document.addEventListener('visibilitychange', async () => {
    if (document.hidden) {
      if (scan.stream) { scan.running = false; scan.stream.getTracks().forEach((t) => t.stop()); scan.stream = null; }
      // The app may be closed now: leave anything unsent to the service worker.
      if (S.recent.some((c) => c.st === 'p' || c.st === 'd')) requestBackgroundSync();
    } else {
      await refreshStatuses(); // the service worker may have sent entries meanwhile
      if (!$('s-scan').hidden && !scan.stream) {
        try { await startCamera(); scan.running = true; if ($('sheet').hidden) { scan.paused = false; tick(); } } catch { stopScanner(); show('s-home'); }
      }
      scheduleSync();
      refreshProducts();
    }
  });
  window.addEventListener('online', () => { S.online = true; scheduleSync(); });
  window.addEventListener('offline', () => { S.online = false; renderSync(); });
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data && e.data.type === 'synced') { S.online = true; refreshStatuses(); }
    });
  }
}

/** Re-read the sync state of the entries from IndexedDB (written by the service worker). */
async function refreshStatuses() {
  if (!idb.db) return;
  try {
    const all = await idb.all('counts');
    const st = new Map(all.map((c) => [c.uid, c.st]));
    for (const c of S.recent) {
      const s = st.get(c.uid);
      if (s && s !== c.st && c.st !== 'd') c.st = s;
    }
    renderRecent();
  } catch {}
}

// -------------------------------------------------------------------- boot
async function boot() {
  bind();
  try {
    await idb.open();
    await Promise.all([loadProductsFromCache(), loadCounts(), idb.get('kv', 'areas').then((a) => { if (a) S.areas = a; })]);
    // For the service worker's background sync (also copies the token of phones logged in before).
    await idb.put('kv', S.device, 'device');
    if (S.token) await idb.put('kv', S.token, 'token');
  } catch (e) {
    toast('Stockage local indisponible : ' + e.message, 'bad');
  }
  // Ask the browser not to clear the stored counts when the phone runs low on space.
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  nextScreen();
  if (S.token) {
    refreshAreas();
    refreshProducts();
    scheduleSync(500);
  }
  setInterval(() => { if (!document.hidden) { refreshProducts(); refreshAreas(); } }, 5 * 60 * 1000);
  setInterval(() => { if (!document.hidden) scheduleSync(); }, 30 * 1000);

  // Without the service worker the app cannot open offline. Chrome refuses it when the HTTPS certificate is
  // not fully trusted (dev certificate accepted with "Proceed"), or on plain HTTP: say so, it is silent otherwise.
  const noOffline = () => { $('no-offline').hidden = false; };
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(noOffline);
  else noOffline();
}

boot();
