// Facts from the file for the UI gates: the plan binds them, the confirm reads them again
// before the click, and after the click they verify the result. The interface text is not a source of these facts.
//
// Sources:
// - Plugin API in the file tab (live, sees multiplayer edits at once): a content digest of nodes, styles and variables,
//   and the publish status of each local asset (getPublishStatusAsync: @figma/plugin-typings 1.143.0
//   plugin-api.d.ts:9597 components and styles, :12001 variables, :12208 variable collections).
// - REST API (token FIGMA_ACCESS_TOKEN, scope file_versions:read and file_content:read): the version list with ids
//   (GET /v1/files/:key/versions) and the document of a version (GET /v1/files/:key?version=<id>).
import { assertPollTime, pollDeadline, pollTimeLeft } from "./deadline.ts";
export { assertPollTime } from "./deadline.ts";
import { restToken as modeToken } from "./rest.ts";
import crypto from "node:crypto";

/**
 * In-page helpers (body of an async function; `figma` in scope). The digest of a node is the JSON of a fixed property
 * list for the node and each descendant (depth first, with the depth), with ids of local variables and styles replaced
 * by their names (a branch and its main file must give the same digest for the same content). Node ids are not in the
 * digest, for the same reason. The layers panel expansion state (ContainerMixin.expanded) is UI state and can
 * differ in a new tab for identical document content.
 */
