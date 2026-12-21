import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// a throwaway database: never the one in data/
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'inventar-transfers-'));
const { db } = await import('../server/db.js');
const { ensureAreas } = await import('../server/zones.js');
const { default: Fastify } = await import('fastify');
const { default: inventoryRoutes } = await import('../server/routes/inventory.js');
const { default: transferRoutes, productTransfers } = await import('../server/routes/transfers.js');

const app = Fastify();
inventoryRoutes(app);
transferRoutes(app);
await app.ready();

const send = (method, url, payload) => app.inject({ method, url, payload });
const call = async (method, url, payload) => {
  const res = await send(method, url, payload);
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
};
const refused = async (status, method, url, payload) => {
  const res = await send(method, url, payload);
  assert.equal(res.statusCode, status, res.body);
  return res.json().error;
};
const validate = () => call('POST', '/api/admin/inventory/validate', { name: 'Test', uncounted: 'keep' });

const { ids: [QUAI, RES, RAYON] } = ensureAreas(['Quai / Réception', 'Réserve', 'Rayon 1']);
const M = Number(db.prepare("INSERT INTO products (code, designation, stock) VALUES ('M1', 'Moteur', 0)").run().lastInsertRowid);
const N = Number(db.prepare("INSERT INTO products (code, designation, stock) VALUES ('N1', 'Écrou', 12)").run().lastInsertRowid);

let n = 0;
const count = (area, qty, product = M) =>
  db.prepare("INSERT INTO counts (uid, product_id, area_id, counter, qty, counted_at) VALUES (?, ?, ?, 'Léa', ?, '2026-12-21T10:00:00Z')")
    .run(`u${++n}`, product, area, qty);
const zones = (product = M) =>
  Object.fromEntries(db.prepare('SELECT area_id, qty FROM zone_stock WHERE product_id = ?').all(product).map((z) => [z.area_id, z.qty]));
const product = (id = M) => db.prepare('SELECT stock, zone FROM products WHERE id = ?').get(id);
const transfer = (body, id = M) => call('POST', `/api/admin/products/${id}/transfers`, body);

let inv, t1, t2;

test('a delivery counted on the dock is moved to its shelf after the validation', async () => {
  count(RES, 50);
  count(QUAI, 100);
  inv = await validate();
  assert.deepEqual(zones(), { [QUAI]: 100, [RES]: 50 });

  t1 = (await transfer({ from: QUAI, to: RES, qty: '100', note: 'BL 4711' })).transfer;
  assert.deepEqual(zones(), { [RES]: 150 });
  assert.deepEqual(product(), { stock: 150, zone: 'Réserve' }); // the total stays, the empty dock leaves its zones
  assert.equal(t1.from_zone, 'Quai / Réception');
  assert.equal(t1.to_zone, 'Réserve');
  assert.deepEqual([t1.from_before, t1.to_before, t1.qty, t1.note, t1.inventory_id], [100, 50, 100, 'BL 4711', inv.id]);
  assert.equal(t1.can_cancel, true);
});

test('part of a zone can be moved; the destination joins the product zones', async () => {
  t2 = (await transfer({ from: RES, to: RAYON, qty: '30,5' })).transfer;
  assert.deepEqual(zones(), { [RES]: 119.5, [RAYON]: 30.5 });
  assert.deepEqual(product(), { stock: 150, zone: 'Réserve|Rayon 1' });
  assert.deepEqual(productTransfers(M).map((t) => t.id), [t2.id, t1.id]); // latest first
});

test('a transfer is refused when it does not add up', async () => {
  assert.match(await refused(400, 'POST', `/api/admin/products/${M}/transfers`, { from: RES, to: RAYON, qty: 500 }), /n'a que 119.5/);
  assert.match(await refused(400, 'POST', `/api/admin/products/${M}/transfers`, { from: RES, to: RES, qty: 1 }), /zone de départ/);
  assert.match(await refused(400, 'POST', `/api/admin/products/${M}/transfers`, { from: RES, to: RAYON, qty: 0 }), /Quantité/);
  assert.match(await refused(400, 'POST', `/api/admin/products/${M}/transfers`, { from: QUAI, to: RAYON, qty: 1 }), /n'a que 0/);
  assert.match(await refused(400, 'POST', `/api/admin/products/${M}/transfers`, { from: RES, qty: 1 }), /arrivée/);
  // while the product is being counted, its count decides
  count(RAYON, 1);
  assert.match(await refused(409, 'POST', `/api/admin/products/${M}/transfers`, { from: RES, to: RAYON, qty: 1 }), /en cours de comptage/);
  assert.equal(productTransfers(M)[0].can_cancel, false);
  db.prepare('DELETE FROM counts WHERE inventory_id IS NULL').run();
  assert.deepEqual(zones(), { [RES]: 119.5, [RAYON]: 30.5 });
});

test('the validation cannot be undone while its stocks were moved since', async () => {
  assert.match(await refused(409, 'POST', `/api/admin/inventories/${inv.id}/undo`, {}), /2 transferts/);
});

test('cancelling moves the stock back and keeps the transfer in the log', async () => {
  const c = (await call('POST', `/api/admin/transfers/${t2.id}/cancel`)).transfer;
  assert.ok(c.cancelled_at);
  assert.equal(c.can_cancel, false);
  assert.deepEqual(zones(), { [RES]: 150 });
  assert.deepEqual(product(), { stock: 150, zone: 'Réserve' });
  assert.match(await refused(409, 'POST', `/api/admin/transfers/${t2.id}/cancel`), /Déjà annulé/);

  await call('POST', `/api/admin/transfers/${t1.id}/cancel`);
  assert.deepEqual(zones(), { [QUAI]: 100, [RES]: 50 });
  assert.deepEqual(product(), { stock: 150, zone: 'Réserve|Quai / Réception' });
  assert.equal(productTransfers(M).length, 2);
  assert.ok(productTransfers(M).every((t) => t.cancelled_at));

  // nothing moved any more: the validation can be undone
  await call('POST', `/api/admin/inventories/${inv.id}/undo`, {});
  assert.deepEqual(zones(), {});
  db.prepare('DELETE FROM counts WHERE inventory_id IS NULL').run();
});

test('stock without a zone can be given a zone', async () => {
  const { transfer: t } = await transfer({ from: null, to: RAYON, qty: 5 }, N);
  assert.equal(t.from_zone, null);
  assert.equal(t.from_before, 12);
  assert.deepEqual(zones(N), { [RAYON]: 5 });
  assert.deepEqual(product(N), { stock: 12, zone: 'Rayon 1' });
  assert.match(await refused(400, 'POST', `/api/admin/products/${N}/transfers`, { to: RAYON, qty: 8 }), /Sans zone n'a que 7/);
});

test('after a new validation, earlier transfers can no longer be cancelled', async () => {
  const { transfer: t } = await transfer({ from: null, to: QUAI, qty: 2 }, N);
  count(RAYON, 5, N);
  const next = await validate();
  const [last] = productTransfers(N);
  assert.equal(last.id, t.id);
  assert.equal(last.can_cancel, false);
  assert.match(last.cancel_blocked, /inventaire a été validé/);
  assert.match(await refused(409, 'POST', `/api/admin/transfers/${t.id}/cancel`), /ne peut plus être annulé/);
  // made before it, so they do not stop that validation from being undone
  await call('POST', `/api/admin/inventories/${next.id}/undo`, {});
});
