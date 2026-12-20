import { db } from '../db.js';
import { splitZones } from '../csv.js';
import { areaIndex, cleanZoneName, ensureAreas, treeSort, zoneParts, SEP } from '../zones.js';

// Zone map: the floors of the building and where each zone lies on them (metres).
// The admin edits the whole map in the browser (drawing or DXF import) and saves it in one go:
// PUT replaces every floor and every zone polygon, in one transaction.

const LIMITS = { floors: 50, zones: 5000, points: 4000, lines: 50000, nameLen: 100 };
const KINDS = new Set(['vente', 'reserve', 'autre']);

// Counts of the inventory in progress (same rule as reports.js).
const LIVE = 'c.deleted_at IS NULL AND c.inventory_id IS NULL';

const q = {
  floors: db.prepare('SELECT id, name, level, geometry FROM floors ORDER BY level, id'),
  zones: db.prepare(`
    SELECT z.id, z.area_id, z.floor_id, z.kind, z.points, a.name, a.code, a.active
    FROM map_zones z JOIN areas a ON a.id = z.area_id
    ORDER BY z.floor_id, z.id`),
  floorIds: db.prepare('SELECT id FROM floors'),
  insertFloor: db.prepare('INSERT INTO floors (name, level, geometry) VALUES (?, ?, ?)'),
  updateFloor: db.prepare('UPDATE floors SET name = ?, level = ?, geometry = ? WHERE id = ?'),
  deleteFloor: db.prepare('DELETE FROM floors WHERE id = ?'),
  clearZones: db.prepare('DELETE FROM map_zones'),
  insertZone: db.prepare('INSERT INTO map_zones (area_id, floor_id, kind, points) VALUES (?, ?, ?, ?)'),
  areaById: db.prepare('SELECT id FROM areas WHERE id = ?'),

  // Products and zones: where a product is kept (products.zone) and where it was counted.
  productZones: db.prepare(`SELECT zone, COUNT(*) AS n FROM products WHERE active = 1 AND zone <> '' GROUP BY zone`),
  planned: db.prepare(`
    SELECT id, code, designation, unit, price, stock, zone FROM products
    WHERE active = 1 AND zone IN (SELECT value FROM json_each(?))`),
  // counts of the zone and its sub-zones, per zone and product
  countedIn: db.prepare(`
    SELECT c.area_id, c.product_id AS id, p.code, p.designation, p.unit, p.price, p.stock, p.zone,
           CASE WHEN c.product_id IS NULL THEN c.barcode END AS barcode,
           SUM(c.qty) AS qty, COUNT(*) AS entries, GROUP_CONCAT(DISTINCT c.counter) AS counters, MAX(c.counted_at) AS last_at
    FROM counts c LEFT JOIN products p ON p.id = c.product_id
    WHERE c.area_id IN (SELECT value FROM json_each(?)) AND ${LIVE}
    GROUP BY c.area_id, COALESCE(c.product_id, 'b:' || c.barcode)`),
  // what the latest validated inventory found there
  lastIn: db.prepare(`
    SELECT c.area_id, c.product_id AS id, SUM(c.qty) AS qty FROM counts c
    WHERE c.area_id IN (SELECT value FROM json_each(?)) AND c.deleted_at IS NULL AND c.product_id IS NOT NULL
      AND c.inventory_id = (SELECT MAX(id) FROM inventories)
    GROUP BY c.area_id, c.product_id`),
  countedElsewhere: db.prepare(`
    SELECT c.product_id AS id, GROUP_CONCAT(DISTINCT a.name) AS areas
    FROM counts c JOIN areas a ON a.id = c.area_id
    WHERE c.area_id NOT IN (SELECT value FROM json_each(?)) AND ${LIVE} AND c.product_id IN (SELECT value FROM json_each(?))
    GROUP BY c.product_id`),
  // counts in progress per zone and product, for the figures of each zone with its sub-zones
  statsRows: db.prepare(`
    SELECT c.area_id, COALESCE(c.product_id, 'b:' || c.barcode) AS k, COUNT(*) AS n, SUM(c.qty * p.price) AS value,
           GROUP_CONCAT(DISTINCT c.counter) AS counters, MAX(c.counted_at) AS last_at
    FROM counts c LEFT JOIN products p ON p.id = c.product_id
    WHERE ${LIVE} AND c.area_id IS NOT NULL
    GROUP BY c.area_id, k`),
};

const bad = (msg) => Object.assign(new Error(msg), { statusCode: 400 });
const r2 = (n) => Math.round(n * 100) / 100;

