import ExcelJS from 'exceljs';
import { db } from './db.js';
import { areaIndex, treeSort } from './zones.js';

// Counts of the inventory in progress: not deleted, not yet validated.
const LIVE = 'c.deleted_at IS NULL AND c.inventory_id IS NULL';

const sql = {
  product: `
    SELECT p.id AS product_id, p.code, p.designation, p.barcode, p.supplier_code, p.unit, p.price, p.stock,
           COALESCE(SUM(c.qty), 0) AS qty, COALESCE(-SUM(MIN(c.qty, 0)), 0) AS sold, COUNT(c.id) AS entries,
           COUNT(DISTINCT c.area_id) AS areas, GROUP_CONCAT(DISTINCT a.name) AS area_names,
           GROUP_CONCAT(DISTINCT c.counter) AS counters, p.active
    FROM products p
    LEFT JOIN counts c ON c.product_id = p.id AND ${LIVE}
    LEFT JOIN areas a  ON a.id = c.area_id
    GROUP BY p.id
    HAVING (entries > 0 AND @mode <> 2) OR (entries = 0 AND @mode <> 0)
    UNION ALL
    SELECT NULL, '(inconnu)', 'Code-barres inconnu', c.barcode, '', '', NULL, NULL,
           SUM(c.qty), -SUM(MIN(c.qty, 0)), COUNT(c.id), COUNT(DISTINCT c.area_id), GROUP_CONCAT(DISTINCT a.name),
           GROUP_CONCAT(DISTINCT c.counter), 1
    FROM counts c LEFT JOIN areas a ON a.id = c.area_id
    WHERE ${LIVE} AND c.product_id IS NULL AND @mode <> 2
    GROUP BY c.barcode
    ORDER BY 2`,
  product_area: `
    SELECT a.name AS area, COALESCE(p.code, '(inconnu)') AS code,
           COALESCE(p.designation, 'Code-barres inconnu') AS designation,
           COALESCE(p.barcode, c.barcode) AS barcode, p.supplier_code, p.unit, p.price,
           SUM(c.qty) AS qty, -SUM(MIN(c.qty, 0)) AS sold, COUNT(c.id) AS entries, GROUP_CONCAT(DISTINCT c.counter) AS counters,
           -- expected in this zone; unknown when none of the product's stock has a zone
           CASE WHEN c.area_id IS NOT NULL AND EXISTS (SELECT 1 FROM zone_stock z2 WHERE z2.product_id = c.product_id)
                THEN COALESCE(z.qty, 0) END AS stock
    FROM counts c
    LEFT JOIN products p   ON p.id = c.product_id
    LEFT JOIN areas a      ON a.id = c.area_id
    LEFT JOIN zone_stock z ON z.product_id = c.product_id AND z.area_id = c.area_id
    WHERE ${LIVE}
    GROUP BY c.area_id, COALESCE(c.product_id, 'b:' || c.barcode)
    ORDER BY a.sort, a.name COLLATE NOCASE, 2`,
  // per zone and product; the zone view adds up each zone with its sub-zones (areaSummary)
  area_product: `
    SELECT c.area_id, COALESCE(c.product_id, 'b:' || c.barcode) AS pk, COUNT(c.id) AS entries,
           SUM(c.qty) AS qty, COALESCE(SUM(c.qty * p.price), 0) AS value, GROUP_CONCAT(DISTINCT c.counter) AS counters,
           MIN(c.counted_at) AS first_at, MAX(c.counted_at) AS last_at
    FROM counts c
    LEFT JOIN products p ON p.id = c.product_id
    WHERE ${LIVE} AND c.area_id IS NOT NULL
    GROUP BY c.area_id, pk`,
  areas: 'SELECT id, name, code, sort, active FROM areas',
  counter: `
    SELECT c.counter, COUNT(c.id) AS entries,
           COUNT(DISTINCT COALESCE(c.product_id, 'b:' || c.barcode)) AS products,
           SUM(c.qty) AS qty, COALESCE(SUM(c.qty * p.price), 0) AS value,
           GROUP_CONCAT(DISTINCT a.name) AS area_names,
           MIN(c.counted_at) AS first_at, MAX(c.counted_at) AS last_at
    FROM counts c
    LEFT JOIN products p ON p.id = c.product_id
    LEFT JOIN areas a    ON a.id = c.area_id
    WHERE ${LIVE}
    GROUP BY c.counter
    ORDER BY c.counter COLLATE NOCASE`,
  counts: `
    SELECT c.id, c.counted_at, c.counter, a.name AS area, COALESCE(p.code, '(inconnu)') AS code,
           p.designation, COALESCE(NULLIF(c.barcode, ''), p.barcode) AS barcode, p.supplier_code, c.qty, p.unit, p.price,
           c.qty * p.price AS value, c.note
    FROM counts c
    LEFT JOIN products p ON p.id = c.product_id
    LEFT JOIN areas a    ON a.id = c.area_id
    WHERE ${LIVE}
    ORDER BY c.counted_at`,
};

