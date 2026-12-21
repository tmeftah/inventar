// CSV import helpers: encoding + delimiter detection, RFC 4180 parsing,
// header auto-mapping and locale-tolerant number parsing.

/** Decode bytes: UTF-8 (with or without BOM), UTF-16 LE/BE, else Windows-1252 (Excel default). */
export function decodeCsv(buf) {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: buf.subarray(3).toString('utf8'), encoding: 'utf-8' };
  }
  if (buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(buf.subarray(2)), encoding: 'utf-16le' };
  }
  if (buf[0] === 0xfe && buf[1] === 0xff) {
    return { text: new TextDecoder('utf-16be').decode(buf.subarray(2)), encoding: 'utf-16be' };
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), encoding: 'utf-8' };
  } catch {
    return { text: new TextDecoder('windows-1252').decode(buf), encoding: 'windows-1252' };
  }
}

export function detectDelimiter(text) {
  const nl = text.search(/\r?\n/);
  const firstLine = nl === -1 ? text : text.slice(0, nl);
  const candidates = [';', ',', '\t', '|'];
  let best = ',';
  let bestCount = 0;
  for (const d of candidates) {
    // Count only outside of quotes.
    let n = 0;
    let inQ = false;
    for (const ch of firstLine) {
      if (ch === '"') inQ = !inQ;
      else if (ch === d && !inQ) n++;
    }
    if (n > bestCount) {
      best = d;
      bestCount = n;
    }
  }
  return best;
}

/** RFC 4180 parser: quoted fields, escaped quotes, CRLF/LF, newlines inside quotes. */
export function parseCsv(text, delimiter) {
  const rows = [];
  let row = [];
  let field = '';
  let i = 0;
  let inQuotes = false;
  const len = text.length;

  while (i < len) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }
    if (ch === '"' && field === '') {
      inQuotes = true;
      i++;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
      i++;
    } else if (ch === '\n' || ch === '\r') {
      row.push(field);
      field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
      i += ch === '\r' && text[i + 1] === '\n' ? 2 : 1;
    } else {
      field += ch;
      i++;
    }
  }
  row.push(field);
  if (row.length > 1 || row[0] !== '') rows.push(row);
  return rows;
}

// Target fields and the header names we recognise for each (normalised: lowercase, no accents/punctuation).
export const FIELDS = {
  code: ['code', 'productcode', 'itemcode', 'article', 'articlecode', 'artikel', 'artikelnummer', 'artnr', 'artikelnr', 'sku', 'ref', 'reference', 'item', 'itemno', 'itemnumber', 'number', 'nr', 'no', 'id', 'codearticle', 'material', 'materialnummer'],
  designation: ['designation', 'description', 'desc', 'name', 'productname', 'itemname', 'bezeichnung', 'beschreibung', 'libelle', 'label', 'product', 'produit', 'article_name', 'artikelbezeichnung', 'title', 'titel'],
  barcode: ['barcode', 'barcodes', 'ean', 'ean13', 'ean8', 'gtin', 'upc', 'codebarre', 'codebarres', 'codeabarre', 'codeabarres', 'strichcode', 'eancode'],
  // the supplier's reference of the product (not the supplier's name)
  supplier_code: ['codefournisseur', 'codefournisseurs', 'codefrs', 'codearticlefournisseur', 'reffournisseur', 'reffrs', 'reffour', 'referencefournisseur', 'articlefournisseur',
    'suppliercode', 'supplierref', 'supplierreference', 'supplieritemcode', 'supplierpartnumber', 'supplierpartno', 'vendorcode', 'vendorref', 'vendoritemcode', 'vendorpartnumber',
    'lieferantenartikelnummer', 'lieferantenartnr', 'lieferantennr', 'bestellnummer', 'bestellnr'],
  price: ['price', 'prix', 'preis', 'unitprice', 'prixunitaire', 'pu', 'vk', 'vkpreis', 'ek', 'ekpreis', 'cost', 'cout', 'prixachat', 'prixvente', 'einzelpreis'],
  unit: ['unit', 'unite', 'einheit', 'uom', 'me', 'mengeneinheit'],
  stock: ['stock', 'qty', 'quantity', 'quantite', 'menge', 'bestand', 'expected', 'expectedqty', 'theoretical', 'theorique', 'stocktheorique', 'sollbestand', 'onhand'],
  // Zone where the product is kept: matched with the zone names (or zone codes) of Zones.
  zone: ['zone', 'zones', 'emplacement', 'localisation', 'location', 'lieu', 'lieustockage', 'rayon', 'secteur', 'allee', 'aisle', 'area', 'bin', 'casier', 'lagerort', 'lagerplatz', 'standort', 'regal'],
};

