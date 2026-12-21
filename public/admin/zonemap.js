/* Inventar admin — zone map ("Plan 3D" in Zones).
   The floors of the building stacked in 3D, each zone coloured by its counting state; a top-down editor to draw
   zones, walls, shelving and floor outlines; DXF import. Plain Canvas 2D with a small perspective camera, no dependency.
   Uses admin.js globals: $, api, esc, num, money, rel, pl, toast, fail, ask, icon, S, showCountsFor, loadAreas. */
'use strict';

const ZM = {
  map: { floors: [], zones: [] }, // floors: { key, id, name, level, outline, walls, fixtures }; zones: { key, floor, area_id, name, kind, points }
  loaded: false,
  dirty: false,
  stats: new Map(), // area_id → figures of the zone with its sub-zones (/api/admin/map/stats)
  editing: false,
  editFloor: null, // key of the floor being edited
  focus: null, // key of the floor brought forward in the 3D view (null: all)
  filter: 'all', // 'all' | 'vente' | 'reserve'
  gap: 12, // vertical distance between floors in the 3D view (m)
  cam: { tx: 30, ty: 20, tz: 0, yaw: -0.55, pitch: 0.72, dist: 110, fov: 0.7 },
  goal: null, // camera being animated towards
  fx: new Map(), // floor key → { lift, alpha }, animated
  hover: null,
  sel: null, // view: a zone; edit: { type: 'zone' | 'fixture' | 'wall' | 'outline', ref } or { type: 'multi', items: [those] }
  planned: new Map(), // area_id → number of products the import puts in that zone
  prod: { area: null, data: null, q: '', filter: 'all', err: '' }, // product list of the selected zone (view)
  tool: 'select',
  draft: null, // shape being drawn
  drag: null,
  undo: [],
  armed: null, // { id, name } of the zone the next drawn shape becomes (picked in the zone list)
  listQ: '', // search in the zone list of the editor
  hits: [],
  snapPt: null,
  seq: 0,
  raf: 0,
  frame: null,
};
let zmCache = new WeakMap(); // derived data per floor / zone, dropped on every change

const WALL_H = 1.5, SHELF_H = 1.1, SLAB_T = 0.6, NEAR = 0.3;
const KIND_LABEL = { vente: 'Vente', reserve: 'Réserve', autre: 'Autre' };
const STATE_LABEL = { none: 'Non commencée', idle: 'Commencée', live: 'En cours' };
const FONT = '"Atkinson Hyperlegible Next", system-ui, sans-serif';
const TOOLS = [
  ['select', 'V', 'Sélection', 'Clic : choisir · Maj + clic ou Maj + glisser : plusieurs · Ctrl+A : tout · Suppr : supprimer'],
  ['rect', 'R', 'Zone rectangle', 'Glisser pour dessiner une zone'],
  ['poly', 'P', 'Zone polygone', 'Cliquer chaque angle · Entrée ou clic sur le premier point pour fermer · Retour arrière annule le dernier point'],
  ['fixture', 'E', 'Rayonnage', 'Glisser pour dessiner une étagère, une gondole ou un rack'],
  ['wall', 'M', 'Mur', 'Cliquer chaque point du mur · Entrée ou double-clic pour terminer'],
  ['outline', 'C', 'Contour du niveau', 'Glisser pour dessiner le contour (la dalle) du niveau'],
];

// ---------------------------------------------------------------- geometry
const area2 = (p) => { let s = 0; for (let i = 0; i < p.length; i++) { const a = p[i], b = p[(i + 1) % p.length]; s += a[0] * b[1] - b[0] * a[1]; } return s / 2; };
function inPoly(p, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > p[1]) !== (yj > p[1]) && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function segDist(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const l = dx * dx + dy * dy;
  const t = l ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l)) : 0;
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}
function bbox(pts) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of pts) { if (x < minX) minX = x; if (y < minY) minY = y; if (x > maxX) maxX = x; if (y > maxY) maxY = y; }
  return pts.length ? { minX, minY, maxX, maxY } : null;
}
const rectPts = (a, b) => [[a[0], a[1]], [b[0], a[1]], [b[0], b[1]], [a[0], b[1]]];
const r2 = (n) => Math.round(n * 100) / 100;

/** Point well inside a polygon, for its label: the sampled point farthest from the edges. */
function poleOf(poly) {
  return cached(poly, 'pole', () => {
    const b = bbox(poly);
    let best = null, bestD = -1;
    const n = 14;
    for (let i = 0; i <= n; i++) {
      for (let j = 0; j <= n; j++) {
        const p = [b.minX + ((b.maxX - b.minX) * (i + 0.5)) / (n + 1), b.minY + ((b.maxY - b.minY) * (j + 0.5)) / (n + 1)];
        if (!inPoly(p, poly)) continue;
        let d = Infinity;
        for (let k = 0; k < poly.length; k++) d = Math.min(d, segDist(p, poly[k], poly[(k + 1) % poly.length]));
        // prefer the centre a little, so rectangles get a centred label
        d -= 0.02 * Math.hypot(p[0] - (b.minX + b.maxX) / 2, p[1] - (b.minY + b.maxY) / 2);
        if (d > bestD) { bestD = d; best = p; }
      }
    }
    return best || [(b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2];
  });
}
/** Label point of a zone: its pole, or, when smaller shapes sit inside it (its sub-zones), the free
 *  spot farthest from both its own edges and theirs, so the two labels do not land on each other. */
function labelAt(z, zones) {
  const inner = zones.filter((o) => o !== z && o.points.length && Math.abs(area2(o.points)) < Math.abs(area2(z.points)) && o.points.every((q) => inPoly(q, z.points)));
  if (!inner.length) return poleOf(z.points);
  const b = bbox(z.points);
  let best = null, bestD = -1;
  const n = 16;
  for (let i = 0; i <= n; i++) {
    for (let j = 0; j <= n; j++) {
      const p = [b.minX + ((b.maxX - b.minX) * (i + 0.5)) / (n + 1), b.minY + ((b.maxY - b.minY) * (j + 0.5)) / (n + 1)];
      if (!inPoly(p, z.points) || inner.some((o) => inPoly(p, o.points))) continue;
      let d = Infinity;
      for (const poly of [z.points, ...inner.map((o) => o.points)]) {
        for (let k = 0; k < poly.length; k++) d = Math.min(d, segDist(p, poly[k], poly[(k + 1) % poly.length]));
      }
      if (d > bestD) { bestD = d; best = p; }
    }
  }
  return best || poleOf(z.points);
}
function cached(obj, key, make) {
  let c = zmCache.get(obj);
  if (!c) zmCache.set(obj, (c = {}));
  if (!(key in c)) c[key] = make();
  return c[key];
}

// ---------------------------------------------------------------- model
const floorsSorted = () => [...ZM.map.floors].sort((a, b) => a.level - b.level || String(a.key).localeCompare(String(b.key)));
const floorByKey = (k) => ZM.map.floors.find((f) => f.key === k);
// largest first, so a sub-zone drawn inside its parent's shape is painted (and picked) on top of it
const zonesOf = (f) => cached(f, 'zones', () => ZM.map.zones.filter((z) => z.floor === f.key).sort((a, b) => Math.abs(area2(b.points)) - Math.abs(area2(a.points))));
const newKey = (p) => `${p}${Date.now().toString(36)}${++ZM.seq}`;

/** Slab of a floor: its outline, or the box around what is drawn on it. */
function slabOf(f) {
  if (f.outline && f.outline.length >= 3) return f.outline;
  return cached(f, 'slab', () => {
    const pts = [...f.walls.flat(), ...f.fixtures.flat(), ...zonesOf(f).flatMap((z) => z.points)];
    const b = bbox(pts) || { minX: 0, minY: 0, maxX: 40, maxY: 30 };
    const m = 1.5;
    return rectPts([b.minX - m, b.minY - m], [b.maxX + m, b.maxY + m]);
  });
}
function mapBox(floors) {
  return bbox(floors.flatMap((f) => slabOf(f))) || { minX: 0, minY: 0, maxX: 40, maxY: 30 };
}

function fromServer(m) {
  return {
    floors: m.floors.map((f) => ({ key: 'f' + f.id, id: f.id, name: f.name, level: f.level, outline: f.outline || null, walls: f.walls || [], fixtures: f.fixtures || [] })),
    zones: m.zones.map((z) => ({ key: 'z' + z.id, floor: 'f' + z.floor_id, area_id: z.area_id, name: z.name, kind: z.kind, points: z.points, active: z.active })),
  };
}
function payload() {
  return {
    floors: ZM.map.floors.map((f) => ({ id: f.id || null, key: f.key, name: f.name, level: f.level, outline: f.outline, walls: f.walls, fixtures: f.fixtures })),
    zones: ZM.map.zones.map((z) => ({ floor: z.floor, area_id: z.area_id || null, name: z.name, kind: z.kind, points: z.points })),
  };
}
/** A shape is assigned when it points to an existing zone (area_id) or names a zone to create. */
const assigned = (z) => !!(z.area_id || (z.name && z.name.trim()));
const RESERVE_RE = /r[ée]serve|stock|quai|entrep|d[ée]p[oô]t|mezzanine/i;
function areaFor(name) {
  const n = String(name || '').trim().toLowerCase();
  return S.areas.find((a) => a.name.toLowerCase() === n) || null;
}

const isLive = (r) => r && r.last_at && Date.now() - new Date(r.last_at).getTime() < 10 * 60 * 1000;
function stateOf(z) {
  const r = ZM.stats.get(z.area_id);
  if (!r || !r.entries) return 'none';
  return isLive(r) ? 'live' : 'idle';
}

// ---------------------------------------------------------------- loading
async function zmLoad() {
  try {
    const [m] = await Promise.all([api('/api/admin/map'), zmLoadStats(), S.areas.length ? null : loadAreas()]);
    if (ZM.editing && ZM.dirty) return;
    const selKey = !ZM.editing && ZM.sel && ZM.sel.key;
    ZM.map = fromServer(m);
    ZM.planned = new Map(Object.entries(m.planned || {}).map(([k, v]) => [Number(k), v]));
    // the selected zone stays selected (same shape, new object); its products are fetched again
    ZM.sel = selKey ? ZM.map.zones.find((z) => z.key === selKey) || null : ZM.editing ? ZM.sel : null;
    Object.assign(ZM.prod, { data: null, loading: false, seq: (ZM.prod.seq || 0) + 1 });
    zmCache = new WeakMap();
    ZM.loaded = true;
    ZM.dirty = false;
    ZM.undo = [];
    if (!ZM.map.floors.some((f) => f.key === ZM.focus)) ZM.focus = null;
    zmAutoGap();
    zmFit(false);
    zmUi();
  } catch (e) { fail(e); }
}
async function zmLoadStats() {
  const rows = await api('/api/admin/map/stats');
  ZM.stats = new Map(rows.map((r) => [r.area_id, r]));
}
/** Called by the 15 s auto-refresh of admin.js. */
async function zmRefresh() {
  try {
    await zmLoadStats();
    if (!ZM.editing && ZM.prod.area && ZM.prod.data) await zmLoadProducts(ZM.prod.area, true);
    zmDraw();
    if (!ZM.editing) zmSide();
  } catch { /* next time */ }
}

// ---------------------------------------------------------------- products of the selected zone (view)
/** Fetch the products of a zone: planned there by the import, counted there, or both. */
async function zmLoadProducts(areaId, quiet = false) {
  const seq = ZM.prod.seq;
  try {
    const data = await api(`/api/admin/map/areas/${areaId}/products`);
    if (ZM.prod.area !== areaId || ZM.prod.seq !== seq) return; // another zone, or the map was reloaded meanwhile
    ZM.prod.data = data;
    ZM.prod.err = '';
  } catch (e) {
    if (ZM.prod.area !== areaId) return;
    if (!quiet) ZM.prod.err = e.message || 'Erreur';
  }
}
function zmWantProducts(z) {
  if (!z || !z.area_id) return;
  if (ZM.prod.area === z.area_id && (ZM.prod.data || ZM.prod.loading)) return;
  Object.assign(ZM.prod, { area: z.area_id, data: null, q: '', filter: 'all', err: '', loading: true, sub: null });
  const seq = ZM.prod.seq;
  zmLoadProducts(z.area_id).finally(() => {
    if (ZM.prod.area !== z.area_id || ZM.prod.seq !== seq) return;
    ZM.prod.loading = false;
    if (!ZM.editing && ZM.sel && ZM.sel.area_id === z.area_id) zmRenderProducts();
  });
}
const PROD_FILTERS = [
  ['all', 'Tous', () => true],
  ['counted', 'Comptés', (r) => r.entries > 0],
  ['todo', 'À compter', (r) => r.planned && !r.entries],
  ['extra', 'Hors liste', (r) => r.entries > 0 && !r.planned],
];
/** Panel under the map with the products of the selected zone (3D view only). */
function zmProdPanel(z) {
  const panel = $('zm-prodpanel');
  if (!panel) return;
  const show = !!(z && z.area_id && !ZM.editing);
  if (panel.hidden === show) {
    panel.hidden = !show;
    zmDraw(); // the map got smaller or bigger
  }
  if (!show) return;
  zmWantProducts(z);
  $('zm-prods').innerHTML = zmProductsInner(z);
}
/**
 * Rows of the product list for the zone, or for one of its sub-zones (ZM.prod.sub): quantities summed over
 * the zones shown, "kept" when the product's zones point there.
 */
function zmProdView() {
  const P = ZM.prod;
  const sub = P.sub && P.data.subzones.find((x) => x.id === P.sub);
  const ids = sub ? new Set(sub.ids) : null;
  const rel = new Map([[P.data.area.id, ''], ...P.data.subzones.map((x) => [x.id, x.name])]);
  const out = [];
  for (const r of P.data.rows) {
    const counted = Object.entries(r.byArea || {}).filter(([id]) => !ids || ids.has(Number(id)));
    const kept = (r.kept || []).filter((id) => !ids || ids.has(id));
    const held = Object.entries(r.stockBy || {}).filter(([id]) => !ids || ids.has(Number(id)));
    if (!counted.length && !kept.length) continue;
    const sum = (list, f) => Math.round(list.reduce((t, [, v]) => t + f(v), 0) * 10000) / 10000;
    const where = [...new Set([...counted.map(([id]) => Number(id)), ...kept])].map((id) => rel.get(id) ?? '');
    out.push({
      ...r,
      planned: kept.length > 0,
      entries: counted.reduce((t, [, v]) => t + v.entries, 0),
      qty: counted.length ? sum(counted, (v) => v.qty) : null,
      zone_stock: held.length ? sum(held, (v) => v) : null,
      where,
    });
  }
  return out;
}
function zmProductsInner(z = ZM.sel) {
  const P = ZM.prod;
  const name = P.data ? P.data.area.name : z ? z.name : '';
  const head = (extra = '') =>
    `<div class="zm-ph"><h4>Articles <span class="zm-ph-zone">${zoneLabel(name)}</span>${P.data ? ` <span class="muted">${num(zmProdView().length)}</span>` : ''}</h4>${extra}` +
    `<button class="icon-btn" data-act="unsel" title="Fermer (Échap)">${icon('x')}</button></div>`;
  if (P.err) return head() + `<p class="muted small zm-pempty">${esc(P.err)}</p>`;
  if (!P.data) return head() + `<p class="muted small zm-pempty">Chargement…</p>`;
  if (P.sub && !P.data.subzones.some((x) => x.id === P.sub)) P.sub = null;
  const subSel = P.data.subzones.length
    ? `<select id="zm-psub" class="zm-psub" title="Sous-zone"><option value="">Toute la zone · ${P.data.subzones.length} ${pl(P.data.subzones.length, 'sous-zone', 'sous-zones')}</option>` +
      P.data.subzones.map((x) => `<option value="${x.id}"${P.sub === x.id ? ' selected' : ''}>${'  '.repeat(zoneDepth(x.name))}${esc(zoneLeaf(x.name))}</option>`).join('') + `</select>`
    : '';
  const rows = zmProdView();
  if (!P.data.rows.length) {
    return head() + `<div class="zm-pempty"><p class="muted small">Aucun article dans cette zone pour l'instant.</p>` +
      `<p class="muted small">Un article apparaît ici quand il est compté dans cette zone (ou une de ses sous-zones), et y reste après la validation de l'inventaire. On peut aussi donner ses zones dans Articles › Zones, ou dans une colonne « Zone » du fichier importé : <b>${esc(P.data.area.name)}</b>${P.data.area.code ? ` ou le code <b>${esc(P.data.area.code)}</b>` : ''}, ou une sous-zone : <b>${esc(P.data.area.name)} / …</b></p></div>`;
  }
  const hasPlan = P.data.planned > 0;
  const filters = PROD_FILTERS.filter(([k]) => hasPlan || k === 'all' || k === 'counted').map(([k, label, fn]) => [k, label, rows.filter(fn).length]);
  if (!filters.some(([k]) => k === P.filter)) P.filter = 'all';
  return head(subSel +
    `<div class="zm-pseg">${filters.map(([k, label, n]) => `<button data-pf="${k}" class="${P.filter === k ? 'active' : ''}${k === 'extra' && n ? ' warn' : ''}"${!n && k !== 'all' ? ' disabled' : ''}>${label} <b>${num(n)}</b></button>`).join('')}</div>` +
    `<div class="zm-zsearch">${icon('search')}<input id="zm-pq" placeholder="Rechercher un article" value="${esc(P.q)}" autocomplete="off"></div>`) +
    `<div class="zm-plist" id="zm-plist">${zmProductRows()}</div>`;
}
function zmProductRows() {
  const P = ZM.prod;
  const fn = (PROD_FILTERS.find(([k]) => k === P.filter) || PROD_FILTERS[0])[2];
  const ok = matches(P.q);
  const hasPlan = P.data.planned > 0;
  const subCol = P.data.subzones.length > 0;
  const list = zmProdView().filter((r) => fn(r) && ok(`${r.designation || ''} ${r.code || ''} ${r.barcode || ''} ${r.where.join(' ')}`));
  if (!list.length) return `<p class="muted small zm-pempty">Aucun article ne correspond.</p>`;
  const MAX = 300;
  const has = (v) => v !== null && v !== undefined;
  const body = list.slice(0, MAX).map((r) => {
    const known = has(r.id);
    const unit = r.unit ? ` <small>${esc(r.unit)}</small>` : '';
    const notes = [];
    if (!known) notes.push('<span class="warn-t">code-barres inconnu</span>');
    const zs = splitZones(r.zone);
    const inZone = (zn) => { const a = areaOfZone(zn) || parentAreaOf(zn); return a && (a.id === P.data.area.id || P.data.subzones.some((x) => x.id === a.id)); };
    const others = zs.filter((zn) => !inZone(zn));
    if (known && hasPlan && r.entries && !r.planned) {
      notes.push(`<span class="warn-t" title="Compté ici, mais ses zones (Articles › Zones) ne comprennent pas celle-ci">${zs.length ? `prévu dans ${esc(zs.join(', '))}` : 'hors liste'}</span>`);
    } else if (r.planned && others.length) notes.push(`<span title="L'article est aussi rangé dans ces zones">aussi dans ${esc(others.join(', '))}</span>`);
    if (r.elsewhere) notes.push(`<span class="warn-t" title="Pas encore compté ici, mais compté dans une autre zone">compté dans ${esc(r.elsewhere.split(',').join(', '))}</span>`);
    return `<tr class="${r.entries ? '' : 'todo'}" ${known ? `data-pid="${r.id}"` : `data-bc="${esc(r.barcode || '')}"`} title="${known ? 'Détail de l\'article' : 'Voir les saisies de ce code-barres'}">` +
      `<td class="zm-pname"><b>${esc(known ? r.designation || r.code : r.barcode)}</b>${known ? `<span class="code">${esc(r.code)}</span>` : ''}</td>` +
      (subCol ? `<td class="zm-pwhere">${r.where.map((w) => (w ? `<span class="zchip">${esc(w)}</span>` : '<span class="muted small" title="Compté ou rangé dans la zone elle-même, sans sous-zone">sans sous-zone</span>')).join(' ')}</td>` : '') +
      `<td class="zm-pnotes">${notes.join(' ')}</td>` +
      `<td class="num">${r.entries ? `<b>${num(r.qty)}</b>${unit}` : '<em>à compter</em>'}</td>` +
      `<td class="num">${r.entries ? num(r.entries) : ''}</td>` +
      `<td class="num">${has(r.zone_stock) ? num(r.zone_stock) : ''}</td>` +
      `<td class="num" title="${zs.length > 1 ? 'Stock total, toutes zones' : ''}">${has(r.stock) ? num(r.stock) : ''}</td></tr>`;
  }).join('');
  return `<table class="zm-ptable"><thead><tr><th>Article</th>${subCol ? '<th title="Sous-zone où l\'article est compté ou rangé">Sous-zone</th>' : ''}<th></th><th class="num">Compté</th><th class="num">Saisies</th>` +
    `<th class="num" title="Stock de l'article dans cette zone (et ses sous-zones), d'après les inventaires validés">Stock zone</th><th class="num" title="Stock de l'article (toutes zones)">Stock</th></tr></thead><tbody>${body}</tbody></table>` +
    (list.length > MAX ? `<p class="muted small zm-pempty">+ ${num(list.length - MAX)} autres · affinez la recherche</p>` : '');
}
/** Redraw only the product card (keeps the search box focused). */
function zmRenderProducts() {
  const el = $('zm-prods');
  if (!el) return;
  const focused = document.activeElement && document.activeElement.id === 'zm-pq';
  const caret = focused ? document.activeElement.selectionStart : 0;
  const top = $('zm-plist') ? $('zm-plist').scrollTop : 0;
  el.innerHTML = zmProductsInner();
  if ($('zm-plist')) $('zm-plist').scrollTop = top;
  if (focused && $('zm-pq')) { $('zm-pq').focus(); $('zm-pq').setSelectionRange(caret, caret); }
}
function zmAutoGap() {
  const b = mapBox(ZM.map.floors);
  ZM.gap = Math.round(Math.max(6, Math.min(40, Math.max(b.maxX - b.minX, b.maxY - b.minY) * 0.4)));
  $('zm-gap').value = ZM.gap;
}

// ---------------------------------------------------------------- camera
function basis(c) {
  const cp = Math.cos(c.pitch), sp = Math.sin(c.pitch), cy = Math.cos(c.yaw), sy = Math.sin(c.yaw);
  const eye = [c.tx + c.dist * sy * cp, c.ty - c.dist * cy * cp, c.tz + c.dist * sp];
  const f = [c.tx - eye[0], c.ty - eye[1], c.tz - eye[2]];
  const l = Math.hypot(...f);
  f[0] /= l; f[1] /= l; f[2] /= l;
  const r = [cy, sy, 0];
  const u = [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]];
  return { eye, f, r, u };
}
function makeProj(c, w, h) {
  const B = basis(c);
  const F = h / 2 / Math.tan(c.fov / 2);
  const cx = w / 2, cy = h / 2;
  const P = (x, y, z) => {
    const dx = x - B.eye[0], dy = y - B.eye[1], dz = z - B.eye[2];
    const d = dx * B.f[0] + dy * B.f[1] + dz * B.f[2];
    return [cx + ((dx * B.r[0] + dy * B.r[1] + dz * B.r[2]) * F) / d, cy - ((dx * B.u[0] + dy * B.u[1] + dz * B.u[2]) * F) / d, d];
  };
  /** Screen point → point of the plane at height z (null when the ray misses it). */
  P.ground = (sx, sy, z) => {
    const a = (sx - cx) / F, b = -(sy - cy) / F;
    const d = [B.f[0] + B.r[0] * a + B.u[0] * b, B.f[1] + B.r[1] * a + B.u[1] * b, B.f[2] + B.r[2] * a + B.u[2] * b];
    if (Math.abs(d[2]) < 1e-6) return null;
    const t = (z - B.eye[2]) / d[2];
    return t > 0 ? [B.eye[0] + d[0] * t, B.eye[1] + d[1] * t] : null;
  };
  P.B = B;
  return P;
}

