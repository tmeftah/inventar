import { db } from './db.js';
import { zoneKey } from './csv.js';

// Zones can be nested by their name: "Réserve RDC / Allée 1 / Étagère B" is a sub-zone of
// "Réserve RDC / Allée 1", itself a sub-zone of "Réserve RDC". The parents are zones too (created when
// missing), so a store can refine its storage over time without touching what exists: the counts, the
// map shapes and the product zones of a parent take in its sub-zones.

export const SEP = ' / ';
export const NAME_MAX = 200;

/** "Réserve/ Allée 1 /" → ["Réserve", "Allée 1"] */
export const zoneParts = (name) =>
  String(name ?? '')
    .split('/')
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
/** Canonical spelling: parts joined by " / ". */
export const cleanZoneName = (name) => zoneParts(name).join(SEP).slice(0, NAME_MAX);

const allAreas = db.prepare('SELECT id, name, code, sort, active FROM areas');

/** Lookups on the zones: by name, code, parent, sub-zones, and a product's zone name → zone. */
export function areaIndex(areas = allAreas.all()) {
  const byId = new Map(areas.map((a) => [a.id, a]));
  const byKey = new Map(areas.map((a) => [zoneKey(a.name), a]));
  const byCode = new Map();
  for (const a of areas) if (a.code && zoneKey(a.code) && !byKey.has(zoneKey(a.code))) byCode.set(zoneKey(a.code), a);
  // nearest existing ancestor: "A / B / C" without "A / B" hangs under "A"
  const nearest = (k) => {
    const parts = k.split('/');
    for (let i = parts.length - 1; i > 0; i--) {
      const p = byKey.get(parts.slice(0, i).join('/'));
      if (p) return p;
    }
    return null;
  };
  const parent = new Map();
  const children = new Map();
  for (const a of areas) {
    const p = nearest(zoneKey(a.name));
    if (!p) continue;
    parent.set(a.id, p);
    if (!children.has(p.id)) children.set(p.id, []);
    children.get(p.id).push(a);
  }
  const ancestors = (id) => {
    const out = [];
    for (let p = parent.get(id); p; p = parent.get(p.id)) out.push(p);
    return out;
  };
  const subtree = (id) => {
    const out = [id];
    for (let i = 0; i < out.length; i++) for (const c of children.get(out[i]) || []) out.push(c.id);
    return out;
  };
  /** A zone name as written on a product: its zone, else its code, else its nearest existing parent. */
  const resolve = (z) => {
    const k = zoneKey(z);
    if (!k) return null;
    return byKey.get(k) || byCode.get(k) || nearest(k);
  };
  return { areas, byId, byKey, parent, children, ancestors, subtree, resolve };
}

/** Tree order: parents before their sub-zones; each level by its order number, then name. */
export function treeSort(areas) {
  const idx = areaIndex(areas);
  const chain = new Map(areas.map((a) => [a.id, [...idx.ancestors(a.id)].reverse().concat(a)]));
  return [...areas].sort((x, y) => {
    const a = chain.get(x.id), b = chain.get(y.id);
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      if (a[i] === b[i]) continue;
      return (a[i].sort - b[i].sort) || a[i].name.localeCompare(b[i].name, 'fr', { sensitivity: 'base' });
    }
    return a.length - b.length;
  });
}

const insert = db.prepare('INSERT INTO areas (name, code, sort) VALUES (?, ?, ?)');
const maxSort = db.prepare('SELECT COALESCE(MAX(sort), 0) AS m FROM areas');

/**
 * Create zones with their missing parents ("A / B / C" also creates "A" and "A / B").
 * Returns { ids: id of each name (existing or new), created: [names], skipped: [names already there] }.
 * Run inside a transaction.
 */
export function ensureAreas(names, code = null) {
  const byKey = new Map(allAreas.all().map((a) => [zoneKey(a.name), a]));
  let sort = maxSort.get().m;
  const created = [];
  const skipped = [];
  const ids = [];
  for (const raw of names) {
    const parts = zoneParts(raw);
    if (!parts.length) { ids.push(null); continue; }
    let id = null;
    let base = ''; // spelling of the parents as they already exist
    for (let i = 1; i <= parts.length; i++) {
      const name = (base ? base + SEP : '') + parts[i - 1];
      const k = zoneKey(name);
      const found = byKey.get(k);
      if (found) {
        id = found.id;
        base = found.name;
        if (i === parts.length) skipped.push(found.name);
        continue;
      }
      id = Number(insert.run(name.slice(0, NAME_MAX), i === parts.length ? code || null : null, ++sort).lastInsertRowid);
      byKey.set(k, { id, name });
      base = name;
      created.push(name);
    }
    ids.push(id);
  }
  return { ids, created, skipped };
}

/**
 * New name of a zone given a renamed parent: "Réserve / A" with "Réserve" → "Réserve RDC" gives "Réserve RDC / A".
 * Returns null when the name is not "from" or under it.
 */
/** "réserve / allée 1 / B" → "Réserve / Allée 1 / B" when those parents exist. */
export function spellLikeParents(name) {
  const parts = zoneParts(name);
  const idx = new Map(allAreas.all().map((a) => [zoneKey(a.name), a.name]));
  let base = '';
  for (let i = 0; i < parts.length - 1; i++) {
    const n = (base ? base + SEP : '') + parts[i];
    base = idx.get(zoneKey(n)) || n;
  }
  return cleanZoneName((base ? base + SEP : '') + parts[parts.length - 1]);
}

export function movedName(name, fromKey, to) {
  const parts = zoneParts(name);
  const k = parts.map(zoneKey).join('/');
  if (k === fromKey) return cleanZoneName(to);
  if (!k.startsWith(fromKey + '/')) return null;
  const depth = fromKey.split('/').length;
  return cleanZoneName([...zoneParts(to), ...parts.slice(depth)].join(SEP));
}
