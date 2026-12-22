/* Inventar admin (desktop). Grids are Tabulator (MIT). */
'use strict';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (v) => (v === null || v === undefined || v === '' ? '' : Number(v).toLocaleString('fr-FR', { maximumFractionDigits: 3 }));
const money = (v) => (v === null || v === undefined || v === '' ? '' : Number(v).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
/** Unit prices: always 3 decimals. */
const price3 = (v) => (v === null || v === undefined || v === '' ? '' : Number(v).toLocaleString('fr-FR', { minimumFractionDigits: 3, maximumFractionDigits: 3 }));
const icon = (name) => `<svg><use href="#i-${name}"/></svg>`;
// A stable colour per counter name, for the little avatars.
const GREYS = ['#2f343b', '#4a515b', '#5f6670', '#3b4047', '#6b727c'];
/** Initials disc in a neutral grey (picked from the name, so one person keeps one shade); avatar() adds the name. */
function avDot(name) {
  const n = String(name || '?');
  let h = 0;
  for (const ch of n) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const ini = n.trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
  return `<span class="av" title="${esc(n)}" style="background:${GREYS[h % GREYS.length]}">${esc(ini)}</span>`;
}
function avatar(name) {
  return `<span class="who">${avDot(name)}${esc(String(name || '?'))}</span>`;
}
/** "à l'instant", "il y a 5 min", "il y a 2 h", else the date. */
function rel(v) {
  if (!v) return '';
  const m = Math.round((Date.now() - new Date(v).getTime()) / 60000);
  if (m < 1) return 'à l\'instant';
  if (m < 60) return `il y a ${m} min`;
  if (m < 24 * 60) return `il y a ${Math.round(m / 60)} h`;
  return dtShort(v);
}
const dt = (v) => (v ? new Date(v).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' }) : '');
function dtShort(v) { return v ? new Date(v).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''; }
const parseNum = (v) => {
  let s = String(v ?? '').trim().replace(/\s/g, '');
  if (s === '') return NaN;
  if (s.includes(',') && s.includes('.')) s = s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else s = s.replace(',', '.');
  return Number(s);
};
/** French plural: singular for 0 and 1. */
const pl = (n, one, many) => (Math.abs(n) > 1 ? many : one);
const norm = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

// Search words, same rules as the phone: plain word = contained anywhere; "*" = wildcard,
// e.g. "r*du*" = a word starting with r followed by du. Fields are joined with SEP so "*" stays inside one field.
const SEP = '\u0001';
const escRe = (s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
function searchTests(value) {
  return norm(value).trim().split(/\s+/).filter((w) => w.replace(/\*/g, '')).map((w) => {
    if (!w.includes('*')) return (h) => h.includes(w);
    const re = new RegExp((w[0] === '*' ? '' : '(?:^|[^a-z0-9])') + w.split('*').filter(Boolean).map(escRe).join('[^\u0001]*'));
    return (h) => re.test(h);
  });
}

let toastTimer;
function toast(msg, kind = '') {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast ' + kind;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), Math.max(kind === 'bad' ? 5000 : 2500, String(msg).length * 55)); // long messages stay longer
}

/**
 * signal: cancels the request (AbortController). etag: the version the caller already has; the answer is then
 * { notModified: true } when the server has nothing newer. full: resolve with { data, etag } instead of data.
 */
async function api(path, { method, json, body, headers, signal, etag, full } = {}) {
  const opts = { method: method || (json !== undefined || body ? 'POST' : 'GET'), headers: { ...headers }, credentials: 'same-origin', signal };
  if (json !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(json);
  } else if (body) opts.body = body;
  // the browser's own cache stays out of it, so a 304 reaches this code
  if (etag) { opts.headers['If-None-Match'] = etag; opts.cache = 'no-store'; }
  const res = await fetch(path, opts);
  if (res.status === 304 && etag) return { notModified: true, etag };
  if (res.status === 401 && path !== '/api/admin/login') {
    showLogin();
    throw new Error('Session expirée : veuillez vous reconnecter');
  }
  const data = (res.headers.get('content-type') || '').includes('json') ? await res.json() : null;
  if (!res.ok) throw Object.assign(new Error((data && data.error) || res.statusText), { data });
  return full ? { data, etag: res.headers.get('ETag') } : data;
}

const fail = (e) => toast(e.message || String(e), 'bad');

/**
 * Styled replacement for confirm(): resolves true when confirmed.
 * typed: a word the user must type to confirm (destructive actions); danger: red button (default).
 */
function ask(text, okLabel = 'Confirmer', title = 'Confirmer', { typed = '', danger = true } = {}) {
  return new Promise((resolve) => {
    const d = $('d-confirm');
    const inp = $('cf-input');
    $('cf-title').textContent = title;
    $('cf-text').textContent = text;
    $('cf-ok').textContent = okLabel;
    $('cf-ok').className = 'btn ' + (danger ? 'danger' : 'primary');
    $('cf-icon').className = 'k-ico' + (danger ? ' warn' : '');
    inp.hidden = !typed;
    inp.value = '';
    inp.placeholder = typed ? `Tapez ${typed} pour confirmer` : '';
    // In the input, Enter confirms (elsewhere the first button, Annuler, is the default).
    inp.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); d.close('ok'); } };
    d.returnValue = '';
    d.onclose = () => {
      const ok = d.returnValue === 'ok';
      if (ok && typed && inp.value.trim().toUpperCase() !== typed) {
        toast(`Tapez ${typed} pour confirmer`, 'bad');
        return resolve(false);
      }
      resolve(ok);
    };
    d.showModal();
    if (typed) inp.focus();
  });
}

/** Selection tick box (Tabulator's own one replaces the selection in "click" mode instead of adding to it). */
let lastTick = null;
function tickBox(cell) {
  const row = cell.getRow();
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.setAttribute('aria-label', 'Sélectionner la ligne');
  box.checked = row.isSelected();
  box.addEventListener('click', (e) => {
    e.stopPropagation();
    const table = row.getTable();
    // Rows in the order shown (sorted, grouped), without group headers or totals.
    const rows = table.getRows('display').filter((r) => typeof r.getIndex === 'function' && r.getData().id != null);
    const from = lastTick === null ? -1 : rows.findIndex((r) => r.getIndex() === lastTick);
    const to = rows.findIndex((r) => r.getIndex() === row.getIndex());
    if (e.shiftKey && from >= 0 && to >= 0) table.selectRow(rows.slice(Math.min(from, to), Math.max(from, to) + 1));
    else row.toggleSelect();
    lastTick = row.getIndex();
    box.checked = row.isSelected();
  });
  return box;
}

/** Keep a row's tick box in step with its selection (Maj+tick, header box, Échap…). */
const syncTick = (row) => { const box = row.getElement().querySelector('.sel-col input'); if (box) box.checked = row.isSelected(); };

/** Code fournisseur, read-only (edited in Articles). */
const supplierCol = () => ({ title: 'Code fournisseur', field: 'supplier_code', width: 150, headerTooltip: 'Référence de l\'article chez le fournisseur (modifiable dans Articles)', formatter: (c) => `<span class="code">${esc(c.getValue() || '')}</span>`, headerFilter: 'input' });

// ------------------------------------------------------- column chooser
// Hidden/visible columns and their order are remembered per table (and per summary view) in this browser.
// Columns move by dragging their header, or in the « Colonnes » menu.
const DEFAULT_HIDDEN = { counts: ['received_at', 'device'], products: ['updated_at'], inventory: ['barcode'] };
// Default order where it differs from the definitions: in Comptages, what was counted comes first.
const DEFAULT_ORDER = {
  counts: ['id', 'code', 'designation', 'qty', 'area', 'counter', 'counted_at', '_barcode', 'supplier_code', 'price', '_value', 'note', 'received_at', 'device'],
};
const BASE_ORDER = {}; // key -> fields in the default order, used by « Réinitialiser »
function colOrder(key) {
  try { return JSON.parse(localStorage.getItem('inventar.order.' + key) || 'null'); } catch { return null; }
}
/** Put the columns with a field in the wanted order; columns without one (tick box, buttons) keep their place.
 *  Fields missing from the wanted list (new columns) stay after the column they follow by default. */
function orderColumns(columns, wanted) {
  const slots = columns.filter((c) => c.field);
  const byField = new Map(slots.map((c) => [c.field, c]));
  const order = (wanted || []).filter((f) => byField.has(f));
  slots.forEach((c, i) => {
    if (order.includes(c.field)) return;
    const prev = i ? order.indexOf(slots[i - 1].field) : -1;
    order.splice(prev + 1, 0, c.field);
  });
  let k = 0;
  return columns.map((c) => (c.field ? byField.get(order[k++]) : c));
}
const colKey = (name) => (name === 'summary' ? 'summary.' + $('s-by').value : name);
function colPrefs(key) {
  try { return JSON.parse(localStorage.getItem('inventar.cols.' + key) || '{}'); } catch { return {}; }
}
/** Column definitions with the saved order and visibility applied. */
function withVisibility(key, columns) {
  const prefs = colPrefs(key);
  const hidden = new Set(DEFAULT_HIDDEN[key] || []);
  columns = orderColumns(columns, DEFAULT_ORDER[key]);
  BASE_ORDER[key] = columns.filter((c) => c.field).map((c) => c.field);
  columns = orderColumns(columns, colOrder(key));
  return columns.map((c) => {
    if (!c.field) return c;
    const vis = c.field in prefs ? prefs[c.field] : !hidden.has(c.field);
    return vis ? c : { ...c, visible: false };
  });
}
function choosable(t) {
  return t.getColumns().filter((c) => c.getField() && c.getDefinition().title);
}
function markColsButton(name) {
  const t = tables[name];
  const btn = document.querySelector(`[data-cols="${name}"]`);
  if (!t || !btn) return;
  const key = colKey(name);
  const hidden = new Set(DEFAULT_HIDDEN[key] || []);
  const moved = !!colOrder(key);
  btn.classList.toggle('on', moved || choosable(t).some((c) => c.isVisible() === hidden.has(c.getField())));
}
/** Remember the column order after a move (header drag or the menu). */
function saveOrder(name) {
  const t = tables[name];
  if (!t) return;
  const key = colKey(name);
  const order = t.getColumns().map((c) => c.getField()).filter(Boolean);
  if (order.join() === (BASE_ORDER[key] || []).join()) localStorage.removeItem('inventar.order.' + key);
  else localStorage.setItem('inventar.order.' + key, JSON.stringify(order));
  markColsButton(name);
  if (popBtn && popBtn.dataset.cols === name) renderColList?.();
}
/** Save the order when the user drags a column header. */
function watchMoves(name, t) {
  t.on('columnMoved', () => saveOrder(name));
}
let renderColList = null;
let popBtn = null;
function closeColumns() {
  $('colpop').hidden = true;
  popBtn = null;
}
function openColumns(btn) {
  if (popBtn === btn) return closeColumns();
  const name = btn.dataset.cols;
  const t = tables[name];
  if (!t) return;
  popBtn = btn;
  const render = () => {
    $('cp-list').innerHTML = choosable(t)
      .map((c) => `<label draggable="true" data-col="${esc(c.getField())}"><input type="checkbox" data-field="${esc(c.getField())}" ${c.isVisible() ? 'checked' : ''}><span class="grow">${esc(c.getDefinition().title)}</span><span class="grip" title="Glisser pour déplacer">${icon('grip')}</span></label>`)
      .join('');
  };
  renderColList = render;
  render();
  // Drag a line of the menu to move the column.
  let dragField = null;
  const list = $('cp-list');
  list.ondragstart = (e) => {
    const l = e.target.closest('[data-col]');
    if (!l) return;
    dragField = l.dataset.col;
    l.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', dragField);
  };
  list.ondragover = (e) => {
    const l = e.target.closest('[data-col]');
    if (!dragField || !l) return;
    e.preventDefault();
    const after = e.clientY > l.getBoundingClientRect().top + l.offsetHeight / 2;
    list.querySelectorAll('.drop-before, .drop-after').forEach((x) => x.classList.remove('drop-before', 'drop-after'));
    if (l.dataset.col !== dragField) l.classList.add(after ? 'drop-after' : 'drop-before');
  };
  list.ondrop = (e) => {
    const l = e.target.closest('[data-col]');
    e.preventDefault();
    if (!dragField || !l || l.dataset.col === dragField) return;
    const after = e.clientY > l.getBoundingClientRect().top + l.offsetHeight / 2;
    t.moveColumn(dragField, l.dataset.col, after); // fires columnMoved -> saved, list re-rendered
    saveOrder(name);
  };
  list.ondragend = () => {
    dragField = null;
    list.querySelectorAll('.dragging, .drop-before, .drop-after').forEach((x) => x.classList.remove('dragging', 'drop-before', 'drop-after'));
  };
  const save = () => {
    const prefs = {};
    for (const c of choosable(t)) prefs[c.getField()] = c.isVisible();
    localStorage.setItem('inventar.cols.' + colKey(name), JSON.stringify(prefs));
    t.redraw(true);
    markColsButton(name);
  };
  $('cp-list').onchange = (e) => {
    const box = e.target;
    const col = t.getColumn(box.dataset.field);
    if (!col) return;
    if (!box.checked && choosable(t).filter((c) => c.isVisible()).length <= 1) { box.checked = true; return; }
    box.checked ? col.show() : col.hide();
    save();
  };
  $('cp-reset').onclick = () => {
    localStorage.removeItem('inventar.cols.' + colKey(name));
    localStorage.removeItem('inventar.order.' + colKey(name));
    const hidden = new Set(DEFAULT_HIDDEN[colKey(name)] || []);
    for (const c of choosable(t)) (hidden.has(c.getField()) ? c.hide() : c.show());
    // Default order: move each column after the one before it.
    const base = BASE_ORDER[colKey(name)] || [];
    base.forEach((f, i) => { if (i && t.getColumn(f) && t.getColumn(base[i - 1])) t.moveColumn(f, base[i - 1], true); });
    localStorage.removeItem('inventar.order.' + colKey(name));
    t.redraw(true);
    markColsButton(name);
    render();
  };
  const pop = $('colpop');
  pop.hidden = false;
  const r = btn.getBoundingClientRect();
  pop.style.top = `${r.bottom + 6}px`;
  pop.style.left = `${Math.max(8, Math.min(innerWidth - pop.offsetWidth - 8, r.right - pop.offsetWidth))}px`;
}

// --------------------------------------------------- numeric header filter
// "5" equals, ">0", "<=10", "<>0", "2..8" range. Commas or dots for decimals.
function numMatch(term, value) {
  const s = String(term ?? '').replace(/\s/g, '');
  if (!s) return true;
  if (value === null || value === undefined || value === '') return false;
  const v = Number(value);
  const range = s.split('..');
  if (range.length === 2) {
    const lo = range[0] === '' ? -Infinity : parseNum(range[0]);
    const hi = range[1] === '' ? Infinity : parseNum(range[1]);
    return v >= lo && v <= hi;
  }
  const m = s.match(/^(<=|>=|<>|!=|<|>|=)?(.+)$/);
  const n = parseNum(m[2]);
  if (!Number.isFinite(n)) return true;
  switch (m[1]) {
    case '<': return v < n;
    case '>': return v > n;
    case '<=': return v <= n;
    case '>=': return v >= n;
    case '<>': case '!=': return v !== n;
    default: return v === n;
  }
}
const NUM_FILTER = { headerFilter: 'input', headerFilterFunc: numMatch, headerFilterPlaceholder: '>0 · 1..9' };