/** Display height of each floor: stacked by level, the floors above the focused one lifted away. */
function floorZ(f) {
  if (ZM.editing) return 0;
  const i = floorsSorted().indexOf(f);
  const fx = ZM.fx.get(f.key);
  return i * ZM.gap + (fx ? fx.lift : 0);
}
function fxGoal(f) {
  if (ZM.editing) return { lift: 0, alpha: f.key === ZM.editFloor ? 1 : 0 };
  if (!ZM.focus) return { lift: 0, alpha: 1 };
  const order = floorsSorted();
  const i = order.indexOf(f), k = order.findIndex((x) => x.key === ZM.focus);
  if (i === k) return { lift: 0, alpha: 1 };
  return { lift: i > k ? ZM.gap * 2.2 : 0, alpha: i > k ? 0.06 : 0.2 };
}

function zmFit(animate = true) {
  const floors = ZM.editing ? [floorByKey(ZM.editFloor)].filter(Boolean) : ZM.focus ? [floorByKey(ZM.focus)] : ZM.map.floors;
  const b = mapBox(floors.length ? floors : ZM.map.floors);
  const c = ZM.cam;
  const size = Math.max(b.maxX - b.minX, (b.maxY - b.minY) * 1.25, 10);
  const stage = $('zm-stage').getBoundingClientRect();
  const aspect = stage.width && stage.height ? stage.width / stage.height : 1.6;
  let tz = 0;
  if (!ZM.editing) {
    const zs = floors.map((f) => floorsSorted().indexOf(f) * ZM.gap);
    tz = zs.length ? (Math.min(...zs) + Math.max(...zs)) / 2 : 0;
  }
  const view = !ZM.editing && ZM.viewAngle ? ZM.viewAngle : { yaw: c.yaw, pitch: Math.min(c.pitch, 1.25) };
  if (!ZM.editing) ZM.viewAngle = null;
  const goal = {
    tx: (b.minX + b.maxX) / 2, ty: (b.minY + b.maxY) / 2, tz,
    yaw: ZM.editing ? 0 : view.yaw, pitch: ZM.editing ? Math.PI / 2 : view.pitch, fov: c.fov,
    dist: (size / Math.min(1, aspect) / (2 * Math.tan(c.fov / 2))) * (ZM.editing ? 1.08 : 1.25) + (ZM.editing || ZM.focus ? 0 : ZM.gap * (ZM.map.floors.length - 1) * 0.8),
  };
  if (!animate) { Object.assign(c, goal); ZM.goal = null; zmDraw(); }
  else { ZM.goal = goal; zmDraw(); }
}

// ---------------------------------------------------------------- colours
function cssColors() {
  const cs = getComputedStyle(document.documentElement);
  const v = (n) => cs.getPropertyValue(n).trim();
  const dark = cs.colorScheme === 'dark' || v('color-scheme') === 'dark' || lum(v('--bg')) < 0.3;
  return {
    dark, bg: v('--bg'), card: v('--card'), text: v('--text'), muted: v('--muted'), faint: v('--faint'),
    line: v('--line'), strong: v('--line-strong'), sunk: v('--sunk'), accent: v('--accent'), accentSoft: v('--accent-soft'),
    accentLine: v('--accent-line'), good: v('--good'), goodSoft: v('--good-soft'), warn: v('--warn'),
    warnBg: v('--warn-bg'), warnText: v('--warn-text'), warnLine: v('--warn-line'),
    slab: dark ? v('--card-2') : v('--card'), side: dark ? '#2a2f35' : '#c4c9cf',
    wall: dark ? '#7d8590' : '#4a515b', shelf: dark ? '#3a4048' : '#d9dde2', shelfSide: dark ? '#30353b' : '#b8bec6',
  };
}
function rgb(hex) {
  const h = hex.replace('#', '');
  const f = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  return [parseInt(f.slice(0, 2), 16) || 0, parseInt(f.slice(2, 4), 16) || 0, parseInt(f.slice(4, 6), 16) || 0];
}
function lum(hex) { const [r, g, b] = rgb(hex || '#ffffff'); return (0.299 * r + 0.587 * g + 0.114 * b) / 255; }
function shade(hex, k) { const [r, g, b] = rgb(hex); return `rgb(${Math.min(255, r * k) | 0},${Math.min(255, g * k) | 0},${Math.min(255, b * k) | 0})`; }
function alpha(hex, a) { const [r, g, b] = rgb(hex); return `rgba(${r},${g},${b},${a})`; }
let hatchCache = { key: '', pat: null };
function hatch(ctx, color) {
  if (hatchCache.key === color) return hatchCache.pat;
  const c = document.createElement('canvas');
  c.width = c.height = 10;
  const g = c.getContext('2d');
  g.strokeStyle = color;
  g.lineWidth = 1.2;
  g.beginPath();
  g.moveTo(-2, 12); g.lineTo(12, -2); g.moveTo(-2, 2); g.lineTo(2, -2); g.moveTo(8, 12); g.lineTo(12, 8);
  g.stroke();
  hatchCache = { key: color, pat: ctx.createPattern(c, 'repeat') };
  return hatchCache.pat;
}
const LIGHT = [-0.45, -0.75]; // horizontal light direction, for the shading of vertical faces
const lambert = (nx, ny) => 0.78 + 0.3 * Math.abs(nx * LIGHT[0] + ny * LIGHT[1]);

