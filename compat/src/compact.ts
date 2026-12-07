import { BINDING_REFS } from "../../src/bindings.ts";
// Compact read of a node tree (own tool figma_cli_read). Prior art, read before this design (2026-12-03):
//  - figma-mcp-go 0.1.3 (MIT) get_design_context: depth-limited tree, detail minimal (id/name/type/bounds, ~5 %
//    tokens), compact (+fills/strokes/opacity, ~30 %), full; dedupe_components collapses instances to a stub
//    (strings of its binary, .cache/figma-headless-cli/third-party/packs/vkhanhqui-figma-mcp-go-0.1.3);
//  - Framelink figma-developer-mcp 0.13.2 (MIT): drops invisible nodes, keeps style values once in globalVars.styles and
//    names Figma styles by their name (dist/chunk-F7NB5NCX.js);
//  - figma-console-mcp: verbosity summary/standard/full and depth on figma_get_file_data and figma_get_variables;
//  - figdiff (figdiff): Inspect projection, CSS-like values, no ids (detail "inspect", src/figdiff.ts).
// Here: depth, detail minimal | compact | full, invisible nodes dropped (count kept), default values dropped (no
// opacity 1, no radius 0, no empty paint list, no FIXED sizing (HUG for text), no MIN alignment), variables and styles by NAME with one
// shared dictionary (name -> id) for writes, instances as a stub (component + properties) unless detail full, and an
// optional text outline. Ids stay in minimal/compact/full: an agent needs them to write.

