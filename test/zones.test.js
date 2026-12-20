import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// a throwaway database: never the one in data/
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'inventar-zones-'));
const { db } = await import('../server/db.js');
const { cleanZoneName, ensureAreas, areaIndex, treeSort, movedName } = await import('../server/zones.js');
const { zoneKey } = await import('../server/csv.js');

test('zone names: "/" makes levels, spaces normalised', () => {
  assert.equal(cleanZoneName(' Réserve/Allée 1 /  Étagère  B/ '), 'Réserve / Allée 1 / Étagère B');
  assert.equal(zoneKey('Réserve / Allée 1'), 'reserve/allee 1');
  assert.notEqual(zoneKey('Réserve / Allée 1'), zoneKey('Réserve Allée 1'));
  assert.equal(zoneKey('Racks A - palettes'), 'racks a palettes'); // a dash is not a level
});

test('creating a sub-zone creates its parents, spelled like the existing ones', () => {
  db.transaction(() => ensureAreas(['Réserve', 'Magasin']))();
  const r = db.transaction(() => ensureAreas(['réserve/allée 1/Étagère A', 'Réserve / Allée 1']))();
  assert.deepEqual(r.created, ['Réserve / allée 1', 'Réserve / allée 1 / Étagère A']);
  assert.deepEqual(r.skipped, ['Réserve / allée 1']);
  assert.equal(r.ids[0] !== r.ids[1], true);
});

test('tree: parents, sub-zones, nearest parent for a missing level, order', () => {
  db.transaction(() => ensureAreas(['Réserve / allée 1 / Étagère B']))();
  const idx = areaIndex();
  const id = (n) => idx.areas.find((a) => a.name === n).id;
  assert.equal(idx.parent.get(id('Réserve / allée 1')).name, 'Réserve');
  assert.equal(idx.subtree(id('Réserve')).length, 4);
  assert.equal(idx.resolve('RESERVE / Allee 1 / Etagere A').name, 'Réserve / allée 1 / Étagère A');
  assert.equal(idx.resolve('Réserve / Allée 9 / X').name, 'Réserve'); // not created yet: shown in its parent
  assert.equal(idx.resolve('Ailleurs'), null);
  assert.deepEqual(treeSort(idx.areas).map((a) => a.name), [
    'Réserve', 'Réserve / allée 1', 'Réserve / allée 1 / Étagère A', 'Réserve / allée 1 / Étagère B', 'Magasin',
  ]);
});

test('renaming a parent moves its sub-zones', () => {
  const k = zoneKey('Réserve');
  assert.equal(movedName('Réserve / allée 1 / Étagère A', k, 'Réserve RDC'), 'Réserve RDC / allée 1 / Étagère A');
  assert.equal(movedName('Réserve', k, 'Réserve RDC'), 'Réserve RDC');
  assert.equal(movedName('Réserves', k, 'X'), null);
  assert.equal(movedName('Magasin', k, 'X'), null);
});