export const DIGEST_LIB = `
const PROPS = ["type","name","visible","locked","x","y","width","height","rotation","opacity","blendMode","isMask",
  "maskType","fills","strokes","strokeWeight","strokeTopWeight","strokeBottomWeight","strokeLeftWeight",
  "strokeRightWeight","strokeAlign","strokeCap","strokeJoin","strokeMiterLimit","dashPattern","effects",
  "cornerRadius","topLeftRadius","topRightRadius","bottomLeftRadius","bottomRightRadius","cornerSmoothing",
  "clipsContent","layoutMode","layoutWrap","primaryAxisSizingMode","counterAxisSizingMode","primaryAxisAlignItems",
  "counterAxisAlignItems","counterAxisAlignContent","paddingLeft","paddingRight","paddingTop","paddingBottom",
  "itemSpacing","counterAxisSpacing","itemReverseZIndex","strokesIncludedInLayout","layoutAlign","layoutGrow",
  "layoutPositioning","layoutSizingHorizontal","layoutSizingVertical","minWidth","maxWidth","minHeight","maxHeight",
  "constraints","layoutGrids","gridStyleId","characters","fontName","fontSize","fontWeight","textAlignHorizontal",
  "textAlignVertical","textAutoResize","textTruncation","maxLines","textCase","textDecoration","letterSpacing",
  "lineHeight","paragraphIndent","paragraphSpacing","fillStyleId","strokeStyleId","effectStyleId","textStyleId",
  "boundVariables","componentProperties","componentPropertyReferences","variantProperties","description",
  "descriptionMarkdown",
  "documentationLinks","vectorPaths","vectorNetwork","pointCount","innerRadius","arcData","booleanOperation",
  "exportSettings","reactions","explicitVariableModes","overflowDirection","numberOfFixedChildren","backgrounds",
  "guides","flowStartingPoints","prototypeBackgrounds","isExposedInstance","exposedInstances",
  "annotations","handleMirroring","sectionContentsHidden","devStatus","relativeTransform","textDecorationStyle",
  "textDecorationOffset","textDecorationThickness","textDecorationColor","textDecorationSkipInk","hangingPunctuation",
  "hangingList","listSpacing","textWrapStyle","leadingTrim","openTypeFeatures","targetAspectRatio","gridRowCount",
  "gridColumnCount","gridRowGap","gridColumnGap","gridRowSizes","gridColumnSizes","gridRowAnchorIndex",
  "gridColumnAnchorIndex","gridRowSpan","gridColumnSpan","gridChildHorizontalAlign","gridChildVerticalAlign"];
// All fields of StyledTextSegment (plugin-api.d.ts:5561-5680, typings 1.143.0) except characters, start, end.
const SEGMENT_FIELDS = ["fontSize","fontName","fontWeight","fontStyle","textDecoration","textDecorationStyle",
  "textDecorationOffset","textDecorationThickness","textDecorationColor","textDecorationSkipInk","textCase","lineHeight",
  "letterSpacing","fills","textStyleId","fillStyleId","listOptions","listSpacing","indentation","paragraphIndent",
  "paragraphSpacing","textWrapStyle","hyperlink","openTypeFeatures","boundVariables","textStyleOverrides"];
let NAMES = null;
async function idNames() {
  if (NAMES !== null) return NAMES;
  const m = new Map();
  const cols = await figma.variables.getLocalVariableCollectionsAsync();
  const colName = new Map(cols.map((c) => [c.id, c.name]));
  for (const c of cols) m.set(c.id, "collection:" + c.name);
  for (const v of await figma.variables.getLocalVariablesAsync())
    m.set(v.id, "variable:" + colName.get(v.variableCollectionId) + "/" + v.name);
  for (const s of await localStyles()) m.set(s.id, "style:" + s.type + "/" + s.name);
  NAMES = m;
  return m;
}
// Unambiguous names: a name that two ids share becomes { name, key }. This also applies to the publish, remote asset, and export digests. The export digest uses journal format 3.
// VARIABLES_DIGEST keeps idNames(): its journaled lines have no format field; the ids digest covers the ids.
let UNIQUE = null;
async function uniqueNames() {
  if (UNIQUE !== null) return UNIQUE;
  const m = await idNames();
  const count = new Map();
  for (const n of m.values()) count.set(n, (count.get(n) || 0) + 1);
  // No same-name items: the names themselves (SAME_NAMES compares the maps).
  if (![...count.values()].some((c) => c > 1)) {
    UNIQUE = m;
    return m;
  }
  const keys = new Map();
  {
    for (const c of await figma.variables.getLocalVariableCollectionsAsync()) keys.set(c.id, c.key);
    for (const v of await figma.variables.getLocalVariablesAsync()) keys.set(v.id, v.key);
    for (const st of await localStyles()) keys.set(st.id, st.key);
  }
  const out = new Map();
  // An object, not a text: no real name can give the same JSON ("Accent:<key>" was a real name).
  for (const [id, n] of m) out.set(id, count.get(n) > 1 ? { name: n, key: keys.get(id) || id } : n);
  UNIQUE = out;
  return out;
}
async function localStyles() {
  return [...(await figma.getLocalPaintStylesAsync()), ...(await figma.getLocalTextStylesAsync()),
    ...(await figma.getLocalEffectStylesAsync()), ...(await figma.getLocalGridStylesAsync())];
}
function canon(v, m) {
  if (typeof v === "symbol") return "<mixed>";
  if (typeof v === "string") return m.has(v) ? m.get(v) : v;
  if (v === null || typeof v !== "object") return typeof v === "function" ? undefined : v;
  if (ArrayBuffer.isView(v)) return "<bytes " + v.byteLength + ">";
  if (Array.isArray(v)) return v.map((x) => canon(x, m));
  const out = {};
  for (const k of Object.keys(v).sort()) {
    const x = canon(v[k], m);
    if (x !== undefined) out[k] = x;
  }
  return out;
}
function read(n, k) {
  try { return n[k]; } catch (e) { return "<error>"; }
}
function nodeRow(n, depth, m) {
  const row = { depth };
  for (const k of PROPS) if (k in n) row[k] = canon(read(n, k), m);
  if (n.type === "COMPONENT_SET" || (n.type === "COMPONENT" && !(n.parent && n.parent.type === "COMPONENT_SET")))
    row.componentPropertyDefinitions = canon(read(n, "componentPropertyDefinitions"), m);
  if (n.type === "TEXT") {
    try { row.segments = canon(n.getStyledTextSegments(SEGMENT_FIELDS), m); } catch (e) { row.segments = "<error>"; }
  }
  return row;
}
// Identify a local main component by its name path and a remote one by its key.
// A swap to a look-alike component from another library changes the digest.
async function mainRef(x, m) {
  try {
    const mc = await x.getMainComponentAsync();
    if (!mc) return null;
    const set = mc.parent && mc.parent.type === "COMPONENT_SET" ? mc.parent : null;
    // Local ones also by key: two local components can have the same name.
    return mc.remote ? "remote:" + mc.key : "local:" + (set ? set.name + "/" : "") + mc.name + ":" + mc.key;
  } catch (e) {
    return "<error>";
  }
}
async function subtreeRows(n, m) {
  const rows = [];
  const walk = async (x, d) => {
    const row = nodeRow(x, d, m);
    if (x.type === "INSTANCE") row.mainComponent = await mainRef(x, m);
    rows.push(row);
    if ("children" in x) for (const c of x.children) await walk(c, d + 1);
  };
  await walk(n, 0);
  return rows;
}
async function sha(s) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, 32);
}
function styleRow(s, m) {
  const row = { type: s.type, name: s.name };
  // All fields of PaintStyle, TextStyle, EffectStyle, GridStyle and PublishableMixin (plugin-api.d.ts:9548, 12782-12900,
  // typings 1.143.0) except id, key, remote, consumers.
  for (const k of ["description","descriptionMarkdown","documentationLinks","paints","effects","layoutGrids","fontName",
    "fontSize","letterSpacing","lineHeight","leadingTrim","paragraphIndent","paragraphSpacing","textWrapStyle",
    "listSpacing","hangingPunctuation","hangingList","textCase","textDecoration","boundVariables"])
    if (k in s) row[k] = canon(read(s, k), m);
  return row;
}
// The override values of an extended collection, by variable name and mode name (Figma keeps them
// in variableOverrides, not in valuesByMode; ExtendedVariableCollection, plugin-api.d.ts:12263-12293, typings 1.143.0).
// Only in the digests that are not journaled with the old formula (DOC_DIGEST, the publish digests) and in the new ids
// digest: VARIABLES_DIGEST and EXPORT_DIGEST keep their formula, so journal lines of earlier versions stay valid.
function extensionOf(c, m, modeName) {
  if (c.isExtension !== true) return undefined;
  const ov = {};
  try {
    const all = c.variableOverrides || {};
    for (const vid of Object.keys(all)) {
      const per = {};
      for (const mid of Object.keys(all[vid] || {})) per[modeName.get(mid) || mid] = canon(all[vid][mid], m);
      // A name of uniqueNames() can be an object: as a key its JSON.
      const nm = m.has(vid) ? m.get(vid) : vid;
      ov[typeof nm === "string" ? nm : JSON.stringify(nm)] = per;
    }
  } catch (e) {
    return { extends: canon(read(c, "parentVariableCollectionId"), m), overrides: "<error>" };
  }
  return { extends: canon(read(c, "parentVariableCollectionId"), m), overrides: canon(ov, m) };
}
// Rows with the collection id and the variable ids (two collections can have the same name, so a
// reader must not find a row by name). The ids are not in the row: the digest of a branch equals that of its main.
async function variableRowsById(m, withExt) {
  const cols = await figma.variables.getLocalVariableCollectionsAsync();
  const vars = await figma.variables.getLocalVariablesAsync();
  const out = [];
  for (const c of [...cols].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const modeName = new Map(c.modes.map((x) => [x.modeId, x.name]));
    const vs = [...vars].filter((v) => v.variableCollectionId === c.id).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const row = {
      collection: c.name,
      hidden: c.hiddenFromPublishing,
      modes: c.modes.map((x) => x.name),
      variables: vs.map((v) => {
        const values = {};
        for (const id of Object.keys(v.valuesByMode)) values[modeName.get(id) || id] = canon(v.valuesByMode[id], m);
        return { name: v.name, type: v.resolvedType, hidden: v.hiddenFromPublishing, scopes: canon(v.scopes, m),
          description: v.description, codeSyntax: canon(v.codeSyntax, m), values };
      }),
    };
    const ext = withExt ? extensionOf(c, m, modeName) : undefined;
    if (ext !== undefined) Object.assign(row, ext);
    out.push({ id: c.id, row, varIds: vs.map((v) => v.id) });
  }
  return out;
}
async function variableRows(m, withExt = false) {
  return (await variableRowsById(m, withExt)).map((x) => x.row);
}
// Restore without REST: the digest of the same file
// before and after must see every node property and node ids (a look-alike copy of a node, a changed prototype
// setting such as overlayBackgroundInteraction). The JSON_REST_V1 export of each page is the REST node JSON (the REST
// restore compares the REST document); local styles with their ids complete it. Raw ids, no name replacement.
async function exportDigest() {
  const none = new Map();
  const pages = [];
  for (const p of figma.root.children) pages.push(canon(await p.exportAsync({ format: "JSON_REST_V1" }), none));
  const m = await uniqueNames();
  const styles = (await localStyles()).map((s) => ({ id: s.id, ...styleRow(s, m) }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const [cols, vars] = await variableIdRows(none, false);
  return { digest: await sha(JSON.stringify([pages, styles, cols, vars])), pages: pages.length };
}
// Include local collection and variable IDs so the digest changes when a variable is deleted and recreated with the
// same name and value. REST omits unbound variables, and name digests omit IDs.
async function variableIdRows(none, withExt) {
  // Plain copies first: the read membrane refuses array methods on Plugin API arrays (live 2026-12-06).
  const cols = [...(await figma.variables.getLocalVariableCollectionsAsync())]
    .map((c) => canon({ id: c.id, name: c.name, modes: c.modes, defaultModeId: c.defaultModeId, hidden: c.hiddenFromPublishing,
      // An extended collection: its parent and its override values with raw ids (not in the
      // export digest of format 2).
      ...(withExt && c.isExtension === true ? { parent: read(c, "parentVariableCollectionId"), overrides: read(c, "variableOverrides") } : {}) }, none))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const vars = [...(await figma.variables.getLocalVariablesAsync())]
    .map((v) => canon({ id: v.id, name: v.name, collection: v.variableCollectionId, type: v.resolvedType,
      values: v.valuesByMode, scopes: v.scopes, codeSyntax: v.codeSyntax, description: v.description,
      hidden: v.hiddenFromPublishing }, none))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return [cols, vars];
}
async function docDigest() {
  const m = await uniqueNames();
  let nodes = 0;
  const pages = [];
  for (const p of figma.root.children) {
    const rows = await subtreeRows(p, m);
    nodes += rows.length;
    pages.push(rows);
  }
  const styles = (await localStyles()).map((s) => styleRow(s, m))
    .sort((a, b) => (a.type + a.name < b.type + b.name ? -1 : a.type + a.name > b.type + b.name ? 1 : 0));
  // With extended collections: DOC_DIGEST is not journaled.
  const variables = await variableRows(m, true);
  return {
    digest: await sha(JSON.stringify([pages, styles, variables])),
    pages: pages.length,
    nodes,
    styles: styles.length,
    variables: variables.reduce((a, c) => a + c.variables.length, 0),
  };
}
async function remoteAssets() {
  const m = await uniqueNames();
  const seen = new Map();
  const put = (a) => { if (!seen.has(a.kind + "|" + a.key)) seen.set(a.kind + "|" + a.key, a); };
  const aliasIds = new Set();
  const collect = (v) => {
    if (Array.isArray(v)) v.forEach(collect);
    else if (v && typeof v === "object") {
      if (v.type === "VARIABLE_ALIAS" && typeof v.id === "string") aliasIds.add(v.id);
      else for (const k of Object.keys(v)) collect(v[k]);
    }
  };
  const styleIds = new Set();
  for (const lv of await figma.variables.getLocalVariablesAsync()) collect(lv.valuesByMode);
  for (const p of figma.root.children) {
    for (const n of p.findAll(() => true)) {
      collect(read(n, "boundVariables"));
      for (const k of ["fillStyleId","strokeStyleId","effectStyleId","textStyleId","gridStyleId"]) {
        const id = k in n ? read(n, k) : undefined;
        if (typeof id === "string" && id !== "") styleIds.add(id);
      }
      if (n.type === "INSTANCE") {
        const mc = await n.getMainComponentAsync();
        if (mc && mc.remote) {
          const set = mc.parent && mc.parent.type === "COMPONENT_SET" ? mc.parent : null;
          const c = set || mc;
          put({ kind: set ? "component set" : "component", key: c.key, name: c.name,
            digest: await sha(JSON.stringify(await subtreeRows(c, m))) });
        }
      }
    }
  }
  for (const id of styleIds) {
    const s = await figma.getStyleByIdAsync(id);
    if (s && s.remote) put({ kind: "style", key: s.key, name: s.name, digest: await sha(JSON.stringify(styleRow(s, m))) });
  }
  for (const id of aliasIds) {
    const v = await figma.variables.getVariableByIdAsync(id);
    if (!v || !v.remote) continue;
    const c = await figma.variables.getVariableCollectionByIdAsync(v.variableCollectionId);
    put({ kind: "variable", key: v.key, name: v.name, collection: c ? c.name : "",
      // All published fields of the variable, not only the values.
      digest: await sha(JSON.stringify(canon({ name: v.name, type: v.resolvedType, values: v.valuesByMode,
        description: v.description, scopes: v.scopes, codeSyntax: v.codeSyntax, hidden: v.hiddenFromPublishing }, m))) });
  }
  return [...seen.values()].sort((a, b) => (a.kind + a.key < b.kind + b.key ? -1 : a.kind + a.key > b.kind + b.key ? 1 : 0));
}
// digests false: statuses and keys only, digest "" (the result check of an unpublish; the digests of a large library
// take minutes).
async function libraryAssets(digests = true) {
  const m = digests ? await uniqueNames() : undefined;
  const dg = async (f) => (digests ? await sha(JSON.stringify(await f())) : "");
  const out = [];
  const comps = figma.root.findAllWithCriteria({ types: ["COMPONENT_SET", "COMPONENT"] });
  for (const c of comps) {
    if (c.type === "COMPONENT" && c.parent && c.parent.type === "COMPONENT_SET") continue;
    // REST lists each published variant by its own key: the set carries the keys of its variants (not bound).
    const variants = c.type === "COMPONENT_SET" ? { variantKeys: c.children.filter((v) => v.type === "COMPONENT").map((v) => v.key) } : {};
    out.push({ kind: c.type === "COMPONENT_SET" ? "component set" : "component", id: c.id, key: c.key, name: c.name,
      status: await c.getPublishStatusAsync(), hidden: /^[._]/.test(c.name),
      digest: await dg(() => subtreeRows(c, m)), ...variants });
  }
  for (const s of await localStyles())
    out.push({ kind: "style " + s.type.toLowerCase(), id: s.id, key: s.key, name: s.name, status: await s.getPublishStatusAsync(),
      hidden: /^[._]/.test(s.name), digest: await dg(() => styleRow(s, m)) });
  const rows = digests ? await variableRowsById(m, true) : [];
  const none = new Map();
  const cols = await figma.variables.getLocalVariableCollectionsAsync();
  const vars = await figma.variables.getLocalVariablesAsync();
  for (const c of cols) {
    // By id, not by name; an extended collection adds its parent and overrides.
    const r = rows.find((x) => x.id === c.id);
    const row = r ? r.row : undefined;
    // The raw override values with the ids of alias targets too (two variables with the same
    // name in two collections with the same name get the same name in the rows).
    const ext = digests && row && row.extends !== undefined
      ? { extends: row.extends, overrides: row.overrides, raw: canon(read(c, "variableOverrides"), none) } : {};
    out.push({ kind: "variable collection", id: c.id, name: c.name, status: await c.getPublishStatusAsync(),
      hidden: c.hiddenFromPublishing, digest: await dg(() => ({ collection: c.name, modes: row ? row.modes : [], ...ext })) });
    for (const v of vars.filter((x) => x.variableCollectionId === c.id)) {
      const i = r ? r.varIds.indexOf(v.id) : -1;
      const vr = i >= 0 ? row.variables[i] : undefined;
      // With the raw values: an alias target by id.
      out.push({ kind: "variable", id: v.id, name: c.name + "/" + v.name, status: await v.getPublishStatusAsync(),
        hidden: c.hiddenFromPublishing || v.hiddenFromPublishing,
        digest: await dg(() => [vr || null, canon(v.valuesByMode, none)]) });
    }
  }
  return out;
}
`;