/** Animated number: counts from the value shown to the new one. */
function tween(el, to, fmt = num) {
  const from = Number(el.dataset.v || 0);
  el.dataset.v = to;
  if (from === to || matchMedia('(prefers-reduced-motion: reduce)').matches) { el.textContent = fmt(to); return; }
  const t0 = performance.now();
  const step = (t) => {
    const k = Math.min(1, (t - t0) / 700);
    const e = 1 - Math.pow(1 - k, 3);
    el.textContent = fmt(from + (to - from) * e);
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function spinOnce(btn) {
  btn.classList.remove('spin');
  void btn.offsetWidth;
  btn.classList.add('spin');
}

// ------------------------------------------------------------------- state
const S = { areas: [], products: [], counts: [], tab: 'counts', editing: false, loaded: {}, sumMode: 'counted', sumBy: '', prodStatus: 'all', zoneView: 'board', insp: null };
const tables = {};
const building = {};

// Tabulator builds asynchronously: resolve once it can accept data.
function makeTable(selector, opts) {
  return new Promise((resolve) => {
    const t = new Tabulator(selector, opts);
    t.on('tableBuilt', () => resolve(t));
  });
}
function ensureTable(name, build) {
  if (!building[name]) building[name] = build().then((t) => (tables[name] = t));
  return building[name];
}

// ----------------------------------------------------------------- loading
// The lists (Comptages, Contrôle, Inventaire, Articles) load through load():
// - the last request wins: a new one cancels the one before, and a late answer is ignored;
// - a list the table does not show yet (first load, other filter from the server) covers the table until it
//   arrives; a refresh of the list shown keeps it readable, with a thin bar;
// - while a list loads, the actions that change its rows wait (data-lock buttons, blocked(), cell editing);
// - a slow load says so, a failed one says the list is not up to date and offers to retry;
// - the toolbar shows when the list was last checked; a list the server reports unchanged (304) is not redrawn.
const LOAD_SHOW_MS = 200; // shorter loads show nothing, so nothing flickers
const LOAD_SLOW_MS = 8000; // then « Connexion lente »
const LOAD_TIMEOUT_MS = 60000; // then give up, with « Réessayer »
const VIEWS = {
  counts: { grid: 'grid-counts', stamp: 'c-fresh' },
  summary: { grid: 'grid-summary', stamp: 's-fresh' },
  inventory: { grid: 'grid-inventory', stamp: 'v-fresh', also: ['inv-head'] }, // its figures belong to the inventory loading
  products: { grid: 'grid-products', stamp: 'p-fresh' },
};
const LOADS = {};

function loadState(name) {
  return (LOADS[name] ||= { name, seq: 0, ctrl: null, cache: null, busy: false, cover: false, shown: false, slow: false, error: null, at: 0, retry: null, timers: [] });
}
const isBusy = (name) => !!LOADS[name]?.busy;

/** True, with a message, while a list that an action works on is being reloaded. */
function blocked(...names) {
  if (!names.some(isBusy)) return false;
  toast('Mise à jour de la liste en cours : réessayez dans un instant');
  return true;
}
// buttons marked data-lock="counts" (several names: space-separated) wait for that list
document.addEventListener('click', (e) => {
  const b = e.target.closest?.('[data-lock]');
  if (b && blocked(...b.dataset.lock.split(' '))) { e.preventDefault(); e.stopImmediatePropagation(); }
}, true);

const hhmm = (t) => new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

/**
 * Load url for the view name and draw it with apply(data, { changed }); changed is false when the server reports
 * that the list already drawn is still current. Resolves true once the view shows the answer, false when a newer
 * request replaced this one or it failed (quiet: no message, for the auto-refresh).
 */
async function load(name, url, apply, { quiet = false } = {}) {
  const L = loadState(name);
  L.ctrl?.abort();
  L.timers.forEach(clearTimeout);
  const ctrl = (L.ctrl = new AbortController());
  const seq = ++L.seq;
  const same = !!L.cache && L.cache.url === url;
  // a table already covered by a failed load stays covered while it retries
  Object.assign(L, { busy: true, cover: !same, shown: !same && !!L.error?.cover, slow: false, error: null, retry: () => load(name, url, apply, { quiet }) });
  paint(L);
  let timedOut = false;
  L.timers = [
    setTimeout(() => { if (seq === L.seq) { L.shown = true; paint(L); } }, LOAD_SHOW_MS),
    setTimeout(() => { if (seq === L.seq) { L.slow = true; paint(L); } }, LOAD_SLOW_MS),
    setTimeout(() => { timedOut = true; ctrl.abort(); }, LOAD_TIMEOUT_MS),
  ];
  try {
    let res;
    try {
      res = await api(url, { signal: ctrl.signal, etag: same ? L.cache.etag : null, full: true });
    } catch (e) {
      if (e.name === 'AbortError') throw new Error(timedOut ? 'Connexion trop lente' : 'Annulé');
      if (e instanceof TypeError) throw new Error('Serveur injoignable : vérifiez la connexion');
      throw e;
    }
    if (seq !== L.seq) return false;
    const changed = !res.notModified;
    await apply(changed ? res.data : L.cache.data, { changed });
    if (seq !== L.seq) return false;
    if (changed) L.cache = { url, etag: res.etag, data: res.data };
    L.at = Date.now();
    return true;
  } catch (e) {
    if (seq !== L.seq) return false; // a newer request replaced it
    L.error = { cover: L.cover, msg: e.message || String(e) };
    if (!quiet) toast(`Liste non mise à jour : ${L.error.msg}`, 'bad');
    return false;
  } finally {
    if (seq === L.seq) {
      L.timers.forEach(clearTimeout);
      L.ctrl = null;
      L.busy = false;
      paint(L);
    }
  }
}

/** Draw the loading state of a view: cover or bar on its table, locked actions, « À jour à … » in its toolbar. */
function paint(L) {
  const v = VIEWS[L.name];
  if (!v) return;
  const card = $(v.grid)?.closest('.grid-card');
  const covered = (L.busy && L.cover && L.shown) || !!L.error?.cover;
  for (const id of v.also || []) $(id)?.classList.toggle('is-stale', covered);
  if (card) {
    let veil = card.querySelector(':scope > .veil');
    if (covered && !veil) {
      veil = document.createElement('div');
      veil.className = 'veil';
      veil.addEventListener('click', (e) => { if (e.target.closest('[data-retry]')) L.retry?.(); });
      card.appendChild(veil);
    }
    if (veil) {
      veil.hidden = !covered;
      veil.classList.toggle('first', !L.cache); // nothing loaded yet: hide the empty table entirely
      if (covered) {
        veil.innerHTML = L.error
          ? `<div class="veil-box bad">${icon('alert')}<b>La liste n'a pas pu être chargée</b><span>${esc(L.error.msg)}</span>` +
            `<button type="button" class="btn small-btn" data-retry>${icon('refresh')}Réessayer</button></div>`
          : `<div class="veil-box"><i class="spinner"></i><b>${L.slow ? 'Connexion lente, chargement en cours…' : 'Chargement…'}</b></div>`;
      }
    }
    card.classList.toggle('refreshing', L.busy && !L.cover && L.shown);
  }
  // shown as locked only after LOAD_SHOW_MS, so a quick refresh does not flash the buttons (the lock holds anyway)
  document.querySelectorAll(`[data-lock~="${L.name}"]`).forEach((b) => b.classList.toggle('locked', L.busy && L.shown));
  const st = $(v.stamp);
  if (!st) return;
  st.hidden = !(L.busy || L.at || L.error);
  st.classList.toggle('bad', !!L.error && !L.busy);
  st.classList.toggle('slow', L.busy && L.slow);
  if (L.busy && (L.shown || !L.at)) {
    st.innerHTML = `<i class="spinner"></i>${L.slow ? 'Connexion lente…' : 'Mise à jour…'}`;
    st.title = 'Chargement de la liste en cours';
  } else if (L.error) {
    st.innerHTML = `${icon('alert')}Pas à jour${L.at ? ' · ' + hhmm(L.at) : ''} · Réessayer`;
    st.title = `${L.error.msg}. Cliquer pour réessayer`;
  } else if (L.at) {
    st.innerHTML = `${icon('check')}À jour · ${hhmm(L.at)}`;
    st.title = `Liste vérifiée à ${new Date(L.at).toLocaleTimeString('fr-FR')}. Cliquer pour actualiser`;
  }
}

/** Search text of a row, normalized once and again only when its fields change. */
function hay(r, parts) {
  const raw = parts.join(SEP);
  if (r._hr !== raw) { r._hr = raw; r._h = norm(raw); }
  return r._h;
}

// --------------------------------------------------------------- auth/nav
function showLogin() {
  $('app').hidden = true;
  $('login').hidden = false;
  $('password').focus();
}

async function start() {
  $('login').hidden = true;
  $('app').hidden = false;
  $('app-url').href = $('app-url').textContent = location.origin + '/';
  $('today').textContent = new Date().toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
  await loadAreas();
  await ensureTable('counts', buildCountsTable);
  await loadCounts();
  loadStats();
}

const TITLES = { counts: 'Comptages', summary: 'Contrôle', inventory: 'Inventaire', products: 'Articles', areas: 'Zones', settings: 'Paramètres' };

function switchTab(tab) {
  S.tab = tab;
  $('page-title').textContent = TITLES[tab];
  $('kpis').hidden = !(tab === 'counts' || tab === 'summary');
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.tab').forEach((s) => (s.hidden = s.id !== 'tab-' + tab));
  if (tab === 'counts') { tables.counts && tables.counts.redraw(); loadCounts(true); }
  if (tab === 'summary') loadSummary();
  if (tab === 'inventory') { tables.inventory && tables.inventory.redraw(); loadInventory(); }
  if (tab === 'products') loadProducts();
  if (tab === 'areas') { loadAreas(); if (S.zoneView === 'board') loadZoneBoard(); if (S.zoneView === 'map') zmShow(); }
  loadStats();
}

async function loadStats() {
  try {
    const s = await api('/api/admin/stats');
    const cover = s.products ? Math.min(100, (s.counted_products / s.products) * 100) : 0;
    tween($('k-cover'), cover, (v) => (v < 10 && v > 0 ? v.toLocaleString('fr-FR', { maximumFractionDigits: 1 }) : Math.round(v)));
    $('k-ring').style.strokeDashoffset = String(113.1 * (1 - cover / 100));
    $('k-cover-sub').textContent = `${num(s.counted_products)} / ${num(s.products)} articles`;
    tween($('k-counts'), s.counts);
    tween($('k-value'), s.value || 0, money);
    tween($('k-counters'), s.counters);
    $('k-areas').textContent = `${num(s.areas)} ${pl(s.areas, 'zone', 'zones')}`;
    tween($('k-unknown'), s.unknown);
    $('k-alert').classList.toggle('hot', s.unknown > 0);
    // "Live" when a phone sent something in the last 10 minutes.
    const recent = s.last_sync && Date.now() - new Date(s.last_sync).getTime() < 10 * 60 * 1000;
    $('stats').classList.toggle('idle', !recent);
    $('stats').querySelector('span').textContent = s.last_sync ? 'Synchro ' + rel(s.last_sync) : 'Aucune synchro';
    $('stats').title = s.last_sync ? 'Dernière synchronisation d\'un téléphone : ' + dt(s.last_sync) : '';
  } catch {}
}

/** Entries per hour over the last 12 hours, from the loaded counts. */
function renderSpark() {
  const now = Date.now();
  const bins = new Array(12).fill(0);
  for (const r of S.counts) {
    if (r.deleted_at) continue;
    const h = Math.floor((now - new Date(r.counted_at).getTime()) / 3.6e6);
    if (h >= 0 && h < 12) bins[11 - h]++;
  }
  const max = Math.max(1, ...bins);
  $('k-spark').innerHTML = bins.map((b, i) => `<i class="${i === 11 ? 'now' : ''}" style="height:${Math.max(8, (b / max) * 100)}%" title="${b}"></i>`).join('');
  const groups = new Set(S.counts.filter((r) => !r.deleted_at && r._dup > 1 && r.product_id).map((r) => productKey(r) + '|' + r.area_id)).size;
  $('k-dups').textContent = groups ? `${groups} ${pl(groups, 'doublon', 'doublons')}` : '';
}

// ------------------------------------------------------------------ counts
const productKey = (r) => (r.product_id ? 'p' + r.product_id : 'b' + r.scanned);
const groupKeys = {
  product: (r) => (r.product_id ? `${r.code} — ${r.designation || ''}` : `Code-barres inconnu ${r.scanned}`),
  area: (r) => r.area || '(sans zone)',
  counter: (r) => r.counter,
};

// Negative quantities are sales recorded while the shop stays open. They are not duplicates of a count;
// a sale recorded before the product was first counted is flagged, because the count may already exclude it.
function computeFlags(rows) {
  const dup = new Map();
  const exact = new Map();
  const firstCount = new Map();
  for (const r of rows) {
    if (r.deleted_at || r.qty < 0) continue;
    const pk = productKey(r);
    if (!firstCount.has(pk) || r.counted_at < firstCount.get(pk)) firstCount.set(pk, r.counted_at);
  }
  for (const r of rows) {
    if (r.deleted_at || r.qty < 0) continue;
    const k = productKey(r) + '|' + r.area_id;
    dup.set(k, (dup.get(k) || 0) + 1);
    const e = k + '|' + r.counter + '|' + r.qty;
    exact.set(e, (exact.get(e) || 0) + 1);
  }
  for (const r of rows) {
    const k = productKey(r) + '|' + r.area_id;
    const sale = r.qty < 0;
    r._dup = r.deleted_at || sale ? 0 : dup.get(k) || 0;
    r._exact = r.deleted_at || sale ? false : (exact.get(k + '|' + r.counter + '|' + r.qty) || 0) > 1;
    const first = firstCount.get(productKey(r));
    r._early = sale && !r.deleted_at && (!first || r.counted_at < first);
    r._barcode = r.scanned || r.product_barcode || '';
    r._value = r.price === null || r.price === undefined ? null : r.qty * r.price;
  }
  return rows;
}

function groupHeader(value, count, data) {
  const live = data.filter((r) => !r.deleted_at);
  const sum = live.reduce((s, r) => s + r.qty, 0);
  const dupKeys = new Set(live.filter((r) => r._dup > 1).map((r) => productKey(r) + '|' + r.area_id)).size;
  return `${esc(value)} <span class="muted">(${count} ${pl(count, 'saisie', 'saisies')})</span><span class="gsum">Σ ${num(sum)}</span>` +
    (dupKeys ? `<span class="gdup">⚠ ${dupKeys} ${pl(dupKeys, 'groupe de doublons', 'groupes de doublons')}</span>` : '');
}

async function buildCountsTable() {
  const areaNames = () => S.areas.map((a) => a.name);
  const t = await makeTable('#grid-counts', {
    height: '100%',
    layout: 'fitColumns',
    index: 'id',
    placeholder: 'Aucune saisie de comptage pour l\'instant',
    // no cell edit while the list reloads: the row may be replaced under the editor
    columnDefaults: { headerFilterPlaceholder: 'Filtrer…', editable: () => !isBusy('counts') },
    movableColumns: true,
    selectableRows: true,
    selectableRowsRangeMode: 'click',
    editTriggerEvent: 'dblclick',
    columnCalcs: 'both',
    groupToggleElement: 'header',
    groupHeader,
    initialSort: [{ column: 'counted_at', dir: 'desc' }],
    rowFormatter: (row) => {
      const el = row.getElement();
      if (el.classList.contains('tabulator-calcs')) return; // totals row
      const d = row.getData();
      el.classList.toggle('r-deleted', !!d.deleted_at);
      el.classList.toggle('r-unk', !d.product_id && !d.deleted_at);
      el.classList.toggle('r-exact', !!d._exact && !!d.product_id);
      el.classList.toggle('r-dup', d._dup > 1 && !d._exact && !!d.product_id);
    },
    columns: withVisibility('counts', [
      // Tick boxes for selection, next to click / Maj+click on a row. A tick adds or removes one row (the others stay
      // selected), Maj+tick selects every row from the last tick. The header box selects the filtered rows, or clears.
      {
        formatter: tickBox, titleFormatter: 'rowSelection', titleFormatterParams: { rowRange: 'active' },
        width: 46, minWidth: 46, hozAlign: 'center', headerHozAlign: 'center', headerSort: false, resizable: false, frozen: true, cssClass: 'sel-col',
      },
      {
        // The status (edited / deleted / merged) is shown next to the entry number.
        title: '#', field: 'id', width: 64, sorter: 'number',
        formatter: (c) => {
          const d = c.getData();
          const tag = d.merged_into ? ` <span class="badge del" title="Regroupé dans #${d.merged_into}">→${d.merged_into}</span>`
            : d.deleted_at ? ' <span class="badge del" title="Supprimé">✕</span>'
            : d.edited ? ' <i class="ed" title="Modifié"></i>' : '';
          return `<span class="idn">${d.id}</span>${tag}`;
        },
      },
      { title: 'Date', field: 'counted_at', width: 108, formatter: (c) => dtShort(c.getValue()), tooltip: (e, c) => dt(c.getValue()) },
      { title: 'Compteur', field: 'counter', width: 140, editor: 'input', headerFilter: 'input', cssClass: 'editable', formatter: (c) => avatar(c.getValue()) },
      {
        title: 'Zone', field: 'area', width: 104, headerFilter: 'input', cssClass: 'editable',
        editor: 'list', editorParams: () => ({ values: areaNames(), autocomplete: true, listOnEmpty: true }),
      },
      {
        // Unknown barcode: type a code here (double-click) or use « Créer » to add the product.
        title: 'Code', field: 'code', width: 124, sorter: 'alphanum', editor: 'input', headerFilter: 'input', cssClass: 'editable',
        formatter: (c) => {
          if (c.getValue()) return `<span class="code">${esc(c.getValue())}</span>`;
          const d = c.getData();
          return '<span class="code unk">—</span>' + (d.deleted_at ? '' : `<button class="mk-btn" data-mk data-lock="counts" title="Créer l'article pour ce code-barres">${icon('plus')}Créer</button>`);
        },
        cellClick: (e, cell) => {
          if (!e.target.closest('[data-mk]')) return;
          cell.getRow().deselect();
          createProductFor(cell.getRow().getData(), '');
        },
      },
      {
        // Click the name to open the article's detail panel.
        title: 'Désignation', field: 'designation', minWidth: 150, headerFilter: 'input',
        formatter: (c) => (c.getData().product_id ? `<a class="insp" data-insp title="Détail de l'article">${esc(c.getValue() || c.getData().code)}</a>` : 'Code-barres inconnu'),
        cellClick: (e, cell) => {
          if (!e.target.closest('[data-insp]')) return;
          cell.getRow().deselect();
          openInspector(cell.getRow().getData().product_id);
        },
      },
      { title: 'Code-barres', field: '_barcode', width: 124, headerFilter: 'input', formatter: (c) => `<span class="code">${esc(c.getValue())}</span>` },
      supplierCol(),
      {
        // Quantity, unit and the duplicate count in one cell.
        title: 'Qté', field: 'qty', width: 140, hozAlign: 'right', sorter: 'number', editor: 'input', cssClass: 'editable',
        formatter: (c) => {
          const d = c.getData();
          const v = c.getValue();
          const sale = v < 0
            ? (d._early
              ? '<span class="badge early" title="Vente saisie avant le premier comptage de cet article : le comptage l\'exclut peut-être déjà">vente ⚠</span> '
              : '<span class="badge sale" title="Vente pendant l\'inventaire (quantité négative)">vente</span> ')
            : '';
          return sale + (d._dup > 1 ? `<span class="badge" title="${d._dup} saisies de cet article dans cette zone">×${d._dup}</span> ` : '') +
            `<span class="qty${v < 0 ? ' neg' : ''}">${v < 0 ? '−' + num(-v) : num(v)}</span>${d.unit ? ` <span class="unit">${esc(d.unit)}</span>` : ''}`;
        },
        bottomCalc: (vals, rows) => rows.filter((r) => !r.deleted_at).reduce((s, r) => s + r.qty, 0), bottomCalcFormatter: (c) => `<b>${num(c.getValue())}</b>`,
        ...NUM_FILTER,
      },
      { title: 'Prix', field: 'price', width: 92, hozAlign: 'right', sorter: 'number', formatter: (c) => price3(c.getValue()), ...NUM_FILTER },
      {
        title: 'Valeur', field: '_value', width: 100, hozAlign: 'right', sorter: 'number', formatter: (c) => money(c.getValue()),
        bottomCalc: (vals, rows) => rows.filter((r) => !r.deleted_at).reduce((s, r) => s + (r._value || 0), 0), bottomCalcFormatter: (c) => `<b>${money(c.getValue())}</b>`,
        ...NUM_FILTER,
      },
      { title: 'Note', field: 'note', minWidth: 90, editor: 'input', headerFilter: 'input', cssClass: 'editable' },
      { title: 'Reçu le', field: 'received_at', width: 112, formatter: (c) => dtShort(c.getValue()), tooltip: (e, c) => dt(c.getValue()) },
      { title: 'Appareil', field: 'device', width: 120, headerFilter: 'input' },
    ]),
  });
  t.on('dataFiltered', (filters, rows) => updateCountsInfo(rows.length));
  watchMoves('counts', t);
  t.on('rowSelectionChanged', updateSelection);
  t.on('rowSelected', syncTick);
  t.on('rowDeselected', syncTick);
  t.on('cellEditing', () => (S.editing = true));
  t.on('cellEditCancelled', () => (S.editing = false));
  t.on('cellEdited', async (cell) => {
    S.editing = false;
    const field = cell.getField();
    const row = cell.getRow().getData();
    const v = cell.getValue();
    const body = {};
    if (field === 'qty') {
      const n = parseNum(v);
      if (!Number.isFinite(n)) { cell.restoreOldValue(); return toast('Quantité invalide', 'bad'); }
      body.qty = n;
    } else if (field === 'area') {
      const a = S.areas.find((x) => x.name === v);
      if (!a) { cell.restoreOldValue(); return; }
      body.area_id = a.id;
    } else if (field === 'code') body.product = v;
    else body[field] = v;
    try {
      const updated = await api(`/api/admin/counts/${row.id}`, { method: 'PATCH', json: body });
      Object.assign(row, updated);
      refreshFlags();
      toast('Enregistré', 'good');
    } catch (e) {
      cell.restoreOldValue();
      // A code that matches no product: offer to create it, then link this entry.
      if (field === 'code' && e.data?.unknownProduct && String(v ?? '').trim()) return createProductFor(row, String(v).trim());
      fail(e);
    }
  });
  return t;
}

/**
 * Create a product for a count entry (row) or for the add dialog (row = null).
 * code: what the admin typed; empty when started from the « Créer » button of an unknown barcode.
 * zone: zone name to prefill; by default the zone where the entry was scanned.
 * Resolves with the new product, or null.
 */
async function createProductFor(row, code, zone = row?.area || '') {
  if (code && !(await ask(`Aucun article n'a le code ou le code-barres « ${code} ».`, 'Créer l\'article', 'Créer cet article ?', { danger: false }))) return null;
  const scanned = row && !row.product_id ? row.scanned : '';
  // A typed value that looks like an EAN/UPC with nothing scanned is most likely the barcode.
  const barcode = scanned || (/^\d{8,14}$/.test(code) ? code : '');
  const p = await openProductDialog({
    code,
    barcode,
    zone,
    hint: scanned ? `Toutes les saisies du code-barres ${scanned} seront reliées à cet article.` : '',
  });
  if (!p) return null;
  try {
    // Linked automatically when the barcode matches; otherwise link this entry explicitly.
    if (row && row.id) await api(`/api/admin/counts/${row.id}`, { method: 'PATCH', json: { product: p.code } });
    const linked = Math.max(p.linked || 0, row && row.id ? 1 : 0);
    toast(`Article ${p.code} créé` + (linked ? ` · ${linked} ${pl(linked, 'saisie reliée', 'saisies reliées')}` : ''), 'good');
  } catch (e) { fail(e); }
  S.products = [];
  if (S.tab === 'counts') await loadCounts();
  loadStats();
  return p;
}

function refreshFlags() {
  const t = tables.counts;
  // getData() of a row is the live object: recompute flags in place, then re-render.
  computeFlags(t.getRows().map((r) => r.getData()));
  t.redraw(true);
  t.recalc();
  applyCountsFilter();
}

async function loadCounts(quiet) {
  await ensureTable('counts', buildCountsTable);
  return load('counts', '/api/admin/counts' + ($('c-deleted').checked ? '?deleted=1' : ''), async (rows, { changed }) => {
    if (!changed) return; // the table already shows this version
    S.counts = computeFlags(rows);
    await tables.counts.replaceData(S.counts);
    markColsButton('counts');
    fillCountFilters();
    applyCountsFilter();
    updateSelection();
    renderSpark();
  }, { quiet });
}

/** Zone and counter filters, rebuilt from the data while keeping the current choice. */
function fillCountFilters() {
  fillAreaFilter();
  const n = new Map();
  for (const r of S.counts) n.set(r.counter, (n.get(r.counter) || 0) + 1);
  CF.setItems([
    { v: '', name: 'Tous les compteurs', n: S.counts.length, all: true },
    ...[...n.keys()].sort((a, b) => a.localeCompare(b, 'fr')).map((c) => ({ v: c, name: c, n: n.get(c), pre: avDot(c) })),
  ]);
}

// ------------------------------------------------- search box with completion
// Used where a choice is made from a list that can be long: the zone and counter filters of
// Comptages, the zone of the new-entry form and of the merge dialog. Markup: .combo > input.combo-q, input[type=hidden] (the value),
// .combo-list, and optionally button.combo-x (clear). The list is placed against the window,
// so a dialog does not cut it off.
const COMBO_MAX = 200; // rows drawn at once; typing narrows the rest
class Combo {
  /** what: [singular, plural] of the items, for the empty-list messages. */
  constructor(root, { onPick = () => {}, mark = false, what = ['zone', 'zones'] } = {}) {
    Object.assign(this, { root, onPick, mark, what, items: [], shown: [], active: 0, open: false, typed: false });
    this.q = root.querySelector('.combo-q');
    this.val = root.querySelector('input[type=hidden]');
    this.list = root.querySelector('.combo-list');
    this.x = root.querySelector('.combo-x');
    this.pid = root.id + '-o';
    const q = this.q;
    q.addEventListener('focus', () => q.select());
    q.addEventListener('click', () => this.show());
    q.addEventListener('blur', () => this.hide());
    q.addEventListener('input', () => { this.show(); this.typed = true; this.active = 0; this.render(); });
    q.addEventListener('keydown', (e) => this.key(e));
    // keep the focus in the box while a zone is clicked
    this.list.addEventListener('mousedown', (e) => e.preventDefault());
    this.list.addEventListener('click', (e) => { const it = e.target.closest('.ca-item'); if (it) this.pick(Number(it.dataset.i)); });
    this.list.addEventListener('mousemove', (e) => { const it = e.target.closest('.ca-item'); if (it && Number(it.dataset.i) !== this.active) this.move(Number(it.dataset.i)); });
    if (this.x) {
      this.x.addEventListener('mousedown', (e) => e.preventDefault());
      this.x.addEventListener('click', () => { this.hide(); this.set('', true); });
    }
    addEventListener('resize', () => this.hide());
    document.addEventListener('scroll', (e) => { if (this.open && !this.list.contains(e.target)) this.place(); }, true);
  }
  get value() { return this.val.value; }
  /** items: [{ v, name, area?, code?, inactive?, n?, all? }] in tree order. */
  setItems(items) {
    this.items = items.map((it) => ({ ...it, hay: it.hay ?? norm(`${it.name} ${it.code || ''}`) }));
    if (this.value && !this.items.some((it) => it.v === this.value)) this.val.value = '';
    this.label();
    if (this.open) this.render();
  }
  set(v, fire = false) {
    this.val.value = v ?? '';
    this.label();
    if (fire) this.onPick(this.value);
  }
  label() {
    const v = this.value;
    const it = this.items.find((x) => x.v === v);
    const zone = () => S.areas.find((a) => String(a.id) === v)?.name; // a zone not offered (inactive)
    if (!this.open) this.q.value = v ? (it ? it.name : (this.what[0] === 'zone' && zone()) || v) : '';
    this.q.title = this.q.value;
    if (this.x) this.x.hidden = !v;
    if (this.mark) this.root.classList.toggle('on', !!v);
  }
  render() {
    const tests = this.typed ? searchTests(this.q.value) : [];
    let list = tests.length ? this.items.filter((it) => !it.all && tests.every((t) => t(it.hay))) : this.items;
    if (tests.length) {
      // typed words that are whole words of the name come first: "allée 2 rack 7" puts
      // "Allée 2 / Rack 7" before "Allée 1 / Rack 27"; ties keep the tree order
      const words = norm(this.q.value).split(/[^a-z0-9]+/).filter(Boolean);
      const hits = (it) => { const w = ` ${it.hay.replace(/[^a-z0-9]+/g, ' ')} `; return words.filter((x) => w.includes(` ${x} `)).length; };
      list = list.map((it, i) => [hits(it), i, it]).sort((a, b) => b[0] - a[0] || a[1] - b[1]).map((x) => x[2]);
    }
    const counts = this.items.some((it) => it.n !== undefined);
    this.shown = list.slice(0, COMBO_MAX);
    this.active = Math.min(this.active, Math.max(0, this.shown.length - 1));
    const cur = this.value;
    this.list.innerHTML = this.shown.length
      ? this.shown.map((it, i) =>
          `<div class="ca-item${i === this.active ? ' active' : ''}${it.v === cur ? ' on' : ''}${counts && !it.n ? ' none' : ''}" role="option" id="${this.pid}${i}" data-i="${i}" aria-selected="${it.v === cur}" title="${esc(it.name)}">` +
          (it.pre || '') + `<span class="grow" style="padding-left:${!tests.length && it.area ? zoneDepth(it.name) * 16 : 0}px">${it.area ? (tests.length ? zoneLabel(it.name) : esc(zoneLeaf(it.name))) : esc(it.name)}</span>` +
          (it.code ? `<span class="lvl">${esc(it.code)}</span>` : '') +
          (it.inactive ? '<span class="ca-off">inactive</span>' : '') +
          (counts ? `<span class="ca-n">${it.n ? num(it.n) : '–'}</span>` : '') + `</div>`).join('') +
        (list.length > COMBO_MAX ? `<p class="ca-more">et ${num(list.length - COMBO_MAX)} autres : tapez pour affiner</p>` : '')
      : `<p class="ca-more">${this.items.length ? `Aucun résultat pour « ${esc(this.q.value.trim())} »` : this.what[0] === 'zone' ? 'Aucune zone : créez-en dans Zones › Gestion' : `Aucun ${this.what[0]}`}</p>`;
    this.q.setAttribute('aria-activedescendant', this.shown.length ? this.pid + this.active : '');
  }
  move(i) {
    if (!this.shown.length) return;
    this.active = Math.max(0, Math.min(this.shown.length - 1, i));
    this.list.querySelectorAll('.ca-item').forEach((el, j) => el.classList.toggle('active', j === this.active));
    this.q.setAttribute('aria-activedescendant', this.pid + this.active);
    $(this.pid + this.active)?.scrollIntoView({ block: 'nearest' });
  }
  /** Under the box, or above it when there is no room below. */
  place() {
    const r = this.q.getBoundingClientRect();
    const w = Math.max(r.width, 340);
    const st = this.list.style;
    st.width = w + 'px';
    st.left = Math.max(8, Math.min(r.left, innerWidth - w - 8)) + 'px';
    const below = innerHeight - r.bottom - 14, above = r.top - 14;
    const up = below < 240 && above > below;
    st.maxHeight = Math.min(440, up ? above : below) + 'px';
    st.top = up ? 'auto' : r.bottom + 6 + 'px';
    st.bottom = up ? innerHeight - r.top + 6 + 'px' : 'auto';
  }
  show() {
    if (this.open) return;
    this.open = true;
    this.typed = false;
    this.active = Math.max(0, this.items.findIndex((it) => it.v === this.value));
    this.render();
    this.list.hidden = false;
    this.place();
    this.q.setAttribute('aria-expanded', 'true');
    this.q.select();
    $(this.pid + this.active)?.scrollIntoView({ block: 'nearest' });
  }
  hide() {
    if (!this.open) return;
    this.open = false;
    this.list.hidden = true;
    this.q.setAttribute('aria-expanded', 'false');
    this.label();
  }
  pick(i) {
    const it = this.shown[i];
    if (!it) return;
    this.hide();
    this.set(it.v, true);
  }
  key(e) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!this.open) return this.show();
      this.move(this.active + (e.key === 'ArrowDown' ? 1 : -1));
    } else if (e.key === 'PageDown' || e.key === 'PageUp') {
      if (this.open) { e.preventDefault(); this.move(this.active + (e.key === 'PageDown' ? 10 : -10)); }
    } else if (e.key === 'Enter') {
      // open: choose; closed: let the form submit
      if (this.open) { e.preventDefault(); this.pick(this.active); }
    } else if (e.key === 'Escape') {
      // open: close the list only (not the dialog around it)
      if (this.open) { e.preventDefault(); e.stopPropagation(); this.hide(); }
    } else if (e.key === 'Tab') this.hide();
  }
}