// ---------------------------------------------------------------- drawing
function zmDraw() {
  if (ZM.raf) return;
  ZM.raf = requestAnimationFrame(frame);
}
function frame(t) {
  ZM.raf = 0;
  const stage = $('zm-stage');
  if (!stage || stage.offsetParent === null) return;
  // Animations: camera towards its goal, floors towards their lift / opacity.
  const dt = ZM.lastT ? Math.min(64, t - ZM.lastT) : 16;
  ZM.lastT = t;
  const k = 1 - Math.exp(-dt / 90);
  let moving = false;
  if (ZM.goal) {
    for (const key of ['tx', 'ty', 'tz', 'dist', 'pitch', 'fov']) {
      ZM.cam[key] += (ZM.goal[key] - ZM.cam[key]) * k;
      if (Math.abs(ZM.goal[key] - ZM.cam[key]) > (key === 'dist' ? 0.05 : 0.002)) moving = true;
    }
    let dy = ZM.goal.yaw - ZM.cam.yaw;
    dy = Math.atan2(Math.sin(dy), Math.cos(dy));
    ZM.cam.yaw += dy * k;
    if (Math.abs(dy) > 0.002) moving = true;
    if (!moving) { Object.assign(ZM.cam, ZM.goal); ZM.goal = null; }
  }
  for (const f of ZM.map.floors) {
    const g = fxGoal(f);
    let cur = ZM.fx.get(f.key);
    if (!cur) ZM.fx.set(f.key, (cur = { ...g }));
    cur.lift += (g.lift - cur.lift) * k;
    cur.alpha += (g.alpha - cur.alpha) * k;
    if (Math.abs(g.lift - cur.lift) > 0.01 || Math.abs(g.alpha - cur.alpha) > 0.005) moving = true;
    else Object.assign(cur, g);
  }
  render();
  if (moving) zmDraw();
  else ZM.lastT = 0;
}

function render() {
  const cv = $('zm-canvas');
  const stage = $('zm-stage');
  const w = stage.clientWidth, h = stage.clientHeight;
  const dpr = window.devicePixelRatio || 1;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
  }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const C = cssColors();
  ctx.fillStyle = C.bg;
  ctx.fillRect(0, 0, w, h);
  const P = makeProj(ZM.cam, w, h);
  ZM.frame = { P, w, h, C };
  ZM.hits = [];
  const eyeZ = P.B.eye[2];

  // Painter's order between floors: farthest from the eye (vertically) first.
  const floors = ZM.map.floors
    .map((f) => ({ f, z: floorZ(f), a: ZM.fx.get(f.key)?.alpha ?? 1 }))
    .filter((x) => x.a > 0.01 && (!ZM.editing || x.f.key === ZM.editFloor))
    .sort((a, b) => Math.abs(b.z - eyeZ) - Math.abs(a.z - eyeZ));
  for (const { f, z, a } of floors) drawFloor(ctx, P, C, f, z, a);
  if (ZM.editing) drawEditOverlay(ctx, P, C);
}

function poly2(ctx, pts) {
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
  ctx.closePath();
}
function projPoly(P, pts, z) {
  const out = [];
  for (const [x, y] of pts) {
    const p = P(x, y, z);
    if (p[2] < NEAR) return null;
    out.push(p);
  }
  return out;
}

function drawFloor(ctx, P, C, f, z0, a) {
  const eye = P.B.eye;
  const full = a > 0.9;
  ctx.globalAlpha = a;
  const slab = slabOf(f);
  const ccw = area2(slab) > 0;

  // Slab: visible side faces, then the top.
  if (!ZM.editing) {
    const sides = [];
    for (let i = 0; i < slab.length; i++) {
      const p = slab[i], q = slab[(i + 1) % slab.length];
      let nx = q[1] - p[1], ny = -(q[0] - p[0]);
      if (!ccw) { nx = -nx; ny = -ny; }
      const l = Math.hypot(nx, ny) || 1;
      nx /= l; ny /= l;
      if (nx * (eye[0] - (p[0] + q[0]) / 2) + ny * (eye[1] - (p[1] + q[1]) / 2) <= 0) continue;
      const s = projPoly(P, [p, q], z0 - SLAB_T), t = projPoly(P, [q, p], z0);
      if (!s || !t) continue;
      sides.push({ pts: [...s, ...t], d: (s[0][2] + s[1][2]) / 2, fill: shade(C.side, lambert(nx, ny)) });
    }
    sides.sort((m, n) => n.d - m.d);
    for (const s of sides) { poly2(ctx, s.pts); ctx.fillStyle = s.fill; ctx.fill(); }
  }
  const top = projPoly(P, slab, z0);
  if (!top) { ctx.globalAlpha = 1; return; }
  poly2(ctx, top);
  ctx.fillStyle = C.slab;
  ctx.fill();
  ctx.strokeStyle = C.strong;
  ctx.lineWidth = 1;
  ctx.stroke();
  if (full) ZM.hits.push({ type: 'slab', pts: top, f });

  if (ZM.editing) drawGrid(ctx, P, C, slab, z0);

  // Zones, flat on the slab.
  const zones = zonesOf(f);
  const labels = [];
  for (const z of zones) {
    const sp = projPoly(P, z.points, z0 + 0.02);
    if (!sp) continue;
    const st = assigned(z) ? stateOf(z) : 'todo';
    const off = ZM.filter !== 'all' && z.kind !== ZM.filter;
    const selected = ZM.editing ? isSel(z) : ZM.sel === z;
    const hovered = ZM.hover === z;
    ctx.globalAlpha = a * (off ? 0.25 : 1);
    poly2(ctx, sp);
    ctx.fillStyle = st === 'todo' ? C.warnBg : st === 'live' ? C.goodSoft : st === 'idle' ? C.accentSoft : C.sunk;
    ctx.fill();
    if (z.kind === 'reserve') { ctx.fillStyle = hatch(ctx, alpha(C.dark ? '#ffffff' : '#0d0f12', C.dark ? 0.09 : 0.08)); ctx.fill(); }
    if (hovered || selected) { ctx.fillStyle = alpha(C.accent, selected ? 0.22 : 0.12); ctx.fill(); }
    ctx.strokeStyle = selected ? C.accent : st === 'todo' ? C.warn : st === 'live' ? C.good : st === 'idle' ? C.accentLine : C.strong;
    ctx.lineWidth = selected ? 2.5 : st === 'live' || st === 'todo' ? 2 : 1.2;
    if (st === 'todo' && !selected) ctx.setLineDash([7, 5]);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = a;
    if (full && !off) {
      ZM.hits.push({ type: 'zone', pts: sp, z });
      labels.push({ z, st, sp });
    }
  }

  // Walls and shelving: vertical faces and box tops, sorted far to near.
  const faces = [];
  const wallH = ZM.editing ? 0 : WALL_H, shelfH = ZM.editing ? 0 : SHELF_H;
  for (const w of f.walls) {
    if (ZM.editing) {
      const sp = projPoly(P, w, z0 + 0.03);
      if (!sp) continue;
      faces.push({ line: sp, d: 0, width: Math.max(2, Math.abs(P(w[0][0] + 0.2, w[0][1], z0)[0] - sp[0][0])) });
      continue;
    }
    for (let i = 0; i + 1 < w.length; i++) {
      const p = w[i], q = w[i + 1];
      const b = projPoly(P, [p, q], z0), t = projPoly(P, [q, p], z0 + wallH);
      if (!b || !t) continue;
      const l = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
      faces.push({ pts: [...b, ...t], d: (b[0][2] + b[1][2] + t[0][2] + t[1][2]) / 4 + 0.01, fill: shade(C.wall, lambert((q[1] - p[1]) / l, -(q[0] - p[0]) / l)), stroke: true });
    }
  }
  for (const s of f.fixtures) {
    if (!full && a < 0.15) continue;
    const sccw = area2(s) > 0;
    if (shelfH > 0) {
      for (let i = 0; i < s.length; i++) {
        const p = s[i], q = s[(i + 1) % s.length];
        let nx = q[1] - p[1], ny = -(q[0] - p[0]);
        if (!sccw) { nx = -nx; ny = -ny; }
        if (nx * (eye[0] - p[0]) + ny * (eye[1] - p[1]) <= 0) continue;
        const b = projPoly(P, [p, q], z0), t = projPoly(P, [q, p], z0 + shelfH);
        if (!b || !t) continue;
        const l = Math.hypot(nx, ny) || 1;
        faces.push({ pts: [...b, ...t], d: (b[0][2] + b[1][2]) / 2, fill: shade(C.shelfSide, lambert(nx / l, ny / l)) });
      }
    }
    const tp = projPoly(P, s, z0 + shelfH + 0.01);
    if (tp) faces.push({ pts: tp, d: tp.reduce((m, p) => m + p[2], 0) / tp.length - 0.05, fill: C.shelf, edge: C.strong, ref: s });
  }
  faces.sort((m, n) => n.d - m.d);
  for (const fc of faces) {
    if (fc.line) {
      ctx.beginPath();
      fc.line.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
      ctx.strokeStyle = C.wall;
      ctx.lineWidth = fc.width;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.stroke();
      continue;
    }
    poly2(ctx, fc.pts);
    ctx.fillStyle = fc.fill;
    ctx.fill();
    if (fc.stroke || fc.edge) {
      ctx.strokeStyle = fc.edge || fc.fill;
      ctx.lineWidth = fc.edge ? 0.6 : 0.8;
      ctx.stroke();
    }
  }

  // Labels on top of their floor (the floors drawn after it still cover them).
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const { z, st, sp } of labels) {
    const c = labelAt(z, zones);
    const p = P(c[0], c[1], z0 + (ZM.editing ? 0 : shelfH + 0.2));
    if (p[2] < NEAR) continue;
    const b = bbox(sp);
    const maxW = (b.maxX - b.minX) * 0.92;
    const r = ZM.stats.get(z.area_id);
    const sub = st === 'todo' ? 'double-clic pour choisir' : r && r.entries ? `${num(r.entries)} ${pl(r.entries, 'saisie', 'saisies')}` : ZM.editing && !z.area_id ? 'nouvelle zone' : '';
    drawLabel(ctx, C, p[0], p[1], st === 'todo' ? 'À assigner' : zoneLeaf(z.name), sub, maxW, st);
  }
  ctx.globalAlpha = 1;
}

function drawLabel(ctx, C, x, y, name, sub, maxW, st) {
  if (maxW < 34) return;
  ctx.font = `700 12.5px ${FONT}`;
  let t = name;
  if (ctx.measureText(t).width > maxW) {
    while (t.length > 2 && ctx.measureText(t + '…').width > maxW) t = t.slice(0, -1);
    t = t.trimEnd() + '…';
  }
  const two = sub && ctx.measureText(sub).width < maxW;
  const y1 = two ? y - 7 : y;
  ctx.lineWidth = 3.5;
  ctx.lineJoin = 'round';
  ctx.strokeStyle = alpha(C.slab, 0.9);
  ctx.strokeText(t, x, y1);
  ctx.fillStyle = st === 'todo' ? C.warnText : C.text;
  ctx.fillText(t, x, y1);
  if (two) {
    ctx.font = `700 11px ${FONT}`;
    ctx.strokeText(sub, x, y + 8);
    ctx.fillStyle = st === 'live' ? C.good : st === 'todo' ? C.warnText : C.muted;
    ctx.fillText(sub, x, y + 8);
  }
}

function drawGrid(ctx, P, C, slab, z0) {
  const b = bbox(slab);
  const pxm = Math.abs(P(1, 0, z0)[0] - P(0, 0, z0)[0]);
  const step = pxm > 14 ? 1 : pxm > 3 ? 5 : 10;
  const m = 6;
  const x0 = Math.floor((b.minX - m) / step) * step, x1 = Math.ceil((b.maxX + m) / step) * step;
  const y0 = Math.floor((b.minY - m) / step) * step, y1 = Math.ceil((b.maxY + m) / step) * step;
  ctx.lineWidth = 1;
  for (let x = x0; x <= x1; x += step) {
    const a = P(x, y0, z0), c = P(x, y1, z0);
    ctx.strokeStyle = alpha(C.dark ? '#ffffff' : '#000000', x % 5 === 0 ? 0.08 : 0.035);
    ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(c[0], c[1]); ctx.stroke();
  }
  for (let y = y0; y <= y1; y += step) {
    const a = P(x0, y, z0), c = P(x1, y, z0);
    ctx.strokeStyle = alpha(C.dark ? '#ffffff' : '#000000', y % 5 === 0 ? 0.08 : 0.035);
    ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(c[0], c[1]); ctx.stroke();
  }
}

/** Points of the single selected shape (its corners get handles), null when none or several are selected. */
function selPoints() {
  const s = ZM.sel;
  if (!s || s.type === 'multi') return null;
  return s.type === 'zone' ? s.ref.points : s.ref;
}
// Several shapes can be selected in the editor: ZM.sel = { type: 'multi', items }.
const selList = () => (!ZM.sel ? [] : ZM.sel.type === 'multi' ? ZM.sel.items : [ZM.sel]);
const ptsOf = (it) => (it.type === 'zone' ? it.ref.points : it.ref);
const isSel = (ref) => selList().some((it) => it.ref === ref);
function setSelection(items) {
  const seen = new Set();
  items = items.filter((it) => it && !seen.has(it.ref) && seen.add(it.ref));
  ZM.sel = !items.length ? null : items.length === 1 ? items[0] : { type: 'multi', items };
}
/** Shift + click: add the shape to the selection, or take it out. The floor outline never joins a group. */
function toggleSel(hit) {
  if (!hit) return;
  const list = selList().filter((it) => it.type !== 'outline');
  const i = list.findIndex((it) => it.ref === hit.ref);
  if (i >= 0) list.splice(i, 1);
  else if (hit.type !== 'outline') list.push(hit);
  else return;
  setSelection(list);
}
/** Every zone, shelf and wall of the floor being edited (not its outline). */
function floorItems(f) {
  return [
    ...zonesOf(f).map((z) => ({ type: 'zone', ref: z })),
    ...f.fixtures.map((x) => ({ type: 'fixture', ref: x })),
    ...f.walls.map((x) => ({ type: 'wall', ref: x })),
  ];
}
/** Shapes lying entirely inside a rectangle of the screen. */
function itemsInBox(x0, y0, x1, y1) {
  const f = floorByKey(ZM.editFloor);
  if (!f || !ZM.frame) return [];
  const P = ZM.frame.P;
  const [ax, bx] = [Math.min(x0, x1), Math.max(x0, x1)], [ay, by] = [Math.min(y0, y1), Math.max(y0, y1)];
  return floorItems(f).filter((it) => ptsOf(it).every(([x, y]) => { const s = P(x, y, 0); return s[0] >= ax && s[0] <= bx && s[1] >= ay && s[1] <= by; }));
}
function selectAll() {
  const f = floorByKey(ZM.editFloor);
  if (!f) return;
  if (ZM.tool !== 'select') setTool('select');
  setSelection(floorItems(f));
  if (!ZM.sel) toast('Ce niveau est vide');
  zmSide();
  zmDraw();
}