/** [[x, y]…] with at least `min` finite points, rounded to the centimetre. */
function cleanPoints(v, min, what) {
  if (!Array.isArray(v) || v.length < min || v.length > LIMITS.points) throw bad(`${what} : forme invalide`);
  return v.map((p) => {
    if (!Array.isArray(p) || p.length < 2) throw bad(`${what} : point invalide`);
    const x = Number(p[0]), y = Number(p[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 1e5 || Math.abs(y) > 1e5) throw bad(`${what} : coordonnée invalide`);
    return [r2(x), r2(y)];
  });
}

function cleanGeometry(g, name) {
  g = g && typeof g === 'object' ? g : {};
  const lines = (list, min, what) => {
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list) || list.length > LIMITS.lines) throw bad(`${name} : trop d'éléments (${what})`);
    return list.map((l) => cleanPoints(l, min, `${name} · ${what}`));
  };
  return {
    outline: g.outline ? cleanPoints(g.outline, 3, `${name} · contour`) : null,
    walls: lines(g.walls, 2, 'murs'),
    fixtures: lines(g.fixtures, 3, 'rayonnages'),
  };
}

/** Zones a product's zone text points to (each with its parents, which take in their sub-zones). */
function zonesOfText(idx, text, withParents = true) {
  const ids = new Set();
  for (const z of splitZones(text)) {
    const a = idx.resolve(z);
    if (!a) continue;
    ids.add(a.id);
    if (withParents) for (const p of idx.ancestors(a.id)) ids.add(p.id);
  }
  return ids;
}

/** Number of active products kept in each zone or its sub-zones (area id → n). */
function plannedCounts(idx = areaIndex()) {
  const out = {};
  for (const r of q.productZones.all()) for (const id of zonesOfText(idx, r.zone)) out[id] = (out[id] || 0) + r.n;
  return out;
}

/** Figures of each zone with its sub-zones: entries, products, value, counters, last entry. */
function zoneStats() {
  const idx = areaIndex();
  const acc = new Map();
  const get = (id) => {
    if (!acc.has(id)) acc.set(id, { area_id: id, entries: 0, own_entries: 0, products: new Set(), value: 0, counters: new Set(), last_at: null });
    return acc.get(id);
  };
  for (const r of q.statsRows.all()) {
    const targets = [r.area_id, ...idx.ancestors(r.area_id).map((a) => a.id)];
    targets.forEach((id, i) => {
      const s = get(id);
      s.entries += r.n;
      if (i === 0) s.own_entries += r.n;
      s.products.add(r.k);
      s.value += r.value || 0;
      for (const c of String(r.counters || '').split(',')) if (c) s.counters.add(c);
      if (!s.last_at || r.last_at > s.last_at) s.last_at = r.last_at;
    });
  }
  return idx.areas.map((a) => {
    const s = acc.get(a.id) || get(a.id);
    return { ...s, area: a.name, products: s.products.size, value: Math.round(s.value * 100) / 100, counters: [...s.counters].join(','), subzones: idx.subtree(a.id).length - 1 };
  });
}

function readMap() {
  return {
    floors: q.floors.all().map((f) => ({ id: f.id, name: f.name, level: f.level, ...JSON.parse(f.geometry || '{}') })),
    zones: q.zones.all().map((z) => ({ ...z, points: JSON.parse(z.points), active: !!z.active })),
    planned: plannedCounts(),
    // nearest parent zone of each zone that has one (area id → parent id)
    parents: Object.fromEntries([...areaIndex().parent].map(([id, p]) => [id, p.id])),
  };
}

