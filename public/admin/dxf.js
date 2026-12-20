/* Minimal DXF reader (ASCII DXF, R12 to 2018) for the zone map. No dependency.
   Reads the geometry a floor plan needs: LWPOLYLINE, POLYLINE/VERTEX, LINE, CIRCLE, ARC, TEXT, MTEXT,
   and INSERT (blocks, expanded with their scale, rotation and nesting). Arcs and bulges become short segments.
   Coordinates come out in metres, from $INSUNITS (or guessed from the drawing size when unitless).
   Loaded as a classic script in the admin (window.InventarDXF) and importable from Node for tests. */
(function (root) {
  'use strict';

  // $INSUNITS → metres
  const UNIT_M = { 1: 0.0254, 2: 0.3048, 4: 0.001, 5: 0.01, 6: 1, 14: 0.1 };
  const UNIT_NAME = { 1: 'pouces', 2: 'pieds', 4: 'mm', 5: 'cm', 6: 'm', 14: 'dm' };

  /** Text of a DXF file from its bytes: UTF-8 when valid (R2007+), else Windows-1252 (older files). */
  function decode(bytes) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { /* not UTF-8 */ }
    return new TextDecoder('windows-1252').decode(bytes);
  }

  /** Group code / value pairs. */
  function pairs(text) {
    if (text.startsWith('AutoCAD Binary DXF')) throw new Error('DXF binaire non pris en charge : enregistrez le fichier en DXF ASCII');
    const lines = text.split(/\r\n|\r|\n/);
    const out = [];
    for (let i = 0; i + 1 < lines.length; i += 2) {
      const code = parseInt(lines[i].trim(), 10);
      if (Number.isNaN(code)) throw new Error(`Fichier DXF illisible (ligne ${i + 1})`);
      out.push([code, lines[i + 1]]);
    }
    return out;
  }

  /** "\U+00E9" escapes and MTEXT formatting codes → plain text. */
  function cleanText(s, mtext) {
    s = String(s).replace(/\\U\+([0-9a-fA-F]{4})/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
    s = s.replace(/%%[cC]/g, 'Ø').replace(/%%[dD]/g, '°').replace(/%%[pP]/g, '±').replace(/%%[uUoO]/g, '');
    if (mtext) {
      s = s
        .replace(/\\[Pp]/g, ' ')
        .replace(/\\[~]/g, ' ')
        .replace(/\\[ACFHQTWfch][^;\\{}]*;/g, '')
        .replace(/\\S([^;]*)[\^#/]([^;]*);/g, '$1/$2')
        .replace(/\\[LlOoKkNX]/g, '')
        .replace(/\\([\\{}])/g, '$1')
        .replace(/[{}]/g, '');
    }
    return s.replace(/\s+/g, ' ').trim();
  }

  // ---------------------------------------------------------------- geometry helpers
  /** Points of the arc that a polyline bulge describes between a and b (b excluded). */
  function bulgePoints(a, b, bulge) {
    const out = [a];
    if (!bulge) return out;
    const theta = 4 * Math.atan(bulge); // included angle, signed
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const chord = Math.hypot(dx, dy);
    if (chord < 1e-9) return out;
    const r = chord / (2 * Math.sin(theta / 2));
    // Centre: from the chord midpoint, along the normal.
    const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
    const h = r * Math.cos(theta / 2);
    const cx = mx - (dy / chord) * h, cy = my + (dx / chord) * h;
    const a0 = Math.atan2(a[1] - cy, a[0] - cx);
    const n = Math.max(2, Math.ceil(Math.abs(theta) / (Math.PI / 16)));
    for (let i = 1; i < n; i++) {
      const t = a0 + (theta * i) / n;
      out.push([cx + Math.abs(r) * Math.cos(t), cy + Math.abs(r) * Math.sin(t)]);
    }
    return out;
  }
  function arcPoints(cx, cy, r, a0, a1) {
    // DXF angles are degrees, counter-clockwise from a0 to a1.
    let sweep = a1 - a0;
    while (sweep <= 0) sweep += 360;
    const n = Math.max(4, Math.ceil(sweep / 11.25));
    const out = [];
    for (let i = 0; i <= n; i++) {
      const t = ((a0 + (sweep * i) / n) * Math.PI) / 180;
      out.push([cx + r * Math.cos(t), cy + r * Math.sin(t)]);
    }
    return out;
  }

  // 2D affine transform [a, b, c, d, e, f]: x' = a x + c y + e, y' = b x + d y + f
  const ID = [1, 0, 0, 1, 0, 0];
  const mul = (m, n) => [
    m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
  ];
  const apply = (m, p) => [m[0] * p[0] + m[2] * p[1] + m[4], m[1] * p[0] + m[3] * p[1] + m[5]];
  // Entities with extrusion (0, 0, -1) are mirrored: their OCS x axis points to world -x.
  const ocs = (e, p) => (e.nz < 0 ? [-p[0], p[1]] : p);

  // ---------------------------------------------------------------- reader
  /**
   * Parse DXF text. Returns { units, unitName, scale, layers: [{ name, color, polys, texts }], polys, texts, bbox }
   * polys: { layer, points: [[x, y]], closed }, texts: { layer, x, y, text, height }, in metres.
   */
  function parse(text, opts = {}) {
    const P = pairs(text);
    let i = 0;
    const header = {};
    const layerColor = new Map();
    const blocks = new Map(); // name → { base: [x, y], ents: [] }
    let entities = [];

    // Read the entities that follow, up to one of the stop words (ENDSEC / ENDBLK).
    function readEntities(stop) {
      const ents = [];
      while (i < P.length && !(P[i][0] === 0 && stop.includes(P[i][1].trim()))) {
        if (P[i][0] !== 0) { i++; continue; }
        const type = P[i][1].trim();
        i++;
        const e = { type, layer: '0', props: [] };
        while (i < P.length && P[i][0] !== 0) {
          const [c, v] = P[i];
          if (c === 8) e.layer = v.trim();
          else e.props.push([c, v]);
          i++;
        }
        if (type === 'POLYLINE') {
          // VERTEX… SEQEND belong to it.
          e.vertices = [];
          while (i < P.length && P[i][0] === 0 && P[i][1].trim() === 'VERTEX') {
            i++;
            const v = { props: [] };
            while (i < P.length && P[i][0] !== 0) { v.props.push(P[i]); i++; }
            e.vertices.push(v);
          }
          if (i < P.length && P[i][1].trim() === 'SEQEND') {
            i++;
            while (i < P.length && P[i][0] !== 0) i++;
          }
        }
        ents.push(e);
      }
      return ents;
    }

    while (i < P.length) {
      const [c, v] = P[i];
      if (c === 0 && v.trim() === 'SECTION') {
        const name = P[i + 1] && P[i + 1][1].trim();
        i += 2;
        if (name === 'HEADER') {
          let key = null;
          while (i < P.length && !(P[i][0] === 0 && P[i][1].trim() === 'ENDSEC')) {
            if (P[i][0] === 9) key = P[i][1].trim();
            else if (key && !(key in header)) header[key] = P[i][1].trim();
            i++;
          }
        } else if (name === 'TABLES') {
          let inLayer = false, lname = null;
          while (i < P.length && !(P[i][0] === 0 && P[i][1].trim() === 'ENDSEC')) {
            const [cc, vv] = P[i];
            if (cc === 0) { inLayer = vv.trim() === 'LAYER'; lname = null; }
            else if (inLayer && cc === 2) lname = vv.trim();
            else if (inLayer && cc === 62 && lname) layerColor.set(lname, Math.abs(parseInt(vv, 10)) || 7);
            i++;
          }
        } else if (name === 'BLOCKS') {
          while (i < P.length && !(P[i][0] === 0 && P[i][1].trim() === 'ENDSEC')) {
            if (P[i][0] === 0 && P[i][1].trim() === 'BLOCK') {
              i++;
              let bname = '', bx = 0, by = 0;
              while (i < P.length && P[i][0] !== 0) {
                const [cc, vv] = P[i];
                if (cc === 2) bname = vv.trim();
                else if (cc === 10) bx = +vv;
                else if (cc === 20) by = +vv;
                i++;
              }
              const ents = readEntities(['ENDBLK', 'ENDSEC']);
              if (i < P.length && P[i][1].trim() === 'ENDBLK') {
                i++;
                while (i < P.length && P[i][0] !== 0) i++;
              }
              blocks.set(bname, { base: [bx, by], ents });
            } else i++;
          }
        } else if (name === 'ENTITIES') {
          entities = readEntities(['ENDSEC']);
        } else {
          while (i < P.length && !(P[i][0] === 0 && P[i][1].trim() === 'ENDSEC')) i++;
        }
      }
      i++;
    }

    const polys = [];
    const texts = [];
    const get = (e, code, def = 0) => {
      const p = e.props.find((x) => x[0] === code);
      return p ? +p[1] : def;
    };
    const getS = (e, code) => {
      const p = e.props.find((x) => x[0] === code);
      return p ? p[1] : '';
    };
    function emitPoly(layer, pts, closed, m) {
      const t = pts.map((p) => apply(m, p)).filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]));
      if (t.length >= 2) polys.push({ layer, points: t, closed });
    }

    function walk(ents, m, parentLayer, depth) {
      for (const e of ents) {
        // Entities of a block on layer "0" take the layer of the INSERT.
        const layer = e.layer === '0' && parentLayer ? parentLayer : e.layer;
        e.nz = get(e, 230, 1);
        switch (e.type) {
          case 'LINE':
            emitPoly(layer, [ocs(e, [get(e, 10), get(e, 20)]), ocs(e, [get(e, 11), get(e, 21)])], false, m);
            break;
          case 'LWPOLYLINE': {
            const pts = [];
            let cur = null;
            for (const [c, v] of e.props) {
              if (c === 10) { cur = { x: +v, y: 0, b: 0 }; pts.push(cur); }
              else if (c === 20 && cur) cur.y = +v;
              else if (c === 42 && cur) cur.b = +v;
            }
            const closed = (get(e, 70) & 1) === 1;
            emitPoly(layer, expandBulges(pts, closed).map((p) => ocs(e, p)), closed, m);
            break;
          }
          case 'POLYLINE': {
            const flags = get(e, 70);
            if (flags & (16 | 64)) break; // polygon meshes / polyface: not a plan outline
            const pts = (e.vertices || [])
              .map((v) => ({ x: get(v, 10), y: get(v, 20), b: get(v, 42), f: get(v, 70) }))
              .filter((v) => !(v.f & 16)); // spline frame points
            const closed = (flags & 1) === 1;
            emitPoly(layer, expandBulges(pts, closed).map((p) => ocs(e, p)), closed, m);
            break;
          }
          case 'CIRCLE': {
            const c0 = ocs(e, [get(e, 10), get(e, 20)]);
            const pts = arcPoints(c0[0], c0[1], get(e, 40), 0, 360);
            pts.pop();
            emitPoly(layer, pts, true, m);
            break;
          }
          case 'ARC': {
            let a0 = get(e, 50), a1 = get(e, 51);
            if (e.nz < 0) [a0, a1] = [180 - a1, 180 - a0];
            const c0 = ocs(e, [get(e, 10), get(e, 20)]);
            emitPoly(layer, arcPoints(c0[0], c0[1], get(e, 40), a0, a1), false, m);
            break;
          }
          case 'TEXT':
          case 'MTEXT':
          case 'ATTRIB': {
            let raw = getS(e, 1);
            if (e.type === 'MTEXT') raw = e.props.filter((x) => x[0] === 3).map((x) => x[1]).join('') + raw;
            const s = cleanText(raw, e.type === 'MTEXT');
            if (!s) break;
            // TEXT with an alignment uses its second point (11/21).
            const aligned = e.type !== 'MTEXT' && (get(e, 72) || get(e, 73)) && e.props.some((x) => x[0] === 11);
            const p = ocs(e, aligned ? [get(e, 11), get(e, 21)] : [get(e, 10), get(e, 20)]);
            const q = apply(m, p);
            const sc = Math.hypot(m[0], m[1]);
            texts.push({ layer, x: q[0], y: q[1], text: s, height: get(e, 40, 1) * sc });
            break;
          }
          case 'INSERT': {
            const b = blocks.get(getS(e, 2).trim());
            if (!b || depth > 8) break;
            const p = ocs(e, [get(e, 10), get(e, 20)]);
            const sx = get(e, 41, 1), sy = get(e, 42, 1);
            const rot = (get(e, 50) * Math.PI) / 180 * (e.nz < 0 ? -1 : 1);
            const cols = Math.max(1, get(e, 70, 1)), rows = Math.max(1, get(e, 71, 1));
            const dc = get(e, 44), dr = get(e, 45);
            const cos = Math.cos(rot), sin = Math.sin(rot);
            for (let r = 0; r < rows; r++) {
              for (let col = 0; col < cols; col++) {
                // insert point · rotation · scale · (− block base), plus the MINSERT grid offset
                const ox = col * dc, oy = r * dr;
                let t = [1, 0, 0, 1, p[0] + cos * ox - sin * oy, p[1] + sin * ox + cos * oy];
                t = mul(t, [cos, sin, -sin, cos, 0, 0]);
                t = mul(t, [sx * (e.nz < 0 ? -1 : 1), 0, 0, sy, 0, 0]);
                t = mul(t, [1, 0, 0, 1, -b.base[0], -b.base[1]]);
                walk(b.ents, mul(m, t), layer, depth + 1);
              }
            }
            break;
          }
          default:
            break;
        }
      }
    }
    function expandBulges(pts, closed) {
      const out = [];
      for (let k = 0; k < pts.length; k++) {
        const a = pts[k];
        const b = pts[k + 1] || (closed ? pts[0] : null);
        if (b) out.push(...bulgePoints([a.x, a.y], [b.x, b.y], a.b));
        else out.push([a.x, a.y]);
      }
      return out;
    }

    walk(entities, ID, null, 0);

    // Units: $INSUNITS, else a guess from the size (a building over 2 km wide is in millimetres).
    let units = parseInt(header.$INSUNITS, 10) || 0;
    const raw = bboxOf(polys.flatMap((p) => p.points));
    if (opts.units) units = opts.units;
    else if (!UNIT_M[units]) {
      const span = raw ? Math.max(raw.maxX - raw.minX, raw.maxY - raw.minY) : 0;
      units = span > 2000 ? 4 : span > 400 ? 5 : 6;
    }
    const scale = UNIT_M[units] || 1;
    if (scale !== 1) {
      for (const p of polys) p.points = p.points.map(([x, y]) => [x * scale, y * scale]);
      for (const t of texts) { t.x *= scale; t.y *= scale; t.height *= scale; }
    }

    const byLayer = new Map();
    const layer = (name) => {
      if (!byLayer.has(name)) byLayer.set(name, { name, color: layerColor.get(name) || 7, polys: 0, closed: 0, texts: 0 });
      return byLayer.get(name);
    };
    for (const p of polys) { const l = layer(p.layer); l.polys++; if (p.closed || isClosed(p.points)) l.closed++; }
    for (const t of texts) layer(t.layer).texts++;

    return {
      version: header.$ACADVER || '',
      units,
      unitName: UNIT_NAME[units] || 'm',
      unitsFromFile: !opts.units && !!UNIT_M[parseInt(header.$INSUNITS, 10)],
      scale,
      layers: [...byLayer.values()].sort((a, b) => a.name.localeCompare(b.name, 'fr', { numeric: true })),
      polys,
      texts,
      bbox: bboxOf(polys.flatMap((p) => p.points)),
    };
  }

  function bboxOf(points) {
    if (!points.length) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [x, y] of points) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    return { minX, minY, maxX, maxY };
  }
  /** An open polyline whose ends meet is a closed outline too. */
  function isClosed(pts) {
    if (pts.length < 4) return false;
    const a = pts[0], b = pts[pts.length - 1];
    return Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-6 * Math.max(1, Math.abs(a[0]) + Math.abs(a[1]));
  }

  // ---------------------------------------------------------------- layer naming conventions
  const ROLE_RULES = [
    ['outline', /CONTOUR|OUTLINE|DALLE|SLAB|EMPRISE|FOOTPRINT|PERIMETRE|BATIMENT|BUILDING/],
    ['walls', /MUR|WALL|CLOISON|PAROI|FACADE/],
    ['fixtures', /RAYONNAGE|ETAGERE|SHELF|SHELV|RACK|GONDOL|MOBILIER|FURNITURE|COMPTOIR|CAISSE/],
    ['zones_reserve', /ZONE.*(RESERVE|STOCK|STORAGE|ENTREPOT|BACK|DEPOT)|(RESERVE|STOCK|STORAGE|ENTREPOT|DEPOT).*ZONE/],
    ['zones', /ZONE|AREA|SECTEUR|ESPACE|ROOM|LOCAL|PIECE/],
    ['labels', /TEXT|LABEL|NOM|ETIQ|ANNOT/],
  ];
  const normKey = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase();

  /** Suggested role of a layer from its name: outline, walls, fixtures, zones, zones_reserve, labels or ignore. */
  function guessRole(name) {
    const n = normKey(name);
    for (const [role, re] of ROLE_RULES) if (re.test(n)) return role;
    return 'ignore';
  }

  /**
   * Floor from a layer name: "N-1_MURS" → { key: 'N-1', level: -1 }, "RDC_ZONES" → level 0,
   * "ETAGE2-MURS" → 2. Returns null when the name carries no floor.
   */
  function guessFloor(name) {
    const n = normKey(name).trim();
    const m = n.match(/^(.+?)[_|.\s]+(.+)$/);
    const head = m ? m[1] : n;
    if (!m && !/^(N|NIV|NIVEAU|L|LVL|LEVEL|ETAGE|E|R|F|FLOOR)?[-+]?\d+$/.test(head)) return null;
    if (/^(RDC|RC|GF|EG|REZ|GROUND|PB)$/.test(head)) return { key: head, level: 0 };
    if (/^(SS|SOUSSOL|SOUS-SOL|BASEMENT|UG|KG|B)$/.test(head)) return { key: head, level: -1 };
    if (/^(MEZZ|MEZZANINE)$/.test(head)) return { key: head, level: 1 };
    const d = head.match(/^(?:N|NIV|NIVEAU|L|LVL|LEVEL|ETAGE|E|R|F|FLOOR|SS|B)?\s*([-+]?\d{1,2})$/);
    if (d) return { key: head, level: (head.startsWith('SS') || head === 'B' + d[1] ? -1 : 1) * parseInt(d[1], 10) };
    return null;
  }

  function floorName(level) {
    if (level === 0) return 'Rez-de-chaussée';
    if (level === -1) return 'Sous-sol';
    if (level < -1) return `Sous-sol ${-level}`;
    return `Étage ${level}`;
  }

  root.InventarDXF = { parse, decode, guessRole, guessFloor, floorName, bboxOf, isClosed, cleanText };
})(typeof window !== 'undefined' ? window : globalThis);
