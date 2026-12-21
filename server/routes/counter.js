import { db, settings, nowIso } from '../db.js';
import { treeSort } from '../zones.js';
import {
  checkCounterPin,
  issueCounterToken,
  requireCounter,
  isBlocked,
  recordFail,
  clearFails,
} from '../auth.js';

const q = {
  areas: db.prepare('SELECT id, name, code, sort FROM areas WHERE active = 1 ORDER BY sort, name COLLATE NOCASE'),
  products: db.prepare(
    'SELECT id, code, designation, barcode, price, unit, extra, supplier_code FROM products WHERE active = 1 ORDER BY code'
  ),
  productById: db.prepare('SELECT id FROM products WHERE id = ?'),
  productByCode: db.prepare('SELECT id FROM products WHERE code = ?'),
  productByBarcode: db.prepare(
    `SELECT id FROM products WHERE barcode = @b OR ('|' || barcode || '|') LIKE ('%|' || @b || '|%') LIMIT 1`
  ),
  areaById: db.prepare('SELECT id FROM areas WHERE id = ?'),
  insertCount: db.prepare(`
    INSERT INTO counts (uid, product_id, barcode, area_id, counter, qty, note, device, counted_at)
    VALUES (@uid, @product_id, @barcode, @area_id, @counter, @qty, @note, @device, @counted_at)
    ON CONFLICT(uid) DO NOTHING`),
  deleteCount: db.prepare(
    'UPDATE counts SET deleted_at = ?, updated_at = ? WHERE uid = ? AND device = ? AND deleted_at IS NULL AND inventory_id IS NULL'
  ),
};

// The product list is the biggest payload and identical for every phone: build it once per version.
// Row format: [id, code, designation, barcode, price, unit, extra, supplier_code], where extra holds the
// values of the other CSV columns (supplier, family…) as one text, so the phones can search them too.
// The expected stock is never sent: counters must not see it.
const ROW_FORMAT = 3; // bump when the row format changes, so phones download the list again
let productsCache = { version: null, body: null };
function extraText(json) {
  if (!json) return '';
  try {
    return Object.values(JSON.parse(json)).join(' · ');
  } catch {
    return '';
  }
}
function productsPayload() {
  const version = ROW_FORMAT + '-' + settings.get('products_version', '0');
  if (productsCache.version !== version) {
    const rows = q.products.raw().all();
    for (const r of rows) r[6] = extraText(r[6]);
    productsCache = { version, body: JSON.stringify({ v: version, rows }) };
  }
  return productsCache;
}

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function resolveProduct(item) {
  const id = Number(item.productId);
  if (Number.isInteger(id) && id > 0 && q.productById.get(id)) return id;
  const code = str(item.code, 100);
  if (code) {
    const p = q.productByCode.get(code);
    if (p) return p.id;
  }
  const bc = str(item.barcode, 100);
  if (bc) {
    const p = q.productByBarcode.get({ b: bc });
    if (p) return p.id;
  }
  return null;
}

const syncTx = db.transaction((device, items, deletes) => {
  const accepted = [];
  const rejected = [];
  for (const it of items) {
    const uid = str(it.uid, 64);
    const qty = Number(it.qty);
    const counter = str(it.counter, 80);
    if (!uid || !counter || !Number.isFinite(qty) || Math.abs(qty) > 1e9) {
      // Negative quantities are sales recorded while the shop stays open during the count.
      if (uid) rejected.push(uid);
      continue;
    }
    try {
      const areaId = Number(it.areaId);
      const countedAt = !Number.isNaN(Date.parse(it.countedAt)) ? new Date(it.countedAt).toISOString() : nowIso();
      q.insertCount.run({
        uid,
        product_id: resolveProduct(it),
        barcode: str(it.barcode, 100),
        area_id: Number.isInteger(areaId) && q.areaById.get(areaId) ? areaId : null,
        counter,
        qty,
        note: str(it.note, 500),
        device,
        counted_at: countedAt,
      });
    } catch (err) {
      console.error('[sync] item rejected', uid, err.message);
      rejected.push(uid);
      continue;
    }
    accepted.push(uid); // also when it already existed: the phone resent it after a lost response
  }
  const now = nowIso();
  const deleted = [];
  for (const raw of deletes) {
    const uid = str(raw, 64);
    if (!uid) continue;
    q.deleteCount.run(now, now, uid, device);
    deleted.push(uid);
  }
  return { accepted, rejected, deleted };
});

export default async function counterRoutes(app) {
  app.post('/api/login', async (req, reply) => {
    const key = `pin:${req.ip}`;
    if (isBlocked(key)) return reply.code(429).send({ error: 'Trop de tentatives. Réessayez dans 10 minutes.' });
    const pin = str(req.body?.pin, 64);
    if (!pin || !checkCounterPin(pin)) {
      recordFail(key);
      return reply.code(401).send({ error: 'Code incorrect' });
    }
    clearFails(key);
    return { token: issueCounterToken() };
  });

  app.get('/api/ping', async () => ({ ok: true, time: nowIso() }));

  app.register(async (priv) => {
    priv.addHook('onRequest', requireCounter);

    // parents before their sub-zones ("Réserve", "Réserve / Allée 1"…)
    priv.get('/api/areas', async () => treeSort(q.areas.all()));

    priv.get('/api/products', async (req, reply) => {
      const { version, body } = productsPayload();
      const etag = `"p${version}"`;
      reply.header('ETag', etag).header('Cache-Control', 'no-cache');
      if (req.headers['if-none-match'] === etag) return reply.code(304).send();
      return reply.type('application/json').send(body);
    });

    priv.post('/api/sync', { bodyLimit: 2 * 1024 * 1024 }, async (req, reply) => {
      const device = str(req.body?.device, 64);
      const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 1000) : [];
      const deletes = Array.isArray(req.body?.deletes) ? req.body.deletes.slice(0, 1000) : [];
      if (!device) return reply.code(400).send({ error: 'Appareil non identifié' });
      return syncTx(device, items, deletes);
    });
  });
}
