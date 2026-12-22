import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { db, settings, nowIso, bumpProductsVersion, backupTo, tagged } from '../db.js';
import { config } from '../config.js';
import {
  checkAdminPassword,
  issueAdminToken,
  requireAdmin,
  setCounterPin,
  isBlocked,
  recordFail,
  clearFails,
  ADMIN_COOKIE,
  ADMIN_COOKIE_MAX_AGE,
} from '../auth.js';
import { readCsvBuffer, suggestMapping, inspectRows, parseNumber, cleanBarcodes, zoneKey, splitZones, cleanZones, FIELDS } from '../csv.js';
import { summary, buildWorkbook, summaryCsv } from '../reports.js';
import inventoryRoutes from './inventory.js';
import mapRoutes from './map.js';
import transferRoutes, { productTransfers } from './transfers.js';
import { areaIndex, ensureAreas, movedName, spellLikeParents, treeSort, zoneParts, SEP } from '../zones.js';

const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const ids = (v) => (Array.isArray(v) ? v.map(Number).filter((n) => Number.isInteger(n) && n > 0) : []);

const COUNT_SELECT = `
  SELECT c.id, c.counted_at, c.received_at, c.counter, c.area_id, a.name AS area,
         c.product_id, p.code, p.designation, p.barcode AS product_barcode, p.supplier_code, c.barcode AS scanned,
         c.qty, p.price, p.unit, c.note, c.edited, c.device, c.deleted_at, c.merged_into, c.inventory_id
  FROM counts c
  LEFT JOIN products p ON p.id = c.product_id
  LEFT JOIN areas a    ON a.id = c.area_id`;

