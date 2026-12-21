import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// a throwaway database: never the one in data/
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'inventar-zonestock-'));
const { db } = await import('../server/db.js');
const { ensureAreas } = await import('../server/zones.js');
const { summary } = await import('../server/reports.js');
const { default: Fastify } = await import('fastify');
const { default: inventoryRoutes } = await import('../server/routes/inventory.js');

const app = Fastify();
inventoryRoutes(app);
await app.ready();

const call = async (method, url, payload) => {
  const res = await app.inject({ method, url, payload });
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
};
const validate = (uncounted) => call('POST', '/api/admin/inventory/validate', { name: 'Test', uncounted });

const { ids: [A, R20, B] } = ensureAreas(['A', 'A / Regal 20', 'B']);
const P = Number(db.prepare("INSERT INTO products (code, designation, stock, zone) VALUES ('P1', 'Vis', 100, 'A|B')").run().lastInsertRowid);
const Q = Number(db.prepare("INSERT INTO products (code, designation, stock) VALUES ('P2', 'Écrou', 12)").run().lastInsertRowid);

let n = 0;
const count = (area, qty, product = P) =>
  db.prepare("INSERT INTO counts (uid, product_id, area_id, counter, qty, counted_at) VALUES (?, ?, ?, 'Léa', ?, '2026-12-21T10:00:00Z')")
    .run(`u${++n}`, product, area, qty);
const zones = (product = P) =>
  Object.fromEntries(db.prepare('SELECT area_id, qty FROM zone_stock WHERE product_id = ?').all(product).map((z) => [z.area_id, z.qty]));
const product = (id = P) => db.prepare('SELECT stock, zone FROM products WHERE id = ?').get(id);

test('first count: each zone gets its own stock, the zone-less stock is replaced', async () => {
  count(A, 40);
  count(B, 30);
  await validate('keep');
  assert.deepEqual(zones(), { [A]: 40, [B]: 30 });
  assert.deepEqual(product(), { stock: 70, zone: 'A|B' });
  assert.equal(product(Q).stock, 12); // not counted, kept
});

test('counting a product again in one zone only changes that zone', async () => {
  count(A, 20);
  count(A, 5);
  const c = await call('GET', '/api/admin/inventory/check');
  assert.equal(c.other_zones, 1); // B still holds stock and was not counted
  const inv = await validate('keep');
  assert.deepEqual(zones(), { [A]: 25, [B]: 30 });
  assert.equal(product().stock, 55);

  // the inventory keeps every zone: the counted one and the one kept as it was
  const { lines } = await call('GET', `/api/admin/inventories/${inv.id}`);
  const line = lines.find((l) => l.code === 'P1');
  assert.deepEqual(line.zones.map((z) => [z.zone, z.prev, z.stock, z.qty]).sort(), [['A', 40, 25, 25], ['B', 30, 30, null]]);
});

test('a sub-zone is a zone of its own: its parent keeps its stock', async () => {
  count(R20, 5);
  await validate('keep');
  assert.deepEqual(zones(), { [A]: 25, [B]: 30, [R20]: 5 });
  assert.equal(product().stock, 60);
  assert.equal(product().zone, 'B|A|A / Regal 20');
});

test('a zone with only sales keeps its stock minus what was sold; Article × Zone shows the zone stock', async () => {
  count(A, 10);
  count(B, -3);
  const rows = summary('product_area').filter((r) => r.code === 'P1');
  assert.deepEqual(rows.map((r) => [r.area, r.qty, r.stock, r.diff]), [['A', 10, 25, -15], ['B', -3, 30, -33]]);
  const inv = await validate('keep');
  assert.deepEqual(zones(), { [A]: 10, [B]: 27, [R20]: 5 });
  assert.equal(product().stock, 42);

  // undo puts every zone stock back and the counts return
  await call('POST', `/api/admin/inventories/${inv.id}/undo`, {});
  assert.deepEqual(zones(), { [A]: 25, [B]: 30, [R20]: 5 });
  assert.equal(product().stock, 60);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM counts WHERE inventory_id IS NULL').get().n, 2);
  db.prepare('DELETE FROM counts WHERE inventory_id IS NULL').run();
});

test('full inventory: zones and products not counted go to 0', async () => {
  count(A, 7);
  await validate('zero');
  assert.deepEqual(zones(), { [A]: 7 });
  assert.deepEqual(product(), { stock: 7, zone: 'A' });
  assert.equal(product(Q).stock, 0);
});
