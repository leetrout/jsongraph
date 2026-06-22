// Adapter: map an explicit { nodes, edges } JSON graph — or any array of
// arbitrary objects — into the renderer model that layout()/Diagram/exportSVG
// consume. Each node becomes a card (its fields are the rows); each edge
// becomes a connector between two cards (optionally anchored to a named field).
import type { Column, GraphModel, Relation, Table } from "./types.js";

/** Any object. Nodes/edges may carry arbitrary fields. */
export type JSONValue = unknown;
export type JSONObject = Record<string, JSONValue>;

/** Accepted input shapes. Aliases (links/vertices/relationships) are supported. */
export interface GraphInput {
  nodes?: JSONObject[];
  edges?: JSONObject[];
  links?: JSONObject[];
  vertices?: JSONObject[];
  relationships?: JSONObject[];
}

/** A column spec a caller can return from `fields`. */
export type FieldSpec = string | (Partial<Column> & { name: string });

export interface GraphJSONOptions {
  /** Node id field name, or a function `(node) => id`. Default `"id"`. */
  id?: string | ((node: JSONObject) => unknown);
  /** Card header field name, or a function. Default: label/name/title/id. */
  label?: string | ((node: JSONObject) => unknown);
  /**
   * Which rows to show. Omit for "all fields except id and the label field".
   * Pass an array of field names / column specs, or a function returning them.
   */
  fields?: FieldSpec[] | ((node: JSONObject) => FieldSpec[]);
  /** Edge field naming the source endpoint. Default `"source"` (`"from"` also tried). */
  source?: string;
  /** Edge field naming the target endpoint. Default `"target"` (`"to"` also tried). */
  target?: string;
  /** Edge field naming a column on the source node to anchor to. Default `"sourceField"`. */
  sourceField?: string;
  /** Edge field naming a column on the target node to anchor to. Default `"targetField"`. */
  targetField?: string;
  /** Truncate field values longer than this. Default `60`. */
  maxValueLength?: number;
}

