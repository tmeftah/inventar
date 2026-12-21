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

let toastTimer;
let toastAction = null;
const isOpen = (el) => !el.hidden && !el.classList.contains('closing');
/**
 * Snackbar. action = { label, fn } adds a button (e.g. « Annuler » to undo).
 * At the bottom (thumb reach), above the scanner controls on the scanner, at the top while a sheet is open.
 */
function toast(msg, kind = '', action = null) {
  const t = $('toast');
  $('toast-msg').textContent = msg;
  const where = isOpen($('sheet')) || isOpen($('confirm')) || isOpen($('menu')) ? ' top' : !$('s-scan').hidden ? ' scan' : '';
  t.className = 'toast ' + kind + where;
  toastAction = action;
  $('toast-act').hidden = !action;
  if (action) $('toast-act').textContent = action.label;
  t.hidden = true;
  void t.offsetWidth; // restart the entry animation
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; toastAction = null; }, action ? 5000 : kind === 'bad' ? 3500 : 2000);
}

/** Sheets slide in and out; hidden is set once the closing animation is over. */
function openOverlay(el) {
  // A message already on screen moves to the top, so it never covers the sheet's buttons.
  if (!$('toast').hidden) $('toast').classList.add('top');
  clearTimeout(el._closeTimer);
  el.classList.remove('closing');
  el.hidden = false;
}
function closeOverlay(el) {
  if (el.hidden || el.classList.contains('closing')) return;
  el.classList.add('closing');
  el._closeTimer = setTimeout(() => { el.hidden = true; el.classList.remove('closing'); }, 190);
}

/** Yes/no dialog; with alertOnly, a message with a single OK button. */
function confirmBox(text, okLabel = 'OK', alertOnly = false, danger = true) {
  return new Promise((resolve) => {
    $('confirm-text').textContent = text;
    $('confirm-yes').textContent = okLabel;
    $('confirm-yes').className = 'btn grow ' + (danger && !alertOnly ? 'danger' : 'primary');
    $('confirm-no').hidden = alertOnly;
    // A question gets the screen to itself: an older toast (and its « Annuler ») would compete with it.
    clearTimeout(toastTimer);
    $('toast').hidden = true;
    toastAction = null;
    openOverlay($('confirm'));
    const done = (v) => { closeOverlay($('confirm')); $('confirm-yes').onclick = $('confirm-no').onclick = null; resolve(v); };
    $('confirm-yes').onclick = () => done(true);
    $('confirm-no').onclick = () => done(false);
  });
}

/** Initials for the avatar: "Marie Dupont" -> "MD". */
const initials = (n) => String(n || '?').trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
const icon = (name, cls = '') => `<svg${cls ? ` class="${cls}"` : ''}><use href="#i-${name}"/></svg>`;
const plural = (n, one, many) => (Math.abs(n) > 1 ? many : one);
const qtyText = (q) => (q < 0 ? '−' + fmtQty(-q) : fmtQty(q));

/** Highlight the plain words of the search in a text (accents and case ignored). */
function highlight(text, words) {
  const src = String(text ?? '');
  if (!words.length || !src) return esc(src);
  let flat = '';
  const map = [];
  for (let i = 0; i < src.length; i++) {
    const n = norm(src[i]);
    for (let k = 0; k < n.length; k++) { flat += n[k]; map.push(i); }
  }
  const marks = new Array(src.length).fill(false);
  for (const w of words) {
    let from = 0;
    for (let at; (at = flat.indexOf(w, from)) !== -1; from = at + w.length) {
      for (let k = at; k < at + w.length; k++) marks[map[k]] = true;
    }
  }
  let out = '';
  let open = false;
  for (let i = 0; i < src.length; i++) {
    if (marks[i] !== open) { out += marks[i] ? '<mark>' : '</mark>'; open = marks[i]; }
    out += esc(src[i]);
  }
  return out + (open ? '</mark>' : '');
}

