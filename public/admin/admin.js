/* Inventar admin (desktop). Grids are Tabulator (MIT). */
'use strict';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (v) => (v === null || v === undefined || v === '' ? '' : Number(v).toLocaleString('fr-FR', { maximumFractionDigits: 3 }));
const money = (v) => (v === null || v === undefined || v === '' ? '' : Number(v).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const dt = (v) => (v ? new Date(v).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' }) : '');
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
  toastTimer = setTimeout(() => (t.hidden = true), kind === 'bad' ? 5000 : 2500);
}

async function api(path, { method, json, body, headers } = {}) {
  const opts = { method: method || (json !== undefined || body ? 'POST' : 'GET'), headers: { ...headers }, credentials: 'same-origin' };
  if (json !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(json);
  } else if (body) opts.body = body;
  const res = await fetch(path, opts);
  if (res.status === 401 && path !== '/api/admin/login') {
    showLogin();
    throw new Error('Session expirée : veuillez vous reconnecter');
  }
  const data = (res.headers.get('content-type') || '').includes('json') ? await res.json() : null;
  if (!res.ok) throw new Error((data && data.error) || res.statusText);
  return data;
}

const fail = (e) => toast(e.message || String(e), 'bad');

// ------------------------------------------------------------------- state
const S = { areas: [], products: [], counts: [], tab: 'counts', editing: false, loaded: {} };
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
  await loadAreas();
  await ensureTable('counts', buildCountsTable);
  await loadCounts();
  loadStats();
}

function switchTab(tab) {
  S.tab = tab;
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.tab').forEach((s) => (s.hidden = s.id !== 'tab-' + tab));
  if (tab === 'counts') { tables.counts && tables.counts.redraw(); loadCounts(true); }
  if (tab === 'summary') loadSummary();
  if (tab === 'products') loadProducts();
  if (tab === 'areas') loadAreas();
  loadStats();
}

async function loadStats() {
  try {
    const s = await api('/api/admin/stats');
    $('stats').textContent =
      `${num(s.products)} ${pl(s.products, 'article', 'articles')} · ${num(s.areas)} ${pl(s.areas, 'zone', 'zones')} · ` +
      `${num(s.counts)} ${pl(s.counts, 'saisie', 'saisies')} · ${num(s.counted_products)} ${pl(s.counted_products, 'article compté', 'articles comptés')} · ` +
      `${num(s.counters)} ${pl(s.counters, 'compteur', 'compteurs')}` +
      (s.unknown ? ` · ${num(s.unknown)} ${pl(s.unknown, 'inconnu', 'inconnus')}` : '') +
      (s.last_sync ? ` · dernière synchro ${dt(s.last_sync)}` : '');
  } catch {}
}

// ------------------------------------------------------------------ counts
const productKey = (r) => (r.product_id ? 'p' + r.product_id : 'b' + r.scanned);
const groupKeys = {
  product: (r) => (r.product_id ? `${r.code} — ${r.designation || ''}` : `Code-barres inconnu ${r.scanned}`),
  area: (r) => r.area || '(sans zone)',
  counter: (r) => r.counter,
};

