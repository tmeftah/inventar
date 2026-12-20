import path from 'node:path';
import { db, nowIso, backupTo } from '../db.js';
import { config } from '../config.js';
import { inventoryWorkbook, inventoryCsv } from '../reports.js';
import { splitZones, cleanZones, zoneKey } from '../csv.js';

// Validating the count turns it into the current inventory:
// - every product's net count (counted − sold) becomes its stock (products.stock);
// - products without a count are set to 0 or keep their stock, as the admin chooses;
// - a snapshot of every line is kept in inventory_lines, so the inventory never changes afterwards;
// - each counted product's zones (products.zone) become the zones it was counted in, largest quantity first,
//   so the zone map shows it there afterwards (a product counted without a zone keeps its zones);
// - the validated counts are tagged with the inventory and leave the count in progress.
// The latest validation can be undone: stocks and zones go back to their old values and the counts come back.

const OPEN = 'c.deleted_at IS NULL AND c.inventory_id IS NULL';
const round = (n, d = 4) => (n === null || n === undefined ? null : Math.round(n * 10 ** d) / 10 ** d);

const q = {
  // Every active product, plus inactive ones that were counted anyway.
  totals: db.prepare(`
    SELECT p.id, p.code, p.designation, p.barcode, p.unit, p.price, p.stock, p.zone,
           COUNT(c.id) AS entries, COALESCE(SUM(c.qty), 0) AS qty, COALESCE(-SUM(MIN(c.qty, 0)), 0) AS sold
    FROM products p
    LEFT JOIN counts c ON c.product_id = p.id AND ${OPEN}
    GROUP BY p.id
    HAVING p.active = 1 OR entries > 0
    ORDER BY p.code`),
  // Zones where each product was counted (net quantity above 0), largest first.
  countedZones: db.prepare(`
    SELECT c.product_id AS id, a.name
    FROM counts c JOIN areas a ON a.id = c.area_id
    WHERE ${OPEN} AND c.product_id IS NOT NULL
    GROUP BY c.product_id, c.area_id
    HAVING SUM(c.qty) > 0
    ORDER BY c.product_id, SUM(c.qty) DESC, a.sort, a.name`),
  open: db.prepare(`
    SELECT COUNT(*) AS entries,
           COALESCE(SUM(product_id IS NULL), 0) AS unknown,
           COUNT(DISTINCT CASE WHEN product_id IS NULL THEN barcode END) AS unknown_codes,
           MIN(counted_at) AS first_at, MAX(counted_at) AS last_at, MAX(received_at) AS last_sync
    FROM counts c WHERE ${OPEN}`),
  insertInventory: db.prepare(`
    INSERT INTO inventories (name, validated_at, uncounted, backup) VALUES (@name, @validated_at, @uncounted, @backup)`),
  insertLine: db.prepare(`
    INSERT INTO inventory_lines (inventory_id, product_id, code, designation, barcode, unit, price, counted, qty, sold, entries, prev_stock, stock, prev_zone, zone)
    VALUES (@inventory_id, @product_id, @code, @designation, @barcode, @unit, @price, @counted, @qty, @sold, @entries, @prev_stock, @stock, @prev_zone, @zone)`),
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
  untagCounts: db.prepare('UPDATE counts SET inventory_id = NULL WHERE inventory_id = ?'),
  liveIn: db.prepare('SELECT COUNT(*) AS n FROM counts WHERE inventory_id = ? AND deleted_at IS NULL'),
  deleteInventory: db.prepare('DELETE FROM inventories WHERE id = ?'),
};

/** Product id → its zones after validation ("A|B"), for the products counted in at least one zone. */
function newZones() {
  const m = new Map();
  for (const r of q.countedZones.all()) m.set(r.id, m.has(r.id) ? `${m.get(r.id)}|${r.name}` : r.name);
  for (const [id, z] of m) m.set(id, cleanZones(z));
  return m;
}
const sameZones = (a, b) => splitZones(a).map(zoneKey).join('|') === splitZones(b).map(zoneKey).join('|');

/** What validating now would do: shown to the admin before they confirm. */
function check() {
  const rows = q.totals.all();
  const zones = newZones();
  const open = q.open.get();
  const counted = rows.filter((r) => r.entries > 0);
  const uncounted = rows.filter((r) => r.entries === 0);
  const negative = counted
    .filter((r) => r.qty < 0)
    .map((r) => ({ id: r.id, code: r.code, designation: r.designation, qty: round(r.qty) }));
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
    negative: negative.length,
    negative_list: negative.slice(0, 20),
    value: round(counted.reduce((s, r) => s + (r.price ? r.qty * r.price : 0), 0), 2),
    // products that get their zones from the count, and how many of them change zone
    zoned: zones.size,
    zone_changes: rows.filter((r) => zones.has(r.id) && !sameZones(r.zone, zones.get(r.id))).length,
  };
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
      const zones = newZones();
      for (const r of q.totals.all()) {
        const isCounted = r.entries > 0;
        const qty = isCounted ? round(r.qty) : null;
        const stock = isCounted ? qty : uncounted === 'zero' ? 0 : r.stock;
        q.insertLine.run({
          inventory_id: inv,
          product_id: r.id,
          code: r.code,
          designation: r.designation,
          barcode: r.barcode,
          unit: r.unit,
          price: r.price,
          counted: isCounted ? 1 : 0,
          qty,
          sold: round(r.sold),
          entries: r.entries,
          prev_stock: r.stock,
          stock,
          prev_zone: r.zone,
          zone: zones.get(r.id) ?? r.zone,
        });
        if (stock !== r.stock) q.setStock.run(stock, now, r.id);
        if (zones.has(r.id) && zones.get(r.id) !== r.zone) q.setZone.run(zones.get(r.id), now, r.id);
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

  adm.get('/api/admin/inventories/:id', async (req, reply) => {
    const inv = q.byId.get(Number(req.params.id));
    if (!inv) return reply.code(404).send({ error: 'Inventaire introuvable' });
    const lines = q.lines.all(inv.id);
    for (const l of lines) {
      l.diff = round(l.diff);
      l.value = round(l.value, 2);
    }
    return { inventory: { ...inv, latest: inv.id === q.latestId.get().id }, lines };
  });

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
    const file = backupTo(path.join(config.backupDir, `before-undo-${stamp()}.db`));
    const res = db.transaction(() => {
      const restored = q.restoreStock.run({ id: inv.id, now: nowIso() }).changes;
      q.restoreZone.run({ id: inv.id });
      const counts = q.liveIn.get(inv.id).n; // deleted entries come back too, but are not counted here
      q.untagCounts.run(inv.id);
      q.deleteInventory.run(inv.id);
      return { restored, counts };
    })();
    return { ...res, backup: path.basename(file) };
  });
}