/** A product may be kept in several zones: "Rayon 1|Réserve". Trimmed, without duplicates, at most 500 characters. */
export function splitZones(v) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(v) ? v : String(v ?? '').split('|')) {
    // sub-zones: "Réserve/Allée 1" is written "Réserve / Allée 1"
    const z = String(raw).split('/').map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' / ').slice(0, 200);
    const k = zoneKey(z);
    if (z && k && !seen.has(k)) { seen.add(k); out.push(z); }
  }
  return out;
}
export const cleanZones = (v) => splitZones(v).join('|').slice(0, 1000);

/**
 * Key used to match zone names: no case, accents or punctuation differences, levels kept apart by "/"
 * ("Réserve / Allée 1" → "reserve/allee 1").
 */
export function zoneKey(s) {
  return String(s ?? '')
    .split('/')
    .map((p) => p.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim())
    .filter(Boolean)
    .join('/');
}

export function normaliseHeader(h) {
  return String(h)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/** Returns { code: colIndex|-1, designation: ..., ... } */
export function suggestMapping(headers) {
  const norm = headers.map(normaliseHeader);
  const mapping = {};
  const used = new Set();
  const pick = (field, idx) => { mapping[field] = idx; if (idx !== -1) used.add(idx); };
  // exact names first for every field, so a looser match of one field ("ref…" for the code) never
  // takes the column another field names exactly ("Réf. fournisseur")
  for (const [field, names] of Object.entries(FIELDS)) pick(field, norm.findIndex((h, i) => !used.has(i) && names.includes(h)));
  for (const [field, names] of Object.entries(FIELDS)) {
    if (mapping[field] !== -1) continue;
    // Looser: header starts with a known name, e.g. "EAN-Code" or "Prix HT".
    pick(field, norm.findIndex((h, i) => !used.has(i) && h && names.some((n) => n.length >= 3 && h.startsWith(n))));
  }
  return mapping;
}

/** "1.234,56" | "1,234.56" | "12,5" | "€ 3.20" -> number, or null. */
export function parseNumber(value) {
  if (value === null || value === undefined) return null;
  let s = String(value).trim().replace(/[\s '€$£]/g, '').replace(/[A-Za-z]+$/, '');
  if (!s) return null;
  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  if (lastComma !== -1 && lastDot !== -1) {
    if (lastComma > lastDot) s = s.replace(/\./g, '').replace(',', '.');
    else s = s.replace(/,/g, '');
  } else if (lastComma !== -1) {
    s = s.replace(',', '.');
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Normalise one or many barcodes into "a|b|c". Accepts "|" or "," separated lists. */
export function cleanBarcodes(value) {
  return String(value ?? '')
    .split(/[|,]/)
    .map((b) => b.trim())
    .filter(Boolean)
    .join('|');
}

export function readCsvBuffer(buf) {
  const { text, encoding } = decodeCsv(buf);
  const delimiter = detectDelimiter(text);
  const rows = parseCsv(text, delimiter);
  const headers = (rows.shift() || []).map((h) => h.trim());
  return { encoding, delimiter, headers, rows };
}

/** Warnings worth showing before import (Excel mangling barcodes is the classic one). */
export function inspectRows(rows, mapping) {
  const warnings = [];
  if (mapping.code === -1) warnings.push('Aucune colonne n\'est associée au champ « code » (obligatoire).');
  if (mapping.barcode !== -1) {
    const sci = rows.filter((r) => /^\d+(?:[.,]\d+)?E\+\d+$/i.test((r[mapping.barcode] || '').trim())).length;
    if (sci) {
      warnings.push(
        `${sci} code(s)-barres en notation scientifique (par ex. 4.00638E+12) : Excel les a convertis en nombres. ` +
          'Mettez la colonne des codes-barres au format Texte dans Excel et exportez à nouveau.'
      );
    }
  }
  if (mapping.code !== -1) {
    const seen = new Set();
    let dup = 0;
    let empty = 0;
    for (const r of rows) {
      const c = (r[mapping.code] || '').trim();
      if (!c) empty++;
      else if (seen.has(c)) dup++;
      else seen.add(c);
    }
    if (empty) warnings.push(`${empty} ligne(s) sans code seront ignorée(s).`);
    if (dup) warnings.push(`${dup} ligne(s) répètent un code déjà présent dans le fichier ; la dernière l\'emporte.`);
  }
  return warnings;
}
