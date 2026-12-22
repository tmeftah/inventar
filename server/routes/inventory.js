import path from 'node:path';
import { db, nowIso, backupTo, tagged } from '../db.js';
import { config } from '../config.js';
import { inventoryWorkbook, inventoryCsv } from '../reports.js';
import { splitZones, cleanZones, zoneKey } from '../csv.js';
import { transfersAfter } from './transfers.js';

// Validating the count turns it into the current inventory. Stock is kept per zone (zone_stock, by exact
// zone name: "A" and "A / Regal 20" are two zones); products.stock is the product's total.
// - in each zone where a product was counted, its zone stock becomes the net count there (counted − sold);
//   a zone with only sales (negative entries) keeps its stock minus what was sold;
// - its other zones keep their stock ("keep", partial inventory) or go to 0 ("zero", full inventory);
//   stock without a zone (from the import or typed in Products) is replaced by the count;
// - products without a count are set to 0 or keep their stock, as the admin chooses;
// - a snapshot of every line is kept in inventory_lines, and of every zone stock before and after in
//   inventory_zone_lines, so the inventory never changes afterwards;
// - each counted product's zones (products.zone) become the zones that hold its stock, largest first,
//   so the zone map shows it there afterwards (a product with no stock in any zone keeps its zones);
// - the validated counts are tagged with the inventory and leave the count in progress.
// The latest validation can be undone: stocks and zones go back to their old values and the counts come back
// (not while stock moved by a transfer since is still in effect: see transfers.js).

const OPEN = 'c.deleted_at IS NULL AND c.inventory_id IS NULL';
const round = (n, d = 4) => (n === null || n === undefined ? null : Math.round(n * 10 ** d) / 10 ** d);