function drawEditOverlay(ctx, P, C) {
  const f = floorByKey(ZM.editFloor);
  if (!f) return;
  // outline of the floor, dashed, when it is its own shape
  if (f.outline) {
    const sp = projPoly(P, f.outline, 0.01);
    if (sp) {
      ctx.setLineDash([6, 4]);
      ctx.strokeStyle = ZM.sel && ZM.sel.ref === f.outline ? C.accent : C.muted;
      ctx.lineWidth = 1.5;
      poly2(ctx, sp);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }
  const group = ZM.sel && ZM.sel.type === 'multi' ? ZM.sel.items : null;
  if (group) {
    ctx.strokeStyle = C.accent;
    ctx.fillStyle = alpha(C.accent, 0.16);
    ctx.lineWidth = 2;
    const all = [];
    for (const it of group) {
      const sp = ptsOf(it).map(([x, y]) => P(x, y, 0.05));
      all.push(...ptsOf(it));
      ctx.beginPath();
      sp.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
      if (it.type !== 'wall') { ctx.closePath(); ctx.fill(); }
      ctx.stroke();
    }
    // dashed frame around the group, with how many shapes it holds
    const b = bbox(all);
    const corners = [P(b.minX, b.minY, 0.05), P(b.maxX, b.minY, 0.05), P(b.maxX, b.maxY, 0.05), P(b.minX, b.maxY, 0.05)];
    const sb = bbox(corners);
    ctx.setLineDash([5, 4]);
    ctx.lineWidth = 1;
    ctx.strokeRect(sb.minX - 6, sb.minY - 6, sb.maxX - sb.minX + 12, sb.maxY - sb.minY + 12);
    ctx.setLineDash([]);
    ctx.font = `700 11px ${FONT}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillStyle = C.accent;
    ctx.fillText(`${group.length} éléments`, sb.minX - 6, sb.minY - 10);
  }
  const bx = ZM.drag && ZM.drag.mode === 'box' && ZM.drag.moved ? ZM.drag : null;
  if (bx) {
    ctx.fillStyle = alpha(C.accent, 0.08);
    ctx.strokeStyle = C.accent;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    ctx.fillRect(Math.min(bx.x, bx.x2), Math.min(bx.y, bx.y2), Math.abs(bx.x2 - bx.x), Math.abs(bx.y2 - bx.y));
    ctx.strokeRect(Math.min(bx.x, bx.x2) + 0.5, Math.min(bx.y, bx.y2) + 0.5, Math.abs(bx.x2 - bx.x), Math.abs(bx.y2 - bx.y));
    ctx.setLineDash([]);
  }
  const pts = selPoints();
  if (pts) {
    const open = ZM.sel.type === 'wall';
    const sp = pts.map(([x, y]) => P(x, y, 0.05));
    ctx.strokeStyle = C.accent;
    ctx.lineWidth = 2;
    ctx.beginPath();
    sp.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
    if (!open) ctx.closePath();
    ctx.stroke();
    for (const p of sp) {
      ctx.fillStyle = C.card;
      ctx.strokeStyle = C.accent;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.rect(p[0] - 4.5, p[1] - 4.5, 9, 9);
      ctx.fill();
      ctx.stroke();
    }
    // size of a selected rectangle-ish shape
    if (!open) {
      const b = bbox(pts);
      const c = P((b.minX + b.maxX) / 2, b.minY, 0.05);
      ctx.font = `700 11px ${FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillStyle = C.accent;
      ctx.fillText(`${num(r2(b.maxX - b.minX))} × ${num(r2(b.maxY - b.minY))} m · ${num(r2(Math.abs(area2(pts))))} m²`, c[0], c[1] + 8);
    }
  }
  const d = ZM.draft;
  if (d) {
    ctx.strokeStyle = C.accent;
    ctx.fillStyle = alpha(C.accent, 0.12);
    ctx.lineWidth = 2;
    let pts2 = null;
    if (d.kind === 'rect' && d.b) pts2 = rectPts(d.a, d.b);
    if (d.kind === 'path') pts2 = d.cursor ? [...d.pts, d.cursor] : d.pts;
    if (pts2 && pts2.length) {
      const sp = pts2.map(([x, y]) => P(x, y, 0.05));
      ctx.beginPath();
      sp.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
      if (d.closed !== false && (d.kind === 'rect' || pts2.length > 2)) { ctx.closePath(); if (d.tool !== 'wall') ctx.fill(); }
      ctx.stroke();
      ctx.fillStyle = C.accent;
      for (const p of sp) { ctx.beginPath(); ctx.arc(p[0], p[1], 3, 0, 7); ctx.fill(); }
      if (d.kind === 'rect') {
        const b = bbox(pts2);
        ctx.font = `700 11px ${FONT}`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'bottom';
        const e = P(d.b[0], d.b[1], 0.05);
        ctx.fillText(`${num(r2(b.maxX - b.minX))} × ${num(r2(b.maxY - b.minY))} m`, e[0] + 10, e[1] - 6);
      } else if (d.cursor && d.pts.length) {
        const last = d.pts[d.pts.length - 1];
        const e = P(d.cursor[0], d.cursor[1], 0.05);
        ctx.font = `700 11px ${FONT}`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'bottom';
        ctx.fillText(`${num(r2(Math.hypot(d.cursor[0] - last[0], d.cursor[1] - last[1])))} m`, e[0] + 10, e[1] - 6);
      }
    }
  }
  if (ZM.snapPt && ZM.tool !== 'select') {
    const p = P(ZM.snapPt[0], ZM.snapPt[1], 0.05);
    ctx.strokeStyle = C.accent;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(p[0] - 7, p[1]); ctx.lineTo(p[0] + 7, p[1]); ctx.moveTo(p[0], p[1] - 7); ctx.lineTo(p[0], p[1] + 7);
    ctx.stroke();
  }
}

// ---------------------------------------------------------------- picking (3D view)
function pick(x, y) {
  for (let i = ZM.hits.length - 1; i >= 0; i--) {
    const h = ZM.hits[i];
    if (inPoly([x, y], h.pts)) return h.type === 'zone' ? h.z : null;
  }
  return null;
}

// ---------------------------------------------------------------- pointer
function canvasXY(e) {
  const r = $('zm-canvas').getBoundingClientRect();
  return [e.clientX - r.left, e.clientY - r.top];
}
function worldAt(x, y) {
  const fr = ZM.frame;
  return fr ? fr.P.ground(x, y, ZM.editing ? 0 : ZM.cam.tz) : null;
}

/** Snapped world point under the cursor: existing corners within 10 px, else the 0.5 m grid (Alt: no snapping). */
function snapAt(x, y, e, from) {
  let p = worldAt(x, y);
  if (!p) return null;
  if (e.altKey) return p;
  const P = ZM.frame.P;
  const f = floorByKey(ZM.editFloor);
  let best = null, bd = 10;
  const consider = (q) => {
    const s = P(q[0], q[1], 0);
    const d = Math.hypot(s[0] - x, s[1] - y);
    if (d < bd) { bd = d; best = q; }
  };
  if (f) {
    for (const z of zonesOf(f)) z.points.forEach(consider);
    f.walls.forEach((w) => w.forEach(consider));
    f.fixtures.forEach((s) => s.forEach(consider));
    (f.outline || []).forEach(consider);
  }
  if (ZM.draft && ZM.draft.pts) ZM.draft.pts.forEach(consider);
  if (best) return [best[0], best[1]];
  p = [Math.round(p[0] * 2) / 2, Math.round(p[1] * 2) / 2];
  // Shift: horizontal, vertical or 45° from the previous point
  if (e.shiftKey && from) {
    const dx = p[0] - from[0], dy = p[1] - from[1];
    const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
    const len = Math.hypot(dx, dy);
    p = [r2(from[0] + Math.cos(ang) * len), r2(from[1] + Math.sin(ang) * len)];
  }
  return p;
}

function onDown(e) {
  const [x, y] = canvasXY(e);
  $('zm-canvas').setPointerCapture(e.pointerId);
  ZM.goal = null;
  closeAssign();
  const pan = e.button === 1 || e.button === 2 || (e.button === 0 && ZM.spaceDown);
  if (!ZM.editing || pan) {
    const mode = pan || e.shiftKey ? 'pan' : 'orbit';
    ZM.drag = { mode: ZM.editing ? 'pan' : mode, x, y, moved: false, cam: { ...ZM.cam }, ground: worldAt(x, y) };
    return;
  }
  if (e.button !== 0) return;
  editDown(e, x, y);
}
function onMove(e) {
  const [x, y] = canvasXY(e);
  const d = ZM.drag;
  if (d && (d.mode === 'orbit' || d.mode === 'pan')) {
    if (Math.hypot(x - d.x, y - d.y) > 3) d.moved = true;
    if (d.mode === 'orbit') {
      ZM.cam.yaw = d.cam.yaw - (x - d.x) * 0.006;
      ZM.cam.pitch = Math.max(0.18, Math.min(Math.PI / 2, d.cam.pitch + (y - d.y) * 0.005));
    } else if (d.ground) {
      const g = worldAt(x, y);
      if (g) { ZM.cam.tx += d.ground[0] - g[0]; ZM.cam.ty += d.ground[1] - g[1]; }
    }
    hideTip();
    zmDraw();
    return;
  }
  if (ZM.editing) return editMove(e, x, y);
  const z = pick(x, y);
  if (z !== ZM.hover) { ZM.hover = z; zmDraw(); }
  $('zm-canvas').style.cursor = z ? 'pointer' : 'grab';
  if (z) showTip(z, x, y);
  else hideTip();
}
function onUp(e) {
  const d = ZM.drag;
  ZM.drag = null;
  if (d && (d.mode === 'orbit' || d.mode === 'pan')) {
    if (!d.moved && !ZM.editing) {
      const [x, y] = canvasXY(e);
      ZM.sel = pick(x, y);
      zmSide();
      zmDraw();
    }
    return;
  }
  if (ZM.editing) editUp(e, d);
}
function onWheel(e) {
  e.preventDefault();
  if (!ZM.frame) return;
  closeAssign();
  const [x, y] = canvasXY(e);
  ZM.goal = null;
  const before = worldAt(x, y);
  ZM.cam.dist = Math.max(4, Math.min(2000, ZM.cam.dist * Math.exp(e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0015))));
  ZM.frame.P = makeProj(ZM.cam, ZM.frame.w, ZM.frame.h);
  const after = worldAt(x, y);
  if (before && after) { ZM.cam.tx += before[0] - after[0]; ZM.cam.ty += before[1] - after[1]; }
  hideTip();
  zmDraw();
}

function showTip(z, x, y) {
  const tip = $('zm-tip');
  const r = ZM.stats.get(z.area_id);
  const st = stateOf(z);
  const f = floorByKey(z.floor);
  tip.innerHTML =
    `<b>${zoneLabel(z.name)}</b><div class="muted">${esc(f ? f.name : '')} · ${KIND_LABEL[z.kind] || ''}${r && r.subzones ? ` · ${r.subzones} ${pl(r.subzones, 'sous-zone', 'sous-zones')}` : ''}</div>` +
    `<span class="zst ${st === 'live' ? 'live' : st === 'idle' ? 'idle' : ''}"><i></i>${STATE_LABEL[st]}</span>` +
    (r && r.entries
      ? `<div class="zm-tip-nums"><span><b>${num(r.entries)}</b> ${pl(r.entries, 'saisie', 'saisies')}</span><span><b>${num(r.products)}</b> ${pl(r.products, 'article', 'articles')}</span><span><b>${money(r.value)}</b> valeur</span></div>` +
        `<div class="muted small">${esc(String(r.counters || '').split(',').join(', '))} · ${rel(r.last_at)}</div>`
      : '') +
    (ZM.planned.get(z.area_id) ? `<div class="muted small">${num(ZM.planned.get(z.area_id))} ${pl(ZM.planned.get(z.area_id), 'article prévu', 'articles prévus')} dans cette zone</div>` : '');
  tip.hidden = false;
  const st2 = $('zm-stage');
  const tw = tip.offsetWidth, th = tip.offsetHeight;
  tip.style.left = Math.min(x + 16, st2.clientWidth - tw - 8) + 'px';
  tip.style.top = Math.min(y + 16, st2.clientHeight - th - 8) + 'px';
}
function hideTip() { $('zm-tip').hidden = true; }

// ---------------------------------------------------------------- editing
function mutate(fn) {
  ZM.undo.push(JSON.stringify(ZM.map));
  if (ZM.undo.length > 60) ZM.undo.shift();
  fn();
  changed();
}
function changed() {
  zmCache = new WeakMap();
  ZM.dirty = true;
  zmEditBar();
  zmDraw();
}
function undo() {
  const s = ZM.undo.pop();
  if (!s) return toast('Rien à annuler');
  ZM.map = JSON.parse(s);
  ZM.sel = null;
  ZM.draft = null;
  changed();
  zmSide();
}

function editPick(x, y, w) {
  const f = floorByKey(ZM.editFloor);
  if (!f) return null;
  const P = ZM.frame.P;
  for (const wl of f.walls) {
    for (let i = 0; i + 1 < wl.length; i++) {
      const a = P(wl[i][0], wl[i][1], 0), b = P(wl[i + 1][0], wl[i + 1][1], 0);
      if (segDist([x, y], a, b) < 6) return { type: 'wall', ref: wl };
    }
  }
  for (let i = f.fixtures.length - 1; i >= 0; i--) if (inPoly(w, f.fixtures[i])) return { type: 'fixture', ref: f.fixtures[i] };
  const zs = zonesOf(f).filter((z) => inPoly(w, z.points)).sort((a, b) => Math.abs(area2(a.points)) - Math.abs(area2(b.points)));
  if (zs.length) return { type: 'zone', ref: zs[0] };
  if (f.outline && inPoly(w, f.outline)) return { type: 'outline', ref: f.outline };
  return null;
}
function handleAt(x, y) {
  const pts = selPoints();
  if (!pts) return -1;
  const P = ZM.frame.P;
  return pts.findIndex(([px, py]) => { const s = P(px, py, 0); return Math.abs(s[0] - x) < 7 && Math.abs(s[1] - y) < 7; });
}