function computeFlags(rows) {
  const dup = new Map();
  const exact = new Map();
  for (const r of rows) {
    if (r.deleted_at) continue;
    const k = productKey(r) + '|' + r.area_id;
    dup.set(k, (dup.get(k) || 0) + 1);
    const e = k + '|' + r.counter + '|' + r.qty;
    exact.set(e, (exact.get(e) || 0) + 1);
  }
  for (const r of rows) {
    const k = productKey(r) + '|' + r.area_id;
    r._dup = r.deleted_at ? 0 : dup.get(k) || 0;
    r._exact = r.deleted_at ? false : (exact.get(k + '|' + r.counter + '|' + r.qty) || 0) > 1;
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
    columnDefaults: { headerFilterPlaceholder: 'Filtrer…' },
    selectableRows: true,
    selectableRowsRangeMode: 'click',
    editTriggerEvent: 'dblclick',
    columnCalcs: 'both',
    groupToggleElement: 'header',
    groupHeader,
    initialSort: [{ column: 'counted_at', dir: 'desc' }],
    rowFormatter: (row) => {
      const d = row.getData();
      const el = row.getElement();
      el.classList.toggle('r-deleted', !!d.deleted_at);
      el.classList.toggle('r-unk', !d.product_id && !d.deleted_at);
      el.classList.toggle('r-exact', !!d._exact && !!d.product_id);
      el.classList.toggle('r-dup', d._dup > 1 && !d._exact && !!d.product_id);
    },
    columns: [
      { title: '#', field: 'id', width: 70, sorter: 'number' },
      { title: 'Date', field: 'counted_at', width: 135, formatter: (c) => dt(c.getValue()) },
      { title: 'Compteur', field: 'counter', width: 130, editor: 'input', headerFilter: 'input', cssClass: 'editable' },
      {
        title: 'Zone', field: 'area', width: 150, headerFilter: 'input', cssClass: 'editable',
        editor: 'list', editorParams: () => ({ values: areaNames(), autocomplete: true, listOnEmpty: true }),
      },
      { title: 'Code', field: 'code', width: 120, editor: 'input', headerFilter: 'input', cssClass: 'editable', formatter: (c) => esc(c.getValue() ?? '—') },
      { title: 'Désignation', field: 'designation', minWidth: 180, headerFilter: 'input', formatter: (c) => esc(c.getValue() ?? (c.getData().product_id ? '' : 'Code-barres inconnu')) },
      { title: 'Code-barres', field: '_barcode', width: 130, headerFilter: 'input' },
      {
        title: 'Qté', field: 'qty', width: 90, hozAlign: 'right', sorter: 'number', editor: 'input', cssClass: 'editable',
        formatter: (c) => `<b>${num(c.getValue())}</b>`, bottomCalc: (vals, rows) => rows.filter((r) => !r.deleted_at).reduce((s, r) => s + r.qty, 0), bottomCalcFormatter: (c) => `<b>${num(c.getValue())}</b>`,
      },
      { title: 'Unité', field: 'unit', width: 82 },
      { title: 'Prix', field: 'price', width: 85, hozAlign: 'right', sorter: 'number', formatter: (c) => money(c.getValue()) },
      {
        title: 'Valeur', field: '_value', width: 95, hozAlign: 'right', sorter: 'number', formatter: (c) => money(c.getValue()),
        bottomCalc: (vals, rows) => rows.filter((r) => !r.deleted_at).reduce((s, r) => s + (r._value || 0), 0), bottomCalcFormatter: (c) => money(c.getValue()),
      },
      { title: 'Doubl.', field: '_dup', width: 88, hozAlign: 'center', sorter: 'number', formatter: (c) => (c.getValue() > 1 ? `<span class="badge">×${c.getValue()}</span>` : '') },
      { title: 'Note', field: 'note', minWidth: 120, editor: 'input', headerFilter: 'input', cssClass: 'editable' },
      {
        title: 'Statut', field: 'edited', width: 100, headerSort: false,
        formatter: (c) => {
          const d = c.getData();
          if (d.merged_into) return `<span class="badge del">→ #${d.merged_into}</span>`;
          if (d.deleted_at) return '<span class="badge del">supprimé</span>';
          return d.edited ? '<span class="badge edit">modifié</span>' : '';
        },
      },
    ],
  });
  t.on('rowSelectionChanged', updateSelection);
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
      if (!Number.isFinite(n) || n < 0) { cell.restoreOldValue(); return toast('Quantité invalide', 'bad'); }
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
      fail(e);
    }
  });
  return t;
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
  try {
    const rows = await api('/api/admin/counts' + ($('c-deleted').checked ? '?deleted=1' : ''));
    S.counts = computeFlags(rows);
    await ensureTable('counts', buildCountsTable);
    await tables.counts.replaceData(S.counts);
    applyCountsFilter();
    updateSelection();
  } catch (e) {
    if (!quiet) fail(e);
  }
}