const q = {
  // Every active product, plus inactive ones that were counted anyway.
  totals: db.prepare(`
    SELECT p.id, p.code, p.designation, p.barcode, p.supplier_code, p.unit, p.price, p.stock, p.zone,
           COUNT(c.id) AS entries, COALESCE(SUM(c.qty), 0) AS qty, COALESCE(-SUM(MIN(c.qty, 0)), 0) AS sold
    FROM products p
    LEFT JOIN counts c ON c.product_id = p.id AND ${OPEN}
    GROUP BY p.id
    HAVING p.active = 1 OR entries > 0
    ORDER BY p.code`),
  // the same products as totals, added up for the banner (status)
  status: db.prepare(`
    SELECT COUNT(*) AS products, COALESCE(SUM(entries > 0), 0) AS counted, COALESCE(SUM(entries > 0 AND qty < 0), 0) AS negative,
           COALESCE(SUM(CASE WHEN entries > 0 AND price THEN qty * price END), 0) AS value
    FROM (SELECT p.price, COUNT(c.id) AS entries, COALESCE(SUM(c.qty), 0) AS qty
          FROM products p LEFT JOIN counts c ON c.product_id = p.id AND ${OPEN}
          GROUP BY p.id HAVING p.active = 1 OR entries > 0)`),
  negative: db.prepare(`
    SELECT p.id, p.code, p.designation, SUM(c.qty) AS qty
    FROM products p JOIN counts c ON c.product_id = p.id AND ${OPEN}
    GROUP BY p.id HAVING qty < 0 ORDER BY p.code LIMIT 20`),
  // Net count of each product in each zone; counted = at least one entry that is not a sale.
  liveZones: db.prepare(`
    SELECT c.product_id AS id, c.area_id, SUM(c.qty) AS qty, MAX(c.qty >= 0) AS counted
    FROM counts c
    WHERE ${OPEN} AND c.product_id IS NOT NULL
    GROUP BY c.product_id, c.area_id`),
  zoneStock: db.prepare('SELECT product_id AS id, area_id, qty FROM zone_stock'),
  areas: db.prepare('SELECT id, name, sort FROM areas'),
  putZoneStock: db.prepare(`
    INSERT INTO zone_stock (product_id, area_id, qty) VALUES (?, ?, ?)
    ON CONFLICT(product_id, area_id) DO UPDATE SET qty = excluded.qty`),
  dropZoneStock: db.prepare('DELETE FROM zone_stock WHERE product_id = ? AND area_id = ?'),
  insertZoneLine: db.prepare(`
    INSERT INTO inventory_zone_lines (inventory_id, product_id, area_id, prev_qty, qty) VALUES (?, ?, ?, ?, ?)`),
  zoneLines: db.prepare(`
    SELECT zl.product_id, zl.area_id, zl.prev_qty FROM inventory_zone_lines zl
    JOIN products p ON p.id = zl.product_id JOIN areas a ON a.id = zl.area_id
    WHERE zl.inventory_id = ?`),
  open: db.prepare(`
    SELECT COUNT(*) AS entries,
           COALESCE(SUM(product_id IS NULL), 0) AS unknown,
           COUNT(DISTINCT CASE WHEN product_id IS NULL THEN barcode END) AS unknown_codes,
           MIN(counted_at) AS first_at, MAX(counted_at) AS last_at, MAX(received_at) AS last_sync
    FROM counts c WHERE ${OPEN}`),
  insertInventory: db.prepare(`
    INSERT INTO inventories (name, validated_at, uncounted, backup) VALUES (@name, @validated_at, @uncounted, @backup)`),
  insertLine: db.prepare(`
    INSERT INTO inventory_lines (inventory_id, product_id, code, designation, barcode, supplier_code, unit, price, counted, qty, sold, entries, prev_stock, stock, prev_zone, zone)
    VALUES (@inventory_id, @product_id, @code, @designation, @barcode, @supplier_code, @unit, @price, @counted, @qty, @sold, @entries, @prev_stock, @stock, @prev_zone, @zone)`),
  setStock: db.prepare('UPDATE products SET stock = ?, updated_at = ? WHERE id = ?'),
  setZone: db.prepare('UPDATE products SET zone = ?, updated_at = ? WHERE id = ?'),
  tagCounts: db.prepare('UPDATE counts SET inventory_id = ? WHERE inventory_id IS NULL'),
  finish: db.prepare(`
    UPDATE inventories SET products = @products, counted = @counted, entries = @entries, unknown = @unknown,
           qty = @qty, value = @value WHERE id = @id`),
  list: db.prepare('SELECT * FROM inventories ORDER BY id DESC'),
  byId: db.prepare('SELECT * FROM inventories WHERE id = ?'),
  latestId: db.prepare('SELECT MAX(id) AS id FROM inventories'),
  lines: db.prepare(`
    SELECT l.*, l.stock - l.prev_stock AS diff, l.stock * l.price AS value
    FROM inventory_lines l WHERE l.inventory_id = ? ORDER BY l.code`),
  restoreStock: db.prepare(`
    UPDATE products SET stock = (SELECT l.prev_stock FROM inventory_lines l WHERE l.inventory_id = @id AND l.product_id = products.id),
           updated_at = @now
    WHERE id IN (SELECT product_id FROM inventory_lines WHERE inventory_id = @id AND product_id IS NOT NULL)`),
  restoreZone: db.prepare(`
    UPDATE products SET zone = (SELECT l.prev_zone FROM inventory_lines l WHERE l.inventory_id = @id AND l.product_id = products.id)
    WHERE EXISTS (SELECT 1 FROM inventory_lines l WHERE l.inventory_id = @id AND l.product_id = products.id
                    AND l.prev_zone IS NOT NULL AND l.zone = products.zone)`), // zones changed by hand since are kept
  // stock per zone of the lines of an inventory: from its zone snapshot, and what was counted in each zone
  invZones: db.prepare(`
    SELECT zl.product_id AS id, a.name, a.sort, zl.prev_qty AS prev, zl.qty AS stock FROM inventory_zone_lines zl
    JOIN areas a ON a.id = zl.area_id WHERE zl.inventory_id = ?`),
  invCounted: db.prepare(`
    SELECT c.product_id AS id, a.name, a.sort, SUM(c.qty) AS qty, COUNT(*) AS entries FROM counts c
    JOIN areas a ON a.id = c.area_id
    WHERE c.inventory_id = ? AND c.deleted_at IS NULL AND c.product_id IS NOT NULL
    GROUP BY c.product_id, c.area_id`),
  untagCounts: db.prepare('UPDATE counts SET inventory_id = NULL WHERE inventory_id = ?'),
  liveIn: db.prepare('SELECT COUNT(*) AS n FROM counts WHERE inventory_id = ? AND deleted_at IS NULL'),
  deleteInventory: db.prepare('DELETE FROM inventories WHERE id = ?'),
};