/** The zones as Combo items: active ones, plus `keep` (ids of inactive zones to offer anyway). */
function zoneItems(keep = new Set(), counts) {
  return S.areas.filter((a) => a.active || keep.has(a.id)).map((a) => ({
    v: String(a.id), name: a.name, code: a.code, area: true, inactive: !a.active, n: counts ? counts(a) : undefined,
  }));
}

// Comptages filter: the zone tree with each zone's entries (sub-zones included).
let AF, CF;
function fillAreaFilter() {
  const own = new Map();
  for (const r of S.counts) own.set(r.area_id, (own.get(r.area_id) || 0) + 1);
  const byId = new Map(S.areas.map((a) => [a.id, a]));
  const branch = new Map(); // zoneKey → entries of the zone and of every zone below it
  for (const [id, n] of own) {
    const a = byId.get(id);
    if (!a) continue;
    const p = zoneKey(a.name).split('/');
    for (let i = 1; i <= p.length; i++) { const k = p.slice(0, i).join('/'); branch.set(k, (branch.get(k) || 0) + n); }
  }
  AF.setItems([
    { v: '', name: 'Toutes les zones', n: S.counts.length, all: true },
    ...(own.has(null) ? [{ v: 'none', name: '(sans zone)', n: own.get(null), hay: norm('sans zone aucune') }] : []),
    ...zoneItems(new Set(own.keys()), (a) => branch.get(zoneKey(a.name)) || 0),
  ]);
}
function bindCombos() {
  AF = new Combo($('c-area-box'), { mark: true, onPick: () => { $('c-area-q').blur(); applyCountsFilter(); } });
  CF = new Combo($('c-counter-box'), { mark: true, what: ['compteur', 'compteurs'], onPick: () => { $('c-counter-q').blur(); applyCountsFilter(); } });
  S.addArea = new Combo($('e-area-box'), { onPick: () => $('e-qty').focus() });
  S.mergeArea = new Combo($('m-area-box'), { onPick: () => $('m-qty').focus() });
  S.productZone = new Combo($('n-zone-box'));
  S.transferTo = new Combo($('t-to-box'), { onPick: () => { transferPreview(); $('t-qty').focus(); } });
}

function countsFiltered() {
  const t = tables.counts;
  return !!($('c-search').value.trim() || $('c-area').value || $('c-counter').value || $('c-dups').checked || $('c-sales').checked ||
    $('c-unknown').checked || $('c-edited').checked || $('c-deleted').checked || (t && t.getHeaderFilters().length));
}

function updateCountsInfo(shown) {
  const t = tables.counts;
  if (!t) return;
  const total = t.getDataCount();
  if (shown === undefined) shown = t.getDataCount('active');
  $('c-info').innerHTML = shown === total ? `${num(total)} ${pl(total, 'saisie', 'saisies')}` : `<b>${num(shown)}</b> / ${num(total)} ${pl(total, 'saisie', 'saisies')}`;
  $('c-reset').hidden = !countsFiltered();
}

function resetCountsFilters() {
  const reload = $('c-deleted').checked;
  $('c-search').value = '';
  AF.set('');
  CF.set('');
  for (const id of ['c-dups', 'c-unknown', 'c-sales', 'c-edited', 'c-deleted']) $(id).checked = false;
  tables.counts.clearHeaderFilter();
  applyCountsFilter();
  if (reload) loadCounts();
}

function applyCountsFilter() {
  const t = tables.counts;
  const q = searchTests($('c-search').value);
  const dups = $('c-dups').checked;
  const unknown = $('c-unknown').checked;
  const edited = $('c-edited').checked;
  const sales = $('c-sales').checked;
  const area = $('c-area').value;
  const counter = $('c-counter').value;
  if (!q.length && !dups && !unknown && !edited && !sales && !area && !counter) { t.clearFilter(); return updateCountsInfo(); }
  // a zone includes its sub-zones
  const picked = area && area !== 'none' ? S.areas.find((a) => String(a.id) === area) : null;
  const areaIds = picked ? new Set([picked.id, ...subAreasOf(picked).map((a) => a.id)]) : null;
  t.setFilter((r) => {
    if (dups && !(r._dup > 1)) return false;
    if (sales && !(r.qty < 0)) return false;
    if (unknown && r.product_id) return false;
    if (edited && !r.edited) return false;
    if (area && (area === 'none' ? r.area_id !== null : areaIds ? !areaIds.has(r.area_id) : String(r.area_id) !== area)) return false;
    if (counter && r.counter !== counter) return false;
    if (q.length) {
      const h = hay(r, [r.id, r.counter, r.area, r.code, r.designation, r._barcode, r.supplier_code, r.note]);
      for (const test of q) if (!test(h)) return false;
    }
    return true;
  });
  updateCountsInfo();
}

function applyGrouping() {
  const g = $('c-group').value;
  const t = tables.counts;
  const map = {
    '': false,
    product: groupKeys.product,
    area: groupKeys.area,
    counter: groupKeys.counter,
    area_product: [groupKeys.area, groupKeys.product],
    product_area: [groupKeys.product, groupKeys.area],
  };
  t.setGroupBy(map[g]);
  t.setGroupHeader(Array.isArray(map[g]) ? [groupHeader, groupHeader] : groupHeader);
}

function selected() {
  return tables.counts ? tables.counts.getSelectedData() : [];
}

function updateSelection() {
  const sel = selected();
  const live = sel.filter((r) => !r.deleted_at);
  const dead = sel.filter((r) => r.deleted_at);
  $('selbar').hidden = sel.length === 0;
  $('c-sel').innerHTML = `<b>${sel.length}</b> ${pl(sel.length, 'ligne', 'lignes')} · Σ <b>${num(live.reduce((s, r) => s + r.qty, 0))}</b>`;
  $('c-merge').disabled = live.length < 2 || dead.length > 0;
  $('c-delete').disabled = live.length === 0;
  $('c-restore').hidden = !$('c-deleted').checked;
  $('c-restore').disabled = dead.length === 0;
}

function openMerge() {
  const sel = selected().filter((r) => !r.deleted_at);
  if (sel.length < 2) return;
  if (new Set(sel.map(productKey)).size > 1) return toast('Seules les saisies d\'un même article peuvent être regroupées', 'bad');
  const total = sel.reduce((s, r) => s + r.qty, 0);
  const label = sel[0].product_id ? `${sel[0].code} — ${sel[0].designation || ''}` : `code-barres inconnu ${sel[0].scanned}`;
  $('m-text').innerHTML = `${sel.length} saisies de <b>${esc(label)}</b><br>Quantités : ${sel.map((r) => num(r.qty)).join(' + ')} = <b>${num(total)}</b>`;
  // Default area: the one that appears most often in the selection.
  const freq = {};
  sel.forEach((r) => (freq[r.area_id] = (freq[r.area_id] || 0) + 1));
  const best = Object.entries(freq).sort((a, b) => b[1] - a[1])[0][0];
  S.mergeArea.setItems(zoneItems(new Set(sel.map((r) => r.area_id))));
  S.mergeArea.set(best === 'null' ? '' : best);
  $('m-qty').value = String(total).replace('.', ',');
  $('d-merge').returnValue = '';
  $('d-merge').showModal();
  $('d-merge').onclose = async () => {
    if ($('d-merge').returnValue !== 'ok') return;
    const qty = parseNum($('m-qty').value);
    if (!Number.isFinite(qty)) return toast('Quantité invalide', 'bad');
    if (!S.mergeArea.value) return toast('Choisissez une zone', 'bad');
    try {
      const r = await api('/api/admin/counts/merge', { json: { ids: sel.map((x) => x.id), area_id: Number(S.mergeArea.value) || null, qty } });
      toast(`Regroupé dans la saisie #${r.id}`, 'good');
      await loadCounts();
      loadStats();
    } catch (e) { fail(e); }
  };
}

async function deleteSelected() {
  if (blocked('counts')) return;
  const sel = selected().filter((r) => !r.deleted_at);
  if (!sel.length) return;
  if (!(await ask('Restauration possible via « Supprimés ».', 'Supprimer', `Supprimer ${sel.length} ${pl(sel.length, 'saisie', 'saisies')} ?`))) return;
  try {
    const r = await api('/api/admin/counts/delete', { json: { ids: sel.map((x) => x.id) } });
    toast(`${r.deleted} ${pl(r.deleted, 'supprimée', 'supprimées')}`, 'good');
    await loadCounts();
    loadStats();
  } catch (e) { fail(e); }
}

async function restoreSelected() {
  const sel = selected().filter((r) => r.deleted_at);
  if (!sel.length) return;
  const merged = sel.filter((r) => r.merged_into);
  if (merged.length && !(await ask(`${merged.length} ${pl(merged.length, 'saisie a été regroupée', 'saisies ont été regroupées')} : risque de double comptage si la saisie regroupée est conservée.`, 'Restaurer', 'Restaurer ?'))) return;
  try {
    const r = await api('/api/admin/counts/restore', { json: { ids: sel.map((x) => x.id) } });
    toast(`${r.restored} ${pl(r.restored, 'restaurée', 'restaurées')}`, 'good');
    await loadCounts();
    loadStats();
  } catch (e) { fail(e); }
}

async function openAdd(code = '') {
  S.addArea.setItems(zoneItems());
  if (!S.products.length) { try { S.products = await api('/api/admin/products'); } catch {} }
  $('dl-products').innerHTML = S.products.length <= 3000
    ? S.products.filter((p) => p.active).map((p) => `<option value="${esc(p.code)}">${esc(p.designation)}</option>`).join('')
    : '';
  $('f-add').reset();
  // the zone of the last entry added here, else the first zone
  S.addArea.set(S.addArea.items.some((it) => it.v === S.lastAddArea) ? S.lastAddArea : S.addArea.items[0]?.v || '');
  $('e-counter').value = 'admin';
  if (code) { $('e-product').value = code; setTimeout(() => $('e-qty').focus(), 30); }
  $('d-add').returnValue = '';
  $('d-add').showModal();
  $('d-add').onclose = async () => {
    if ($('d-add').returnValue !== 'ok') return;
    if (!S.addArea.value) return toast('Choisissez une zone', 'bad');
    S.lastAddArea = S.addArea.value;
    const json = { product: $('e-product').value.trim(), area_id: Number(S.addArea.value), qty: parseNum($('e-qty').value), counter: $('e-counter').value, note: $('e-note').value };
    const add = async () => {
      const r = await api('/api/admin/counts', { json });
      toast(`Saisie #${r.id} ajoutée`, 'good');
      await loadCounts();
      loadStats();
    };
    try {
      await add();
    } catch (e) {
      if (!e.data?.unknownProduct || !json.product) return fail(e);
      // Unknown code: create the product, then record the entry against it.
      const p = await createProductFor(null, json.product, S.areas.find((a) => a.id === json.area_id)?.name);
      if (!p) return;
      json.product = p.code;
      try { await add(); } catch (err) { fail(err); }
    }
  };
}

// Auto-refresh, but never while the admin is selecting, editing or in a dialog.
setInterval(() => {
  if (S.tab === 'areas' && S.zoneView === 'board' && !document.hidden) { loadZoneBoard({ quiet: true }); return; }
  if (S.tab === 'areas' && S.zoneView === 'map' && !document.hidden) { zmRefresh(); return; }
  if (S.tab !== 'counts' || !$('c-auto').checked || S.editing || document.hidden || isBusy('counts')) return;
  if (selected().length || document.querySelector('dialog[open]')) return;
  loadCounts(true);
  loadStats();
}, 15000);

// ----------------------------------------------------------------- summary
const TXT = { headerFilter: 'input' };
const SUMMARY_COLS = {
  product: () => [
    { title: 'Code', field: 'code', width: 130, formatter: (c) => `<span class="code">${esc(c.getValue() ?? '')}</span>`, ...TXT },
    { title: 'Désignation', field: 'designation', minWidth: 200, ...TXT },
    { title: 'Code-barres', field: 'barcode', width: 140, formatter: (c) => `<span class="code">${esc(c.getValue() ?? '')}</span>`, ...TXT },
    supplierCol(),
    { title: 'Unité', field: 'unit', width: 92, ...TXT },
    numCol('Compté (net)', 'qty', true),
    soldCol(),
    numCol('Attendu', 'stock'),
    { ...numCol('Écart', 'diff'), formatter: diffFmt },
    priceCol('Prix', 'price'),
    moneyCol('Valeur', 'value', true),
    numCol('Saisies', 'entries', true),
    { title: 'Zones', field: 'area_names', minWidth: 140, ...TXT },
    { title: 'Compteurs', field: 'counters', minWidth: 120, ...TXT },
  ],
  product_area: () => [
    { title: 'Zone', field: 'area', width: 150, ...TXT },
    { title: 'Code', field: 'code', width: 130, ...TXT },
    { title: 'Désignation', field: 'designation', minWidth: 200, ...TXT },
    { title: 'Code-barres', field: 'barcode', width: 140, ...TXT },
    supplierCol(),
    { title: 'Unité', field: 'unit', width: 92, ...TXT },
    numCol('Compté (net)', 'qty', true),
    soldCol(),
    { ...numCol('Attendu (zone)', 'stock'), headerTooltip: 'Stock de l\'article dans cette zone, d\'après les inventaires validés (vide quand son stock n\'a pas encore de zone)' },
    { ...numCol('Écart', 'diff'), formatter: diffFmt },
    priceCol('Prix', 'price'),
    moneyCol('Valeur', 'value', true),
    numCol('Saisies', 'entries', true),
    { title: 'Compteurs', field: 'counters', minWidth: 120, ...TXT },
  ],
  // A zone's figures include its sub-zones; the totals add up only the outermost zones shown.
  area: () => [
    {
      title: 'Zone', field: 'area', minWidth: 180, ...TXT,
      formatter: (c) => {
        const n = c.getValue() ?? '', d = zoneDepth(n);
        return `<span class="ztree" style="padding-left:${d * 20}px" title="${esc(n)}">${d ? '<i class="zbranch"></i>' : ''}${esc(d ? zoneLeaf(n) : n)}</span>`;
      },
    },
    { title: 'Code', field: 'area_code', width: 90, ...TXT },
    { ...numCol('Sous-zones', 'subzones'), width: 100, formatter: (c) => (c.getValue() ? num(c.getValue()) : '') },
    numCol('Saisies', 'entries', treeSum('entries')),
    numCol('Articles', 'products'),
    numCol('Qté totale', 'qty', treeSum('qty')),
    moneyCol('Valeur', 'value', treeSum('value')),
    { title: 'Compteurs', field: 'counters', minWidth: 150, ...TXT },
    { title: 'Premier comptage', field: 'first_at', width: 150, formatter: (c) => dt(c.getValue()) },
    { title: 'Dernier comptage', field: 'last_at', width: 150, formatter: (c) => dt(c.getValue()) },
  ],
  counter: () => [
    { title: 'Compteur', field: 'counter', minWidth: 160, ...TXT },
    numCol('Saisies', 'entries', true),
    numCol('Articles', 'products'),
    numCol('Qté totale', 'qty', true),
    moneyCol('Valeur', 'value', true),
    { title: 'Zones', field: 'area_names', minWidth: 150, ...TXT },
    { title: 'Premier comptage', field: 'first_at', width: 150, formatter: (c) => dt(c.getValue()) },
    { title: 'Dernier comptage', field: 'last_at', width: 150, formatter: (c) => dt(c.getValue()) },
  ],
};
/** Difference: red below 0, green above, with its sign. */
function diffFmt(c) {
  const v = c.getValue();
  c.getElement().classList.toggle('neg', v < 0);
  c.getElement().classList.toggle('pos', v > 0);
  return v === null || v === undefined ? '' : (v > 0 ? '+' : '') + num(v);
}
/**
 * Column total of the zone view: a zone's row already holds its sub-zones, so only the rows
 * whose parent is not shown are added up (no entry counted twice, whatever the filters).
 */
