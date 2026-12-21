import { db, nowIso, bumpProductsVersion } from '../db.js';
import { splitZones, cleanZones, zoneKey, parseNumber } from '../csv.js';

// Transfers: the admin moves stock of a product from one zone to another (a delivery left on
// "Quai / Réception" during the count, put away on its shelf after the validation).
// - only between counts: a product with entries in the count in progress cannot be moved, its count
//   decides its stock;
// - the product's total does not change; the source can be its stock without a zone;
// - every transfer is kept in the transfers log. Cancelling one moves the stock back and marks it
//   cancelled, it is never deleted. A transfer made before the latest validation cannot be cancelled
//   any more (the count has replaced those stocks), and that validation cannot be undone while it has
//   transfers made after it.

const round = (n) => Math.round(n * 10000) / 10000;
const EPS = 0.00005;
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

const q = {
  product: db.prepare('SELECT id, code, designation, stock, zone FROM products WHERE id = ?'),
  area: db.prepare('SELECT id, name, code FROM areas WHERE id = ?'),
  zoneQty: db.prepare('SELECT qty FROM zone_stock WHERE product_id = ? AND area_id = ?'),
  placed: db.prepare('SELECT COALESCE(SUM(qty), 0) AS s FROM zone_stock WHERE product_id = ?'),
  putZoneStock: db.prepare(`
    INSERT INTO zone_stock (product_id, area_id, qty) VALUES (?, ?, ?)
    ON CONFLICT(product_id, area_id) DO UPDATE SET qty = excluded.qty`),
  dropZoneStock: db.prepare('DELETE FROM zone_stock WHERE product_id = ? AND area_id = ?'),
  openEntries: db.prepare('SELECT COUNT(*) AS n FROM counts WHERE product_id = ? AND deleted_at IS NULL AND inventory_id IS NULL'),
  latest: db.prepare('SELECT MAX(id) AS id FROM inventories'),
  insert: db.prepare(`
    INSERT INTO transfers (product_id, code, designation, from_area_id, from_zone, to_area_id, to_zone, qty,
                           from_before, to_before, note, inventory_id, created_at)
    VALUES (@product_id, @code, @designation, @from_area_id, @from_zone, @to_area_id, @to_zone, @qty,
            @from_before, @to_before, @note, @inventory_id, @created_at)`),
  byId: db.prepare('SELECT * FROM transfers WHERE id = ?'),
  ofProduct: db.prepare('SELECT * FROM transfers WHERE product_id = ? ORDER BY id DESC LIMIT 200'),
  cancel: db.prepare('UPDATE transfers SET cancelled_at = ? WHERE id = ? AND cancelled_at IS NULL'),
  setZone: db.prepare('UPDATE products SET zone = ?, updated_at = ? WHERE id = ?'),
  activeAfter: db.prepare('SELECT COUNT(*) AS n FROM transfers WHERE inventory_id = ? AND cancelled_at IS NULL'),
};

/** Stock of a product in a zone, or without a zone (area null): what its total holds beyond its zones. */
function stockIn(p, area) {
  if (area) return q.zoneQty.get(p.id, area.id)?.qty ?? 0;
  return p.stock === null ? 0 : round(p.stock - q.placed.get(p.id).s);
}

/** Adds qty (negative: removes it) to the product's stock in a zone; nothing to do for stock without a zone. */
function addTo(p, area, qty) {
  if (!area) return;
  const v = round((q.zoneQty.get(p.id, area.id)?.qty ?? 0) + qty);
  if (Math.abs(v) < EPS) q.dropZoneStock.run(p.id, area.id);
  else q.putZoneStock.run(p.id, area.id, v);
}

/** The product's zones (products.zone) after a move: the destination is added, a source left empty removed. */
function relist(p, gained, emptied) {
  const is = (z, a) => { const k = zoneKey(z); return k === zoneKey(a.name) || (!!a.code && k === zoneKey(a.code)); };
  let list = splitZones(p.zone);
  if (emptied) list = list.filter((z) => !is(z, emptied));
  if (gained && !list.some((z) => is(z, gained))) list.push(gained.name);
  return cleanZones(list);
}