const byProduct = (rows) => {
  const m = new Map();
  for (const r of rows) {
    if (!m.has(r.id)) m.set(r.id, []);
    m.get(r.id).push(r);
  }
  return m;
};

/**
 * What validating with this choice for what was not counted ('zero' or 'keep') does to each product:
 * { r: product totals, before / zones: Map area id → zone stock, stock: new total, zone: new zones text or null }.
 */
function plan(uncounted) {
  const live = byProduct(q.liveZones.all());
  const prev = byProduct(q.zoneStock.all());
  const areas = new Map(q.areas.all().map((a) => [a.id, a]));
  const out = [];
  for (const r of q.totals.all()) {
    const before = new Map((prev.get(r.id) || []).map((z) => [z.area_id, z.qty]));
    if (r.entries === 0) {
      if (uncounted === 'zero') out.push({ r, before, zones: new Map(), stock: 0, zone: null });
      else out.push({ r, before, zones: before, stock: r.stock, zone: null });
      continue;
    }
    const zones = uncounted === 'keep' ? new Map(before) : new Map();
    let loose = 0; // counted without a zone
    for (const g of live.get(r.id) || []) {
      if (g.area_id === null) loose += g.qty;
      else if (g.counted) zones.set(g.area_id, g.qty);
      else zones.set(g.area_id, (zones.get(g.area_id) || 0) + g.qty); // only sales there
    }
    for (const [a, v] of zones) {
      const n = round(v);
      if (n) zones.set(a, n);
      else zones.delete(a);
    }
    const stock = round([...zones.values()].reduce((s, v) => s + v, 0) + loose);
    // the zones holding stock, largest first
    const held = [...zones].filter(([a, v]) => v > 0 && areas.has(a)).map(([a, v]) => ({ ...areas.get(a), v }));
    held.sort((x, y) => y.v - x.v || x.sort - y.sort || x.name.localeCompare(y.name));
    out.push({ r, before, zones, stock, zone: held.length ? cleanZones(held.map((a) => a.name).join('|')) : null });
  }
  return out;
}
const sameZones = (a, b) => splitZones(a).map(zoneKey).join('|') === splitZones(b).map(zoneKey).join('|');

/** Figures of the count in progress for the Inventaire banner: products, counted, negative, value (as check()). */
function status() {
  const open = q.open.get();
  const t = q.status.get();
  return {
    entries: open.entries,
    unknown: open.unknown,
    first_at: open.first_at,
    products: t.products,
    counted: t.counted,
    uncounted: t.products - t.counted,
    negative: t.negative,
    negative_list: q.negative.all().map((r) => ({ ...r, qty: round(r.qty) })),
    value: round(t.value, 2),
  };
}

/** What validating now would do: shown to the admin before they confirm. */
function check() {
  const keep = plan('keep');
  const rows = keep.map((p) => p.r);
  const open = q.open.get();
  const counted = keep.filter((p) => p.r.entries > 0);
  const uncounted = rows.filter((r) => r.entries === 0);
  const negative = counted
    .filter((p) => p.r.qty < 0)
    .map(({ r }) => ({ id: r.id, code: r.code, designation: r.designation, qty: round(r.qty) }));
  const live = new Map();
  for (const g of q.liveZones.all()) if (g.area_id !== null) live.set(`${g.id}:${g.area_id}`, true);
  // counted products that still have stock in zones not counted this time: kept, or set to 0
  const otherZones = counted.filter((p) => [...p.before].some(([a, v]) => v && !live.has(`${p.r.id}:${a}`)));
  const zoned = counted.filter((p) => p.zone);
  return {
    entries: open.entries,
    unknown: open.unknown,
    unknown_codes: open.unknown_codes,
    first_at: open.first_at,
    last_at: open.last_at,
    last_sync: open.last_sync,
    products: rows.length,
    counted: counted.length,
    uncounted: uncounted.length,
    // Products whose stock changes if "set to 0" is chosen.
    uncounted_with_stock: uncounted.filter((r) => r.stock !== null && r.stock !== 0).length,
    other_zones: otherZones.length,
    negative: negative.length,
    negative_list: negative.slice(0, 20),
    value: round(counted.reduce((s, p) => s + (p.r.price ? p.r.qty * p.r.price : 0), 0), 2),
    // products that get their zones from the count, and how many of them change zone
    zoned: zoned.length,
    zone_changes: zoned.filter((p) => !sameZones(p.r.zone, p.zone)).length,
  };
}