function treeSum(field) {
  return (values, data) => {
    const shown = new Set(data.map((r) => zoneKey(r.area)));
    const outer = (r) => { const p = zoneKey(r.area).split('/'); for (let i = p.length - 1; i > 0; i--) if (shown.has(p.slice(0, i).join('/'))) return false; return true; };
    return data.filter(outer).reduce((s, r) => s + (Number(r[field]) || 0), 0);
  };
}
function numCol(title, field, sum) {
  return { title, field, width: 108, hozAlign: 'right', sorter: 'number', formatter: (c) => num(c.getValue()), ...NUM_FILTER, ...(sum ? { bottomCalc: typeof sum === 'function' ? sum : 'sum', bottomCalcFormatter: (c) => `<b>${num(c.getValue())}</b>` } : {}) };
}
/** Quantity sold during the count (negative entries); already deducted from « Compté (net) ». */
function soldCol() {
  return { ...numCol('Ventes', 'sold', true), formatter: (c) => (c.getValue() ? `<span class="neg-txt">−${num(c.getValue())}</span>` : '') };
}
function priceCol(title, field) {
  return { title, field, width: 105, hozAlign: 'right', sorter: 'number', formatter: (c) => price3(c.getValue()), ...NUM_FILTER };
}
function moneyCol(title, field, sum) {
  return { title, field, width: 105, hozAlign: 'right', sorter: 'number', formatter: (c) => money(c.getValue()), ...NUM_FILTER, ...(sum ? { bottomCalc: typeof sum === 'function' ? sum : 'sum', bottomCalcFormatter: (c) => `<b>${money(c.getValue())}</b>` } : {}) };
}

// Comptés / Non comptés / Tous: the product and zone views load every row once and filter here, so switching
// needs no request and cannot show the rows of the previous choice.
const sumHasMode = (by) => by === 'product' || by === 'area';
const sumModeOf = (by) => (sumHasMode(by) ? S.sumMode : 'all');

function updateSummaryCsv() {
  const by = $('s-by').value;
  $('s-csv').href = `/api/admin/export.csv?by=${by}&mode=${sumHasMode(by) ? S.sumMode : 'counted'}`;
}

async function loadSummary() {
  const by = $('s-by').value;
  $('s-mode').hidden = !sumHasMode(by);
  updateSummaryCsv();
  return load('summary', `/api/admin/summary?by=${by}&mode=${sumHasMode(by) ? 'all' : 'counted'}`, async (rows, { changed }) => {
    if (changed || !tables.summary) await drawSummary(by, rows);
    if (S.sumPreset) {
      tables.summary.clearHeaderFilter();
      for (const f of S.sumPreset) tables.summary.setHeaderFilterValue(f.field, f.value);
      S.sumPreset = null;
    }
    applySummaryFilter();
  });
}

/** Rows of the view by in the Contrôle table: the same view keeps its table (and column filters), another builds its own. */
async function drawSummary(by, rows) {
  if (tables.summary && S.sumBy === by) return tables.summary.replaceData(rows);
  if (tables.summary) tables.summary.destroy();
  tables.summary = null;
  S.sumBy = by;
  closeColumns();
  const t = await makeTable('#grid-summary', {
    height: '100%',
    layout: 'fitColumns',
    data: rows,
    placeholder: () => (sumModeOf(S.sumBy) === 'uncounted' ? 'Tout a été compté' : 'Rien n\'a encore été compté'),
    columnDefaults: { headerFilterPlaceholder: 'Filtrer…' },
    columns: withVisibility('summary.' + by, SUMMARY_COLS[by]()),
    movableColumns: true,
    columnCalcs: 'both',
    groupBy: by === 'product_area' ? 'area' : false,
    groupHeader: (v, count, data) => `${esc(v || '(sans zone)')} <span class="muted">(${count} ${pl(count, 'article', 'articles')})</span><span class="gsum">Σ ${num(data.reduce((s, r) => s + r.qty, 0))}</span>`,
  });
  tables.summary = t;
  watchMoves('summary', t);
  // A row opens the article's detail panel, or the entries of that zone / counter.
  t.on('rowClick', (e, row) => {
    const d = row.getData();
    if (by === 'product' || by === 'product_area') {
      if (d.product_id) openInspector(d.product_id);
      else if (d.code && d.code !== '(inconnu)') openInspector(d.code);
    } else if (by === 'area') {
      const a = S.areas.find((x) => x.name === d.area);
      if (a && d.entries) showCountsFor({ area: a.id });
    } else if (by === 'counter') showCountsFor({ counter: d.counter });
  });
  t.on('dataFiltered', (f, shown) => updateSummaryInfo(shown.length));
  markColsButton('summary');
}

function updateSummaryInfo(shown) {
  const t = tables.summary;
  if (!t) return;
  const total = S.sumTotal ?? t.getDataCount(); // rows of the chosen Comptés / Non comptés / Tous
  if (shown === undefined) shown = t.getDataCount('active');
  const what = S.sumBy === 'area' ? ['zone', 'zones'] : S.sumBy === 'counter' ? ['compteur', 'compteurs'] : ['ligne', 'lignes'];
  $('s-info').innerHTML = shown === total ? `${num(total)} ${pl(total, ...what)}` : `<b>${num(shown)}</b> / ${num(total)} ${pl(total, ...what)}`;
  $('s-reset').hidden = !($('s-search').value.trim() || t.getHeaderFilters().length);
}

function applySummaryFilter() {
  const t = tables.summary;
  if (!t) return;
  const q = searchTests($('s-search').value);
  const mode = sumModeOf(S.sumBy);
  const inMode = (r) => mode === 'all' || (mode === 'counted') === r.entries > 0;
  S.sumTotal = mode === 'all' ? t.getDataCount() : t.getData().filter(inMode).length;
  if (mode === 'all' && !q.length) t.clearFilter();
  else {
    t.setFilter((r) => {
      if (!inMode(r)) return false;
      if (!q.length) return true;
      const h = hay(r, Object.keys(r).filter((k) => k[0] !== '_').map((k) => r[k]));
      return q.every((test) => test(h));
    });
  }
  updateSummaryInfo();
}

// --------------------------------------------------------------- inventory
// The count in progress is validated into an inventory: each product's net count becomes its stock.
const INV = { list: [], current: null, filter: 'all', check: null, open: new Set() };

/**
 * Zones of an inventory line in several zones: stock before and after the validation, net count there, and
 * « Sans zone » for stock without a zone. null when the product was in fewer than 2 zones.
 */
function inventoryZoneRows(l) {
  const zs = l.zones || [];
  if (zs.length < 2) return null;
  const sum = (f) => zs.reduce((t, z) => t + (z[f] || 0), 0);
  const r4 = (v) => Math.round(v * 10000) / 10000;
  const rows = [...zs].sort((a, b) => (b.stock || 0) - (a.stock || 0) || (b.prev || 0) - (a.prev || 0) || a.zone.localeCompare(b.zone, 'fr', { numeric: true }));
  const prev = l.prev_stock === null ? 0 : r4(l.prev_stock - sum('prev'));
  const now = l.stock === null ? 0 : r4(l.stock - sum('stock'));
  if (prev || now) rows.push({ zone: '', loose: true, prev: prev || null, stock: now || null, qty: null, entries: 0 });
  return rows;
}
/** Panel under an inventory line: each zone with its stock before, its count, its stock after and its share. */
function inventoryZonePanel(l) {
  const el = document.createElement('div');
  el.className = 'zpanel inv';
  const n = l.zrows.filter((z) => !z.loose).length;
  const items = l.zrows.map((z) => {
    const share = l.stock > 0 && z.stock > 0 ? Math.min(1, z.stock / l.stock) : 0;
    const tags = [];
    if (!z.entries && !z.loose) {
      if (z.stock !== null && z.stock === z.prev) tags.push('<span class="tb-tag mute" title="Pas compté dans cette zone : son stock est gardé">gardé</span>');
      else if (z.prev !== null && z.stock === null) tags.push('<span class="tb-tag warn" title="Pas compté dans cette zone : son stock est mis à 0">mis à 0</span>');
    }
    if (z.loose && z.prev && !z.stock) tags.push('<span class="tb-tag mute" title="Le stock sans zone est remplacé par le comptage">remplacé</span>');
    const name = z.loose
      ? `<span class="zp-zone loose" title="Stock sans zone connue (import)">${icon('areas')}<span>Sans zone</span></span>`
      : `<span class="zp-zone" title="${esc(z.zone)}">${icon('areas')}<span>${zoneLabel(z.zone)}</span></span>`;
    const n0 = (v, cls = '') => `<span class="zp-num ${cls}">${v === null || v === undefined ? '—' : num(v)}</span>`;
    return `<div class="zp-item"><span class="zp-name">${name}${tags.join('')}</span>` +
      n0(z.prev, 'muted') + (z.entries ? n0(z.qty) : '<span class="zp-num muted">—</span>') +
      `<span class="zp-bar${share ? '' : ' empty'}">${share ? `<i style="width:${share * 100}%"></i>` : ''}</span>` +
      `<b class="zp-qty${z.stock === null ? ' none' : ''}">${z.stock === null ? '—' : num(z.stock)}</b>` +
      `<span class="zp-pct">${share ? Math.round(share * 100) + ' %' : ''}</span></div>`;
  }).join('');
  el.innerHTML = `<div class="zp-head"><span>${n} zones</span><span title="Stock de la zone avant la validation">Avant</span><span title="Compté net dans la zone">Compté</span><span></span><span>Stock</span><span>Part</span></div><div class="zp-list">${items}</div>`;
  return el;
}

function inventoryCols() {
  return [
    {
      title: 'Code', field: 'code', width: 166, sorter: 'alphanum', ...TXT,
      formatter: (c) => {
        const d = c.getRow().getData();
        return zoneToggleCode(c.getValue(), d.zrows ? d.zrows.filter((z) => !z.loose).length : 0, INV.open.has(d.id));
      },
      cellClick: (e, cell) => {
        if (!isZoneToggle(e)) return;
        const id = cell.getRow().getData().id;
        if (!INV.open.delete(id)) INV.open.add(id);
        cell.getRow().reformat();
      },
    },
    { title: 'Désignation', field: 'designation', minWidth: 170, ...TXT },
    { title: 'Code-barres', field: 'barcode', width: 140, formatter: (c) => `<span class="code">${esc((c.getValue() || '').replace(/\|/g, ' · '))}</span>`, ...TXT },
    supplierCol(),
    { title: 'Unité', field: 'unit', width: 84, ...TXT },
    { title: 'Zones', field: 'zone', width: 170, headerTooltip: 'Zones de l\'article après cette validation (celles qui ont son stock). La flèche à côté du code ouvre le stock par zone.', formatter: (c) => zoneChips(c.getValue()), ...TXT },
    { ...numCol('Stock', 'stock', true), cssClass: 'inv-stock', formatter: (c) => { c.getElement().classList.toggle('neg', c.getValue() < 0); return num(c.getValue()); } },
    priceCol('Prix', 'price'),
    moneyCol('Valeur', 'value', true),
    { ...numCol('Compté', 'qty'), headerTooltip: 'Compté net : comptages moins ventes', formatter: (c) => (c.getRow().getData().counted ? num(c.getValue()) : '<span class="badge del">non compté</span>') },
    soldCol(),
    { ...numCol('Stock avant', 'prev_stock'), width: 132, headerTooltip: 'Stock de l\'article avant cette validation' },
    { ...numCol('Écart', 'diff'), formatter: diffFmt },
    { ...numCol('Saisies', 'entries', true), width: 96 },
  ];
}

async function buildInventoryTable() {
  const t = await makeTable('#grid-inventory', {
    height: '100%',
    layout: 'fitColumns',
    index: 'id',
    placeholder: 'Aucune ligne',
    columnDefaults: { headerFilterPlaceholder: 'Filtrer…' },
    movableColumns: true,
    columnCalcs: 'both',
    rowFormatter: (row) => {
      const d = row.getData();
      const el = row.getElement();
      const open = !!d.zrows && INV.open.has(d.id);
      el.classList.toggle('r-uncounted', !d.counted);
      el.classList.toggle('r-open', open);
      el.querySelector(':scope > .zpanel')?.remove();
      if (open) el.appendChild(inventoryZonePanel(d));
    },
    columns: withVisibility('inventory', inventoryCols()),
  });
  t.on('rowClick', (e, row) => {
    if (isZoneToggle(e) || e.target.closest('.zpanel')) return;
    const d = row.getData();
    if (d.product_id) openInspector(d.product_id);
  });
  guardZonePanels(t);
  t.on('dataFiltered', (f, rows) => updateInventoryInfo(rows.length));
  watchMoves('inventory', t);
  return t;
}

function renderOpenCount() {
  const c = INV.check;
  $('io-text').innerHTML = c.entries
    ? `<b>${num(c.entries)}</b> ${pl(c.entries, 'saisie', 'saisies')} · <b>${num(c.counted)}</b> / ${num(c.products)} articles comptés · valeur <b>${money(c.value)}</b>` +
      (c.first_at ? ` · depuis le ${dt(c.first_at)}` : '')
    : 'Aucune saisie à valider. Les nouvelles saisies des téléphones arrivent ici.';
  const flags = [];
  if (c.unknown) flags.push(`<button type="button" class="flag bad" data-go="unknown" title="Afficher ces saisies dans Comptages">${icon('help')}${num(c.unknown)} ${pl(c.unknown, 'saisie inconnue', 'saisies inconnues')}</button>`);
  if (c.negative) flags.push(`<button type="button" class="flag warn" data-go="negative" title="${esc(c.negative_list.map((n) => n.code).join(', '))}">${icon('alert')}${num(c.negative)} ${pl(c.negative, 'article en négatif', 'articles en négatif')}</button>`);
  if (c.entries && c.uncounted) flags.push(`<button type="button" class="flag" data-go="uncounted" title="Afficher dans Contrôle">${icon('eye')}${num(c.uncounted)} non ${pl(c.uncounted, 'compté', 'comptés')}</button>`);
  if (c.entries && !c.unknown && !c.negative) flags.push(`<span class="flag good">${icon('check')}Prêt à valider</span>`);
  $('io-flags').innerHTML = flags.join('');
  $('io-validate').disabled = !c.entries;
}

/** Follow a warning to the place where it can be fixed. */
function goFix(what) {
  if (what === 'unknown') countsChip('c-unknown');
  if (what === 'uncounted') summaryView('product', 'uncounted');
  if (what === 'negative') {
    S.sumPreset = [{ field: 'qty', value: '<0' }];
    summaryView('product', 'counted');
  }
}

/** The banner of the count in progress. */
function loadInvStatus() {
  return load('invstatus', '/api/admin/inventory/status', (c) => { INV.check = c; renderOpenCount(); }, { quiet: true });
}

/** Banner, list of validated inventories, then the lines of id (default: the one shown, or the latest). */
async function loadInventory(id) {
  loadInvStatus();
  const ok = await load('invlist', '/api/admin/inventories', (list) => {
    INV.list = list;
    const has = list.length > 0;
    $('inv-bar').hidden = $('inv-grid-card').hidden = $('inv-head').hidden = !has;
    $('inv-empty').hidden = has;
    if (!has) { INV.current = null; INV.want = null; return; }
    $('v-pick').innerHTML = list
      .map((i) => {
        const day = new Date(i.validated_at).toLocaleDateString('fr-FR');
        return `<option value="${i.id}">${esc(i.name)}${i.name.includes(day) ? '' : ' · ' + day}${i.latest ? ' (actuel)' : ''}</option>`;
      })
      .join('');
    const keep = INV.current && list.some((i) => i.id === INV.current.id) ? INV.current.id : list[0].id;
    INV.want = id ?? keep;
    $('v-pick').value = String(INV.want);
  });
  if (ok && INV.want) await showInventory(INV.want);
}

async function showInventory(id) {
  await ensureTable('inventory', buildInventoryTable);
  return load('inventory', `/api/admin/inventories/${id}`, async ({ inventory: inv, lines }, { changed }) => {
    INV.current = inv;
    $('v-csv').href = `/api/admin/inventories/${inv.id}/export.csv`;
    $('v-xlsx').href = `/api/admin/inventories/${inv.id}/export.xlsx`;
    $('v-undo').hidden = !inv.latest;
    const tile = (label, value, cls = '') => `<div class="${cls}"><small>${label}</small><b>${value}</b></div>`;
    $('inv-meta').innerHTML =
      (inv.latest ? '' : tile('Inventaire précédent', 'archivé', 'old')) +
      tile('Validé le', esc(dt(inv.validated_at))) +
      tile('Valeur du stock', money(inv.value)) +
      tile('Quantité totale', num(inv.qty)) +
      tile('Articles comptés', `${num(inv.counted)} / ${num(inv.products)}`) +
      tile('Non comptés', inv.uncounted === 'zero' ? 'mis à 0' : 'stock gardé') +
      tile('Saisies', num(inv.entries) + (inv.unknown ? ` <span class="muted">(${num(inv.unknown)} ${pl(inv.unknown, 'inconnue', 'inconnues')})</span>` : ''));
    if (!changed) return;
    await tables.inventory.replaceData(lines.map((l) => {
      const zrows = inventoryZoneRows(l);
      return zrows ? { ...l, zrows } : l;
    }));
    markColsButton('inventory');
    applyInventoryFilter();
  });
}

function updateInventoryInfo(shown) {
  const t = tables.inventory;
  if (!t) return;
  const total = t.getDataCount();
  if (shown === undefined) shown = t.getDataCount('active');
  $('v-info').innerHTML = shown === total ? `${num(total)} ${pl(total, 'article', 'articles')}` : `<b>${num(shown)}</b> / ${num(total)} ${pl(total, 'article', 'articles')}`;
  $('v-reset').hidden = !($('v-search').value.trim() || INV.filter !== 'all' || t.getHeaderFilters().length);
}

function applyInventoryFilter() {
  const t = tables.inventory;
  if (!t) return;
  const q = searchTests($('v-search').value);
  const f = INV.filter;
  t.setFilter((r) => {
    if (f === 'counted' && !r.counted) return false;
    if (f === 'uncounted' && r.counted) return false;
    if (f === 'diff' && !r.diff) return false;
    if (!q.length) return true;
    const h = hay(r, [r.code, r.designation, r.barcode, r.supplier_code, r.unit]);
    return q.every((test) => test(h));
  });
  updateInventoryInfo();
}

function setInventoryFilter(f) {
  INV.filter = f;
  document.querySelectorAll('#v-filter button').forEach((x) => x.classList.toggle('active', x.dataset.f === f));
  applyInventoryFilter();
}