function editDown(e, x, y) {
  const w = worldAt(x, y);
  if (!w) return;
  const t = ZM.tool;
  if (t === 'select') {
    // Shift: click adds or removes a shape, drag selects the shapes inside a box
    if (e.shiftKey) { ZM.drag = { mode: 'box', x, y, x2: x, y2: y, w, moved: false }; return; }
    const hi = handleAt(x, y);
    if (hi >= 0) { ZM.drag = { mode: 'vertex', i: hi, pushed: false }; return; }
    const hit = editPick(x, y, w);
    const inSel = selList().some((it) => (it.type === 'wall' ? hit?.ref === it.ref : inPoly(w, ptsOf(it))));
    if (!inSel) {
      setSelection([hit]);
      zmSide();
      zmDraw();
    }
    if (ZM.sel) ZM.drag = { mode: 'move', start: snapAt(x, y, { altKey: true }) || w, last: [0, 0], pushed: false };
    else ZM.drag = { mode: 'pan', x, y, moved: false, cam: { ...ZM.cam }, ground: w };
    return;
  }
  const p = snapAt(x, y, e, ZM.draft && ZM.draft.pts ? ZM.draft.pts[ZM.draft.pts.length - 1] : null);
  if (!p) return;
  if (t === 'rect' || t === 'fixture' || t === 'outline') {
    ZM.draft = { kind: 'rect', tool: t, a: p, b: null };
    ZM.drag = { mode: 'draft' };
  } else if (t === 'poly' || t === 'wall') {
    const d = ZM.draft && ZM.draft.kind === 'path' ? ZM.draft : (ZM.draft = { kind: 'path', tool: t, pts: [], closed: t !== 'wall' });
    if (t === 'poly' && d.pts.length >= 3) {
      const s = ZM.frame.P(d.pts[0][0], d.pts[0][1], 0);
      if (Math.hypot(s[0] - x, s[1] - y) < 10) return finishPath();
    }
    const last = d.pts[d.pts.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) d.pts.push(p);
    zmDraw();
  }
}
function editMove(e, x, y) {
  const d = ZM.drag;
  const t = ZM.tool;
  const prev = ZM.draft && ZM.draft.pts ? ZM.draft.pts[ZM.draft.pts.length - 1] : ZM.draft && ZM.draft.a;
  ZM.snapPt = t === 'select' && !(d && d.mode === 'vertex') ? null : snapAt(x, y, e, prev);
  if (d && d.mode === 'draft' && ZM.draft) ZM.draft.b = ZM.snapPt;
  else if (ZM.draft && ZM.draft.kind === 'path') ZM.draft.cursor = ZM.snapPt;
  else if (d && d.mode === 'box') {
    d.x2 = x;
    d.y2 = y;
    if (Math.hypot(x - d.x, y - d.y) > 4) d.moved = true;
    zmDraw();
    return;
  } else if (d && d.mode === 'vertex' && ZM.snapPt) {
    if (!d.pushed) { ZM.undo.push(JSON.stringify(ZM.map)); d.pushed = true; }
    selPoints()[d.i] = ZM.snapPt;
    changed();
    return;
  } else if (d && d.mode === 'move') {
    const w = snapAt(x, y, { altKey: true });
    if (!w) return;
    // whole half-metres, so a shape on the grid stays on it
    const step = e.altKey ? 0.01 : 0.5;
    const dx = Math.round((w[0] - d.start[0]) / step) * step, dy = Math.round((w[1] - d.start[1]) / step) * step;
    if (dx !== d.last[0] || dy !== d.last[1]) {
      if (!d.pushed) { ZM.undo.push(JSON.stringify(ZM.map)); d.pushed = true; }
      for (const it of selList()) for (const p of ptsOf(it)) { p[0] = r2(p[0] + dx - d.last[0]); p[1] = r2(p[1] + dy - d.last[1]); }
      d.last = [dx, dy];
      changed();
    }
    return;
  } else if (t === 'select') {
    const hi = handleAt(x, y);
    $('zm-canvas').style.cursor = hi >= 0 ? 'move' : 'default';
    return;
  }
  $('zm-canvas').style.cursor = 'crosshair';
  zmDraw();
}
function editUp(e, d) {
  if (d && d.mode === 'box') {
    if (d.moved) setSelection([...selList().filter((it) => it.type !== 'outline'), ...itemsInBox(d.x, d.y, d.x2, d.y2)]);
    else toggleSel(editPick(d.x, d.y, d.w));
    zmSide();
    zmDraw();
    return;
  }
  if (d && d.mode === 'draft' && ZM.draft && ZM.draft.b) {
    const { a, b, tool } = ZM.draft;
    ZM.draft = null;
    if (Math.abs(a[0] - b[0]) < 0.3 || Math.abs(a[1] - b[1]) < 0.3) return zmDraw();
    const pts = rectPts([Math.min(a[0], b[0]), Math.min(a[1], b[1])], [Math.max(a[0], b[0]), Math.max(a[1], b[1])]);
    addShape(tool, pts);
  } else if (d && d.mode === 'draft') {
    ZM.draft = null;
    zmDraw();
  }
}
function finishPath() {
  const d = ZM.draft;
  ZM.draft = null;
  if (!d) return;
  if (d.tool === 'wall' ? d.pts.length < 2 : d.pts.length < 3) return zmDraw();
  addShape(d.tool, d.pts);
}
function addShape(tool, pts) {
  const f = floorByKey(ZM.editFloor);
  mutate(() => {
    if (tool === 'fixture') { f.fixtures.push(pts); ZM.sel = { type: 'fixture', ref: pts }; }
    else if (tool === 'wall') { f.walls.push(pts); ZM.sel = { type: 'wall', ref: pts }; }
    else if (tool === 'outline') { f.outline = pts; ZM.sel = { type: 'outline', ref: pts }; }
    else {
      const a = ZM.armed;
      const z = { key: newKey('z'), floor: f.key, area_id: a ? a.id : null, name: a ? a.name : '', kind: a && RESERVE_RE.test(a.name) ? 'reserve' : 'vente', points: pts };
      ZM.map.zones.push(z);
      ZM.sel = { type: 'zone', ref: z };
    }
  });
  const z = ZM.sel.type === 'zone' ? ZM.sel.ref : null;
  if (z && ZM.armed) {
    toast(`« ${z.name} » placée`, 'good');
    disarm();
  }
  zmSide();
  if (z && !assigned(z)) openAssign(z);
}
function deleteSel() {
  const items = selList();
  if (!items.length) return;
  const f = floorByKey(ZM.editFloor);
  const gone = new Set(items.map((it) => it.ref));
  mutate(() => {
    ZM.map.zones = ZM.map.zones.filter((z) => !gone.has(z));
    f.fixtures = f.fixtures.filter((x) => !gone.has(x));
    f.walls = f.walls.filter((x) => !gone.has(x));
    if (gone.has(f.outline)) f.outline = null;
    ZM.sel = null;
  });
  if (items.length > 1) toast(`${items.length} éléments supprimés · Ctrl+Z pour annuler`, 'good');
  zmSide();
}
function onDblClick(e) {
  if (!ZM.editing) {
    const [x, y] = canvasXY(e);
    const z = pick(x, y);
    if (z) showCountsFor({ area: z.area_id });
    return;
  }
  if (ZM.draft && ZM.draft.kind === 'path') {
    // the double click added the same point twice
    const p = ZM.draft.pts;
    if (p.length > 1 && p[p.length - 1][0] === p[p.length - 2][0] && p[p.length - 1][1] === p[p.length - 2][1]) p.pop();
    return finishPath();
  }
  // Double click on an edge of the selection: new corner there; inside a zone: choose its zone.
  const pts = selPoints();
  if (ZM.tool !== 'select' || !pts) return;
  const [x, y] = canvasXY(e);
  const P = ZM.frame.P;
  const n = ZM.sel.type === 'wall' ? pts.length - 1 : pts.length;
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    if (segDist([x, y], P(a[0], a[1], 0), P(b[0], b[1], 0)) < 7) {
      const w = snapAt(x, y, e);
      if (w) mutate(() => pts.splice(i + 1, 0, w));
      return;
    }
  }
  if (ZM.sel.type === 'zone') openAssign(ZM.sel.ref);
}
function onContext(e) {
  e.preventDefault();
  if (!ZM.editing || ZM.drag?.moved) return;
  const [x, y] = canvasXY(e);
  const hi = handleAt(x, y);
  const pts = selPoints();
  if (hi < 0 || !pts) return;
  if (pts.length <= (ZM.sel.type === 'wall' ? 2 : 3)) return toast('Il faut au moins ' + (ZM.sel.type === 'wall' ? 2 : 3) + ' points');
  mutate(() => pts.splice(hi, 1));
}
function onKey(e) {
  if (S.tab !== 'areas' || S.zoneView !== 'map' || document.querySelector('dialog[open]')) return;
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) {
    if (e.key === 'Escape') e.target.blur();
    return;
  }
  if (e.key === ' ') { ZM.spaceDown = e.type === 'keydown'; if (ZM.editing) e.preventDefault(); return; }
  if (e.type !== 'keydown') return;
  if (!ZM.editing) {
    if (e.key === 'Escape') { ZM.sel = null; ZM.focus = null; zmFit(); zmSide(); zmChips(); }
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); return undo(); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') { e.preventDefault(); return selectAll(); }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === 'Escape') { if (ZM.draft) ZM.draft = null; else if (ZM.armed) disarm(); else { ZM.sel = null; zmSide(); } zmDraw(); return; }
  if (e.key === 'Enter' && ZM.draft) { e.preventDefault(); return finishPath(); }
  if (e.key === 'Backspace' && ZM.draft && ZM.draft.pts) { e.preventDefault(); ZM.draft.pts.pop(); if (!ZM.draft.pts.length) ZM.draft = null; return zmDraw(); }
  if ((e.key === 'Delete' || e.key === 'Backspace') && ZM.sel) { e.preventDefault(); return deleteSel(); }
  const tool = TOOLS.find((t) => t[1].toLowerCase() === e.key.toLowerCase());
  if (tool) setTool(tool[0]);
}

function setTool(t) {
  ZM.tool = t;
  ZM.draft = null;
  closeAssign();
  document.querySelectorAll('#zm-tools button').forEach((b) => b.classList.toggle('active', b.dataset.tool === t));
  zmHint();
  $('zm-canvas').style.cursor = t === 'select' ? 'default' : 'crosshair';
  zmDraw();
}

// ---------------------------------------------------------------- edit mode
function startEdit() {
  if (!ZM.map.floors.length) {
    ZM.map.floors.push({ key: newKey('n'), id: null, name: 'Rez-de-chaussée', level: 0, outline: rectPts([0, 0], [40, 30]), walls: [], fixtures: [] });
    ZM.dirty = true;
  }
  if (!ZM.editing) ZM.viewAngle = { yaw: ZM.cam.yaw, pitch: ZM.cam.pitch };
  ZM.editing = true;
  ZM.sel = null;
  ZM.hover = null;
  hideTip();
  if (!floorByKey(ZM.editFloor)) ZM.editFloor = (ZM.focus && floorByKey(ZM.focus) ? ZM.focus : (floorsSorted().find((f) => f.level === 0) || floorsSorted()[0]).key);
  setTool('select');
  zmUi();
  zmFit(true);
}
async function stopEdit() {
  if (ZM.dirty && !(await ask('Les modifications du plan seront perdues.', 'Abandonner', 'Abandonner les modifications ?'))) return;
  ZM.editing = false;
  ZM.dirty = false;
  ZM.draft = null;
  ZM.sel = null;
  ZM.focus = null;
  disarm();
  closeAssign();
  await zmLoad();
  zmFit(true);
}
async function saveMap() {
  const todo = ZM.map.zones.filter((z) => !assigned(z));
  if (todo.length) {
    toast(`${todo.length} ${pl(todo.length, 'forme n\'est assignée', 'formes ne sont assignées')} à aucune zone`, 'bad');
    return nextTodo();
  }
  const btn = $('zm-save');
  btn.disabled = true;
  try {
    const r = await api('/api/admin/map', { method: 'PUT', json: payload() });
    ZM.map = fromServer(r);
    zmCache = new WeakMap();
    ZM.dirty = false;
    ZM.editing = false;
    ZM.undo = [];
    ZM.sel = null;
    ZM.focus = null;
    toast(`Plan enregistré` + (r.created.length ? ` · ${r.created.length} ${pl(r.created.length, 'zone créée', 'zones créées')}` : ''), 'good');
    await Promise.all([loadAreas(), zmLoadStats()]);
    zmUi();
    zmFit(true);
  } catch (e) { fail(e); } finally { btn.disabled = false; }
}
function editFloorTo(key, sel = null) {
  ZM.editFloor = key;
  ZM.sel = sel;
  ZM.draft = null;
  closeAssign();
  zmUi();
  zmFit(true);
}
function addFloor() {
  const top = floorsSorted().at(-1);
  const level = top ? top.level + 1 : 0;
  const base = floorByKey(ZM.editFloor) || top;
  const f = { key: newKey('n'), id: null, name: InventarDXF.floorName(level), level, outline: base ? JSON.parse(JSON.stringify(slabOf(base))) : rectPts([0, 0], [40, 30]), walls: [], fixtures: [] };
  mutate(() => ZM.map.floors.push(f));
  editFloorTo(f.key);
}
async function deleteFloor() {
  const f = floorByKey(ZM.editFloor);
  if (!f) return;
  if (ZM.map.floors.length === 1) return toast('Le plan garde au moins un niveau');
  const n = zonesOf(f).length;
  if (!(await ask(n ? `Ses ${n} ${pl(n, 'zone', 'zones')} quitteront le plan (les zones et leurs comptages restent).` : '', 'Supprimer', `Supprimer le niveau « ${f.name} » ?`))) return;
  mutate(() => {
    ZM.map.zones = ZM.map.zones.filter((z) => z.floor !== f.key);
    ZM.map.floors = ZM.map.floors.filter((x) => x !== f);
  });
  editFloorTo(floorsSorted()[0].key);
}

// ---------------------------------------------------------------- UI (chips, side panel, bars)
function zmUi() {
  const has = ZM.map.floors.length > 0;
  $('zm-empty').hidden = has || ZM.editing;
  $('zm-tools').hidden = !ZM.editing;
  $('zm-view-ctl').hidden = ZM.editing;
  $('zm-hint').hidden = !ZM.editing;
  $('zmap').classList.toggle('editing', ZM.editing);
  zmEditBar();
  zmChips();
  zmSide();
  zmDraw();
}
function zmEditBar() {
  const map = S.zoneView === 'map';
  $('zm-import').hidden = !map;
  $('zm-edit').hidden = !map || ZM.editing;
  $('zm-cancel').hidden = !map || !ZM.editing;
  $('zm-save').hidden = !map || !ZM.editing;
  $('zm-save').textContent = ZM.dirty ? 'Enregistrer le plan' : 'Terminer';
  $('zm-save').classList.toggle('primary', true);
}
function zmChips() {
  const floors = floorsSorted().reverse();
  const cur = ZM.editing ? ZM.editFloor : ZM.focus;
  $('zm-floors').innerHTML =
    (ZM.editing ? '' : `<button data-floor="" class="${cur ? '' : 'active'}">Tous</button>`) +
    floors.map((f) => `<button data-floor="${esc(f.key)}" class="${f.key === cur ? 'active' : ''}" title="${esc(f.name)}"><span class="lvl">${f.level > 0 ? '+' : ''}${f.level}</span>${esc(f.name)}</button>`).join('') +
    (ZM.editing ? `<button data-floor="+" title="Ajouter un niveau au-dessus">${icon('plus')}</button>` : '');
}
function floorStats(f) {
  const zs = zonesOf(f);
  const st = zs.map(stateOf);
  return { zones: zs.length, started: st.filter((s) => s !== 'none').length, live: st.filter((s) => s === 'live').length };
}