const stmts = Object.fromEntries(Object.entries(sql).map(([k, s]) => [k, db.prepare(s)]));

const round = (n, d = 4) => (n === null || n === undefined ? null : Math.round(n * 10 ** d) / 10 ** d);

const MODES = { counted: 0, all: 1, uncounted: 2 };

/**
 * mode: 'counted' (default), 'all' (counted + not counted) or 'uncounted' (only what has no count).
 * Only the product and area views know about uncounted rows; the others always show counted rows.
 */
export function summary(by, { mode = 'counted', uncounted = false } = {}) {
  const m = MODES[uncounted && mode === 'counted' ? 'all' : mode] ?? 0;
  if (by === 'area') return areaSummary(m);
  const stmt = stmts[by];
  if (!stmt || !SUMMARIES.has(by)) throw Object.assign(new Error('Regroupement inconnu'), { statusCode: 400 });
  const needsParam = sql[by].includes('@mode');
  const rows = needsParam ? stmt.all({ mode: m }) : stmt.all();
  for (const r of rows) {
    if ('price' in r) r.value = r.price === null ? null : round(r.qty * r.price, 2);
    if ('stock' in r) r.diff = r.stock === null ? null : round(r.qty - r.stock);
  }
  return rows;
}

const SUMMARIES = new Set(['product', 'product_area', 'counter']);

/**
 * One row per zone, in tree order. A zone's figures include its sub-zones ("Réserve" sums
 * "Réserve / Allée 1"…); own_* are the zone's own figures, subzones the number of zones below it.
 * Summing a column over all rows counts the sub-zones twice: add up own_* for that.
 */
function areaSummary(mode) {
  const areas = treeSort(stmts.areas.all());
  const idx = areaIndex(areas);
  const byArea = new Map();
  for (const r of stmts.area_product.all()) {
    if (!byArea.has(r.area_id)) byArea.set(r.area_id, []);
    byArea.get(r.area_id).push(r);
  }
  const out = [];
  for (const a of areas) {
    const ids = idx.subtree(a.id);
    const products = new Set();
    const counters = new Set();
    const t = { entries: 0, qty: 0, value: 0, first_at: null, last_at: null };
    const own = { entries: 0, qty: 0, value: 0, products: new Set(), counters: new Set(), last_at: null };
    for (const id of ids) {
      for (const r of byArea.get(id) || []) {
        t.entries += r.entries; t.qty += r.qty; t.value += r.value;
        if (id === a.id) {
          own.entries += r.entries; own.qty += r.qty; own.value += r.value; own.products.add(r.pk);
          for (const c of String(r.counters ?? '').split(',')) if (c) own.counters.add(c);
          if (!own.last_at || r.last_at > own.last_at) own.last_at = r.last_at;
        }
        products.add(r.pk);
        for (const c of String(r.counters ?? '').split(',')) if (c) counters.add(c);
        if (!t.first_at || r.first_at < t.first_at) t.first_at = r.first_at;
        if (!t.last_at || r.last_at > t.last_at) t.last_at = r.last_at;
      }
    }
    const keep = t.entries > 0 ? mode !== MODES.uncounted : a.active === 1 && mode !== MODES.counted;
    if (!keep) continue;
    out.push({
      area_id: a.id, area: a.name, area_code: a.code, entries: t.entries, products: products.size,
      qty: round(t.qty), value: round(t.value, 2), counters: [...counters].join(',') || null,
      first_at: t.first_at, last_at: t.last_at, subzones: ids.length - 1,
      own_entries: own.entries, own_qty: round(own.qty), own_value: round(own.value, 2), own_products: own.products.size,
      own_counters: [...own.counters].join(',') || null, own_last_at: own.last_at,
    });
  }
  return out;
}