async function openValidate() {
  let c;
  try { c = await api('/api/admin/inventory/check'); } catch (e) { return fail(e); }
  if (!c.entries) return toast('Aucune saisie à valider', 'bad');
  const d = $('d-validate');
  $('f-validate').reset();
  $('v-err').textContent = '';
  $('v-name').value = `Inventaire ${new Date().toLocaleDateString('fr-FR')}`;

  const li = (kind, ic, html, go) => `<li class="${kind}">${icon(ic)}<span>${html}${go ? ` <button type="button" class="link" data-go="${go}">Voir</button>` : ''}</span></li>`;
  const items = [
    li('ok', 'check', `<b>${num(c.entries)}</b> ${pl(c.entries, 'saisie', 'saisies')} · <b>${num(c.counted)}</b> / ${num(c.products)} articles comptés · valeur <b>${money(c.value)}</b>`),
  ];
  if (c.unknown) {
    items.push(li('bad', 'help', `<b>${num(c.unknown)} ${pl(c.unknown, 'saisie', 'saisies')} avec un code-barres inconnu</b> (${num(c.unknown_codes)} ${pl(c.unknown_codes, 'code', 'codes')}) : ${pl(c.unknown, 'elle n\'entre', 'elles n\'entrent')} dans aucun stock. Créez ou reliez les articles avant de valider.`, 'unknown'));
  }
  if (c.negative) {
    const names = c.negative_list.slice(0, 5).map((n) => `${esc(n.code)} (${num(n.qty)})`).join(', ') + (c.negative > 5 ? '…' : '');
    items.push(li('warn', 'alert', `<b>${num(c.negative)} ${pl(c.negative, 'article a', 'articles ont')} un total négatif</b>, plus de ventes que de comptages : ${names}. ${pl(c.negative, 'Son', 'Leur')} stock sera négatif.`, 'negative'));
  }
  if (c.zoned) {
    items.push(li('info', 'areas', `<b>${num(c.zoned)}</b> ${pl(c.zoned, 'article prend', 'articles prennent')} pour zones celles où ${pl(c.zoned, 'il a été compté', 'ils ont été comptés')}` +
      (c.zone_changes ? ` (<b>${num(c.zone_changes)}</b> ${pl(c.zone_changes, 'change', 'changent')} de zone)` : '') + ` : le plan 3D et les articles les montreront là. Annuler la validation remet les zones d'avant.`));
  }
  items.push(li('info', 'phone', c.last_sync
    ? `Dernière saisie reçue ${esc(rel(c.last_sync))}. Vérifiez que chaque téléphone a tout envoyé (pas de « ⚠ hors ligne » en haut de l'écran).`
    : 'Aucune saisie reçue des téléphones.'));
  $('v-checks').innerHTML = items.join('');

  // what was not counted: whole products, or other zones of counted products
  const unc = c.uncounted > 0 || c.other_zones > 0;
  $('v-unc').hidden = !unc;
  $('v-unc-title').textContent = [
    c.uncounted ? `${num(c.uncounted)} ${pl(c.uncounted, 'article non compté', 'articles non comptés')}` +
      (c.uncounted_with_stock ? ` (${num(c.uncounted_with_stock)} avec un stock)` : '') : '',
    c.other_zones ? `${num(c.other_zones)} ${pl(c.other_zones, 'article compté a', 'articles comptés ont')} aussi du stock dans des zones non comptées` : '',
  ].filter(Boolean).join(' · ');
  document.querySelectorAll('[name="v-unc"]').forEach((r) => (r.required = unc));
  const needAck = !!(c.unknown || c.negative);
  $('v-ack-wrap').hidden = !needAck;
  $('v-ack').required = needAck;

  $('v-checks').onclick = (e) => {
    const b = e.target.closest('[data-go]');
    if (!b) return;
    d.close('cancel');
    goFix(b.dataset.go);
  };
  $('f-validate').onsubmit = async (e) => {
    if (e.submitter?.value !== 'ok') return;
    e.preventDefault();
    $('v-err').textContent = '';
    const uncounted = unc ? document.querySelector('[name="v-unc"]:checked')?.value : 'keep';
    $('v-go').disabled = true;
    try {
      const inv = await api('/api/admin/inventory/validate', { json: { name: $('v-name').value, uncounted } });
      d.close('ok');
      toast(`Inventaire validé : ${num(inv.counted)} ${pl(inv.counted, 'article compté', 'articles comptés')}, valeur ${money(inv.value)}`, 'good');
      S.products = [];
      if (typeof ZM !== 'undefined') ZM.loaded = false; // zones of the products changed
      INV.current = null;
      if (S.tab !== 'inventory') switchTab('inventory');
      loadInventory(inv.id);
      loadCounts(true);
      loadStats();
    } catch (err) { $('v-err').textContent = err.message; }
    finally { $('v-go').disabled = false; }
  };
  d.returnValue = '';
  d.showModal();
  $('v-name').select();
}

async function undoInventory() {
  const inv = INV.current;
  if (!inv || !inv.latest) return;
  const text = `Les stocks reviennent à leurs valeurs d'avant le ${dt(inv.validated_at)}, et ses ${num(inv.entries)} ${pl(inv.entries, 'saisie revient', 'saisies reviennent')} dans Comptages. Une sauvegarde est écrite avant.`;
  if (!(await ask(text, 'Annuler la validation', `Annuler « ${inv.name} » ?`))) return;
  try {
    const r = await api(`/api/admin/inventories/${inv.id}/undo`, { json: {} });
    toast(`Validation annulée · ${num(r.counts)} ${pl(r.counts, 'saisie', 'saisies')} de retour dans Comptages`, 'good');
    S.products = [];
    if (typeof ZM !== 'undefined') ZM.loaded = false; // zones of the products changed
    INV.current = null;
    loadInventory();
    loadCounts(true);
    loadStats();
  } catch (e) { fail(e); }
}

// ---------------------------------------------------------------- products
/** Zone names → zone, by name then by code (same as areaOfZone, for many lookups). */
function zoneFinder() {
  const byKey = new Map(S.areas.map((a) => [zoneKey(a.name), a]));
  for (const a of S.areas) if (a.code && !byKey.has(zoneKey(a.code))) byKey.set(zoneKey(a.code), a);
  return (z) => byKey.get(zoneKey(z)) || null;
}
/**
 * Child rows of a product found in several zones (product list tree): one per zone where it is kept (Zones),
 * holds stock or is being counted, with its stock there; plus « (sans zone) » for stock without a zone.
 * null when the product is in fewer than 2 zones.
 */
function productZoneRows(p, find = zoneFinder()) {
  const m = new Map();
  const add = (name) => {
    const k = zoneKey(name);
    if (!m.has(k)) m.set(k, { name, stock: null, entries: 0, qty: null, listed: false, sort: 0 });
    return m.get(k);
  };
  for (const z of splitZones(p.zone)) add(find(z)?.name || z).listed = true;
  for (const z of p.zones || []) Object.assign(add(z.area), { stock: z.stock, entries: z.entries, qty: z.entries ? z.qty : null, sort: z.sort });
  if (m.size < 2) return null;
  const placed = [...m.values()].reduce((t, r) => t + (r.stock || 0), 0);
  const loose = p.stock === null || p.stock === undefined ? 0 : Math.round((p.stock - placed) * 10000) / 10000;
  const rows = [...m.values()].sort((a, b) => (b.stock || 0) - (a.stock || 0) || a.name.localeCompare(b.name, 'fr', { numeric: true }));
  if (loose) rows.push({ name: '', stock: loose, entries: 0, qty: null, listed: false, loose: true });
  return rows.map((r) => ({ zone: r.name, stock: r.stock, entries: r.entries, qty: r.qty, listed: r.listed, loose: !!r.loose }));
}
/** Data of the product list: products in several zones get their zones (zrows), shown in a panel under the row. */
function productTreeData(list) {
  const find = zoneFinder();
  return list.map((p) => {
    const zrows = productZoneRows(p, find);
    return zrows ? { ...p, zrows } : p;
  });
}
/** Code cell of a row that may open a zone panel: arrow + code + zone count, or a spacer so codes stay aligned. */
function zoneToggleCode(code, n, open) {
  const c = `<span class="code">${esc(code ?? '')}</span>`;
  if (!n) return `<span class="tb-pad"></span>${c}`;
  return `<button type="button" class="tb-tog${open ? ' open' : ''}" title="${open ? 'Replier' : 'Voir le stock par zone'}" aria-expanded="${open}">${icon('chev')}</button>${c}` +
    `<span class="tb-count" title="Dans ${n} zones : cliquer pour le stock par zone">${icon('areas')}${n}</span>`;
}
const isZoneToggle = (e) => !!e.target.closest('.tb-tog, .tb-count');
/** In a table with zone panels: a double-click on the toggle or in a panel does not edit, a click there is not a row click. */
function guardZonePanels(t) {
  t.element.addEventListener('dblclick', (e) => { if (e.target.closest('.tb-tog, .tb-count, .zpanel')) e.stopPropagation(); }, true);
}
// Products whose zone panel is open (kept across reloads of the list).
const PROD_OPEN = new Set();
function toggleProductZones(row) {
  const id = row.getData().id;
  if (!PROD_OPEN.delete(id)) PROD_OPEN.add(id);
  row.reformat();
}
/**
 * Panel under a product row: its zones as a small tree, with the stock in each zone, its share of the
 * product's stock and the count in progress there. It belongs to the row, not to a column, so moving or
 * hiding columns never moves it; it stays at the left when the table scrolls sideways.
 */
function zonePanel(p) {
  const el = document.createElement('div');
  el.className = 'zpanel';
  const n = p.zrows.filter((z) => !z.loose).length;
  const find = zoneFinder();
  const items = p.zrows.map((z) => {
    const share = p.stock > 0 && z.stock > 0 ? Math.min(1, z.stock / p.stock) : 0;
    const tags = [];
    if (z.entries) tags.push(`<span class="tb-tag live" title="${num(z.entries)} ${pl(z.entries, 'saisie', 'saisies')} dans le comptage en cours">en cours · ${num(z.qty)}</span>`);
    if (!z.listed && !z.loose && p.zone) tags.push('<span class="tb-tag warn" title="Pas dans les zones de l\'article (colonne Zones)">hors liste</span>');
    const name = z.loose
      ? `<span class="zp-zone loose" title="Stock venu de l'import, sans zone connue : remplacé par le comptage">${icon('areas')}<span>Sans zone</span></span>`
      : `<span class="zp-zone" title="${esc(z.zone)}">${icon('areas')}<span>${zoneLabel(z.zone)}</span></span>`;
    // stock in a zone (or without a zone) can be moved to another zone, between counts
    const area = z.loose ? null : find(z.zone);
    const act = z.stock > 0 && (z.loose || area)
      ? `<button type="button" class="zp-act" data-from="${z.loose ? '' : area.id}"${p.entries ? ' disabled' : ''} title="${p.entries ? 'En cours de comptage : transférer après la validation' : 'Transférer vers une autre zone'}">${icon('move')}</button>`
      : '<span></span>';
    return `<div class="zp-item"><span class="zp-name">${name}${tags.join('')}</span>` +
      `<span class="zp-bar${share ? '' : ' empty'}">${share ? `<i style="width:${share * 100}%"></i>` : ''}</span>` +
      `<b class="zp-qty${z.stock === null ? ' none' : ''}">${z.stock === null ? '—' : num(z.stock)}</b>` +
      `<span class="zp-pct">${share ? Math.round(share * 100) + ' %' : ''}</span>${act}</div>`;
  }).join('');
  el.innerHTML = `<div class="zp-head"><span>${n} zones</span><span></span><span>Stock</span><span>Part</span><span></span></div><div class="zp-list">${items}</div>`;
  el.addEventListener('click', (e) => {
    const b = e.target.closest('.zp-act');
    if (b && !b.disabled) openTransfer(p.id, b.dataset.from);
  });
  return el;
}

// ---------------------------------------------------------------- transfers
// The admin moves stock of a product from one zone to another between counts (a delivery left on
// "Quai / Réception" during the count, put away on its shelf after the validation). The total does not
// change. Each transfer stays in the product's history; it can be cancelled until the next inventory.
const TR = { p: null, sources: [], held: new Map() };
const srcKey = (id) => (id === null || id === undefined ? '' : String(id));
const r4 = (n) => Math.round(n * 10000) / 10000;
const trSource = () => TR.sources.find((x) => srcKey(x.id) === (document.querySelector('input[name="t-from"]:checked')?.value ?? null));

/** from: the source to select, an area id or '' for stock without a zone. */
async function openTransfer(id, from) {
  try { await ensureProducts(); } catch (e) { return fail(e); }
  const p = S.products.find((x) => x.id === id);
  if (!p) return toast('Article introuvable', 'bad');
  if (p.entries) return toast(`${p.code} est en cours de comptage : validez d'abord le comptage (Inventaire), puis transférez`, 'bad');
  let st;
  try { st = await api(`/api/admin/products/${id}/stock`); } catch (e) { return fail(e); }
  const sources = st.zones.filter((z) => z.qty > 0).map((z) => ({ id: z.area_id, name: z.area, qty: z.qty }));
  if (st.loose > 0) sources.push({ id: null, name: 'Sans zone', qty: st.loose });
  if (!sources.length) return toast(`${p.code} n'a pas de stock à transférer`, 'bad');
  Object.assign(TR, { p, sources, held: new Map(st.zones.map((z) => [z.area_id, z.qty])) });

  $('t-product').innerHTML = `<span class="code">${esc(p.code)}</span> ${esc(p.designation || '')}`;
  $('t-from').innerHTML = sources.map((x) =>
    `<label><input type="radio" name="t-from" value="${srcKey(x.id)}">` +
    (x.id === null
      ? `<span class="zp-zone loose" title="Stock sans zone connue (import)">${icon('areas')}<span>Sans zone</span></span>`
      : `<span class="zp-zone" title="${esc(x.name)}">${icon('areas')}<span>${zoneLabel(x.name)}</span></span>`) +
    `<b>${num(x.qty)}</b></label>`).join('');
  const first = (from !== undefined && sources.find((x) => srcKey(x.id) === String(from))) || sources[0];
  document.querySelector(`input[name="t-from"][value="${srcKey(first.id)}"]`).checked = true;
  $('t-note').value = '';
  $('t-err').textContent = '';
  transferFrom(true);

  const d = $('d-transfer');
  $('f-transfer').onsubmit = async (e) => {
    if (e.submitter?.value !== 'ok') return;
    e.preventDefault();
    $('t-err').textContent = '';
    const src = trSource();
    const to = $('t-to').value;
    if (!to) { $('t-err').textContent = 'Choisissez la zone d\'arrivée'; return $('t-to-q').focus(); }
    try {
      const { transfer: t } = await api(`/api/admin/products/${p.id}/transfers`, { json: { from: src.id, to: Number(to), qty: $('t-qty').value, note: $('t-note').value } });
      d.close('ok');
      toast(`${num(t.qty)} × ${p.code} : ${t.from_zone || 'Sans zone'} → ${t.to_zone}`, 'good');
      afterStockMove(p.id);
    } catch (err) { $('t-err').textContent = err.message; }
  };
  d.returnValue = '';
  d.showModal();
  const q = $('t-qty');
  q.focus();
  q.select();
}

/** A source was picked: the destinations are the other zones, the quantity all its stock. */
function transferFrom(first = false) {
  const src = trSource();
  if (!src) return;
  const keep = $('t-to').value;
  S.transferTo.setItems(zoneItems().filter((it) => it.v !== srcKey(src.id)));
  // the first time, the other zone holding the most stock (e.g. the shelf of a delivery left on the dock)
  if (first || keep === srcKey(src.id)) {
    const other = TR.sources.filter((x) => x.id !== null && x.id !== src.id).sort((a, b) => b.qty - a.qty)[0];
    S.transferTo.set(other ? String(other.id) : '');
  }
  $('t-qty').value = String(src.qty).replace('.', ',');
  transferPreview();
}

/** Before → after of both zones, under the form. */
function transferPreview() {
  const box = $('t-prev');
  const src = trSource();
  const to = $('t-to').value;
  const qty = parseNum($('t-qty').value);
  const ok = src && to && qty > 0;
  box.hidden = !ok;
  if (!ok) return;
  const toName = S.areas.find((a) => String(a.id) === to)?.name || '';
  const toBefore = TR.held.get(Number(to)) || 0;
  const over = qty > src.qty + 1e-9;
  box.classList.toggle('over', over);
  const side = (label, name, was, now) =>
    `<div class="tp-z"><small title="${esc(name)}">${label} · ${esc(name)}</small><b><span class="was">${num(was)}</span>${icon('chev')}${num(now)}</b></div>`;
  box.innerHTML = side('De', src.name, src.qty, r4(src.qty - qty)) +
    `<div class="tp-mid">${icon('move')}<b>${num(qty)}</b></div>` +
    side('Vers', toName, toBefore, r4(toBefore + qty)) +
    (over ? `<p class="tp-err">${esc(src.name)} n'a que ${num(src.qty)} en stock</p>` : '');
}

/** After a transfer or its cancelling: the product's row, its panel and the zone map follow. */
async function afterStockMove(id) {
  try {
    S.products = await api('/api/admin/products');
    const p = S.products.find((x) => x.id === id);
    const row = tables.products?.getRow(id);
    if (p && row) {
      await row.update({ ...p, zrows: productZoneRows(p) || undefined });
      row.reformat();
    }
    if (typeof ZM !== 'undefined') ZM.loaded = false;
    if ($('drawer').open && S.insp?.id === id) openInspector(id);
  } catch (e) { fail(e); }
}

async function cancelTransfer(t) {
  const back = `${num(t.qty)} ${pl(t.qty, 'retourne', 'retournent')} de ${t.to_zone} vers ${t.from_zone || 'Sans zone'}. Le transfert reste dans l'historique, marqué annulé.`;
  if (!(await ask(back, 'Remettre le stock', 'Annuler ce transfert ?', { danger: false }))) return;
  try {
    await api(`/api/admin/transfers/${t.id}/cancel`, { json: {} });
    toast('Transfert annulé', 'good');
    afterStockMove(t.product_id);
  } catch (e) { fail(e); }
}

async function loadProducts() {
  await ensureTable('products', buildProductsTable);
  return load('products', '/api/admin/products', async (list, { changed }) => {
    S.products = list; // also when unchanged: other code may have emptied it to force a reload
    if (!changed) return;
    await tables.products.replaceData(productTreeData(list));
    markColsButton('products');
    applyProductsFilter();
  });
}

function updateProductsInfo(shown) {
  const t = tables.products;
  if (!t) return;
  if (shown === undefined) shown = t.getDataCount('active');
  const total = S.products.length;
  const inactive = S.products.filter((p) => !p.active).length;
  $('p-info').innerHTML = (shown === total ? `${num(total)} ${pl(total, 'article', 'articles')}` : `<b>${num(shown)}</b> / ${num(total)} ${pl(total, 'article', 'articles')}`) +
    (inactive ? ` · ${num(inactive)} ${pl(inactive, 'inactif', 'inactifs')}` : '');
  $('p-reset').hidden = !($('p-search').value.trim() || S.prodStatus !== 'all' || $('p-inactive').checked || t.getHeaderFilters().length);
}

async function buildProductsTable() {
  const t = await makeTable('#grid-products', {
    height: '100%',
    layout: 'fitColumns',
    index: 'id',
    placeholder: 'Aucun article : importez un fichier CSV',
    // no cell edit while the list reloads: the row may be replaced under the editor
    columnDefaults: { headerFilterPlaceholder: 'Filtrer…', editable: () => !isBusy('products') },
    movableColumns: true,
    editTriggerEvent: 'dblclick',
    rowFormatter: (row) => {
      const d = row.getData();
      const el = row.getElement();
      const open = !!d.zrows && PROD_OPEN.has(d.id);
      el.classList.toggle('r-deleted', !d.active);
      el.classList.toggle('r-open', open);
      el.querySelector(':scope > .zpanel')?.remove();
      if (open) el.appendChild(zonePanel(d));
    },
    columns: withVisibility('products', [
      { title: '', width: 44, headerSort: false, hozAlign: 'center', formatter: () => `<span class="open-btn" title="Détail de l'article">${icon('open')}</span>`, cellClick: (e, cell) => openInspector(cell.getRow().getData().id) },
      {
        title: 'Code', field: 'code', width: 176, sorter: 'alphanum', editor: 'input', headerFilter: 'input', cssClass: 'editable',
        formatter: (c) => {
          const d = c.getRow().getData();
          return zoneToggleCode(c.getValue(), d.zrows ? d.zrows.filter((z) => !z.loose).length : 0, PROD_OPEN.has(d.id));
        },
        cellClick: (e, cell) => { if (isZoneToggle(e)) toggleProductZones(cell.getRow()); },
      },
      { title: 'Désignation', field: 'designation', minWidth: 220, editor: 'input', headerFilter: 'input', cssClass: 'editable' },
      { title: 'Code(s)-barres', field: 'barcode', width: 180, editor: 'input', headerFilter: 'input', cssClass: 'editable', formatter: (c) => `<span class="code">${esc((c.getValue() || '').replace(/\|/g, ' · '))}</span>` },
      { title: 'Code fournisseur', field: 'supplier_code', width: 200, editor: 'input', headerFilter: 'input', cssClass: 'editable', headerTooltip: 'Référence de l\'article chez le fournisseur', formatter: (c) => `<span class="code">${esc(c.getValue() || '')}</span>` },
      { title: 'Prix', field: 'price', width: 100, hozAlign: 'right', sorter: 'number', editor: 'input', cssClass: 'editable', formatter: (c) => price3(c.getValue()), ...NUM_FILTER },
      { title: 'Unité', field: 'unit', width: 92, editor: 'input', cssClass: 'editable', headerFilter: 'input' },
      // read-only: the stock only changes by validating a count (Inventaire)
      // with a button to move its stock to another zone (it moves with the column)
      {
        title: 'Stock', field: 'stock', width: 120, hozAlign: 'right', sorter: 'number', ...NUM_FILTER,
        headerTooltip: 'Change seulement par la validation d\'un comptage (Inventaire), ou par un transfert d\'une zone à une autre',
        formatter: (c) => {
          const v = c.getValue();
          if (!(v > 0)) return num(v);
          const busy = c.getRow().getData().entries > 0;
          return `<button type="button" class="st-move"${busy ? ' disabled' : ''} title="${busy ? 'En cours de comptage : transférer après la validation' : 'Transférer vers une autre zone'}">${icon('move')}</button>${num(v)}`;
        },
        cellClick: (e, cell) => { const b = e.target.closest('.st-move'); if (b && !b.disabled && !blocked('products')) openTransfer(cell.getRow().getData().id); },
      },
      {
        title: 'Zones', field: 'zone', width: 190, headerFilter: 'input', cssClass: 'editable',
        headerTooltip: 'Zones où l\'article est rangé (double-clic pour choisir, plusieurs possibles). Mises à jour à la validation de l\'inventaire d\'après les zones de comptage. L\'article apparaît dans ces zones sur le plan 3D.',
        headerFilterFunc: (term, value) => !term || norm(value).includes(norm(term)),
        formatter: (c) => zoneChips(c.getValue()),
        cellDblClick: (e, cell) => { if (!blocked('products')) openZonePicker(cell); },
      },
      { title: 'Saisies', field: 'entries', width: 108, hozAlign: 'right', sorter: 'number', ...NUM_FILTER },
      {
        title: 'Infos compl.', field: 'extra', minWidth: 140, headerSort: false, headerFilter: 'input',
        headerFilterFunc: (term, value) => !term || norm(value).includes(norm(term)),
        formatter: (c) => { try { const o = JSON.parse(c.getValue() || 'null'); return o ? esc(Object.entries(o).map(([k, v]) => `${k}: ${v}`).join(' · ')) : ''; } catch { return ''; } },
      },
      {
        title: 'Actif', field: 'active', width: 92, hozAlign: 'center', formatter: (c) => `<span class="${c.getValue() ? 'dot-on' : 'dot-off'}" title="Cliquer pour basculer"></span>`,
        cellClick: (e, cell) => { if (!blocked('products')) patchProduct(cell, { active: !cell.getValue() }); },
      },
      {
        title: '', width: 48, headerSort: false, hozAlign: 'center', formatter: () => `<span class="del-btn" title="Supprimer">${icon('trash')}</span>`,
        cellClick: async (e, cell) => {
          if (blocked('products')) return;
          const p = cell.getRow().getData();
          if (!(await ask(p.entries ? 'Il a des comptages : il sera seulement désactivé.' : p.designation || '', 'Supprimer', `Supprimer ${p.code} ?`))) return;
          try {
            const r = await api(`/api/admin/products/${p.id}`, { method: 'DELETE' });
            toast(r.deactivated ? 'Article désactivé (il a des comptages)' : 'Article supprimé', 'good');
            loadProducts();
          } catch (err) { fail(err); }
        },
      },
      { title: 'Modifié le', field: 'updated_at', width: 120, formatter: (c) => dtShort(c.getValue()), tooltip: (e, c) => dt(c.getValue()) },
    ]),
  });
  t.on('cellEdited', (cell) => patchProduct(cell, { [cell.getField()]: cell.getValue() }));
  t.on('dataFiltered', (f, rows) => updateProductsInfo(rows.length));
  guardZonePanels(t);
  watchMoves('products', t);
  return t;
}

