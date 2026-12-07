// bindings.audit (read) and bindings.clean (dry-run, or write with --write): variable bindings that the Figma UI does
// not show or that point to a dead target. Kinds come from audits of collections, bindings in instances, missing variables, effects and strokes,
// and from the Plugin API typings (@figma/plugin-typings 1.143.0, plugin-api.d.ts):
//   - paddings, itemSpacing, counterAxisSpacing apply only to HORIZONTAL or VERTICAL auto layout (7888, 8245);
//     counterAxisSpacing only with layoutWrap WRAP (8298) and counterAxisAlignContent AUTO (8241);
//     gridRowGap and gridColumnGap only with layoutMode GRID (8485);
//   - paint.visible (4746), effect.visible (4363); paint and effect bindings: setBoundVariableForPaint (2263),
//     setBoundVariableForEffect (2275) with null unbind; node fields: setBoundVariable(field, null) (6733);
//   - instance.overrides[].overriddenFields: direct overrides only (11512).
import crypto from "node:crypto";
import { CliFailure } from "./errors.ts";
import {
  inTab,
  num,
  readScript,
  str,
  withWrite,
  writeScript,
  type Input,
  type OpHandler,
  type OpResult,
} from "./ops.ts";
import type { OpCtx } from "./ops.ts";
import { pageFileKey } from "./tabs.ts";

export const KINDS = [
  "missing-variable",
  "remote-not-enabled",
  "old-collection",
  "invisible-paint",
  "invisible-effect",
  "no-visible-stroke",
  "inactive-layout",
  "hidden-layer",
] as const;
export type Kind = (typeof KINDS)[number];

/** Kinds that bindings.clean unbinds when --kinds is not given: targets that the UI does not show or that are dead. */
export const DEFAULT_CLEAN_KINDS: readonly Kind[] = [
  "missing-variable",
  "invisible-paint",
  "invisible-effect",
  "no-visible-stroke",
  "inactive-layout",
];

export interface Finding {
  nodeId: string;
  nodeName: string;
  nodeType: string;
  page: string;
  /** fills, strokes, effects, textRangeFills, componentProperties, layoutGrids or a node field (paddingLeft, ...). */
  field: string;
  /** Index in fills, strokes or effects; for textRangeFills the index of the styled text segment. */
  index?: number;
  /** Effect field (color, radius, ...) or component property name. */
  sub?: string;
  variableId: string;
  variableName?: string;
  collection?: string;
  kinds: Kind[];
  location: "own" | "in-instance" | "in-instance-override";
  /** Paint type for fills and strokes (only SOLID paints are cleaned). */
  paintType?: string;
  /** True when the fills or strokes list of the paint also holds a PATTERN paint (not cleaned). */
  paintListHasPattern?: boolean;
}

export interface CleanItem {
  nodeId: string;
  field: string;
  index?: number;
  sub?: string;
  variableId: string;
  kinds: Kind[];
}

/** Node fields that bindings.clean unbinds with setBoundVariable(field, null). Text fields and characters are not. */
export const CLEAN_NODE_FIELDS: readonly string[] = [
  "width",
  "height",
  "minWidth",
  "maxWidth",
  "minHeight",
  "maxHeight",
  "itemSpacing",
  "counterAxisSpacing",
  "paddingLeft",
  "paddingRight",
  "paddingTop",
  "paddingBottom",
  "gridRowGap",
  "gridColumnGap",
  "cornerRadius",
  "topLeftRadius",
  "topRightRadius",
  "bottomLeftRadius",
  "bottomRightRadius",
  "strokeWeight",
  "strokeTopWeight",
  "strokeRightWeight",
  "strokeBottomWeight",
  "strokeLeftWeight",
  "opacity",
  "visible",
];

/** Why a finding is not in the clean plan, or undefined when it is. */
export function skipReason(f: Finding, kinds: readonly Kind[]): string | undefined {
  if (!f.kinds.some((k) => kinds.includes(k))) return "kind not selected";
  if (f.location !== "own") return `${f.location}: change it in the main component`;
  if (f.field === "fills" || f.field === "strokes") {
    if (f.paintType !== "SOLID") return "not a solid paint";
    // The unbind sets the whole paint list again; with a PATTERN paint in it the review found that Figma refuses
    // the list, so the plan leaves such a list alone and says why.
    return f.paintListHasPattern === true
      ? "the paint list holds a PATTERN paint (the unbind would set the whole list)"
      : undefined;
  }
  if (f.field === "effects") return undefined;
  if (CLEAN_NODE_FIELDS.includes(f.field)) return undefined;
  return `field ${f.field} is not cleaned`;
}