// Theme: auto (system), light or dark. Stored on the phone.
const THEMES = { auto: 'Auto', light: 'Clair', dark: 'Sombre' };
function applyTheme() {
  const t = LS.get('theme', 'auto');
  if (t === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
  $('mn-theme-val').textContent = THEMES[t];
  updateThemeColor();
}
/** Status bar colour follows the screen: brand on the welcome screens, black on the scanner, else the page. */
function updateThemeColor() {
  const t = LS.get('theme', 'auto');
  const dark = t === 'dark' || (t === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  const c = !$('s-scan').hidden ? '#000000' : !$('s-pin').hidden || !$('s-name').hidden ? '#1f4e79' : dark ? '#0f1113' : '#eceef1';
  document.querySelector('meta[name="theme-color"]').content = c;
}

// Short beep + vibration on scan. AudioContext is created on the first tap (browser autoplay rules).
// quiet: a short vibration only (confirmation of a save).
let audioCtx;
function feedback(ok = true, quiet = false) {
  try { navigator.vibrate && navigator.vibrate(quiet ? 25 : ok ? 60 : [80, 60, 80]); } catch {}
  if (quiet) return;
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
  areas: [], // parents before their sub-zones
  areaPath: null, // id of the zone whose sub-zones are listed (null: the main zones)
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
/** The names already used on this phone, one tap to pick one; returns how many there are. */
function renderNameChips() {
  const names = LS.get('names', []);
  $('name-chips').innerHTML = names
    .map((n) => `<button type="button" class="name-chip" data-name="${esc(n)}"><span class="avatar sm">${esc(initials(n))}</span>${esc(n)}</button>`)
    .join('');
  $('name-hint').hidden = !names.length;
  return names.length;
}

/** A long press on a name chip offers to remove that name from the phone's list (confirmed first). */
function bindNameLongPress() {
  const box = $('name-chips');
  let st = null;
  let fired = false;
  const cancel = () => { if (st) clearTimeout(st.timer); st = null; };
  box.addEventListener('pointerdown', (e) => {
    const b = e.target.closest('[data-name]');
    if (!b || (e.pointerType === 'mouse' && e.button !== 0)) return;
    cancel();
    fired = false;
    st = {
      x: e.clientX,
      y: e.clientY,
      timer: setTimeout(async () => {
        st = null;
        fired = true;
        if (navigator.vibrate) navigator.vibrate(30);
        const n = b.dataset.name;
        if (!(await confirmBox(`Retirer « ${n} » de la liste des noms ?`, 'Retirer'))) return;
        LS.set('names', LS.get('names', []).filter((x) => x !== n));
        if (!renderNameChips()) $('name').focus();
        toast('Nom retiré', 'good');
      }, 550),
    };
  });
  box.addEventListener('pointermove', (e) => { if (st && Math.hypot(e.clientX - st.x, e.clientY - st.y) > 10) cancel(); });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) box.addEventListener(ev, cancel);
  // the browser's own long-press menu would cover the question
  box.addEventListener('contextmenu', (e) => { if (e.target.closest('[data-name]')) e.preventDefault(); });
  // the click that ends a long press must not also pick the name
  box.addEventListener('click', (e) => { if (fired) { fired = false; e.stopImmediatePropagation(); } }, true);
}

const screens = ['s-pin', 's-name', 's-area', 's-home', 's-scan'];
function show(id) {
  const prev = screens.find((s) => !$(s).hidden);
  for (const s of screens) $(s).hidden = s !== id;
  if (prev !== id && id !== 's-scan') {
    $(id).classList.remove('enter');
    void $(id).offsetWidth;
    $(id).classList.add('enter');
  }
  if (id === 's-pin') setTimeout(() => $('pin').focus(), 50);
  if (id === 's-name') {
    $('name').value = S.name;
    if (!renderNameChips()) setTimeout(() => $('name').focus(), 50);
  }
  if (id === 's-area') {
    // open on the level of the current zone
    const cur = S.area && S.areas.find((a) => a.id === S.area.id);
    S.areaPath = cur ? parentArea(cur)?.id ?? null : null;
    $('area-filter').value = '';
    renderAreas();
  }
  if (id === 's-home') renderHome();
  updateThemeColor();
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
    hay[i] = norm([r[1], r[2], r[3], priceForms(r[4]), r[5], r[6], r[7]].map((v) => v ?? '').join(SEP));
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

// Zones are nested by name: "Réserve / Allée 1 / Étagère B". The list opens level by level.
const zParts = (n) => String(n ?? '').split('/').map((p) => p.trim()).filter(Boolean);
const zKey = (n) => zParts(n).map((p) => norm(p).replace(/[^a-z0-9]+/g, ' ').trim()).join('/');
const zLeaf = (n) => zParts(n).at(-1) || n;
/** Nearest existing parent zone (a missing level is skipped). */
function parentArea(a) {
  const k = zKey(a.name).split('/');
  for (let i = k.length - 1; i > 0; i--) {
    const p = S.areas.find((x) => zKey(x.name) === k.slice(0, i).join('/'));
    if (p) return p;
  }
  return null;
}
const childrenOf = (id) => S.areas.filter((a) => (parentArea(a)?.id ?? null) === id);
/** Zones counted on this phone in a zone or its sub-zones. */
const mineIn = (a) => { const k = zKey(a.name); return S.recent.filter((c) => { const z = S.areas.find((x) => x.id === c.areaId); return z && (zKey(z.name) === k || zKey(z.name).startsWith(k + '/')); }).length; };

function areaItem(a, i, { open = false, label = null, full = false } = {}) {
  const cur = S.area && S.area.id === a.id;
  const kids = open ? childrenOf(a.id).length : 0;
  const mine = open ? mineIn(a) : S.recent.filter((c) => c.areaId === a.id).length;
  const parents = zParts(a.name).slice(0, -1).join(' / ');
  const sub = [full && parents, a.code, kids ? `${kids} ${plural(kids, 'sous-zone', 'sous-zones')}` : '', mine ? `${mine} ${plural(mine, 'saisie', 'saisies')} sur ce téléphone` : '']
    .filter(Boolean).join(' · ');
  return `<button class="area-item${cur ? ' cur' : ''}${kids ? ' has-kids' : ''}" type="button" ${kids ? `data-open="${a.id}"` : `data-id="${a.id}"`} style="animation-delay:${Math.min(i, 12) * 25}ms">` +
    `<span class="a-ico">${esc(initials(a.code || zLeaf(a.name)))}</span>` +
    `<span class="main"><span class="t">${esc(label || zLeaf(a.name))}</span>${sub ? `<span class="s">${esc(sub)}</span>` : ''}</span>` +
    `${icon(cur ? 'check' : 'chev')}</button>`;
}

function renderAreas() {
  const f = norm($('area-filter').value);
  $('area-filter-wrap').hidden = S.areas.length < 8;
  $('area-step').textContent = S.area ? 'Changer de zone' : 'Étape 3 sur 3';
  if (S.areaPath && !S.areas.some((a) => a.id === S.areaPath)) S.areaPath = null;
  const at = S.areaPath ? S.areas.find((a) => a.id === S.areaPath) : null;
  let html = '';
  if (f) {
    // search: every level, with its path
    html = S.areas.filter((a) => norm(a.name + ' ' + (a.code || '')).includes(f)).map((a, i) => areaItem(a, i, { full: true })).join('');
  } else {
    if (at) {
      html += `<div class="area-crumb">${esc(at.name)}</div>` +
        areaItem(at, 0, { label: `Toute la zone « ${zLeaf(at.name)} »` });
    }
    html += childrenOf(at ? at.id : null).map((a, i) => areaItem(a, i + 1, { open: true })).join('');
  }
  $('area-list').innerHTML = html;
  $('area-empty').hidden = S.areas.length > 0;
  $('area-back').hidden = !S.area && !S.areaPath;
}
/** Back in the zone list: one level up, else home. */
function areaBack() {
  if (S.areaPath) {
    const at = S.areas.find((a) => a.id === S.areaPath);
    S.areaPath = at ? parentArea(at)?.id ?? null : null;
    $('area-filter').value = '';
    renderAreas();
    return true;
  }
  if (S.area) { show('s-home'); return true; }
  return false;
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
  if (!(await confirmBox(msg, 'Terminer', false, false))) return;

  toast('Envoi des saisies…');
  let ok = false;
  try { ok = await flushAll(); } catch {}

  if (!ok) {
    if (!S.token) return; // access code asked again (handleAuthLost); the counts stay on the phone
    const left = await pendingCount().catch(() => 0);
    scheduleSync(15000);
    await confirmBox(
      `Pas de connexion au serveur. ${left} saisie${left > 1 ? 's' : ''} pas encore envoyée${left > 1 ? 's' : ''}.\n` +
        'La session reste ouverte et rien n\'est effacé. Réessayez quand le réseau est revenu.',
      'OK',
      true,
      false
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
  show('s-name');
  toast('Session terminée : tout est envoyé', 'good');
}

// ------------------------------------------------------------------- render
function renderHeader() {
  $('me-name').textContent = S.name;
  $('me-av').textContent = initials(S.name);
  $('zone-name').textContent = S.area ? S.area.name : '—';
  $('scan-area').textContent = S.area ? S.area.name : '';
  const here = S.area ? S.recent.filter((c) => c.areaId === S.area.id) : [];
  const prods = new Set(here.map(productKey)).size;
  $('zone-stats').textContent = here.length
    ? `${here.length} ${plural(here.length, 'saisie', 'saisies')} · ${prods} ${plural(prods, 'article', 'articles')}`
    : 'Aucune saisie ici pour l\'instant';
  $('sale-banner').hidden = !S.saleMode;
  $('scan-sale').hidden = !S.saleMode;
}

function renderSync() {
  const el = $('sync');
  const pending = S.recent.filter((c) => c.st === 'p').length;
  const bad = S.recent.filter((c) => c.st === 'x').length;
  let text, cls;
  if (bad) { text = `${bad} ${plural(bad, 'refusée', 'refusées')}`; cls = 'bad'; }
  else if (pending && !S.online) { text = `Hors ligne · ${pending}`; cls = 'bad'; }
  else if (pending || S.syncing) { text = `${pending || ''} Envoi…`.trim(); cls = 'pending'; }
  else { text = 'Synchronisé'; cls = ''; }
  el.querySelector('span').textContent = text;
  el.className = 'sync ' + cls;
  $('mn-sync-val').textContent = pending ? `${pending} en attente` : bad ? `${bad} ${plural(bad, 'refusée', 'refusées')}` : 'à jour';
}

const ST_ICON = { s: 'check', p: 'clock', x: 'alert' };
let justSaved = '';
function renderRecent() {
  const list = S.recent.slice(0, 60);
  $('recent').innerHTML = list
    .map((c, i) => {
      const sale = c.qty < 0;
      const st = c.st === 's' ? '' : c.st;
      const title = c.st === 'x' ? 'Refusée par le serveur' : c.st === 'p' ? 'En attente d\'envoi' : 'Envoyée';
      return `<div class="swipe${c.uid === justSaved ? ' new' : ''}" data-i="${i}"><button class="item" type="button">` +
        `<span class="st ${st}" title="${title}">${icon(ST_ICON[c.st] || 'check')}</span>` +
        `<span class="main"><span class="t">${esc(c.designation || 'Code-barres inconnu')}</span>` +
        `<span class="s">${esc(c.code || c.barcode)} · ${esc(c.areaName)} · ${fmtTime(c.countedAt)}</span></span>` +
        `<span class="qbadge${sale ? ' neg' : ''}">${qtyText(c.qty)}${sale ? '<small>vente</small>' : ''}</span>` +
        `</button></div>`;
    })
    .join('');
  justSaved = '';
  $('recent-empty').hidden = list.length > 0;
  $('recent-hint').hidden = list.length === 0;
  $('recent-count').textContent = S.recent.length ? String(S.recent.length) : '';
  renderSync();
  if (!$('s-home').hidden) renderHeader();
}

function updateInfo() {
  $('info').textContent = `${S.products.rows.length.toLocaleString('fr-FR')} articles en mémoire · fonctionne hors ligne`;
}

function renderHome() {
  renderHeader();
  renderRecent();
  updateInfo();
}

function renderMenu() {
  $('mn-av').textContent = initials(S.name);
  $('mn-name').textContent = S.name;
  $('mn-zone').textContent = S.area ? S.area.name : '';
  $('mn-entries').textContent = S.recent.length;
  $('mn-products').textContent = new Set(S.recent.map(productKey)).size;
  $('mn-pending').textContent = S.recent.filter((c) => c.st === 'p').length;
  renderSync();
}

let searchTimer;
function renderSearch() {
  const q = $('q').value;
  const has = q.trim().length > 0;
  $('q-clear').hidden = !has;
  $('results').hidden = !has;
  $('recent-wrap').hidden = has;
  if (!has) return;
  if (searchLength(q) < MIN_SEARCH) {
    $('results').innerHTML = '<p class="list-note">Tapez au moins 2 caractères.<br>Joker : <b>*</b>, par ex. <b>r*du*</b></p>';
    return;
  }
  const found = search(q);
  const words = norm(q).split(/\s+/).filter((w) => w && !w.includes('*'));
  const here = (r) => (S.area ? S.totals.get(totalKey(S.area.id, { productId: r[0] })) : 0);
  $('results').innerHTML = found.length
    ? found
        .map((r) => {
          const h = here(r);
          const meta = [highlight(r[1], words), r[3] ? highlight(String(r[3]).replace(/\|/g, ', '), words) : '', r[7] ? 'Fourn. ' + highlight(r[7], words) : '', fmtPrice(r[4]) ? esc(fmtPrice(r[4])) + (r[5] ? ' / ' + esc(r[5]) : '') : '']
            .filter(Boolean).join(' · ');
          return `<button class="item" type="button" data-id="${r[0]}"><span class="st prod">${icon('box')}</span>` +
            `<span class="main"><span class="t">${highlight(r[2] || r[1], words)}</span><span class="s">${meta}</span></span>` +
            (h ? `<span class="here-tag" title="Déjà compté ici sur ce téléphone">ici ${qtyText(h)}</span>` : icon('chev', 'chev')) + '</button>';
        })
        .join('')
    : `<p class="list-note">Aucun article trouvé pour <b>${esc(q.trim())}</b>.</p>` +
      (/^\d{6,}$/.test(q.trim())
        ? `<button class="item unknown" type="button" data-unknown="${esc(q.trim())}"><span class="st">${icon('alert')}</span><span class="main"><span class="t">Compter ce code-barres inconnu</span><span class="s">${esc(q.trim())}</span></span>${icon('chev', 'chev')}</button>`
        : '');
}

// --------------------------------------------------------------- qty sheet
// Own number pad: big keys, no system keyboard covering the screen, and simple sums for cartons
// and shelves: "4×12" = 48, "12+7+3" = 22. Division counts by weight: 1250 g of screws at 2,5 g
// each is "1250÷2,5" = 500 pieces (a division gives whole pieces: 1253÷2,5 ≈ 501). A keyboard or
// hand scanner also works (see onPadKey).
let sheetCtx = null; // { product, barcode, fromScan }
const Q = { expr: '', lastKey: 0, burst: 0, before: '' };
const OPS = ['+', '−', '×', '÷'];
const OP_RE = /[+−×÷]/;

/** Value of the expression: × and ÷ before + and −, left to right; a trailing operator is ignored. NaN when empty. */
function qtyEval(expr) {
  const toks = expr.replace(/,/g, '.').match(/[+−×÷]|[0-9.]+/g);
  if (!toks) return NaN;
  let sum = 0;
  let prod = null;
  let mul = '×';
  let sign = 1;
  let expectNum = true;
  for (const t of toks) {
    if (expectNum) {
      if (t === '−' && prod === null) { sign = -sign; continue; }
      if (OPS.includes(t)) continue;
      const n = Number(t);
      if (!Number.isFinite(n)) return NaN;
      if (prod !== null && mul === '÷' && n === 0) return NaN; // division by 0
      prod = prod === null ? n : mul === '÷' ? prod / n : prod * n;
      expectNum = false;
    } else if (t === '×' || t === '÷') {
      mul = t;
      expectNum = true;
    } else {
      sum += sign * prod;
      prod = null;
      sign = t === '+' ? 1 : -1;
      expectNum = true;
    }
  }
  if (prod === null) return toks.some((t) => !OPS.includes(t)) ? sum : NaN;
  return sum + sign * prod;
}

/**
 * The quantity the expression gives: { v, exact }. With a division it is a number of pieces, so it is
 * rounded to a whole number (exact keeps the value before rounding); otherwise to 3 decimals.
 */
function qtyValue(expr) {
  const exact = qtyEval(expr);
  if (!Number.isFinite(exact)) return { v: NaN, exact };
  const v = expr.includes('÷') ? Math.round(exact) : Math.round(exact * 1000) / 1000;
  return { v: v === 0 ? 0 : v, exact }; // no −0
}

function renderQty(bump) {
  const e = Q.expr;
  const { v, exact } = qtyValue(e);
  const hasOp = /\d[+−×÷]/.test(e);
  const val = $('q-val');
  // "1253 ÷ 2,5 = 501,2 ≈" when the division was rounded to whole pieces
  const rounded = Number.isFinite(v) && Math.abs(exact - v) > 1e-9;
  const ex = $('q-expr');
  ex.textContent = hasOp ? e.replace(/([+−×÷])/g, ' $1 ') + (rounded ? ` = ${qtyText(Math.round(exact * 1000) / 1000)} ≈` : ' =') : '';
  ex.classList.toggle('long', ex.textContent.length > 18);
  val.classList.toggle('empty', !e);
  $('q-clear-val').hidden = !e;
  const shown = !e ? '0' : hasOp ? (Number.isFinite(v) ? qtyText(v) : '…') : e;
  val.textContent = (S.saleMode && e && !shown.startsWith('−') ? '−' : '') + shown;
  val.classList.toggle('long', val.textContent.length > 7);
  if (bump) { val.classList.remove('bump'); void val.offsetWidth; val.classList.add('bump'); }
}

function padKey(k) {
  let e = Q.expr;
  const last = e.slice(-1);
  const token = e.split(OP_RE).pop();
  if (/^\d$/.test(k)) {
    if (token.replace(',', '').length >= 9) return;
    e = token === '0' ? e.slice(0, -1) + k : e + k;
  } else if (k === ',') {
    if (token.includes(',')) return;
    e += token === '' ? '0,' : ',';
  } else if (OPS.includes(k)) {
    if (!e) { if (k === '−') e = '−'; else return; }
    else if (OPS.includes(last) || last === ',') e = e.slice(0, -1) + k;
    else e += k;
  } else if (k === 'back') e = e.slice(0, -1);
  else if (k === 'clear') e = '';
  if (e.length > 32) return;
  Q.expr = e;
  renderQty(true);
}

function openSheet(product, barcode, fromScan) {
  sheetCtx = { product, barcode, fromScan };
  const here = S.area ? S.totals.get(totalKey(S.area.id, { productId: product ? product[0] : null, barcode })) : 0;
  $('p-ico').classList.toggle('unk', !product);
  $('p-ico').innerHTML = icon(product ? 'box' : 'alert');
  if (product) {
    $('p-name').textContent = product[2] || product[1];
    $('p-name').className = 'p-name';
    $('p-meta').textContent = [product[1], product[3] ? String(product[3]).replace(/\|/g, ', ') : '', product[7] ? 'Fourn. ' + product[7] : ''].filter(Boolean).join(' · ');
    $('p-price').textContent = fmtPrice(product[4]) ? fmtPrice(product[4]) + (product[5] ? ' / ' + product[5] : '') : '';
    $('q-unit').textContent = product[5] || '';
  } else {
    $('p-name').textContent = 'Code-barres inconnu';
    $('p-name').className = 'p-name p-unknown';
    $('p-meta').textContent = barcode + ' · absent de la liste, vous pouvez le compter';
    $('p-price').textContent = '';
    $('q-unit').textContent = '';
  }
  $('p-here').innerHTML = here ? `${icon('clock')}Déjà compté ici sur ce téléphone : <b>${qtyText(here)}</b>` : '';
  Q.expr = '';
  setSaleMode(S.saleMode);
  renderQty();
  openOverlay($('sheet'));
}

function closeSheet() {
  closeOverlay($('sheet'));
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
  $('q-save').querySelector('span').textContent = S.saleMode ? 'Enregistrer la vente' : 'Enregistrer';
  renderQty();
  renderHeader();
}

async function submitSheet(e) {
  e.preventDefault();
  if (!sheetCtx) return;
  let qty = qtyValue(Q.expr).v;
  // Count mode accepts 0 (nothing on the shelf) and a negative result; a sale needs a quantity.
  if (!Number.isFinite(qty) || (S.saleMode && qty === 0)) {
    toast(/÷0(?:[,]0*)?(?![0-9,])/.test(Q.expr) ? 'Division par zéro' : 'Saisissez une quantité', 'bad');
    return;
  }
  if (S.saleMode) qty = -Math.abs(qty);
  if (Math.abs(qty) >= 100000 && !(await confirmBox(`La quantité ${qtyText(qty)} est très élevée. Est-elle correcte ?`, 'Oui, enregistrer', false, false))) return;
  const ctx = sheetCtx;
  if (!ctx) return;
  const c = await saveCount(ctx.product, ctx.barcode, qty, qty < 0 ? 'Vente' : '');
  feedback(true, true);
  const what = ctx.product ? ctx.product[2] || ctx.product[1] : ctx.barcode;
  if (!ctx.fromScan) { $('q').value = ''; renderSearch(); $('q').blur(); }
  closeSheet();
  toast(qty < 0 ? `Vente −${fmtQty(-qty)} × ${what}` : `${fmtQty(qty)} × ${what}`, 'good', {
    label: 'Annuler',
    fn: async () => { await deleteCount(c); toast('Saisie annulée'); },
  });
}

function stepQty(d) {
  const cur = qtyValue(Q.expr).v;
  const c = Number.isFinite(cur) ? cur : 0;
  // Never step from a positive value into a negative one by accident (use the « Vente » switch).
  const next = c >= 0 ? Math.max(0, c + d) : c + d;
  Q.expr = qtyText(Math.round(next * 1000) / 1000);
  renderQty(true);
}

/**
 * Hardware keys while the quantity sheet is open. A hand scanner types a whole barcode in a few
 * milliseconds then Enter: that burst is undone instead of being taken as a quantity.
 */
function onPadKey(e) {
  if (!isOpen($('sheet')) || isOpen($('confirm'))) return;
  const now = Date.now();
  const map = { '*': '×', x: '×', X: '×', '/': '÷', ':': '÷', '-': '−', '.': ',', Backspace: 'back', Delete: 'clear' };
  const k = map[e.key] || e.key;
  if (/^\d$/.test(k)) {
    if (now - Q.lastKey > 120) { Q.burst = 0; Q.before = Q.expr; }
    Q.burst++;
    Q.lastKey = now;
  }
  if (k === 'Enter') {
    e.preventDefault();
    if (Q.burst >= 6 && now - Q.lastKey < 120) {
      Q.expr = Q.before;
      Q.burst = 0;
      renderQty();
      toast('Code-barres lu : enregistrez d\'abord la quantité de cet article', 'bad');
      return;
    }
    $('f-qty').requestSubmit();
    return;
  }
  if (k === 'Escape') { e.preventDefault(); closeSheet(); return; }
  if (/^\d$/.test(k) || k === ',' || OPS.includes(k) || k === 'back' || k === 'clear' || k === '+') {
    e.preventDefault();
    padKey(k);
  }
}

/** Every delete of an entry is confirmed first (tap or swipe). Resolves true once deleted. */
async function askRemove(c) {
  const label = `${qtyText(c.qty)} × ${c.designation || c.barcode}\n${c.areaName} · ${fmtTime(c.countedAt)}`;
  if (!(await confirmBox(`Supprimer cette saisie ?\n${label}`, 'Supprimer'))) return false;
  setTimeout(() => removeWithUndo(c), 250);
  return true;
}

/** Delete with an « Annuler » that puts the entry back (as a new entry, in case the delete was already sent). */
async function removeWithUndo(c) {
  await deleteCount(c);
  toast('Saisie supprimée', '', {
    label: 'Annuler',
    fn: async () => {
      const copy = { ...c, uid: uid(), st: 'p' };
      await idb.put('counts', copy);
      S.recent.push(copy);
      S.recent.sort((a, b) => (a.countedAt < b.countedAt ? 1 : -1));
      addTotal(copy, 1);
      justSaved = copy.uid;
      renderRecent();
      scheduleSync(300);
      toast('Saisie restaurée', 'good');
    },
  });
}

/** Swipe an entry to the left to delete it. Vertical scrolling stays native (touch-action: pan-y). */
let suppressClick = false;
function bindSwipe() {
  const list = $('recent');
  let st = null;
  list.addEventListener('pointerdown', (e) => {
    const item = e.target.closest('.swipe .item');
    if (!item || (e.pointerType === 'mouse' && e.button !== 0)) return;
    st = { item, x: e.clientX, y: e.clientY, dx: 0, active: false, id: e.pointerId };
  });
  list.addEventListener('pointermove', (e) => {
    if (!st || e.pointerId !== st.id) return;
    const dx = e.clientX - st.x;
    const dy = e.clientY - st.y;
    if (!st.active) {
      if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) { st = null; return; }
      if (dx > -12 || Math.abs(dx) < Math.abs(dy)) return;
      st.active = true;
      try { st.item.setPointerCapture(e.pointerId); } catch {}
      st.item.style.transition = 'none';
      st.item.closest('.swipe').classList.add('drag');
    }
    st.dx = Math.min(0, dx);
    st.item.style.transform = `translateX(${st.dx}px)`;
  });
  const end = () => {
    if (!st) return;
    const s = st;
    st = null;
    if (!s.active) return;
    suppressClick = true;
    setTimeout(() => (suppressClick = false), 80);
    s.item.style.transition = '';
    const wrap = s.item.closest('.swipe');
    if (s.dx < -Math.min(110, s.item.offsetWidth * 0.33)) {
      // Past the threshold: hold the card open on the red background and ask before deleting.
      s.item.style.transform = 'translateX(-40%)';
      try { navigator.vibrate && navigator.vibrate(15); } catch {}
      const c = S.recent[Number(wrap.dataset.i)];
      if (c) askRemove(c).then((ok) => {
        if (ok) { s.item.style.transform = 'translateX(-105%)'; setTimeout(() => wrap.classList.add('leaving'), 120); }
        else { s.item.style.transform = ''; setTimeout(() => wrap.classList.remove('drag'), 220); }
      });
    } else {
      s.item.style.transform = '';
      setTimeout(() => wrap.classList.remove('drag'), 220);
    }
  };
  list.addEventListener('pointerup', end);
  list.addEventListener('pointercancel', end);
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
          $('scan-shoot').classList.remove('armed');
          $('scan-msg').textContent = 'Aucun code dans le cadre';
        }
      }
    }
  } catch {}
  ticking = false;
  if (scan.running && !scan.paused) setTimeout(tick, scan.native ? 120 : 200);
}

