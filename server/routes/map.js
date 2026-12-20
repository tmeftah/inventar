import { db } from '../db.js';

// Zone map: the floors of the building and where each zone lies on them (metres).
// The admin edits the whole map in the browser (drawing or DXF import) and saves it in one go:
// PUT replaces every floor and every zone polygon, in one transaction.

const LIMITS = { floors: 50, zones: 5000, points: 4000, lines: 50000, nameLen: 100 };
const KINDS = new Set(['vente', 'reserve', 'autre']);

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

function readMap() {
  return {
    floors: q.floors.all().map((f) => ({ id: f.id, name: f.name, level: f.level, ...JSON.parse(f.geometry || '{}') })),
    zones: q.zones.all().map((z) => ({ ...z, points: JSON.parse(z.points), active: !!z.active })),
  };
}

export default function mapRoutes(adm) {
  adm.get('/api/admin/map', async () => readMap());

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
