// Writes a demo DXF of a hardware store on three levels, for the zone map:
//   N-1  Sous-sol        storage only (racks, timber, hazardous goods, returns)
//   N0   Rez-de-chaussée sales floor at the front, storage and loading dock at the back
//   N1   Étage 1         sales floor, mezzanine stock and a back store room
// Plain DXF R12 (AC1009), metres. The levels are drawn side by side, 75 m apart, as architects do;
// the import puts them back on top of each other.
// Layer names follow the convention the import recognises: <level>_<role>, e.g. N0_ZONES_VENTE.
//
//   node scripts/demo-dxf.js [output.dxf]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = process.argv[2] || path.join(root, 'public', 'admin', 'demo', 'quincaillerie-3-niveaux.dxf');

const W = 60; // building width (x), metres
const D = 40; // building depth (y); the street and the entrance are at y = 0
const GAP = 75; // offset between levels in the drawing
const CORE = [[52, 22], [60, 22], [60, 30], [52, 30]]; // stairs + goods lift, same place on every level

const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];

// ------------------------------------------------------------------ levels
// zones: [name, polygon, kind]; fixtures: [block, x, y, length, depth, rotation]; walls: open polylines
const levels = [
  {
    key: 'N-1',
    title: 'NIVEAU -1 - SOUS-SOL (RESERVE)',
    zones: [
      ['Stock bois & panneaux', rect(0, 0, 24, 18), 'reserve'],
      ['Racks A - palettes', rect(24, 0, 48, 18), 'reserve'],
      ['Produits dangereux', rect(48, 0, 60, 10), 'reserve'],
      ['Stock peinture', rect(48, 10, 60, 22), 'reserve'],
      ['Racks B - petites pièces', rect(0, 18, 30, 40), 'reserve'],
      ['Retours & SAV', [[30, 18], [48, 18], [48, 22], [52, 22], [52, 40], [30, 40]], 'reserve'],
    ],
    walls: [
      [[48, 0], [48, 10], [60, 10]], // fire-rated room for hazardous goods
      [[48, 13], [48, 18], [24, 18]],
      [[18, 18], [0, 18]],
      [[30, 24], [30, 40]],
      [[52, 30], [52, 40]],
    ],
    fixtures: [
      ...rows('RACK', 2, 2, 22, 16, 'x', 1.1, 3.0, 18), // timber cantilever racks
      ...rows('RACK', 26, 2, 46, 16, 'x', 1.1, 3.2, 20),
      ...rows('RACK', 2, 20.5, 28, 38, 'y', 1.0, 2.6, 15),
      ...rows('RACK', 50, 1.5, 58.5, 8.5, 'x', 0.8, 2.2, 6),
      ...rows('RACK', 50, 12, 58.5, 20.5, 'x', 0.8, 2.2, 6),
      ...rows('GONDOLE', 33, 25, 49, 38, 'x', 1.2, 3.0, 12),
    ],
    texts: [['Escalier / monte-charge', 56, 26], ['Local technique', 56, 35]],
  },
  {
    key: 'N0',
    title: 'NIVEAU 0 - REZ-DE-CHAUSSEE (VENTE + QUAI)',
    zones: [
      ['Entrée & caisses', rect(0, 0, 60, 6), 'vente'],
      ['Outillage à main', rect(0, 6, 15, 18), 'vente'],
      ['Outillage électrique', rect(15, 6, 30, 18), 'vente'],
      ['Quincaillerie & visserie', rect(30, 6, 45, 18), 'vente'],
      ['Électricité', rect(45, 6, 60, 18), 'vente'],
      ['Plomberie', rect(0, 18, 20, 30), 'vente'],
      ['Peinture & droguerie', rect(20, 18, 38, 30), 'vente'],
      ['Serrurerie & sécurité', [[38, 18], [60, 18], [60, 22], [52, 22], [52, 30], [38, 30]], 'vente'],
      ['Réserve RDC', rect(0, 30, 36, 40), 'reserve'],
      ['Quai de réception', rect(36, 30, 60, 40), 'reserve'],
    ],
    walls: [
      [[0, 30], [16, 30]], // sales floor / storage, with two doors
      [[20, 30], [44, 30]],
      [[48, 30], [52, 30]],
      [[36, 30], [36, 34]],
      [[36, 37], [36, 40]],
      [[7, 0.6], [7, 2.2]], // entrance airlock
      [[53, 0.6], [53, 2.2]],
    ],
    fixtures: [
      ...[16, 20, 24, 28, 32, 36, 40].map((x) => ['CAISSE', x, 3, 1, 1, 90]), // checkouts
      ...rows('GONDOLE', 1.5, 8, 13.5, 16.5, 'y', 1.0, 2.6, 10),
      ...rows('GONDOLE', 16.5, 8, 28.5, 16.5, 'y', 1.0, 2.6, 10),
      ...rows('GONDOLE', 31.5, 8, 43.5, 16.5, 'y', 1.0, 2.4, 10),
      ...rows('GONDOLE', 46.5, 8, 58.5, 16.5, 'y', 1.0, 2.6, 10),
      ...rows('GONDOLE', 1.5, 20, 18.5, 28, 'x', 1.0, 2.6, 15),
      ...rows('GONDOLE', 21.5, 20, 36.5, 28, 'x', 1.0, 2.6, 13),
      ...rows('GONDOLE', 39.5, 23.5, 50.5, 28.5, 'x', 1.0, 2.6, 10),
      ...rows('RACK', 2, 32, 34, 38.5, 'x', 1.1, 3.2, 30),
      ['RACK', 39, 38.6, 8, 1.1, 0], // pallet rack along the dock wall
    ],
    texts: [['Escalier / monte-charge', 56, 26], ['Entrée', 30, -2]],
    // Exterior wall with the shop entrance (front) and two dock doors (back)
    shell: [
      [[24, 0], [0, 0], [0, 40], [40, 40]],
      [[44, 40], [48, 40]],
      [[52, 40], [60, 40], [60, 0], [36, 0]],
    ],
  },
  {
    key: 'N1',
    title: 'NIVEAU 1 - ETAGE (VENTE + MEZZANINE)',
    zones: [
      ['Jardin & extérieur', rect(0, 0, 24, 20), 'vente'],
      ['Sanitaire & salle de bain', rect(24, 0, 44, 20), 'vente'],
      ['Luminaires', [[44, 0], [60, 0], [60, 22], [52, 22], [52, 14], [44, 14]], 'vente'],
      ['Rangement & étagères', rect(0, 20, 22, 32), 'vente'],
      ['Menuiserie', rect(22, 20, 44, 32), 'vente'],
      ['Décoration', rect(44, 14, 52, 30), 'vente'],
      ['Mezzanine stock', rect(0, 32, 44, 40), 'reserve'],
      ['Réserve étage', rect(44, 30, 60, 40), 'reserve'],
    ],
    walls: [
      [[0, 32], [18, 32]],
      [[22, 32], [44, 32], [44, 30], [48, 30]],
      [[51, 30], [52, 30]],
      [[44, 32], [44, 40]],
    ],
    fixtures: [
      ...rows('GONDOLE', 2, 2.5, 22, 18, 'x', 1.4, 3.2, 18),
      ...rows('GONDOLE', 26, 2.5, 42, 18, 'y', 1.0, 3.0, 14),
      ...rows('GONDOLE', 45.5, 2, 58.5, 12, 'x', 1.0, 2.6, 12),
      ...rows('GONDOLE', 2, 22, 20, 30, 'x', 1.0, 2.6, 16),
      ...rows('GONDOLE', 24, 22, 42, 30, 'x', 1.2, 2.8, 16),
      ...rows('GONDOLE', 45.5, 16, 50.5, 28.5, 'y', 0.9, 2.4, 11),
      ...rows('RACK', 2, 33.5, 42, 38.5, 'x', 1.1, 2.9, 38),
      ...rows('RACK', 46, 32, 58.5, 38.5, 'x', 1.1, 2.8, 12),
    ],
    texts: [['Escalier / monte-charge', 56, 26]],
  },
];