/**
 * Product id → its zones in an inventory: [{ zone, prev, stock, qty, entries }] (stock before and after the
 * validation, net count there). Inventories validated before stock was kept per zone have no zone snapshot:
 * their zones are where the product was counted, with that count as stock.
 */
function lineZones(id) {
  const out = new Map();
  const get = (pid, name, sort) => {
    if (!out.has(pid)) out.set(pid, new Map());
    const m = out.get(pid);
    if (!m.has(name)) m.set(name, { zone: name, sort, prev: null, stock: null, qty: null, entries: 0, snap: false });
    return m.get(name);
  };
  for (const z of q.invZones.all(id)) Object.assign(get(z.id, z.name, z.sort), { prev: z.prev, stock: z.stock, snap: true });
  for (const c of q.invCounted.all(id)) {
    const z = get(c.id, c.name, c.sort);
    z.qty = round(c.qty);
    z.entries = c.entries;
    if (!z.snap) z.stock = round(c.qty) || null;
  }
  const res = new Map();
  for (const [pid, m] of out) res.set(pid, [...m.values()].map(({ snap, ...z }) => z));
  return res;
}

const stamp = () => new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');

function sendFile(reply, filename, type, data) {
  return reply
    .header('Content-Type', type)
    .header('Content-Disposition', `attachment; filename="${filename}"`)
    .send(data);
}

/** The inventory's name as a file name ("Inventaire 20/12/2026" → Inventaire-20-12-2026.xlsx). */
function fileName(inv, ext) {
  const slug = inv.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
  return `${slug || 'inventaire-' + inv.validated_at.slice(0, 10)}.${ext}`;
}