// Column definitions shared by the Excel and CSV exports.
const COLUMNS = {
  product: [
    ['code', 'Code', 16], ['designation', 'Désignation', 40], ['barcode', 'Code-barres', 18], ['supplier_code', 'Code fournisseur', 18],
    ['unit', 'Unité', 8], ['qty', 'Compté (net)', 11], ['sold', 'Ventes', 9], ['stock', 'Attendu', 11], ['diff', 'Écart', 11], ['price', 'Prix', 10],
    ['value', 'Valeur', 12], ['entries', 'Saisies', 9], ['area_names', 'Zones', 30], ['counters', 'Compteurs', 25],
  ],
  product_area: [
    ['area', 'Zone', 20], ['code', 'Code', 16], ['designation', 'Désignation', 40], ['barcode', 'Code-barres', 18], ['supplier_code', 'Code fournisseur', 18],
    ['unit', 'Unité', 8], ['qty', 'Compté (net)', 11], ['sold', 'Ventes', 9], ['stock', 'Attendu (zone)', 11], ['diff', 'Écart', 11],
    ['price', 'Prix', 10], ['value', 'Valeur', 12], ['entries', 'Saisies', 9], ['counters', 'Compteurs', 25],
  ],
  area: [
    ['area', 'Zone', 24], ['area_code', 'Code zone', 12], ['subzones', 'Sous-zones', 10], ['entries', 'Saisies', 9], ['products', 'Articles', 10],
    ['qty', 'Qté totale', 12], ['value', 'Valeur', 12], ['own_entries', 'Saisies (zone seule)', 12], ['own_qty', 'Qté (zone seule)', 12],
    ['counters', 'Compteurs', 30],
    ['first_at', 'Premier comptage', 20], ['last_at', 'Dernier comptage', 20],
  ],
  counter: [
    ['counter', 'Compteur', 24], ['entries', 'Saisies', 9], ['products', 'Articles', 10], ['qty', 'Qté totale', 12],
    ['value', 'Valeur', 12], ['area_names', 'Zones', 30], ['first_at', 'Premier comptage', 20], ['last_at', 'Dernier comptage', 20],
  ],
  counts: [
    ['id', '#', 8], ['counted_at', 'Date', 20], ['counter', 'Compteur', 18], ['area', 'Zone', 18], ['code', 'Code', 16],
    ['designation', 'Désignation', 40], ['barcode', 'Code-barres', 18], ['supplier_code', 'Code fournisseur', 18], ['qty', 'Qté', 10], ['unit', 'Unité', 8],
    ['price', 'Prix', 10], ['value', 'Valeur', 12], ['note', 'Note', 30],
  ],
};

const SHEETS = [
  ['product', 'Par article'],
  ['product_area', 'Par article et zone'],
  ['area', 'Par zone'],
  ['counter', 'Par compteur'],
  ['counts', 'Toutes les saisies'],
];

const DATES = new Set(['counted_at', 'first_at', 'last_at']);

export async function buildWorkbook() {
  const wb = new ExcelJS.Workbook();
  wb.created = new Date();
  for (const [key, title] of SHEETS) {
    const rows = key === 'counts' ? stmts.counts.all() : summary(key, { mode: key === 'product' ? 'all' : 'counted' });
    const ws = wb.addWorksheet(title, { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = COLUMNS[key].map(([k, header, width]) => ({
      key: k,
      header,
      width,
      style: k === 'price' ? { numFmt: '#,##0.000' } : k === 'value' ? { numFmt: '#,##0.00' } : DATES.has(k) ? { numFmt: 'dd/mm/yyyy hh:mm' } : {},
    }));
    for (const r of rows) {
      const out = {};
      for (const [k] of COLUMNS[key]) {
        const v = r[k];
        out[k] = DATES.has(k) && v ? new Date(v) : k === 'barcode' && v ? String(v).replace(/\|/g, ', ') : v;
      }
      ws.addRow(out);
    }
    ws.getRow(1).font = { bold: true };
    ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF5' } };
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: COLUMNS[key].length } };
  }
  return wb.xlsx.writeBuffer();
}