/** Moves qty from one zone to another (null: stock without a zone) and keeps the product's zones in step. */
function move(p, from, to, qty, now) {
  addTo(p, from, -qty);
  addTo(p, to, qty);
  const emptied = from && Math.abs(stockIn(p, from)) < EPS ? from : null;
  const zone = relist(p, to, emptied);
  if (zone !== (p.zone || '')) {
    q.setZone.run(zone, now, p.id);
    bumpProductsVersion();
  }
}

/** Why a transfer cannot be cancelled now, or null when it can. */
function blocker(t) {
  if (t.cancelled_at) return 'Déjà annulé';
  if (!t.product_id) return 'Article supprimé';
  if ((t.inventory_id ?? null) !== (q.latest.get().id ?? null)) return 'Un inventaire a été validé depuis : le comptage a remplacé ces stocks';
  if (q.openEntries.get(t.product_id).n) return 'Article en cours de comptage';
  if (!t.to_area_id || (t.from_zone !== null && !t.from_area_id)) return 'Zone supprimée';
  if ((q.zoneQty.get(t.product_id, t.to_area_id)?.qty ?? 0) < t.qty - EPS) return `${t.to_zone} n'a plus ces ${t.qty} en stock`;
  return null;
}

const view = (t) => {
  const why = blocker(t);
  return { ...t, can_cancel: !why, cancel_blocked: t.cancelled_at ? null : why };
};

/** The transfers of a product, latest first, each with whether it can still be cancelled. */
export const productTransfers = (id) => q.ofProduct.all(id).map(view);

/** Transfers still in effect that were made after this inventory was validated. */
export const transfersAfter = (inventoryId) => q.activeAfter.get(inventoryId).n;

export default function transferRoutes(adm) {
  adm.post('/api/admin/products/:id/transfers', async (req, reply) => {
    const p = q.product.get(Number(req.params.id));
    if (!p) return reply.code(404).send({ error: 'Article introuvable' });
    const b = req.body || {};
    const from = b.from === null || b.from === undefined || b.from === '' ? null : q.area.get(Number(b.from));
    if (from === undefined) return reply.code(400).send({ error: 'Zone de départ introuvable' });
    const to = q.area.get(Number(b.to));
    if (!to) return reply.code(400).send({ error: 'Choisissez la zone d\'arrivée' });
    if (from && from.id === to.id) return reply.code(400).send({ error: 'La zone d\'arrivée est la zone de départ' });
    const qty = round(parseNumber(b.qty) ?? NaN);
    if (!(qty > 0)) return reply.code(400).send({ error: 'Quantité à transférer invalide' });
    if (q.openEntries.get(p.id).n) {
      return reply.code(409).send({ error: 'Article en cours de comptage : validez d\'abord le comptage (Inventaire), puis transférez.' });
    }
    const now = nowIso();
    const res = db.transaction(() => {
      const have = stockIn(p, from);
      if (qty > have + EPS) return { error: `${from ? from.name : 'Sans zone'} n'a que ${have > 0 ? have : 0} en stock` };
      const toBefore = q.zoneQty.get(p.id, to.id)?.qty ?? null;
      move(p, from, to, qty, now);
      const id = q.insert.run({
        product_id: p.id,
        code: p.code,
        designation: p.designation || '',
        from_area_id: from ? from.id : null,
        from_zone: from ? from.name : null,
        to_area_id: to.id,
        to_zone: to.name,
        qty,
        from_before: have,
        to_before: toBefore,
        note: str(b.note, 300),
        inventory_id: q.latest.get().id ?? null,
        created_at: now,
      }).lastInsertRowid;
      return { transfer: view(q.byId.get(id)) };
    })();
    if (res.error) return reply.code(400).send(res);
    return res;
  });

  adm.post('/api/admin/transfers/:id/cancel', async (req, reply) => {
    const t = q.byId.get(Number(req.params.id));
    if (!t) return reply.code(404).send({ error: 'Transfert introuvable' });
    const now = nowIso();
    const res = db.transaction(() => {
      const why = blocker(t);
      if (why) return { error: `Ce transfert ne peut plus être annulé : ${why}` };
      const p = q.product.get(t.product_id);
      move(p, q.area.get(t.to_area_id), t.from_area_id ? q.area.get(t.from_area_id) : null, t.qty, now);
      q.cancel.run(now, t.id);
      return { transfer: view(q.byId.get(t.id)) };
    })();
    if (res.error) return reply.code(409).send(res);
    return res;
  });
}
