import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// a throwaway database: never the one in data/
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'inventar-version-'));
const { db, tagged } = await import('../server/db.js');
const { ensureAreas } = await import('../server/zones.js');
const { default: Fastify } = await import('fastify');
const { default: inventoryRoutes } = await import('../server/routes/inventory.js');

const app = Fastify();
inventoryRoutes(app);
app.get('/list', async (req, reply) => tagged(req, reply, () => db.prepare('SELECT id, code FROM products ORDER BY id').all()));
await app.ready();

const get = (url, etag) => app.inject({ method: 'GET', url, headers: etag ? { 'if-none-match': etag } : {} });
const json = async (url) => {
  const res = await get(url);
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
};

const { ids: [A, B] } = ensureAreas(['Rayon 1', 'Réserve']);
const product = (code, price, active = 1) =>
  Number(db.prepare('INSERT INTO products (code, designation, price, active) VALUES (?, ?, ?, ?)').run(code, code, price, active).lastInsertRowid);
let n = 0;
const count = (productId, area, qty, barcode = '') =>
  db.prepare("INSERT INTO counts (uid, product_id, barcode, area_id, counter, qty, counted_at) VALUES (?, ?, ?, ?, 'Léa', ?, '2026-12-21T10:00:00Z')")
    .run(`u${++n}`, productId, barcode, area, qty);

test('a list is answered 304 until something is written, then sent again', async () => {
  product('P0', 1);
  const first = await get('/list');
  const tag = first.headers.etag;
  assert.match(tag, /^"d[0-9a-z]+-\d+-\d+"$/);
  assert.equal((await get('/list', tag)).statusCode, 304);
  assert.equal((await get('/list', 'W/' + tag)).statusCode, 304, 'a proxy may weaken the ETag');

  db.prepare("UPDATE settings SET value = value WHERE key = 'nothing'").run(); // matches no row: no change
  assert.equal((await get('/list', tag)).statusCode, 304);

  db.prepare("UPDATE products SET designation = 'Vis' WHERE code = 'P0'").run(); // any table, any write
  const after = await get('/list', tag);
  assert.equal(after.statusCode, 200);
  assert.notEqual(after.headers.etag, tag);

  // a write from another process (a script, the sqlite3 shell) changes it too
  const other = new (db.constructor)(db.name);
  other.prepare("UPDATE products SET designation = 'Écrou' WHERE code = 'P0'").run();
  other.close();
  assert.equal((await get('/list', after.headers.etag)).statusCode, 200);
});

test('the Inventaire banner gives the same figures as the full check', async () => {
  const vis = product('VIS', 2.5);
  const ecrou = product('ECR', null); // no price: no value
  const vendu = product('VND', 4); // only sold: negative
  const gratuit = product('GRT', 0);
  product('JAMAIS', 9); // never counted
  product('OFF', 3, 0); // inactive, not counted: not a product of the count
  const offCounted = product('OFF2', 1, 0); // inactive but counted: it is
  count(vis, A, 10);
  count(vis, B, 5);
  count(vis, A, -2); // a sale
  count(ecrou, A, 7);
  count(vendu, B, -3);
  count(gratuit, A, 4);
  count(offCounted, A, 1);
  count(null, A, 2, '400999'); // unknown barcode
  db.prepare("UPDATE counts SET deleted_at = '2026-12-21T11:00:00Z' WHERE uid = ?").run(`u${n - 1}`); // deleted: ignored

  const check = await json('/api/admin/inventory/check');
  const status = await json('/api/admin/inventory/status');
  for (const k of ['entries', 'unknown', 'first_at', 'products', 'counted', 'uncounted', 'negative', 'negative_list', 'value']) {
    assert.deepEqual(status[k], check[k], k);
  }
  assert.equal(status.counted, 4);
  assert.equal(status.negative, 1);
  assert.deepEqual(status.negative_list.map((r) => r.code), ['VND']);
  assert.equal(status.value, 13 * 2.5 - 3 * 4);
});