/** Semicolon CSV with BOM: opens correctly in Excel with European locales and imports into most ERPs. */
export function summaryCsv(by, opts) {
  const cols = COLUMNS[by] ? COLUMNS[by] : COLUMNS.product;
  const rows = by === 'counts' ? stmts.counts.all() : summary(by, opts);
  const esc = (v) => {
    if (v === null || v === undefined) return '';
    const s = typeof v === 'number' ? String(v).replace('.', ',') : String(v);
    return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [cols.map(([, h]) => h).join(';')];
  for (const r of rows) lines.push(cols.map(([k]) => esc(r[k])).join(';'));
  return '﻿' + lines.join('\r\n') + '\r\n';
}

// ------------------------------------------------------- validated inventory
const INVENTORY_COLUMNS = [
  ['code', 'Code', 16], ['designation', 'Désignation', 40], ['barcode', 'Code-barres', 18], ['supplier_code', 'Code fournisseur', 18],
  ['unit', 'Unité', 8], ['zone', 'Zones', 24], ['stock', 'Stock', 11], ['price', 'Prix', 10], ['value', 'Valeur', 12], ['counted', 'Compté', 8],
  ['qty', 'Compté (net)', 11], ['sold', 'Ventes', 9], ['prev_stock', 'Stock avant', 11], ['diff', 'Écart', 11],
  ['entries', 'Saisies', 9],
];
const UNCOUNTED_LABEL = { zero: 'mis à 0', keep: 'stock conservé' };

function inventoryRow(l) {
  const value = l.stock === null || l.price === null ? null : round(l.stock * l.price, 2);
  const diff = l.stock === null || l.prev_stock === null ? null : round(l.stock - l.prev_stock);
  return { ...l, value, diff, counted: l.counted ? 'oui' : 'non', barcode: l.barcode ? l.barcode.replace(/\|/g, ', ') : '' };
}

export async function inventoryWorkbook(inv, lines) {
  const wb = new ExcelJS.Workbook();
  wb.created = new Date();
  const ws = wb.addWorksheet('Inventaire', { views: [{ state: 'frozen', ySplit: 4 }] });
  ws.addRow([inv.name]).font = { bold: true, size: 14 };
  const meta = ws.addRow([
    'Validé le',
    new Date(inv.validated_at),
    `${inv.counted} / ${inv.products} articles comptés · non comptés : ${UNCOUNTED_LABEL[inv.uncounted] || inv.uncounted}`,
  ]);
  meta.getCell(2).numFmt = 'dd/mm/yyyy hh:mm';
  ws.addRow([]);
  const header = ws.addRow(INVENTORY_COLUMNS.map(([, h]) => h));
  header.font = { bold: true };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF5' } };
  INVENTORY_COLUMNS.forEach(([k, , width], i) => {
    const col = ws.getColumn(i + 1);
    col.width = width;
    if (k === 'price') col.numFmt = '#,##0.000';
    if (k === 'value') col.numFmt = '#,##0.00';
  });
  for (const l of lines) {
    const r = inventoryRow(l);
    ws.addRow(INVENTORY_COLUMNS.map(([k]) => r[k]));
  }
  const total = ws.addRow(INVENTORY_COLUMNS.map(([k]) => (k === 'code' ? 'Total' : k === 'stock' ? inv.qty : k === 'value' ? inv.value : null)));
  total.font = { bold: true };
  ws.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: INVENTORY_COLUMNS.length } };
  return wb.xlsx.writeBuffer();
}

export function inventoryCsv(lines) {
  const esc = (v) => {
    if (v === null || v === undefined) return '';
    const s = typeof v === 'number' ? String(v).replace('.', ',') : String(v);
    return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const out = [INVENTORY_COLUMNS.map(([, h]) => h).join(';')];
  for (const l of lines) {
    const r = inventoryRow(l);
    out.push(INVENTORY_COLUMNS.map(([k]) => esc(r[k])).join(';'));
  }
  return '﻿' + out.join('\r\n') + '\r\n';
}