export default function inventoryRoutes(adm) {
  adm.get('/api/admin/inventory/check', async () => check());
  // the banner of the count in progress: same figures as check() for it, without working out the validation
  adm.get('/api/admin/inventory/status', async (req, reply) => tagged(req, reply, status));

  adm.post('/api/admin/inventory/validate', async (req, reply) => {
    const b = req.body || {};
    const uncounted = b.uncounted === 'zero' ? 'zero' : b.uncounted === 'keep' ? 'keep' : null;
    if (!uncounted) return reply.code(400).send({ error: 'Choisissez ce que deviennent les articles non comptés' });
    const name = typeof b.name === 'string' ? b.name.trim().slice(0, 100) : '';
    if (!name) return reply.code(400).send({ error: 'Donnez un nom à l\'inventaire' });
    if (!q.open.get().entries) return reply.code(400).send({ error: 'Aucune saisie à valider' });

    const file = backupTo(path.join(config.backupDir, `before-validate-${stamp()}.db`));
    const now = nowIso();
    const id = db.transaction(() => {
      const open = q.open.get();
      const inv = q.insertInventory.run({ name, validated_at: now, uncounted, backup: path.basename(file) }).lastInsertRowid;
      const tot = { products: 0, counted: 0, qty: 0, value: 0 };
      for (const { r, before, zones, stock, zone } of plan(uncounted)) {
        const isCounted = r.entries > 0;
        const qty = isCounted ? round(r.qty) : null;
        q.insertLine.run({
          inventory_id: inv,
          product_id: r.id,
          code: r.code,
          designation: r.designation,
          barcode: r.barcode,
          supplier_code: r.supplier_code,
          unit: r.unit,
          price: r.price,
          counted: isCounted ? 1 : 0,
          qty,
          sold: round(r.sold),
          entries: r.entries,
          prev_stock: r.stock,
          stock,
          prev_zone: r.zone,
          zone: zone ?? r.zone,
        });
        if (stock !== r.stock) q.setStock.run(stock, now, r.id);
        if (zone && zone !== r.zone) q.setZone.run(zone, now, r.id);
        for (const a of new Set([...before.keys(), ...zones.keys()])) {
          const was = before.get(a) ?? null;
          const is = zones.get(a) ?? null;
          q.insertZoneLine.run(inv, r.id, a, was, is); // unchanged zones too: the inventory shows its stock per zone
          if (was === is) continue;
          if (is === null) q.dropZoneStock.run(r.id, a);
          else q.putZoneStock.run(r.id, a, is);
        }
        tot.products++;
        if (isCounted) tot.counted++;
        if (stock !== null) {
          tot.qty += stock;
          if (r.price !== null) tot.value += stock * r.price;
        }
      }
      q.tagCounts.run(inv);
      q.finish.run({
        id: inv,
        products: tot.products,
        counted: tot.counted,
        entries: open.entries,
        unknown: open.unknown,
        qty: round(tot.qty),
        value: round(tot.value, 2),
      });
      return inv;
    })();
    return q.byId.get(id);
  });

  adm.get('/api/admin/inventories', async () => {
    const latest = q.latestId.get().id;
    return q.list.all().map((i) => ({ ...i, latest: i.id === latest }));
  });

  adm.get('/api/admin/inventories/:id', async (req, reply) => tagged(req, reply, () => {
    const inv = q.byId.get(Number(req.params.id));
    if (!inv) return reply.code(404).send({ error: 'Inventaire introuvable' });
    const lines = q.lines.all(inv.id);
    const zones = lineZones(inv.id);
    for (const l of lines) {
      l.diff = round(l.diff);
      l.value = round(l.value, 2);
      const z = zones.get(l.product_id);
      if (z) l.zones = z;
    }
    return { inventory: { ...inv, latest: inv.id === q.latestId.get().id }, lines };
  }));

  adm.get('/api/admin/inventories/:id/export.xlsx', async (req, reply) => {
    const inv = q.byId.get(Number(req.params.id));
    if (!inv) return reply.code(404).send({ error: 'Inventaire introuvable' });
    const buf = await inventoryWorkbook(inv, q.lines.all(inv.id));
    return sendFile(reply, fileName(inv, 'xlsx'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buf);
  });

  adm.get('/api/admin/inventories/:id/export.csv', async (req, reply) => {
    const inv = q.byId.get(Number(req.params.id));
    if (!inv) return reply.code(404).send({ error: 'Inventaire introuvable' });
    return sendFile(reply, fileName(inv, 'csv'), 'text/csv; charset=utf-8', inventoryCsv(q.lines.all(inv.id)));
  });

  // Undo the latest validation: stocks go back to their values before it, and its counts become
  // the count in progress again (together with anything counted since).
  adm.post('/api/admin/inventories/:id/undo', async (req, reply) => {
    const inv = q.byId.get(Number(req.params.id));
    if (!inv) return reply.code(404).send({ error: 'Inventaire introuvable' });
    if (inv.id !== q.latestId.get().id) {
      return reply.code(409).send({ error: 'Seule la dernière validation peut être annulée' });
    }
    // its stocks were moved since: undoing would put back stocks that no longer match those moves
    const moved = transfersAfter(inv.id);
    if (moved) {
      return reply.code(409).send({
        error: `${moved} ${moved > 1 ? 'transferts de stock ont été faits' : 'transfert de stock a été fait'} après cette validation : annulez-les d'abord (panneau de l'article › Transferts).`,
      });
    }
    const file = backupTo(path.join(config.backupDir, `before-undo-${stamp()}.db`));
    const res = db.transaction(() => {
      const restored = q.restoreStock.run({ id: inv.id, now: nowIso() }).changes;
      for (const l of q.zoneLines.all(inv.id)) {
        if (l.prev_qty === null) q.dropZoneStock.run(l.product_id, l.area_id);
        else q.putZoneStock.run(l.product_id, l.area_id, l.prev_qty);
      }
      q.restoreZone.run({ id: inv.id });
      const counts = q.liveIn.get(inv.id).n; // deleted entries come back too, but are not counted here
      q.untagCounts.run(inv.id);
      q.deleteInventory.run(inv.id);
      return { restored, counts };
    })();
    return { ...res, backup: path.basename(file) };
  });
}