function zmSide() {
  const side = $('zm-side');
  if (!side) return;
  if (ZM.editing) { zmProdPanel(null); return editSide(side); }
  if (!ZM.map.floors.length) { side.innerHTML = ''; zmProdPanel(null); return; }
  const focused = document.activeElement && document.activeElement.id === 'zm-pq';
  const caret = focused ? document.activeElement.selectionStart : 0;
  const scroll = [side.scrollTop, $('zm-plist') ? $('zm-plist').scrollTop : 0];
  zmSideView(side);
  zmProdPanel(ZM.sel);
  side.scrollTop = scroll[0];
  if ($('zm-plist')) $('zm-plist').scrollTop = scroll[1];
  if (focused && $('zm-pq')) { $('zm-pq').focus(); $('zm-pq').setSelectionRange(caret, caret); }
}
function zmSideView(side) {
  const placed = new Set(ZM.map.zones.map((z) => z.area_id));
  // a sub-zone is on the map through its parent's shape
  const unplaced = S.areas.filter((a) => a.active && !placed.has(a.id) && !coveredBy(a, placed));
  const z = ZM.sel;
  let html = '';
  if (z) {
    const r = ZM.stats.get(z.area_id);
    const st = stateOf(z);
    const f = floorByKey(z.floor);
    const counters = String(r?.counters || '').split(',').filter(Boolean);
    html +=
      `<section class="zm-card zm-selcard"><div class="zm-selhead"><b>${zoneLabel(z.name)}</b><button class="icon-btn" data-act="unsel" title="Fermer">${icon('x')}</button></div>` +
      `<div class="muted small">${esc(f ? f.name : '')} · ${KIND_LABEL[z.kind] || ''} · ${num(r2(Math.abs(area2(z.points))))} m²</div>` +
      `<span class="zst ${st === 'live' ? 'live' : st === 'idle' ? 'idle' : ''}"><i></i>${STATE_LABEL[st]}</span>` +
      (r && r.entries
        ? `<div class="zm-nums"><div><b>${num(r.entries)}</b><small>${pl(r.entries, 'saisie', 'saisies')}</small></div><div><b>${num(r.products)}</b><small>${pl(r.products, 'article', 'articles')}</small></div><div><b>${money(r.value)}</b><small>valeur</small></div></div>` +
          `<div class="zm-who"><span class="avs">${counters.slice(0, 6).map(avDot).join('')}</span><span class="muted small">${rel(r.last_at)}</span></div>` +
          `<button class="btn primary block" data-act="counts">${icon('counts')}Voir les saisies</button>`
        : '<p class="muted small">Aucune saisie dans cette zone pour l\'instant.</p>') +
      (r && r.subzones ? `<p class="muted small">Chiffres de la zone avec ses ${r.subzones} ${pl(r.subzones, 'sous-zone', 'sous-zones')}.</p>` : '') +
      `</section>` + subzonesCard(z);
  }
  html +=
    `<section class="zm-card"><h4>Niveaux</h4>` +
    floorsSorted().reverse().map((f) => {
      const s = floorStats(f);
      const pct = s.zones ? (s.started / s.zones) * 100 : 0;
      return `<button class="zm-floor${ZM.focus === f.key ? ' on' : ''}" data-floor="${esc(f.key)}"><span class="lvl">${f.level > 0 ? '+' : ''}${f.level}</span>` +
        `<span class="grow"><b>${esc(f.name)}</b><small>${s.started} / ${s.zones} ${pl(s.zones, 'zone commencée', 'zones commencées')}${s.live ? ` · <em>${s.live} en cours</em>` : ''}</small>` +
        `<i class="zm-prog"><i style="width:${pct}%"></i></i></span></button>`;
    }).join('') +
    `</section>` +
    `<section class="zm-card zm-legend"><h4>Légende</h4>` +
    `<div><i class="sw none"></i>Non commencée</div><div><i class="sw idle"></i>Commencée</div><div><i class="sw live"></i>En cours (saisie &lt; 10 min)</div><div><i class="sw res"></i>Réserve (hachuré)</div>` +
    `<p class="muted small">Glisser : tourner · Maj + glisser ou clic droit : déplacer · molette : zoom · double-clic sur une zone : ses saisies</p></section>` +
    (unplaced.length ? `<section class="zm-card"><p class="small"><b>${unplaced.length}</b> ${pl(unplaced.length, 'zone n\'est pas sur le plan', 'zones ne sont pas sur le plan')}. <button class="link" data-act="edit">Les placer</button></p></section>` : '') +
    `<button class="link zm-delmap" data-act="delmap">${icon('trash')}Supprimer le plan</button>`;
  side.innerHTML = html;
}

function editSide(side) {
  const f = floorByKey(ZM.editFloor);
  if (!f) { side.innerHTML = ''; return; }
  const s = ZM.sel;
  const todo = ZM.map.zones.filter((z) => !assigned(z));
  let sel = '';
  if (s && s.type === 'zone') {
    const z = s.ref;
    const ok = assigned(z);
    const r = ZM.stats.get(z.area_id);
    const others = z.area_id ? ZM.map.zones.filter((x) => x !== z && x.area_id === z.area_id).length : 0;
    sel =
      `<section class="zm-card zm-selcard"><h4>Forme sélectionnée</h4>` +
      `<button class="zm-assigned${ok ? '' : ' todo'}" data-act="assign" title="Choisir la zone de cette forme (double-clic sur la forme)">` +
      `<span class="grow"><small>${ok ? 'Zone' : 'Zone'}</small><b>${ok ? esc(z.name) : 'Pas encore assignée'}</b>` +
      `<small>${!ok ? 'Cliquer pour choisir ou créer la zone' : !z.area_id ? 'Nouvelle zone · créée à l\'enregistrement' : r && r.entries ? `${num(r.entries)} ${pl(r.entries, 'saisie', 'saisies')}` : 'Aucune saisie'}${others ? ` · ${others + 1} formes sur le plan` : ''}</small></span>` +
      `<span class="zm-change">${ok ? 'Changer' : 'Choisir'}</span></button>` +
      `<div class="seg zm-kind">${Object.entries(KIND_LABEL).map(([k, v]) => `<button data-kind="${k}" class="${z.kind === k ? 'active' : ''}">${v}</button>`).join('')}</div>` +
      `<p class="muted small">${num(r2(Math.abs(area2(z.points))))} m² · ${z.points.length} points · double-clic sur un bord : ajouter un point</p>` +
      `<button class="btn block danger-btn" data-act="del">${icon('trash')}Retirer du plan</button></section>`;
  } else if (s && s.type === 'multi') {
    const by = (t) => s.items.filter((it) => it.type === t).length;
    const nz = by('zone'), nf = by('fixture'), nw = by('wall');
    const kinds = new Set(s.items.filter((it) => it.type === 'zone').map((it) => it.ref.kind));
    sel =
      `<section class="zm-card zm-selcard"><div class="zm-selhead"><b>${s.items.length} éléments sélectionnés</b><button class="icon-btn" data-act="unsel" title="Tout désélectionner (Échap)">${icon('x')}</button></div>` +
      `<p class="muted small">${[nz && `${nz} ${pl(nz, 'zone', 'zones')}`, nf && `${nf} ${pl(nf, 'rayonnage', 'rayonnages')}`, nw && `${nw} ${pl(nw, 'mur', 'murs')}`].filter(Boolean).join(' · ')}</p>` +
      (nz ? `<div class="seg zm-kind" title="Type des ${nz} zones">${Object.entries(KIND_LABEL).map(([k, v]) => `<button data-kind="${k}" class="${kinds.size === 1 && kinds.has(k) ? 'active' : ''}">${v}</button>`).join('')}</div>` : '') +
      `<button class="btn block danger-btn" data-act="del">${icon('trash')}Supprimer les ${s.items.length} éléments</button>` +
      `<p class="muted small">Glisser : déplacer ensemble · Maj + clic : ajouter ou retirer · Suppr : supprimer · Ctrl+Z : annuler</p></section>`;
  } else if (s) {
    const label = { fixture: 'Rayonnage', wall: 'Mur', outline: 'Contour du niveau' }[s.type];
    const b = bbox(s.ref);
    sel =
      `<section class="zm-card"><h4>${label}</h4><p class="muted small">${num(r2(b.maxX - b.minX))} × ${num(r2(b.maxY - b.minY))} m · ${s.ref.length} points</p>` +
      `<button class="btn block danger-btn" data-act="del">${icon('trash')}Supprimer</button></section>`;
  }
  const selZone = s && s.type === 'zone' ? s.ref : null;
  side.innerHTML =
    (todo.length
      ? `<button class="zm-todo" data-act="nexttodo">${icon('alert')}<span class="grow"><b>${todo.length} ${pl(todo.length, 'forme à assigner', 'formes à assigner')}</b><small>Chaque forme doit correspondre à une zone</small></span><span class="zm-change">Suivante</span></button>`
      : '') +
    sel +
    `<section class="zm-card zm-zones"><h4>Zones <span class="muted">${S.areas.filter((a) => a.active).length}</span></h4>` +
    `<p class="muted small">${selZone ? 'Cliquer une zone pour l\'assigner à la forme sélectionnée.' : 'Glisser une zone sur le plan, ou la cliquer puis la dessiner.'}</p>` +
    `<div class="zm-zsearch">${icon('search')}<input id="zm-zq" placeholder="Rechercher une zone" value="${esc(ZM.listQ)}" autocomplete="off"></div>` +
    `<div class="zm-zlist" id="zm-zlist">${zoneRows(selZone)}</div></section>` +
    `<section class="zm-card"><h4>Niveau</h4>` +
    `<div class="zm-row"><label class="grow">Nom <input id="zm-fname" value="${esc(f.name)}" maxlength="100"></label>` +
    `<label class="zm-lvl">Niveau <input id="zm-flevel" type="number" step="1" value="${f.level}"></label></div>` +
    `<p class="muted small">${zonesOf(f).length} ${pl(zonesOf(f).length, 'zone', 'zones')} · ${f.fixtures.length} ${pl(f.fixtures.length, 'rayonnage', 'rayonnages')} · ${f.walls.length} ${pl(f.walls.length, 'mur', 'murs')}</p>` +
    `<div class="zm-row"><button class="btn" data-act="addfloor">${icon('plus')}Niveau</button><button class="btn" data-act="clearfloor" title="Retire zones, murs et rayonnages de ce niveau (Ctrl+Z pour annuler)">Vider</button><button class="btn danger-btn" data-act="delfloor" title="Supprimer ce niveau">${icon('trash')}</button></div></section>` +
    `<button class="link zm-delmap" data-act="delmap">${icon('trash')}Supprimer tout le plan</button>`;

  const fname = $('zm-fname'), flevel = $('zm-flevel');
  fname.addEventListener('focus', () => ZM.undo.push(JSON.stringify(ZM.map)), { once: true });
  fname.addEventListener('input', () => { f.name = fname.value.trim() || f.name; ZM.dirty = true; zmEditBar(); zmChips(); });
  flevel.addEventListener('change', () => {
    const v = Math.trunc(Number(flevel.value));
    if (!Number.isFinite(v)) return;
    mutate(() => (f.level = v));
    zmChips();
  });
  $('zm-zq').addEventListener('input', (e) => { ZM.listQ = e.target.value; $('zm-zlist').innerHTML = zoneRows(selZone); });
}

/** Where each zone is on the map: area id → floors. */
function placements() {
  const m = new Map();
  for (const z of ZM.map.zones) {
    if (!z.area_id) continue;
    if (!m.has(z.area_id)) m.set(z.area_id, []);
    const f = floorByKey(z.floor);
    if (f && !m.get(z.area_id).includes(f)) m.get(z.area_id).push(f);
  }
  return m;
}
const lvlTag = (f) => `<span class="lvl" title="${esc(f.name)}">${f.level > 0 ? '+' : ''}${f.level}</span>`;
const matches = (q) => { const t = searchTests(q); return (name) => t.every((fn) => fn(norm(name))); };

/** Rows of the editor's zone list: zones not on the map first. */
/** The ancestor of a zone that has a shape on the map (placed: set of area ids), or null. */
function coveredBy(a, placed) {
  for (let p = parentAreaOf(a.name); p; p = parentAreaOf(p.name)) if (placed.has(p.id)) return p;
  return null;
}
/** Direct sub-zones of the selected zone, with their state: a click narrows the product list to one. */
function subzonesCard(z) {
  const a = S.areas.find((x) => x.id === z.area_id);
  if (!a) return '';
  const kids = S.areas.filter((x) => { const p = parentAreaOf(x.name); return p && p.id === a.id; });
  if (!kids.length) return '';
  return `<section class="zm-card"><h4>Sous-zones <span class="muted">${kids.length}</span></h4><div class="zm-subs">` +
    kids.map((k) => {
      const r = ZM.stats.get(k.id);
      const st = !r || !r.entries ? '' : isLive(r) ? 'live' : 'idle';
      const on = ZM.prod.sub === k.id;
      return `<button class="zm-sub${on ? ' on' : ''}" data-sub="${k.id}" title="${esc(k.name)} · ${STATE_LABEL[st === 'live' ? 'live' : st === 'idle' ? 'idle' : 'none']} · afficher ses articles"><i class="zdot${st ? ' z-' + st : ''}"></i>` +
        `<span class="grow">${esc(zoneLeaf(k.name))}${r && r.subzones ? ` <small class="muted">+${r.subzones}</small>` : ''}</span>` +
        `<small class="muted">${r && r.entries ? `${num(r.entries)} ${pl(r.entries, 'saisie', 'saisies')}` : '—'}</small></button>`;
    }).join('') + `</div></section>`;
}

function zoneRows(selZone) {
  const where = placements();
  const placedIds = new Set(where.keys());
  const ok = matches(ZM.listQ);
  // zones not on the map first (in tree order: S.areas is sorted that way)
  const isOn = (a) => where.has(a.id) || !!coveredBy(a, placedIds);
  const list = S.areas.filter((a) => a.active && ok(a.name)).sort((a, b) => (isOn(a) ? 1 : 0) - (isOn(b) ? 1 : 0));
  if (!list.length) return `<p class="muted small">${ZM.listQ ? 'Aucune zone ne correspond.' : 'Aucune zone : créez-en dans « Gestion », ou dessinez une forme puis « Créer ».'}</p>`;
  return list.map((a) => {
    const fl = where.get(a.id) || [];
    const cur = selZone && selZone.area_id === a.id;
    const armed = ZM.armed && ZM.armed.id === a.id;
    const cov = !fl.length && coveredBy(a, placedIds);
    return `<button class="zm-zrow${cur ? ' cur' : ''}${armed ? ' armed' : ''}${fl.length || cov ? '' : ' unplaced'}" draggable="true" data-area="${a.id}" title="${esc(a.name)} · ${fl.length ? 'sur le plan : ' + esc(fl.map((f) => f.name).join(', ')) : cov ? 'sur le plan dans « ' + esc(cov.name) + ' » (sa propre forme est possible)' : 'pas encore sur le plan'}">` +
      `<span class="grow">${zoneLabel(a.name)}</span>` +
      (fl.length ? fl.map(lvlTag).join('') : cov ? `<span class="zm-in">dans ${esc(zoneLeaf(cov.name))}</span>` : `<span class="zm-new">à placer</span>`) +
      (cur ? icon('check') : '') + `</button>`;
  }).join('');
}

