// Compact default output of read commands.
// No loss of meaning and no loss of accuracy: expandCompact(compact) equals normalizeRaw(raw) for every read command
// (compat/scripts/compact-check.ts checks it field by field on live captures; docs/COMPACT.md has the rules).
//
// Rules (in this order):
//  U  Unwrap (bridge tools): the MCP result {content, isError, structuredContent, _meta} becomes
//     { result | results, isError?, structuredContent?, _meta? }. A text block that is JSON becomes that JSON value; a
//     text that is not JSON stays a string; an image, audio, resource or resource_link block stays as it is (the MCP
//     server gives it back as a typed block). One block: `result`; more: `results` in the same order.
//     structuredContent is left out when it equals the value of the single text block ("sameAsResult": true).
//  I  Internal fields: "_mcp" (the name tag of the upstream, the same text in every answer) is left out at the top of
//     each upstream value (a deeper field with this name stays).
//  D  Defaults: on a Figma node, paint or effect (its string "type" is in NODE_TYPES, PAINT_TYPES or EFFECT_TYPES) and
//     on its "props" object (core nodes.get), the keys of DEFAULTS with their default value are left out (an absent key means the default; Figma
//     REST API and Plugin API defaults).
//  R  Repeats: an object or array that occurs 2 or more times and is 64 or more characters of JSON is written once in
//     the dictionary `dict` ("§1", "§2", ...) and each occurrence is the string "§<n>". A real string that starts with
//     "§" gets one more "§" in front (expand removes it).
// Numbers, strings, ids and names stay exact.

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/**
 * Rule D: default values on typed objects (an absent key means this value). min/max sizes: null = no limit (Plugin
 * API); boundVariables: {} = no bound variable; blendMode PASS_THROUGH is the default of a node (REST and Plugin API).
 */
export const DEFAULTS: Readonly<Record<string, Json>> = {
  visible: true,
  locked: false,
  opacity: 1,
  rotation: 0,
  isMask: false,
  minWidth: null,
  maxWidth: null,
  minHeight: null,
  maxHeight: null,
  boundVariables: {},
  blendMode: "PASS_THROUGH",
};

/** Paint types: their default blendMode is NORMAL (REST Paint, Plugin API Paint), not PASS_THROUGH. */
export const PAINT_TYPES: readonly string[] = [
  "SOLID",
  "GRADIENT_LINEAR",
  "GRADIENT_RADIAL",
  "GRADIENT_ANGULAR",
  "GRADIENT_DIAMOND",
  "IMAGE",
  "VIDEO",
  "PATTERN",
];

/**
 * Effect types (Plugin API Effect, @figma/plugin-typings 1.143.0 plugin-api.d.ts:4343-4642; REST Effect).
 * SHADER is also a paint type (plugin-api.d.ts:4903); here it keeps the node blendMode default only.
 */
export const EFFECT_TYPES: readonly string[] = [
  "DROP_SHADOW",
  "INNER_SHADOW",
  "LAYER_BLUR",
  "BACKGROUND_BLUR",
  "NOISE",
  "TEXTURE",
  "GLASS",
  "SHADER",
];

/**
 * Node types (Plugin API BaseNode and SceneNode, plugin-api.d.ts:12691-12730, TableCellNode :11713; REST adds CANVAS and
 * REGULAR_POLYGON). Rule D applies only to these, paints and effects: other objects with a string "type" (a
 * component property of type BOOLEAN, VARIABLE_ALIAS, a style, a document change) keep every value.
 */
export const NODE_TYPES: readonly string[] = [
  "DOCUMENT",
  "PAGE",
  "CANVAS",
  "SLICE",
  "FRAME",
  "GROUP",
  "COMPONENT_SET",
  "COMPONENT",
  "INSTANCE",
  "BOOLEAN_OPERATION",
  "VECTOR",
  "STAR",
  "LINE",
  "ELLIPSE",
  "POLYGON",
  "REGULAR_POLYGON",
  "RECTANGLE",
  "TEXT",
  "TEXT_PATH",
  "TRANSFORM_GROUP",
  "STICKY",
  "CONNECTOR",
  "SHAPE_WITH_TEXT",
  "CODE_BLOCK",
  "STAMP",
  "WIDGET",
  "EMBED",
  "LINK_UNFURL",
  "MEDIA",
  "SECTION",
  "HIGHLIGHT",
  "WASHI_TAPE",
  "TABLE",
  "TABLE_CELL",
  "SLIDE",
  "SLIDE_ROW",
  "SLIDE_GRID",
  "SLOT",
  "INTERACTIVE_SLIDE_ELEMENT",
];

/** Rule D applies to this object: a node, a paint or an effect (by its string "type"). */
export function isTyped(v: { [k: string]: Json }): boolean {
  const t = v["type"];
  return typeof t === "string" && (NODE_TYPES.includes(t) || PAINT_TYPES.includes(t) || EFFECT_TYPES.includes(t));
}

