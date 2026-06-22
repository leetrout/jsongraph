// Bundle the compiled ESM in dist/ into a single classic-script (UMD) file that
// exposes `window.jsongraph`. This lets the demo (and quick prototypes) load the
// library with a plain <script src> tag — which works from file:// too, unlike
// native ES module imports.
//
// Run after `tsc`:  node scripts/bundle-browser.mjs
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");

// dependency order; index.js (createGraph) last
const order = ["renderer", "annotations", "graph-json", "layout", "svg-export", "diagram", "index"];

function strip(code, file) {
  const out = [];
  for (const line of code.split("\n")) {
    if (/^\s*import\b/.test(line)) continue; // drop import statements
    if (/^\s*export\s*\{[^}]*\}\s*from\s*['"]/.test(line)) continue; // drop re-exports
    if (/^\s*export\s*\{[^}]*\}\s*;?\s*$/.test(line)) continue; // drop plain `export { a, b };`
    if (line.includes("//# sourceMappingURL=")) continue;
    out.push(line.replace(/^(\s*)export\s+(default\s+)?(function|const|class|let|var|async\s+function)\b/, "$1$3"));
  }
  let text = out.join("\n");
  // svg-export defines its own hexA(); rename to avoid clashing with diagram's hexA()
  if (file === "svg-export") text = text.replace(/\bhexA\b/g, "svgHexA");
  return text;
}

const PUBLIC = [
  "createGraph", "Diagram", "graphJSON", "layout", "removeOverlaps", "exportSVG",
  "THEMES", "measureTable", "rasterizeTable", "columnY", "ROW_H", "HEADER_H",
  "makeAnnotation", "sanitizeAnnotations", "NOTE_COLORS", "GROUP_COLORS",
];

const parts = [];
parts.push(`/*! jsongraph — browser bundle (UMD). Generated from dist/ by scripts/bundle-browser.mjs. */`);
parts.push(`(function (root, factory) {`);
parts.push(`  if (typeof module === "object" && module.exports) module.exports = factory();`);
parts.push(`  else if (typeof define === "function" && define.amd) define([], factory);`);
parts.push(`  else root.jsongraph = factory();`);
parts.push(`})(typeof self !== "undefined" ? self : this, function () {`);
parts.push(`  "use strict";`);

for (const name of order) {
  const f = join(dist, name + ".js");
  if (!existsSync(f)) throw new Error(`missing ${f} — run \`tsc\` first`);
  parts.push(`\n  // ===== ${name} =====`);
  parts.push(strip(readFileSync(f, "utf8"), name).replace(/^/gm, "  "));
}

parts.push(`\n  return { ${PUBLIC.join(", ")} };`);
parts.push(`});`);

const bundle = parts.join("\n");
const targets = [join(dist, "jsongraph.global.js"), join(root, "examples", "jsongraph.global.js")];
for (const t of targets) writeFileSync(t, bundle);
console.log(`wrote ${bundle.length} bytes to:\n  ${targets.join("\n  ")}`);