export function graphJSON(data: GraphInput | JSONObject[] | null | undefined, opts: GraphJSONOptions = {}): GraphModel {
  const errors: string[] = [];

  // accept { nodes, edges } / d3-style { nodes, links } / a bare array of nodes
  let rawNodes: JSONObject[] = [];
  let rawEdges: JSONObject[] = [];
  if (Array.isArray(data)) {
    rawNodes = data;
  } else if (data && typeof data === "object") {
    rawNodes = (data.nodes || data.vertices || []) as JSONObject[];
    rawEdges = (data.edges || data.links || data.relationships || []) as JSONObject[];
  }
  if (!Array.isArray(rawNodes)) {
    errors.push("`nodes` is not an array");
    rawNodes = [];
  }
  if (!Array.isArray(rawEdges)) {
    errors.push("`edges` is not an array");
    rawEdges = [];
  }

  const idKey = opts.id || "id";
  const labelKey = "label" in opts ? opts.label : null;
  const srcKey = opts.source || "source";
  const tgtKey = opts.target || "target";
  const srcFieldKey = opts.sourceField || "sourceField";
  const tgtFieldKey = opts.targetField || "targetField";
  const maxLen = opts.maxValueLength == null ? 60 : opts.maxValueLength;

  const clip = (s: unknown, n: number): string => {
    const str = String(s);
    return str.length > n ? str.slice(0, n - 1) + "…" : str;
  };
  const fmt = (v: unknown): string => {
    if (v === null) return "null";
    if (v === undefined) return "";
    const t = typeof v;
    if (t === "string") return clip(v, maxLen);
    if (t === "number" || t === "boolean" || t === "bigint") return String(v);
    try {
      return clip(JSON.stringify(v), maxLen);
    } catch {
      return clip(String(v), maxLen);
    }
  };

  const getId =
    typeof idKey === "function"
      ? idKey
      : (n: JSONObject): unknown => (n && n[idKey] != null ? n[idKey] : undefined);
  const getLabel =
    typeof labelKey === "function"
      ? labelKey
      : (n: JSONObject): unknown => {
          if (labelKey && n && n[labelKey] != null) return n[labelKey];
          if (!n) return "";
          return n.label != null ? n.label : n.name != null ? n.name : n.title != null ? n.title : getId(n);
        };

  const normCol = (c: Partial<Column> & { name: string }, node?: JSONObject): Column => ({
    name: String(c.name),
    type: c.type != null ? String(c.type) : node ? fmt(node[c.name]) : "",
    pk: !!c.pk,
    fk: !!c.fk,
    nn: !!c.nn,
    unique: !!c.unique,
  });

  // derive the rows shown inside a node's card
  const fieldsOf = (node: JSONObject): Column[] => {
    if (typeof opts.fields === "function") {
      return (opts.fields(node) || []).map((f) => (typeof f === "string" ? specFromKey(f, node) : normCol(f, node)));
    }
    let keys: FieldSpec[];
    if (Array.isArray(opts.fields)) {
      keys = opts.fields;
    } else {
      const skip = new Set<string>(["columns"]);
      if (typeof idKey === "string") skip.add(idKey);
      if (typeof labelKey === "string") skip.add(labelKey);
      // when no explicit label key, the header is derived from the first of
      // label/name/title present — skip that one so it isn't shown twice
      else if (node) {
        for (const cand of ["label", "name", "title"]) {
          if (node[cand] != null) {
            skip.add(cand);
            break;
          }
        }
      }
      keys = Object.keys(node || {}).filter((k) => !skip.has(k));
    }
    return keys.map((k) => (typeof k === "string" ? specFromKey(k, node) : normCol(k, node)));
  };

  const specFromKey = (k: string, node: JSONObject): Column => ({
    name: String(k),
    type: fmt(node ? node[k] : undefined),
    pk: false,
    fk: false,
    nn: false,
    unique: false,
  });

  const tables: Table[] = [];
  const seenKeys = new Set<string>();
  for (const node of rawNodes) {
    const idVal = getId(node);
    if (idVal == null) {
      errors.push("node is missing an id; skipped");
      continue;
    }
    const key = String(idVal).toLowerCase();
    if (seenKeys.has(key)) {
      errors.push(`duplicate node id "${idVal}"; later one ignored`);
      continue;
    }
    seenKeys.add(key);
    const declared = (node as JSONObject)["columns"];
    const columns: Column[] = Array.isArray(declared)
      ? (declared as Array<Partial<Column> & { name: string }>).map((c) => normCol(c, node))
      : fieldsOf(node);
    tables.push({ name: String(getLabel(node)), key, columns, x: NaN, y: NaN, w: 0, h: 0, data: node });
  }

  // read an edge endpoint — supports d3-style object endpoints and from/to aliases
  const endpoint = (edge: JSONObject, key: string, alias: string): unknown => {
    let v: unknown = edge ? edge[key] : undefined;
    if (v == null && alias) v = edge ? edge[alias] : undefined;
    if (v && typeof v === "object") return getId(v as JSONObject);
    return v;
  };

  const relations: Relation[] = [];
  for (const edge of rawEdges) {
    const s = endpoint(edge, srcKey, "from");
    const t = endpoint(edge, tgtKey, "to");
    if (s == null || t == null) {
      errors.push("edge is missing source/target; skipped");
      continue;
    }
    if (!seenKeys.has(String(s).toLowerCase()) || !seenKeys.has(String(t).toLowerCase())) {
      errors.push(`edge references unknown node (${s} → ${t}); skipped`);
      continue;
    }
    const sf = edge ? edge[srcFieldKey] : undefined;
    const tf = edge ? edge[tgtFieldKey] : undefined;
    const rel: Relation = {
      fromTable: String(s),
      fromCols: sf != null ? [String(sf)] : [],
      toTable: String(t),
      toCols: tf != null ? [String(tf)] : [],
    };
    const label = edge ? (edge["label"] != null ? edge["label"] : edge["type"]) : undefined;
    if (label != null) rel.label = String(label);
    relations.push(rel);
  }

  return { tables, relations, errors };
}