function onSideClick(e) {
  const b = e.target.closest('[data-act],[data-floor],[data-area],[data-kind],[data-pf],[data-pid],[data-bc],[data-sub]');
  if (!b) return;
  if (b.dataset.sub !== undefined) {
    const id = Number(b.dataset.sub);
    ZM.prod.sub = ZM.prod.sub === id ? null : id;
    zmSide();
    return;
  }
  if (b.dataset.pf !== undefined) { ZM.prod.filter = b.dataset.pf; return zmRenderProducts(); }
  if (b.dataset.pid !== undefined) return openInspector(Number(b.dataset.pid));
  if (b.dataset.bc !== undefined) return showCountsFor({ area: ZM.prod.area, text: b.dataset.bc });
  if (b.dataset.area !== undefined) return pickFromList(Number(b.dataset.area));
  if (b.dataset.kind !== undefined) {
    const zs = ZM.editing ? selList().filter((it) => it.type === 'zone').map((it) => it.ref) : [];
    if (zs.length) { mutate(() => zs.forEach((z) => (z.kind = b.dataset.kind))); zmSide(); }
    return;
  }
  if (b.dataset.floor !== undefined) return focusFloor(b.dataset.floor);
  const act = b.dataset.act;
  if (act === 'counts' && ZM.sel) showCountsFor({ area: ZM.sel.area_id });
  if (act === 'unsel') { ZM.sel = null; zmSide(); zmDraw(); }
  if (act === 'edit') startEdit();
  if (act === 'del') deleteSel();
  if (act === 'addfloor') addFloor();
  if (act === 'delfloor') deleteFloor();
  if (act === 'clearfloor') clearFloor();
  if (act === 'delmap') deleteMap();
  if (act === 'assign' && ZM.sel) openAssign(ZM.sel.ref);
  if (act === 'nexttodo') nextTodo();
}

/** Click in the zone list: assign it to the selected shape, else get ready to draw it, or show where it is. */
function pickFromList(id) {
  const a = S.areas.find((x) => x.id === id);
  if (!a) return;
  const z = ZM.sel && ZM.sel.type === 'zone' ? ZM.sel.ref : null;
  if (z) return assignTo(z, a);
  const where = ZM.map.zones.filter((x) => x.area_id === id);
  if (ZM.armed && ZM.armed.id === id) return disarm();
  if (where.length && !ZM.armed) {
    // already on the map: show it (on its floor)
    const first = where.find((x) => x.floor === ZM.editFloor) || where[0];
    if (first.floor !== ZM.editFloor) editFloorTo(first.floor, { type: 'zone', ref: first });
    else { ZM.sel = { type: 'zone', ref: first }; zmSide(); zmDraw(); }
    toast(`« ${a.name} » est déjà sur le plan · pour la placer encore, glissez-la sur le plan`);
    return;
  }
  ZM.armed = { id: a.id, name: a.name };
  if (ZM.tool !== 'rect' && ZM.tool !== 'poly') setTool('rect');
  else zmHint();
  zmSide();
}
function disarm() {
  ZM.armed = null;
  if (ZM.editing) { zmHint(); zmSide(); }
}
function zmHint() {
  const def = TOOLS.find((x) => x[0] === ZM.tool);
  const h = $('zm-hint');
  h.classList.toggle('armed', !!ZM.armed);
  h.innerHTML = ZM.armed && (ZM.tool === 'rect' || ZM.tool === 'poly')
    ? `Dessinez <b>${esc(ZM.armed.name)}</b> sur le plan · Échap : annuler`
    : esc(def ? def[3] + ' · molette : zoom · clic droit ou Espace + glisser : déplacer · Ctrl+Z : annuler' : '');
}

function assignTo(z, a) {
  mutate(() => {
    z.area_id = a.id || null;
    z.name = a.name;
    if (RESERVE_RE.test(a.name) && z.kind === 'vente') z.kind = 'reserve';
  });
  closeAssign();
  zmSide();
}
/** Select the next shape without a zone (on its floor) and open the picker. */
function nextTodo() {
  const todo = ZM.map.zones.filter((z) => !assigned(z));
  if (!todo.length) return;
  const cur = ZM.sel && ZM.sel.type === 'zone' ? todo.indexOf(ZM.sel.ref) : -1;
  const z = todo[(cur + 1) % todo.length];
  if (z.floor !== ZM.editFloor) {
    editFloorTo(z.floor, { type: 'zone', ref: z });
    setTimeout(() => openAssign(z), 450); // after the camera moved
  } else {
    ZM.sel = { type: 'zone', ref: z };
    zmSide();
    zmDraw();
    openAssign(z);
  }
}

function clearFloor() {
  const f = floorByKey(ZM.editFloor);
  if (!f) return;
  const n = zonesOf(f).length + f.walls.length + f.fixtures.length;
  if (!n) return toast('Ce niveau est déjà vide');
  mutate(() => {
    ZM.map.zones = ZM.map.zones.filter((z) => z.floor !== f.key);
    f.walls = [];
    f.fixtures = [];
    ZM.sel = null;
  });
  zmSide();
  toast(`Niveau « ${f.name} » vidé · Ctrl+Z pour annuler`);
}
async function deleteMap() {
  if (!(await ask('Tous les niveaux et l\'emplacement des zones sont effacés. Les zones et leurs comptages restent.', 'Supprimer', 'Supprimer tout le plan ?'))) return;
  try {
    const r = await api('/api/admin/map', { method: 'DELETE' });
    ZM.map = fromServer(r);
    zmCache = new WeakMap();
    Object.assign(ZM, { editing: false, dirty: false, sel: null, focus: null, draft: null, undo: [] });
    disarm();
    closeAssign();
    toast('Plan supprimé', 'good');
    zmUi();
  } catch (e) { fail(e); }
}

// ---------------------------------------------------------------- zone picker (next to a shape)
const AS = { z: null, idx: 0, items: [] };
function openAssign(z) {
  if (!z || !ZM.editing) return;
  AS.z = z;
  AS.idx = 0;
  const box = $('zm-assign');
  $('zm-as-q').value = '';
  box.hidden = false;
  renderAssign();
  placeAssign();
  $('zm-as-q').focus();
}
function closeAssign() {
  const box = $('zm-assign');
  if (box && box.contains(document.activeElement)) document.activeElement.blur(); // shortcuts work again
  if (box) box.hidden = true;
  AS.z = null;
}
function placeAssign() {
  const box = $('zm-assign');
  const fr = ZM.frame;
  if (!fr || !AS.z) return;
  const sp = AS.z.points.map(([x, y]) => fr.P(x, y, 0));
  const b = bbox(sp);
  const w = box.offsetWidth, h = box.offsetHeight;
  let x = b.maxX + 14;
  if (x + w > fr.w - 8) x = b.minX - w - 14;
  if (x < 8) x = Math.max(8, Math.min(fr.w - w - 8, (b.minX + b.maxX) / 2 - w / 2));
  const y = Math.max(8, Math.min(fr.h - h - 8, (b.minY + b.maxY) / 2 - h / 2));
  box.style.left = x + 'px';
  box.style.top = y + 'px';
}
function renderAssign() {
  const z = AS.z;
  const q = $('zm-as-q').value.trim();
  const where = placements();
  const ok = matches(q);
  const areas = S.areas.filter((a) => a.active && ok(a.name))
    .sort((a, b) => (where.has(a.id) ? 1 : 0) - (where.has(b.id) ? 1 : 0) || a.sort - b.sort || a.name.localeCompare(b.name, 'fr'));
  // zones named on the map but not created yet
  const pending = [...new Set(ZM.map.zones.filter((x) => !x.area_id && x.name && ok(x.name)).map((x) => x.name))]
    .filter((n) => !areaFor(n)).map((n) => ({ id: null, name: n, pending: true }));
  AS.items = [...areas, ...pending].slice(0, 60);
  if (q && !AS.items.some((a) => a.name.toLowerCase() === q.toLowerCase())) AS.items.push({ id: null, name: q, create: true });
  AS.idx = Math.min(AS.idx, Math.max(0, AS.items.length - 1));
  $('zm-as-list').innerHTML = AS.items.length
    ? AS.items.map((a, i) => {
        const fl = a.id ? where.get(a.id) || [] : [];
        const cur = a.id ? z.area_id === a.id : !z.area_id && z.name === a.name;
        return `<button class="zm-as-item${i === AS.idx ? ' on' : ''}${cur ? ' cur' : ''}" data-i="${i}">` +
          (a.create ? `${icon('plus')}<span class="grow">Créer « <b>${esc(a.name)}</b> »</span>`
            : `<span class="grow">${zoneLabel(a.name)}</span>` +
              (a.pending ? '<span class="zm-new">nouvelle</span>' : fl.length ? fl.map(lvlTag).join('') : '<span class="zm-new">à placer</span>') +
              (cur ? icon('check') : '')) +
          `</button>`;
      }).join('')
    : `<p class="muted small">Tapez le nom d'une nouvelle zone pour la créer.</p>`;
}
function chooseAssign(i) {
  const a = AS.items[i];
  if (!a || !AS.z) return;
  assignTo(AS.z, a.create ? { id: null, name: a.name.slice(0, 100) } : a);
  toast(a.create ? `Nouvelle zone « ${a.name} » : créée à l'enregistrement` : `Forme assignée à « ${a.name} »`, 'good');
}

// ---------------------------------------------------------------- drag a zone from the list onto the plan
function onZoneDrop(e, id) {
  const a = S.areas.find((x) => x.id === id);
  if (!a || !ZM.editing) return;
  const [x, y] = canvasXY(e);
  const w = worldAt(x, y);
  if (!w) return;
  const hit = editPick(x, y, w);
  // a sub-zone dropped on its parent's shape gets its own shape there, inside the parent
  const inParent = hit && hit.type === 'zone' && zoneKey(a.name).startsWith(zoneKey(hit.ref.name) + '/');
  if (hit && hit.type === 'zone' && !inParent) {
    ZM.sel = hit;
    assignTo(hit.ref, a);
    return toast(`Forme assignée à « ${a.name} »`, 'good');
  }
  // empty place: a 6 × 4 m zone centred there, to resize afterwards
  const c = [Math.round(w[0] * 2) / 2, Math.round(w[1] * 2) / 2];
  const save = ZM.armed;
  ZM.armed = { id: a.id, name: a.name };
  setTool('select');
  addShape('rect', rectPts([c[0] - 3, c[1] - 2], [c[0] + 3, c[1] + 2]));
  ZM.armed = save;
  zmHint();
}

function focusFloor(key) {
  if (ZM.editing) {
    if (key === '+') return addFloor();
    return editFloorTo(key);
  }
  ZM.focus = key && ZM.focus !== key ? key : null;
  ZM.sel = null;
  zmChips();
  zmSide();
  zmFit(true);
}

// ---------------------------------------------------------------- DXF import
const DX = { text: '', name: '', data: null };

async function openDxf(file) {
  try {
    const buf = new Uint8Array(await file.arrayBuffer());
    DX.text = InventarDXF.decode(buf);
    DX.name = file.name || 'plan.dxf';
    dxParse();
  } catch (e) { return fail(e); }
  $('dx-err').textContent = '';
  $('d-dxf').returnValue = '';
  $('d-dxf').showModal();
}
function dxParse(units) {
  const d = InventarDXF.parse(DX.text, units ? { units } : {});
  if (!d.polys.length) throw new Error('Aucune forme lisible dans ce fichier DXF');
  DX.data = d;
  $('dx-units').value = String(d.units);
  // Floors found in the layer names; none → everything on one floor.
  const floors = new Map();
  for (const l of d.layers) {
    const g = InventarDXF.guessFloor(l.name);
    if (g && !floors.has(g.key)) floors.set(g.key, { key: g.key, level: g.level });
  }
  if (!floors.size) floors.set('*', { key: '*', level: 0 });
  DX.floors = [...floors.values()].sort((a, b) => a.level - b.level);
  for (const f of DX.floors) f.name = InventarDXF.floorName(f.level);
  DX.layers = d.layers.map((l) => {
    const g = InventarDXF.guessFloor(l.name);
    return { ...l, role: InventarDXF.guessRole(l.name), floor: g ? g.key : DX.floors.length === 1 ? DX.floors[0].key : '' };
  });
  const b = d.bbox;
  $('dx-info').innerHTML =
    `<b>${esc(DX.name)}</b> · ${d.polys.length} formes, ${d.texts.length} textes, ${d.layers.length} calques` +
    (b ? ` · ${num(r2(b.maxX - b.minX))} × ${num(r2(b.maxY - b.minY))} m` : '') +
    (d.unitsFromFile ? '' : ' · <span class="warn-t">unités devinées : vérifiez</span>');
  dxRender();
}
const ROLE_OPTS = [
  ['zones', 'Zones · vente'], ['zones_reserve', 'Zones · réserve'], ['walls', 'Murs'], ['fixtures', 'Rayonnages'],
  ['outline', 'Contour du niveau'], ['labels', 'Noms des zones'], ['ignore', 'Ignorer'],
];
function dxRender() {
  $('dx-floors').innerHTML =
    '<tr><th>Calques</th><th>Nom du niveau</th><th>Niveau</th></tr>' +
    DX.floors.map((f, i) =>
      `<tr><td><code>${esc(f.key === '*' ? 'tous' : f.key)}</code></td><td><input data-fi="${i}" data-k="name" value="${esc(f.name)}"></td>` +
      `<td><input data-fi="${i}" data-k="level" type="number" step="1" value="${f.level}" class="dx-num"></td></tr>`).join('');
  const fopts = (cur) => `<option value="">—</option>` + DX.floors.map((f) => `<option value="${esc(f.key)}"${f.key === cur ? ' selected' : ''}>${esc(f.name)}</option>`).join('');
  $('dx-layers').innerHTML =
    '<tr><th>Calque</th><th>Contenu</th><th>Niveau</th><th>Rôle</th></tr>' +
    DX.layers.map((l, i) =>
      `<tr class="${l.role === 'ignore' || !l.floor ? 'off' : ''}"><td><code>${esc(l.name)}</code></td>` +
      `<td class="muted small">${l.polys ? `${l.polys} ${pl(l.polys, 'forme', 'formes')}${l.closed ? ` (${l.closed} ${pl(l.closed, 'fermée', 'fermées')})` : ''}` : ''}${l.polys && l.texts ? ' · ' : ''}${l.texts ? `${l.texts} ${pl(l.texts, 'texte', 'textes')}` : ''}</td>` +
      `<td><select data-li="${i}" data-k="floor">${fopts(l.floor)}</select></td>` +
      `<td><select data-li="${i}" data-k="role">${ROLE_OPTS.map(([v, t]) => `<option value="${v}"${l.role === v ? ' selected' : ''}>${t}</option>`).join('')}</select></td></tr>`).join('');
  const zones = DX.layers.filter((l) => l.floor && l.role.startsWith('zones')).reduce((n, l) => n + l.closed, 0);
  $('dx-sum').textContent = `${DX.floors.length} ${pl(DX.floors.length, 'niveau', 'niveaux')} · ${zones} ${pl(zones, 'zone', 'zones')}`;
}
function dxInput(e) {
  const t = e.target;
  if (t.dataset.fi !== undefined) {
    const f = DX.floors[Number(t.dataset.fi)];
    if (t.dataset.k === 'name') f.name = t.value;
    else f.level = Math.trunc(Number(t.value)) || 0;
    if (t.dataset.k === 'name' && e.type === 'input') return; // keep focus while typing
  }
  if (t.dataset.li !== undefined) DX.layers[Number(t.dataset.li)][t.dataset.k] = t.value;
  if (t.id === 'dx-units') {
    try { dxParse(Number(t.value)); } catch (err) { $('dx-err').textContent = err.message; }
    return;
  }
  dxRender();
}