/** Manual mode: show which product is in the frame, so the worker knows what the button will count. */
function setSeen(code) {
  const now = Date.now();
  if (code) scan.seenAt = now;
  if (code === scan.seen) return;
  scan.seen = code;
  $('s-scan').querySelector('.frame').classList.toggle('seen', !!code);
  $('scan-shoot').classList.toggle('ready', !!code);
  if (scan.auto || scan.armedUntil > now) return;
  if (!code) {
    $('scan-preview').hidden = true;
    $('scan-msg').textContent = 'Placez le code-barres dans le cadre, puis appuyez';
    return;
  }
  const p = findByBarcode(code);
  $('sp-ico').classList.toggle('unk', !p);
  $('sp-ico').innerHTML = icon(p ? 'check' : 'alert');
  $('sp-name').textContent = p ? p[2] || p[1] : 'Code-barres inconnu';
  $('sp-meta').textContent = p ? `${p[1]} · ${code}` : code;
  $('scan-preview').hidden = false;
  $('scan-msg').textContent = 'Appuyez pour compter';
}

/** The shutter button: count the code in the frame now, or the next one found within 2 s. */
function shoot() {
  if (!scan.running || scan.paused) return;
  if (scan.seen && Date.now() - scan.seenAt <= SEEN_MS) { onScanned(scan.seen, true); return; }
  scan.armedUntil = Date.now() + 2000;
  $('scan-shoot').classList.add('armed');
  $('scan-msg').textContent = 'Recherche du code…';
}