export default function mapRoutes(adm) {
  adm.get('/api/admin/map', async () => readMap());

  // Figures of each zone, its sub-zones included.
  adm.get('/api/admin/map/stats', async () => zoneStats());

  // Products of one zone and its sub-zones: those kept there (products.zone) and those counted there.
  // Quantities are given per zone (byArea), so the page can narrow the list to one sub-zone.
  adm.get('/api/admin/map/areas/:id/products', async (req, reply) => {
    const idx = areaIndex();
    const a = idx.byId.get(Number(req.params.id));
    if (!a) return reply.code(404).send({ error: 'Zone introuvable' });
    const subIds = idx.subtree(a.id);
    const inSub = new Set(subIds);
    const depth = zoneParts(a.name).length;
    const order = new Map(treeSort(idx.areas).map((x, i) => [x.id, i]));
    const subzones = subIds.slice(1).sort((x, y) => order.get(x) - order.get(y)).map((id) => {
      const s = idx.byId.get(id);
      return { id, name: zoneParts(s.name).slice(depth).join(SEP), ids: idx.subtree(id), active: !!s.active };
    });
    const round = (n) => Math.round(n * 10000) / 10000;
    const rows = new Map();
    // kept there: zone texts that point into the subtree
    const texts = q.productZones.all().map((r) => r.zone);
    const where = new Map();
    for (const t of texts) {
      const ids = [...zonesOfText(idx, t, false)].filter((id) => inSub.has(id));
      if (ids.length) where.set(t, ids);
    }
    for (const p of q.planned.all(JSON.stringify([...where.keys()]))) {
      rows.set(p.id, { ...p, planned: true, kept: where.get(p.zone), byArea: {}, entries: 0, qty: null });
    }
    for (const c of q.countedIn.all(JSON.stringify(subIds))) {
      const k = c.id ?? 'b:' + c.barcode;
      const r = rows.get(k) || { ...c, planned: false, kept: [], byArea: {}, entries: 0, qty: 0, counters: '', last_at: null };
      if (!rows.has(k)) rows.set(k, r);
      r.byArea[c.area_id] = { qty: round(c.qty), entries: c.entries };
      r.entries += c.entries;
      r.qty = round((r.qty || 0) + c.qty);
      r.counters = [...new Set([...String(r.counters || '').split(','), ...String(c.counters || '').split(',')].filter(Boolean))].join(',');
      if (!r.last_at || c.last_at > r.last_at) r.last_at = c.last_at;
    }
    for (const l of q.lastIn.all(JSON.stringify(subIds))) {
      const r = rows.get(l.id);
      if (!r) continue;
      r.lastBy = r.lastBy || {};
      r.lastBy[l.area_id] = round(l.qty);
      r.last_qty = round((r.last_qty || 0) + l.qty);
    }
    const missing = [...rows.values()].filter((r) => r.planned && !r.entries).map((r) => r.id);
    if (missing.length) {
      for (const e of q.countedElsewhere.all(JSON.stringify(subIds), JSON.stringify(missing))) rows.get(e.id).elsewhere = e.areas;
    }
    const list = [...rows.values()].sort((x, y) =>
      String(x.designation || x.code || x.barcode || '').localeCompare(String(y.designation || y.code || y.barcode || ''), 'fr'));
    return { area: { id: a.id, name: a.name, code: a.code }, planned: list.filter((r) => r.planned).length, subzones, rows: list };
  });

  // Delete the whole map: floors and zone polygons. The zones (areas) and their counts stay.
  adm.delete('/api/admin/map', async () => {
    db.transaction(() => {
      q.clearZones.run();
      db.prepare('DELETE FROM floors').run();
    })();
    return readMap();
  });

  // Body: { floors: [{ id?, key, name, level, outline, walls, fixtures }],
  //         zones:  [{ floor: key, area_id?, name, kind, points }] }
  // Floors without an id are created; existing floors missing from the list are deleted (with their zones).
  // A zone names its area by id, or by name: an unknown name creates the area.
  adm.put('/api/admin/map', { bodyLimit: 16 * 1024 * 1024 }, async (req) => {
    const b = req.body || {};
    const floors = Array.isArray(b.floors) ? b.floors : [];
    const zones = Array.isArray(b.zones) ? b.zones : [];
    if (floors.length > LIMITS.floors) throw bad(`Au plus ${LIMITS.floors} niveaux`);
    if (zones.length > LIMITS.zones) throw bad(`Au plus ${LIMITS.zones} zones sur le plan`);

    const cleanFloors = floors.map((f, i) => {
      const name = typeof f.name === 'string' ? f.name.trim().slice(0, LIMITS.nameLen) : '';
      if (!name) throw bad(`Niveau ${i + 1} : nom obligatoire`);
      const level = Math.trunc(Number(f.level));
      if (!Number.isFinite(level) || Math.abs(level) > 200) throw bad(`${name} : niveau invalide`);
      return { id: Number(f.id) || null, key: String(f.key ?? f.id ?? i), name, level, geometry: cleanGeometry(f, name) };
    });
    const cleanZones = zones.map((z, i) => {
      const what = `Zone ${typeof z.name === 'string' && z.name.trim() ? z.name.trim() : i + 1}`;
      return {
        floor: String(z.floor ?? ''),
        area_id: Number(z.area_id) || null,
        name: typeof z.name === 'string' ? cleanZoneName(z.name) : '',
        kind: KINDS.has(z.kind) ? z.kind : 'vente',
        points: cleanPoints(z.points, 3, what),
      };
    });

    const created = [];
    db.transaction(() => {
      const keep = new Set();
      const idOf = new Map();
      const existing = new Set(q.floorIds.all().map((r) => r.id));
      for (const f of cleanFloors) {
        const geo = JSON.stringify(f.geometry);
        let id = f.id && existing.has(f.id) ? f.id : null;
        if (id) q.updateFloor.run(f.name, f.level, geo, id);
        else id = Number(q.insertFloor.run(f.name, f.level, geo).lastInsertRowid);
        keep.add(id);
        idOf.set(f.key, id);
        if (f.id) idOf.set(String(f.id), id);
      }
      for (const id of existing) if (!keep.has(id)) q.deleteFloor.run(id);

      q.clearZones.run();
      for (const z of cleanZones) {
        const floorId = idOf.get(z.floor);
        if (!floorId) throw bad(`${z.name || 'Zone'} : niveau inconnu`);
        let areaId = z.area_id && q.areaById.get(z.area_id) ? z.area_id : null;
        if (!areaId) {
          if (!z.name) throw bad('Une forme du plan n\'est assignée à aucune zone');
          // a new zone, with its missing parents ("Réserve / Allée 4" also creates "Réserve")
          const r = ensureAreas([z.name]);
          areaId = r.ids[0];
          created.push(...r.created);
        }
        q.insertZone.run(areaId, floorId, z.kind, JSON.stringify(z.points));
      }
    })();
    return { ...readMap(), created };
  });
}