/** Digest of the local variables only (collections, modes, values): journaled with each version that figma-headless-cli saves. */
export const VARIABLES_DIGEST = `${DIGEST_LIB}\nreturn await sha(JSON.stringify(await variableRows(await idNames())));`;
/** Digest of the local collections and variables with their ids and values. */
export const VARIABLE_IDS_DIGEST = `${DIGEST_LIB}\nreturn await sha(JSON.stringify(await variableIdRows(new Map(), true)));`;
/** Content digest of the whole file (pages, nodes, local styles, local variables). */
export const DOC_DIGEST = `${DIGEST_LIB}\nreturn await docDigest();`;
/** Digest of the same file for a restore without REST: JSON_REST_V1 export of each page and local styles, with ids. */
export const EXPORT_DIGEST = `${DIGEST_LIB}\nreturn await exportDigest();`;
/** True when the file has same-name collections, variables or styles (document digest formats 2 and 3 differ then). */
export const SAME_NAMES = `${DIGEST_LIB}\nreturn (await uniqueNames()) !== (await idNames());`;
/** Local publishable assets with publish status and a content digest each. */
export const LIBRARY_ASSETS = `${DIGEST_LIB}\nreturn await libraryAssets();`;
/** The same local assets with publish status and keys only (digest ""): the result check of an unpublish. */
export const LIBRARY_STATUSES = `${DIGEST_LIB}\nreturn await libraryAssets(false);`;
/** Remote (library) assets that the file uses, with a content digest each, and the content digest of the file. */
export const REMOTE_ASSETS = `${DIGEST_LIB}\nreturn { assets: await remoteAssets(), doc: await docDigest() };`;

