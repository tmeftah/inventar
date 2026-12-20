import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
await import('../public/admin/dxf.js');
const { parse, decode, guessRole, guessFloor } = globalThis.InventarDXF;

test('demo DXF: three levels, zones named, blocks expanded', () => {
  const text = decode(fs.readFileSync(path.join(root, 'public/admin/demo/quincaillerie-3-niveaux.dxf')));
  const d = parse(text);
  assert.equal(d.units, 6);
  const zoneLayers = d.layers.filter((l) => guessRole(l.name).startsWith('zones'));
  assert.equal(zoneLayers.reduce((n, l) => n + l.closed, 0), 24);
  const floors = new Set(d.layers.map((l) => guessFloor(l.name)?.level).filter((v) => v !== undefined));
  assert.deepEqual([...floors].sort(), [-1, 0, 1]);
  assert.ok(d.texts.some((t) => t.text === 'Entrée & caisses'), 'Windows-1252 accents decoded');
  // Shelving comes from INSERTs of unit blocks: a 10 × 1 m gondola must come out 10 m long.
  const shelf = d.polys.find((p) => p.layer === 'N0_RAYONNAGES' && p.points.length === 4);
  const xs = shelf.points.map((p) => p[0]), ys = shelf.points.map((p) => p[1]);
  const size = [Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)].sort((a, b) => a - b);
  assert.ok(size[1] > 2 && size[0] > 0.5 && size[0] < 1.5, `shelf size ${size}`);
});

test('LWPOLYLINE with bulge, millimetres, MTEXT', () => {
  const dxf = [
    '0', 'SECTION', '2', 'HEADER', '9', '$INSUNITS', '70', '4', '0', 'ENDSEC',
    '0', 'SECTION', '2', 'ENTITIES',
    '0', 'LWPOLYLINE', '8', 'RDC_ZONES', '90', '4', '70', '1',
    '10', '0', '20', '0', '10', '10000', '20', '0', '42', '1', '10', '10000', '20', '10000', '10', '0', '20', '10000',
    '0', 'MTEXT', '8', 'RDC_ZONES', '10', '5000', '20', '5000', '40', '500', '1', '{\\fArial|b1;Caisses\\PNord}',
    '0', 'ENDSEC', '0', 'EOF',
  ].join('\n');
  const d = parse(dxf);
  assert.equal(d.scale, 0.001);
  const p = d.polys[0];
  assert.ok(p.closed);
  assert.ok(p.points.length > 4, 'bulge expanded into an arc');
  // the half circle bulges out to x = 15 m
  assert.ok(Math.abs(Math.max(...p.points.map((q) => q[0])) - 15) < 0.05);
  assert.equal(d.texts[0].text, 'Caisses Nord');
  assert.equal(d.texts[0].x, 5);
});

test('layer name conventions', () => {
  assert.deepEqual(guessFloor('N-1_MURS'), { key: 'N-1', level: -1 });
  assert.deepEqual(guessFloor('RDC_ZONES'), { key: 'RDC', level: 0 });
  assert.equal(guessFloor('ETAGE2 cloisons').level, 2);
  assert.equal(guessFloor('R+1_ZONES').level, 1);
  assert.equal(guessFloor('MURS'), null);
  assert.equal(guessRole('N0_ZONES_RESERVE'), 'zones_reserve');
  assert.equal(guessRole('N0_ZONES_VENTE'), 'zones');
  assert.equal(guessRole('A-WALL'), 'walls');
  assert.equal(guessRole('Rayonnages'), 'fixtures');
  assert.equal(guessRole('N1_CONTOUR'), 'outline');
  assert.equal(guessRole('COTES'), 'ignore');
});