// ------------------------------------------------------- zones of a product ("Rayon 1|Réserve")
// Zones are nested by their name: "Réserve / Allée 1 / Étagère B" is in "Réserve / Allée 1", itself in "Réserve".
const ZSEP = ' / ';
const zoneParts = (n) => String(n ?? '').split('/').map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
const zoneLeaf = (n) => zoneParts(n).at(-1) || '';
const zoneDepth = (n) => Math.max(0, zoneParts(n).length - 1);
/** Same key as the server: no case, accents or punctuation differences, levels kept by "/". */
const zoneKey = (s) => zoneParts(s).map((p) => norm(p).replace(/[^a-z0-9]+/g, ' ').trim()).filter(Boolean).join('/');
/** "Réserve / Allée 1 / B", the parents muted. */
function zoneLabel(name) {
  const p = zoneParts(name);
  return p.length < 2 ? esc(name) : `<span class="zpar">${esc(p.slice(0, -1).join(ZSEP))}${ZSEP}</span>${esc(p.at(-1))}`;
}
/** Nearest existing parent zone of a zone name (a missing level is skipped). */
function parentAreaOf(name) {
  const k = zoneKey(name).split('/');
  for (let i = k.length - 1; i > 0; i--) {
    const p = S.areas.find((a) => zoneKey(a.name) === k.slice(0, i).join('/'));
    if (p) return p;
  }
  return null;
}
/** Zones under a zone, at any depth. */
const subAreasOf = (a) => { const k = zoneKey(a.name) + '/'; return S.areas.filter((x) => zoneKey(x.name).startsWith(k)); };
function splitZones(v) {
  const seen = new Set();
  return String(v ?? '').split('|').map((z) => zoneParts(z).join(ZSEP)).filter((z) => { const k = zoneKey(z); if (!k || seen.has(k)) return false; seen.add(k); return true; });
}
/** The zone of Zones a product's zone name points to (by name, else by code). */
function areaOfZone(z) {
  const k = zoneKey(z);
  return S.areas.find((a) => zoneKey(a.name) === k) || S.areas.find((a) => a.code && zoneKey(a.code) === k) || null;
}
function zoneChips(v) {
  const zs = splitZones(v);
  if (!zs.length) return '';
  return `<span class="zchips" title="${esc(zs.join(' · '))}">${zs.map((z) => {
    const ok = !S.areas.length || areaOfZone(z);
    const near = !ok && parentAreaOf(z);
    const tip = ok ? '' : near ? `« ${z} » n'existe pas encore dans Zones : l'article est montré dans « ${near.name} »` : `« ${z} » : aucune zone de ce nom dans Zones`;
    return `<span class="zchip${ok ? '' : near ? ' near' : ' unk'}"${tip ? ` title="${esc(tip)}"` : ''}>${zoneLabel(z)}</span>`;
  }).join('')}</span>`;
}

// Picker of a product's zones: several can be ticked. Opened by a double click on the Zones cell.
const ZP = { cell: null, sel: [], q: '', items: [] };
function openZonePicker(cell) {
  const p = cell.getRow().getData();
  Object.assign(ZP, { cell, sel: splitZones(p.zone), q: '' });
  ZP.first = new Set(ZP.sel.map(areaOfZone).filter(Boolean)); // ticked when opened: listed first
  $('zp-title').textContent = `Zones · ${p.code}`;
  $('zp-q').value = '';
  renderZonePicker();
  const pop = $('zonepop');
  pop.hidden = false;
  const r = cell.getElement().getBoundingClientRect();
  const h = pop.offsetHeight, w = pop.offsetWidth;
  pop.style.left = Math.max(8, Math.min(r.left, innerWidth - w - 8)) + 'px';
  pop.style.top = (r.bottom + 4 + h > innerHeight - 8 ? Math.max(8, r.top - h - 4) : r.bottom + 4) + 'px';
  $('zp-q').focus();
}
const zpOn = (it) => ZP.sel.some((z) => (it.area ? areaOfZone(z) === it.area : zoneKey(z) === zoneKey(it.name)));
function renderZonePicker() {
  const tests = searchTests(ZP.q);
  const unknown = ZP.sel.filter((z) => !areaOfZone(z)).map((z) => ({ name: z, area: null }));
  const areas = S.areas.filter((a) => a.active || ZP.sel.some((z) => areaOfZone(z) === a))
    .sort((a, b) => (ZP.first.has(b) ? 1 : 0) - (ZP.first.has(a) ? 1 : 0))
    .map((a) => ({ name: a.name, area: a }));
  ZP.items = [...unknown, ...areas].filter((it) => tests.every((t) => t(norm(`${it.name} ${it.area?.code || ''}`))));
  $('zp-list').innerHTML = ZP.items.length
    ? ZP.items.map((it, i) => `<label class="${zpOn(it) ? 'on' : ''}" title="${esc(it.name)}"><input type="checkbox" data-i="${i}" ${zpOn(it) ? 'checked' : ''}>` +
        `<span class="grow" style="padding-left:${ZP.q ? 0 : zoneDepth(it.name) * 16}px">${ZP.q || !it.area ? zoneLabel(it.name) : esc(zoneLeaf(it.name))}</span>` +
        (it.area ? (it.area.code ? `<span class="lvl">${esc(it.area.code)}</span>` : '') : parentAreaOf(it.name) ? '<span class="warn-t" title="Sous-zone pas encore créée dans Zones">à créer</span>' : '<span class="warn-t" title="Aucune zone de ce nom dans Zones">inconnue</span>') + `</label>`).join('')
    : `<p class="muted small">${S.areas.length ? 'Aucune zone ne correspond.' : 'Aucune zone : créez-en dans Zones › Gestion.'}</p>`;
  $('zp-n').textContent = ZP.sel.length ? `${ZP.sel.length} ${pl(ZP.sel.length, 'zone', 'zones')}` : 'Aucune zone';
}
function toggleZone(it) {
  if (zpOn(it)) ZP.sel = ZP.sel.filter((z) => (it.area ? areaOfZone(z) !== it.area : zoneKey(z) !== zoneKey(it.name)));
  else ZP.sel.push(it.name);
}
function closeZonePicker(apply) {
  const cell = ZP.cell;
  $('zonepop').hidden = true;
  ZP.cell = null;
  if (!apply || !cell) return;
  const value = ZP.sel.join('|');
  if (value !== (cell.getValue() || '')) patchProduct(cell, { zone: value });
}
function bindZonePicker() {
  $('zp-list').addEventListener('change', (e) => {
    const it = ZP.items[Number(e.target.dataset.i)];
    if (!it) return;
    toggleZone(it);
    renderZonePicker();
  });
  $('zp-q').addEventListener('input', (e) => { ZP.q = e.target.value; renderZonePicker(); });
  $('zp-q').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeZonePicker(false); }
    if (e.key !== 'Enter') return;
    e.preventDefault();
    // with a search: tick/untick the first match; empty search: done
    if (ZP.q.trim() && ZP.items[0]) { toggleZone(ZP.items[0]); ZP.q = ''; $('zp-q').value = ''; renderZonePicker(); }
    else closeZonePicker(true);
  });
  $('zonepop').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeZonePicker(false); } });
  $('zp-none').addEventListener('click', () => { ZP.sel = []; renderZonePicker(); });
  $('zp-ok').addEventListener('click', () => closeZonePicker(true));
  $('zp-cancel').addEventListener('click', () => closeZonePicker(false));
  // a click elsewhere keeps the choice, like leaving a cell
  document.addEventListener('mousedown', (e) => { if (ZP.cell && !$('zonepop').contains(e.target)) closeZonePicker(true); }, true);
}

async function patchProduct(cell, body) {
  const row = cell.getRow();
  try {
    const d = row.getData();
    const p = await api(`/api/admin/products/${d.id}`, { method: 'PATCH', json: body });
    // its zone rows follow a change of its zones
    const next = { ...p, entries: d.entries, zones: d.zones };
    row.update('zone' in body ? { ...next, zrows: productZoneRows(next) || undefined } : next);
    if ('zone' in body) row.reformat(); // its zone panel follows
    row.reformat();
    if ('zone' in body && typeof ZM !== 'undefined') ZM.loaded = false;
    toast(p.linked ? `Enregistré · ${p.linked} ${pl(p.linked, 'saisie inconnue reliée', 'saisies inconnues reliées')}` : 'Enregistré', 'good');
    if (p.linked) loadStats();
  } catch (e) {
    if (cell.getOldValue && cell.getOldValue() !== undefined && cell.getField() in body) cell.restoreOldValue();
    fail(e);
  }
}

function applyProductsFilter() {
  const t = tables.products;
  const q = searchTests($('p-search').value);
  const inactive = $('p-inactive').checked;
  const status = S.prodStatus;
  t.setFilter((r) => {
    if (!inactive && !r.active) return false;
    if (status === 'counted' && !(r.entries > 0)) return false;
    if (status === 'uncounted' && r.entries > 0) return false;
    if (!q.length) return true;
    const h = hay(r, [r.code, r.designation, r.barcode, r.supplier_code, r.extra || '']);
    return q.every((test) => test(h));
  });
  updateProductsInfo();
}

async function wipeProducts() {
  const n = S.products.length;
  const what = n ? `Les ${num(n)} articles seront supprimés.` : 'Tous les articles seront supprimés.';
  if (!(await ask(`${what}\nLes comptages sont conservés comme codes inconnus et seront reliés automatiquement si les articles sont réimportés.\nUne sauvegarde est écrite avant.`, 'Tout supprimer', 'Supprimer tous les articles ?', { typed: 'SUPPRIMER' }))) return;
  try {
    const r = await api('/api/admin/products/delete-all', { json: { confirm: 'SUPPRIMER' } });
    toast(`${num(r.removed)} ${pl(r.removed, 'article supprimé', 'articles supprimés')}` +
      (r.unlinked ? ` · ${num(r.unlinked)} ${pl(r.unlinked, 'saisie devenue inconnue', 'saisies devenues inconnues')}` : '') + `. Sauvegarde : ${r.backup}`, 'good');
    S.products = [];
    if (S.tab === 'products') loadProducts();
    loadStats();
  } catch (e) { fail(e); }
}

let importFile = null;
let preview = null;

async function previewImport(file) {
  importFile = file;
  try {
    preview = await api('/api/admin/products/preview', { body: file, headers: { 'Content-Type': 'text/csv' } });
  } catch (e) { $('p-file').value = ''; return fail(e); }
  const labels = { code: 'Code *', designation: 'Désignation', barcode: 'Code-barres', supplier_code: 'Code fournisseur', price: 'Prix', unit: 'Unité', stock: 'Stock', zone: 'Zone / emplacement' };
  $('i-file').textContent = `« ${file.name} »`;
  $('i-meta').textContent = `${num(preview.rowCount)} lignes · ${preview.headers.length} colonnes · ${preview.encoding} · « ${preview.delimiter === '\t' ? 'TAB' : preview.delimiter} »`;
  $('i-map').innerHTML = preview.fields
    .map((f) => `<label>${labels[f] || f}<select data-field="${f}"><option value="-1">—</option>${preview.headers.map((h, i) => `<option value="${i}" ${preview.mapping[f] === i ? 'selected' : ''}>${esc(h || `(colonne ${i + 1})`)}</option>`).join('')}</select></label>`)
    .join('');
  renderSample();
  $('i-warn').innerHTML = preview.warnings.map((w) => `<div class="warn">${esc(w)}</div>`).join('');
  $('import').hidden = false;
}

function currentMapping() {
  const m = {};
  document.querySelectorAll('#i-map select').forEach((s) => (m[s.dataset.field] = Number(s.value)));
  return m;
}

function renderSample() {
  const mapped = new Set(Object.values(currentMapping()).filter((i) => i >= 0));
  $('i-sample').innerHTML =
    `<tr>${preview.headers.map((h, i) => `<th class="${mapped.has(i) ? 'mapped' : ''}">${esc(h)}</th>`).join('')}</tr>` +
    preview.sample.map((r) => `<tr>${preview.headers.map((_, i) => `<td>${esc(r[i] ?? '')}</td>`).join('')}</tr>`).join('');
}

async function runImport() {
  const mapping = currentMapping();
  if (mapping.code < 0) return toast('Choisissez la colonne qui contient le code article', 'bad');
  const deactivate = $('i-deactivate').checked;
  if (deactivate && !(await ask('Les articles absents de ce fichier seront masqués sur les téléphones.', 'Importer', 'Désactiver les absents ?'))) return;
  $('i-go').disabled = true;
  try {
    const r = await api(`/api/admin/products/import?mapping=${encodeURIComponent(JSON.stringify(mapping))}${deactivate ? '&deactivate=1' : ''}`, {
      body: importFile,
      headers: { 'Content-Type': 'text/csv' },
    });
    const zoneNote = r.zones && r.zones.unknown
      ? ` · ${r.zones.unknown} ${pl(r.zones.unknown, 'zone du fichier ne correspond', 'zones du fichier ne correspondent')} à aucune zone (${r.zones.sample.map((z) => `« ${z} »`).join(', ')}${r.zones.unknown > r.zones.sample.length ? '…' : ''}) : créez-les dans Zones › Gestion pour voir leurs articles sur le plan`
      : '';
    toast(`Importation : ${r.inserted} ${pl(r.inserted, 'nouveau', 'nouveaux')}, ${r.updated} ${pl(r.updated, 'mis à jour', 'mis à jour')}${r.skipped ? `, ${r.skipped} ${pl(r.skipped, 'ignoré', 'ignorés')}` : ''}${r.deactivated ? `, ${r.deactivated} ${pl(r.deactivated, 'désactivé', 'désactivés')}` : ''}${r.linked ? `, ${r.linked} ${pl(r.linked, 'saisie inconnue reliée', 'saisies inconnues reliées')}` : ''}${zoneNote}`, zoneNote ? 'bad' : 'good');
    if (typeof ZM !== 'undefined') ZM.loaded = false;
    cancelImport();
    loadProducts();
    loadStats();
  } catch (e) { fail(e); }
  $('i-go').disabled = false;
}

function cancelImport() {
  $('import').hidden = true;
  $('p-file').value = '';
  importFile = preview = null;
}

/** New-product dialog. Stays open on errors (e.g. code already used). Resolves with the product, or null. */
function openProductDialog(pre = {}) {
  return new Promise((resolve) => {
    const d = $('d-product');
    $('f-product').reset();
    $('n-err').textContent = '';
    $('n-code').value = pre.code || '';
    $('n-barcode').value = pre.barcode || '';
    $('n-hint').textContent = pre.hint || '';
    $('n-hint').hidden = !pre.hint;
    // Products keep their zone by name. An inactive zone is offered only when it is the one prefilled.
    const pz = S.areas.find((a) => a.name === pre.zone);
    S.productZone.setItems(zoneItems(new Set(pz ? [pz.id] : [])).map((it) => ({ ...it, v: it.name })));
    S.productZone.set(pz ? pz.name : '');
    let created = null;
    $('f-product').onsubmit = async (e) => {
      if (e.submitter?.value !== 'ok') return;
      e.preventDefault();
      $('n-err').textContent = '';
      try {
        created = await api('/api/admin/products', {
          json: { code: $('n-code').value, designation: $('n-designation').value, barcode: $('n-barcode').value, supplier_code: $('n-supplier').value, price: $('n-price').value, unit: $('n-unit').value, zone: $('n-zone').value },
        });
        d.close('ok');
      } catch (err) { $('n-err').textContent = err.message; }
    };
    d.returnValue = '';
    d.onclose = () => resolve(d.returnValue === 'ok' ? created : null);
    d.showModal();
    (pre.code ? $('n-designation') : $('n-code')).focus();
  });
}

async function openAddProduct() {
  const p = await openProductDialog();
  if (!p) return;
  toast(`Article ajouté` + (p.linked ? ` · ${p.linked} ${pl(p.linked, 'saisie inconnue reliée', 'saisies inconnues reliées')}` : ''), 'good');
  loadProducts();
  if (p.linked) loadStats();
}

// ------------------------------------------------------------------- areas
async function loadAreas() {
  try {
    S.areas = await api('/api/admin/areas');
    if (S.tab === 'areas' && S.zoneView === 'manage') {
      await ensureTable('areas', buildAreasTable);
      tables.areas.replaceData(S.areas);
    }
  } catch (e) { fail(e); }
}

async function buildAreasTable() {
  const t = await makeTable('#grid-areas', {
    height: '100%',
    layout: 'fitColumns',
    index: 'id',
    placeholder: 'Aucune zone pour l\'instant',
    columnDefaults: { headerFilterPlaceholder: 'Filtrer…' },
    editTriggerEvent: 'dblclick',
    movableRows: false,
    selectableRows: true,
    selectableRowsRangeMode: 'click',
    rowFormatter: (row) => row.getElement().classList.toggle('r-deleted', !row.getData().active),
    columns: [
      {
        formatter: tickBox, titleFormatter: 'rowSelection', titleFormatterParams: { rowRange: 'active' },
        width: 46, minWidth: 46, hozAlign: 'center', headerHozAlign: 'center', headerSort: false, resizable: false, cssClass: 'sel-col',
      },
      { title: 'Ordre', field: 'sort', width: 96, sorter: 'number', editor: 'number', cssClass: 'editable' },
      {
        title: 'Nom', field: 'name', minWidth: 200, editor: 'input', headerFilter: 'input', cssClass: 'editable',
        headerTooltip: 'Une sous-zone s\'écrit avec « / » : Réserve / Allée 1 / Étagère A. Double-clic pour renommer : les sous-zones suivent.',
        // sub-zones indented under their parent; editing shows the whole path
        formatter: (c) => {
          const n = c.getValue();
          const d = zoneDepth(n);
          return `<span class="ztree" style="padding-left:${d * 20}px" title="${esc(n)}">${d ? '<i class="zbranch"></i>' : ''}${esc(d ? zoneLeaf(n) : n)}</span>`;
        },
      },
      {
        title: '', width: 44, headerSort: false, hozAlign: 'center', formatter: () => `<span class="open-btn" title="Ajouter des sous-zones">${icon('plus')}</span>`,
        cellClick: (e, cell) => setAddParent(cell.getRow().getData()),
      },
      { title: 'Code', field: 'code', width: 120, editor: 'input', cssClass: 'editable' },
      { title: 'Saisies', field: 'entries', width: 108, hozAlign: 'right', sorter: 'number' },
      { title: 'Active', field: 'active', width: 100, hozAlign: 'center', formatter: (c) => `<span class="${c.getValue() ? 'dot-on' : 'dot-off'}" title="Cliquer pour basculer"></span>`, cellClick: (e, cell) => patchArea(cell, { active: !cell.getValue() }) },
      {
        title: '', width: 48, headerSort: false, hozAlign: 'center', formatter: () => `<span class="del-btn" title="Supprimer">${icon('trash')}</span>`,
        cellClick: async (e, cell) => {
          const a = cell.getRow().getData();
          const subs = subAreasOf(a).length;
          const text = [a.entries ? 'Elle a des comptages : elle sera seulement désactivée.' : '', subs ? `Ses ${subs} ${pl(subs, 'sous-zone reste', 'sous-zones restent')}, rattachées au niveau au-dessus.` : ''].filter(Boolean).join(' ');
          if (!(await ask(text, 'Supprimer', `Supprimer « ${a.name} » ?`))) return;
          try {
            const r = await api(`/api/admin/areas/${a.id}`, { method: 'DELETE' });
            toast(r.deactivated ? 'Zone désactivée (elle a des comptages)' : 'Zone supprimée', 'good');
            loadAreas();
          } catch (err) { fail(err); }
        },
      },
    ],
  });
  t.on('cellEdited', (cell) => patchArea(cell, { [cell.getField()]: cell.getValue() }));
  t.on('rowSelectionChanged', updateAreaSelection);
  t.on('rowSelected', syncTick);
  t.on('rowDeselected', syncTick);
  return t;
}