function isDefault(v: { [k: string]: Json }, k: string, x: Json): boolean {
  if (k === "blendMode" && typeof v["type"] === "string" && PAINT_TYPES.includes(v["type"])) return x === "NORMAL";
  return k in DEFAULTS && JSON.stringify(x) === JSON.stringify(DEFAULTS[k]);
}

/** Rule R: the minimal JSON length of a folded value. */
export const MIN_FOLD = 64;
const REF = "§";

export interface Compacted {
  data: Json;
  /** The dictionary of rule R, or undefined when nothing was folded. */
  dict?: Record<string, Json>;
}

function isObj(v: unknown): v is { [k: string]: Json } {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Rule U: the MCP result of a bridge tool as a plain value (also used by normalizeRaw). */
export function unwrapMcp(r: { [k: string]: Json }): { [k: string]: Json } {
  const content = Array.isArray(r["content"]) ? r["content"] : [];
  const values: Json[] = content.map((b) => {
    // Only a plain text block {type, text}: a block with more fields (annotations, _meta) stays as it is.
    if (isObj(b) && b["type"] === "text" && typeof b["text"] === "string" && Object.keys(b).length === 2) {
      try {
        return JSON.parse(b["text"]) as Json;
      } catch {
        return b["text"];
      }
    }
    return b;
  });
  const out: { [k: string]: Json } = {};
  if (r["isError"] === true) out["isError"] = true;
  if (values.length === 1) out["result"] = values[0] ?? null;
  else out["results"] = values;
  const sc = r["structuredContent"];
  if (sc !== undefined) {
    if (values.length === 1 && JSON.stringify(sc) === JSON.stringify(values[0])) out["sameAsResult"] = true;
    else out["structuredContent"] = sc;
  }
  if (r["_meta"] !== undefined) out["_meta"] = r["_meta"];
  for (const [k, v] of Object.entries(r))
    if (!["content", "isError", "structuredContent", "_meta"].includes(k)) out[`extra:${k}`] = v;
  return out;
}

/** A content block kept as it is by rule U (not a plain text block). */
export function isBlock(v: Json): boolean {
  if (!isObj(v) || typeof v["type"] !== "string") return false;
  if (["image", "audio", "resource", "resource_link"].includes(v["type"])) return true;
  return v["type"] === "text" && typeof v["text"] === "string" && Object.keys(v).length > 2;
}

/** Back from rule U (structuredContent restored; text blocks as JSON values). */
export function rewrapMcp(u: { [k: string]: Json }): { [k: string]: Json } {
  const values: Json[] = "results" in u && Array.isArray(u["results"]) ? u["results"] : [u["result"] ?? null];
  const blocks = values.map((v) =>
    isBlock(v) ? v : { type: "text", text: typeof v === "string" ? v : JSON.stringify(v) },
  );
  const out: { [k: string]: Json } = { content: blocks };
  if (u["isError"] === true) out["isError"] = true;
  if (u["sameAsResult"] === true) out["structuredContent"] = values[0] ?? null;
  else if (u["structuredContent"] !== undefined) out["structuredContent"] = u["structuredContent"];
  if (u["_meta"] !== undefined) out["_meta"] = u["_meta"];
  for (const [k, v] of Object.entries(u)) if (k.startsWith("extra:")) out[k.slice(6)] = v;
  return out;
}

/**
 * Rules I and D on a value (deep). `typed`: the object is the "props" of a typed object of core nodes.get. `coreProps`:
 * rule D also on "props" (core answers only: in a bridge answer "props" is the map of instance properties, where a
 * property can be named "visible").
 */
export function dropNoise(v: Json, typedParent = false, coreProps = true): Json {
  if (Array.isArray(v)) return v.map((x) => dropNoise(x, false, coreProps));
  if (!isObj(v)) return v;
  const typed = typedParent || isTyped(v);
  const out: { [k: string]: Json } = {};
  for (const [k, x] of Object.entries(v)) {
    if (typed && isDefault(v, k, x)) continue;
    // A bridge answer: the props map of a typed object holds instance properties (names such as "type" or "visible"):
    // rule D never touches it.
    if (!coreProps && isTyped(v) && k === "props") {
      out[k] = x;
      continue;
    }
    out[k] = dropNoise(x, coreProps && isTyped(v) && k === "props", coreProps);
  }
  return out;
}

/**
 * The raw value with the noise rules applied (U for bridge results, then I and D): the reference of the field-level
 * check. Every other value of the raw answer must be in the compact answer unchanged.
 */
export function normalizeRaw(raw: Json, bridge: boolean): Json {
  const u = bridge && isObj(raw) && Array.isArray(raw["content"]) ? unwrapMcp(raw) : raw;
  return dropNoise(bridge && isObj(u) ? dropTag(u) : u, false, !bridge);
}

/** Rule I: the "_mcp" tag only at the top of each upstream value (a user field "_mcp" deeper stays). */
function dropTag(u: { [k: string]: Json }): { [k: string]: Json } {
  const strip = (v: Json): Json => {
    if (!isObj(v) || !("_mcp" in v)) return v;
    const rest = { ...v };
    delete rest["_mcp"];
    return rest;
  };
  const out = { ...u };
  if ("result" in out) out["result"] = strip(out["result"] ?? null);
  if (Array.isArray(out["results"])) out["results"] = out["results"].map(strip);
  return out;
}

function escapeStrings(v: Json): Json {
  if (typeof v === "string") return v.startsWith(REF) ? REF + v : v;
  if (Array.isArray(v)) return v.map(escapeStrings);
  if (isObj(v)) {
    const o: { [k: string]: Json } = {};
    for (const [k, x] of Object.entries(v)) o[k] = escapeStrings(x);
    return o;
  }
  return v;
}

/** Rule R. */
export function fold(v: Json, min = MIN_FOLD): Compacted {
  const counts = new Map<string, number>();
  const count = (x: Json): string => {
    const s = JSON.stringify(x);
    if (x !== null && typeof x === "object") {
      if (Array.isArray(x)) x.forEach(count);
      else Object.values(x).forEach(count);
      if (s.length >= min) counts.set(s, (counts.get(s) ?? 0) + 1);
    }
    return s;
  };
  const esc = escapeStrings(v);
  count(esc);
  const ids = new Map<string, string>();
  const dict: Record<string, Json> = {};
  const walk = (x: Json, top: boolean): Json => {
    if (x === null || typeof x !== "object") return x;
    const s = JSON.stringify(x);
    if (!top && (counts.get(s) ?? 0) >= 2) {
      let id = ids.get(s);
      if (id === undefined) {
        id = `${REF}${ids.size + 1}`;
        ids.set(s, id);
        dict[id] = walk(x, true);
      }
      return id;
    }
    if (Array.isArray(x)) return x.map((y) => walk(y, false));
    const o: { [k: string]: Json } = {};
    for (const [k, y] of Object.entries(x)) o[k] = walk(y, false);
    return o;
  };
  const data = walk(esc, false);
  // A folded top value: keep the top itself out of the dictionary.
  return ids.size > 0 ? { data, dict } : { data };
}

/** The compact form of a read result. */
export function compact(raw: Json, bridge: boolean, min = MIN_FOLD): Compacted {
  return fold(normalizeRaw(raw, bridge), min);
}

/** Back from rule R: refs replaced by their dictionary values; escaped strings restored. */
export function expandCompact(data: Json, dict: Record<string, Json> = {}): Json {
  const walk = (x: Json, depth: number): Json => {
    if (depth > 1000) throw new Error("dictionary reference loop");
    if (typeof x === "string") {
      if (x.startsWith(REF + REF)) return x.slice(1);
      if (/^§[0-9]+$/.test(x)) {
        const d = dict[x];
        if (d === undefined) throw new Error(`unknown dictionary reference ${x}`);
        return walk(d, depth + 1);
      }
      return x;
    }
    if (Array.isArray(x)) return x.map((y) => walk(y, depth));
    if (isObj(x)) {
      const o: { [k: string]: Json } = {};
      for (const [k, y] of Object.entries(x)) o[k] = walk(y, depth);
      return o;
    }
    return x;
  };
  return walk(data, 0);
}

/** One leaf of a JSON value: dotted path and value (the field-level check compares these). */
export function leaves(v: Json, p = "$", out: [string, Json][] = []): [string, Json][] {
  if (Array.isArray(v)) {
    if (v.length === 0) out.push([p, []]);
    v.forEach((x, i) => leaves(x, `${p}[${i}]`, out));
  } else if (isObj(v)) {
    const ks = Object.keys(v);
    if (ks.length === 0) out.push([p, {}]);
    // A key that is not a plain name is quoted ("a" > "b" and "a.b" had the same path).
    for (const k of ks)
      leaves(v[k] as Json, /^[A-Za-z_$][\w$]*$/.test(k) ? `${p}.${k}` : `${p}[${JSON.stringify(k)}]`, out);
  } else out.push([p, v]);
  return out;
}

/**
 * Field-level check: every leaf of normalizeRaw(raw) is in expandCompact(compact) with the same value, and the
 * expanded value has no extra leaf. Returns the differences (empty = no loss).
 */
export function lostValues(raw: Json, c: Compacted, bridge: boolean): string[] {
  const want = new Map(leaves(normalizeRaw(raw, bridge)).map(([p, v]) => [p, JSON.stringify(v)]));
  const got = new Map(leaves(expandCompact(c.data, c.dict)).map(([p, v]) => [p, JSON.stringify(v)]));
  const out: string[] = [];
  for (const [p, v] of want) if (got.get(p) !== v) out.push(`${p}: raw ${v}, compact ${got.get(p) ?? "(missing)"}`);
  for (const p of got.keys()) if (!want.has(p)) out.push(`${p}: extra in compact`);
  return out;
}