const q = {
  counts: db.prepare(`${COUNT_SELECT} WHERE c.deleted_at IS NULL AND c.inventory_id IS NULL ORDER BY c.counted_at DESC, c.id DESC`),
  countsAll: db.prepare(`${COUNT_SELECT} WHERE c.inventory_id IS NULL ORDER BY c.counted_at DESC, c.id DESC`),
  countById: db.prepare(`${COUNT_SELECT} WHERE c.id = ?`),
  productByCode: db.prepare('SELECT id FROM products WHERE code = ?'),
  productByBarcode: db.prepare(
    `SELECT id FROM products WHERE barcode = @b OR ('|' || barcode || '|') LIKE ('%|' || @b || '|%') LIMIT 1`
  ),
  areaById: db.prepare('SELECT id FROM areas WHERE id = ?'),
  insertCount: db.prepare(`
    INSERT INTO counts (uid, product_id, barcode, area_id, counter, qty, note, device, counted_at, edited)
    VALUES (@uid, @product_id, @barcode, @area_id, @counter, @qty, @note, 'admin', @counted_at, 1)`),
  softDelete: db.prepare('UPDATE counts SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL AND inventory_id IS NULL'),
  restore: db.prepare('UPDATE counts SET deleted_at = NULL, merged_into = NULL, updated_at = ? WHERE id = ? AND inventory_id IS NULL'),
  markMerged: db.prepare('UPDATE counts SET deleted_at = ?, updated_at = ?, merged_into = ? WHERE id = ?'),

  areas: db.prepare(`
    SELECT a.*, (SELECT COUNT(*) FROM counts c WHERE c.area_id = a.id AND c.deleted_at IS NULL AND c.inventory_id IS NULL) AS entries
    FROM areas a ORDER BY a.sort, a.name COLLATE NOCASE`),
  insertArea: db.prepare('INSERT INTO areas (name, code, sort) VALUES (?, ?, ?)'),
  areaCountRefs: db.prepare('SELECT COUNT(*) AS n FROM counts WHERE area_id = ?'),
  maxAreaSort: db.prepare('SELECT COALESCE(MAX(sort), 0) AS m FROM areas'),

  products: db.prepare(`
    SELECT p.id, p.code, p.designation, p.barcode, p.supplier_code, p.price, p.unit, p.stock, p.zone, p.active, p.updated_at,
           p.extra,
           (SELECT COUNT(*) FROM counts c WHERE c.product_id = p.id AND c.deleted_at IS NULL AND c.inventory_id IS NULL) AS entries
    FROM products p ORDER BY p.code`),
  // per product and zone: its stock there and the entries in progress (tree of the product list)
  productZoneRows: db.prepare(`
    SELECT u.pid AS id, u.area_id, a.name, a.sort, SUM(u.stock) AS stock, SUM(u.entries) AS entries, SUM(u.qty) AS qty FROM (
      SELECT z.product_id AS pid, z.area_id, z.qty AS stock, 0 AS entries, 0 AS qty FROM zone_stock z
      UNION ALL
      SELECT c.product_id, c.area_id, NULL, COUNT(*), SUM(c.qty) FROM counts c
      WHERE c.deleted_at IS NULL AND c.inventory_id IS NULL AND c.product_id IS NOT NULL AND c.area_id IS NOT NULL
      GROUP BY c.product_id, c.area_id
    ) u JOIN areas a ON a.id = u.area_id
    GROUP BY u.pid, u.area_id`),
  productById: db.prepare('SELECT * FROM products WHERE id = ?'),
  // an imported stock is a total: where it lies is no longer known, it becomes stock without a zone
  clearZoneStock: db.prepare('DELETE FROM zone_stock WHERE product_id = ?'),
  zoneStock: db.prepare(`
    SELECT z.area_id, a.name AS area, z.qty FROM zone_stock z JOIN areas a ON a.id = z.area_id
    WHERE z.product_id = ? ORDER BY z.qty DESC, a.sort, a.name COLLATE NOCASE`),
  // counts or transfers: the product is only hidden, so its history keeps pointing at it
  productRefs: db.prepare('SELECT (SELECT COUNT(*) FROM counts WHERE product_id = @id) + (SELECT COUNT(*) FROM transfers WHERE product_id = @id) AS n'),

  stats: db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM products WHERE active = 1)                    AS products,
      (SELECT COUNT(*) FROM areas WHERE active = 1)                       AS areas,
      (SELECT COUNT(*) FROM counts WHERE deleted_at IS NULL AND inventory_id IS NULL) AS counts,
      (SELECT COUNT(DISTINCT product_id) FROM counts WHERE deleted_at IS NULL AND inventory_id IS NULL AND product_id IS NOT NULL) AS counted_products,
      (SELECT COUNT(*) FROM counts WHERE deleted_at IS NULL AND inventory_id IS NULL AND product_id IS NULL) AS unknown,
      (SELECT COUNT(DISTINCT counter) FROM counts WHERE deleted_at IS NULL AND inventory_id IS NULL) AS counters,
      (SELECT COALESCE(SUM(c.qty * p.price), 0) FROM counts c JOIN products p ON p.id = c.product_id
        WHERE c.deleted_at IS NULL AND c.inventory_id IS NULL)          AS value,
      (SELECT MAX(received_at) FROM counts)                               AS last_sync`),
};

// Counts recorded with an unknown barcode are linked to a product as soon as one matches it
// (by code or by one of its barcodes): after an import, a new product or a barcode change.
const linkUnknownStmt = db.prepare(`
  UPDATE counts SET product_id = (
      SELECT p.id FROM products p
      WHERE p.code = counts.barcode OR ('|' || p.barcode || '|') LIKE ('%|' || counts.barcode || '|%')
      ORDER BY p.active DESC, (p.code = counts.barcode) DESC LIMIT 1),
    updated_at = @now
  WHERE product_id IS NULL AND barcode <> '' AND EXISTS (
      SELECT 1 FROM products p
      WHERE p.code = counts.barcode OR ('|' || p.barcode || '|') LIKE ('%|' || counts.barcode || '|%'))`);
const linkUnknown = () => linkUnknownStmt.run({ now: nowIso() }).changes;

/** A zone was renamed: products kept in it, or in one of its sub-zones, follow (their zone is stored by name). */
function renameProductZone(fromKey, to) {
  const upd = db.prepare('UPDATE products SET zone = ? WHERE id = ?');
  let n = 0;
  for (const p of db.prepare("SELECT id, zone FROM products WHERE zone <> ''").all()) {
    const parts = splitZones(p.zone);
    const moved = parts.map((z) => movedName(z, fromKey, to) ?? z);
    if (moved.every((z, i) => z === parts[i])) continue;
    upd.run(cleanZones(moved), p.id);
    n++;
  }
  return n;
}

function unknownProduct(reply, value) {
  return reply.code(400).send({ error: `Aucun article avec le code ou code-barres « ${value} »`, unknownProduct: true, value });
}

function findProduct(codeOrBarcode) {
  const v = str(codeOrBarcode, 100);
  if (!v) return null;
  return q.productByCode.get(v)?.id ?? q.productByBarcode.get({ b: v })?.id ?? null;
}

function sendFile(reply, filename, type, data) {
  return reply
    .header('Content-Type', type)
    .header('Content-Disposition', `attachment; filename="${filename}"`)
    .send(data);
}

const stamp = () => new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');

export default async function adminRoutes(app) {
  // ---------------------------------------------------------------- session
  app.post('/api/admin/login', async (req, reply) => {
    const key = `admin:${req.ip}`;
    if (isBlocked(key)) return reply.code(429).send({ error: 'Trop de tentatives. Réessayez dans 10 minutes.' });
    if (!config.adminPassword) {
      return reply.code(503).send({ error: 'ADMIN_PASSWORD n\'est pas configuré sur le serveur.' });
    }
    if (!checkAdminPassword(str(req.body?.password, 200))) {
      recordFail(key);
      return reply.code(401).send({ error: 'Mot de passe incorrect' });
    }
    clearFails(key);
    reply.setCookie(ADMIN_COOKIE, issueAdminToken(), {
      httpOnly: true,
      sameSite: 'strict',
      secure: config.isProd,
      path: '/',
      maxAge: ADMIN_COOKIE_MAX_AGE,
    });
    return { ok: true };
  });

  app.post('/api/admin/logout', async (req, reply) => {
    reply.clearCookie(ADMIN_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.register(async (adm) => {
    adm.addHook('onRequest', requireAdmin);

    adm.get('/api/admin/me', async () => ({ ok: true }));
    adm.get('/api/admin/stats', async () => q.stats.get());

    inventoryRoutes(adm);
    mapRoutes(adm);
    transferRoutes(adm);

    // -------------------------------------------------------------- counts
    // the big lists answer 304 when nothing was written since the browser's copy (see tagged in db.js)
    adm.get('/api/admin/counts', async (req, reply) =>
      tagged(req, reply, () => (req.query.deleted === '1' ? q.countsAll.all() : q.counts.all())));

    adm.post('/api/admin/counts', async (req, reply) => {
      const b = req.body || {};
      const qty = Number(b.qty);
      if (!Number.isFinite(qty) || Math.abs(qty) > 1e9) return reply.code(400).send({ error: 'Quantité invalide' });
      const productId = findProduct(b.product);
      if (!productId && !str(b.barcode)) return unknownProduct(reply, str(b.product, 100));
      const areaId = Number(b.area_id);
      const info = q.insertCount.run({
        uid: `admin-${crypto.randomUUID()}`,
        product_id: productId,
        barcode: productId ? '' : str(b.barcode, 100),
        area_id: q.areaById.get(areaId) ? areaId : null,
        counter: str(b.counter, 80) || 'admin',
        qty,
        note: str(b.note, 500),
        counted_at: nowIso(),
      });
      return q.countById.get(info.lastInsertRowid);
    });

    adm.patch('/api/admin/counts/:id', async (req, reply) => {
      const id = Number(req.params.id);
      const cur = q.countById.get(id);
      if (!cur) return reply.code(404).send({ error: 'Introuvable' });
      if (cur.inventory_id) return reply.code(409).send({ error: 'Cette saisie fait partie d\'un inventaire validé' });
      const b = req.body || {};
      const set = {};
      if ('qty' in b) {
        const qty = Number(b.qty);
        if (!Number.isFinite(qty) || Math.abs(qty) > 1e9) return reply.code(400).send({ error: 'Quantité invalide' });
        set.qty = qty;
      }
      if ('area_id' in b) {
        const a = b.area_id === null || b.area_id === '' ? null : Number(b.area_id);
        if (a !== null && !q.areaById.get(a)) return reply.code(400).send({ error: 'Zone inconnue' });
        set.area_id = a;
      }
      if ('counter' in b) {
        const c = str(b.counter, 80);
        if (!c) return reply.code(400).send({ error: 'Nom du compteur obligatoire' });
        set.counter = c;
      }
      if ('note' in b) set.note = str(b.note, 500);
      if ('product' in b) {
        const pid = findProduct(b.product);
        if (!pid) return unknownProduct(reply, str(b.product, 100));
        set.product_id = pid;
      }
      const keys = Object.keys(set);
      if (!keys.length) return cur;
      db.prepare(
        `UPDATE counts SET ${keys.map((k) => `${k} = @${k}`).join(', ')}, edited = 1, updated_at = @now WHERE id = @id`
      ).run({ ...set, now: nowIso(), id });
      return q.countById.get(id);
    });

    adm.post('/api/admin/counts/delete', async (req) => {
      const now = nowIso();
      let n = 0;
      db.transaction(() => {
        for (const id of ids(req.body?.ids)) n += q.softDelete.run(now, now, id).changes;
      })();
      return { deleted: n };
    });

    adm.post('/api/admin/counts/restore', async (req) => {
      const now = nowIso();
      let n = 0;
      db.transaction(() => {
        for (const id of ids(req.body?.ids)) n += q.restore.run(now, id).changes;
      })();
      return { restored: n };
    });

    // Combine several entries of the same product into one (qty summed); originals are kept as deleted.
    adm.post('/api/admin/counts/merge', async (req, reply) => {
      const list = ids(req.body?.ids);
      if (list.length < 2) return reply.code(400).send({ error: 'Sélectionnez au moins 2 saisies' });
      const rows = list.map((id) => q.countById.get(id));
      if (rows.some((r) => !r || r.deleted_at || r.inventory_id)) return reply.code(400).send({ error: 'Certaines saisies n\'existent plus' });
      const key = (r) => (r.product_id ? `p${r.product_id}` : `b${r.scanned}`);
      if (new Set(rows.map(key)).size > 1) {
        return reply.code(400).send({ error: 'Seules les saisies d\'un même article peuvent être regroupées' });
      }
      let areaId = req.body?.area_id;
      if (areaId === undefined) {
        const areas = new Set(rows.map((r) => r.area_id));
        if (areas.size > 1) return reply.code(400).send({ error: 'Les saisies sont dans des zones différentes : choisissez-en une' });
        areaId = rows[0].area_id;
      }
      areaId = areaId === null || areaId === '' ? null : Number(areaId);
      const qty = Number.isFinite(Number(req.body?.qty))
        ? Number(req.body.qty)
        : rows.reduce((s, r) => s + r.qty, 0);
      const counters = [...new Set(rows.map((r) => r.counter))].join(', ').slice(0, 80);
      const latest = rows.map((r) => r.counted_at).sort().at(-1);
      const notes = rows.map((r) => r.note).filter(Boolean);
      const note = [`Regroupé depuis #${rows.map((r) => r.id).join(', #')}`, ...notes].join(' | ').slice(0, 500);

      const newId = db.transaction(() => {
        const info = q.insertCount.run({
          uid: `merge-${crypto.randomUUID()}`,
          product_id: rows[0].product_id,
          barcode: rows[0].product_id ? '' : rows[0].scanned,
          area_id: areaId,
          counter: counters,
          qty,
          note,
          counted_at: latest,
        });
        const now = nowIso();
        for (const r of rows) q.markMerged.run(now, now, info.lastInsertRowid, r.id);
        return info.lastInsertRowid;
      })();
      return q.countById.get(newId);
    });

    // ------------------------------------------------------------- reports
    adm.get('/api/admin/summary', async (req, reply) =>
      tagged(req, reply, () => summary(req.query.by || 'product', { mode: req.query.mode, uncounted: req.query.uncounted === '1' }))
    );

    adm.get('/api/admin/export.xlsx', async (req, reply) => {
      const buf = await buildWorkbook();
      return sendFile(
        reply,
        `inventaire-${stamp()}.xlsx`,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        buf
      );
    });

    adm.get('/api/admin/export.csv', async (req, reply) => {
      const by = req.query.by || 'product';
      const csv = summaryCsv(by, { mode: req.query.mode, uncounted: req.query.uncounted === '1' });
      return sendFile(reply, `inventaire-${by}-${stamp()}.csv`, 'text/csv; charset=utf-8', csv);
    });

    // ------------------------------------------------------------ products
    // zones: [{ area, stock, entries, qty }] where the product has stock or entries in progress
    adm.get('/api/admin/products', async (req, reply) => tagged(req, reply, () => {
      const zones = new Map();
      for (const z of q.productZoneRows.all()) {
        if (!zones.has(z.id)) zones.set(z.id, []);
        zones.get(z.id).push({ area: z.name, sort: z.sort, stock: z.stock, entries: z.entries, qty: z.qty });
      }
      return q.products.all().map((p) => (zones.has(p.id) ? { ...p, zones: zones.get(p.id) } : p));
    }));

    adm.post('/api/admin/products/preview', async (req, reply) => {
      if (!Buffer.isBuffer(req.body) || !req.body.length) return reply.code(400).send({ error: 'Fichier vide' });
      const { encoding, delimiter, headers, rows } = readCsvBuffer(req.body);
      if (!headers.length) return reply.code(400).send({ error: 'Aucune ligne d\'en-tête trouvée' });
      const mapping = suggestMapping(headers);
      return {
        encoding,
        delimiter,
        headers,
        rowCount: rows.length,
        sample: rows.slice(0, 8),
        mapping,
        fields: Object.keys(FIELDS),
        warnings: inspectRows(rows, mapping),
      };
    });

    adm.post('/api/admin/products/import', async (req, reply) => {
      if (!Buffer.isBuffer(req.body) || !req.body.length) return reply.code(400).send({ error: 'Fichier vide' });
      let mapping;
      try {
        mapping = JSON.parse(req.query.mapping || '{}');
      } catch {
        return reply.code(400).send({ error: 'Correspondance des colonnes invalide' });
      }
      const deactivateMissing = req.query.deactivate === '1';
      const { headers, rows } = readCsvBuffer(req.body);
      const col = {};
      for (const f of Object.keys(FIELDS)) {
        const i = Number(mapping[f]);
        col[f] = Number.isInteger(i) && i >= 0 && i < headers.length ? i : -1;
      }
      if (col.code === -1) return reply.code(400).send({ error: 'Associez une colonne au champ « code »' });
      const mappedIdx = new Set(Object.values(col).filter((i) => i !== -1));
      const fields = Object.keys(col).filter((f) => f !== 'code' && col[f] !== -1);

      // Only overwrite columns that are mapped: an import without prices keeps existing prices.
      const updates = [...fields.map((f) => `${f} = excluded.${f}`), 'extra = excluded.extra', 'active = 1', 'updated_at = excluded.updated_at'];
      const upsert = db.prepare(`
        INSERT INTO products (code, ${fields.join(', ')}${fields.length ? ', ' : ''}extra, active, updated_at)
        VALUES (@code, ${fields.map((f) => `@${f}`).join(', ')}${fields.length ? ', ' : ''}@extra, 1, @updated_at)
        ON CONFLICT(code) DO UPDATE SET ${updates.join(', ')}`);
      const current = db.prepare('SELECT id, stock FROM products WHERE code = ?');

      const result = { inserted: 0, updated: 0, skipped: 0, deactivated: 0 };
      const now = nowIso();
      db.transaction(() => {
        const codes = new Set();
        for (const r of rows) {
          const code = (r[col.code] || '').trim().slice(0, 100);
          if (!code) {
            result.skipped++;
            continue;
          }
          const rec = { code, updated_at: now };
          for (const f of fields) {
            const v = (r[col[f]] ?? '').trim();
            if (f === 'price' || f === 'stock') rec[f] = parseNumber(v);
            else if (f === 'barcode') rec[f] = cleanBarcodes(v);
            else if (f === 'zone') rec[f] = cleanZones(v);
            else if (f === 'supplier_code') rec[f] = v.slice(0, 100);
            else rec[f] = v.slice(0, 500);
          }
          const extra = {};
          headers.forEach((h, i) => {
            if (!mappedIdx.has(i) && h && (r[i] ?? '').trim()) extra[h] = r[i].trim();
          });
          rec.extra = Object.keys(extra).length ? JSON.stringify(extra) : null;
          const before = current.get(code);
          if (before) {
            if (!codes.has(code)) result.updated++;
            if ('stock' in rec && rec.stock !== before.stock) q.clearZoneStock.run(before.id);
          } else result.inserted++;
          codes.add(code);
          upsert.run(rec);
        }
        if (deactivateMissing && codes.size) {
          db.exec('CREATE TEMP TABLE IF NOT EXISTS import_codes (code TEXT PRIMARY KEY)');
          db.exec('DELETE FROM import_codes');
          const ins = db.prepare('INSERT OR IGNORE INTO import_codes VALUES (?)');
          for (const c of codes) ins.run(c);
          result.deactivated = db
            .prepare('UPDATE products SET active = 0, updated_at = ? WHERE active = 1 AND code NOT IN (SELECT code FROM import_codes)')
            .run(now).changes;
        }
        result.linked = linkUnknown();
        bumpProductsVersion();
        if (col.zone !== -1) {
          // Zone names of the file that match no zone of the app: those products won't show on the zone map.
          // A sub-zone not created yet ("Réserve / Allée 9") is shown in its parent: only names with no zone at all count.
          const idx = areaIndex();
          const names = new Map();
          for (const r of rows) {
            if (!(r[col.code] || '').trim()) continue;
            for (const z of splitZones(r[col.zone])) names.set(zoneKey(z), z);
          }
          const unknown = [...names].filter(([, z]) => !idx.resolve(z)).map(([, z]) => z);
          result.zones = { total: names.size, unknown: unknown.length, sample: unknown.slice(0, 5) };
        }
      })();
      return result;
    });

    adm.post('/api/admin/products', async (req, reply) => {
      const b = req.body || {};
      const code = str(b.code, 100);
      if (!code) return reply.code(400).send({ error: 'Code obligatoire' });
      if (q.productByCode.get(code)) return reply.code(409).send({ error: 'Ce code existe déjà' });
      // no stock: it comes from counting (or from the CSV import)
      const info = db
        .prepare('INSERT INTO products (code, designation, barcode, supplier_code, price, unit, zone) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(code, str(b.designation, 500), cleanBarcodes(b.barcode), str(b.supplier_code, 100), parseNumber(b.price), str(b.unit, 50), cleanZones(b.zone));
      const linked = linkUnknown();
      bumpProductsVersion();
      return { ...q.productById.get(info.lastInsertRowid), linked };
    });

    // Empty the product list (e.g. before importing a new one). The database is archived first.
    // Counts are kept: they become unknown barcodes and are linked again when a matching product comes back.
    adm.post('/api/admin/products/delete-all', async (req, reply) => {
      if (req.body?.confirm !== 'SUPPRIMER') return reply.code(400).send({ error: 'Tapez SUPPRIMER pour confirmer' });
      const file = backupTo(path.join(config.backupDir, `before-products-delete-${stamp()}.db`));
      const res = db.transaction(() => {
        // SET expressions see the old row, so the product is still known while the barcode is computed.
        const unlinked = db.prepare(`
          UPDATE counts SET
            barcode = CASE WHEN barcode <> '' THEN barcode ELSE COALESCE((
              SELECT COALESCE(NULLIF(CASE WHEN instr(p.barcode, '|') > 0 THEN substr(p.barcode, 1, instr(p.barcode, '|') - 1)
                                          ELSE p.barcode END, ''), p.code)
              FROM products p WHERE p.id = counts.product_id), '') END,
            product_id = NULL, updated_at = ?
          WHERE product_id IS NOT NULL`).run(nowIso()).changes;
        const removed = db.prepare('DELETE FROM products').run().changes;
        bumpProductsVersion();
        return { removed, unlinked };
      })();
      return { ...res, backup: path.basename(file) };
    });

    adm.patch('/api/admin/products/:id', async (req, reply) => {
      const id = Number(req.params.id);
      if (!q.productById.get(id)) return reply.code(404).send({ error: 'Introuvable' });
      const b = req.body || {};
      // the stock only changes by validating a count, never by hand
      if ('stock' in b) return reply.code(400).send({ error: 'Le stock ne se modifie pas à la main : il change seulement par la validation d\'un comptage.' });
      const set = {};
      if ('code' in b) {
        const code = str(b.code, 100);
        if (!code) return reply.code(400).send({ error: 'Code obligatoire' });
        const other = q.productByCode.get(code);
        if (other && other.id !== id) return reply.code(409).send({ error: 'Ce code existe déjà' });
        set.code = code;
      }
      if ('designation' in b) set.designation = str(b.designation, 500);
      if ('barcode' in b) set.barcode = cleanBarcodes(b.barcode);
      if ('supplier_code' in b) set.supplier_code = str(b.supplier_code, 100);
      if ('unit' in b) set.unit = str(b.unit, 50);
      if ('price' in b) set.price = parseNumber(b.price);
      if ('zone' in b) set.zone = cleanZones(b.zone);
      if ('active' in b) set.active = b.active ? 1 : 0;
      const keys = Object.keys(set);
      if (keys.length) {
        db.prepare(`UPDATE products SET ${keys.map((k) => `${k} = @${k}`).join(', ')}, updated_at = @now WHERE id = @id`).run({
          ...set,
          now: nowIso(),
          id,
        });
        const linked = 'code' in set || 'barcode' in set ? linkUnknown() : 0;
        bumpProductsVersion();
        return { ...q.productById.get(id), linked };
      }
      return q.productById.get(id);
    });

    // Stock of the product per zone; what the total holds beyond them is stock without a zone.
    // transfers: its moves from zone to zone, latest first.
    adm.get('/api/admin/products/:id/stock', async (req, reply) => {
      const p = q.productById.get(Number(req.params.id));
      if (!p) return reply.code(404).send({ error: 'Introuvable' });
      const zones = q.zoneStock.all(p.id);
      const placed = zones.reduce((s, z) => s + z.qty, 0);
      const loose = p.stock === null ? null : Math.round((p.stock - placed) * 10000) / 10000;
      return { stock: p.stock, zones, loose, transfers: productTransfers(p.id) };
    });

    adm.delete('/api/admin/products/:id', async (req) => {
      const id = Number(req.params.id);
      // Products with counts or transfers are only hidden, so history stays intact.
      if (q.productRefs.get({ id }).n > 0) {
        db.prepare('UPDATE products SET active = 0, updated_at = ? WHERE id = ?').run(nowIso(), id);
        bumpProductsVersion();
        return { deactivated: true };
      }
      db.prepare('DELETE FROM products WHERE id = ?').run(id);
      bumpProductsVersion();
      return { deleted: true };
    });

    // --------------------------------------------------------------- areas
    adm.get('/api/admin/areas', async () => treeSort(q.areas.all()));

    adm.post('/api/admin/areas', async (req, reply) => {
      // Accepts { name, code } or { names: [...] } for bulk creation (one per line in the UI).
      const names = Array.isArray(req.body?.names) ? req.body.names : [req.body?.name];
      // "Réserve / Allée 1" is a sub-zone of "Réserve": missing parents are created too.
      const { created, skipped } = db.transaction(() =>
        ensureAreas(names.filter((n) => typeof n === 'string'), str(req.body?.code, 50) || null))();
      if (!created.length && !skipped.length) return reply.code(400).send({ error: 'Nom obligatoire' });
      return { created, skipped };
    });

    adm.patch('/api/admin/areas/:id', async (req, reply) => {
      const id = Number(req.params.id);
      const b = req.body || {};
      const set = {};
      if ('name' in b) {
        set.name = spellLikeParents(b.name);
        if (!set.name) return reply.code(400).send({ error: 'Nom obligatoire' });
      }
      if ('code' in b) set.code = str(b.code, 50) || null;
      if ('sort' in b) set.sort = Number(b.sort) || 0;
      if ('active' in b) set.active = b.active ? 1 : 0;
      const keys = Object.keys(set);
      if (!keys.length) return { ok: true };
      const before = db.prepare('SELECT name FROM areas WHERE id = ?').get(id);
      const renamed = before && set.name && set.name !== before.name;
      const fromKey = before ? zoneKey(before.name) : '';
      if (renamed && zoneKey(set.name).startsWith(fromKey + '/')) {
        return reply.code(400).send({ error: 'Une zone ne peut pas aller dans une de ses sous-zones' });
      }
      let moved = 0;
      try {
        db.transaction(() => {
          // a new parent path ("Réserve / Allée 1" for "Allée 1") is created when missing
          if (renamed && zoneParts(set.name).length > 1) ensureAreas([zoneParts(set.name).slice(0, -1).join(SEP)]);
          db.prepare(`UPDATE areas SET ${keys.map((k) => `${k} = @${k}`).join(', ')} WHERE id = @id`).run({ ...set, id });
          if (!renamed) return;
          // its sub-zones follow: "Réserve / A" becomes "Réserve RDC / A"
          const upd = db.prepare('UPDATE areas SET name = ? WHERE id = ?');
          for (const a of db.prepare('SELECT id, name FROM areas WHERE id <> ?').all(id)) {
            const to = movedName(a.name, fromKey, set.name);
            if (to && to !== a.name) { upd.run(to, a.id); moved++; }
          }
          renameProductZone(fromKey, set.name);
        })();
      } catch (e) {
        if (String(e.code).startsWith('SQLITE_CONSTRAINT')) return reply.code(409).send({ error: 'Ce nom existe déjà' });
        throw e;
      }
      return { ok: true, name: set.name, moved };
    });

    adm.delete('/api/admin/areas/:id', async (req) => {
      const id = Number(req.params.id);
      if (q.areaCountRefs.get(id).n > 0) {
        db.prepare('UPDATE areas SET active = 0 WHERE id = ?').run(id);
        return { deactivated: true };
      }
      db.prepare('DELETE FROM areas WHERE id = ?').run(id);
      return { deleted: true };
    });

    // Several zones at once: { ids: [...] } or { all: true }. Same rule as one zone: a zone with counts
    // (in progress or validated) is deactivated, the others are deleted with their shapes on the map.
    adm.post('/api/admin/areas/delete', async (req, reply) => {
      const list = req.body?.all === true ? db.prepare('SELECT id FROM areas').all().map((r) => r.id) : ids(req.body?.ids);
      if (!list.length) return reply.code(400).send({ error: 'Aucune zone sélectionnée' });
      let deleted = 0;
      let deactivated = 0;
      const off = db.prepare('UPDATE areas SET active = 0 WHERE id = ?');
      const del = db.prepare('DELETE FROM areas WHERE id = ?');
      db.transaction(() => {
        for (const id of list) {
          if (q.areaCountRefs.get(id).n > 0) deactivated += off.run(id).changes;
          else deleted += del.run(id).changes;
        }
      })();
      return { deleted, deactivated };
    });

    // ------------------------------------------------------------ settings
    adm.put('/api/admin/pin', async (req, reply) => {
      const pin = str(req.body?.pin, 32);
      if (pin.length < 4) return reply.code(400).send({ error: 'Le code doit contenir au moins 4 caractères' });
      setCounterPin(pin);
      return { ok: true };
    });

    adm.get('/api/admin/backup', async (req, reply) => {
      const tmp = path.join(os.tmpdir(), `inventar-${crypto.randomUUID()}.db`);
      backupTo(tmp);
      const data = fs.readFileSync(tmp);
      fs.unlinkSync(tmp);
      return sendFile(reply, `inventaire-sauvegarde-${stamp()}.db`, 'application/octet-stream', data);
    });

    // Drop the count in progress: archive the database, then remove every count not yet validated.
    // Validated inventories and their counts stay.
    adm.post('/api/admin/reset-counts', async (req, reply) => {
      if (req.body?.confirm !== 'SUPPRIMER') return reply.code(400).send({ error: 'Tapez SUPPRIMER pour confirmer' });
      const file = backupTo(path.join(config.backupDir, `before-reset-${stamp()}.db`));
      const n = db.prepare('DELETE FROM counts WHERE inventory_id IS NULL').run().changes;
      settings.set('last_reset', nowIso());
      return { removed: n, backup: path.basename(file) };
    });
  });
}