function updateAreaSelection() {
  const n = tables.areas ? tables.areas.getSelectedData().length : 0;
  $('a-selbar').hidden = n === 0 || S.zoneView !== 'manage';
  $('a-sel').innerHTML = `<b>${n}</b> ${pl(n, 'zone', 'zones')}`;
}

/** Delete several zones, or all (ids = null). Zones with counts are only deactivated, so no count loses its zone. */
async function deleteAreas(ids) {
  const list = ids ? S.areas.filter((a) => ids.includes(a.id)) : S.areas;
  if (!list.length) return toast('Aucune zone');
  const withCounts = list.filter((a) => a.entries > 0).length;
  const onMap = typeof ZM !== 'undefined' ? new Set(ZM.map.zones.map((z) => z.area_id)) : new Set();
  const mapped = list.filter((a) => onMap.has(a.id)).length;
  const text = [
    `${list.length} ${pl(list.length, 'zone', 'zones')}.`,
    withCounts ? `${withCounts} ${pl(withCounts, 'a des comptages : elle sera seulement désactivée', 'ont des comptages : elles seront seulement désactivées')} (les comptages gardent leur zone).` : '',
    mapped ? `Les zones supprimées quittent aussi le plan 3D.` : '',
  ].filter(Boolean).join('\n');
  const all = !ids;
  if (!(await ask(text, 'Supprimer', all ? 'Supprimer toutes les zones ?' : `Supprimer ${list.length} ${pl(list.length, 'zone', 'zones')} ?`, all ? { typed: 'SUPPRIMER' } : {}))) return;
  try {
    const r = await api('/api/admin/areas/delete', { json: all ? { all: true } : { ids } });
    toast([r.deleted ? `${r.deleted} ${pl(r.deleted, 'zone supprimée', 'zones supprimées')}` : '', r.deactivated ? `${r.deactivated} ${pl(r.deactivated, 'désactivée', 'désactivées')} (comptages)` : ''].filter(Boolean).join(' · ') || 'Rien à supprimer', 'good');
    if (tables.areas) tables.areas.deselectRow();
    if (typeof ZM !== 'undefined') ZM.loaded = false; // the map lost the deleted zones' shapes
    await loadAreas();
    loadStats();
  } catch (e) { fail(e); }
}

/** "+" on a zone: the next names typed in « Nouvelles zones » become its sub-zones. */
function setAddParent(a) {
  S.addParent = a ? a.name : null;
  const box = $('a-parent');
  box.hidden = !a;
  box.innerHTML = a ? `<span>Sous-zones de <b>${zoneLabel(a.name)}</b></span><button class="icon-btn" type="button" id="a-parent-x" title="Ajouter des zones principales">${icon('x')}</button>` : '';
  if (a) $('a-parent-x').onclick = () => setAddParent(null);
  $('a-names').placeholder = a ? 'Une sous-zone par ligne\nAllée 1\nAllée 2' : 'Une zone par ligne\nEntrepôt A\nEntrepôt A / Rayon 1\nEntrepôt A / Rayon 2';
  if (a) $('a-names').focus();
}

async function patchArea(cell, body) {
  try {
    const r = await api(`/api/admin/areas/${cell.getRow().getData().id}`, { method: 'PATCH', json: body });
    toast(r.moved ? `Enregistré · ${r.moved} ${pl(r.moved, 'sous-zone suit', 'sous-zones suivent')}` : 'Enregistré', 'good');
    if ('name' in body && typeof ZM !== 'undefined') ZM.loaded = false;
    loadAreas();
  } catch (e) {
    if (cell.getField() in body && 'restoreOldValue' in cell) cell.restoreOldValue();
    fail(e);
  }
}

// ------------------------------------------------------------------- theme
const THEME_LABEL = { auto: 'auto', light: 'clair', dark: 'sombre' };
const THEME_ICON = { auto: 'auto', light: 'sun', dark: 'moon' };
function applyTheme() {
  const t = localStorage.getItem('inventar.theme') || 'auto';
  if (t === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
  const b = $('theme-btn');
  if (b) b.innerHTML = `${icon(THEME_ICON[t])}<span>Thème : ${THEME_LABEL[t]}</span>`;
}
function cycleTheme() {
  const order = ['auto', 'light', 'dark'];
  const next = order[(order.indexOf(localStorage.getItem('inventar.theme') || 'auto') + 1) % order.length];
  localStorage.setItem('inventar.theme', next);
  applyTheme();
  toast(`Thème ${THEME_LABEL[next]}`);
}

// ------------------------------------------------------------- navigation
/** Open Comptages filtered on a zone, a counter or a text. */
function showCountsFor({ area, counter, text } = {}) {
  switchTab('counts');
  resetCountsFilters();
  if (text) $('c-search').value = text;
  if (area !== undefined) AF.set(String(area));
  if (counter !== undefined) CF.set(String(counter));
  applyCountsFilter();
}
function countsChip(id) {
  switchTab('counts');
  $(id).checked = true;
  applyCountsFilter();
}
function summaryView(by, mode) {
  $('s-by').value = by;
  document.querySelectorAll('#s-seg button').forEach((x) => x.classList.toggle('active', x.dataset.by === by));
  if (mode) {
    S.sumMode = mode;
    document.querySelectorAll('#s-mode button').forEach((x) => x.classList.toggle('active', x.dataset.mode === mode));
  }
  switchTab('summary');
}
async function ensureProducts() {
  if (!S.products.length) S.products = await api('/api/admin/products');
  return S.products;
}

// -------------------------------------------------------------- zone board
// Grouped by top-level zone: one section per zone that has sub-zones (its figures cover the
// branch), then the zones without sub-zones. Folded sections are remembered in this browser.
const ZB_FOLD = 'inventar.zfold';
const zbFolded = () => { try { return new Set(JSON.parse(localStorage.getItem(ZB_FOLD) || '[]')); } catch { return new Set(); } };
function zbFold(key) {
  const f = zbFolded();
  f.has(key) ? f.delete(key) : f.add(key);
  localStorage.setItem(ZB_FOLD, JSON.stringify([...f]));
  const g = document.querySelector(`.zgroup[data-key="${CSS.escape(key)}"]`);
  if (g) { g.classList.toggle('folded', f.has(key)); g.querySelector('[data-fold]').setAttribute('aria-expanded', String(!f.has(key))); }
}

/**
 * Bring the live element `o` in line with `n` (same markup, newer figures) by changing only what
 * differs: no card is rebuilt, so nothing replays its entrance, hover stays and the bars slide.
 */
function morph(o, n) {
  if (o.nodeType !== n.nodeType || o.nodeName !== n.nodeName) { o.replaceWith(n); return; }
  if (o.nodeType !== 1) { if (o.nodeValue !== n.nodeValue) o.nodeValue = n.nodeValue; return; }
  for (const a of [...o.attributes]) if (!n.hasAttribute(a.name)) o.removeAttribute(a.name);
  for (const a of [...n.attributes]) if (o.getAttribute(a.name) !== a.value) o.setAttribute(a.name, a.value);
  const oc = [...o.childNodes], nc = [...n.childNodes];
  nc.forEach((c, i) => (oc[i] ? morph(oc[i], c) : o.appendChild(c)));
  for (let i = nc.length; i < oc.length; i++) oc[i].remove();
}

/** quiet: an automatic refresh, which updates the cards in place instead of drawing them again. */
async function loadZoneBoard({ quiet = false } = {}) {
  try {
    const rows = await api('/api/admin/summary?by=area&mode=all'); // tree order, a zone's figures include its sub-zones
    const now = Date.now();
    const isLive = (t) => t && now - new Date(t).getTime() < 10 * 60 * 1000;
    const state = (n, last) => (!n ? ['', 'Non commencée'] : isLive(last) ? ['live', 'En cours'] : ['idle', 'En pause']);
    const avatars = (cs) => {
      const c = String(cs || '').split(',').filter(Boolean);
      return `<span class="avs">${c.slice(0, 5).map(avDot).join('')}${c.length > 5 ? `<span class="av" style="background:var(--faint)">+${c.length - 5}</span>` : ''}</span>`;
    };
    // Where people count: the zones without sub-zones.
    const leaves = (list) => list.filter((r) => !r.subzones);
    const all = leaves(rows);
    const started = all.filter((r) => r.entries > 0).length;
    const live = all.filter((r) => isLive(r.last_at)).length;
    $('z-info').innerHTML = `<b>${started}</b> / ${all.length} ${pl(all.length, 'zone commencée', 'zones commencées')}` + (live ? ` · <b>${live}</b> en cours` : '');

    // Each row under its top-level zone.
    const byKey = new Map(rows.map((r) => [zoneKey(r.area), r]));
    const topOf = (r) => { const p = zoneKey(r.area).split('/'); for (let i = 1; i < p.length; i++) { const t = byKey.get(p.slice(0, i).join('/')); if (t) return t; } return r; };
    const groups = new Map();
    const loose = [];
    for (const r of rows) {
      const t = topOf(r);
      if (t !== r) (groups.get(t) || loose).push(r);
      else if (r.subzones) groups.set(r, []);
      else loose.push(r);
    }
    for (const [t, list] of groups) if (!list.length) { groups.delete(t); loose.push(t); }

    let i = 0;
    // label: the name shown; within: the path between the group's zone and this one ("dans Allée 1")
    const card = (r, label, max, own, within) => {
      const n = own ? r.own_entries : r.entries, last = own ? r.own_last_at : r.last_at;
      const products = own ? r.own_products : r.products, value = own ? r.own_value : r.value;
      const st = state(n, last);
      const tag = [
        within ? `dans ${esc(within)}` : '',
        own ? 'sans ses sous-zones' : r.subzones ? `avec ${r.subzones} ${pl(r.subzones, 'sous-zone', 'sous-zones')}` : '',
      ].filter(Boolean).join(' · ');
      return `<button class="zcard${n ? '' : ' empty-z'}" data-area="${r.area_id}" data-n="${n}" style="animation-delay:${Math.min(i++, 16) * 30}ms">` +
        `<div class="zc-top"><b title="${esc(r.area)}">${label}</b><span class="zst ${st[0]}"><i></i>${st[1]}</span></div>` +
        (tag ? `<div class="zc-tag">${tag}</div>` : '') +
        `<div class="zc-nums"><div><b>${num(n)}</b><small>${pl(n, 'saisie', 'saisies')}</small></div>` +
        `<div><b>${num(products)}</b><small>${pl(products, 'article', 'articles')}</small></div>` +
        `<div><b>${money(value)}</b><small>valeur</small></div></div>` +
        `<div class="zc-bar"><i style="width:${(n / max) * 100}%"></i></div>` +
        `<div class="zc-foot">${avatars(own ? r.own_counters : r.counters)}<span>${last ? rel(last) : 'aucune saisie'}</span></div></button>`;
    };
    const folded = zbFolded();
    const section = (key, head, cards) =>
      `<section class="zgroup${folded.has(key) ? ' folded' : ''}" data-key="${esc(key)}">${head(folded.has(key))}<div class="zgrid">${cards}</div></section>`;
    const meta = (list) => {
      const l = leaves(list), s = l.filter((r) => r.entries > 0).length;
      return { s, n: l.length, pct: l.length ? (s / l.length) * 100 : 0 };
    };

    let html = '';
    for (const [t, list] of groups) {
      const depth = zoneParts(t.area).length;
      const max = Math.max(1, t.own_entries, ...list.map((r) => r.entries));
      const m = meta(list);
      const st = state(t.entries, t.last_at);
      const cards = (t.own_entries ? card(t, esc(t.area), max, true) : '') +
        list.map((r) => { const p = zoneParts(r.area); return card(r, esc(p.at(-1)), max, false, p.slice(depth, -1).join(ZSEP)); }).join('');
      html += section(zoneKey(t.area), (f) =>
        `<div class="zg-head">` +
          `<button class="zg-fold" data-fold="${esc(zoneKey(t.area))}" aria-expanded="${!f}" title="Replier / déplier">${icon('chev')}</button>` +
          `<button class="zg-name" data-area="${t.area_id}" data-n="${t.entries}" title="Voir les saisies de ${esc(t.area)} et de ses sous-zones"><b>${esc(t.area)}</b></button>` +
          `<span class="zst ${st[0]}"><i></i>${st[1]}</span>` +
          `<span class="zg-meta"><b>${m.s}</b> / ${m.n} ${pl(m.n, 'sous-zone commencée', 'sous-zones commencées')}` +
            ` · <b>${num(t.entries)}</b> ${pl(t.entries, 'saisie', 'saisies')} · <b>${num(t.products)}</b> ${pl(t.products, 'article', 'articles')} · <b>${money(t.value)}</b></span>` +
          `<span class="zg-bar" title="${Math.round(m.pct)} % des sous-zones commencées"><i style="width:${m.pct}%"></i></span>` +
          `<span class="zg-foot">${avatars(t.counters)}<span>${t.last_at ? rel(t.last_at) : ''}</span></span>` +
        `</div>`, cards);
    }
    if (loose.length) {
      const max = Math.max(1, ...loose.map((r) => r.entries));
      const m = meta(loose);
      const cards = loose.map((r) => card(r, zoneLabel(r.area), max)).join('');
      html += groups.size
        ? section('', (f) =>
            `<div class="zg-head"><button class="zg-fold" data-fold="" aria-expanded="${!f}" title="Replier / déplier">${icon('chev')}</button>` +
            `<span class="zg-name static"><b>Autres zones</b></span><span class="zg-meta"><b>${m.s}</b> / ${m.n} ${pl(m.n, 'zone commencée', 'zones commencées')}</span>` +
            `<span class="zg-bar"><i style="width:${m.pct}%"></i></span></div>`, cards)
        : `<div class="zgrid">${cards}</div>`;
    }
    html ||= '<div class="pal-empty">Aucune zone : créez-les dans « Gestion ».</div>';
    const box = $('zboard');
    box.classList.toggle('still', quiet);
    if (!quiet || !box.firstChild) { box.innerHTML = html; return; }
    const next = document.createElement('div');
    next.innerHTML = html;
    morph(box, Object.assign(next, { className: box.className, id: box.id }));
  } catch (e) { if (!quiet) fail(e); }
}

function setZoneView(view) {
  S.zoneView = view;
  document.querySelectorAll('#z-view button').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  $('zboard').hidden = view !== 'board';
  $('z-manage').hidden = view !== 'manage';
  $('zmap').hidden = view !== 'map';
  $('z-info').hidden = view !== 'board';
  $('a-delete-all').hidden = view !== 'manage';
  updateAreaSelection();
  zmEditBar();
  if (view === 'board') loadZoneBoard();
  else if (view === 'map') zmShow();
  else loadAreas().then(() => tables.areas && tables.areas.redraw(true));
}

// ----------------------------------------------------------- article panel
async function openInspector(ref) {
  try { await ensureProducts(); } catch (e) { return fail(e); }
  const p = typeof ref === 'number' ? S.products.find((x) => x.id === ref) : S.products.find((x) => x.code === ref);
  if (!p) return toast('Article introuvable', 'bad');
  S.insp = p;
  const rows = S.counts.filter((r) => r.product_id === p.id && !r.deleted_at).sort((a, b) => (a.counted_at < b.counted_at ? 1 : -1));
  const counted = rows.filter((r) => r.qty > 0).reduce((s, r) => s + r.qty, 0);
  const sold = -rows.filter((r) => r.qty < 0).reduce((s, r) => s + r.qty, 0);
  const net = counted - sold;
  const has = (v) => v !== null && v !== undefined;
  const diff = has(p.stock) ? net - p.stock : null;
  const unit = p.unit ? ` ${esc(p.unit)}` : '';

  $('dr-title').textContent = p.designation || p.code;
  $('dr-sub').innerHTML = [`<span class="code">${esc(p.code)}</span>`, p.barcode ? `<span class="code">${esc(p.barcode.replace(/\|/g, ' · '))}</span>` : '',
    p.supplier_code ? `<span title="Code fournisseur">Fourn. <span class="code">${esc(p.supplier_code)}</span></span>` : '',
    has(p.price) ? `<span>${price3(p.price)}${p.unit ? ' / ' + esc(p.unit) : ''}</span>` : '', p.zone ? `<span title="Zone où l'article est rangé">Zone ${esc(p.zone)}</span>` : '', p.active ? '' : '<span class="badge del">inactif</span>'].filter(Boolean).join('');

  const pct = has(p.stock) && p.stock > 0 ? (net / p.stock) * 100 : null;
  const gauge = pct === null ? '' : `<div class="gauge"><div class="bar"><i class="${pct > 100 ? 'over' : ''}" style="width:0%" data-w="${Math.max(0, Math.min(100, pct))}"></i></div>` +
    `<small><span>${Math.round(pct)} % de l'attendu</span><span>Attendu ${num(p.stock)}${unit}</span></small></div>`;

  const byZone = new Map();
  for (const r of rows) {
    const z = byZone.get(r.area || '(sans zone)') || { qty: 0, n: 0 };
    z.qty += r.qty;
    z.n++;
    byZone.set(r.area || '(sans zone)', z);
  }
  const counters = new Set(rows.map((r) => r.counter));
  // stock per zone (validated inventories), next to what is counted there now
  let st = null;
  try { st = await api(`/api/admin/products/${p.id}/stock`); } catch { /* the panel opens without it */ }
  if (S.insp !== p) return; // another product was opened meanwhile
  const zoneRows = new Map([...byZone].map(([z, v]) => [z, { qty: v.qty, n: v.n, stock: null }]));
  const zrow = (z) => zoneRows.get(z) || zoneRows.set(z, { qty: null, n: 0, stock: null }).get(z);
  for (const z of st?.zones || []) zrow(z.area).stock = z.qty;
  if (st?.loose) zrow('(sans zone)').stock = st.loose;
  const showStock = !!(st && (st.zones.length || st.loose));
  const movable = !!(st && (st.zones.some((z) => z.qty > 0) || st.loose > 0));
  const trs = st?.transfers || [];
  S.inspTransfers = trs;
  const zmax = Math.max(1, ...[...zoneRows.values()].map((z) => Math.max(Math.abs(z.qty || 0), Math.abs(z.stock || 0))));
  const zsize = (v) => Math.max(Math.abs(v.qty || 0), Math.abs(v.stock || 0));

  $('dr-body').innerHTML =
    `<div class="dr-stats">` +
      `<div class="dr-stat hero"><div><b>${num(net)}${unit}</b><small>Compté (net)</small></div>${gauge}</div>` +
      `<div class="dr-stat sale"><b>${sold ? '−' + num(sold) : '0'}</b><small>Ventes pendant l'inventaire</small></div>` +
      `<div class="dr-stat ${diff < 0 ? 'neg' : diff > 0 ? 'pos' : ''}"><b>${diff === null ? '—' : (diff > 0 ? '+' : '') + num(diff)}</b><small>Écart / attendu</small></div>` +
      `<div class="dr-stat"><b>${has(p.price) ? money(net * p.price) : '—'}</b><small>Valeur</small></div>` +
      `<div class="dr-stat"><b>${rows.length}</b><small>${pl(rows.length, 'saisie', 'saisies')}</small></div>` +
      `<div class="dr-stat"><b>${byZone.size}</b><small>${pl(byZone.size, 'zone', 'zones')}</small></div>` +
      `<div class="dr-stat"><b>${counters.size}</b><small>${pl(counters.size, 'compteur', 'compteurs')}</small></div>` +
    `</div>` +
    (zoneRows.size
      ? `<div class="dr-sec"><h4 class="sec-head">Par zone` +
        (movable ? `<button type="button" class="link dr-move" title="${p.entries ? 'En cours de comptage : transférer après la validation' : 'Déplacer du stock vers une autre zone'}">${icon('move')}Transférer</button>` : '') + `</h4>` +
        (showStock ? `<div class="zbar stock head"><span></span><span></span><small>Compté</small><small title="Stock de l'article dans la zone, d'après les inventaires validés. « (sans zone) » : stock venu de l'import ou saisi dans Articles, sans zone connue.">Stock zone</small></div>` : '') +
        [...zoneRows].sort((a, b) => zsize(b[1]) - zsize(a[1])).map(([z, v]) =>
          `<div class="zbar${showStock ? ' stock' : ''}"><span title="${esc(z)}">${esc(z)}</span>` +
          `<div class="track"><i class="${v.qty < 0 ? 'neg' : ''}" style="width:${(Math.abs(v.qty || 0) / zmax) * 100}%"></i>` +
          (showStock && v.stock ? `<em title="Stock zone ${num(v.stock)}" style="left:${Math.min(100, (Math.max(0, v.stock) / zmax) * 100)}%"></em>` : '') + `</div>` +
          `<b>${v.n ? num(v.qty) : '<small class="muted">—</small>'}</b>` +
          (showStock ? `<b class="muted">${v.stock === null ? '' : num(v.stock)}</b>` : '') + `</div>`).join('') +
        `</div>`
      : '') +
    (trs.length
      ? `<div class="dr-sec"><h4>Transferts</h4><div class="tl">${trs.slice(0, 30).map((t) =>
          `<div class="tl-item tr${t.cancelled_at ? ' off' : ''}"><span class="tr-ico">${icon('move')}</span>` +
          `<div><b>${esc(t.from_zone || 'Sans zone')} <span class="tr-to">→</span> ${esc(t.to_zone)}</b>` +
          `<small>${dt(t.created_at)}${t.note ? ' · ' + esc(t.note) : ''}${t.cancelled_at ? ` · <span class="tr-off">annulé le ${dt(t.cancelled_at)}</span>` : ''}</small></div>` +
          `<span class="q" title="${t.cancelled_at ? 'Annulé' : `${esc(t.from_zone || 'Sans zone')} : ${num(t.from_before)} → ${num(r4(t.from_before - t.qty))} · ${esc(t.to_zone)} : ${num(t.to_before || 0)} → ${num(r4((t.to_before || 0) + t.qty))}`}">${num(t.qty)}</span>` +
          (t.can_cancel ? `<button type="button" class="link tr-cancel" data-id="${t.id}" title="Remettre le stock dans ${esc(t.from_zone || 'Sans zone')}">Annuler</button>` : '<span></span>') +
          `</div>`).join('')}</div>` +
        (trs.length > 30 ? `<p class="muted small">… et ${trs.length - 30} autres transferts</p>` : '') + `</div>`
      : '') +
    `<div class="dr-sec"><h4>Historique</h4>` +
    (rows.length
      ? `<div class="tl">${rows.slice(0, 40).map((r) =>
          `<div class="tl-item">${avDot(r.counter)}<div><b>${esc(r.counter)}</b> · ${esc(r.area || '(sans zone)')}${r.edited ? ' <i class="ed" title="Modifié"></i>' : ''}` +
          `<small>${dt(r.counted_at)} · ${rel(r.counted_at)}${r.note ? ' · ' + esc(r.note) : ''}</small></div>` +
          `<span class="q${r.qty < 0 ? ' neg' : ''}">${r.qty < 0 ? '−' + num(-r.qty) : num(r.qty)}</span></div>`).join('')}</div>` +
        (rows.length > 40 ? `<p class="muted small">… et ${rows.length - 40} autres saisies</p>` : '')
      : '<p class="muted">Pas encore compté.</p>') +
    `</div>`;
  const d = $('drawer');
  if (!d.open) d.showModal();
  requestAnimationFrame(() => document.querySelectorAll('#dr-body [data-w]').forEach((i) => (i.style.width = i.dataset.w + '%')));
}

// --------------------------------------------------------- command palette
const PAL = { items: [], idx: 0 };
const cmd = (g, ic, t, run, sub = '') => ({ g, ic, t, run, sub });
function commands() {
  return [
    cmd('Aller à', 'counts', 'Comptages', () => switchTab('counts')),
    cmd('Aller à', 'summary', 'Contrôle du comptage', () => switchTab('summary')),
    cmd('Aller à', 'stock', 'Inventaire validé (stock actuel)', () => switchTab('inventory')),
    cmd('Aller à', 'products', 'Articles', () => switchTab('products')),
    cmd('Aller à', 'grid', 'Zones · avancement', () => { switchTab('areas'); setZoneView('board'); }),
    cmd('Aller à', 'layers', 'Zones · plan 3D', () => { switchTab('areas'); setZoneView('map'); }),
    cmd('Aller à', 'settings', 'Paramètres', () => switchTab('settings')),
    cmd('Actions', 'check', 'Valider l\'inventaire', () => { switchTab('inventory'); openValidate(); }),
    cmd('Actions', 'plus', 'Nouvelle saisie', () => { switchTab('counts'); openAdd(); }),
    cmd('Actions', 'products', 'Nouvel article', () => { switchTab('products'); openAddProduct(); }),
    cmd('Actions', 'upload', 'Importer un fichier CSV d\'articles', () => { switchTab('products'); $('p-file').click(); }),
    cmd('Actions', 'sheet', 'Exporter l\'inventaire vers Excel', () => { location.href = '/api/admin/export.xlsx'; }),
    cmd('Actions', 'refresh', 'Actualiser les données', () => { loadCounts(); loadStats(); toast('Actualisé', 'good'); }),
    cmd('Filtres', 'help', 'Comptages : codes-barres inconnus', () => countsChip('c-unknown')),
    cmd('Filtres', 'copy', 'Comptages : doublons', () => countsChip('c-dups')),
    cmd('Filtres', 'value', 'Comptages : ventes', () => countsChip('c-sales')),
    cmd('Filtres', 'pen', 'Comptages : saisies modifiées', () => countsChip('c-edited')),
    cmd('Filtres', 'eye', 'Contrôle : articles non comptés', () => summaryView('product', 'uncounted')),
    cmd('Filtres', 'areas', 'Contrôle : zones non commencées', () => summaryView('area', 'uncounted')),
    cmd('Filtres', 'filter-x', 'Effacer les filtres des comptages', () => { switchTab('counts'); resetCountsFilters(); }),
    cmd('Affichage', 'moon', 'Changer de thème (auto / clair / sombre)', cycleTheme),
  ];
}
/** Mark the typed words in a text (accents and case ignored). */
function hl(text, words) {
  const src = String(text ?? '');
  if (!words.length) return esc(src);
  let flat = '';
  const map = [];
  for (let i = 0; i < src.length; i++) { const n = norm(src[i]); for (let k = 0; k < n.length; k++) { flat += n[k]; map.push(i); } }
  const on = new Array(src.length).fill(false);
  for (const w of words) for (let at = flat.indexOf(w); at !== -1; at = flat.indexOf(w, at + w.length)) for (let k = at; k < at + w.length; k++) on[map[k]] = true;
  let out = '';
  for (let i = 0; i < src.length; i++) out += (on[i] && !on[i - 1] ? '<mark>' : '') + esc(src[i]) + (on[i] && !on[i + 1] ? '</mark>' : '');
  return out;
}
function renderPalette() {
  const q = norm($('pal-q').value).trim();
  const words = q.split(/\s+/).filter(Boolean);
  const match = (h) => words.every((w) => h.includes(w));
  let items = commands().filter((c) => !words.length || match(norm(c.g + ' ' + c.t)));
  if (q.replace(/\s/g, '').length >= 2) {
    // Best first: exact or leading code, then words that start a word of the name; a barcode-only hit last.
    const wordRe = words.map((w) => new RegExp('(?:^|[^a-z0-9])' + escRe(w)));
    const score = (p) => {
      const c = norm(p.code);
      const d = norm(p.designation);
      let n = 0;
      words.forEach((w, i) => { n += c === w ? 6 : c.startsWith(w) ? 3 : 0; n += wordRe[i].test(d) ? 2 : d.includes(w) ? 1 : 0; });
      return n;
    };
    const prods = [];
    for (const p of S.products) {
      if (!match(norm([p.code, p.designation, p.barcode, p.supplier_code].join(' ')))) continue;
      prods.push([score(p), p]);
      if (prods.length >= 500) break;
    }
    prods.sort((a, b) => b[0] - a[0]);
    prods.forEach((x, i) => (prods[i] = x[1]));
    items = items.concat(prods.slice(0, 8).map((p) => cmd('Articles', 'products', p.designation || p.code, () => openInspector(p.id),
      [p.code, p.barcode && p.barcode.replace(/\|/g, ' · '), p.supplier_code && 'Fourn. ' + p.supplier_code, p.entries ? `${p.entries} ${pl(p.entries, 'saisie', 'saisies')}` : 'non compté'].filter(Boolean).join(' · '))));
    items = items.concat(S.areas.filter((a) => match(norm(a.name + ' ' + (a.code || '')))).slice(0, 5)
      .map((a) => cmd('Zones', 'areas', a.name, () => showCountsFor({ area: a.id }), 'Voir les saisies de la zone')));
    const counters = [...new Set(S.counts.map((r) => r.counter))].filter((c) => match(norm(c))).slice(0, 5);
    items = items.concat(counters.map((c) => cmd('Compteurs', 'users', c, () => showCountsFor({ counter: c }), 'Voir ses saisies')));
  }
  PAL.items = items;
  PAL.idx = Math.min(PAL.idx, Math.max(0, items.length - 1));
  let g = '';
  $('pal-list').innerHTML = items.length
    ? items.map((it, i) => (it.g !== g ? `<div class="pal-group">${esc((g = it.g))}</div>` : '') +
        `<button class="pal-item${i === PAL.idx ? ' on' : ''}" data-i="${i}"><span class="pi-ico">${icon(it.ic)}</span>` +
        `<span class="pi-main"><b>${hl(it.t, words)}</b>${it.sub ? `<small>${hl(it.sub, words)}</small>` : ''}</span><span class="pi-go">↵</span></button>`).join('')
    : `<div class="pal-empty">Aucun résultat pour « ${esc($('pal-q').value)} »</div>`;
  const on = $('pal-list').querySelector('.pal-item.on');
  if (on) on.scrollIntoView({ block: 'nearest' });
}
function openPalette() {
  const d = $('palette');
  if (d.open) return d.close();
  closeColumns();
  $('pal-q').value = '';
  PAL.idx = 0;
  renderPalette();
  d.showModal();
  $('pal-q').focus();
  ensureProducts().then(() => d.open && renderPalette()).catch(() => {});
}
function runPalette(i) {
  const it = PAL.items[i];
  if (!it) return;
  $('palette').close();
  it.run();
}

function bindNew() {
  applyTheme();
  $('theme-btn').addEventListener('click', cycleTheme);
  $('open-pal').addEventListener('click', openPalette);
  $('pal-q').addEventListener('input', () => { PAL.idx = 0; renderPalette(); });
  $('pal-q').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = PAL.items.length;
      if (n) PAL.idx = (PAL.idx + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
      renderPalette();
    } else if (e.key === 'Enter') { e.preventDefault(); runPalette(PAL.idx); }
  });
  $('pal-list').addEventListener('click', (e) => { const b = e.target.closest('[data-i]'); if (b) runPalette(Number(b.dataset.i)); });
  $('pal-list').addEventListener('mousemove', (e) => {
    const b = e.target.closest('[data-i]');
    if (b && Number(b.dataset.i) !== PAL.idx) {
      PAL.idx = Number(b.dataset.i);
      $('pal-list').querySelectorAll('.pal-item').forEach((x) => x.classList.toggle('on', x === b));
    }
  });
  $('palette').addEventListener('click', (e) => { if (e.target === $('palette')) $('palette').close(); });
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); }
  });

  $('drawer').addEventListener('click', (e) => { if (e.target === $('drawer')) $('drawer').close(); });
  $('dr-close').addEventListener('click', () => $('drawer').close());
  $('dr-counts').addEventListener('click', () => { const p = S.insp; $('drawer').close(); showCountsFor({ text: p.code }); });
  $('dr-edit').addEventListener('click', () => {
    const p = S.insp;
    $('drawer').close();
    $('p-search').value = p.code;
    $('p-inactive').checked = !p.active;
    switchTab('products');
  });
  $('dr-add').addEventListener('click', () => { const p = S.insp; $('drawer').close(); switchTab('counts'); openAdd(p.code); });
  $('dr-body').addEventListener('click', (e) => {
    if (e.target.closest('.dr-move')) return openTransfer(S.insp.id);
    const c = e.target.closest('.tr-cancel');
    if (c) cancelTransfer(S.inspTransfers.find((t) => t.id === Number(c.dataset.id)));
  });
  $('t-from').addEventListener('change', () => transferFrom());
  $('t-qty').addEventListener('input', transferPreview);
  $('t-all').addEventListener('click', () => { const src = trSource(); if (src) { $('t-qty').value = String(src.qty).replace('.', ','); transferPreview(); } });

  $('z-view').addEventListener('click', (e) => { const b = e.target.closest('[data-view]'); if (b) setZoneView(b.dataset.view); });
  $('z-refresh').addEventListener('click', (e) => { spinOnce(e.currentTarget); S.zoneView === 'board' ? loadZoneBoard({ quiet: true }) : S.zoneView === 'map' ? zmRefresh() : loadAreas(); });
  $('zboard').addEventListener('click', (e) => {
    const f = e.target.closest('[data-fold]');
    if (f) return zbFold(f.dataset.fold);
    const c = e.target.closest('.zcard, .zg-name[data-area]');
    if (!c) return;
    if (!Number(c.dataset.n)) return toast('Aucune saisie dans cette zone pour l\'instant');
    showCountsFor({ area: Number(c.dataset.area) });
  });
}