export interface RemoteAsset {
  kind: "component" | "component set" | "style" | "variable";
  key: string;
  name: string;
  /** Variables only: the name of the collection. */
  collection?: string;
  digest: string;
}

/** Remote assets that an update item names: by name, and for variables also by collection name. */
export function updateHits(item: { name: string }, assets: RemoteAsset[]): RemoteAsset[] {
  return assets.filter((a) => a.name === item.name || (a.kind === "variable" && a.collection === item.name));
}

/**
 * Plan check of the update list: each item must name remote assets of the file;
 * at most one component, component set or style (two libraries with the same name are ambiguous: the panel shows the
 * library, the Plugin API does not). Returns the problems; an empty list means the items can be verified.
 */
export function updateProblems(items: { name: string }[], assets: RemoteAsset[]): string[] {
  const out: string[] = [];
  for (const it of items) {
    const hits = updateHits(it, assets);
    const nonVar = hits.filter((h) => h.kind !== "variable");
    if (hits.length === 0) out.push(`"${it.name}": no remote asset with this name in the file`);
    else if (nonVar.length > 1)
      out.push(
        `"${it.name}": ${nonVar.length} remote assets with this name (${nonVar.map((h) => h.key).join(", ")}): ambiguous`,
      );
  }
  return out;
}