/** The clean plan: the findings that bindings.clean would unbind, in a stable order. */
export function cleanPlan(
  findings: Finding[],
  kinds: readonly Kind[],
): { items: CleanItem[]; skipped: Record<string, number> } {
  const items: CleanItem[] = [];
  const skipped: Record<string, number> = {};
  for (const f of findings) {
    const why = skipReason(f, kinds);
    if (why !== undefined) {
      skipped[why] = (skipped[why] ?? 0) + 1;
      continue;
    }
    const it: CleanItem = { nodeId: f.nodeId, field: f.field, variableId: f.variableId, kinds: f.kinds };
    if (f.index !== undefined) it.index = f.index;
    if (f.sub !== undefined) it.sub = f.sub;
    items.push(it);
  }
  const key = (i: CleanItem) => `${i.nodeId}\u0000${i.field}\u0000${i.index ?? ""}\u0000${i.sub ?? ""}`;
  items.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  return { items, skipped };
}

/** Hash of a clean plan (the dry-run gives it; the write needs the same hash). */
/**
 * Hash of the plan; with a page name the id of that page too; with the file key
 * of the tab (a branch plan wrote to the main file).
 */
export function planHash(items: CleanItem[], pageId: string | null = null, fileKey: string | null = null): string {
  const text = pageId === null && fileKey === null ? JSON.stringify(items) : JSON.stringify({ fileKey, pageId, items });
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export function parseKinds(v: unknown, dflt: readonly Kind[] | null): Kind[] | null {
  if (v === undefined || v === null) return dflt === null ? null : [...dflt];
  const list = typeof v === "string" ? v.split(",").map((x) => x.trim()) : v;
  if (!Array.isArray(list) || list.length === 0 || !list.every((k) => KINDS.includes(k as Kind)))
    throw new CliFailure("USAGE", `kinds must be a non-empty list of: ${KINDS.join(", ")}.`);
  return list as Kind[];
}

function strList(v: unknown, name: string): string[] | null {
  if (v === undefined || v === null) return null;
  const list = typeof v === "string" ? v.split(",").map((x) => x.trim()) : v;
  if (!Array.isArray(list) || list.length === 0 || !list.every((x) => typeof x === "string" && x !== ""))
    throw new CliFailure("USAGE", `${name} must be a non-empty list of strings.`);
  return list as string[];
}

// ---------- scripts (run in the page; `figma` and `P` in scope) ----------

/**
 * Audit script. P: { pageName, rootId, currentCollections, kinds, limit, budgetMs, libraryTimeoutMs }. Returns
 * { findings, counts, bindings, nodes, pages, truncated, timedOut, notes }.
 */
/**
 * The one reader of the variable bindings of a node, a script fragment for the page: the audit
 * below and the compact read (compat/src/compact.ts) include it. bindingRefs(node, withRanges) gives one ref
 * { field, variableId, index?, sub?, paintType?, invisible?, pattern?, paint?, start?, end?, of? } for each alias:
 * node fields, paints and their gradient stops, effects, layout grids, text range fills (by styled segment, with
 * their gradient stops) and instance properties (both places of the Plugin API). withRanges (compact read): text
 * field arrays by styled segment (start, end, of = segment count) and the paint and grid index.
 */
export const BINDING_REFS = String.raw`
const BINDING_SKIP = new Set(["fills", "strokes", "effects", "layoutGrids", "textRangeFills", "componentProperties"]);
const BINDING_TEXT = ["fontFamily", "fontSize", "fontStyle", "fontWeight", "letterSpacing", "lineHeight", "paragraphSpacing", "paragraphIndent"];
const aliasId = (a) => (a !== null && typeof a === "object" && !Array.isArray(a) && typeof a.id === "string" ? a.id : undefined);
// Include paths for aliases in shader properties, such as a point color or gradient stop color
// (ShaderProperty values, plugin-api.d.ts 1.143.0). A direct property keeps the old rule.
function propAliases(o, path, out = [], depth = 0) {
  if (depth === 1 || (o && o.type === "VARIABLE_ALIAS")) { const v = aliasId(o); if (v) { out.push([path, v]); return out; } }
  if (depth < 6 && Array.isArray(o)) o.forEach((x, j) => propAliases(x, path + "[" + j + "]", out, depth + 1));
  else if (depth < 6 && o && typeof o === "object") for (const k of Object.keys(o)) propAliases(o[k], path + "." + k, out, depth + 1);
  return out;
}
const bindingRefs = (node, withRanges) => {
  const refs = [];
  const bv = node.boundVariables || {};
  let tsegs = null;
  if (withRanges && node.type === "TEXT" && typeof node.getStyledTextSegments === "function")
    try { tsegs = node.getStyledTextSegments(["boundVariables"]); } catch (e) { tsegs = null; }
  for (const f of Object.keys(bv)) {
    if (BINDING_SKIP.has(f)) continue;
    const a = bv[f];
    if (Array.isArray(a) && tsegs && BINDING_TEXT.includes(f)) {
      for (const sg of tsegs) { const v = aliasId(sg.boundVariables && sg.boundVariables[f]); if (v) refs.push({ field: f, variableId: v, start: sg.start, end: sg.end, of: tsegs.length }); }
      continue;
    }
    for (const al of Array.isArray(a) ? a : [a]) { const v = aliasId(al); if (v) refs.push({ field: f, variableId: v }); }
  }
  for (const pf of ["fills", "strokes"]) {
    const ps = node[pf];
    const pat = Array.isArray(ps) && ps.some((x) => x && x.type === "PATTERN");
    if (Array.isArray(ps)) ps.forEach((p, i) => {
      const c = aliasId(p && p.boundVariables && p.boundVariables.color);
      if (c) refs.push({ field: pf, index: i, variableId: c, paintType: p.type, invisible: p.visible === false, ...(pat ? { pattern: true } : {}) });
      // Shader paint properties (compact read only; the audit findings stay as they were): fills[i].properties.<name>.
      if (withRanges && p && p.properties && typeof p.properties === "object")
        for (const [sub, v] of propAliases(p.properties, "properties")) refs.push({ field: pf, index: i, sub, variableId: v, paintType: p.type });
      // Gradient stops carry their own color bindings (a real file had 47 gradient layers).
      if (p && Array.isArray(p.gradientStops)) p.gradientStops.forEach((st, j) => {
        const sc = aliasId(st && st.boundVariables && st.boundVariables.color);
        if (sc) refs.push({ field: pf, index: i, sub: "gradientStops[" + j + "]", variableId: sc, paintType: p.type, invisible: p.visible === false });
      });
    });
  }
  if (Array.isArray(node.effects)) node.effects.forEach((e, i) => {
    const b = e && e.boundVariables;
    if (b) for (const sub of Object.keys(b)) { const v = aliasId(b[sub]); if (v) refs.push({ field: "effects", index: i, sub, variableId: v, invisible: e.visible === false }); }
    // Shader effect properties (compact read only, as for shader paints): effects[i].properties.<name>.
    if (withRanges && e && e.properties && typeof e.properties === "object")
      for (const [sub, v] of propAliases(e.properties, "properties")) refs.push({ field: "effects", index: i, sub, variableId: v, invisible: e.visible === false });
  });
  // Layout grids: the audit reads the aliases of boundVariables.layoutGrids (its findings stay as they were); the
  // compact read reads each grid with its field (layoutGrids[i].count).
  if (withRanges && Array.isArray(node.layoutGrids)) node.layoutGrids.forEach((g, i) => {
    const b = g && g.boundVariables;
    if (b) for (const sub of Object.keys(b)) { const v = aliasId(b[sub]); if (v) refs.push({ field: "layoutGrids", index: i, sub, variableId: v }); }
  });
  else for (const al of bv.layoutGrids || []) { const v = aliasId(al); if (v) refs.push({ field: "layoutGrids", variableId: v }); }
  // Text range fills: the visibility of a range paint is only in the styled segments (one ref for each
  // bound paint of a segment, index = segment); without them, the aliases of boundVariables.textRangeFills.
  let ranges = null;
  if ((bv.textRangeFills || []).length > 0 && typeof node.getStyledTextSegments === "function") {
    try {
      ranges = [];
      node.getStyledTextSegments(["fills"]).forEach((sg, si) => (sg.fills || []).forEach((p, k) => {
        const at = { index: si, start: sg.start, end: sg.end, paint: k };
        const c = aliasId(p && p.boundVariables && p.boundVariables.color);
        if (c) ranges.push({ field: "textRangeFills", ...at, variableId: c, paintType: p.type, invisible: p.visible === false });
        // Gradient stops of a range paint, as for node fills.
        if (p && Array.isArray(p.gradientStops)) p.gradientStops.forEach((st, j) => {
          const sc = aliasId(st && st.boundVariables && st.boundVariables.color);
          if (sc) ranges.push({ field: "textRangeFills", ...at, sub: "gradientStops[" + j + "]", variableId: sc, paintType: p.type, invisible: p.visible === false });
        });
      }));
      // An alias that no segment paint shows stays a binding.
      const seen = new Set(ranges.map((r) => r.variableId));
      for (const al of bv.textRangeFills || []) { const v = aliasId(al); if (v && !seen.has(v)) ranges.push({ field: "textRangeFills", variableId: v }); }
    } catch (e) { ranges = null; }
  }
  if (ranges) for (const r of ranges) refs.push(r);
  else for (const al of bv.textRangeFills || []) { const v = aliasId(al); if (v) refs.push({ field: "textRangeFills", variableId: v }); }
  // Instance properties: node.boundVariables.componentProperties[key] and componentProperties[key].boundVariables.value.
  const cp = bv.componentProperties || {};
  const seenProps = new Set();
  for (const k of Object.keys(cp)) { const v = aliasId(cp[k]); if (v) { refs.push({ field: "componentProperties", sub: k, variableId: v }); seenProps.add(k); } }
  // The second place of instance property bindings: compact read only, so the audit findings stay as they were.
  if (withRanges && node.type === "INSTANCE") {
    let props = {};
    try { props = node.componentProperties || {}; } catch (e) { props = {}; }
    for (const k of Object.keys(props)) {
      const v = aliasId(props[k] && props[k].boundVariables && props[k].boundVariables.value);
      if (v && !seenProps.has(k)) refs.push({ field: "componentProperties", sub: k, variableId: v });
    }
  }
  return refs;
};
`;

export const AUDIT_SCRIPT =
  BINDING_REFS +
  String.raw`
const t0 = Date.now();
const notes = [];
const LAYOUT_PAD = ["paddingLeft", "paddingRight", "paddingTop", "paddingBottom"];
const STROKE_W = ["strokeWeight", "strokeTopWeight", "strokeRightWeight", "strokeBottomWeight", "strokeLeftWeight"];
let libKeys = null;
try {
  const libs = await Promise.race([
    figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync(),
    new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), P.libraryTimeoutMs)),
  ]);
  libKeys = new Set(libs.map((c) => c.key));
} catch (e) {
  notes.push("library list not available (" + String((e && e.message) || e) + "): kind remote-not-enabled not checked");
}
const vcache = new Map();
let unknownCollections = 0;
const vinfo = async (id) => {
  if (vcache.has(id)) return vcache.get(id);
  let v = null;
  try { v = await figma.variables.getVariableByIdAsync(id); } catch (e) { v = null; }
  let r;
  if (!v) r = { missing: true };
  else {
    let c = null;
    try { c = await figma.variables.getVariableCollectionByIdAsync(v.variableCollectionId); } catch (e) { c = null; }
    r = { name: v.name, remote: v.remote === true, collectionId: v.variableCollectionId,
      collection: c ? c.name : null, collectionKey: c ? c.key : null, collectionUnknown: !c };
    if (!c) unknownCollections++;
  }
  vcache.set(id, r);
  return r;
};
const ovCache = new Map();
const overridesOf = (inst) => {
  if (ovCache.has(inst.id)) return ovCache.get(inst.id);
  const m = new Map();
  try { for (const o of inst.overrides || []) m.set(o.id, new Set(o.overriddenFields || [])); } catch (e) { /* none */ }
  ovCache.set(inst.id, m);
  return m;
};
const OV_FIELD = { textRangeFills: "fills", strokeTopWeight: "stokeTopWeight" };
const location = (node, insts, field) => {
  // An instance node itself takes its fields from the main component, like its sublayers.
  const all = node.type === "INSTANCE" ? insts.concat([node]) : insts;
  if (all.length === 0 || (node.type !== "INSTANCE" && !String(node.id).startsWith("I"))) return "own";
  const name = OV_FIELD[field] || field;
  for (const inst of all) {
    const s = overridesOf(inst).get(node.id);
    if (s && (s.has(name) || s.has("boundVariables"))) return "in-instance-override";
  }
  return "in-instance";
};
const layoutInactive = (node, field) => {
  const lm = node.layoutMode;
  const flex = lm === "HORIZONTAL" || lm === "VERTICAL";
  if (LAYOUT_PAD.includes(field)) return lm === undefined || lm === "NONE";
  if (field === "itemSpacing") return !flex || node.primaryAxisAlignItems === "SPACE_BETWEEN";
  if (field === "counterAxisSpacing") return !flex || node.layoutWrap !== "WRAP" || node.counterAxisAlignContent === "SPACE_BETWEEN";
  if (field === "gridRowGap" || field === "gridColumnGap") return lm !== "GRID";
  return false;
};
const visibleStroke = (node) => Array.isArray(node.strokes) && node.strokes.some((p) => p && p.visible !== false);
const counts = {};
const findings = [];
let bindings = 0, nodes = 0, truncated = false, timedOut = false;
const roots = [];
if (P.rootId) {
  const r = await figma.getNodeByIdAsync(P.rootId);
  if (!r) throw new Error("NOT_FOUND: node " + P.rootId);
  // Ancestors of the root: instances (location) and hidden layers.
  const insts = [];
  let hidden = false;
  let pg = r.parent;
  while (pg && pg.type !== "PAGE") {
    if (pg.type === "INSTANCE") insts.unshift(pg);
    if (pg.visible === false) hidden = true;
    pg = pg.parent;
  }
  roots.push({ node: r, page: pg ? pg.name : (r.type === "PAGE" ? r.name : ""), pageId: pg ? pg.id : (r.type === "PAGE" ? r.id : null), hidden, insts });
} else {
  for (const p of figma.root.children) if (!P.pageName || p.name === P.pageName) roots.push({ node: p, page: p.name, pageId: p.id, hidden: false });
  if (P.pageName && roots.length === 0) throw new Error("NOT_FOUND: page " + P.pageName);
  // A page name must name one page: the write scope is the id of that page.
  if (P.pageName && roots.length > 1) throw new Error("USAGE: " + roots.length + " pages are named " + JSON.stringify(P.pageName) + "; give the page id with --root");
}
const pages = roots.map((r) => r.page);
const pageIds = roots.map((r) => r.pageId);
const stack = roots.map((r) => ({ node: r.node, page: r.page, hidden: r.hidden, insts: r.insts || [] }));
while (stack.length > 0) {
  if (Date.now() - t0 > P.budgetMs) { timedOut = true; break; }
  const { node, page, hidden, insts } = stack.pop();
  nodes++;
  const hiddenHere = hidden || node.visible === false;
  const refs = bindingRefs(node, false);
  for (const r of refs) {
    bindings++;
    const vi = await vinfo(r.variableId);
    const kinds = [];
    if (vi.missing) kinds.push("missing-variable");
    else {
      if (vi.remote && libKeys && vi.collectionKey && !libKeys.has(vi.collectionKey)) kinds.push("remote-not-enabled");
      if (P.currentCollections && !vi.collectionUnknown && ![vi.collection, vi.collectionKey, vi.collectionId].some((x) => x && P.currentCollections.includes(x))) kinds.push("old-collection");
    }
    if ((r.field === "fills" || r.field === "strokes" || r.field === "textRangeFills") && r.invisible) kinds.push("invisible-paint");
    if (r.field === "effects" && r.invisible) kinds.push("invisible-effect");
    if (STROKE_W.includes(r.field) && !visibleStroke(node)) kinds.push("no-visible-stroke");
    if (layoutInactive(node, r.field)) kinds.push("inactive-layout");
    if (hiddenHere && r.field !== "visible") kinds.push("hidden-layer");
    const wanted = P.kinds ? kinds.filter((k) => P.kinds.includes(k)) : kinds;
    if (wanted.length === 0) continue;
    const loc = location(node, insts, r.field);
    for (const k of wanted) counts[k] = (counts[k] || 0) + 1;
    counts["location:" + loc] = (counts["location:" + loc] || 0) + 1;
    if (findings.length >= P.limit) { truncated = true; continue; }
    const f = { nodeId: node.id, nodeName: node.name, nodeType: node.type, page, field: r.field, variableId: r.variableId, kinds: wanted, location: loc };
    if (r.index !== undefined) f.index = r.index;
    if (r.sub !== undefined) f.sub = r.sub;
    if (r.paintType !== undefined) f.paintType = r.paintType;
    if (r.pattern === true) f.paintListHasPattern = true;
    if (!vi.missing) { f.variableName = vi.name; if (vi.collection) f.collection = vi.collection; }
    findings.push(f);
  }
  const kids = "children" in node && node.children ? node.children : [];
  const nextInsts = node.type === "INSTANCE" ? insts.concat([node]) : insts;
  for (let i = kids.length - 1; i >= 0; i--) stack.push({ node: kids[i], page, hidden: hiddenHere, insts: nextInsts });
}
if (unknownCollections > 0) notes.push(unknownCollections + " variable collection(s) could not be read: kinds old-collection and remote-not-enabled not checked for them");
if (timedOut) notes.push("time budget reached after " + nodes + " nodes: the audit is partial; give --page-name or --root");
return { findings, counts, bindings, nodes, pages, pageIds, truncated, timedOut, notes };
`;

/** Unbind script (class write). P: { items }. Each item is checked against the current binding before the unbind. */
export const UNBIND_SCRIPT = String.raw`
let unbound = 0, already = 0, failed = 0;
const problems = [];
// The kind of each item is checked again right before the unbind (the editor can change
// the file between the scan and the write, for example swap two paints of the same variable).
const flex = (n) => n.layoutMode === "HORIZONTAL" || n.layoutMode === "VERTICAL";
const layoutInactive = (n, f) => {
  if (["paddingLeft", "paddingRight", "paddingTop", "paddingBottom"].includes(f)) return n.layoutMode === undefined || n.layoutMode === "NONE";
  if (f === "itemSpacing") return !flex(n) || n.primaryAxisAlignItems === "SPACE_BETWEEN";
  if (f === "counterAxisSpacing") return !flex(n) || n.layoutWrap !== "WRAP" || n.counterAxisAlignContent === "SPACE_BETWEEN";
  if (f === "gridRowGap" || f === "gridColumnGap") return n.layoutMode !== "GRID";
  return false;
};
// The node must still be in the scope of the plan (a node moved to another page).
const inScope = (n) => {
  const sc = P.scope || {};
  for (let x = n; x; x = x.parent) {
    if (sc.rootId && x.id === sc.rootId) return true;
    if (x.type === "PAGE") return !sc.rootId && (!sc.pageName || x.name === sc.pageName) && (!sc.pageId || x.id === sc.pageId);
  }
  return false;
};
const hiddenUp = (n) => { for (let x = n; x && x.type !== "PAGE"; x = x.parent) if (x.visible === false) return true; return false; };
const holdsNow = (k, n, it, target) => {
  if (k === "invisible-paint" || k === "invisible-effect") return target !== undefined && target.visible === false;
  if (k === "no-visible-stroke") return !(Array.isArray(n.strokes) && n.strokes.some((p) => p && p.visible !== false));
  if (k === "inactive-layout") return layoutInactive(n, it.field);
  if (k === "hidden-layer") return hiddenUp(n);
  return false; // remote-not-enabled, old-collection: not cleaned (clean refuses these kinds); fail closed
};
// The kinds of the plan that hold now; missing-variable needs the one await of the check.
const stillDead = async (n, it, target, curId) => {
  const held = [];
  for (const k of it.kinds)
    if (k === "missing-variable" ? (await figma.variables.getVariableByIdAsync(curId)) === null : holdsNow(k, n, it, target)) held.push(k);
  if (held.length === 0) throw new Error("changed since the plan: no planned kind holds now");
  return held;
};
// After the last await: read the array again and check its element without an await, so
// that an edit made during the wait is neither lost nor overwritten. Only a kind that held after the await counts, and
// A node kind is checked again on the fresh element (a paint shown during the variable lookup).
const syncHolds = (n, it, target, held) =>
  held.some((k) => k === "missing-variable" || holdsNow(k, n, it, target));
const freshItem = (n, it, field, held) => {
  const arr = n[field];
  const x = Array.isArray(arr) ? arr[it.index] : undefined;
  const cur = x && x.boundVariables && (field === "effects" ? x.boundVariables[it.sub] : x.boundVariables.color);
  if (!x || !cur || cur.id !== it.variableId || !syncHolds(n, it, x, held)) throw new Error("changed since the plan: the item changed during the check");
  // Again after the last await: the node can leave the scope during the kind check.
  if (!inScope(n)) throw new Error("the node is outside the scope of the plan now");
  return { arr, x };
};
const LIST_CHANGED = "no binding at this index now: the list changed since the plan or another edit removed it; run the dry-run again";
for (let i = 0; i < P.items.length; i++) {
  const it = P.items[i];
  try {
    const n = await figma.getNodeByIdAsync(it.nodeId);
    if (!n) throw new Error("node not found");
    if (!inScope(n)) throw new Error("the node is outside the scope of the plan now");
    if (it.field === "fills" || it.field === "strokes") {
      const ps = n[it.field];
      const p = Array.isArray(ps) ? ps[it.index] : undefined;
      if (!p) throw new Error("no paint at index " + it.index);
      const cur = p.boundVariables && p.boundVariables.color;
      // A paint list item without its binding is not proved "already": the list can have changed its order since the
      // plan. The caller runs the dry-run again.
      if (!cur) throw new Error(LIST_CHANGED);
      if (cur.id !== it.variableId) throw new Error("bound to another variable now");
      if (p.type !== "SOLID") throw new Error("not a solid paint");
      const held = await stillDead(n, it, p, cur.id);
      const f = freshItem(n, it, it.field, held);
      if (f.x.type !== "SOLID") throw new Error("not a solid paint");
      const copy = f.arr.slice();
      copy[it.index] = figma.variables.setBoundVariableForPaint(f.x, "color", null);
      n[it.field] = copy;
    } else if (it.field === "effects") {
      const es = n.effects;
      const e = Array.isArray(es) ? es[it.index] : undefined;
      if (!e) throw new Error("no effect at index " + it.index);
      const cur = e.boundVariables && e.boundVariables[it.sub];
      if (!cur) throw new Error(LIST_CHANGED);
      if (cur.id !== it.variableId) throw new Error("bound to another variable now");
      const held = await stillDead(n, it, e, cur.id);
      const f = freshItem(n, it, "effects", held);
      const copy = f.arr.slice();
      copy[it.index] = figma.variables.setBoundVariableForEffect(f.x, it.sub, null);
      n.effects = copy;
    } else {
      const cur = n.boundVariables && n.boundVariables[it.field];
      if (!cur) { already++; continue; }
      if (Array.isArray(cur) || cur.id !== it.variableId) throw new Error("bound to another variable now");
      const held = await stillDead(n, it, undefined, cur.id);
      const now = n.boundVariables && n.boundVariables[it.field];
      if (!now || Array.isArray(now) || now.id !== it.variableId || !syncHolds(n, it, undefined, held)) throw new Error("changed since the plan: the item changed during the check");
      if (!inScope(n)) throw new Error("the node is outside the scope of the plan now");
      n.setBoundVariable(it.field, null);
    }
    unbound++;
  } catch (e) {
    failed++;
    problems.push({ index: i, reason: String((e && e.message) || e).slice(0, 200) });
  }
}
return { unbound, already, failed, problems };
`;

// ---------- operations ----------

interface AuditOut {
  findings: Finding[];
  counts: Record<string, number>;
  bindings: number;
  nodes: number;
  pages: string[];
  pageIds: (string | null)[];
  truncated: boolean;
  timedOut: boolean;
  notes: string[];
}

/** pageName and rootId; an empty value is refused ("" meant all pages). */
function scope(i: Input): { pageName: string | null; rootId: string | null } {
  const pageName = str(i, "pageName", false);
  const rootId = str(i, "rootId", false);
  for (const [k, v] of [
    ["pageName", pageName],
    ["rootId", rootId],
  ] as const)
    if (v !== undefined && v.trim() === "") throw new CliFailure("USAGE", `${k} must not be empty.`);
  // One scope (with both, the root was used and the page was not checked).
  if (pageName !== undefined && rootId !== undefined)
    throw new CliFailure("USAGE", "Give --page-name or --root, not both (a page id is a --root).");
  return { pageName: pageName ?? null, rootId: rootId ?? null };
}

/** Scan budget: at most 100 s, below the 120 s limit of a script, so that a partial answer can come back. */
function budgetSec(i: Input): number {
  const b = num(i, "budgetSec", 90, 1);
  if (b > 100) throw new CliFailure("USAGE", "budgetSec must be at most 100 (a script stops after 120 s).");
  return b;
}

function auditParams(i: Input, kinds: Kind[] | null, limit: number): Record<string, unknown> {
  return {
    ...scope(i),
    currentCollections: strList(i["currentCollections"], "currentCollections"),
    kinds,
    limit,
    budgetMs: budgetSec(i) * 1000,
    libraryTimeoutMs: 15_000,
  };
}

const notFound = (e: unknown): never => {
  if (e instanceof CliFailure && /NOT_FOUND/.test(e.message))
    throw new CliFailure("NOT_FOUND", e.message.replace(/^.*NOT_FOUND:\s*/, ""));
  if (e instanceof CliFailure && /USAGE: \d+ pages are named/.test(e.message))
    throw new CliFailure("USAGE", e.message.replace(/^.*USAGE:\s*/, ""));
  throw e;
};

async function audit(ctx: OpCtx, i: Input): Promise<OpResult> {
  scope(i);
  budgetSec(i);
  return inTab(ctx, i, async (t) =>
    readScript(t, AUDIT_SCRIPT, auditParams(i, parseKinds(i["kinds"], null), num(i, "limit", 5000, 1)), {
      maxBytes: 20 << 20,
    }).catch(notFound),
  );
}

/** Kinds that bindings.clean accepts: the unbind checks each of them again on the node right before the change. */
export const CLEANABLE_KINDS: readonly Kind[] = [...DEFAULT_CLEAN_KINDS, "hidden-layer"];

async function clean(ctx: OpCtx, i: Input): Promise<OpResult> {
  const kinds = parseKinds(i["kinds"], DEFAULT_CLEAN_KINDS) ?? [...DEFAULT_CLEAN_KINDS];
  const bad = kinds.filter((k) => !CLEANABLE_KINDS.includes(k));
  if (bad.length > 0)
    throw new CliFailure(
      "USAGE",
      `bindings clean does not unbind ${bad.join(", ")} (a property of the variable, not of the node); use bindings audit and a rebind.`,
    );
  const sc = scope(i);
  if (i["write"] === true && sc.pageName === null && sc.rootId === null)
    throw new CliFailure("USAGE", "bindings clean --write needs --page-name or --root.");
  return inTab(ctx, i, async (t) => {
    // The file key of the page before the audit; it must be the same after it.
    const keyBefore = (await pageFileKey(t)) ?? t.key;
    // The full list of findings of the selected kinds (no limit: the plan must see every item).
    const a = (await readScript(t, AUDIT_SCRIPT, auditParams(i, kinds, 1_000_000), { maxBytes: 64 << 20 }).catch(
      notFound,
    )) as AuditOut;
    if (a.timedOut)
      throw new CliFailure(
        "USAGE",
        `The scan reached its time budget after ${a.nodes} nodes; give a smaller --root or --page-name. Nothing was written.`,
        { mayHaveApplied: false },
      );
    const plan = cleanPlan(a.findings, kinds);
    // The page of the scan by its id: in the hash and in the write scope.
    const pageId = sc.pageName !== null ? (a.pageIds[0] ?? null) : null;
    // The file that the page shows (the tab key comes from the requested URL); the same file
    // before and after the audit.
    const keyAfter = (await pageFileKey(t)) ?? t.key;
    if (keyAfter !== keyBefore)
      throw new CliFailure(
        "CONFIRM_INVALID",
        `The page changed from file ${keyBefore} to ${keyAfter} during the scan. Nothing was written.`,
        { mayHaveApplied: false },
      );
    // With --root the root id is the scope of the hash.
    const hash = planHash(plan.items, pageId ?? (sc.rootId !== null ? `root:${sc.rootId}` : null), keyAfter);
    const base = { kinds, planHash: hash, items: plan.items, skipped: plan.skipped, nodes: a.nodes, notes: a.notes };
    if (i["write"] !== true) return { dryRun: true, ...base };
    const given = str(i, "planHash", false);
    if (given === undefined)
      throw new CliFailure("USAGE", "bindings clean --write needs --plan-hash <hash of the dry-run>.", {
        mayHaveApplied: false,
      });
    if (given !== hash)
      throw new CliFailure(
        "CONFIRM_INVALID",
        "The plan changed since the dry-run. Run the dry-run again. Nothing was written.",
        {
          reason: "plan changed",
          planHash: hash,
          mayHaveApplied: false,
        },
      );
    // The scanned file is the file of the write: before any version; withWrite and the in-page
    // check of the write script hold the same key after it.
    if (keyAfter !== str(i, "expectFileKey", false))
      throw new CliFailure(
        "CONFIRM_INVALID",
        `The scan read file ${keyAfter}, the write names ${str(i, "expectFileKey", false) ?? "no file"}. Nothing was written.`,
        { mayHaveApplied: false },
      );
    if (plan.items.length === 0) return { dryRun: false, ...base, unbound: 0, already: 0, failed: 0, problems: [] };
    return withWrite(t, i, "bindings.clean", async (w) => {
      const r = await writeScript(w, UNBIND_SCRIPT, { items: plan.items, scope: { ...sc, pageId } });
      const c = r.result as { unbound: number; already: number; failed: number; problems: unknown[] };
      return {
        data: { dryRun: false, ...base, ...c, localChanges: r.localChanges },
        summary: `unbound ${c.unbound}, already ${c.already}, failed ${c.failed} (plan ${hash})`,
        scriptSha256: r.sha,
      };
    });
  });
}

export const BINDINGS_OPS: OpHandler[] = [
  {
    id: "bindings.audit",
    run: audit,
  },
  {
    id: "bindings.clean",
    run: clean,
  },
];
