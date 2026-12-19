// Printable A4 barcode labels from a product CSV (same format/auto-detection as the admin import).
//
//   node scripts/barcode-sheet.js samples/products-sample.csv samples/barcodes.html
//
// - Valid EAN-13 / EAN-8 barcodes are drawn as EAN; anything else as Code 128.
// - Products with several barcodes ("a|b") get one label per barcode.
// - Products without barcode get a Code 128 label of their article code (the app finds products by code too).
// The output is a single self-contained HTML file (inline SVG): open it in a browser and print at 100 % scale.

import fs from 'node:fs';
import path from 'node:path';
import { readCsvBuffer, suggestMapping } from '../server/csv.js';

const [input, output = 'barcodes.html'] = process.argv.slice(2);
if (!input) {
  console.error('Utilisation : node scripts/barcode-sheet.js <articles.csv> [sortie.html]');
  process.exit(1);
}

// ------------------------------------------------------------------ EAN
const EAN_L = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
const EAN_G = EAN_L.map((c) => [...c].map((b) => (b === '1' ? '0' : '1')).reverse().join(''));
const EAN_R = EAN_L.map((c) => [...c].map((b) => (b === '1' ? '0' : '1')).join(''));
const EAN_PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];

function eanCheckOk(code) {
  const d = [...code].map(Number);
  const check = d.pop();
  const sum = d.reverse().reduce((s, n, i) => s + n * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check;
}

/** Returns modules as [{ bit: '0'|'1', guard: bool }] for EAN-13 or EAN-8. */
function eanModules(code) {
  const out = [];
  const push = (bits, guard = false) => { for (const b of bits) out.push({ bit: b, guard }); };
  if (code.length === 13) {
    const parity = EAN_PARITY[Number(code[0])];
    push('101', true);
    for (let i = 1; i <= 6; i++) push((parity[i - 1] === 'L' ? EAN_L : EAN_G)[Number(code[i])]);
    push('01010', true);
    for (let i = 7; i <= 12; i++) push(EAN_R[Number(code[i])]);
    push('101', true);
  } else {
    push('101', true);
    for (let i = 0; i < 4; i++) push(EAN_L[Number(code[i])]);
    push('01010', true);
    for (let i = 4; i < 8; i++) push(EAN_R[Number(code[i])]);
    push('101', true);
  }
  return out;
}

// -------------------------------------------------------------- Code 128
// Bar/space widths for values 0..106 (106 = stop).
const C128 = ('212222 222122 222221 121223 121322 131222 122213 122312 132212 221213 221312 231212 112232 122132 122231 ' +
  '113222 123122 123221 223211 221132 221231 213212 223112 312131 311222 321122 321221 312212 322112 322211 212123 ' +
  '212321 232121 111323 131123 131321 112313 132113 132311 211313 231113 231311 112133 112331 132131 113123 113321 ' +
  '133121 313121 211331 231131 213113 213311 213131 311123 311321 331121 312113 312311 332111 314111 221411 431111 ' +
  '111224 111422 121124 121421 141122 141221 112214 112412 122114 122411 142112 142211 241211 221114 413111 241112 ' +
  '134111 111242 121142 121241 114212 124112 124211 411212 421112 421211 212141 214121 412121 111143 111341 131141 ' +
  '114113 114311 411113 411311 113141 114131 311141 411131 211412 211214 211232 2331112').split(' ');

/** Code 128 subset B (printable ASCII). Returns a bit string. */
function code128Bits(text) {
  const values = [104];
  for (const ch of text) {
    const c = ch.charCodeAt(0);
    if (c < 32 || c > 126) throw new Error(`Caractère non pris en charge en Code 128B : ${ch}`);
    values.push(c - 32);
  }
  values.push(values.reduce((s, v, i) => s + v * (i === 0 ? 1 : i), 0) % 103, 106);
  let bits = '';
  for (const v of values) {
    [...C128[v]].forEach((w, i) => (bits += (i % 2 === 0 ? '1' : '0').repeat(Number(w))));
  }
  return bits;
}

// ------------------------------------------------------------------- SVG
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const MAX_MM = 62; // printable width of one label

function barsToRects(bits, heightOf, x0 = 0) {
  let rects = '';
  let i = 0;
  while (i < bits.length) {
    if (bits[i].bit !== '1') { i++; continue; }
    let j = i;
    while (j < bits.length && bits[j].bit === '1' && bits[j].guard === bits[i].guard) j++;
    rects += `<rect x="${x0 + i}" y="0" width="${j - i}" height="${heightOf(bits[i])}"/>`;
    i = j;
  }
  return rects;
}

function eanSvg(code) {
  const mods = eanModules(code);
  const quietL = code.length === 13 ? 11 : 7;
  const quietR = 7;
  const W = quietL + mods.length + quietR;
  const H = 60; // bar height in modules
  const font = 9;
  let text = '';
  if (code.length === 13) {
    text += `<text x="${quietL - 2}" y="${H + font}" text-anchor="end">${code[0]}</text>`;
    text += `<text x="${quietL + 3 + 21}" y="${H + font}" text-anchor="middle" textLength="38">${code.slice(1, 7)}</text>`;
    text += `<text x="${quietL + 50 + 21}" y="${H + font}" text-anchor="middle" textLength="38">${code.slice(7)}</text>`;
  } else {
    text += `<text x="${quietL + 3 + 14}" y="${H + font}" text-anchor="middle" textLength="25">${code.slice(0, 4)}</text>`;
    text += `<text x="${quietL + 36 + 14}" y="${H + font}" text-anchor="middle" textLength="25">${code.slice(4)}</text>`;
  }
  const rects = barsToRects(mods, (m) => (m.guard ? H + 5 : H), quietL);
  const mm = Math.min(MAX_MM, W * 0.4); // 0.4 mm per module ≈ 120 % EAN size: easy for phone cameras
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H + font + 2}" width="${mm}mm" shape-rendering="crispEdges">` +
    `<rect width="100%" height="100%" fill="#fff"/><g fill="#000">${rects}</g>` +
    `<g font-family="monospace" font-size="${font}" fill="#000" shape-rendering="auto">${text}</g></svg>`;
}