/** Body of a read script (core readScript: `P` = params, `figma` = the read-only membrane). */
export const COMPACT_SCRIPT =
  BINDING_REFS +
  `
const D = P.detail;
const dict = { variables: {}, styles: {} };
const varCache = new Map();
const styleCache = new Map();
let hidden = 0, nodes = 0, truncated = false;
const r = (v) => Math.round(v * 100) / 100;
const hex = (c, a) => {
  const h = (x) => Math.round(x * 255).toString(16).padStart(2, "0");
  const alpha = a === undefined ? 1 : a;
  return "#" + h(c.r) + h(c.g) + h(c.b) + (alpha < 1 ? h(alpha) : "");
};
// Key of an instance property: the name without "#<id>", unless two properties of the node share that name.
// When Figma allows two properties with the same name, use the full key in both o.props and vars.props.
const propKey = (n, k) => {
  const short = k.replace(/#[^#]*$/, "");
  const all = Object.keys(n.componentProperties || {});
  return all.filter((x) => x.replace(/#[^#]*$/, "") === short).length > 1 ? k : short;
};
const varName = async (id) => {
  if (varCache.has(id)) return varCache.get(id);
  let name = id;
  try {
    const v = await figma.variables.getVariableByIdAsync(id);
    if (v) {
      const c = await figma.variables.getVariableCollectionByIdAsync(v.variableCollectionId);
      // Short name: the variable name; the collection is in the dictionary. A clash keeps the collection prefix.
      name = v.name;
      const prev = dict.variables[name];
      if (prev && prev.id !== v.id) name = (c ? c.name + "/" : "") + v.name;
      if (dict.variables[name] && dict.variables[name].id !== v.id) name = name + "#" + v.id;
      dict.variables[name] = { id: v.id, type: v.resolvedType, collection: c ? c.name : null };
    }
  } catch (e) { /* keep the id */ }
  varCache.set(id, name);
  return name;
};
const styleName = async (id) => {
  if (!id || typeof id !== "string") return null;
  if (styleCache.has(id)) return styleCache.get(id);
  let name = id;
  try {
    const s = await figma.getStyleByIdAsync(id);
    if (s) {
      // One dictionary key per id: a second style with the same name gets "#<id>".
      name = s.name;
      if (dict.styles[name] && dict.styles[name].id !== s.id) name = s.name + "#" + s.id;
      dict.styles[name] = { id: s.id, type: s.type };
    }
  } catch (e) { /* keep the id */ }
  styleCache.set(id, name);
  return name;
};
const paint = async (p) => {
  if (!p || p.visible === false) return null;
  const bv = p.boundVariables && p.boundVariables.color;
  if (bv && bv.id) return "var(" + (await varName(bv.id)) + ")";
  if (p.type === "SOLID") return hex(p.color, p.opacity);
  if (p.type && p.type.startsWith("GRADIENT")) return p.type.toLowerCase() + "(" + (p.gradientStops || []).map((s) => hex(s.color, s.color.a)).join(" ") + ")";
  if (p.type === "IMAGE") return "image(" + (p.scaleMode || "FILL").toLowerCase() + ")";
  return p.type.toLowerCase();
};
const paints = async (n, field, styleField) => {
  const sid = n[styleField];
  if (typeof sid === "string" && sid.length > 0) return ["style(" + (await styleName(sid)) + ")"];
  const list = n[field];
  if (!Array.isArray(list)) return undefined;
  const out = [];
  for (const p of list) { const s = await paint(p); if (s) out.push(s); }
  return out.length > 0 ? out : undefined;
};
// One reader of bindings (src/bindings.ts BINDING_REFS, shared with the audit). vars has one key per
// binding place: the field ("width", "fontSize"), with the segment range for text ("fontSize[0-3]"; the field alone
// when one variable covers the whole text), the paint path for gradient stops ("fills[0].gradientStops[1]"), effects
// ("effects[0].radius"), grids ("layoutGrids[0]"), text range fills ("text[0-3].fills[1]", with its stops) and
// instance properties ("props.Label"). A paint color binding stays in the fill list as var(name).
const bound = async (n) => {
  const o = {};
  const byField = new Map();
  for (const ref of bindingRefs(n, true)) {
    const name = await varName(ref.variableId);
    let key;
    // A paint color binding is a key too: the fill list can show a style or leave out a hidden paint.
    if (ref.field === "fills" || ref.field === "strokes")
      key = ref.field + "[" + ref.index + "]" + (ref.sub !== undefined ? "." + ref.sub : ".color");
    else if (ref.field === "effects") key = "effects[" + ref.index + "]." + ref.sub;
    else if (ref.field === "layoutGrids") key = "layoutGrids[" + ref.index + "]." + ref.sub;
    else if (ref.field === "componentProperties") key = "props." + propKey(n, ref.sub);
    else if (ref.field === "textRangeFills")
      key = ref.start !== undefined ? "text[" + ref.start + "-" + ref.end + "].fills[" + ref.paint + "]" + (ref.sub ? "." + ref.sub : "") : "textRangeFills";
    else if (ref.start !== undefined) {
      const l = byField.get(ref.field) || [];
      l.push({ ref, name });
      byField.set(ref.field, l);
      continue;
    } else key = ref.field;
    if (o[key] === undefined) o[key] = name;
    else if (o[key] !== name) o[key] = [].concat(o[key], name);
  }
  // Text fields by segment: the field alone when every segment has one variable, else one key per bound segment.
  for (const [f, l] of byField) {
    if (l.length === l[0].ref.of && l.every((x) => x.ref.variableId === l[0].ref.variableId)) o[f] = l[0].name;
    else for (const x of l) o[f + "[" + x.ref.start + "-" + x.ref.end + "]"] = x.name;
  }
  const same = (ks, to) => { const v = o[ks[0]]; if (v !== undefined && ks.every((k) => o[k] === v)) { for (const k of ks) delete o[k]; o[to] = v; } };
  same(["topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius"], "radius");
  same(["paddingTop", "paddingRight", "paddingBottom", "paddingLeft"], "padding");
  same(["paddingLeft", "paddingRight"], "paddingX");
  same(["paddingTop", "paddingBottom"], "paddingY");
  return Object.keys(o).length > 0 ? o : undefined;
};
// The raw plain values of a node that the print may drop: they are part of the dedupe key, so a field that the
// print drops (an image hash, a binding place) can not make two different nodes "same".
// Style fields of text segments (Plugin API StyledTextSegment). Each field is read alone: a field that this Figma
// version does not know throws and is skipped, and the others stay in the key.
const SEGMENT_FIELDS = ["fontName", "fontSize", "fontWeight", "fontStyle", "textDecoration", "textDecorationStyle",
  "textDecorationOffset", "textDecorationThickness", "textDecorationColor", "textDecorationSkipInk", "textCase",
  "lineHeight", "letterSpacing", "fills", "textStyleId", "fillStyleId", "listOptions", "listSpacing", "indentation",
  "paragraphIndent", "paragraphSpacing", "textWrapStyle", "hyperlink", "openTypeFeatures", "boundVariables",
  "textStyleOverrides"];
const rawKey = (n) => {
  try {
    // Text segments without their characters: other texts of the same structure stay "same" (texts are listed apart).
    // Positions only when a field has more than one segment (where the range of a style is part of the look).
    let segs = null;
    if (n.type === "TEXT" && typeof n.getStyledTextSegments === "function") {
      segs = {};
      for (const f of SEGMENT_FIELDS) {
        let all;
        try { all = n.getStyledTextSegments([f]); } catch (e) { continue; }
        segs[f] = all.map((g) => (all.length > 1 ? [g.start, g.end, g[f]] : [g[f]]));
      }
    }
    return JSON.stringify([n.fills, n.strokes, n.effects, n.layoutGrids, n.boundVariables, n.componentProperties, segs]) || "";
  } catch (e) {
    // No key: the node is never "same" as another (fail closed).
    return "unreadable:" + n.id;
  }
};
// Sibling dedupe (as figma-mcp-go dedupe_components, but for any repeated sibling structure): a sibling with the same
// shape as an earlier sibling (all fields but ids and texts) becomes { id, same: <first id>, texts }.
// id and text are left out only at the node level. A property or binding named "text" or "id" stays.
const strip = (o) => {
  const c = {};
  for (const k of Object.keys(o)) if (k !== "id" && k !== "text") c[k] = k === "children" ? o.children.map(strip) : o[k];
  return c;
};
const RAW = new WeakMap();
const rawOf = (o) => [RAW.get(o) ?? null, (o.children || []).map(rawOf)];
const shapeOf = (o) => JSON.stringify([strip(o), rawOf(o)]);
const textsOf = (o, out) => { if (typeof o.text === "string") out.push(o.text); for (const c of o.children || []) textsOf(c, out); return out; };
const dedupe = (kids) => {
  const first = new Map();
  return kids.map((k) => {
    if (!k.children) return k;
    const s = shapeOf(k);
    const f = first.get(s);
    if (f === undefined) { first.set(s, k.id); return k; }
    return { id: k.id, same: f, texts: textsOf(k, []) };
  });
};
const walk = async (n, depth) => {
  if (nodes >= P.maxNodes) { truncated = true; return null; }
  if (!P.includeHidden && n.visible === false) { hidden++; return null; }
  nodes++;
  const o = { id: n.id, type: n.type, name: n.name };
  if (P.dedupe) RAW.set(o, rawKey(n)); // the raw values themselves, not a hash (no collisions)
  if ("width" in n && n.type !== "PAGE") { o.w = r(n.width); o.h = r(n.height); }
  if (D === "full" && "x" in n) { o.x = r(n.x); o.y = r(n.y); }
  if (D !== "minimal") {
    if (n.layoutMode && n.layoutMode !== "NONE") {
      const l = { mode: n.layoutMode };
      if (n.itemSpacing) l.gap = r(n.itemSpacing);
      const pad = [n.paddingTop, n.paddingRight, n.paddingBottom, n.paddingLeft].map((x) => r(x || 0));
      if (pad.some((x) => x)) l.pad = pad.every((x) => x === pad[0]) ? pad[0] : pad;
      if (n.primaryAxisAlignItems && n.primaryAxisAlignItems !== "MIN") l.main = n.primaryAxisAlignItems;
      if (n.counterAxisAlignItems && n.counterAxisAlignItems !== "MIN") l.cross = n.counterAxisAlignItems;
      if (n.layoutWrap === "WRAP") l.wrap = true;
      o.layout = l;
    }
    // One default left out per node type: HUG for text (the usual text sizing), FIXED for the others (a FIXED
    // text and a HUG text of the same size must stay apart).
    const dflt = n.type === "TEXT" ? "HUG" : "FIXED";
    if (n.layoutSizingHorizontal && n.layoutSizingHorizontal !== dflt) o.sizeH = n.layoutSizingHorizontal;
    if (n.layoutSizingVertical && n.layoutSizingVertical !== dflt) o.sizeV = n.layoutSizingVertical;
    if (n.layoutPositioning === "ABSOLUTE") o.absolute = true;
    const f = await paints(n, "fills", "fillStyleId");
    // Default left out: black text.
    if (f && !(n.type === "TEXT" && f.length === 1 && f[0] === "#000000")) o.fill = f;
    const s = await paints(n, "strokes", "strokeStyleId");
    if (s) { o.stroke = s; if (n.strokeWeight && n.strokeWeight !== 1) o.strokeWeight = typeof n.strokeWeight === "number" ? n.strokeWeight : "mixed"; }
    if (typeof n.cornerRadius === "number" && n.cornerRadius !== 0) o.radius = r(n.cornerRadius);
    else if (n.cornerRadius !== undefined && typeof n.cornerRadius !== "number") o.radius = [n.topLeftRadius, n.topRightRadius, n.bottomRightRadius, n.bottomLeftRadius];
    if (typeof n.opacity === "number" && n.opacity !== 1) o.opacity = r(n.opacity);
    if (n.type === "TEXT") {
      o.text = n.characters.length > P.maxText ? n.characters.slice(0, P.maxText) + "…" : n.characters;
      if (n.name === n.characters) delete o.name;
      const ts = typeof n.textStyleId === "string" && n.textStyleId ? await styleName(n.textStyleId) : null;
      if (ts) o.textStyle = ts;
      else if (typeof n.fontSize === "number") o.font = (typeof n.fontName === "object" ? n.fontName.family + " " + n.fontName.style : "mixed") + " " + r(n.fontSize);
    }
    if (n.type === "INSTANCE") {
      try { const m = await n.getMainComponentAsync(); if (m) o.component = m.parent && m.parent.type === "COMPONENT_SET" ? m.parent.name + " / " + m.name : m.name; } catch (e) { /* no main */ }
      const props = Object.create(null);
      for (const [k, v] of Object.entries(n.componentProperties || {})) props[propKey(n, k)] = v.value;
      if (Object.keys(props).length > 0) o.props = props;
    }
    if (n.type === "COMPONENT" && n.parent && n.parent.type === "COMPONENT_SET") o.variant = n.variantProperties;
    const b = await bound(n);
    if (b) o.vars = b;
    if (D === "full") {
      if (Array.isArray(n.effects) && n.effects.length > 0) o.effects = n.effects.filter((e) => e.visible !== false).map((e) => e.type.toLowerCase() + (e.radius ? " " + e.radius : ""));
      if (n.clipsContent) o.clip = true;
      if (n.constraints) o.constraints = n.constraints.horizontal + "/" + n.constraints.vertical;
      if (typeof n.description === "string" && n.description) o.description = n.description;
    }
  }
  const stub = n.type === "INSTANCE" && D !== "full";
  if ("children" in n && n.children.length > 0) {
    if (depth > 0 && !stub) {
      const kids = [];
      for (const c of n.children) { const k = await walk(c, depth - 1); if (k) kids.push(k); }
      if (kids.length > 0) o.children = P.dedupe ? dedupe(kids) : kids;
    } else o.childCount = n.children.length;
  }
  return o;
};
const root = P.nodeId ? await figma.getNodeByIdAsync(P.nodeId) : figma.currentPage;
if (!root) throw new Error("NOT_FOUND: node " + P.nodeId);
const tree = await walk(root, P.depth);
return { tree, dictionary: dict, stats: { nodes, hidden, truncated } };
`;

