import ExcelJS from 'exceljs';
import { db } from './db.js';

// Counts of the inventory in progress: not deleted, not yet validated.
const LIVE = 'c.deleted_at IS NULL AND c.inventory_id IS NULL';

const sql = {
  product: `
    SELECT p.id AS product_id, p.code, p.designation, p.barcode, p.unit, p.price, p.stock,
           COALESCE(SUM(c.qty), 0) AS qty, COALESCE(-SUM(MIN(c.qty, 0)), 0) AS sold, COUNT(c.id) AS entries,
           COUNT(DISTINCT c.area_id) AS areas, GROUP_CONCAT(DISTINCT a.name) AS area_names,
           GROUP_CONCAT(DISTINCT c.counter) AS counters, p.active
    FROM products p
    LEFT JOIN counts c ON c.product_id = p.id AND ${LIVE}
    LEFT JOIN areas a  ON a.id = c.area_id
    GROUP BY p.id
    HAVING (entries > 0 AND @mode <> 2) OR (entries = 0 AND @mode <> 0)
    UNION ALL
    SELECT NULL, '(inconnu)', 'Code-barres inconnu', c.barcode, '', NULL, NULL,
           SUM(c.qty), -SUM(MIN(c.qty, 0)), COUNT(c.id), COUNT(DISTINCT c.area_id), GROUP_CONCAT(DISTINCT a.name),
           GROUP_CONCAT(DISTINCT c.counter), 1
    FROM counts c LEFT JOIN areas a ON a.id = c.area_id
    WHERE ${LIVE} AND c.product_id IS NULL AND @mode <> 2
    GROUP BY c.barcode
    ORDER BY 2`,
  product_area: `
    SELECT a.name AS area, COALESCE(p.code, '(inconnu)') AS code,
           COALESCE(p.designation, 'Code-barres inconnu') AS designation,
           COALESCE(p.barcode, c.barcode) AS barcode, p.unit, p.price,
           SUM(c.qty) AS qty, -SUM(MIN(c.qty, 0)) AS sold, COUNT(c.id) AS entries, GROUP_CONCAT(DISTINCT c.counter) AS counters
    FROM counts c
    LEFT JOIN products p ON p.id = c.product_id
    LEFT JOIN areas a    ON a.id = c.area_id
    WHERE ${LIVE}
    GROUP BY c.area_id, COALESCE(c.product_id, 'b:' || c.barcode)
    ORDER BY a.sort, a.name COLLATE NOCASE, 2`,
  area: `
    SELECT a.id AS area_id, a.name AS area, a.code AS area_code, COUNT(c.id) AS entries,
           COUNT(DISTINCT COALESCE(c.product_id, 'b:' || c.barcode)) AS products,
           COALESCE(SUM(c.qty), 0) AS qty, COALESCE(SUM(c.qty * p.price), 0) AS value,
           GROUP_CONCAT(DISTINCT c.counter) AS counters,
           MIN(c.counted_at) AS first_at, MAX(c.counted_at) AS last_at
    FROM areas a
    LEFT JOIN counts c   ON c.area_id = a.id AND ${LIVE}
    LEFT JOIN products p ON p.id = c.product_id
    GROUP BY a.id
    HAVING (entries > 0 AND @mode <> 2) OR (entries = 0 AND a.active = 1 AND @mode <> 0)
    ORDER BY a.sort, a.name COLLATE NOCASE`,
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
           p.designation, COALESCE(NULLIF(c.barcode, ''), p.barcode) AS barcode, c.qty, p.unit, p.price,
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
  const stmt = stmts[by];
  if (!stmt || by === 'counts') throw Object.assign(new Error('Regroupement inconnu'), { statusCode: 400 });
  const m = MODES[uncounted && mode === 'counted' ? 'all' : mode] ?? 0;
  const needsParam = sql[by].includes('@mode');
  const rows = needsParam ? stmt.all({ mode: m }) : stmt.all();
  for (const r of rows) {
    if ('price' in r) r.value = r.price === null ? null : round(r.qty * r.price, 2);
    if ('stock' in r) r.diff = r.stock === null ? null : round(r.qty - r.stock);
  }
  return rows;
}

// Column definitions shared by the Excel and CSV exports.
const COLUMNS = {
  product: [
    ['code', 'Code', 16], ['designation', 'Désignation', 40], ['barcode', 'Code-barres', 18], ['unit', 'Unité', 8],
    ['qty', 'Compté (net)', 11], ['sold', 'Ventes', 9], ['stock', 'Attendu', 11], ['diff', 'Écart', 11], ['price', 'Prix', 10],
    ['value', 'Valeur', 12], ['entries', 'Saisies', 9], ['area_names', 'Zones', 30], ['counters', 'Compteurs', 25],
  ],
  product_area: [
    ['area', 'Zone', 20], ['code', 'Code', 16], ['designation', 'Désignation', 40], ['barcode', 'Code-barres', 18],
    ['unit', 'Unité', 8], ['qty', 'Compté (net)', 11], ['sold', 'Ventes', 9], ['price', 'Prix', 10], ['value', 'Valeur', 12],
    ['entries', 'Saisies', 9], ['counters', 'Compteurs', 25],
  ],
  area: [
    ['area', 'Zone', 24], ['area_code', 'Code zone', 12], ['entries', 'Saisies', 9], ['products', 'Articles', 10],
    ['qty', 'Qté totale', 12], ['value', 'Valeur', 12], ['counters', 'Compteurs', 30],
    ['first_at', 'Premier comptage', 20], ['last_at', 'Dernier comptage', 20],
  ],
  counter: [
    ['counter', 'Compteur', 24], ['entries', 'Saisies', 9], ['products', 'Articles', 10], ['qty', 'Qté totale', 12],
    ['value', 'Valeur', 12], ['area_names', 'Zones', 30], ['first_at', 'Premier comptage', 20], ['last_at', 'Dernier comptage', 20],
  ],
  counts: [
    ['id', '#', 8], ['counted_at', 'Date', 20], ['counter', 'Compteur', 18], ['area', 'Zone', 18], ['code', 'Code', 16],
    ['designation', 'Désignation', 40], ['barcode', 'Code-barres', 18], ['qty', 'Qté', 10], ['unit', 'Unité', 8],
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
  ['code', 'Code', 16], ['designation', 'Désignation', 40], ['barcode', 'Code-barres', 18], ['unit', 'Unité', 8],
  ['zone', 'Zones', 24], ['stock', 'Stock', 11], ['price', 'Prix', 10], ['value', 'Valeur', 12], ['counted', 'Compté', 8],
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