function applyScanMode() {
  $('scan-mode').textContent = scan.auto ? 'AUTO' : 'MANUEL';
  $('scan-mode').classList.toggle('on', scan.auto);
  $('scan-shoot').hidden = scan.auto;
  $('scan-shoot').classList.remove('ready', 'armed');
  $('scan-preview').hidden = true;
  scan.armedUntil = 0;
  scan.seen = '';
  $('s-scan').querySelector('.frame').classList.remove('seen');
  $('scan-msg').textContent = scan.auto ? 'Visez un code-barres : il est lu automatiquement' : 'Placez le code-barres dans le cadre, puis appuyez';
}

function toggleScanMode() {
  scan.auto = !scan.auto;
  LS.set('scanAuto', scan.auto);
  applyScanMode();
  toast(scan.auto ? 'Mode automatique : le code est lu dès qu’il est dans le cadre' : 'Mode manuel : appuyez sur le bouton pour lire le code');
}

function onScanned(raw, manual = false) {
  const code = String(raw).trim();
  if (!code) return;
  const now = Date.now();
  // Auto mode: ignore the same label for a moment after the scanner resumes, so it is not counted twice
  // by accident. A press of the button is deliberate, so it always counts.
  if (!manual && code === scan.last && now - scan.lastAt < 3000) return;
  scan.armedUntil = 0;
  $('scan-shoot').classList.remove('armed', 'ready');
  $('scan-preview').hidden = true;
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
      if (!res.ok) { $('pin-err').textContent = data.error || 'Erreur'; $('pin').select(); feedback(false); return; }
      setToken(data.token);
      $('pin').value = '';
      await Promise.all([refreshAreas(), refreshProducts()]);
      scheduleSync();
      nextScreen();
    } catch {
      $('pin-err').textContent = 'Pas de connexion au serveur';
    }
  });

  const setName = (n) => {
    n = String(n || '').trim().replace(/\s+/g, ' ');
    if (!n) return;
    S.name = n;
    LS.set('name', n);
    LS.set('names', [n, ...LS.get('names', []).filter((x) => x !== n)].slice(0, 8));
    S.area ? show('s-home') : show('s-area');
  };
  $('f-name').addEventListener('submit', (e) => { e.preventDefault(); setName($('name').value); });
  $('name-chips').addEventListener('click', (e) => { const b = e.target.closest('[data-name]'); if (b) setName(b.dataset.name); });
  bindNameLongPress();

  $('area-list').addEventListener('click', (e) => {
    const o = e.target.closest('[data-open]');
    if (o) {
      // a zone with sub-zones: show them
      S.areaPath = Number(o.dataset.open);
      $('area-filter').value = '';
      renderAreas();
      window.scrollTo(0, 0);
      return;
    }
    const b = e.target.closest('[data-id]');
    if (!b) return;
    const a = S.areas.find((x) => x.id === Number(b.dataset.id));
    S.area = { id: a.id, name: a.name };
    LS.set('area', S.area);
    show('s-home');
    toast(`Zone : ${a.name}`, 'good');
  });
  $('area-filter').addEventListener('input', renderAreas);
  $('area-back').addEventListener('click', areaBack);

  // Home
  $('chip-name').addEventListener('click', () => { renderMenu(); openOverlay($('menu')); });
  $('sync').addEventListener('click', () => { scheduleSync(); renderMenu(); openOverlay($('menu')); });
  $('chip-area').addEventListener('click', () => { refreshAreas(); show('s-area'); });
  $('btn-scan').addEventListener('click', openScanner);
  $('sale-off').addEventListener('click', () => { setSaleMode(false); toast('Mode comptage'); });

  $('q').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(renderSearch, 120); $('q-clear').hidden = !$('q').value; });
  $('q').addEventListener('focus', () => $('s-home').classList.add('typing'));
  $('q').addEventListener('blur', () => setTimeout(() => $('s-home').classList.remove('typing'), 150));
  $('q-clear').addEventListener('click', () => { $('q').value = ''; renderSearch(); $('q').focus(); });
  // Enter = exact match (also makes Bluetooth/keyboard barcode scanners work).
  $('q').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const v = $('q').value.trim();
    if (!v) return;
    const p = findByBarcode(v);
    if (p) { feedback(true); $('q').blur(); openSheet(p, /^\d+$/.test(v) ? v : '', false); return; }
    renderSearch();
    const first = search(v);
    if (first.length === 1) { $('q').blur(); openSheet(first[0], '', false); }
  });
  $('results').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    $('q').blur();
    if (b.dataset.unknown) return openSheet(null, b.dataset.unknown, false);
    const i = S.products.rows.findIndex((r) => r[0] === Number(b.dataset.id));
    if (i !== -1) openSheet(S.products.rows[i], '', false);
  });
  $('recent').addEventListener('click', async (e) => {
    if (suppressClick) return;
    const w = e.target.closest('[data-i]');
    if (!w) return;
    const c = S.recent[Number(w.dataset.i)];
    if (!c) return;
    askRemove(c);
  });
  bindSwipe();

  // Quantity sheet
  $('f-qty').addEventListener('submit', submitSheet);
  $('q-cancel').addEventListener('click', closeSheet);
  $('q-mode').addEventListener('click', (e) => {
    const b = e.target.closest('[data-mode]');
    if (!b) return;
    setSaleMode(b.dataset.mode === 'sale');
    try { navigator.vibrate && navigator.vibrate(10); } catch {}
  });
  $('pad').addEventListener('click', (e) => {
    const b = e.target.closest('[data-k]');
    if (!b) return;
    if (b.dataset.k === 'back' && padHold.fired) { padHold.fired = false; return; } // long press already cleared
    padKey(b.dataset.k);
  });
  // Long press on ⌫ clears the whole quantity.
  const padHold = { t: 0, fired: false };
  const back = document.querySelector('#pad [data-k="back"]');
  back.addEventListener('pointerdown', () => {
    padHold.fired = false;
    back.classList.add('hold');
    padHold.t = setTimeout(() => { padHold.fired = true; padKey('clear'); try { navigator.vibrate && navigator.vibrate(30); } catch {} }, 500);
  });
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) back.addEventListener(ev, () => { clearTimeout(padHold.t); back.classList.remove('hold'); });
  $('q-clear-val').addEventListener('click', () => padKey('clear'));
  $('f-qty').addEventListener('click', (e) => { const b = e.target.closest('[data-step]'); if (b) stepQty(Number(b.dataset.step)); });
  $('sheet').addEventListener('click', (e) => { if (e.target === $('sheet')) closeSheet(); });
  document.addEventListener('keydown', onPadKey);

  // Menu
  $('menu').addEventListener('click', (e) => { if (e.target === $('menu')) closeOverlay($('menu')); });
  $('mn-zone-btn').addEventListener('click', () => { closeOverlay($('menu')); refreshAreas(); show('s-area'); });
  $('mn-name-btn').addEventListener('click', () => { closeOverlay($('menu')); show('s-name'); });
  $('mn-theme').addEventListener('click', () => {
    const order = ['auto', 'light', 'dark'];
    LS.set('theme', order[(order.indexOf(LS.get('theme', 'auto')) + 1) % order.length]);
    applyTheme();
  });
  $('mn-sync').addEventListener('click', async () => {
    $('mn-sync-val').textContent = 'Envoi…';
    const ok = await flushAll().catch(() => false);
    renderMenu();
    toast(ok ? 'Tout est envoyé' : 'Pas de connexion au serveur', ok ? 'good' : 'bad');
  });
  $('btn-end').addEventListener('click', () => { closeOverlay($('menu')); endSession(); });
  $('toast-act').addEventListener('click', () => {
    const a = toastAction;
    $('toast').hidden = true;
    toastAction = null;
    if (a) a.fn();
  });

  // Scanner
  $('scan-close').addEventListener('click', () => { stopScanner(); show('s-home'); });
  $('scan-torch').addEventListener('click', toggleTorch);
  $('scan-mode').addEventListener('click', toggleScanMode);
  $('scan-shoot').addEventListener('click', shoot);
  $('scan-search').addEventListener('click', () => { stopScanner(); show('s-home'); $('q').focus(); });

  // Android back button: close sheet / scanner instead of leaving the app.
  history.pushState(null, '', location.href);
  window.addEventListener('popstate', () => {
    history.pushState(null, '', location.href);
    if (isOpen($('confirm'))) $('confirm-no').click();
    else if (isOpen($('sheet'))) closeSheet();
    else if (isOpen($('menu'))) closeOverlay($('menu'));
    else if (!$('s-scan').hidden) { stopScanner(); show('s-home'); }
    else if (!$('s-area').hidden && (S.area || S.areaPath)) areaBack();
    else if (!$('results').hidden) { $('q').value = ''; renderSearch(); }
  });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', updateThemeColor);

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
  applyTheme();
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