/**
 * Accept-updates result check: each remote asset that an item names (before the click) must still be in the file
 * and its digest must differ from the digest before the click. Returns the items that are not proved.
 */
export function notUpdated(items: { name: string }[], before: RemoteAsset[], after: RemoteAsset[]): string[] {
  const now = new Map(after.map((a) => [`${a.kind}|${a.key}`, a.digest]));
  const out: string[] = [];
  for (const it of items) {
    const hits = updateHits(it, before);
    if (hits.length === 0) out.push(`"${it.name}": no remote asset with this name in the file`);
    for (const h of hits) {
      const d = now.get(`${h.kind}|${h.key}`);
      if (d === undefined) out.push(`"${it.name}" (${h.kind} ${h.key}): not in the file after the click`);
      else if (d === h.digest) out.push(`"${it.name}" (${h.kind} ${h.key}): not changed`);
    }
  }
  return out;
}

/**
 * Components and styles that no update item names but that changed after the click outside the plan.
 * Skip variable changes because a component update can bring its variables.
 */
export function unplannedChanges(items: { name: string }[], before: RemoteAsset[], after: RemoteAsset[]): string[] {
  const named = new Set(items.flatMap((it) => updateHits(it, before)).map((a) => `${a.kind}|${a.key}`));
  const now = new Map(after.map((a) => [`${a.kind}|${a.key}`, a.digest]));
  return before
    .filter((a) => a.kind !== "variable" && !named.has(`${a.kind}|${a.key}`))
    .filter((a) => now.has(`${a.kind}|${a.key}`) && now.get(`${a.kind}|${a.key}`) !== a.digest)
    .map((a) => `${a.kind} "${a.name}" (${a.key}): changed but not in the plan`);
}

