import { db } from '../db.js';
import { zoneKey, splitZones } from '../csv.js';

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
  areaByName: db.prepare('SELECT id FROM areas WHERE name = ? COLLATE NOCASE'),
  insertArea: db.prepare('INSERT INTO areas (name, sort) VALUES (?, ?)'),
  maxAreaSort: db.prepare('SELECT COALESCE(MAX(sort), 0) AS m FROM areas'),

  // Products and zones: where a product is expected (products.zone, from the import) and where it was counted.
  area: db.prepare('SELECT id, name, code FROM areas WHERE id = ?'),
  areaKeys: db.prepare('SELECT id, name, code FROM areas'),
  productZones: db.prepare(`SELECT zone, COUNT(*) AS n FROM products WHERE active = 1 AND zone <> '' GROUP BY zone`),
  planned: db.prepare(`
    SELECT id, code, designation, unit, price, stock, zone FROM products
    WHERE active = 1 AND zone IN (SELECT value FROM json_each(?))`),
  // what the latest validated inventory found in the zone
  lastHere: db.prepare(`
    SELECT c.product_id AS id, SUM(c.qty) AS qty FROM counts c
    WHERE c.area_id = ? AND c.deleted_at IS NULL AND c.product_id IS NOT NULL
      AND c.inventory_id = (SELECT MAX(id) FROM inventories)
    GROUP BY c.product_id`),
  countedHere: db.prepare(`
    SELECT c.product_id AS id, p.code, p.designation, p.unit, p.price, p.stock, p.zone,
           CASE WHEN c.product_id IS NULL THEN c.barcode END AS barcode,
           SUM(c.qty) AS qty, COUNT(*) AS entries, GROUP_CONCAT(DISTINCT c.counter) AS counters, MAX(c.counted_at) AS last_at
    FROM counts c LEFT JOIN products p ON p.id = c.product_id
    WHERE c.area_id = ? AND ${LIVE}
    GROUP BY COALESCE(c.product_id, 'b:' || c.barcode)`),
  countedElsewhere: db.prepare(`
    SELECT c.product_id AS id, GROUP_CONCAT(DISTINCT a.name) AS areas
    FROM counts c JOIN areas a ON a.id = c.area_id
    WHERE c.area_id <> ? AND ${LIVE} AND c.product_id IN (SELECT value FROM json_each(?))
    GROUP BY c.product_id`),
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

/** Zone (area) id for each zone key: its name, and its code when it has one. */
function areaKeyMap() {
  const m = new Map();
  const areas = q.areaKeys.all();
  for (const a of areas) if (a.code && zoneKey(a.code)) m.set(zoneKey(a.code), a.id);
  for (const a of areas) m.set(zoneKey(a.name), a.id); // a name wins over a code
  return m;
}

/** Number of active products expected in each zone (area id → n), from the zone column of the import. */
function plannedCounts() {
  const keys = areaKeyMap();
  const out = {};
  for (const r of q.productZones.all()) {
    const ids = new Set(splitZones(r.zone).map((z) => keys.get(zoneKey(z))).filter(Boolean));
    for (const id of ids) out[id] = (out[id] || 0) + r.n;
  }
  return out;
}

function readMap() {
  return {
    floors: q.floors.all().map((f) => ({ id: f.id, name: f.name, level: f.level, ...JSON.parse(f.geometry || '{}') })),
    zones: q.zones.all().map((z) => ({ ...z, points: JSON.parse(z.points), active: !!z.active })),
    planned: plannedCounts(),
  };
}

export default function mapRoutes(adm) {
  adm.get('/api/admin/map', async () => readMap());

  // Products of one zone: those the import puts there (planned) and those counted there, in one list.
  adm.get('/api/admin/map/areas/:id/products', async (req, reply) => {
    const area = q.area.get(Number(req.params.id));
    if (!area) return reply.code(404).send({ error: 'Zone introuvable' });
    const keys = areaKeyMap();
    const zones = q.productZones.all().map((r) => r.zone).filter((zs) => splitZones(zs).some((z) => keys.get(zoneKey(z)) === area.id));
    const rows = new Map();
    for (const p of q.planned.all(JSON.stringify(zones))) rows.set(p.id, { ...p, planned: true, qty: null, entries: 0 });
    for (const c of q.countedHere.all(area.id)) {
      const k = c.id ?? 'b:' + c.barcode;
      rows.set(k, { ...(rows.get(k) || { planned: false }), ...c, qty: Math.round(c.qty * 10000) / 10000 });
    }
    for (const l of q.lastHere.all(area.id)) if (rows.has(l.id)) rows.get(l.id).last_qty = Math.round(l.qty * 10000) / 10000;
    const missing = [...rows.values()].filter((r) => r.planned && !r.entries).map((r) => r.id);
    if (missing.length) {
      for (const e of q.countedElsewhere.all(area.id, JSON.stringify(missing))) rows.get(e.id).elsewhere = e.areas;
    }
    const list = [...rows.values()].sort((a, b) =>
      String(a.designation || a.code || a.barcode || '').localeCompare(String(b.designation || b.code || b.barcode || ''), 'fr'));
    return { area, planned: list.filter((r) => r.planned).length, rows: list };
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
        name: typeof z.name === 'string' ? z.name.trim().slice(0, LIMITS.nameLen) : '',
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
      let sort = q.maxAreaSort.get().m;
      for (const z of cleanZones) {
        const floorId = idOf.get(z.floor);
        if (!floorId) throw bad(`${z.name || 'Zone'} : niveau inconnu`);
        let areaId = z.area_id && q.areaById.get(z.area_id) ? z.area_id : null;
        if (!areaId) {
          if (!z.name) throw bad('Une forme du plan n\'est assignée à aucune zone');
          areaId = q.areaByName.get(z.name)?.id;
          if (!areaId) {
            areaId = Number(q.insertArea.run(z.name, ++sort).lastInsertRowid);
            created.push(z.name);
          }
        }
        q.insertZone.run(areaId, floorId, z.kind, JSON.stringify(z.points));
      }
    })();
    return { ...readMap(), created };
  });
}