export interface CompactNode {
  id: string;
  type: string;
  name?: string;
  children?: CompactNode[];
  [k: string]: unknown;
}

/** A scalar as text, other values as JSON. */
const str = (x: unknown): string => (typeof x === "string" || typeof x === "number" ? String(x) : JSON.stringify(x));

/** Text outline: one line per node, indent 2 per level; the same facts as the JSON in a shorter syntax. */
export function outline(n: CompactNode, indent = 0): string[] {
  const pad = " ".repeat(indent);
  if (typeof n["same"] === "string")
    return [`${pad}#${n.id} = #${n["same"]} texts=${JSON.stringify(n["texts"] ?? [])}`];
  const parts: string[] = [n.name !== undefined ? `${n.type} "${n.name}" #${n.id}` : `${n.type} #${n.id}`];
  if (typeof n["w"] === "number") parts.push(`${String(n["w"])}x${String(n["h"])}`);
  if (typeof n["text"] === "string") parts.push(JSON.stringify(n["text"]));
  const l = n["layout"] as Record<string, unknown> | undefined;
  if (l !== undefined)
    parts.push(
      [
        str(l["mode"]),
        l["gap"] !== undefined ? `gap${str(l["gap"])}` : "",
        l["pad"] !== undefined
          ? `pad${Array.isArray(l["pad"]) ? (l["pad"] as number[]).join(",") : str(l["pad"])}`
          : "",
        l["main"] !== undefined ? `main=${str(l["main"])}` : "",
        l["cross"] !== undefined ? `cross=${str(l["cross"])}` : "",
        l["wrap"] === true ? "wrap" : "",
      ]
        .filter(Boolean)
        .join(" "),
    );
  const skip = new Set(["id", "type", "name", "w", "h", "children", "text", "layout"]);
  for (const [k, v] of Object.entries(n)) {
    if (skip.has(k)) continue;
    if (Array.isArray(v) && v.every((x) => typeof x === "string")) parts.push(`${k}=${v.join(",")}`);
    else if (v !== null && typeof v === "object")
      parts.push(
        `${k}{${Object.entries(v as Record<string, unknown>)
          .map(([a, b]) => `${a}=${typeof b === "string" ? b : JSON.stringify(b)}`)
          .join(",")}}`,
      );
    else parts.push(`${k}=${typeof v === "string" ? v : JSON.stringify(v)}`);
  }
  const lines = [`${pad}${parts.join(" ")}`];
  for (const c of n.children ?? []) lines.push(...outline(c, indent + 2));
  return lines;
}
