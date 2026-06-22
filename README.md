# erdiagram.js

A standalone, **zero-dependency** SQL → ER diagram engine, extracted and repackaged from
[royalbhati/sqltoerdiagram](https://github.com/royalbhati/sqltoerdiagram) (MIT). Everything ships
as a single UMD file — `erdiagram.js` — that you can drop into any page or import into a build.

It does the whole pipeline, from **either SQL or arbitrary JSON**:

```
SQL text     --parseSchema-->  model  --layout-->  positions  --Diagram-->  interactive canvas
JSON {nodes,edges} --graphJSON-->  model  --layout-->  positions  --Diagram-->  interactive canvas
                                                                   \-exportSVG-> vector string
```

The `model` is a plain object (see [Model format](#model-format)); SQL and JSON are just two adapters
that produce it. You can also build the model yourself from any source.

The interactive canvas renderer is the same one from the original project (cached table bitmaps +
viewport culling, smooth at hundreds of tables), with pan / zoom / drag, hover-to-highlight relationships,
click-to-pin focus, inline double-click editing, manual link drawing, sticky-note/group annotations, and
PNG/SVG export. The only thing that changed during extraction: the original `@dagrejs/dagre` auto-layout
was replaced with a self-contained layered (Sugiyama-style) layout, so there are **no third-party dependencies**.

## Quick start

Browser, plain `<script>`:

```html
<canvas id="c" style="width:100%;height:600px"></canvas>
<script src="erdiagram.js"></script>
<script>
  const { diagram, model } = ERDiagram.createERDiagram(
    document.getElementById('c'),
    `CREATE TABLE users (id INT PRIMARY KEY, email VARCHAR(255));
     CREATE TABLE posts (id INT PRIMARY KEY, user_id INT REFERENCES users(id));`,
    { theme: 'dark' }          // 'dark' | 'light'
  );
</script>
```

The canvas should live inside a **positioned** container (e.g. `position: relative`), because the engine
appends inline `<input>` editors to the canvas's parent while you double-click to edit. See `demo.html`
for a complete, working example (editable SQL pane, theme toggle, Arrange/Fit, PNG/SVG export).

Node / CommonJS (parsing, layout and SVG export work headlessly; the interactive `Diagram` needs a DOM):

```js
const ER = require('./erdiagram.js');
const model = ER.parseSchema(sql);
ER.layout(model, { dir: 'LR' });
const svg = ER.exportSVG(model, 'dark');   // -> string
```

ES module / bundlers: importing the file runs the UMD factory. With a bundler use
`import ER from './erdiagram.js'`; for native browser ESM, load it with a `<script>` and read the
`window.ERDiagram` global.

## `createERDiagram(canvas, sqlOrModel, opts)`

The one-call entry point. `source` may be **a SQL string** (parsed via `parseSchema`), **a `{ nodes, edges }`
object** (mapped via `graphJSON`), or **a prebuilt model**. It runs layout, constructs a `Diagram`, applies
the theme, wires callbacks, starts the render loop, and fits the view. Returns `{ diagram, model }`.

`opts`:

| option | meaning |
| --- | --- |
| `theme` | `'dark'` (default) or `'light'` |
| `dir` | layout direction `'LR'` (default) or `'TB'` |
| `spacing` | `'compact'` \| `'comfortable'` (default) \| `'spacious'` |
| `fit` | fit the diagram to the canvas after build (default `true`) |
| `graph` | options object forwarded to `graphJSON` when `source` is a `{ nodes, edges }` object (see below) |
| `editable` | master read/write switch (see below). Defaults to `true` for SQL, `false` for JSON/model input. |
| `onEdit` | `({ kind, tableKey, colName?, value })` — fired when a table/column name or type is edited inline. `kind` is `'table'`, `'column-name'`, or `'column-type'`. |
| `onAddColumn` | `(tableKey)` — fired when the "+ add column" affordance is clicked |
| `onLayoutChange` | fired after a drag / pan / zoom (use to persist positions) |
| `onZoom` `onSelectionChange` `onHiddenChange` | other change hooks |

## Top-level API

- `parseSchema(sql)` → `{ tables, relations, errors, sql }`. Parses `CREATE TABLE` / `ALTER TABLE … ADD FOREIGN KEY`,
  inline `REFERENCES`, table-level `PRIMARY KEY` / `UNIQUE` / `FOREIGN KEY` / `CONSTRAINT …`, across MySQL /
  Postgres / SQL-Server-ish dialects. Ignores comments. Records source spans for two-way editing.
- `graphJSON(data, opts)` → `{ tables, relations, errors }`. Maps an arbitrary `{ nodes, edges }` JSON graph
  into the model. See [Graphing arbitrary JSON](#graphing-arbitrary-json).
- `layout(model, { dir, spacing }, hidden?)` — assigns `x, y, w, h` to every (non-hidden) table in place.
  `hidden` is an optional `Set` of table keys to exclude.
- `removeOverlaps(model, hidden?)` — separation pass used by `layout`; exported in case you tweak positions.
- `exportSVG(model, themeName, annotations?, hidden?)` → standalone SVG string (or `null` if empty).
- `Diagram` — the interactive controller class (see below).
- `THEMES`, `measureTable`, `rasterizeTable`, `columnY`, `ROW_H`, `HEADER_H` — renderer primitives.
- `makeAnnotation`, `sanitizeAnnotations`, `NOTE_COLORS`, `GROUP_COLORS` — annotation helpers.

## Graphing arbitrary JSON

`graphJSON(data, opts)` turns a node/edge graph into a diagram. **Every node becomes a card**; the card's
header is the node's label and each of the node's fields becomes a row (`field name` on the left, the value
on the right). **Every edge becomes a connector** between two cards.

### Input it accepts

```js
// the canonical shape
{ nodes: [ {…}, {…} ], edges: [ {…}, {…} ] }

// also accepted, no config needed:
{ nodes, links }            // d3-style ("links")
{ vertices, edges }         // ("vertices")
[ {…}, {…} ]                // a bare array of nodes (no edges)
```

A **node** is any object. It just needs a stable id (default field `id`). Everything else is shown as fields.
An **edge** is any object with two endpoints (default fields `source` and `target`; `from`/`to` also work).
An endpoint may be the id itself (`"api"`) or the node object (`{ id: "api", … }`, d3-style).

### Quick start

```js
const data = {
  nodes: [
    { id: "api",   label: "API Gateway",  lang: "Go",   replicas: 3 },
    { id: "users", label: "Users DB",     engine: "PostgreSQL", size_gb: 120 }
  ],
  edges: [
    { source: "api", target: "users", label: "reads/writes" }
  ]
};

// one-call:
const { diagram, model } = ERDiagram.createERDiagram(canvas, data, { theme: "dark" });

// or two-step, if you want the model first:
const model = ERDiagram.graphJSON(data, { /* opts */ });
ERDiagram.layout(model, { dir: "LR" });
// ...then feed `model` to a Diagram or exportSVG.
```

When you pass a `{ nodes, edges }` object to `createERDiagram`, forward adapter options under `opts.graph`:

```js
ERDiagram.createERDiagram(canvas, data, { theme: "dark", graph: { id: "_id", label: "name" } });
```

### Options (second arg to `graphJSON`, or `opts.graph`)

| option | default | meaning |
| --- | --- | --- |
| `id` | `'id'` | Node id field name, **or** a function `(node) => id`. Ids are stringified; must be unique (case-insensitive). |
| `label` | _auto_ | Card header field name, **or** a function `(node) => string`. Auto-resolves to `label` → `name` → `title` → the id. |
| `fields` | _all_ | Which rows to show. Omit for "all fields except id and the one used as the label". Pass an **array of field names** to whitelist/order them, an array of `{name,type,pk,fk}` column specs, or a **function** `(node) => column[]`. |
| `source` | `'source'` | Edge field naming the **from** endpoint (`from` is always also tried). |
| `target` | `'target'` | Edge field naming the **to** endpoint (`to` is always also tried). |
| `sourceField` | `'sourceField'` | Optional edge field naming a **column on the source node** to anchor the connector to. |
| `targetField` | `'targetField'` | Optional edge field naming a **column on the target node** to anchor the connector to. |
| `maxValueLength` | `60` | Field values longer than this are truncated with `…`. |

### Anchoring an edge to a specific field

By default a connector runs card-to-card. If an edge names a column via `sourceField` / `targetField`, the
connector attaches to that row instead — handy for "this field references that field":

```js
{ source: "auth", target: "users", targetField: "engine" }   // points at the `engine` row of `users`
```

### How values are rendered

Strings, numbers, booleans and bigints print as-is. `null` prints `null`. Objects and arrays are shown as
compact JSON (`{"ha":true}`, `[1,2,3]`), truncated to `maxValueLength`. Want full control of a card's rows?
Give the node a `columns` array in [model column form](#model-format) and it's used verbatim, or pass a
`fields` function.

### Things to know (gotchas)

- **Every node needs an id.** Nodes without one are skipped and noted in `model.errors`. So are duplicate ids
  (case-insensitive) and edges pointing at unknown nodes — check `model.errors` to see what was dropped.
- **Ids are matched case-insensitively** (the renderer lowercases keys). `"API"` and `"api"` collide.
- **Editing is off for JSON.** `createERDiagram` sets `diagram.editable = false` for JSON, so inline edits,
  "+ add column" and **drawing new connections** are all disabled (a read-only graph); hover/pin/drag/zoom
  still work. Pass `{ editable: true }` to allow them (and handle `onEdit` / draw connections yourself).
- **The original node object is kept** at `table.data`, so your event handlers can recover it from a key.
- **Disconnected nodes** are packed into a tidy grid to the side, not dropped.

See `demo-json.html` for a live, editable example.

## Model format

`parseSchema` returns — and `layout`/`Diagram`/`exportSVG` consume — this shape. You can build it yourself
to drive the renderer from a non-SQL source:

```js
{
  tables: [
    {
      name: 'users',          // display name
      key:  'users',          // lowercased unique id, referenced by relations
      columns: [
        { name: 'id', type: 'int', pk: true, fk: false, nn: false, unique: false },
        // type is a display string; pk/fk/nn/unique are booleans
      ],
      // x, y, w, h are filled in by layout()
    },
  ],
  relations: [
    { fromTable: 'posts', fromCols: ['user_id'], toTable: 'users', toCols: ['id'] },
  ],
  errors: [],   // parse warnings, strings
  sql: '...'    // original input (only when produced by parseSchema)
}
```

## `Diagram` instance methods (most-used)

`setModel(model)`, `setTheme(name)`, `start()`, `resize()`, `markDirty()`, `fit(padding?)`,
`zoomBy(factor)`, `resetZoom()`, `setCamera({x,y,scale})`, `centerOn(key)`, `exportPNG(scale?)` → data URL,
`hideTable(t)` / `setTableHidden(key, bool)` / `showAllHidden()`, `selectByKey(key, on)` / `clearSelection()`,
`inferLinks()` (heuristic auto-FK by column name), `addManualLink(fromKey, fromCol, toKey, toCol)`,
`setAnnotations(arr)` / `addAnnotation('note'|'group')`. Assign the `on*` callbacks listed above directly on
the instance if you didn't pass them to `createERDiagram`.

### The `editable` switch (read-only mode)

`diagram.editable` is the master read/write toggle. When **`true`**, the user can rename tables/columns and
edit types inline (double-click), use the "+ add column" affordance, **and create new connections** by dragging
a column's connector dots to another column. When **`false`**, all of that is disabled and the diagram is
structurally read-only — connector dots don't even appear and link-drags can't start — while pan, zoom, drag-to-
reposition, hover, pin and selection still work.

```js
diagram.editable = false;   // read-only: no inline edits, no "+ add column", no new connections
diagram.editable = true;    // re-enable; takes effect immediately (no rebuild needed)
```

`createERDiagram` defaults it to `true` for SQL and `false` for JSON/model input; override with
`{ editable: true|false }`. Note this only gates the **interactive** UI — the programmatic APIs
(`addManualLink`, `setManualLinks`, `inferLinks`) still work regardless, so you can seed connections in code.

### Re-running layout (e.g. an "Arrange" button)

`setModel()` **preserves the positions of tables that already exist** so live edits don't make the diagram
jump around. That means you can't re-arrange by laying out a fresh model and calling `setModel` — the old
coordinates win. To force a fresh arrangement, run `layout` on the diagram's **live** model in place, then redraw:

```js
ERDiagram.layout(diagram.model, { dir: 'TB' });   // mutates positions in place
diagram.markDirty();
diagram.fit();
```

### Interactions (built in)

Drag tables; scroll / pinch to zoom; drag empty space to pan; hover a table to highlight its relationships;
click to pin focus (fades everything unrelated); double-click a table name, column name, or column type to
edit inline (reports via `onEdit`); drag a column's connector dot to another column to draw a manual link
(both require `editable`); Shift-click / Shift-drag to multi-select; double-click empty space to zoom in.

## Files

- `erdiagram.js` — the single-file library (this is the deliverable).
- `demo.html` — full interactive demo driven by **SQL**.
- `demo-json.html` — full interactive demo driven by **JSON** `{ nodes, edges }`.

## License & attribution

MIT. The rendering/parsing logic originates from **sqltoerdiagram** by Royal Bhati
(<https://github.com/royalbhati/sqltoerdiagram>). The dagre-based auto-layout was reimplemented here as a
dependency-free layered layout; everything else is faithfully ported.