/**
 * Publish time of remote components and styles through REST (GET /v1/components/:key, /v1/styles/:key: updated_at).
 * A new publish of the library between plan and confirm changes it. Variables have no such REST answer
 * (scope file_variables:read is missing): they give null.
 */
export async function remotePublishTimes(
  assets: RemoteAsset[],
  token: string,
  fetcher: FetchJson = fetchJson,
): Promise<[string, string, string | null][]> {
  const out: [string, string, string | null][] = [];
  for (const a of assets) {
    if (a.kind === "variable") {
      out.push([a.kind, a.key, null]);
      continue;
    }
    const path = a.kind === "style" ? "styles" : a.kind === "component set" ? "component_sets" : "components";
    const body = (await fetcher(`https://api.figma.com/v1/${path}/${encodeURIComponent(a.key)}`, token)) as {
      meta?: { updated_at?: unknown };
    };
    const t = body.meta?.updated_at;
    if (typeof t !== "string") throw new Error(`REST ${path}/${a.key} without updated_at`);
    out.push([a.kind, a.key, t]);
  }
  return out;
}

export interface DocDigest {
  digest: string;
  pages: number;
  nodes: number;
  styles: number;
  variables: number;
}

export type PublishStatus = "UNPUBLISHED" | "CURRENT" | "CHANGED";

export interface LibraryAsset {
  kind: string;
  id: string;
  name: string;
  status: PublishStatus;
  /** Not published by Figma: a name that starts with "." or "_", or hidden from publishing. */
  hidden: boolean;
  digest: string;
  /** Components, component sets and styles: the library key (REST lists published assets by key). */
  key?: string;
  /**
   * Component sets: the keys of their variants. REST lists each published variant by its own key; the variants are not
   * assets of their own here (the set holds them). Part of the bind (assetBind), in layer order.
   */
  variantKeys?: string[];
}

/** A published component, component set or style of the library file (REST). */
export interface PublishedRef {
  kind: "component" | "component set" | "style";
  key: string;
  name: string;
}

/**
 * Published components, component sets and styles of a file (GET /v1/files/:key/components, /component_sets, /styles;
 * checked live 2026-12-04: the published test button is listed by key). REST has no published variables (scope).
 */
export async function restPublished(
  fileKey: string,
  token: string,
  fetcher: FetchJson = fetchJson,
): Promise<PublishedRef[]> {
  const out: PublishedRef[] = [];
  for (const [path, field, kind] of [
    ["components", "components", "component"],
    ["component_sets", "component_sets", "component set"],
    ["styles", "styles", "style"],
  ] as const) {
    const body = (await fetcher(`https://api.figma.com/v1/files/${encodeURIComponent(fileKey)}/${path}`, token)) as {
      meta?: Record<string, { key?: unknown; name?: unknown }[] | undefined>;
    };
    const list = body.meta?.[field];
    if (!Array.isArray(list)) throw new Error(`REST ${path} without meta.${field}`);
    for (const x of list)
      if (typeof x.key === "string") out.push({ kind, key: x.key, name: typeof x.name === "string" ? x.name : "" });
  }
  return out.sort((a, b) => (a.kind + a.key < b.kind + b.key ? -1 : a.kind + a.key > b.kind + b.key ? 1 : 0));
}

/**
 * Published components and styles that are no longer in the file: a publish removes them from the library.
 */
export function removedPublished(published: PublishedRef[], local: LibraryAsset[]): PublishedRef[] {
  // A hidden local asset (name with . or _) is unpublished by the next publish too; the variants of a hidden set too.
  return notInFile(
    published,
    local.filter((a) => !a.hidden),
  );
}

/**
 * Published components, component sets and styles whose key is not in the file: not the key of a local asset and not
 * the key of a variant of a local component set (REST lists each published variant by its own key).
 */
export function notInFile(published: PublishedRef[], local: LibraryAsset[]): PublishedRef[] {
  const keys = new Set<string>();
  for (const a of local) {
    if (a.key !== undefined) keys.add(a.key);
    for (const k of a.variantKeys ?? []) keys.add(k);
  }
  return published.filter((p) => !keys.has(p.key));
}