/** DXF → floors and zones of the map, following the layer table. */
function dxBuild() {
  const d = DX.data;
  const role = new Map(DX.layers.map((l) => [l.name, l]));
  const out = new Map(DX.floors.map((f) => [f.key, { f, outline: [], walls: [], fixtures: [], zones: [], texts: [] }]));
  const clean = (pts, closed) => {
    const p = pts.filter((q, i) => i === 0 || Math.hypot(q[0] - pts[i - 1][0], q[1] - pts[i - 1][1]) > 1e-4);
    if (closed && p.length > 3 && Math.hypot(p[0][0] - p.at(-1)[0], p[0][1] - p.at(-1)[1]) < 1e-4) p.pop();
    return p;
  };
  for (const p of d.polys) {
    const l = role.get(p.layer);
    const o = l && out.get(l.floor);
    if (!o || l.role === 'ignore' || l.role === 'labels') continue;
    const closed = p.closed || InventarDXF.isClosed(p.points);
    const pts = clean(p.points, closed);
    if (l.role === 'walls') o.walls.push(closed ? [...pts, pts[0]] : pts);
    else if (!closed || pts.length < 3) { if (l.role === 'outline') o.walls.push(pts); continue; }
    else if (l.role === 'outline') o.outline.push(pts);
    else if (l.role === 'fixtures') o.fixtures.push(pts);
    else o.zones.push({ points: pts, kind: l.role === 'zones_reserve' ? 'reserve' : 'vente', name: '', h: 0 });
  }
  for (const t of d.texts) {
    const l = role.get(t.layer);
    const o = l && out.get(l.floor);
    if (o && (l.role.startsWith('zones') || l.role === 'labels')) o.texts.push(t);
  }
  // Zone names: the text inside each zone (the smallest zone containing it, the tallest text first).
  for (const o of out.values()) {
    for (const t of [...o.texts].sort((a, b) => b.height - a.height)) {
      const inside = o.zones.filter((z) => inPoly([t.x, t.y], z.points)).sort((a, b) => Math.abs(area2(a.points)) - Math.abs(area2(b.points)));
      if (inside[0] && !inside[0].name) inside[0].name = t.text.slice(0, 100);
    }
  }
  // Levels drawn side by side are put on top of each other; levels drawn in place stay where they are.
  const boxes = [...out.values()].map((o) => ({ o, b: bbox(o.outline.length ? o.outline.flat() : [...o.walls.flat(), ...o.fixtures.flat(), ...o.zones.flatMap((z) => z.points)]) })).filter((x) => x.b);
  const overlap = (a, b) => a.minX < b.maxX && b.minX < a.maxX && a.minY < b.maxY && b.minY < a.maxY;
  const apart = boxes.length > 1 && boxes.some((x, i) => boxes.some((y, j) => i < j && !overlap(x.b, y.b)));
  const all = bbox(boxes.flatMap((x) => [[x.b.minX, x.b.minY], [x.b.maxX, x.b.maxY]])) || { minX: 0, minY: 0 };
  const floors = [], zones = [];
  for (const { o, b } of boxes) {
    const ox = apart ? b.minX : all.minX, oy = apart ? b.minY : all.minY;
    const T = (pts) => pts.map(([x, y]) => [r2(x - ox), r2(y - oy)]);
    const key = newKey('n');
    const outline = o.outline.sort((a, c) => Math.abs(area2(c)) - Math.abs(area2(a)))[0];
    floors.push({ key, id: null, name: o.f.name.trim() || InventarDXF.floorName(o.f.level), level: o.f.level, outline: outline ? T(outline) : null, walls: o.walls.map(T), fixtures: o.fixtures.map(T) });
    for (const z of o.zones) {
      const a = areaFor(z.name);
      zones.push({ key: newKey('z'), floor: key, area_id: a ? a.id : null, name: a ? a.name : z.name, kind: z.kind, points: T(z.points) });
    }
  }
  return { floors, zones, apart };
}
function dxApply() {
  const r = dxBuild();
  if (!r.floors.length) throw new Error('Rien à importer : choisissez un niveau et un rôle pour les calques');
  const replace = $('dx-mode').value === 'replace';
  ZM.undo.push(JSON.stringify(ZM.map));
  if (replace) ZM.map = { floors: r.floors, zones: r.zones };
  else {
    for (const nf of r.floors) {
      const old = ZM.map.floors.find((f) => f.level === nf.level);
      if (old) {
        ZM.map.zones = ZM.map.zones.filter((z) => z.floor !== old.key);
        for (const z of r.zones) if (z.floor === nf.key) z.floor = old.key;
        Object.assign(old, { name: nf.name, outline: nf.outline, walls: nf.walls, fixtures: nf.fixtures });
      } else ZM.map.floors.push(nf);
    }
    ZM.map.zones.push(...r.zones);
  }
  zmCache = new WeakMap();
  ZM.dirty = true;
  ZM.editing = true;
  ZM.focus = null;
  ZM.sel = null;
  const known = r.zones.filter((z) => z.area_id).length;
  const todo = r.zones.filter((z) => !assigned(z)).length;
  ZM.editFloor = (floorsSorted().find((f) => f.level === 0) || floorsSorted()[0]).key;
  zmAutoGap();
  setTool('select');
  zmUi();
  zmFit(true);
  toast(`${r.floors.length} ${pl(r.floors.length, 'niveau importé', 'niveaux importés')} · ${r.zones.length} zones (${known} ${pl(known, 'existante', 'existantes')}` +
    (todo ? `, ${todo} à assigner` : '') + ') · vérifiez puis enregistrez', todo ? '' : 'good');
}

// ---------------------------------------------------------------- wiring
function zmShow() {
  if (!ZM.loaded) zmLoad();
  else { zmUi(); zmRefresh(); }
}
function zmBind() {
  const cv = $('zm-canvas');
  cv.addEventListener('pointerdown', onDown);
  cv.addEventListener('pointermove', onMove);
  cv.addEventListener('pointerup', onUp);
  cv.addEventListener('pointercancel', () => (ZM.drag = null));
  cv.addEventListener('pointerleave', () => { if (!ZM.drag) { ZM.hover = null; hideTip(); ZM.snapPt = null; zmDraw(); } });
  cv.addEventListener('wheel', onWheel, { passive: false });
  cv.addEventListener('dblclick', onDblClick);
  cv.addEventListener('contextmenu', onContext);
  document.addEventListener('keydown', onKey);
  document.addEventListener('keyup', onKey);
  new ResizeObserver(() => zmDraw()).observe($('zm-stage'));
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { hatchCache.key = ''; zmDraw(); });
  $('theme-btn').addEventListener('click', () => { hatchCache.key = ''; zmDraw(); });

  $('zm-floors').addEventListener('click', (e) => { const b = e.target.closest('[data-floor]'); if (b) focusFloor(b.dataset.floor); });
  $('zm-side').addEventListener('click', onSideClick);
  $('zm-prodpanel').addEventListener('click', onSideClick);
  new ResizeObserver(() => zmDraw()).observe($('zm-stage'));
  $('zm-prodpanel').addEventListener('change', (e) => {
    if (e.target.id !== 'zm-psub') return;
    ZM.prod.sub = Number(e.target.value) || null;
    zmSide();
  });
  $('zm-prodpanel').addEventListener('input', (e) => {
    if (e.target.id !== 'zm-pq') return;
    ZM.prod.q = e.target.value;
    $('zm-plist').innerHTML = zmProductRows();
  });
  $('zm-gap').addEventListener('input', (e) => { ZM.gap = Number(e.target.value); zmDraw(); });
  $('zm-filter').addEventListener('click', (e) => {
    const b = e.target.closest('[data-kind]');
    if (!b) return;
    ZM.filter = b.dataset.kind;
    document.querySelectorAll('#zm-filter button').forEach((x) => x.classList.toggle('active', x === b));
    zmDraw();
  });
  $('zm-top').addEventListener('click', () => {
    const top = ZM.cam.pitch > 1.5;
    ZM.goal = { ...ZM.cam, pitch: top ? 0.72 : Math.PI / 2, yaw: top ? -0.55 : 0 };
    zmDraw();
  });
  $('zm-fit').addEventListener('click', () => zmFit(true));
  $('zm-tools').addEventListener('click', (e) => {
    const b = e.target.closest('[data-tool]');
    if (b) setTool(b.dataset.tool);
    if (e.target.closest('#zm-undo')) undo();
  });
  $('zm-tools').innerHTML =
    TOOLS.map(([t, k, label]) => `<button data-tool="${t}" title="${label} (${k})">${toolIcon(t)}<kbd>${k}</kbd></button>`).join('') +
    `<span class="zm-sep"></span><button id="zm-undo" title="Annuler (Ctrl+Z)">${icon('undo')}</button>`;

  $('zm-edit').addEventListener('click', startEdit);
  $('zm-cancel').addEventListener('click', stopEdit);
  $('zm-save').addEventListener('click', () => (ZM.dirty ? saveMap() : stopEdit()));
  $('zm-import').addEventListener('click', () => $('zm-file').click());
  $('zm-file').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) openDxf(f); });
  $('zm-start-draw').addEventListener('click', startEdit);
  $('zm-start-import').addEventListener('click', () => $('zm-file').click());
  $('zm-start-demo').addEventListener('click', async () => {
    try {
      const res = await fetch('/admin/demo/quincaillerie-3-niveaux.dxf');
      if (!res.ok) throw new Error('Plan de démonstration introuvable');
      openDxf(new File([await res.arrayBuffer()], 'quincaillerie-3-niveaux.dxf'));
    } catch (e) { fail(e); }
  });

  const stage = $('zm-stage');
  const AREA_MIME = 'application/x-inventar-area';
  stage.addEventListener('dragover', (e) => {
    e.preventDefault();
    const zone = e.dataTransfer.types.includes(AREA_MIME);
    stage.classList.toggle('drop-on', !zone);
    if (zone && ZM.frame) {
      // highlight the shape under the cursor: dropping there assigns it
      const [x, y] = canvasXY(e);
      const w = worldAt(x, y);
      const hit = w && editPick(x, y, w);
      const z = hit && hit.type === 'zone' ? hit.ref : null;
      if (z !== ZM.hover) { ZM.hover = z; zmDraw(); }
    }
  });
  stage.addEventListener('dragleave', () => { stage.classList.remove('drop-on'); });
  stage.addEventListener('drop', (e) => {
    e.preventDefault();
    stage.classList.remove('drop-on');
    const id = e.dataTransfer.getData(AREA_MIME);
    if (id) { ZM.hover = null; return onZoneDrop(e, Number(id)); }
    const f = e.dataTransfer.files[0];
    if (f && /\.dxf$/i.test(f.name)) openDxf(f);
    else if (f) toast('Déposez un fichier .dxf', 'bad');
  });

  $('zm-side').addEventListener('dragstart', (e) => {
    const row = e.target.closest('[data-area]');
    if (!row) return;
    e.dataTransfer.setData(AREA_MIME, row.dataset.area);
    e.dataTransfer.effectAllowed = 'copy';
  });
  $('zm-side').addEventListener('dragend', () => { ZM.hover = null; zmDraw(); });

  // zone picker
  $('zm-as-q').addEventListener('input', () => { AS.idx = 0; renderAssign(); });
  $('zm-as-q').addEventListener('keydown', (e) => {
    const n = AS.items.length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (n) AS.idx = (AS.idx + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
      renderAssign();
      $('zm-as-list').querySelector('.on')?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') { e.preventDefault(); chooseAssign(AS.idx); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeAssign(); }
  });
  $('zm-as-list').addEventListener('mousedown', (e) => e.preventDefault()); // keep the focus in the search
  $('zm-as-list').addEventListener('click', (e) => { const b = e.target.closest('[data-i]'); if (b) chooseAssign(Number(b.dataset.i)); });
  $('zm-as-close').addEventListener('click', closeAssign);

  $('d-dxf').addEventListener('input', dxInput);
  $('d-dxf').addEventListener('change', dxInput);
  $('f-dxf').addEventListener('submit', async (e) => {
    if (e.submitter?.value !== 'ok') return;
    e.preventDefault();
    try {
      if (ZM.dirty && !(await ask('Les modifications non enregistrées du plan actuel seront remplacées.', 'Importer', 'Importer quand même ?', { danger: false }))) return;
      dxApply();
      $('d-dxf').close();
    } catch (err) { $('dx-err').textContent = err.message; }
  });
  window.addEventListener('beforeunload', (e) => { if (ZM.dirty) e.preventDefault(); });
}
function toolIcon(t) {
  const p = {
    select: '<path d="M5 3l14 8-6 1.5L10 19z"/>',
    rect: '<rect x="4" y="6" width="16" height="12" rx="1"/>',
    poly: '<path d="M4 8l7-4 9 6-3 10H7z"/>',
    fixture: '<rect x="3" y="9" width="18" height="6" rx="1"/><path d="M8 9v6M13 9v6"/>',
    wall: '<path d="M4 20V8h10V4h6"/>',
    outline: '<rect x="3" y="3" width="18" height="18" rx="2" stroke-dasharray="3 3"/>',
  }[t];
  return `<svg viewBox="0 0 24 24">${p}</svg>`;
}

zmBind();