/**
 * Parallel shelving rows inside [x0, x1] × [y0, y1]: runs along `axis` ('x' = rows parallel to the x axis),
 * `depth` deep, one every `pitch` metres, each `len` long (centred).
 */
function rows(block, x0, y0, x1, y1, axis, depth, pitch, len) {
  const res = [];
  if (axis === 'x') {
    const L = Math.min(len, x1 - x0);
    const xs = x0 + (x1 - x0 - L) / 2;
    for (let y = y0; y + depth <= y1 + 1e-9; y += pitch) res.push([block, xs, y, L, depth, 0]);
  } else {
    const L = Math.min(len, y1 - y0);
    const ys = y0 + (y1 - y0 - L) / 2;
    // rotated 90°: the block's length runs along +y, its depth along −x, so insert at x + depth
    for (let x = x0; x + depth <= x1 + 1e-9; x += pitch) res.push([block, x + depth, ys, L, depth, 90]);
  }
  return res;
}

// ------------------------------------------------------------------ DXF writer
const lines = [];
const g = (code, value) => lines.push(String(code), typeof value === 'number' ? fmt(value) : String(value));
const fmt = (n) => (Number.isInteger(n) ? n.toFixed(1) : String(Math.round(n * 10000) / 10000));

const LAYERS = [
  ['0', 7],
  ['TITRES', 7],
  ['TEXTES', 8],
];
for (const l of levels) {
  LAYERS.push([`${l.key}_CONTOUR`, 7], [`${l.key}_MURS`, 250], [`${l.key}_RAYONNAGES`, 9]);
  if (l.zones.some((z) => z[2] === 'vente')) LAYERS.push([`${l.key}_ZONES_VENTE`, 5]);
  if (l.zones.some((z) => z[2] === 'reserve')) LAYERS.push([`${l.key}_ZONES_RESERVE`, 30]);
}