function applyCountsFilter() {
  const t = tables.counts;
  const q = searchTests($('c-search').value);
  const dups = $('c-dups').checked;
  const unknown = $('c-unknown').checked;
  if (!q.length && !dups && !unknown) return t.clearFilter();
  t.setFilter((r) => {
    if (dups && !(r._dup > 1)) return false;
    if (unknown && r.product_id) return false;
    if (q.length) {
      const h = norm([r.id, r.counter, r.area, r.code, r.designation, r._barcode, r.note].join(SEP));
      for (const test of q) if (!test(h)) return false;
    }
    return true;
  });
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
  $('c-sel').textContent = sel.length
    ? `${sel.length} ${pl(sel.length, 'sélectionnée', 'sélectionnées')} · Σ qté ${num(live.reduce((s, r) => s + r.qty, 0))}`
    : 'Aucune ligne sélectionnée (clic sur les lignes, Maj+clic pour une plage ; double-clic sur une cellule pour la modifier)';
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
  $('m-area').innerHTML = S.areas.map((a) => `<option value="${a.id}" ${String(a.id) === best ? 'selected' : ''}>${esc(a.name)}${a.active ? '' : ' (inactive)'}</option>`).join('');
  $('m-qty').value = String(total).replace('.', ',');
  $('d-merge').returnValue = '';
  $('d-merge').showModal();
  $('d-merge').onclose = async () => {
    if ($('d-merge').returnValue !== 'ok') return;
    const qty = parseNum($('m-qty').value);
    if (!Number.isFinite(qty) || qty < 0) return toast('Quantité invalide', 'bad');
    try {
      const r = await api('/api/admin/counts/merge', { json: { ids: sel.map((x) => x.id), area_id: Number($('m-area').value), qty } });
      toast(`Regroupé dans la saisie #${r.id}`, 'good');
      await loadCounts();
      loadStats();
    } catch (e) { fail(e); }
  };
}

async function deleteSelected() {
  const sel = selected().filter((r) => !r.deleted_at);
  if (!sel.length) return;
  if (!confirm(`Supprimer ${sel.length} ${pl(sel.length, 'saisie', 'saisies')} ? (Restauration possible via « Afficher les supprimés ».)`)) return;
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
  if (merged.length && !confirm(`${merged.length} ${pl(merged.length, 'de ces saisies a été regroupée', 'de ces saisies ont été regroupées')} dans une autre saisie. Les restaurer peut compter en double, sauf si vous supprimez la saisie regroupée. Continuer ?`)) return;
  try {
    const r = await api('/api/admin/counts/restore', { json: { ids: sel.map((x) => x.id) } });
    toast(`${r.restored} ${pl(r.restored, 'restaurée', 'restaurées')}`, 'good');
    await loadCounts();
    loadStats();
  } catch (e) { fail(e); }
}

async function openAdd() {
  $('e-area').innerHTML = S.areas.filter((a) => a.active).map((a) => `<option value="${a.id}">${esc(a.name)}</option>`).join('');
  if (!S.products.length) { try { S.products = await api('/api/admin/products'); } catch {} }
  $('dl-products').innerHTML = S.products.length <= 3000
    ? S.products.filter((p) => p.active).map((p) => `<option value="${esc(p.code)}">${esc(p.designation)}</option>`).join('')
    : '';
  $('f-add').reset();
  $('e-counter').value = 'admin';
  $('d-add').returnValue = '';
  $('d-add').showModal();
  $('d-add').onclose = async () => {
    if ($('d-add').returnValue !== 'ok') return;
    try {
      const r = await api('/api/admin/counts', {
        json: { product: $('e-product').value, area_id: Number($('e-area').value), qty: parseNum($('e-qty').value), counter: $('e-counter').value, note: $('e-note').value },
      });
      toast(`Saisie #${r.id} ajoutée`, 'good');
      await loadCounts();
      loadStats();
    } catch (e) { fail(e); }
  };
}

// Auto-refresh, but never while the admin is selecting, editing or in a dialog.
setInterval(() => {
  if (S.tab !== 'counts' || !$('c-auto').checked || S.editing || document.hidden) return;
  if (selected().length || document.querySelector('dialog[open]')) return;
  loadCounts(true);
  loadStats();
}, 15000);