// ------------------------------------------------------------------ events
function bind() {
  $('f-login').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('login-err').textContent = '';
    try {
      await api('/api/admin/login', { json: { password: $('password').value } });
      $('password').value = '';
      start();
    } catch (err) { $('login-err').textContent = err.message; }
  });
  $('logout').addEventListener('click', async () => { await api('/api/admin/logout', { json: {} }).catch(() => {}); location.reload(); });
  $('tabs').addEventListener('click', (e) => { const b = e.target.closest('[data-tab]'); if (b) switchTab(b.dataset.tab); });

  // counts
  $('c-group').addEventListener('change', applyGrouping);
  let st;
  $('c-search').addEventListener('input', () => { clearTimeout(st); st = setTimeout(applyCountsFilter, 200); });
  for (const id of ['c-dups', 'c-unknown', 'c-sales', 'c-edited']) $(id).addEventListener('change', applyCountsFilter);
  bindCombos();
  $('c-reset').addEventListener('click', resetCountsFilters);
  // Column chooser (all tables).
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-cols]');
    if (b) return openColumns(b);
    if (!e.target.closest('#colpop')) closeColumns();
  });
  window.addEventListener('resize', closeColumns);
  $('c-deleted').addEventListener('change', () => loadCounts());
  $('c-refresh').addEventListener('click', (e) => { spinOnce(e.currentTarget); loadCounts(); loadStats(); });
  $('c-clear').addEventListener('click', () => tables.counts.deselectRow());
  $('k-alert').addEventListener('click', () => {
    if (S.tab !== 'counts') switchTab('counts');
    $('c-unknown').checked = !$('c-unknown').checked;
    applyCountsFilter();
  });
  $('c-add').addEventListener('click', () => openAdd());
  $('c-csv').addEventListener('click', () => tables.counts.download('csv', `comptages-vue-${new Date().toISOString().slice(0, 10)}.csv`, { delimiter: ';', bom: true }));
  $('c-merge').addEventListener('click', openMerge);
  $('c-delete').addEventListener('click', deleteSelected);
  $('c-restore').addEventListener('click', restoreSelected);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('colpop').hidden) return closeColumns();
    if (e.key === 'Delete' && S.tab === 'counts' && !S.editing && !document.querySelector('dialog[open]') && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) deleteSelected();
    if (e.key === 'Escape' && S.tab === 'counts' && !S.editing && !document.querySelector('dialog[open]')) tables.counts.deselectRow();
    if (e.key === 'Escape' && S.tab === 'areas' && S.zoneView === 'manage' && tables.areas && !document.querySelector('dialog[open]')) tables.areas.deselectRow();
  });

  // « À jour · 14:32 »: a click checks the list again (or retries it)
  for (const [name, v] of Object.entries(VIEWS)) {
    $(v.stamp).addEventListener('click', () => {
      if (isBusy(name)) return;
      if (name === 'inventory') loadInventory(); // its banner and list too
      else LOADS[name]?.retry?.();
    });
  }

  // summary
  $('s-by').addEventListener('change', loadSummary);
  $('s-mode').addEventListener('click', (e) => {
    const b = e.target.closest('[data-mode]');
    if (!b) return;
    document.querySelectorAll('#s-mode button').forEach((x) => x.classList.toggle('active', x === b));
    S.sumMode = b.dataset.mode;
    updateSummaryCsv();
    applySummaryFilter(); // filtered here: no request
  });
  $('s-reset').addEventListener('click', () => {
    $('s-search').value = '';
    tables.summary?.clearHeaderFilter();
    applySummaryFilter();
  });
  $('s-refresh').addEventListener('click', (e) => { spinOnce(e.currentTarget); loadSummary(); });
  $('s-seg').addEventListener('click', (e) => {
    const b = e.target.closest('[data-by]');
    if (!b) return;
    document.querySelectorAll('#s-seg button').forEach((x) => x.classList.toggle('active', x === b));
    $('s-by').value = b.dataset.by;
    loadSummary();
  });
  let ss;
  $('s-search').addEventListener('input', () => { clearTimeout(ss); ss = setTimeout(applySummaryFilter, 200); });

  // inventory
  $('io-validate').addEventListener('click', openValidate);
  $('io-flags').addEventListener('click', (e) => { const b = e.target.closest('[data-go]'); if (b) goFix(b.dataset.go); });
  $('v-pick').addEventListener('change', () => showInventory(Number($('v-pick').value)));
  $('v-filter').addEventListener('click', (e) => { const b = e.target.closest('[data-f]'); if (b) setInventoryFilter(b.dataset.f); });
  let vs;
  $('v-search').addEventListener('input', () => { clearTimeout(vs); vs = setTimeout(applyInventoryFilter, 200); });
  $('v-reset').addEventListener('click', () => {
    $('v-search').value = '';
    tables.inventory?.clearHeaderFilter();
    setInventoryFilter('all');
  });
  $('v-undo').addEventListener('click', undoInventory);

  // products
  $('p-file').addEventListener('change', (e) => e.target.files[0] && previewImport(e.target.files[0]));
  $('i-map').addEventListener('change', () => {
    renderSample();
  });
  $('i-go').addEventListener('click', runImport);
  $('i-cancel').addEventListener('click', cancelImport);
  $('p-add').addEventListener('click', openAddProduct);
  let ps;
  $('p-search').addEventListener('input', () => { clearTimeout(ps); ps = setTimeout(applyProductsFilter, 200); });
  $('p-inactive').addEventListener('change', applyProductsFilter);
  $('p-status').addEventListener('click', (e) => {
    const b = e.target.closest('[data-status]');
    if (!b) return;
    document.querySelectorAll('#p-status button').forEach((x) => x.classList.toggle('active', x === b));
    S.prodStatus = b.dataset.status;
    applyProductsFilter();
  });
  $('p-reset').addEventListener('click', () => {
    $('p-search').value = '';
    $('p-inactive').checked = false;
    S.prodStatus = 'all';
    document.querySelectorAll('#p-status button').forEach((x) => x.classList.toggle('active', x.dataset.status === 'all'));
    tables.products?.clearHeaderFilter();
    applyProductsFilter();
  });
  $('p-wipe').addEventListener('click', wipeProducts);
  $('s-wipe').addEventListener('click', wipeProducts);
  // Drag a CSV file anywhere on the products tab to import it.
  const tp = $('tab-products');
  let dragDepth = 0;
  tp.addEventListener('dragenter', (e) => { if ([...e.dataTransfer.types].includes('Files')) { dragDepth++; $('drop').hidden = false; } });
  tp.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('drop').hidden = true; } });
  tp.addEventListener('dragover', (e) => e.preventDefault());
  tp.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    $('drop').hidden = true;
    const f = e.dataTransfer.files[0];
    if (f) previewImport(f);
  });

  // areas
  $('a-delete').addEventListener('click', () => deleteAreas(tables.areas.getSelectedData().map((a) => a.id)));
  $('a-clear').addEventListener('click', () => tables.areas.deselectRow());
  $('a-delete-all').addEventListener('click', () => deleteAreas(null));
  $('a-add').addEventListener('click', async () => {
    const names = $('a-names').value.split('\n').map((s) => s.trim()).filter(Boolean)
      .map((n) => (S.addParent ? `${S.addParent}${ZSEP}${n}` : n));
    if (!names.length) return;
    try {
      const r = await api('/api/admin/areas', { json: { names } });
      toast(`${r.created.length} ${pl(r.created.length, 'ajoutée', 'ajoutées')}` + (r.skipped.length ? `, ${r.skipped.length} ${pl(r.skipped.length, 'existait déjà', 'existaient déjà')}` : ''), 'good');
      $('a-names').value = '';
      if (typeof ZM !== 'undefined') ZM.loaded = false;
      loadAreas();
    } catch (e) { fail(e); }
  });

  // settings
  $('f-pin').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/admin/pin', { method: 'PUT', json: { pin: $('new-pin').value } });
      $('new-pin').value = '';
      toast('Code d\'accès modifié. Les téléphones doivent saisir le nouveau code.', 'good');
    } catch (err) { fail(err); }
  });
  $('f-reset').addEventListener('submit', async (e) => {
    e.preventDefault();
    if ($('reset-confirm').value.trim().toUpperCase() !== 'SUPPRIMER') return toast('Tapez SUPPRIMER pour confirmer', 'bad');
    if (!(await ask('Les saisies pas encore validées seront effacées. Les inventaires validés restent. Une sauvegarde est écrite avant.', 'Tout effacer', 'Abandonner le comptage en cours ?'))) return;
    try {
      const r = await api('/api/admin/reset-counts', { json: { confirm: 'SUPPRIMER' } });
      $('reset-confirm').value = '';
      toast(`${r.removed} ${pl(r.removed, 'saisie supprimée', 'saisies supprimées')}. Sauvegarde : ${r.backup}`, 'good');
      loadStats();
    } catch (err) { fail(err); }
  });
}

bind();
bindNew();
bindZonePicker();
api('/api/admin/me').then(start).catch(() => showLogin());
