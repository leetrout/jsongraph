/*!
 * erdiagram.js — standalone, zero-dependency SQL → ER diagram engine.
 *
 * Extracted and repackaged from "sqltoerdiagram" by Royal Bhati
 *   https://github.com/royalbhati/sqltoerdiagram  (MIT License)
 *
 * Bundled as a single UMD file with NO third-party dependencies. The original
 * dagre-based auto-layout is replaced here with a self-contained layered layout
 * so nothing external is required.
 *
 * Pipeline:  SQL text   --parseSchema--> model --layout--> positions --Diagram--> interactive canvas
 *            JSON graph --graphJSON-->   model --layout--> positions --Diagram--> interactive canvas
 *
 * Quick start (browser):
 *   <canvas id="c" style="width:100%;height:600px"></canvas>
 *   <script src="erdiagram.js"></script>
 *   <script>
 *     const { diagram } = ERDiagram.createERDiagram(
 *       document.getElementById('c'),
 *       'CREATE TABLE users (id int primary key); ' +
 *       'CREATE TABLE posts (id int primary key, user_id int references users(id));',
 *       { theme: 'dark' }
 *     );
 *   </script>
 *
 * Public API (ERDiagram.*):
 *   createERDiagram(canvas, sqlOrModel, opts) -> { diagram, model }
 *   parseSchema(sql) -> { tables, relations, errors, sql }
 *   graphJSON({ nodes, edges }, opts) -> { tables, relations, errors }   // graph ANY JSON
 *   layout(model, { dir:'LR'|'TB', spacing:'compact'|'comfortable'|'spacious' }, hidden?)
 *   exportSVG(model, themeName, annotations?, hidden?) -> string
 *   Diagram (class), THEMES, measureTable, rasterizeTable, columnY,
 *   ROW_H, HEADER_H, makeAnnotation, sanitizeAnnotations,
 *   NOTE_COLORS, GROUP_COLORS, removeOverlaps
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else if (typeof define === 'function' && define.amd) define([], factory);
  else root.ERDiagram = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ======================= renderer =======================
  // Canvas renderer. Each table is rasterised once to an offscreen bitmap and
  // re-used while panning/zooming, so frame cost is dominated by cheap drawImage
  // + line drawing rather than per-glyph text layout. Off-screen tables/edges
  // are culled. This keeps hundreds of tables smooth.

  const FONT_STACK = "13px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
  const HEADER_FONT = "600 14px ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
  const TYPE_FONT = "12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

  const ROW_H = 26;
  const HEADER_H = 34;
  const PAD_X = 12;
  const GAP = 14;          // gap between name and type columns
  const BADGE_W = 30;      // space reserved for PK/FK badges
  const MIN_W = 140;
  const MAX_W = 360;

  const THEMES = {
    dark: {
      bg: '#0e1116',
      grid: '#171c24',
      tableBg: '#1b212b',
      tableBorder: '#2b333f',
      header: '#222c3a',
      headerText: '#e8edf4',
      rowText: '#c4ccd6',
      typeText: '#6f7b8a',
      rowAlt: '#1e2530',
      pk: '#f5c451',
      fk: '#5aa7ff',
      edge: '#5d6b7d',
      edgeHi: '#5aa7ff',
      shadow: 'rgba(0,0,0,0.45)',
      divider: '#2b333f',
    },
    light: {
      bg: '#f4f6fa',
      grid: '#e6eaf0',
      tableBg: '#ffffff',
      tableBorder: '#d6dde6',
      header: '#eef2f7',
      headerText: '#1c2530',
      rowText: '#39424d',
      typeText: '#8a95a3',
      rowAlt: '#f7f9fc',
      pk: '#c8901a',
      fk: '#2f6fd0',
      edge: '#a9b4c2',
      edgeHi: '#2f6fd0',
      shadow: 'rgba(20,30,50,0.16)',
      divider: '#e3e8ef',
    },
  };

  // A scratch context for text measurement (no DOM needed for sizing).
  let measureCanvas = null;
  function measureCtx() {
    if (!measureCanvas) measureCanvas = document.createElement('canvas');
    return measureCanvas.getContext('2d');
  }

  function measureTable(t) {
    const ctx = measureCtx();
    ctx.font = HEADER_FONT;
    let w = ctx.measureText(t.name).width + PAD_X * 2 + 24;
    ctx.font = FONT_STACK;
    for (const c of t.columns) {
      const nameW = ctx.measureText(c.name).width;
      ctx.font = TYPE_FONT;
      const typeW = ctx.measureText(c.type || '').width;
      ctx.font = FONT_STACK;
      const total = BADGE_W + nameW + GAP + typeW + PAD_X * 2;
      if (total > w) w = total;
    }
    w = Math.max(MIN_W, Math.min(MAX_W, Math.ceil(w)));
    const h = HEADER_H + t.columns.length * ROW_H;
    return { w, h, rowH: ROW_H, headerH: HEADER_H };
  }

  // Rasterise one table to a bitmap at the given pixel ratio.
  function rasterizeTable(t, theme, dpr) {
    const w = t.w, h = t.h;
    const cv = document.createElement('canvas');
    cv.width = Math.ceil(w * dpr);
    cv.height = Math.ceil(h * dpr);
    const ctx = cv.getContext('2d');
    ctx.scale(dpr, dpr);

    const r = 10;
    // body
    roundRect(ctx, 0.5, 0.5, w - 1, h - 1, r);
    ctx.fillStyle = theme.tableBg;
    ctx.fill();

    // rows (alternating)
    for (let i = 0; i < t.columns.length; i++) {
      if (i % 2 === 1) {
        ctx.fillStyle = theme.rowAlt;
        ctx.fillRect(1, HEADER_H + i * ROW_H, w - 2, ROW_H);
      }
    }

    // header
    ctx.save();
    roundRectTop(ctx, 0.5, 0.5, w - 1, HEADER_H, r);
    ctx.clip();
    ctx.fillStyle = theme.header;
    ctx.fillRect(0, 0, w, HEADER_H);
    ctx.restore();

    ctx.fillStyle = theme.headerText;
    ctx.font = HEADER_FONT;
    ctx.textBaseline = 'middle';
    ctx.fillText(truncate(ctx, t.name, w - PAD_X * 2 - 18), PAD_X, HEADER_H / 2 + 1);

    // header divider
    ctx.strokeStyle = theme.divider;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, HEADER_H + 0.5);
    ctx.lineTo(w, HEADER_H + 0.5);
    ctx.stroke();

    // columns
    ctx.textBaseline = 'middle';
    for (let i = 0; i < t.columns.length; i++) {
      const c = t.columns[i];
      const y = HEADER_H + i * ROW_H + ROW_H / 2;

      // PK / FK badge
      if (c.pk) {
        drawBadge(ctx, PAD_X - 2, y, 'PK', theme.pk);
      } else if (c.fk) {
        drawBadge(ctx, PAD_X - 2, y, 'FK', theme.fk);
      }

      const nx = PAD_X + BADGE_W - 4;
      // reserve only the space the type actually needs (not a fixed amount),
      // so short types don't force the column name to truncate
      let typeReserve = 0;
      if (c.type) {
        ctx.font = TYPE_FONT;
        typeReserve = Math.min(ctx.measureText(c.type).width, 120) + GAP;
      }
      ctx.font = FONT_STACK;
      ctx.fillStyle = theme.rowText;
      ctx.fillText(truncate(ctx, c.name, w - nx - PAD_X - typeReserve), nx, y);

      // type, right-aligned
      if (c.type) {
        ctx.font = TYPE_FONT;
        ctx.fillStyle = theme.typeText;
        ctx.textAlign = 'right';
        ctx.fillText(truncate(ctx, c.type, 120), w - PAD_X, y);
        ctx.textAlign = 'left';
      }
    }

    // border
    roundRect(ctx, 0.5, 0.5, w - 1, h - 1, r);
    ctx.strokeStyle = theme.tableBorder;
    ctx.lineWidth = 1;
    ctx.stroke();

    return cv;
  }

  function drawBadge(ctx, x, y, text, color) {
    ctx.font = "700 9px ui-sans-serif, system-ui, sans-serif";
    ctx.fillStyle = color;
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x, y);
    ctx.font = FONT_STACK;
  }

  // y-position (table-local) of a column's connection point.
  function columnY(t, colName) {
    if (!colName) return t.h / 2;
    const idx = t.columns.findIndex(c => c.name.toLowerCase() === colName.toLowerCase());
    if (idx < 0) return HEADER_H / 2;
    return HEADER_H + idx * ROW_H + ROW_H / 2;
  }

  function truncate(ctx, text, maxW) {
    if (ctx.measureText(text).width <= maxW) return text;
    let lo = 0, hi = text.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (ctx.measureText(text.slice(0, mid) + '…').width <= maxW) lo = mid;
      else hi = mid - 1;
    }
    return text.slice(0, lo) + '…';
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function roundRectTop(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x, y + h);
    ctx.lineTo(x, y + r);
    ctx.arcTo(x, y, x + r, y, r);
    ctx.lineTo(x + w - r, y);
    ctx.arcTo(x + w, y, x + w, y + r, r);
    ctx.lineTo(x + w, y + h);
    ctx.closePath();
  }


  // ====================== annotations =====================
  // Simple annotation layer: group boxes (labelled frames to cluster sections)
  // and sticky notes (free text). Colours are fixed so they read on both themes.

  const NOTE_COLORS = {
    yellow: { fill: '#ffe49c', text: '#3a3320' },
    blue:   { fill: '#bcd9ff', text: '#1f2f45' },
    green:  { fill: '#c4f0d0', text: '#1d3a28' },
    pink:   { fill: '#ffc9d8', text: '#46202e' },
  };

  const GROUP_COLORS = {
    blue:   '#5aa7ff',
    green:  '#4ec9b0',
    amber:  '#f5b14a',
    purple: '#b488ff',
  };

  const NOTE_ORDER = ['yellow', 'blue', 'green', 'pink'];
  const GROUP_ORDER = ['blue', 'green', 'amber', 'purple'];

  let seq = 0;
  function newId() {
    seq += 1;
    return 'a' + Date.now().toString(36) + '-' + seq.toString(36);
  }

  function makeAnnotation(type, x, y) {
    if (type === 'group') {
      return { id: newId(), type: 'group', x: x - 160, y: y - 120, w: 320, h: 240, text: 'Group', color: 'blue' };
    }
    return { id: newId(), type: 'note', x: x - 90, y: y - 60, w: 180, h: 120, text: '', color: 'yellow' };
  }

  // tolerant normaliser for loaded/shared annotations
  function sanitizeAnnotations(arr) {
    if (!Array.isArray(arr)) return [];
    const out = [];
    for (const a of arr) {
      if (!a || (a.type !== 'group' && a.type !== 'note')) continue;
      if (![a.x, a.y, a.w, a.h].every(Number.isFinite)) continue;
      const colors = a.type === 'group' ? GROUP_COLORS : NOTE_COLORS;
      out.push({
        id: typeof a.id === 'string' ? a.id : newId(),
        type: a.type,
        x: a.x, y: a.y,
        w: Math.max(80, a.w), h: Math.max(50, a.h),
        text: typeof a.text === 'string' ? a.text : '',
        color: colors[a.color] ? a.color : (a.type === 'group' ? 'blue' : 'yellow'),
      });
    }
    return out;
  }

  // ======================== parser ========================
  // SQL DDL parser — extracts tables, columns and foreign-key relations from
  // CREATE TABLE / ALTER TABLE statements. Tolerant of MySQL, Postgres and
  // SQL-Server-ish dialects (backticks, "quotes", [brackets], schema.qualified).
  //
  // It also records SOURCE SPANS (absolute character offsets into the original
  // SQL) for table names, column names, column types and FK references. These
  // power two-way editing: editing a table on the canvas becomes a precise text
  // splice, so the user's comments / formatting / unsupported clauses survive.
  //
  // Offsets stay valid because comments are blanked to equal-length whitespace
  // rather than removed.

  // Replace comments with same-length whitespace (newlines preserved), so every
  // offset in the returned string maps 1:1 to the original SQL.
  function blankComments(sql) {
    let out = '';
    let i = 0;
    const n = sql.length;
    while (i < n) {
      const c = sql[i], c2 = sql[i + 1];
      if (c === '-' && c2 === '-') {
        while (i < n && sql[i] !== '\n') { out += ' '; i++; }
      } else if (c === '#') {
        while (i < n && sql[i] !== '\n') { out += ' '; i++; }
      } else if (c === '/' && c2 === '*') {
        out += '  '; i += 2;
        while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) { out += sql[i] === '\n' ? '\n' : ' '; i++; }
        if (i < n) { out += '  '; i += 2; }
      } else if (c === "'" || c === '"' || c === '`') {
        out += c; i++;
        while (i < n) { out += sql[i]; const done = sql[i] === c && sql[i - 1] !== '\\'; i++; if (done) break; }
      } else {
        out += c; i++;
      }
    }
    return out;
  }

  // Split top-level statements on ';'. Returns [{text, start}] (start = offset).
  function splitStatements(S) {
    const out = [];
    let depth = 0, start = 0, q = null;
    for (let i = 0; i < S.length; i++) {
      const c = S[i];
      if (q) { if (c === q && S[i - 1] !== '\\') q = null; continue; }
      if (c === "'" || c === '"' || c === '`') { q = c; continue; }
      if (c === '(') depth++;
      if (c === ')') depth--;
      if (c === ';' && depth === 0) { out.push({ text: S.slice(start, i), start }); start = i + 1; }
    }
    if (S.slice(start).trim()) out.push({ text: S.slice(start), start });
    return out;
  }

  // Split a parenthesised body on top-level commas. Returns [{text, start}].
  function splitTopCommas(body, base) {
    const parts = [];
    let depth = 0, start = 0, q = null;
    for (let i = 0; i < body.length; i++) {
      const c = body[i];
      if (q) { if (c === q && body[i - 1] !== '\\') q = null; continue; }
      if (c === "'" || c === '"' || c === '`') { q = c; continue; }
      if (c === '(') depth++;
      if (c === ')') depth--;
      if (c === ',' && depth === 0) { parts.push({ text: body.slice(start, i), start: base + start }); start = i + 1; }
    }
    parts.push({ text: body.slice(start), start: base + start });
    return parts;
  }

  function clean(id) {
    if (!id) return id;
    id = id.trim();
    return id.replace(/^[`"\[]/, '').replace(/[`"\]]$/, '');
  }
  function bareName(id) {
    const parts = id.split('.');
    return clean(parts[parts.length - 1]);
  }

  // Tokenise a definition; each token carries absolute start/end offsets.
  function tokenize(def, base) {
    const tokens = [];
    let i = 0;
    const n = def.length;
    while (i < n) {
      const c = def[i];
      if (/\s/.test(c)) { i++; continue; }
      if (c === '(') {
        let depth = 0, start = i;
        while (i < n) {
          if (def[i] === '(') depth++;
          if (def[i] === ')') { depth--; if (depth === 0) { i++; break; } }
          i++;
        }
        tokens.push({ text: def.slice(start, i), start: base + start, end: base + i });
      } else if (c === '`' || c === '"' || c === '[') {
        const close = c === '[' ? ']' : c;
        let start = i; i++;
        while (i < n && def[i] !== close) i++;
        i++;
        tokens.push({ text: def.slice(start, i), start: base + start, end: base + i });
      } else if (c === ',') {
        i++;
      } else {
        let start = i;
        while (i < n && !/[\s(,]/.test(def[i])) i++;
        tokens.push({ text: def.slice(start, i), start: base + start, end: base + i });
      }
    }
    return tokens;
  }

  function parseColumnsFromParen(group) {
    const inner = group.replace(/^\(/, '').replace(/\)$/, '');
    return splitTopCommas(inner, 0).map(p => bareName(p.text));
  }

  // Identifier spans for each column listed in a "(a, b, c)" clause, given the
  // inner text and its absolute base offset. Used to keep PK/FK/UNIQUE clauses
  // in sync when a column is renamed.
  function colSpans(innerText, innerBase) {
    const out = [];
    for (const seg of splitTopCommas(innerText, innerBase)) {
      const m = seg.text.match(/\S+/);
      if (!m) continue;
      const raw = m[0];
      let s = seg.start + m.index, e = s + raw.length;
      if (/^[`"\[]/.test(raw)) { s += 1; e -= 1; }
      out.push({ name: bareName(raw).toLowerCase(), start: s, end: e });
    }
    return out;
  }

  const CREATE_RE = /create\s+(?:or\s+replace\s+)?(?:temporary\s+|temp\s+|transient\s+|volatile\s+)?table\s+(?:if\s+not\s+exists\s+)?/i;

  function parseSchema(sql) {
    const original = sql || '';
    const S = blankComments(original);
    const statements = splitStatements(S);

    const tables = new Map();   // lowerName -> table object
    const relations = [];
    const errors = [];

    const ensureTable = (name, nameSpan) => {
      const key = name.toLowerCase();
      if (!tables.has(key)) {
        tables.set(key, { name, key, columns: [], colIndex: new Map(), colRefs: [], nameSpan, bodySpan: null });
      } else if (nameSpan && !tables.get(key).nameSpan) {
        tables.get(key).nameSpan = nameSpan;
      }
      return tables.get(key);
    };

    for (const st of statements) {
      const stmt = st.text;
      const base = st.start;
      if (!stmt.trim()) continue;

      const cm = stmt.match(CREATE_RE);
      if (cm) {
        const afterStart = cm.index + cm[0].length;
        const after = stmt.slice(afterStart);
        const open = after.indexOf('(');
        if (open < 0) continue;
        // table name token sits between afterStart and the '('
        const nameRegion = after.slice(0, open);
        const rawNameMatch = nameRegion.match(/(\S+)/);
        if (!rawNameMatch) continue;
        const rawName = rawNameMatch[1];
        const nameLocal = afterStart + rawNameMatch.index;
        // span covers the bare table name (last dotted part) for clean rename
        const dotIdx = rawName.lastIndexOf('.');
        const bareStart = nameLocal + (dotIdx >= 0 ? dotIdx + 1 : 0);
        const name = bareName(rawName);
        const nameSpan = [base + bareStart, base + nameLocal + rawName.length];

        // balanced body
        let depth = 0, end = -1;
        for (let i = open; i < after.length; i++) {
          if (after[i] === '(') depth++;
          if (after[i] === ')') { depth--; if (depth === 0) { end = i; break; } }
        }
        if (end < 0) { errors.push(`Unbalanced parens in table "${name}"`); continue; }
        const bodyLocal = afterStart + open + 1;
        const body = after.slice(open + 1, end);
        const table = ensureTable(name, nameSpan);
        table.bodySpan = [base + bodyLocal, base + afterStart + end];
        parseTableBody(body, base + bodyLocal, table, relations);
        continue;
      }

      // ALTER TABLE [ONLY] x ADD [CONSTRAINT y] FOREIGN KEY (a) REFERENCES z (b)
      // (pg_dump emits "ALTER TABLE ONLY schema.table")
      const am = stmt.match(/alter\s+table\s+(?:only\s+)?([^\s(]+(?:\.[^\s(]+)?)\s+add\s+/is);
      if (am) {
        const t = bareName(am[1]);
        const tail = stmt.slice(am.index + am[0].length);
        const tailBase = base + am.index + am[0].length;
        const rel = parseForeignKey(tail, tailBase, t);
        if (rel) relations.push(rel);
      }
    }

    // resolve relations; mark fk columns
    const tableList = [...tables.values()];
    const resolved = [];
    for (const r of relations) {
      const from = tables.get(r.fromTable.toLowerCase());
      const to = tables.get(r.toTable.toLowerCase());
      if (!from) continue;
      for (const c of r.fromCols) {
        const col = from.colIndex.get(c.toLowerCase());
        if (col) col.fk = true;
      }
      resolved.push({
        fromTable: from.name,
        fromCols: r.fromCols,
        toTable: to ? to.name : r.toTable,
        toCols: r.toCols,
        toMissing: !to,
        refSpan: r.refSpan || null,
      });
    }

    return { tables: tableList, relations: resolved, errors, sql: original };
  }

  function parseTableBody(body, base, table, relations) {
    const items = splitTopCommas(body, base);
    for (const part of items) {
      const item = part.text;
      if (!item.trim()) continue;
      const tokens = tokenize(item, part.start);
      if (!tokens.length) continue;
      const head = clean(tokens[0].text).toLowerCase();

      if (head === 'primary' && tokens[1] && /key/i.test(tokens[1].text)) {
        markKeyCols(tokens, table, 'pk');
        continue;
      }
      if (head === 'unique') {
        markKeyCols(tokens, table, 'unique');
        continue;
      }
      if (head === 'foreign' && tokens[1] && /key/i.test(tokens[1].text)) {
        const rel = parseForeignKey(item, part.start, table.name);
        if (rel) { relations.push(rel); table.colRefs.push(...rel.localColSpans); }
        continue;
      }
      if (head === 'constraint') {
        if (/foreign\s+key/i.test(item)) {
          const rel = parseForeignKey(item, part.start, table.name);
          if (rel) { relations.push(rel); table.colRefs.push(...rel.localColSpans); }
        } else if (/primary\s+key/i.test(item)) {
          markKeyCols(tokens, table, 'pk');
        }
        continue;
      }
      if (head === 'key' || head === 'index' || head === 'check' ||
          head === 'fulltext' || head === 'spatial') continue;

      // column definition
      const nameTok = tokens[0];
      const colName = bareName(nameTok.text);
      if (!colName) continue;
      // name span = bare identifier (strip wrapping quotes from the token span)
      let ns = nameTok.start, ne = nameTok.end;
      if (/^[`"\[]/.test(nameTok.text)) { ns += 1; ne -= 1; }

      let type = '', typeSpan = null;
      if (tokens[1] && !/^\(/.test(tokens[1].text)) {
        const t1 = tokens[1];
        type = clean(t1.text);
        typeSpan = [t1.start, t1.end];
        if (tokens[2] && tokens[2].text.startsWith('(')) { // e.g. varchar (255)
          type += tokens[2].text;
          typeSpan = [t1.start, tokens[2].end];
        } else if (t1.text.includes('(')) {
          type = t1.text;
        }
      }

      const rest = item.toLowerCase();
      const col = {
        name: colName,
        type: prettyType(type),
        typeRaw: type,
        pk: /\bprimary\s+key\b/.test(rest),
        nn: /\bnot\s+null\b/.test(rest),
        unique: /\bunique\b/.test(rest),
        fk: false,
        nameSpan: [ns, ne],
        typeSpan,
      };
      table.columns.push(col);
      table.colIndex.set(colName.toLowerCase(), col);

      // inline REFERENCES other(col)
      const refm = item.match(/references\s+([^\s(]+(?:\.[^\s(]+)?)\s*(\([^)]*\))?/id);
      if (refm) {
        col.fk = true;
        const toTable = bareName(refm[1]);
        const toCols = refm[2] ? parseColumnsFromParen(refm[2]) : [];
        const gi = refm.indices[1];
        const dotIdx = refm[1].lastIndexOf('.');
        const refStart = part.start + gi[0] + (dotIdx >= 0 ? dotIdx + 1 : 0);
        relations.push({
          fromTable: table.name,
          fromCols: [colName],
          toTable,
          toCols,
          refSpan: [refStart, part.start + gi[1]],
        });
      }
    }
  }

  // Mark a table-level key clause's columns and record their spans for renames.
  function markKeyCols(tokens, table, flag) {
    const grp = tokens.find(t => t.text.startsWith('('));
    if (!grp) return;
    for (const ref of colSpans(grp.text.slice(1, -1), grp.start + 1)) {
      const col = table.colIndex.get(ref.name);
      if (col) col[flag] = true;
      table.colRefs.push(ref);
    }
  }

  function parseForeignKey(text, base, fromTable) {
    const m = text.match(
      /foreign\s+key\s*\(([^)]*)\)\s*references\s+([^\s(]+(?:\.[^\s(]+)?)\s*(\(([^)]*)\))?/id
    );
    if (!m) return null;
    const fromCols = m[1].split(',').map(s => bareName(s)).filter(Boolean);
    const toTable = bareName(m[2]);
    const toCols = m[4] ? m[4].split(',').map(s => bareName(s)).filter(Boolean) : [];
    const gi = m.indices[2];
    const dotIdx = m[2].lastIndexOf('.');
    const refStart = base + gi[0] + (dotIdx >= 0 ? dotIdx + 1 : 0);
    const localColSpans = colSpans(m[1], base + m.indices[1][0]);
    return { fromTable, fromCols, toTable, toCols, refSpan: [refStart, base + gi[1]], localColSpans };
  }

  function prettyType(t) {
    if (!t) return '';
    const m = t.match(/^([a-zA-Z_]+)(.*)$/s);
    if (!m) return t.toLowerCase();
    return m[1].toLowerCase() + (m[2] || '').replace(/\s+/g, '');
  }

  // ==================== graphJSON adapter =================
  // Adapter: map an explicit { nodes, edges } JSON graph — or any array of
  // arbitrary objects — into the renderer model that layout()/Diagram/exportSVG
  // consume. Each node becomes a card (its fields are the rows); each edge
  // becomes a connector between two cards (optionally anchored to a named field).
  //
  // The model produced has the same shape parseSchema() returns:
  //   { tables:[{ name, key, columns:[{name,type,pk,fk,...}], data }], relations, errors }

  function graphJSON(data, opts = {}) {
    opts = opts || {};
    const errors = [];

    // accept { nodes, edges } / d3-style { nodes, links } / a bare array of nodes
    let rawNodes = [], rawEdges = [];
    if (Array.isArray(data)) {
      rawNodes = data;
    } else if (data && typeof data === 'object') {
      rawNodes = data.nodes || data.vertices || [];
      rawEdges = data.edges || data.links || data.relationships || [];
    }
    if (!Array.isArray(rawNodes)) { errors.push('`nodes` is not an array'); rawNodes = []; }
    if (!Array.isArray(rawEdges)) { errors.push('`edges` is not an array'); rawEdges = []; }

    const idKey   = opts.id     || 'id';
    const labelKey = ('label' in opts) ? opts.label : null;
    const srcKey  = opts.source || 'source';
    const tgtKey  = opts.target || 'target';
    const srcFieldKey = opts.sourceField || 'sourceField';
    const tgtFieldKey = opts.targetField || 'targetField';
    const maxLen  = opts.maxValueLength == null ? 60 : opts.maxValueLength;

    const clip = (s, n) => { s = String(s); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
    const fmt = (v) => {
      if (v === null) return 'null';
      if (v === undefined) return '';
      const t = typeof v;
      if (t === 'string') return clip(v, maxLen);
      if (t === 'number' || t === 'boolean' || t === 'bigint') return String(v);
      try { return clip(JSON.stringify(v), maxLen); } catch (e) { return clip(String(v), maxLen); }
    };

    const getId = typeof idKey === 'function' ? idKey
      : (n) => (n && n[idKey] != null) ? n[idKey] : undefined;
    const getLabel = typeof labelKey === 'function' ? labelKey
      : (n) => {
          if (labelKey && n && n[labelKey] != null) return n[labelKey];
          if (!n) return '';
          return n.label != null ? n.label
               : n.name  != null ? n.name
               : n.title != null ? n.title
               : getId(n);
        };

    const normCol = (c, node) => ({
      name: String(c.name),
      type: c.type != null ? String(c.type) : (node ? fmt(node[c.name]) : ''),
      pk: !!c.pk, fk: !!c.fk, nn: !!c.nn, unique: !!c.unique,
    });

    // derive the rows shown inside a node's card
    const fieldsOf = (node) => {
      if (typeof opts.fields === 'function') return (opts.fields(node) || []).map(c => normCol(c, node));
      let keys;
      if (Array.isArray(opts.fields)) keys = opts.fields;
      else {
        const skip = new Set(['columns']);
        if (typeof idKey === 'string') skip.add(idKey);
        if (typeof labelKey === 'string') skip.add(labelKey);
        // when no explicit label key, the header is derived from the first of
        // label/name/title present — skip that one so it isn't shown twice
        else if (node) {
          for (const cand of ['label', 'name', 'title']) {
            if (node[cand] != null) { skip.add(cand); break; }
          }
        }
        keys = Object.keys(node || {}).filter(k => !skip.has(k));
      }
      return keys.map(k => {
        if (k && typeof k === 'object') return normCol(k, node);
        return { name: String(k), type: fmt(node ? node[k] : undefined), pk: false, fk: false, nn: false, unique: false };
      });
    };

    const tables = [];
    const seenKeys = new Set();
    for (const node of rawNodes) {
      const idVal = getId(node);
      if (idVal == null) { errors.push('node is missing an id; skipped'); continue; }
      const key = String(idVal).toLowerCase();
      if (seenKeys.has(key)) { errors.push(`duplicate node id "${idVal}"; later one ignored`); continue; }
      seenKeys.add(key);
      const columns = (node && Array.isArray(node.columns))
        ? node.columns.map(c => normCol(c, node))
        : fieldsOf(node);
      tables.push({ name: String(getLabel(node)), key, columns, data: node });
    }

    // read an edge endpoint — supports d3-style object endpoints and from/to aliases
    const endpoint = (edge, key, alias) => {
      let v = edge ? edge[key] : undefined;
      if (v == null && alias) v = edge ? edge[alias] : undefined;
      if (v && typeof v === 'object') return getId(v);
      return v;
    };

    const relations = [];
    for (const edge of rawEdges) {
      const s = endpoint(edge, srcKey, 'from');
      const t = endpoint(edge, tgtKey, 'to');
      if (s == null || t == null) { errors.push('edge is missing source/target; skipped'); continue; }
      if (!seenKeys.has(String(s).toLowerCase()) || !seenKeys.has(String(t).toLowerCase())) {
        errors.push(`edge references unknown node (${s} → ${t}); skipped`);
        continue;
      }
      const sf = edge ? edge[srcFieldKey] : undefined;
      const tf = edge ? edge[tgtFieldKey] : undefined;
      const rel = {
        fromTable: String(s),
        fromCols: sf != null ? [String(sf)] : [],
        toTable: String(t),
        toCols: tf != null ? [String(tf)] : [],
      };
      const label = edge && (edge.label != null ? edge.label : edge.type);
      if (label != null) rel.label = String(label);
      relations.push(rel);
    }

    return { tables, relations, errors };
  }

  // ======================== layout ========================
  // Auto-layout — zero-dependency layered (Sugiyama-style) layout for ER schemas.
  //
  // This replaces the original @dagrejs/dagre dependency with a self-contained
  // implementation so the bundle has no third-party deps. It:
  //   - sizes every table from its text metrics;
  //   - ranks tables with a Kahn topological pass (greedy cycle breaking handles
  //     real-world FK loops);
  //   - orders tables within each rank with a barycenter/median heuristic to
  //     reduce edge crossings;
  //   - assigns coordinates left-to-right (LR) or top-to-bottom (TB);
  //   - packs disconnected tables into a tidy grid off to the side;
  //   - runs a separation pass so no two tables overlap.

  const PRESETS = {
    comfortable: { nodesep: 36, ranksep: 130, edgesep: 24 },
    compact:     { nodesep: 22, ranksep: 80,  edgesep: 14 },
    spacious:    { nodesep: 60, ranksep: 200, edgesep: 36 },
  };

  const MARGIN = 40;

  function layout(model, opts = {}, hidden = null) {
    const dir = opts.dir === 'TB' ? 'TB' : 'LR';
    const preset = PRESETS[opts.spacing] || PRESETS.comfortable;
    const isHidden = (key) => !!(hidden && hidden.has(key));

    // size every table from its content
    for (const t of model.tables) {
      const dims = measureTable(t);
      t.w = dims.w;
      t.h = dims.h;
      t.rowH = dims.rowH;
      t.headerH = dims.headerH;
    }

    const nodes = model.tables.filter(t => !isHidden(t.key));
    if (!nodes.length) return;
    const nodeKeys = new Set(nodes.map(t => t.key));
    const byKey = new Map(nodes.map(t => [t.key, t]));

    // de-duplicated directed edges between visible tables (skip self-loops)
    const seen = new Set();
    const E = [];
    for (const r of model.relations) {
      const f = r.fromTable.toLowerCase();
      const t = r.toTable.toLowerCase();
      if (f === t || !nodeKeys.has(f) || !nodeKeys.has(t)) continue;
      const k = f + ' ' + t;
      if (seen.has(k)) continue;
      seen.add(k);
      E.push([f, t]);
    }

    // adjacency + in-degree
    const succ = new Map(nodes.map(t => [t.key, []]));
    const pred = new Map(nodes.map(t => [t.key, []]));
    const indeg = new Map(nodes.map(t => [t.key, 0]));
    for (const [f, t] of E) {
      succ.get(f).push(t);
      pred.get(t).push(f);
      indeg.set(t, indeg.get(t) + 1);
    }

    // ---- ranking: Kahn topological longest-path, breaking cycles greedily ----
    const rank = new Map(nodes.map(t => [t.key, 0]));
    const remaining = new Set(nodeKeys);
    const indegWork = new Map(indeg);
    let queue = nodes.filter(t => indegWork.get(t.key) === 0).map(t => t.key);
    while (remaining.size) {
      if (!queue.length) {
        // a cycle remains — force the least-constrained node to act as a source
        let best = null, bd = Infinity;
        for (const k of remaining) { const d = indegWork.get(k); if (d < bd) { bd = d; best = k; } }
        queue = [best];
        indegWork.set(best, 0);
      }
      const k = queue.shift();
      if (!remaining.has(k)) continue;
      remaining.delete(k);
      for (const s of succ.get(k)) {
        if (!remaining.has(s)) continue;
        if (rank.get(k) + 1 > rank.get(s)) rank.set(s, rank.get(k) + 1);
        indegWork.set(s, indegWork.get(s) - 1);
        if (indegWork.get(s) === 0) queue.push(s);
      }
    }

    // ---- group into ranks ----
    let maxRank = 0;
    for (const t of nodes) maxRank = Math.max(maxRank, rank.get(t.key));
    const ranks = [];
    for (let r = 0; r <= maxRank; r++) ranks[r] = [];
    for (const t of nodes) ranks[rank.get(t.key)].push(t.key);

    // ---- crossing reduction: barycenter sweeps ----
    const posOf = () => {
      const pos = new Map();
      for (const arr of ranks) arr.forEach((k, i) => pos.set(k, i));
      return pos;
    };
    const bary = (k, list, pos) => {
      const ns = list.get(k);
      if (!ns.length) return pos.get(k);
      let s = 0;
      for (const n of ns) s += pos.get(n);
      return s / ns.length;
    };
    for (let sweep = 0; sweep < 8; sweep++) {
      const down = sweep % 2 === 0;
      const list = down ? pred : succ;
      const order = down
        ? [...ranks.keys()].slice(1)
        : [...ranks.keys()].slice(0, -1).reverse();
      for (const r of order) {
        const pos = posOf();
        ranks[r] = ranks[r]
          .map((k, i) => [k, bary(k, list, pos), i])
          .sort((a, b) => (a[1] - b[1]) || (a[2] - b[2]))
          .map(x => x[0]);
      }
    }

    // ---- coordinate assignment ----
    const along = dir === 'LR' ? 'h' : 'w';   // size used for within-rank stacking
    const cross = dir === 'LR' ? 'w' : 'h';   // size used to advance between ranks
    const nodesep = preset.nodesep;
    const ranksep = preset.ranksep;

    // rank "thickness" (max cross-size in the rank) and starting offsets
    const rankCross = ranks.map(arr => arr.reduce((m, k) => Math.max(m, byKey.get(k)[cross]), 0));
    const rankStart = [];
    let acc = MARGIN;
    for (let r = 0; r < ranks.length; r++) { rankStart[r] = acc; acc += rankCross[r] + ranksep; }

    for (let r = 0; r < ranks.length; r++) {
      const arr = ranks[r];
      let total = 0;
      for (const k of arr) total += byKey.get(k)[along];
      total += Math.max(0, arr.length - 1) * nodesep;
      let cursor = -total / 2;   // centre each rank about 0 along the stacking axis
      for (const k of arr) {
        const t = byKey.get(k);
        const crossPos = rankStart[r] + (rankCross[r] - t[cross]) / 2;
        if (dir === 'LR') { t.x = crossPos; t.y = cursor; }
        else { t.y = crossPos; t.x = cursor; }
        cursor += t[along] + nodesep;
      }
    }

    placeOrphans(model, isHidden);
    removeOverlaps(model, isHidden);
  }

  // Guarantee no two tables overlap. Within-rank stacking avoids overlaps, but
  // orphan packing or very wide tables can still collide — this nudges any
  // overlapping pair apart along the smallest axis until everything is clear.
  // O(n²) per pass with a small pass count; fine for hundreds of tables.
  const OVERLAP_GAP = 18;
  function removeOverlaps(model, isHidden = null) {
    const ts = model.tables.filter(t => Number.isFinite(t.x) && !(isHidden && isHidden(t.key)));
    const n = ts.length;
    if (n < 2) return;
    const MAX_PASSES = 60;
    for (let pass = 0; pass < MAX_PASSES; pass++) {
      let moved = false;
      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
          const a = ts[i], b = ts[j];
          const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) + OVERLAP_GAP;
          const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) + OVERLAP_GAP;
          if (ox <= 0 || oy <= 0) continue;   // not overlapping (with gap)
          // push apart along the axis of least penetration
          if (ox < oy) {
            const shift = ox / 2;
            if (a.x < b.x) { a.x -= shift; b.x += shift; }
            else { a.x += shift; b.x -= shift; }
          } else {
            const shift = oy / 2;
            if (a.y < b.y) { a.y -= shift; b.y += shift; }
            else { a.y += shift; b.y -= shift; }
          }
          moved = true;
        }
      }
      if (!moved) break;
    }
  }

  // Tables with no relations get packed into a compact grid beside the graph,
  // rather than scattered through the ranked layout.
  function placeOrphans(model, isHidden = null) {
    const hid = (k) => !!(isHidden && isHidden(k));
    const connected = new Set();
    for (const r of model.relations) {
      connected.add(r.fromTable.toLowerCase());
      connected.add(r.toTable.toLowerCase());
    }
    const orphans = model.tables.filter(t => !hid(t.key) && (!connected.has(t.key) || !Number.isFinite(t.x)));
    if (!orphans.length) return;

    const placed = model.tables.filter(t => Number.isFinite(t.x) && connected.has(t.key) && !hid(t.key));
    let maxX = 0, minY = Infinity, maxY = -Infinity;
    for (const t of placed) {
      maxX = Math.max(maxX, t.x + t.w);
      minY = Math.min(minY, t.y);
      maxY = Math.max(maxY, t.y + t.h);
    }
    if (!Number.isFinite(minY)) { minY = 40; maxY = 40; }

    const startX = (placed.length ? maxX + 100 : 40);
    const colW = Math.max(...orphans.map(t => t.w), 160) + 36;
    const availH = Math.max(maxY - minY, 400);
    let x = startX, y = minY, rowMax = 0;
    for (const t of orphans) {
      if (y > minY && y + t.h > minY + availH) { y = minY; x += colW; rowMax = 0; }
      t.x = x;
      t.y = y;
      y += t.h + 36;
      rowMax = Math.max(rowMax, t.w);
    }
  }

  // ====================== svg-export ======================
  // Build a standalone SVG string of the current diagram (vector, theme-aware).

  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  const svgHexA = (hex, a) => {
    const n = parseInt(hex.slice(1), 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  };

  function exportSVG(model, themeName, annotations = [], hidden = null) {
    const theme = THEMES[themeName] || THEMES.dark;
    const isHidden = (k) => !!(hidden && hidden.has(k));
    const ts = model.tables.filter(t => Number.isFinite(t.x) && !isHidden(t.key));
    if (!ts.length && !annotations.length) return null;

    const pad = 40;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const t of ts) {
      x0 = Math.min(x0, t.x); y0 = Math.min(y0, t.y);
      x1 = Math.max(x1, t.x + t.w); y1 = Math.max(y1, t.y + t.h);
    }
    for (const a of annotations) {
      x0 = Math.min(x0, a.x); y0 = Math.min(y0, a.y);
      x1 = Math.max(x1, a.x + a.w); y1 = Math.max(y1, a.y + a.h);
    }
    x0 -= pad; y0 -= pad; x1 += pad; y1 += pad;
    const W = x1 - x0, H = y1 - y0;

    const byKey = new Map(model.tables.map(t => [t.key, t]));
    const parts = [];
    parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${Math.ceil(W)}" height="${Math.ceil(H)}" viewBox="${x0} ${y0} ${W} ${H}" font-family="ui-sans-serif, system-ui, sans-serif">`);
    parts.push(`<rect x="${x0}" y="${y0}" width="${W}" height="${H}" fill="${theme.bg}"/>`);

    // group boxes (behind everything)
    for (const a of annotations) {
      if (a.type !== 'group') continue;
      const color = GROUP_COLORS[a.color] || GROUP_COLORS.blue;
      parts.push(`<rect x="${a.x}" y="${a.y}" width="${a.w}" height="${a.h}" rx="12" fill="${svgHexA(color, 0.08)}" stroke="${svgHexA(color, 0.7)}" stroke-width="1.5"/>`);
      if (a.text) parts.push(`<text x="${a.x + 10}" y="${a.y + 16}" dominant-baseline="middle" font-weight="600" font-size="13" fill="${color}">${esc(a.text)}</text>`);
    }

    // edges
    for (const r of model.relations) {
      const from = byKey.get(r.fromTable.toLowerCase());
      const to = byKey.get(r.toTable.toLowerCase());
      if (!from || !to || !Number.isFinite(from.x) || !Number.isFinite(to.x)) continue;
      if (isHidden(from.key) || isHidden(to.key)) continue;
      const fy = from.y + columnY(from, r.fromCols[0]);
      const ty = to.y + columnY(to, r.toCols[0]);
      const fromRight = (from.x + from.w / 2) < (to.x + to.w / 2);
      const fx = fromRight ? from.x + from.w : from.x;
      const tx = fromRight ? to.x : to.x + to.w;
      const dx = Math.max(28, Math.abs(tx - fx) * 0.4);
      const c1x = fx + (fromRight ? dx : -dx);
      const c2x = tx + (fromRight ? -dx : dx);
      parts.push(`<path d="M ${fx} ${fy} C ${c1x} ${fy}, ${c2x} ${ty}, ${tx} ${ty}" fill="none" stroke="${theme.edge}" stroke-width="1.5"/>`);
      parts.push(`<circle cx="${fx}" cy="${fy}" r="3" fill="${theme.edge}"/>`);
      parts.push(`<circle cx="${tx}" cy="${ty}" r="3" fill="${theme.edge}"/>`);
    }

    // tables
    for (const t of ts) {
      const g = [];
      g.push(`<g transform="translate(${t.x} ${t.y})">`);
      g.push(`<rect x="0" y="0" width="${t.w}" height="${t.h}" rx="10" fill="${theme.tableBg}" stroke="${theme.tableBorder}"/>`);
      // header
      g.push(`<path d="M0 ${HEADER_H} V10 a10 10 0 0 1 10 -10 H${t.w - 10} a10 10 0 0 1 10 10 V${HEADER_H} Z" fill="${theme.header}"/>`);
      g.push(`<line x1="0" y1="${HEADER_H}" x2="${t.w}" y2="${HEADER_H}" stroke="${theme.divider}"/>`);
      g.push(`<text x="12" y="${HEADER_H / 2}" dominant-baseline="middle" font-weight="600" font-size="14" fill="${theme.headerText}">${esc(t.name)}</text>`);

      for (let i = 0; i < t.columns.length; i++) {
        const c = t.columns[i];
        const y = HEADER_H + i * ROW_H;
        if (i % 2 === 1) g.push(`<rect x="1" y="${y}" width="${t.w - 2}" height="${ROW_H}" fill="${theme.rowAlt}"/>`);
        const cy = y + ROW_H / 2;
        if (c.pk) g.push(`<text x="10" y="${cy}" dominant-baseline="middle" font-size="9" font-weight="700" fill="${theme.pk}">PK</text>`);
        else if (c.fk) g.push(`<text x="10" y="${cy}" dominant-baseline="middle" font-size="9" font-weight="700" fill="${theme.fk}">FK</text>`);
        g.push(`<text x="38" y="${cy}" dominant-baseline="middle" font-size="13" font-family="ui-monospace, Menlo, monospace" fill="${theme.rowText}">${esc(c.name)}</text>`);
        if (c.type) g.push(`<text x="${t.w - 12}" y="${cy}" dominant-baseline="middle" text-anchor="end" font-size="12" font-family="ui-monospace, Menlo, monospace" fill="${theme.typeText}">${esc(c.type)}</text>`);
      }
      g.push('</g>');
      parts.push(g.join(''));
    }

    // sticky notes (front)
    for (const a of annotations) {
      if (a.type !== 'note') continue;
      const c = NOTE_COLORS[a.color] || NOTE_COLORS.yellow;
      parts.push(`<rect x="${a.x}" y="${a.y}" width="${a.w}" height="${a.h}" rx="8" fill="${c.fill}"/>`);
      if (a.text) {
        const pad = 10, lh = 17, maxChars = Math.max(4, Math.floor((a.w - pad * 2) / 7));
        const lines = wrap(a.text, maxChars);
        const tspans = lines.map((ln, i) =>
          `<tspan x="${a.x + pad}" y="${a.y + pad + 12 + i * lh}">${esc(ln)}</tspan>`).join('');
        parts.push(`<text font-size="13" fill="${c.text}">${tspans}</text>`);
      }
    }

    parts.push('</svg>');
    return parts.join('\n');
  }

  // rough word-wrap by character budget (SVG has no auto-wrap)
  function wrap(text, maxChars) {
    const out = [];
    for (const para of String(text).split('\n')) {
      let line = '';
      for (const word of para.split(/\s+/)) {
        if ((line + ' ' + word).trim().length > maxChars && line) { out.push(line); line = word; }
        else line = (line ? line + ' ' : '') + word;
      }
      out.push(line);
    }
    return out;
  }

  // ======================== diagram =======================
  // Diagram controller: owns the camera, input handling (pan / zoom / drag),
  // the render loop, edge routing and export. Renders only when dirty and only
  // what is on screen.

  class Diagram {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.dpr = Math.min(window.devicePixelRatio || 1, 2);
      this.cam = { x: 0, y: 0, scale: 1 };
      this.model = { tables: [], relations: [] };
      this.themeName = 'dark';
      this.theme = THEMES.dark;
      this.bitmaps = new Map();      // table.key -> offscreen canvas
      this.dirty = true;
      this.frameQueued = false;
      this.drag = null;              // active single-table drag
      this.dragGroup = null;         // active multi-table drag
      this.marquee = null;           // active rubber-band selection (world coords)
      this.selected = new Set();     // multi-selected tables (for group drag)
      this.hidden = new Set();       // keys of hidden tables (node + edges suppressed)
      this.onHiddenChange = null;    // fired when the hidden set changes
      this.onSelectionChange = null; // fired when the selected set changes
      this.manualLinks = [];         // user-drawn / inferred links {from:{table,col},to:{table,col}}
      this.hoverConn = null;         // {t, colIndex} — column row showing connector dots
      this.linking = null;           // in-progress link drag {fromKey, fromCol, side, wx, wy, cx, cy}
      this.pan = null;               // active background pan
      this.hover = null;             // table under cursor (transient highlight)
      this.pinned = null;            // clicked table (sticky focus)
      this.pinnedKeys = null;        // Set of focused table + neighbour keys
      this.onZoom = null;
      this.onLayoutChange = null;    // fired after a drag / pan / zoom so positions persist
      this.onEdit = null;            // callback({kind, tableKey, colName?, value})
      this.onAddColumn = null;       // callback(tableKey)
      this.editing = null;           // active inline editor
      this.editable = true;          // master switch: inline name/type edits, "+ add column",
                                     // AND drawing new connections. false = read-only structure.
      this.typeSuggestions = [];     // dialect type list for the type editor
      this.annotations = [];         // group boxes + sticky notes
      this.selectedAnno = null;      // currently selected annotation
      this.annoDrag = null;          // annotation move
      this.annoResize = null;        // annotation resize

      this._bindInput();
      this._loop = this._loop.bind(this);
    }

    setModel(model, { keepCamera = false } = {}) {
      // preserve positions of tables that still exist (so live edits don't jump)
      const prev = new Map((this.model.tables || []).map(t => [t.key, t]));
      for (const t of model.tables) {
        // always size every table — layout() may be skipped on live edits, but
        // the renderer & fit need w/h regardless.
        const dims = measureTable(t);
        t.w = dims.w; t.h = dims.h; t.rowH = dims.rowH; t.headerH = dims.headerH;
        const old = prev.get(t.key);
        if (old && Number.isFinite(old.x)) { t.x = old.x; t.y = old.y; }
      }
      this.model = model;
      this.bitmaps.clear();
      this._tmapDirty = true;
      this.pinned = null;
      this.pinnedKeys = null;
      this.selected = new Set();
      this.dragGroup = null;
      this.marquee = null;
      this.linking = null;
      this.hoverConn = null;
      this.markDirty();
      if (!keepCamera) {/* caller may fit */}
    }

    // The table whose relationships should be emphasised: a click-pinned table
    // wins over a transient hover.
    get focus() { return this.pinned || this.hover; }

    _pin(t) {
      if (this.pinned === t) { this.pinned = null; this.pinnedKeys = null; }
      else this._setPin(t);
      this.markDirty();
    }

    _setPin(t) {
      this.pinned = t;
      const keys = new Set([t.key]);
      for (const r of this.model.relations) {
        if (r.fromTable.toLowerCase() === t.key) keys.add(r.toTable.toLowerCase());
        if (r.toTable.toLowerCase() === t.key) keys.add(r.fromTable.toLowerCase());
      }
      this.pinnedKeys = keys;
    }

    // pin a table by key (used after add-column so the affordance stays visible)
    pinByKey(key) {
      const t = this.model.tables.find(x => x.key === key);
      if (t) { this._setPin(t); this.markDirty(); }
    }

    // open the inline editor on a specific column's name (used right after adding)
    editColumn(tableKey, colName) {
      const t = this.model.tables.find(x => x.key === tableKey);
      if (!t) return;
      const idx = t.columns.findIndex(c => c.name === colName);
      if (idx < 0) return;
      const rowY = t.y + HEADER_H + idx * ROW_H;
      const split = t.x + t.w * 0.58;
      this._beginEdit({
        table: t, kind: 'column-name', colName, value: colName,
        rect: { x: t.x + 30, y: rowY, w: split - (t.x + 30), h: ROW_H },
        align: 'left', weight: 400,
      });
    }

    setTheme(name) {
      this.themeName = name;
      this.theme = THEMES[name] || THEMES.dark;
      this.bitmaps.clear();
      document.documentElement.dataset.theme = name;
      this.markDirty();
    }

    resize() {
      const rect = this.canvas.getBoundingClientRect();
      this.viewW = rect.width;
      this.viewH = rect.height;
      this.canvas.width = Math.round(rect.width * this.dpr);
      this.canvas.height = Math.round(rect.height * this.dpr);
      this.markDirty();
    }

    start() {
      this.resize();
      requestAnimationFrame(this._loop);
    }

    markDirty() {
      this.dirty = true;
      if (!this.frameQueued) {
        this.frameQueued = true;
        requestAnimationFrame(this._loop);
      }
    }

    _loop() {
      this.frameQueued = false;
      if (this.dirty) {
        this.dirty = false;
        this._render();
      }
    }

    // ---- coordinate transforms ----
    screenToWorld(sx, sy) {
      return {
        x: (sx - this.cam.x) / this.cam.scale,
        y: (sy - this.cam.y) / this.cam.scale,
      };
    }

    // ---- bitmaps ----
    _bitmap(t) {
      let bm = this.bitmaps.get(t.key);
      if (!bm) {
        bm = rasterizeTable(t, this.theme, this.dpr);
        this.bitmaps.set(t.key, bm);
      }
      return bm;
    }

    // ---- rendering ----
    _render() {
      const { ctx, cam, theme, dpr } = this;
      const W = this.canvas.width, H = this.canvas.height;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = theme.bg;
      ctx.fillRect(0, 0, W, H);

      this._drawGrid();

      ctx.setTransform(dpr * cam.scale, 0, 0, dpr * cam.scale, cam.x * dpr, cam.y * dpr);

      // viewport in world coords (for culling)
      const vx0 = -cam.x / cam.scale, vy0 = -cam.y / cam.scale;
      const vx1 = (this.viewW - cam.x) / cam.scale, vy1 = (this.viewH - cam.y) / cam.scale;
      const margin = 50;
      const cull = { x0: vx0 - margin, y0: vy0 - margin, x1: vx1 + margin, y1: vy1 + margin };

      // group boxes sit behind everything
      for (const a of this.annotations) if (a.type === 'group') this._drawGroup(a, cull);

      // edges
      this._drawEdges(cull.x0, cull.y0, cull.x1, cull.y1);

      // tables
      const pinned = this.pinned;
      for (const t of this.model.tables) {
        if (!Number.isFinite(t.x) || this.hidden.has(t.key)) continue;
        if (t.x > vx1 + margin || t.x + t.w < vx0 - margin ||
            t.y > vy1 + margin || t.y + t.h < vy0 - margin) continue;
        const bm = this._bitmap(t);
        const dim = pinned && !this.pinnedKeys.has(t.key);
        ctx.save();
        ctx.globalAlpha = dim ? 0.22 : 1;
        // soft shadow (skip for dimmed tables to keep them recessive)
        if (!dim) {
          ctx.shadowColor = theme.shadow;
          ctx.shadowBlur = 16;
          ctx.shadowOffsetY = 6;
        }
        ctx.drawImage(bm, t.x, t.y, t.w, t.h);
        ctx.restore();

        const emphasised = this.hover === t || this.drag?.t === t || pinned === t || this.selected.has(t);
        if (emphasised) {
          ctx.strokeStyle = theme.edgeHi;
          ctx.lineWidth = (pinned === t || this.selected.has(t) ? 2.5 : 2) / cam.scale;
          roundRectPath(ctx, t.x, t.y, t.w, t.h, 10);
          ctx.stroke();
        }
      }

      // "+ add column" affordance under the pinned table (SQL only)
      if (pinned && Number.isFinite(pinned.x) && this.editable) this._drawAddButton(pinned);

      // sticky notes on top of tables
      for (const a of this.annotations) if (a.type === 'note') this._drawNote(a, cull);

      // selection chrome (handles, colour dots, delete) for the selected annotation
      if (this.selectedAnno) this._drawAnnoChrome(this.selectedAnno);

      // rubber-band marquee
      if (this.marquee) {
        const m = this.marquee;
        const x = Math.min(m.ax, m.x), y = Math.min(m.ay, m.y);
        const w = Math.abs(m.x - m.ax), h = Math.abs(m.y - m.ay);
        ctx.save();
        ctx.fillStyle = hexA(theme.edgeHi, 0.10);
        ctx.strokeStyle = theme.edgeHi;
        ctx.lineWidth = 1 / cam.scale;
        ctx.fillRect(x, y, w, h);
        ctx.strokeRect(x, y, w, h);
        ctx.restore();
      }

      // connector dots on the hovered column row (drag one to link)
      if (this.editable && this.hoverConn && !this.linking && !this.drag && !this.dragGroup && !this.pan) {
        const d = this._connDots(this.hoverConn.t, this.hoverConn.colIndex);
        const rr = 4.5 / cam.scale;
        for (const p of d) {
          ctx.beginPath(); ctx.arc(p.x, p.y, rr, 0, Math.PI * 2);
          ctx.fillStyle = theme.edgeHi; ctx.fill();
          ctx.lineWidth = 2 / cam.scale; ctx.strokeStyle = theme.tableBg; ctx.stroke();
        }
      }

      // in-progress link drag (preview)
      if (this.linking) {
        const k = this.linking;
        const dx = Math.max(28, Math.abs(k.cx - k.wx) * 0.4);
        ctx.save();
        ctx.setLineDash([6 / cam.scale, 5 / cam.scale]);
        ctx.strokeStyle = theme.edgeHi; ctx.lineWidth = 2 / cam.scale;
        ctx.beginPath();
        ctx.moveTo(k.wx, k.wy);
        ctx.bezierCurveTo(k.wx + (k.side === 'right' ? dx : -dx), k.wy, k.cx, k.cy, k.cx, k.cy);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = theme.edgeHi;
        dot(ctx, k.wx, k.wy, 4 / cam.scale);
        ctx.restore();
      }
    }

    // left/right connector dot positions for a column row (world coords)
    _connDots(t, idx) {
      const y = t.y + HEADER_H + idx * ROW_H + ROW_H / 2;
      return [{ x: t.x, y, side: 'left' }, { x: t.x + t.w, y, side: 'right' }];
    }

    // ---- annotation rendering ----
    _annoVisible(a, c) {
      return !(a.x > c.x1 || a.x + a.w < c.x0 || a.y > c.y1 || a.y + a.h < c.y0);
    }

    _drawGroup(a, cull) {
      if (!this._annoVisible(a, cull)) return;
      const { ctx, cam } = this;
      const color = GROUP_COLORS[a.color] || GROUP_COLORS.blue;
      ctx.save();
      roundRectPath(ctx, a.x, a.y, a.w, a.h, 12);
      ctx.fillStyle = hexA(color, 0.08);
      ctx.fill();
      ctx.strokeStyle = hexA(color, 0.7);
      ctx.lineWidth = 1.5 / cam.scale;
      ctx.stroke();
      // label in the header strip
      if (a.text) {
        ctx.fillStyle = color;
        ctx.font = `600 ${13 / cam.scale}px ui-sans-serif, system-ui, sans-serif`;
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'left';
        const pad = 10 / cam.scale;
        ctx.fillText(clip(ctx, a.text, a.w - pad * 2), a.x + pad, a.y + 16 / cam.scale);
      }
      ctx.restore();
    }

    _drawNote(a, cull) {
      if (!this._annoVisible(a, cull)) return;
      const { ctx, cam } = this;
      const c = NOTE_COLORS[a.color] || NOTE_COLORS.yellow;
      ctx.save();
      ctx.shadowColor = 'rgba(0,0,0,0.25)';
      ctx.shadowBlur = 12;
      ctx.shadowOffsetY = 4;
      roundRectPath(ctx, a.x, a.y, a.w, a.h, 8);
      ctx.fillStyle = c.fill;
      ctx.fill();
      ctx.restore();

      ctx.save();
      roundRectPath(ctx, a.x, a.y, a.w, a.h, 8);
      ctx.clip();
      ctx.fillStyle = c.text;
      ctx.font = `${13 / cam.scale}px ui-sans-serif, system-ui, sans-serif`;
      ctx.textBaseline = 'top';
      ctx.textAlign = 'left';
      const pad = 10 / cam.scale;
      const lh = 17 / cam.scale;
      const text = a.text || 'Double-click to edit';
      if (!a.text) ctx.globalAlpha = 0.5;
      let y = a.y + pad;
      for (const line of wrapText(ctx, text, a.w - pad * 2)) {
        ctx.fillText(line, a.x + pad, y);
        y += lh;
        if (y > a.y + a.h - pad) break;
      }
      ctx.restore();
    }

    _drawAnnoChrome(a) {
      const { ctx, cam } = this;
      const s = cam.scale;
      // selection outline
      ctx.strokeStyle = this.theme.edgeHi;
      ctx.lineWidth = 2 / s;
      roundRectPath(ctx, a.x, a.y, a.w, a.h, a.type === 'group' ? 12 : 8);
      ctx.stroke();

      // resize handle (bottom-right)
      const hs = 9 / s;
      ctx.fillStyle = this.theme.edgeHi;
      ctx.fillRect(a.x + a.w - hs, a.y + a.h - hs, hs, hs);

      // toolbar above: colour dots + delete
      const dots = this._annoChromeRects(a);
      for (const d of dots.colors) {
        ctx.beginPath();
        ctx.arc(d.cx, d.cy, d.r, 0, Math.PI * 2);
        ctx.fillStyle = d.fill;
        ctx.fill();
        if (d.active) { ctx.strokeStyle = this.theme.edgeHi; ctx.lineWidth = 2 / s; ctx.stroke(); }
      }
      const del = dots.delete;
      ctx.beginPath();
      ctx.arc(del.cx, del.cy, del.r, 0, Math.PI * 2);
      ctx.fillStyle = '#e06c6c';
      ctx.fill();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.5 / s;
      const k = del.r * 0.45;
      ctx.beginPath();
      ctx.moveTo(del.cx - k, del.cy - k); ctx.lineTo(del.cx + k, del.cy + k);
      ctx.moveTo(del.cx + k, del.cy - k); ctx.lineTo(del.cx - k, del.cy + k);
      ctx.stroke();
    }

    // geometry of the colour dots + delete button + resize handle (world coords)
    _annoChromeRects(a) {
      const s = this.cam.scale;
      const r = 8 / s;
      const gap = 22 / s;
      const y = a.y - 18 / s;
      const order = a.type === 'group' ? GROUP_ORDER : NOTE_ORDER;
      const colors = order.map((key, i) => ({
        key, cx: a.x + r + i * gap, cy: y, r,
        fill: a.type === 'group' ? GROUP_COLORS[key] : NOTE_COLORS[key].fill,
        active: a.color === key,
      }));
      const del = { cx: a.x + a.w - r, cy: y, r };
      const hs = 9 / s;
      const resize = { x: a.x + a.w - hs, y: a.y + a.h - hs, w: hs, h: hs };
      return { colors, delete: del, resize };
    }

    // ---- annotation API ----
    setAnnotations(arr) {
      this.annotations = Array.isArray(arr) ? arr : [];
      this.selectedAnno = null;
      this.markDirty();
    }

    addAnnotation(type) {
      const center = this.screenToWorld(this.viewW / 2, this.viewH / 2);
      const a = makeAnnotation(type, center.x, center.y);
      this.annotations.push(a);
      this.selectedAnno = a;
      this.pinned = null; this.pinnedKeys = null;
      this.markDirty();
      this.onLayoutChange?.();
      this._beginEditAnnotation(a);
      return a;
    }

    deleteSelectedAnnotation() {
      if (!this.selectedAnno) return;
      const i = this.annotations.indexOf(this.selectedAnno);
      if (i >= 0) this.annotations.splice(i, 1);
      this.selectedAnno = null;
      this.markDirty();
      this.onLayoutChange?.();
    }

    // topmost note, then group (notes render above groups)
    _annoAt(sx, sy) {
      return this._noteAt(sx, sy) || this._groupAt(sx, sy);
    }

    _noteAt(sx, sy) {
      const w = this.screenToWorld(sx, sy);
      for (let i = this.annotations.length - 1; i >= 0; i--) {
        const a = this.annotations[i];
        if (a.type === 'note' && inside(w, a)) return a;
      }
      return null;
    }

    _groupAt(sx, sy) {
      const w = this.screenToWorld(sx, sy);
      for (let i = this.annotations.length - 1; i >= 0; i--) {
        const a = this.annotations[i];
        if (a.type === 'group' && inside(w, a)) return a;
      }
      return null;
    }

    // select an annotation, bring it to front and start dragging it
    _grabAnno(a, sx, sy) {
      const w = this.screenToWorld(sx, sy);
      this.selectedAnno = a;
      this.pinned = null; this.pinnedKeys = null;
      const ai = this.annotations.indexOf(a);
      this.annotations.splice(ai, 1); this.annotations.push(a);
      this.annoDrag = { a, dx: w.x - a.x, dy: w.y - a.y, moved: false };
      this.markDirty();
    }

    // hit-test the selected annotation's chrome; returns an action or null
    _annoChromeAt(sx, sy) {
      const a = this.selectedAnno;
      if (!a) return null;
      const w = this.screenToWorld(sx, sy);
      const rects = this._annoChromeRects(a);
      for (const d of rects.colors) {
        if ((w.x - d.cx) ** 2 + (w.y - d.cy) ** 2 <= (d.r * 1.4) ** 2) return { kind: 'color', value: d.key };
      }
      const del = rects.delete;
      if ((w.x - del.cx) ** 2 + (w.y - del.cy) ** 2 <= (del.r * 1.4) ** 2) return { kind: 'delete' };
      const rz = rects.resize;
      if (w.x >= rz.x - 4 / this.cam.scale && w.x <= rz.x + rz.w + 4 / this.cam.scale &&
          w.y >= rz.y - 4 / this.cam.scale && w.y <= rz.y + rz.h + 4 / this.cam.scale) return { kind: 'resize' };
      return null;
    }

    _beginEditAnnotation(a) {
      this._cancelEdit();
      const { cam } = this;
      const multiline = a.type === 'note';
      const el = document.createElement(multiline ? 'textarea' : 'input');
      el.className = 'inline-edit anno-edit';
      el.value = a.text || '';
      el.style.left = (a.x * cam.scale + cam.x) + 'px';
      el.style.top = (a.y * cam.scale + cam.y) + 'px';
      el.style.width = Math.max(60, a.w * cam.scale) + 'px';
      el.style.height = (multiline ? a.h : 28) * cam.scale + 'px';
      el.style.fontSize = Math.max(9, 13 * cam.scale) + 'px';
      if (a.type === 'note') {
        // edit on the note's own colour so text stays readable in dark mode
        const c = NOTE_COLORS[a.color] || NOTE_COLORS.yellow;
        el.style.background = c.fill;
        el.style.color = c.text;
        el.style.caretColor = c.text;
      }

      this.canvas.parentElement.appendChild(el);
      el.focus();
      el.select();

      const commit = () => {
        if (!this.editing || this.editing.anno !== a) return;
        a.text = el.value;
        this.editing = null;
        el.remove();
        this.markDirty();
        this.onLayoutChange?.();
      };
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { e.preventDefault(); this._cancelEdit(); }
        else if (e.key === 'Enter' && (!multiline || e.metaKey || e.ctrlKey)) { e.preventDefault(); commit(); }
        e.stopPropagation();
      });
      el.addEventListener('blur', commit);
      this.editing = { anno: a, input: el };
    }

    _addRect(t) {
      return { x: t.x, y: t.y + t.h + 8, w: t.w, h: 24 };
    }

    _drawAddButton(t) {
      const { ctx, cam, theme } = this;
      const r = this._addRect(t);
      ctx.save();
      ctx.setLineDash([6 / cam.scale, 4 / cam.scale]);
      ctx.strokeStyle = theme.edgeHi;
      ctx.lineWidth = 1.5 / cam.scale;
      ctx.fillStyle = theme.tableBg;
      roundRectPath(ctx, r.x, r.y, r.w, r.h, 7);
      ctx.fill();
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = theme.edgeHi;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = `600 ${13 / cam.scale}px ui-sans-serif, system-ui, sans-serif`;
      ctx.fillText('+ add column', r.x + r.w / 2, r.y + r.h / 2);
      ctx.restore();
    }

    _addButtonAt(sx, sy) {
      if (!this.editable || !this.pinned || !Number.isFinite(this.pinned.x)) return false;
      const w = this.screenToWorld(sx, sy);
      const r = this._addRect(this.pinned);
      return w.x >= r.x && w.x <= r.x + r.w && w.y >= r.y && w.y <= r.y + r.h;
    }

    _drawGrid() {
      const { ctx, cam, theme, dpr } = this;
      const step = 32 * cam.scale * dpr;
      if (step < 8) return;
      const W = this.canvas.width, H = this.canvas.height;
      const ox = (cam.x * dpr) % step;
      const oy = (cam.y * dpr) % step;
      ctx.strokeStyle = theme.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = ox; x < W; x += step) { ctx.moveTo(x, 0); ctx.lineTo(x, H); }
      for (let y = oy; y < H; y += step) { ctx.moveTo(0, y); ctx.lineTo(W, y); }
      ctx.stroke();
    }

    // bezier segment between two table columns (or null if not drawable / off-screen)
    _edgeSeg(fromKey, fromCol, toKey, toCol, cull) {
      const byKey = this._tableMap();
      const from = byKey.get(fromKey), to = byKey.get(toKey);
      if (!from || !to || !Number.isFinite(from.x) || !Number.isFinite(to.x)) return null;
      if (this.hidden.has(from.key) || this.hidden.has(to.key)) return null;
      const fy = from.y + columnY(from, fromCol);
      const ty = to.y + columnY(to, toCol);
      const fromRight = (from.x + from.w / 2) < (to.x + to.w / 2);
      const fx = fromRight ? from.x + from.w : from.x;
      const tx = fromRight ? to.x : to.x + to.w;
      if (cull) {
        const minX = Math.min(fx, tx), maxX = Math.max(fx, tx);
        const minY = Math.min(fy, ty), maxY = Math.max(fy, ty);
        if (maxX < cull.x0 || minX > cull.x1 || maxY < cull.y0 || minY > cull.y1) return null;
      }
      const dx = Math.max(28, Math.abs(tx - fx) * 0.4);
      return { fx, fy, tx, ty, c1x: fx + (fromRight ? dx : -dx), c2x: tx + (fromRight ? -dx : dx), fromKey, toKey };
    }

    _drawEdges(vx0, vy0, vx1, vy1) {
      const { theme } = this;
      const cull = { x0: vx0, y0: vy0, x1: vx1, y1: vy1 };
      const focus = this.focus;
      const focusKey = focus ? focus.key : null;
      const fadeAlpha = this.pinned ? 0.05 : 0.16;   // pinned fades harder than transient hover
      const highlighted = [];

      // FK relations + user-defined manual links (latter drawn dashed)
      const edges = [];
      for (const r of this.model.relations) edges.push({ fk: r.fromTable.toLowerCase(), tk: r.toTable.toLowerCase(), fc: r.fromCols[0], tc: r.toCols[0], manual: false });
      for (const l of this.manualLinks) edges.push({ fk: l.from.table, tk: l.to.table, fc: l.from.col, tc: l.to.col, manual: true });

      for (const e of edges) {
        const seg = this._edgeSeg(e.fk, e.fc, e.tk, e.tc, cull);
        if (!seg) continue;
        seg.manual = e.manual;
        const connected = focusKey && (seg.fromKey === focusKey || seg.toKey === focusKey);
        if (focusKey) {
          if (connected) { highlighted.push(seg); continue; }
          this._stroke(seg, theme.edge, 1.2, fadeAlpha, e.manual);
        } else {
          this._stroke(seg, theme.edge, 1.5, 0.5, e.manual);
        }
      }
      for (const seg of highlighted) this._stroke(seg, theme.edgeHi, 2.2, 1, seg.manual);
    }

    _stroke(seg, color, width, alpha, dashed) {
      const { ctx, cam } = this;
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = color;
      ctx.lineWidth = width / cam.scale;
      if (dashed) ctx.setLineDash([6 / cam.scale, 5 / cam.scale]);
      ctx.beginPath();
      ctx.moveTo(seg.fx, seg.fy);
      ctx.bezierCurveTo(seg.c1x, seg.fy, seg.c2x, seg.ty, seg.tx, seg.ty);
      ctx.stroke();
      if (dashed) ctx.setLineDash([]);
      ctx.fillStyle = color;
      dot(ctx, seg.fx, seg.fy, 3 / cam.scale);
      dot(ctx, seg.tx, seg.ty, 3 / cam.scale);
      ctx.globalAlpha = 1;
    }

    _tableMap() {
      if (!this._tmapDirty && this._tmap && this._tmap.size === this.model.tables.length) {
        return this._tmap;
      }
      this._tmap = new Map(this.model.tables.map(t => [t.key, t]));
      this._tmapDirty = false;
      return this._tmap;
    }

    // ---- hit testing ----
    tableAt(sx, sy) {
      const w = this.screenToWorld(sx, sy);
      const tables = this.model.tables;
      for (let i = tables.length - 1; i >= 0; i--) {
        const t = tables[i];
        if (!Number.isFinite(t.x) || this.hidden.has(t.key)) continue;
        if (w.x >= t.x && w.x <= t.x + t.w && w.y >= t.y && w.y <= t.y + t.h) return t;
      }
      return null;
    }

    // ---- input ----
    _bindInput() {
      const c = this.canvas;

      c.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;   // ignore right/middle click (right-click = context menu)
        const r = c.getBoundingClientRect();
        this._pointerDown(e.clientX - r.left, e.clientY - r.top, e.shiftKey);
        c.style.cursor = 'grabbing';
      });

      window.addEventListener('mousemove', (e) => {
        const r = c.getBoundingClientRect();
        const sx = e.clientX - r.left, sy = e.clientY - r.top;
        if (this._pointerMove(sx, sy)) return;   // active drag/pan handled it
        // idle hover (mouse only)
        const t = this.tableAt(sx, sy);
        if (t !== this.hover) { this.hover = t; this.markDirty(); }
        // connector dots on the hovered column row (only when connections allowed)
        let conn = null;
        if (t && this.editable) {
          const w = this.screenToWorld(sx, sy);
          const idx = Math.floor((w.y - t.y - HEADER_H) / ROW_H);
          if (idx >= 0 && idx < t.columns.length) conn = { t, colIndex: idx };
        }
        const changed = (conn?.t !== this.hoverConn?.t) || (conn?.colIndex !== this.hoverConn?.colIndex);
        if (changed) { this.hoverConn = conn; this.markDirty(); }
        if (this._connectorAt(sx, sy)) c.style.cursor = 'crosshair';
        else if (this._annoChromeAt(sx, sy) || this._addButtonAt(sx, sy)) c.style.cursor = 'pointer';
        else if (t) c.style.cursor = 'grab';
        else if (this._noteAt(sx, sy) || this._groupAt(sx, sy)) c.style.cursor = 'grab';
        else c.style.cursor = 'default';
      });

      window.addEventListener('mouseup', () => {
        this._pointerUp();
        c.style.cursor = this.hover ? 'grab' : 'default';
      });

      // ---- touch (mobile): 1 finger = drag/pan, 2 fingers = pinch-zoom + pan ----
      let pinch = null;
      let tap = null;
      let lastTapAt = 0, lastTapX = 0, lastTapY = 0;
      const tpos = (t) => { const r = c.getBoundingClientRect(); return { sx: t.clientX - r.left, sy: t.clientY - r.top }; };

      c.addEventListener('touchstart', (e) => {
        this._cancelEdit();
        if (e.touches.length === 1) {
          pinch = null;
          const p = tpos(e.touches[0]);
          tap = { sx: p.sx, sy: p.sy, moved: false };
          this._pointerDown(p.sx, p.sy, false, false);
        } else if (e.touches.length === 2) {
          this.drag = this.pan = this.annoDrag = this.annoResize = null;   // cancel single-finger
          tap = null;
          const a = tpos(e.touches[0]), b = tpos(e.touches[1]);
          pinch = { dist: Math.hypot(a.sx - b.sx, a.sy - b.sy) || 1, mx: (a.sx + b.sx) / 2, my: (a.sy + b.sy) / 2 };
        }
        e.preventDefault();
      }, { passive: false });

      c.addEventListener('touchmove', (e) => {
        if (pinch && e.touches.length >= 2) {
          const a = tpos(e.touches[0]), b = tpos(e.touches[1]);
          const dist = Math.hypot(a.sx - b.sx, a.sy - b.sy) || 1;
          const mx = (a.sx + b.sx) / 2, my = (a.sy + b.sy) / 2;
          const newScale = clamp(this.cam.scale * (dist / pinch.dist), 0.08, 4);
          const k = newScale / this.cam.scale;
          this.cam.x = mx - (mx - this.cam.x) * k;          // zoom around the pinch midpoint
          this.cam.y = my - (my - this.cam.y) * k;
          this.cam.x += mx - pinch.mx;                       // + two-finger pan
          this.cam.y += my - pinch.my;
          this.cam.scale = newScale;
          pinch.dist = dist; pinch.mx = mx; pinch.my = my;
          this.markDirty();
          this.onZoom?.(newScale);
        } else if (tap && e.touches.length === 1) {
          const p = tpos(e.touches[0]);
          if (Math.abs(p.sx - tap.sx) + Math.abs(p.sy - tap.sy) > 8) tap.moved = true;
          this._pointerMove(p.sx, p.sy);
        }
        e.preventDefault();
      }, { passive: false });

      c.addEventListener('touchend', (e) => {
        if (pinch && e.touches.length < 2) {
          pinch = null;
          this.onLayoutChange?.();
          if (e.touches.length === 1) {                      // dropped to one finger -> resume pan
            const p = tpos(e.touches[0]);
            tap = { sx: p.sx, sy: p.sy, moved: true };
            this._pointerDown(p.sx, p.sy, false, false);
          }
          return;
        }
        if (e.touches.length > 0) return;
        // double-tap (no drag) => edit
        if (tap && !tap.moved) {
          const now = performance.now();
          if (now - lastTapAt < 320 && Math.abs(tap.sx - lastTapX) + Math.abs(tap.sy - lastTapY) < 28) {
            this.drag = this.pan = null;     // don't also pin
            this._editAt(tap.sx, tap.sy);
            lastTapAt = 0; tap = null;
            return;
          }
          lastTapAt = now; lastTapX = tap.sx; lastTapY = tap.sy;
        }
        this._pointerUp();
        tap = null;
      }, { passive: false });

      c.addEventListener('wheel', (e) => {
        e.preventDefault();
        this._cancelEdit();
        const r = c.getBoundingClientRect();
        const sx = e.clientX - r.left, sy = e.clientY - r.top;
        // ctrl/cmd or pinch => zoom; otherwise treat as zoom too (diagram tool)
        const factor = Math.exp(-e.deltaY * 0.0015);
        this._zoomAt(sx, sy, factor);
      }, { passive: false });

      // double-click: edit annotation text, else a table/column, else zoom in
      c.addEventListener('dblclick', (e) => {
        const r = c.getBoundingClientRect();
        this._editAt(e.clientX - r.left, e.clientY - r.top);
      });
    }

    // ---- shared pointer logic (used by both mouse and touch) ----
    // `additive` (Shift) drives multi-select: Shift+click toggles a table,
    // Shift+drag on empty draws a marquee box.
    _pointerDown(sx, sy, additive = false, allowConnect = true) {
      // 1) chrome of the selected annotation (colour dots / delete / resize)
      const chrome = this._annoChromeAt(sx, sy);
      if (chrome) {
        const a = this.selectedAnno;
        if (chrome.kind === 'color') { a.color = chrome.value; this.markDirty(); this.onLayoutChange?.(); }
        else if (chrome.kind === 'delete') { this.deleteSelectedAnnotation(); }
        else if (chrome.kind === 'resize') {
          const w = this.screenToWorld(sx, sy);
          this.annoResize = { a, ox: w.x - (a.x + a.w), oy: w.y - (a.y + a.h), moved: false };
        }
        return;
      }
      // 1b) a column connector dot -> start drawing a manual link
      if (allowConnect) {
        const conn = this._connectorAt(sx, sy);
        if (conn) {
          this.linking = { fromKey: conn.tableKey, fromCol: conn.col, side: conn.side, wx: conn.wx, wy: conn.wy, cx: conn.wx, cy: conn.wy };
          this.markDirty();
          return;
        }
      }
      // 2) "+ add column" button under the pinned table
      if (this._addButtonAt(sx, sy)) { this.onAddColumn?.(this.pinned.key); return; }
      // 3) a sticky note (notes sit on top, grabbable anywhere)
      const note = this._noteAt(sx, sy);
      if (note) { this._grabAnno(note, sx, sy); return; }
      // 4) a table (before groups, so tables inside a group stay grabbable)
      const t = this.tableAt(sx, sy);
      if (t) {
        if (this.selectedAnno) this.selectedAnno = null;
        if (additive) {                                   // Shift+click toggles selection
          if (this.selected.has(t)) this.selected.delete(t);
          else this.selected.add(t);
          this.pinned = null; this.pinnedKeys = null;
          this.markDirty();
          this.onSelectionChange?.();
          return;
        }
        const idx = this.model.tables.indexOf(t);
        this.model.tables.splice(idx, 1);
        this.model.tables.push(t);
        const w = this.screenToWorld(sx, sy);
        if (this.selected.has(t) && this.selected.size > 1) {
          // drag the whole current selection together
          const items = [...this.selected].filter(x => Number.isFinite(x.x))
            .map(x => ({ t: x, sx0: x.x, sy0: x.y }));
          this.dragGroup = { items, ax: w.x, ay: w.y, moved: false };
        } else {
          this.selected = new Set([t]);
          this.drag = { t, dx: w.x - t.x, dy: w.y - t.y, moved: false };
          this.onSelectionChange?.();
        }
        this.markDirty();
        return;
      }
      // 5) a group box (grabbable anywhere that isn't a table)
      const group = this._groupAt(sx, sy);
      if (group) { this._grabAnno(group, sx, sy); return; }
      // 6) empty space -> Shift+drag marquee-selects; otherwise pan
      if (this.selectedAnno) { this.selectedAnno = null; this.markDirty(); }
      const w = this.screenToWorld(sx, sy);
      if (additive) {
        this.marquee = { ax: w.x, ay: w.y, x: w.x, y: w.y };
      } else {
        this.pan = { sx, sy, camx: this.cam.x, camy: this.cam.y, moved: false };
      }
    }

    _columnAtWorld(wx, wy) {
      for (let i = this.model.tables.length - 1; i >= 0; i--) {
        const t = this.model.tables[i];
        if (!Number.isFinite(t.x) || this.hidden.has(t.key)) continue;
        if (wx >= t.x && wx <= t.x + t.w && wy >= t.y && wy <= t.y + t.h) {
          const idx = Math.floor((wy - t.y - HEADER_H) / ROW_H);
          if (idx >= 0 && idx < t.columns.length) return { tableKey: t.key, col: t.columns[idx].name };
          return null;
        }
      }
      return null;
    }

    // returns true if an active drag/pan/resize consumed the move
    _pointerMove(sx, sy) {
      if (this.linking) {
        const w = this.screenToWorld(sx, sy);
        this.linking.cx = w.x; this.linking.cy = w.y;
        this.markDirty();
        return true;
      }
      if (this.dragGroup) {
        const w = this.screenToWorld(sx, sy);
        const dx = w.x - this.dragGroup.ax, dy = w.y - this.dragGroup.ay;
        for (const it of this.dragGroup.items) { it.t.x = it.sx0 + dx; it.t.y = it.sy0 + dy; }
        this.dragGroup.moved = true;
        this.markDirty();
        return true;
      }
      if (this.marquee) {
        const w = this.screenToWorld(sx, sy);
        this.marquee.x = w.x; this.marquee.y = w.y;
        this.markDirty();
        return true;
      }
      if (this.annoResize) {
        const w = this.screenToWorld(sx, sy);
        const a = this.annoResize.a;
        a.w = Math.max(a.type === 'group' ? 120 : 80, w.x - this.annoResize.ox - a.x);
        a.h = Math.max(a.type === 'group' ? 90 : 50, w.y - this.annoResize.oy - a.y);
        this.annoResize.moved = true;
        this.markDirty();
        return true;
      }
      if (this.annoDrag) {
        const w = this.screenToWorld(sx, sy);
        this.annoDrag.a.x = w.x - this.annoDrag.dx;
        this.annoDrag.a.y = w.y - this.annoDrag.dy;
        this.annoDrag.moved = true;
        this.markDirty();
        return true;
      }
      if (this.drag) {
        const w = this.screenToWorld(sx, sy);
        this.drag.t.x = w.x - this.drag.dx;
        this.drag.t.y = w.y - this.drag.dy;
        this.drag.moved = true;
        this.markDirty();
        return true;
      }
      if (this.pan) {
        this.cam.x = this.pan.camx + (sx - this.pan.sx);
        this.cam.y = this.pan.camy + (sy - this.pan.sy);
        if (Math.abs(sx - this.pan.sx) + Math.abs(sy - this.pan.sy) > 3) this.pan.moved = true;
        this.markDirty();
        return true;
      }
      return false;
    }

    _pointerUp() {
      // finishing a link drag -> create the link if dropped on a column
      if (this.linking) {
        const k = this.linking;
        this.linking = null;
        const tgt = this._columnAtWorld(k.cx, k.cy);
        if (tgt) this.addManualLink(k.fromKey, k.fromCol, tgt.tableKey, tgt.col);
        this.markDirty();
        return;
      }
      // marquee end -> select tables intersecting the box (union with current)
      if (this.marquee) {
        const m = this.marquee;
        const x0 = Math.min(m.ax, m.x), x1 = Math.max(m.ax, m.x);
        const y0 = Math.min(m.ay, m.y), y1 = Math.max(m.ay, m.y);
        if (x1 - x0 > 2 || y1 - y0 > 2) {
          for (const t of this.model.tables) {
            if (Number.isFinite(t.x) && t.x < x1 && t.x + t.w > x0 && t.y < y1 && t.y + t.h > y0) {
              this.selected.add(t);
            }
          }
          this.pinned = null; this.pinnedKeys = null;
        }
        this.marquee = null;
        this.markDirty();
        this.onSelectionChange?.();
        return;
      }
      if (this.dragGroup) {
        if (this.dragGroup.moved) this.onLayoutChange?.();
        this.dragGroup = null;
        return;
      }
      // a click (no drag) on a table pins focus; a click on empty space clears it
      if (this.drag && !this.drag.moved) this._pin(this.drag.t);
      else if (this.pan && !this.pan.moved) {
        if (this.selected.size) { this.selected = new Set(); this.markDirty(); this.onSelectionChange?.(); }
        if (this.pinned) this._pin(this.pinned);
      }
      const changed = (this.drag && this.drag.moved) || (this.pan && this.pan.moved) ||
                      (this.annoDrag && this.annoDrag.moved) || (this.annoResize && this.annoResize.moved);
      this.drag = null;
      this.pan = null;
      this.annoDrag = null;
      this.annoResize = null;
      if (changed) this.onLayoutChange?.();
    }

    clearSelection() {
      if (this.selected.size) { this.selected = new Set(); this.markDirty(); this.onSelectionChange?.(); }
    }

    // ---- hide / show tables ----
    // Hide a table; if it's part of a multi-selection, hide the whole selection.
    hideTable(t) {
      let keys;
      if (t && this.selected.has(t) && this.selected.size > 1) keys = [...this.selected].map(x => x.key);
      else if (t) keys = [t.key];
      else keys = [...this.selected].map(x => x.key);
      if (!keys.length) return;
      for (const k of keys) this.hidden.add(k);
      this.selected = new Set();
      this.pinned = null; this.pinnedKeys = null;
      this.markDirty();
      this.onHiddenChange?.();
      this.onSelectionChange?.();
      this.onLayoutChange?.();
    }

    showAllHidden() {
      if (!this.hidden.size) return;
      this.hidden = new Set();
      this.markDirty();
      this.onHiddenChange?.();
      this.onLayoutChange?.();
    }

    setHidden(keys) {
      this.hidden = new Set(Array.isArray(keys) ? keys : []);
      this.markDirty();
      this.onHiddenChange?.();
    }

    hiddenCount() { return this.hidden.size; }

    // bulk hide/show a list of keys (used by the Tables panel "Hide all"/"Show all")
    setTablesHidden(keys, hidden) {
      let changed = false;
      for (const k of keys) {
        if (hidden) { if (!this.hidden.has(k)) { this.hidden.add(k); changed = true; } }
        else if (this.hidden.delete(k)) changed = true;
      }
      if (!changed) return;
      this.markDirty();
      this.onHiddenChange?.();
      this.onLayoutChange?.();
    }

    // ---- driven by the Tables panel ----
    setTableHidden(key, hidden) {
      if (hidden) this.hidden.add(key); else this.hidden.delete(key);
      this.markDirty();
      this.onHiddenChange?.();
      this.onLayoutChange?.();
    }

    selectByKey(key, on) {
      const t = this.model.tables.find(x => x.key === key);
      if (!t) return;
      if (on) this.selected.add(t); else this.selected.delete(t);
      this.markDirty();
      this.onSelectionChange?.();
    }

    isSelected(key) {
      for (const t of this.selected) if (t.key === key) return true;
      return false;
    }

    // centre the camera on a table (and pin it for focus)
    centerOn(key) {
      const t = this.model.tables.find(x => x.key === key);
      if (!t || !Number.isFinite(t.x)) return;
      if (this.hidden.has(key)) this.setTableHidden(key, false);
      const s = this.cam.scale;
      this.cam.x = this.viewW / 2 - (t.x + t.w / 2) * s;
      this.cam.y = this.viewH / 2 - (t.y + t.h / 2) * s;
      this._setPin(t);
      this.markDirty();
    }

    // ---- manual links ----
    // a connector dot under the cursor (to start a link), or null
    _connectorAt(sx, sy) {
      if (!this.editable) return null;   // new connections disabled when not editable
      const w = this.screenToWorld(sx, sy);
      const r = 7 / this.cam.scale;
      for (let i = this.model.tables.length - 1; i >= 0; i--) {
        const t = this.model.tables[i];
        if (!Number.isFinite(t.x) || this.hidden.has(t.key)) continue;
        const ly = w.y - t.y;
        if (ly < HEADER_H) continue;
        const idx = Math.floor((ly - HEADER_H) / ROW_H);
        if (idx < 0 || idx >= t.columns.length) continue;
        for (const p of this._connDots(t, idx)) {
          if (Math.hypot(w.x - p.x, w.y - p.y) <= r * 1.5) {
            return { tableKey: t.key, col: t.columns[idx].name, side: p.side, wx: p.x, wy: p.y };
          }
        }
      }
      return null;
    }

    // the table + column under the cursor (link target), or null
    _columnAt(sx, sy) {
      const t = this.tableAt(sx, sy);
      if (!t) return null;
      const w = this.screenToWorld(sx, sy);
      const idx = Math.floor((w.y - t.y - HEADER_H) / ROW_H);
      if (idx < 0 || idx >= t.columns.length) return null;
      return { tableKey: t.key, col: t.columns[idx].name };
    }

    _linkExists(fk, fc, tk, tc) {
      const eq = (a, b) => a.toLowerCase() === b.toLowerCase();
      const has = (l) => (eq(l.from.table, fk) && eq(l.from.col, fc) && eq(l.to.table, tk) && eq(l.to.col, tc)) ||
                         (eq(l.from.table, tk) && eq(l.from.col, tc) && eq(l.to.table, fk) && eq(l.to.col, fc));
      return this.manualLinks.some(has);
    }

    addManualLink(fk, fc, tk, tc) {
      if (fk === tk && fc.toLowerCase() === tc.toLowerCase()) return false;
      if (this._linkExists(fk, fc, tk, tc)) return false;
      this.manualLinks.push({ from: { table: fk, col: fc }, to: { table: tk, col: tc } });
      this.markDirty();
      this.onLayoutChange?.();
      return true;
    }

    setManualLinks(arr) {
      this.manualLinks = Array.isArray(arr) ? arr.filter(l => l && l.from && l.to) : [];
      this.markDirty();
    }

    // manual link whose curve passes near the point (for right-click delete)
    linkAt(sx, sy) {
      const w = this.screenToWorld(sx, sy);
      const tol = 7 / this.cam.scale;
      for (const l of this.manualLinks) {
        const seg = this._edgeSeg(l.from.table, l.from.col, l.to.table, l.to.col, null);
        if (!seg) continue;
        // sample the bezier
        for (let i = 0; i <= 16; i++) {
          const u = i / 16, iu = 1 - u;
          const bx = iu * iu * iu * seg.fx + 3 * iu * iu * u * seg.c1x + 3 * iu * u * u * seg.c2x + u * u * u * seg.tx;
          const by = iu * iu * iu * seg.fy + 3 * iu * iu * u * seg.fy + 3 * iu * u * u * seg.ty + u * u * u * seg.ty;
          if (Math.hypot(w.x - bx, w.y - by) <= tol) return l;
        }
      }
      return null;
    }

    removeManualLink(link) {
      const i = this.manualLinks.indexOf(link);
      if (i < 0) return;
      this.manualLinks.splice(i, 1);
      this.markDirty();
      this.onLayoutChange?.();
    }

    clearManualLinks() {
      if (!this.manualLinks.length) return;
      this.manualLinks = [];
      this.markDirty();
      this.onLayoutChange?.();
    }

    manualLinkCount() { return this.manualLinks.length; }

    // heuristic auto-linking by column name; returns count added
    inferLinks() {
      const tables = this.model.tables;
      const pkByCol = new Map();        // lowercased PK col name -> [tableKey]
      const tableByName = new Map();    // name forms -> key
      for (const t of tables) {
        for (const c of t.columns) if (c.pk) {
          const k = c.name.toLowerCase();
          if (!pkByCol.has(k)) pkByCol.set(k, []);
          pkByCol.get(k).push(t.key);
        }
        tableByName.set(t.key, t.key);
        tableByName.set(t.key.replace(/(es|s)$/, ''), t.key);
      }
      const seen = new Set();
      const ek = (a, c, b, d) => `${a}.${c.toLowerCase()}->${b}.${d.toLowerCase()}`;
      for (const r of this.model.relations) seen.add(ek(r.fromTable.toLowerCase(), r.fromCols[0] || '', r.toTable.toLowerCase(), r.toCols[0] || ''));
      for (const l of this.manualLinks) seen.add(ek(l.from.table, l.from.col, l.to.table, l.to.col));

      const added = [];
      for (const t of tables) {
        for (const c of t.columns) {
          if (c.pk) continue;
          const cl = c.name.toLowerCase();
          let tk = null, tc = null;
          // 1) column name matches exactly one other table's PK column
          if (pkByCol.has(cl)) {
            const owners = pkByCol.get(cl).filter(k => k !== t.key);
            if (owners.length === 1) { tk = owners[0]; tc = c.name; }
          }
          // 2) <foo>_id / <foo>id -> table foo / foos, on its PK
          if (!tk) {
            const m = cl.match(/^(.+?)_?id$/);
            if (m && m[1]) {
              const cand = tableByName.get(m[1]) || tableByName.get(m[1] + 's') || tableByName.get(m[1] + 'es');
              if (cand && cand !== t.key) {
                const pk = (tables.find(x => x.key === cand)?.columns || []).find(x => x.pk);
                if (pk) { tk = cand; tc = pk.name; }
              }
            }
          }
          if (tk && !seen.has(ek(t.key, c.name, tk, tc)) && !seen.has(ek(tk, tc, t.key, c.name))) {
            seen.add(ek(t.key, c.name, tk, tc));
            added.push({ from: { table: t.key, col: c.name }, to: { table: tk, col: tc } });
          }
        }
      }
      this.manualLinks.push(...added);
      if (added.length) { this.markDirty(); this.onLayoutChange?.(); }
      return added.length;
    }

    // edit whatever is under the point: annotation text, a table/column, else zoom in
    _editAt(sx, sy) {
      const t = this.tableAt(sx, sy);
      if (!t) {
        const anno = this._annoAt(sx, sy);
        if (anno) { this.selectedAnno = anno; this._beginEditAnnotation(anno); this.markDirty(); return; }
      }
      const target = this._editTargetAt(sx, sy);
      if (target) { this._beginEdit(target); return; }
      this._zoomAt(sx, sy, 1.6);
    }

    // What's under the cursor for editing: the table name (header), a column
    // name (left of a row) or a column type (right of a row).
    _editTargetAt(sx, sy) {
      if (!this.editable) return null;   // parse-only formats: no edit-back
      const t = this.tableAt(sx, sy);
      if (!t) return null;
      const w = this.screenToWorld(sx, sy);
      const ly = w.y - t.y;
      if (ly < HEADER_H) {
        return { table: t, kind: 'table', rect: { x: t.x, y: t.y, w: t.w, h: HEADER_H }, align: 'left', weight: 600 };
      }
      const idx = Math.floor((ly - HEADER_H) / ROW_H);
      if (idx < 0 || idx >= t.columns.length) return null;
      const col = t.columns[idx];
      const rowY = t.y + HEADER_H + idx * ROW_H;
      const split = t.x + t.w * 0.58;
      if (w.x >= split && col.type) {
        return { table: t, kind: 'column-type', colName: col.name, value: col.typeRaw || col.type,
                 rect: { x: split, y: rowY, w: t.x + t.w - split, h: ROW_H }, align: 'right', weight: 400 };
      }
      return { table: t, kind: 'column-name', colName: col.name, value: col.name,
               rect: { x: t.x + 30, y: rowY, w: split - (t.x + 30), h: ROW_H }, align: 'left', weight: 400 };
    }

    _beginEdit(target) {
      this._cancelEdit();
      const { rect } = target;
      const { cam } = this;
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'inline-edit';
      input.value = target.kind === 'table' ? target.table.name : (target.value ?? '');
      // position over the cell in screen pixels
      const sx = rect.x * cam.scale + cam.x;
      const sy = rect.y * cam.scale + cam.y;
      input.style.left = sx + 'px';
      input.style.top = sy + 'px';
      input.style.width = Math.max(40, rect.w * cam.scale) + 'px';
      input.style.height = rect.h * cam.scale + 'px';
      input.style.fontSize = Math.max(9, 13 * cam.scale) + 'px';
      input.style.textAlign = target.align;
      input.style.fontWeight = target.weight;

      const parent = this.canvas.parentElement;
      // dialect-aware type suggestions
      let datalist = null;
      if (target.kind === 'column-type' && this.typeSuggestions.length) {
        datalist = document.createElement('datalist');
        datalist.id = 'type-suggestions';
        for (const ty of this.typeSuggestions) {
          const opt = document.createElement('option');
          opt.value = ty;
          datalist.appendChild(opt);
        }
        parent.appendChild(datalist);
        input.setAttribute('list', 'type-suggestions');
      }
      parent.appendChild(input);
      input.focus();
      input.select();

      const commit = () => this._commitEdit();
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); commit(); }
        else if (e.key === 'Escape') { e.preventDefault(); this._cancelEdit(); }
        e.stopPropagation();
      });
      input.addEventListener('blur', commit);
      this.editing = { target, input, datalist };
    }

    _commitEdit() {
      if (!this.editing) return;
      const { target, input, datalist } = this.editing;
      const value = input.value.trim();
      this.editing = null;
      input.remove();
      datalist?.remove();
      const old = target.kind === 'table' ? target.table.name : target.value;
      if (value && value !== old && this.onEdit) {
        this.onEdit({ kind: target.kind, tableKey: target.table.key, colName: target.colName, value });
      }
    }

    _cancelEdit() {
      if (!this.editing) return;
      const { input, datalist } = this.editing;
      this.editing = null;
      input.remove();
      datalist?.remove();
    }

    _zoomAt(sx, sy, factor) {
      const newScale = clamp(this.cam.scale * factor, 0.08, 4);
      const k = newScale / this.cam.scale;
      this.cam.x = sx - (sx - this.cam.x) * k;
      this.cam.y = sy - (sy - this.cam.y) * k;
      this.cam.scale = newScale;
      this.markDirty();
      this.onZoom?.(newScale);
      this.onLayoutChange?.();
    }

    // restore a saved camera ({x, y, scale})
    setCamera(cam) {
      if (!cam) return;
      this.cam = { x: cam.x, y: cam.y, scale: cam.scale };
      this.markDirty();
      this.onZoom?.(cam.scale);
    }

    zoomBy(factor) {
      this._zoomAt(this.viewW / 2, this.viewH / 2, factor);
    }

    resetZoom() {
      this._zoomAt(this.viewW / 2, this.viewH / 2, 1 / this.cam.scale);
    }

    // fit all tables into view
    fit(padding = 60) {
      const ts = this.model.tables.filter(t => Number.isFinite(t.x));
      if (!ts.length) return;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const t of ts) {
        x0 = Math.min(x0, t.x); y0 = Math.min(y0, t.y);
        x1 = Math.max(x1, t.x + t.w); y1 = Math.max(y1, t.y + t.h);
      }
      const bw = x1 - x0, bh = y1 - y0;
      const scale = clamp(Math.min(
        (this.viewW - padding * 2) / bw,
        (this.viewH - padding * 2) / bh,
      ), 0.08, 1.5);
      this.cam.scale = scale;
      this.cam.x = (this.viewW - bw * scale) / 2 - x0 * scale;
      this.cam.y = (this.viewH - bh * scale) / 2 - y0 * scale;
      this.markDirty();
      this.onZoom?.(scale);
    }

    // ---- export ----
    bounds(padding = 40) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const t of this.model.tables) {
        if (!Number.isFinite(t.x) || this.hidden.has(t.key)) continue;
        x0 = Math.min(x0, t.x); y0 = Math.min(y0, t.y);
        x1 = Math.max(x1, t.x + t.w); y1 = Math.max(y1, t.y + t.h);
      }
      for (const a of this.annotations) {
        x0 = Math.min(x0, a.x); y0 = Math.min(y0, a.y);
        x1 = Math.max(x1, a.x + a.w); y1 = Math.max(y1, a.y + a.h);
      }
      if (!Number.isFinite(x0)) return { x0: 0, y0: 0, x1: 0, y1: 0, w: 0, h: 0 };
      return {
        x0: x0 - padding, y0: y0 - padding,
        x1: x1 + padding, y1: y1 + padding,
        w: x1 - x0 + padding * 2, h: y1 - y0 + padding * 2,
      };
    }

    exportPNG(scale = 2) {
      const b = this.bounds();
      if (b.w === 0) return null;
      const cv = document.createElement('canvas');
      cv.width = Math.ceil(b.w * scale);
      cv.height = Math.ceil(b.h * scale);
      const ctx = cv.getContext('2d');
      ctx.fillStyle = this.theme.bg;
      ctx.fillRect(0, 0, cv.width, cv.height);
      ctx.setTransform(scale, 0, 0, scale, -b.x0 * scale, -b.y0 * scale);

      // edges
      const saved = this.ctx;
      this.ctx = ctx;
      const savedCam = this.cam;
      this.cam = { x: 0, y: 0, scale: 1 };
      const all = { x0: -1e9, y0: -1e9, x1: 1e9, y1: 1e9 };
      for (const a of this.annotations) if (a.type === 'group') this._drawGroup(a, all);
      this._drawEdges(-1e9, -1e9, 1e9, 1e9);
      for (const t of this.model.tables) {
        if (!Number.isFinite(t.x) || this.hidden.has(t.key)) continue;
        ctx.drawImage(this._bitmap(t), t.x, t.y, t.w, t.h);
      }
      for (const a of this.annotations) if (a.type === 'note') this._drawNote(a, all);
      this.ctx = saved;
      this.cam = savedCam;
      return cv.toDataURL('image/png');
    }
  }

  function dot(ctx, x, y, r) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  function roundRectPath(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  // point-in-rect test for annotations ({x,y,w,h})
  function inside(w, a) { return w.x >= a.x && w.x <= a.x + a.w && w.y >= a.y && w.y <= a.y + a.h; }

  // #rrggbb -> rgba() with alpha
  function hexA(hex, a) {
    const n = parseInt(hex.slice(1), 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }
  // single-line truncate to width
  function clip(ctx, text, maxW) {
    if (ctx.measureText(text).width <= maxW) return text;
    let s = text;
    while (s.length && ctx.measureText(s + '…').width > maxW) s = s.slice(0, -1);
    return s + '…';
  }
  // word-wrap (honours explicit newlines)
  function wrapText(ctx, text, maxW) {
    const out = [];
    for (const para of String(text).split('\n')) {
      if (para === '') { out.push(''); continue; }
      let line = '';
      for (const word of para.split(/(\s+)/)) {
        const test = line + word;
        if (ctx.measureText(test).width > maxW && line) { out.push(line.trimEnd()); line = word.trimStart(); }
        else line = test;
      }
      if (line) out.push(line.trimEnd());
    }
    return out;
  }


  // ---- convenience: full pipeline in one call ----
  // source may be:
  //   - a SQL string                -> parsed via parseSchema
  //   - a { nodes, edges } object   -> mapped via graphJSON(source, opts.graph)
  //   - a prebuilt model object     -> used as-is
  // opts: { theme:'dark'|'light', dir:'LR'|'TB', spacing, fit:true, editable,
  //         graph:{...graphJSON options...},
  //         onEdit, onAddColumn, onLayoutChange, onZoom, onSelectionChange, onHiddenChange }
  function createERDiagram(canvas, source, opts) {
    opts = opts || {};
    let model, isSQL = false;
    if (typeof source === 'string') { model = parseSchema(source); isSQL = true; }
    else if (source && Array.isArray(source.nodes)) { model = graphJSON(source, opts.graph || {}); }
    else { model = source; }   // already a renderer model
    layout(model, { dir: opts.dir, spacing: opts.spacing });
    const diagram = new Diagram(canvas);
    if (opts.theme) diagram.setTheme(opts.theme);
    // inline edit-back only makes sense for SQL (it splices the source); off otherwise
    if (opts.editable != null) diagram.editable = !!opts.editable;
    else diagram.editable = isSQL;
    for (const cb of ['onEdit', 'onAddColumn', 'onLayoutChange', 'onZoom',
                      'onSelectionChange', 'onHiddenChange']) {
      if (typeof opts[cb] === 'function') diagram[cb] = opts[cb];
    }
    diagram.setModel(model);
    diagram.start();
    if (opts.fit !== false) diagram.fit();
    return { diagram, model };
  }

  return {
    createERDiagram,
    parseSchema,
    graphJSON,
    layout,
    removeOverlaps,
    Diagram,
    exportSVG,
    THEMES,
    measureTable,
    rasterizeTable,
    columnY,
    ROW_H,
    HEADER_H,
    makeAnnotation,
    sanitizeAnnotations,
    NOTE_COLORS,
    GROUP_COLORS,
  };
});