// ----------------------------------------------------------------- summary
const SUMMARY_COLS = {
  product: () => [
    { title: 'Code', field: 'code', width: 130 },
    { title: 'Désignation', field: 'designation', minWidth: 200 },
    { title: 'Code-barres', field: 'barcode', width: 140 },
    { title: 'Unité', field: 'unit', width: 82 },
    numCol('Compté', 'qty', true),
    numCol('Attendu', 'stock'),
    { ...numCol('Écart', 'diff'), formatter: (c) => { const v = c.getValue(); c.getElement().classList.toggle('neg', v < 0); c.getElement().classList.toggle('pos', v > 0); return v === null ? '' : (v > 0 ? '+' : '') + num(v); } },
    moneyCol('Prix', 'price'),
    moneyCol('Valeur', 'value', true),
    numCol('Saisies', 'entries', true),
    { title: 'Zones', field: 'area_names', minWidth: 140 },
    { title: 'Compteurs', field: 'counters', minWidth: 120 },
  ],
  product_area: () => [
    { title: 'Zone', field: 'area', width: 150 },
    { title: 'Code', field: 'code', width: 130 },
    { title: 'Désignation', field: 'designation', minWidth: 200 },
    { title: 'Code-barres', field: 'barcode', width: 140 },
    { title: 'Unité', field: 'unit', width: 82 },
    numCol('Compté', 'qty', true),
    moneyCol('Prix', 'price'),
    moneyCol('Valeur', 'value', true),
    numCol('Saisies', 'entries', true),
    { title: 'Compteurs', field: 'counters', minWidth: 120 },
  ],
  area: () => [
    { title: 'Zone', field: 'area', minWidth: 160 },
    { title: 'Code', field: 'area_code', width: 90 },
    numCol('Saisies', 'entries', true),
    numCol('Articles', 'products'),
    numCol('Qté totale', 'qty', true),
    moneyCol('Valeur', 'value', true),
    { title: 'Compteurs', field: 'counters', minWidth: 150 },
    { title: 'Premier comptage', field: 'first_at', width: 150, formatter: (c) => dt(c.getValue()) },
    { title: 'Dernier comptage', field: 'last_at', width: 150, formatter: (c) => dt(c.getValue()) },
  ],
  counter: () => [
    { title: 'Compteur', field: 'counter', minWidth: 160 },
    numCol('Saisies', 'entries', true),
    numCol('Articles', 'products'),
    numCol('Qté totale', 'qty', true),
    moneyCol('Valeur', 'value', true),
    { title: 'Zones', field: 'area_names', minWidth: 150 },
    { title: 'Premier comptage', field: 'first_at', width: 150, formatter: (c) => dt(c.getValue()) },
    { title: 'Dernier comptage', field: 'last_at', width: 150, formatter: (c) => dt(c.getValue()) },
  ],
};
function numCol(title, field, sum) {
  return { title, field, width: 115, hozAlign: 'right', sorter: 'number', formatter: (c) => num(c.getValue()), ...(sum ? { bottomCalc: 'sum', bottomCalcFormatter: (c) => `<b>${num(c.getValue())}</b>` } : {}) };
}
function moneyCol(title, field, sum) {
  return { title, field, width: 105, hozAlign: 'right', sorter: 'number', formatter: (c) => money(c.getValue()), ...(sum ? { bottomCalc: 'sum', bottomCalcFormatter: (c) => `<b>${money(c.getValue())}</b>` } : {}) };
}