function polyline(layer, pts, closed) {
  g(0, 'POLYLINE'); g(8, layer); g(66, 1); g(10, 0); g(20, 0); g(30, 0); g(70, closed ? 1 : 0);
  for (const [x, y] of pts) { g(0, 'VERTEX'); g(8, layer); g(10, x); g(20, y); g(30, 0); }
  g(0, 'SEQEND'); g(8, layer);
}
function text(layer, s, x, y, h) {
  g(0, 'TEXT'); g(8, layer); g(10, x); g(20, y); g(30, 0); g(40, h); g(1, s); g(72, 4); g(11, x); g(21, y); g(31, 0);
}
function insert(layer, block, x, y, sx, sy, rot) {
  g(0, 'INSERT'); g(8, layer); g(2, block); g(10, x); g(20, y); g(30, 0); g(41, sx); g(42, sy); g(50, rot);
}

// Header: R12, metres
g(0, 'SECTION'); g(2, 'HEADER');
g(9, '$ACADVER'); g(1, 'AC1009');
g(9, '$DWGCODEPAGE'); g(3, 'ANSI_1252');
g(9, '$INSUNITS'); g(70, 6);
g(9, '$EXTMIN'); g(10, -5); g(20, -10); g(30, 0);
g(9, '$EXTMAX'); g(10, 2 * GAP + W + 5); g(20, D + 5); g(30, 0);
g(9, '$LIMMIN'); g(10, -5); g(20, -10);
g(9, '$LIMMAX'); g(10, 2 * GAP + W + 5); g(20, D + 5);
g(0, 'ENDSEC');

g(0, 'SECTION'); g(2, 'TABLES');
g(0, 'TABLE'); g(2, 'LTYPE'); g(70, 1);
g(0, 'LTYPE'); g(2, 'CONTINUOUS'); g(70, 0); g(3, 'Solid line'); g(72, 65); g(73, 0); g(40, 0);
g(0, 'ENDTAB');
g(0, 'TABLE'); g(2, 'LAYER'); g(70, LAYERS.length);
for (const [name, color] of LAYERS) { g(0, 'LAYER'); g(2, name); g(70, 0); g(62, color); g(6, 'CONTINUOUS'); }
g(0, 'ENDTAB');
g(0, 'TABLE'); g(2, 'STYLE'); g(70, 1);
g(0, 'STYLE'); g(2, 'STANDARD'); g(70, 0); g(40, 0); g(41, 1); g(50, 0); g(71, 0); g(42, 1); g(3, 'txt'); g(4, '');
g(0, 'ENDTAB');
g(0, 'ENDSEC');

// Blocks: unit-sized shelving (scaled at insertion) and a real-size checkout counter.
g(0, 'SECTION'); g(2, 'BLOCKS');
for (const [name, pts] of [
  ['GONDOLE', rect(0, 0, 1, 1)],
  ['RACK', rect(0, 0, 1, 1)],
  ['CAISSE', rect(0, 0, 2.4, 1)],
]) {
  g(0, 'BLOCK'); g(8, '0'); g(2, name); g(70, 0); g(10, 0); g(20, 0); g(30, 0); g(3, name);
  polyline('0', pts, true);
  g(0, 'ENDBLK'); g(8, '0');
}
g(0, 'ENDSEC');

g(0, 'SECTION'); g(2, 'ENTITIES');
levels.forEach((l, i) => {
  const ox = i * GAP;
  const T = (pts) => pts.map(([x, y]) => [x + ox, y]);
  text('TITRES', l.title, ox + W / 2, -6, 1.6);
  polyline(`${l.key}_CONTOUR`, T(rect(0, 0, W, D)), true);
  for (const w of l.shell || [[[0, 0], [W, 0], [W, D], [0, D], [0, 0]]]) polyline(`${l.key}_MURS`, T(w), false);
  polyline(`${l.key}_MURS`, T(CORE), true);
  for (const w of l.walls) polyline(`${l.key}_MURS`, T(w), false);
  for (const [name, pts, kind] of l.zones) {
    const layer = `${l.key}_ZONES_${kind === 'reserve' ? 'RESERVE' : 'VENTE'}`;
    polyline(layer, T(pts), true);
    // label at the centre of the largest rectangle of the zone (bounding box centre works for these shapes)
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    let cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2;
    if (pts.length > 4) [cx, cy] = [pts[0][0] + 4, pts[0][1] + 2]; // L-shapes: near their first corner
    text(layer, name, cx + ox, cy, 0.8);
  }
  for (const [block, x, y, len, depth, rot] of l.fixtures) {
    const sx = block === 'CAISSE' ? 1 : len, sy = block === 'CAISSE' ? 1 : depth;
    insert(`${l.key}_RAYONNAGES`, block, x + ox, y, sx, sy, rot);
  }
  for (const [s, x, y] of l.texts) text('TEXTES', s, x + ox, y, 0.6);
});
g(0, 'ENDSEC');
g(0, 'EOF');

fs.mkdirSync(path.dirname(out), { recursive: true });
// R12 text is Windows-1252: every character used here is in Latin-1, which matches it.
fs.writeFileSync(out, Buffer.from(lines.join('\r\n') + '\r\n', 'latin1'));
const zones = levels.reduce((n, l) => n + l.zones.length, 0);
console.log(`${path.relative(process.cwd(), out)}: ${levels.length} levels, ${zones} zones`);
