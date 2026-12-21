import { test } from 'node:test';
import assert from 'node:assert/strict';
import { suggestMapping, zoneKey } from '../server/csv.js';

test('zone names match without case, accents or punctuation differences', () => {
  assert.equal(zoneKey('Outillage à main'), zoneKey('outillage a main'));
  assert.equal(zoneKey('Quincaillerie & visserie'), zoneKey('QUINCAILLERIE  visserie'));
  assert.equal(zoneKey('Entrepôt A – Rayon 1'), 'entrepot a rayon 1');
  assert.notEqual(zoneKey('Rayon 1'), zoneKey('Rayon 11'));
});

test('a zone / location column is recognised in the product file', () => {
  const m = suggestMapping(['Code article', 'Désignation', 'EAN', 'Prix', 'Stock', 'Emplacement']);
  assert.equal(m.zone, 5);
  assert.equal(suggestMapping(['Artikelnummer', 'Bezeichnung', 'Lagerort']).zone, 2);
  assert.equal(suggestMapping(['Code', 'Designation', 'Zone']).zone, 2);
  // no zone column: nothing is taken by mistake
  assert.equal(suggestMapping(['Code article', 'Désignation', 'EAN', 'Prix', 'Unité', 'Stock', 'Fournisseur', 'Famille']).zone, -1);
  assert.equal(suggestMapping(['Code barre', 'Observations', 'Désignation courte', 'Prix de vente TTC']).zone, -1);
});

test('several zones per product, separated by |', async () => {
  const { splitZones, cleanZones } = await import('../server/csv.js');
  assert.deepEqual(splitZones(' Rayon 1 | réserve |Réserve||'), ['Rayon 1', 'réserve']);
  assert.equal(cleanZones(['A', 'a', ' B ']), 'A|B');
  assert.equal(cleanZones(''), '');
});

test('a supplier code column is recognised, and never taken for the product code', () => {
  const m = suggestMapping(['Réf. fournisseur', 'Désignation', 'Code article', 'Fournisseur']);
  assert.equal(m.supplier_code, 0);
  assert.equal(m.code, 2);
  assert.equal(suggestMapping(['Artikelnummer', 'Bezeichnung', 'Lieferantenartikelnummer']).supplier_code, 2);
  assert.equal(suggestMapping(['Code', 'Designation', 'Supplier code']).supplier_code, 2);
  // the supplier's name is not its product reference
  assert.equal(suggestMapping(['Code article', 'Désignation', 'Fournisseur']).supplier_code, -1);
  // "Ref fournisseur" also starts like "ref" (a name of the code): the exact name wins
  const n = suggestMapping(['Ref fournisseur', 'Référence', 'Libellé']);
  assert.deepEqual([n.code, n.supplier_code], [1, 0]);
});