async function loadSummary() {
  const by = $('s-by').value;
  const unc = $('s-uncounted').checked && (by === 'product' || by === 'area');
  $('s-unc-wrap').hidden = !(by === 'product' || by === 'area');
  $('s-csv').href = `/api/admin/export.csv?by=${by}${unc ? '&uncounted=1' : ''}`;
  try {
    const rows = await api(`/api/admin/summary?by=${by}${unc ? '&uncounted=1' : ''}`);
    if (tables.summary) tables.summary.destroy();
    tables.summary = new Tabulator('#grid-summary', {
      height: '100%',
      layout: 'fitColumns',
      data: rows,
      placeholder: 'Rien n\'a encore été compté',
      columns: SUMMARY_COLS[by](),
      columnCalcs: 'both',
      groupBy: by === 'product_area' ? 'area' : false,
      groupHeader: (v, count, data) => `${esc(v || '(sans zone)')} <span class="muted">(${count} ${pl(count, 'article', 'articles')})</span><span class="gsum">Σ ${num(data.reduce((s, r) => s + r.qty, 0))}</span>`,
    });
    tables.summary.on('tableBuilt', applySummaryFilter);
  } catch (e) { fail(e); }
}

function applySummaryFilter() {
  const t = tables.summary;
  if (!t) return;
  const q = searchTests($('s-search').value);
  if (!q.length) return t.clearFilter();
  t.setFilter((r) => { const h = norm(Object.values(r).join(SEP)); return q.every((test) => test(h)); });
}

// ---------------------------------------------------------------- products
async function loadProducts() {
  try {
    S.products = await api('/api/admin/products');
    await ensureTable('products', buildProductsTable);
    await tables.products.replaceData(S.products);
    applyProductsFilter();
    const inactive = S.products.filter((p) => !p.active).length;
    const active = S.products.length - inactive;
    $('p-info').textContent = `${num(active)} ${pl(active, 'article actif', 'articles actifs')}` + (inactive ? `, ${num(inactive)} ${pl(inactive, 'inactif', 'inactifs')}` : '');
  } catch (e) { fail(e); }
}

async function buildProductsTable() {
  const t = await makeTable('#grid-products', {
    height: '100%',
    layout: 'fitColumns',
    index: 'id',
    placeholder: 'Aucun article : importez un fichier CSV',
    columnDefaults: { headerFilterPlaceholder: 'Filtrer…' },
    editTriggerEvent: 'dblclick',
    rowFormatter: (row) => row.getElement().classList.toggle('r-deleted', !row.getData().active),
    columns: [
      { title: 'Code', field: 'code', width: 140, editor: 'input', headerFilter: 'input', cssClass: 'editable' },
      { title: 'Désignation', field: 'designation', minWidth: 220, editor: 'input', headerFilter: 'input', cssClass: 'editable' },
      { title: 'Code(s)-barres', field: 'barcode', width: 180, editor: 'input', headerFilter: 'input', cssClass: 'editable', formatter: (c) => esc((c.getValue() || '').replace(/\|/g, ' | ')) },
      { title: 'Prix', field: 'price', width: 90, hozAlign: 'right', sorter: 'number', editor: 'input', cssClass: 'editable', formatter: (c) => money(c.getValue()) },
      { title: 'Unité', field: 'unit', width: 82, editor: 'input', cssClass: 'editable' },
      { title: 'Attendu', field: 'stock', width: 110, hozAlign: 'right', sorter: 'number', editor: 'input', cssClass: 'editable', formatter: (c) => num(c.getValue()) },
      { title: 'Saisies', field: 'entries', width: 95, hozAlign: 'right', sorter: 'number' },
      {
        title: 'Infos compl.', field: 'extra', minWidth: 140, headerSort: false,
        formatter: (c) => { try { const o = JSON.parse(c.getValue() || 'null'); return o ? esc(Object.entries(o).map(([k, v]) => `${k}: ${v}`).join(' · ')) : ''; } catch { return ''; } },
      },
      {
        title: 'Actif', field: 'active', width: 90, hozAlign: 'center', formatter: 'tickCross',
        cellClick: (e, cell) => patchProduct(cell, { active: !cell.getValue() }),
      },
      {
        title: '', width: 44, headerSort: false, hozAlign: 'center', formatter: () => '🗑',
        cellClick: async (e, cell) => {
          const p = cell.getRow().getData();
          if (!confirm(`Supprimer l'article ${p.code} ?` + (p.entries ? ' Il a des comptages : il sera seulement désactivé.' : ''))) return;
          try {
            const r = await api(`/api/admin/products/${p.id}`, { method: 'DELETE' });
            toast(r.deactivated ? 'Article désactivé (il a des comptages)' : 'Article supprimé', 'good');
            loadProducts();
          } catch (err) { fail(err); }
        },
      },
    ],
  });
  t.on('cellEdited', (cell) => patchProduct(cell, { [cell.getField()]: cell.getValue() }));
  return t;
}