function code128Svg(text) {
  const bits = [...code128Bits(text)].map((bit) => ({ bit, guard: false }));
  const quiet = 10;
  const W = quiet * 2 + bits.length;
  const H = 50;
  const font = 9;
  const mm = Math.min(MAX_MM, W * 0.33);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H + font + 3}" width="${mm}mm" shape-rendering="crispEdges">` +
    `<rect width="100%" height="100%" fill="#fff"/><g fill="#000">${barsToRects(bits, () => H, quiet)}</g>` +
    `<text x="${W / 2}" y="${H + font + 1}" text-anchor="middle" font-family="monospace" font-size="${font}" shape-rendering="auto">${esc(text)}</text></svg>`;
}

function barcodeSvg(value) {
  if (/^\d{13}$/.test(value) && eanCheckOk(value)) return { svg: eanSvg(value), type: 'EAN-13' };
  if (/^\d{8}$/.test(value) && eanCheckOk(value)) return { svg: eanSvg(value), type: 'EAN-8' };
  return { svg: code128Svg(value), type: 'Code 128' };
}

// ------------------------------------------------------------------ build
const { headers, rows } = readCsvBuffer(fs.readFileSync(input));
const map = suggestMapping(headers);
if (map.code === -1) {
  console.error('Colonne du code article introuvable parmi', headers);
  process.exit(1);
}
const val = (r, f) => (map[f] === -1 ? '' : (r[map[f]] || '').trim());

const labels = [];
for (const r of rows) {
  const code = val(r, 'code');
  if (!code) continue;
  const barcodes = val(r, 'barcode').split(/[|,]/).map((b) => b.trim()).filter(Boolean);
  const base = { code, designation: val(r, 'designation'), unit: val(r, 'unit') };
  if (!barcodes.length) labels.push({ ...base, value: code, note: 'sans EAN – code article' });
  barcodes.forEach((b, i) => labels.push({ ...base, value: b, note: barcodes.length > 1 ? `code-barres ${i + 1} sur ${barcodes.length}` : '' }));
}

const cards = labels
  .map((l) => {
    const { svg, type } = barcodeSvg(l.value);
    return `<div class="label"><div class="name">${esc(l.designation || l.code)}</div>` +
      `<div class="meta"><b>${esc(l.code)}</b>${l.unit ? ' · ' + esc(l.unit) : ''}<span>${type}${l.note ? ' · ' + esc(l.note) : ''}</span></div>` +
      `<div class="bc">${svg}</div></div>`;
  })
  .join('\n');

const html = `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="utf-8">
<title>Étiquettes code-barres – ${esc(path.basename(input))}</title>
<style>
  @page { size: A4; margin: 8mm; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 11px/1.25 system-ui, Arial, sans-serif; color: #000; background: #e9edf2; }
  .intro { max-width: 194mm; margin: 12px auto; background: #fff; padding: 12px 16px; border-radius: 8px; }
  .intro h1 { font-size: 18px; margin: 0 0 6px; }
  .intro button { font: inherit; font-weight: 700; padding: 8px 16px; border: 0; border-radius: 6px; background: #1f4e79; color: #fff; cursor: pointer; }
  .sheet { width: 194mm; margin: 0 auto 24px; background: #fff; display: grid; grid-template-columns: repeat(3, 1fr); }
  .label { height: 34mm; padding: 2.5mm 3mm; border: 0.2mm dashed #bbb; display: flex; flex-direction: column; break-inside: avoid; overflow: hidden; }
  .name { font-weight: 700; font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .meta { font-size: 9.5px; color: #333; display: flex; gap: 4px; justify-content: space-between; white-space: nowrap; }
  .meta span { color: #777; overflow: hidden; text-overflow: ellipsis; }
  .bc { flex: 1; display: flex; align-items: center; justify-content: center; }
  .bc svg { max-width: 100%; height: auto; max-height: 21mm; }
  @media print {
    body { background: #fff; }
    .intro { display: none; }
    .sheet { margin: 0; width: auto; }
  }
</style>
</head>
<body>
<div class="intro">
  <h1>Étiquettes code-barres (${labels.length} étiquettes, ${rows.length} articles)</h1>
  <p>Source : <code>${esc(path.basename(input))}</code>. Imprimez en A4 à l'<b>échelle 100 %</b> (sans « ajuster à la page »), ou scannez directement à l'écran.
  Les articles sans EAN portent un Code 128 de leur code article ; l'application les retrouve aussi.</p>
  <button onclick="window.print()">Imprimer</button>
</div>
<div class="sheet">
${cards}
</div>
</body>
</html>
`;

fs.writeFileSync(output, html);
console.log(`${labels.length} étiquettes pour ${rows.length} articles -> ${output}`);