/** Assets that a publish sends: not hidden, status UNPUBLISHED (new) or CHANGED. */
export function toPublish(assets: LibraryAsset[]): LibraryAsset[] {
  return assets.filter((a) => !a.hidden && a.status !== "CURRENT");
}

/** Assets that an unpublish removes: status CURRENT or CHANGED (published). */
export function toUnpublish(assets: LibraryAsset[]): LibraryAsset[] {
  return assets.filter((a) => a.status !== "UNPUBLISHED");
}

/** Items of a plan from assets (kind, name, change). */
export function assetItems(
  assets: LibraryAsset[],
  change: (a: LibraryAsset) => string,
): { name: string; kind: string; change: string }[] {
  return assets.map((a) => ({ name: a.name, kind: a.kind, change: change(a) }));
}

/**
 * The bind of a library gate: every local asset (also the ones that the action does not send) with status and digest,
 * sorted by kind and id. Any edit of an asset between plan and confirm changes it.
 */
export function assetBind(assets: LibraryAsset[]): [string, string, string, string, boolean, string][] {
  return assets
    .map((a): [string, string, string, string, boolean, string] => [
      a.kind,
      // The variant keys decide which published variants a plan lists (removedPublished, notInFile); an exact copy of a
      // variant has a new key but the same digest. Layer order, as the rows of the set digest: variants that swap
      // content, names and places give the same digest, but not the same keys in this order.
      `${a.id}${a.key !== undefined ? `|${a.key}` : ""}${a.variantKeys !== undefined ? `|${a.variantKeys.join(",")}` : ""}`,
      a.name,
      a.status,
      a.hidden,
      a.digest,
    ])
    .sort((x, y) => (x[0] + x[1] < y[0] + y[1] ? -1 : x[0] + x[1] > y[0] + y[1] ? 1 : 0));
}

/**
 * Publish result check: every planned asset (by kind and id) must now be CURRENT and still have the planned digest
 * (the published content is the planned content). Returns the ones that are not (missing assets count as not done).
 */
export function notPublished(planned: LibraryAsset[], now: LibraryAsset[]): string[] {
  const byId = new Map(now.map((a) => [`${a.kind}|${a.id}`, a]));
  const out: string[] = [];
  for (const p of planned) {
    const n = byId.get(`${p.kind}|${p.id}`);
    if (n?.status !== "CURRENT") out.push(`${p.kind} "${p.name}": ${n?.status ?? "missing"}`);
    else if (n.digest !== p.digest) out.push(`${p.kind} "${p.name}": CURRENT, but its content changed after the plan`);
  }
  return out;
}

/**
 * Unpublish result check: every asset that was published must now be UNPUBLISHED. An asset that is gone from the file
 * counts only when REST no longer lists its key (restKeys: the keys that REST lists after the click); else it is not
 * proved.
 */
export function stillPublished(planned: LibraryAsset[], now: LibraryAsset[], restKeys?: Set<string>): string[] {
  const byId = new Map(now.map((a) => [`${a.kind}|${a.id}`, a]));
  const out: string[] = [];
  for (const p of planned) {
    const n = byId.get(`${p.kind}|${p.id}`);
    if (n !== undefined) {
      if (n.status !== "UNPUBLISHED") out.push(`${p.kind} "${p.name}": ${n.status}`);
    } else if (p.key === undefined || restKeys === undefined || restKeys.has(p.key))
      out.push(`${p.kind} "${p.name}": gone from the file, unpublish not proved`);
  }
  return out;
}

/** Text of a read error for a result check. */
export function readError(e: unknown): string {
  return `read failed: ${e instanceof Error ? (e.message.split("\n")[0] ?? "") : String(e)}`;
}

/**
 * Calls fn until ok(value) or the time is over. Returns the last value and whether ok was reached. No sleep and no new
 * read (assertPollTime) after the deadline; a read that runs at the deadline ends normally.
 */
export async function pollUntil<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  opts: { timeoutMs: number; intervalMs: number; sleep?: (ms: number) => Promise<void>; now?: () => number },
  /**
   * The value of a read that threw (for example while the editor reloads after a restore, live 2026-12-04:
   * PLUGIN_API_UNAVAILABLE). Without it an error ends the poll; with it the poll goes on until the time is over.
   */
  fallback?: (error: unknown) => T,
): Promise<{ value: T; ok: boolean; tries: number }> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const t0 = now();
  const left = (): number => opts.timeoutMs - (now() - t0);
  let tries = 0;
  for (;;) {
    let value: T;
    try {
      value = await pollDeadline.run({ left }, fn);
    } catch (e) {
      if (fallback === undefined) throw e;
      value = fallback(e);
    }
    tries++;
    if (ok(value)) return { value, ok: true, tries };
    const rest = left();
    if (rest <= 0) return { value, ok: false, tries };
    await sleep(Math.min(opts.intervalMs, rest));
    // No new pass after the deadline; a pass exactly at the deadline still runs.
    if (left() < 0) return { value, ok: false, tries };
  }
}