async function patchProduct(cell, body) {
  const row = cell.getRow();
  try {
    const p = await api(`/api/admin/products/${row.getData().id}`, { method: 'PATCH', json: body });
    row.update({ ...p, entries: row.getData().entries });
    row.reformat();
    toast('Enregistré', 'good');
  } catch (e) {
    if (cell.getOldValue && cell.getOldValue() !== undefined && cell.getField() in body) cell.restoreOldValue();
    fail(e);
  }
}

function applyProductsFilter() {
  const t = tables.products;
  const q = searchTests($('p-search').value);
  const inactive = $('p-inactive').checked;
  t.setFilter((r) => {
    if (!inactive && !r.active) return false;
    if (!q.length) return true;
    const h = norm([r.code, r.designation, r.barcode, r.extra || ''].join(SEP));
    return q.every((test) => test(h));
  });
}

let importFile = null;
let preview = null;

async function previewImport(file) {
  importFile = file;
  try {
    preview = await api('/api/admin/products/preview', { body: file, headers: { 'Content-Type': 'text/csv' } });
  } catch (e) { $('p-file').value = ''; return fail(e); }
  const labels = { code: 'Code *', designation: 'Désignation', barcode: 'Code-barres', price: 'Prix', unit: 'Unité', stock: 'Stock attendu' };
  $('i-file').textContent = `« ${file.name} »`;
  $('i-meta').textContent = `${num(preview.rowCount)} lignes · ${preview.headers.length} colonnes · encodage ${preview.encoding} · séparateur « ${preview.delimiter === '\t' ? 'TAB' : preview.delimiter} »`;
  $('i-map').innerHTML = preview.fields
    .map((f) => `<label>${labels[f] || f}<select data-field="${f}"><option value="-1">—</option>${preview.headers.map((h, i) => `<option value="${i}" ${preview.mapping[f] === i ? 'selected' : ''}>${esc(h || `(colonne ${i + 1})`)}</option>`).join('')}</select></label>`)
    .join('');
  renderSample();
  $('i-warn').innerHTML = preview.warnings.map((w) => `<div class="warn">⚠ ${esc(w)}</div>`).join('');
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
  if (deactivate && !confirm('Les articles absents de ce fichier seront désactivés. Continuer ?')) return;
  $('i-go').disabled = true;
  try {
    const r = await api(`/api/admin/products/import?mapping=${encodeURIComponent(JSON.stringify(mapping))}${deactivate ? '&deactivate=1' : ''}`, {
      body: importFile,
      headers: { 'Content-Type': 'text/csv' },
    });
    toast(`Importation : ${r.inserted} ${pl(r.inserted, 'nouveau', 'nouveaux')}, ${r.updated} ${pl(r.updated, 'mis à jour', 'mis à jour')}${r.skipped ? `, ${r.skipped} ${pl(r.skipped, 'ignoré', 'ignorés')}` : ''}${r.deactivated ? `, ${r.deactivated} ${pl(r.deactivated, 'désactivé', 'désactivés')}` : ''}`, 'good');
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

function openAddProduct() {
  $('f-product').reset();
  $('d-product').returnValue = '';
  $('d-product').showModal();
  $('d-product').onclose = async () => {
    if ($('d-product').returnValue !== 'ok') return;
    try {
      await api('/api/admin/products', {
        json: { code: $('n-code').value, designation: $('n-designation').value, barcode: $('n-barcode').value, price: $('n-price').value, unit: $('n-unit').value, stock: $('n-stock').value },
      });
      toast('Article ajouté', 'good');
      loadProducts();
    } catch (e) { fail(e); }
  };
}

// ------------------------------------------------------------------- areas
async function loadAreas() {
  try {
    S.areas = await api('/api/admin/areas');
    if (S.tab === 'areas') {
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
    rowFormatter: (row) => row.getElement().classList.toggle('r-deleted', !row.getData().active),
    columns: [
      { title: 'Ordre', field: 'sort', width: 80, sorter: 'number', editor: 'number', cssClass: 'editable' },
      { title: 'Nom', field: 'name', minWidth: 200, editor: 'input', headerFilter: 'input', cssClass: 'editable' },
      { title: 'Code', field: 'code', width: 120, editor: 'input', cssClass: 'editable' },
      { title: 'Saisies', field: 'entries', width: 90, hozAlign: 'right', sorter: 'number' },
      { title: 'Active', field: 'active', width: 90, hozAlign: 'center', formatter: 'tickCross', cellClick: (e, cell) => patchArea(cell, { active: !cell.getValue() }) },
      {
        title: '', width: 44, headerSort: false, hozAlign: 'center', formatter: () => '🗑',
        cellClick: async (e, cell) => {
          const a = cell.getRow().getData();
          if (!confirm(`Supprimer la zone « ${a.name} » ?` + (a.entries ? ' Elle a des comptages : elle sera seulement désactivée.' : ''))) return;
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
  return t;
}

async function patchArea(cell, body) {
  try {
    await api(`/api/admin/areas/${cell.getRow().getData().id}`, { method: 'PATCH', json: body });
    toast('Enregistré', 'good');
    loadAreas();
  } catch (e) {
    if (cell.getField() in body && 'restoreOldValue' in cell) cell.restoreOldValue();
    fail(e);
  }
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
  $('c-dups').addEventListener('change', applyCountsFilter);
  $('c-unknown').addEventListener('change', applyCountsFilter);
  $('c-deleted').addEventListener('change', () => loadCounts());
  $('c-refresh').addEventListener('click', () => { loadCounts(); loadStats(); });
  $('c-add').addEventListener('click', openAdd);
  $('c-csv').addEventListener('click', () => tables.counts.download('csv', `comptages-vue-${new Date().toISOString().slice(0, 10)}.csv`, { delimiter: ';', bom: true }));
  $('c-merge').addEventListener('click', openMerge);
  $('c-delete').addEventListener('click', deleteSelected);
  $('c-restore').addEventListener('click', restoreSelected);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Delete' && S.tab === 'counts' && !S.editing && !document.querySelector('dialog[open]') && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) deleteSelected();
    if (e.key === 'Escape' && S.tab === 'counts' && !S.editing && !document.querySelector('dialog[open]')) tables.counts.deselectRow();
  });

  // summary
  $('s-by').addEventListener('change', loadSummary);
  $('s-uncounted').addEventListener('change', loadSummary);
  $('s-refresh').addEventListener('click', loadSummary);
  let ss;
  $('s-search').addEventListener('input', () => { clearTimeout(ss); ss = setTimeout(applySummaryFilter, 200); });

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

  // areas
  $('a-add').addEventListener('click', async () => {
    const names = $('a-names').value.split('\n').map((s) => s.trim()).filter(Boolean);
    if (!names.length) return;
    try {
      const r = await api('/api/admin/areas', { json: { names } });
      toast(`${r.created.length} ${pl(r.created.length, 'ajoutée', 'ajoutées')}` + (r.skipped.length ? `, ${r.skipped.length} ${pl(r.skipped.length, 'existait déjà', 'existaient déjà')}` : ''), 'good');
      $('a-names').value = '';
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
    if (!confirm('Vraiment supprimer TOUS les comptages ?')) return;
    try {
      const r = await api('/api/admin/reset-counts', { json: { confirm: 'SUPPRIMER' } });
      $('reset-confirm').value = '';
      toast(`${r.removed} ${pl(r.removed, 'saisie supprimée', 'saisies supprimées')}. Sauvegarde : ${r.backup}`, 'good');
      loadStats();
    } catch (err) { fail(err); }
  });
}

bind();
api('/api/admin/me').then(start).catch(() => showLogin());