// ---------- REST (versions) ----------

export interface RestVersion {
  id: string;
  createdAt: string;
  label: string | null;
  description: string | null;
}

export type FetchJson = (url: string, token: string) => Promise<unknown>;

export const fetchJson: FetchJson = (url, token) => fetchJsonWith(url, token);

/**
 * GET with the token. A 429 answer waits Retry-After (at most 60 s, else 10 s) and tries again, up to 3 times (REST rate
 * limits, Tier 1-3). One deadline of 60 s for all tries, 429 waits included
 *; inside a gate poll also the poll deadline: no request after it, and the timeout is at most the
 * time left.
 */
export async function fetchJsonWith(
  url: string,
  token: string,
  deps: { fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<unknown> {
  const f = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const end = now() + 60_000;
  for (let i = 0; ; i++) {
    assertPollTime(`REST ${new URL(url).pathname}`);
    const left = Math.min(end - now(), pollTimeLeft() ?? Infinity);
    if (left <= 0) throw new Error(`REST timeout for ${new URL(url).pathname}`);
    const r = await f(url, { headers: { "X-Figma-Token": token }, signal: AbortSignal.timeout(left) });
    if (r.status === 429 && i < 3) {
      const sec = Number(r.headers.get("retry-after"));
      const wait = (Number.isFinite(sec) && sec > 0 ? Math.min(sec, 60) : 10) * 1000;
      // The wait must fit into both deadlines; else the 429 fails at once.
      if (now() + wait < end && wait < (pollTimeLeft() ?? Infinity)) {
        await sleep(wait);
        continue;
      }
    }
    if (!r.ok) throw new Error(`REST ${r.status} for ${new URL(url).pathname}`);
    return r.json();
  }
}

/**
 * Token for the REST checks (src/rest.ts: undefined in mode "no-token" or without a token; NEEDS_TOKEN in mode "token"
 * without a token). Without it the gates use the page facts and report the checks that need REST as unverified.
 */
export function restToken(): string | undefined {
  return modeToken("the REST checks of the gates");
}

/** All versions of a file (GET /v1/files/:key/versions, page by page, at most maxPages pages of 50). */
export async function restVersions(
  fileKey: string,
  token: string,
  fetcher: FetchJson = fetchJson,
  maxPages = 40,
): Promise<{ versions: RestVersion[]; complete: boolean }> {
  const out: RestVersion[] = [];
  let next: string | undefined = `https://api.figma.com/v1/files/${encodeURIComponent(fileKey)}/versions?page_size=50`;
  for (let i = 0; i < maxPages && next !== undefined; i++) {
    const body = (await fetcher(next, token)) as {
      versions?: { id?: unknown; created_at?: unknown; label?: unknown; description?: unknown }[];
      pagination?: { next_page?: unknown };
    };
    for (const v of body.versions ?? [])
      if (typeof v.id === "string")
        out.push({
          id: v.id,
          createdAt: typeof v.created_at === "string" ? v.created_at : "",
          label: typeof v.label === "string" ? v.label : null,
          description: typeof v.description === "string" ? v.description : null,
        });
    const np = body.pagination?.next_page;
    // End of the list: no next page. An empty page with a next page goes on (the page cap stops it).
    if (np === undefined || np === null) next = undefined;
    // Only a next page of the same API host and path is followed. Any other next page is not the end: the list is
    // incomplete (a relative next_page gave complete: true).
    else if (
      typeof np === "string" &&
      np.startsWith(`https://api.figma.com/v1/files/${encodeURIComponent(fileKey)}/versions?`)
    )
      next = np;
    else return { versions: out, complete: false };
  }
  return { versions: out, complete: next === undefined };
}

/** JSON with sorted object keys (stable across REST answers). */
export function stableJson(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    x !== null && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(
          Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : x,
  );
}

/**
 * Digest of the document of a file through REST (GET /v1/files/:key, or ?version=<id>): document, components,
 * componentSets and styles. Checked live 2026-12-04: the current file and its latest version give equal values; an
 * earlier version gives another value. REST has no variable values (no file_variables:read scope).
 */
export async function restDocDigest(
  fileKey: string,
  token: string,
  version?: string,
  fetcher: FetchJson = fetchJson,
): Promise<string> {
  // geometry=paths: vector paths are in the answer (REST leaves them out by default).
  const q = `?geometry=paths${version !== undefined ? `&version=${encodeURIComponent(version)}` : ""}`;
  const body = (await fetcher(`https://api.figma.com/v1/files/${encodeURIComponent(fileKey)}${q}`, token)) as Record<
    string,
    unknown
  >;
  if (body["document"] === undefined) throw new Error("REST answer without document");
  const part = {
    document: body["document"],
    components: body["components"] ?? {},
    componentSets: body["componentSets"] ?? {},
    styles: body["styles"] ?? {},
  };
  return crypto.createHash("sha256").update(stableJson(part)).digest("hex").slice(0, 32);
}
