// The two halves of the Desktop Bridge plugin, run without Figma Desktop:
//  - code.js (the plugin sandbox code) runs in the main world of the headless Figma tab, with a shim `figma` object:
//    the page `figma` plus plugin-only parts that the page does not give (figma.ui is an empty object there, seen
//    2026-12-03 with `plugin eval`): ui.postMessage/onmessage/resize, showUI, clientStorage (in memory), notify.
//    code.js gets its own `console` object: its console capture (code.js:25-68) replaces console.* methods, which in
//    the main world would catch all of Figma's own logs.
//  - ui.html (the plugin UI) runs in a blank page of the same browser. parent.postMessage goes to Node (binding
//    __compatToPlugin); Node delivers plugin messages as window "message" events, as Figma does for a plugin iframe.
import { readOnlyMembrane, WRITE_NAME_RE } from "../../src/eval.ts";
import { decodeMessage, encodeMessage } from "./codec.ts";
import { PLUGIN_DATA_NS, pluginDataMembrane } from "./plugindata.ts";

/** Body for the core evalInTab (an async function body with `figma` in scope). Installs the host once per page. */
export function buildHostInstall(codeJs: string): string {
  return `
if (globalThis.__figmaCompatHost) return { installed: false, fileKey: figma.fileKey };
const F = globalThis.figma;
const PD = ${pluginDataMembrane.toString()};
const RO = PD((${readOnlyMembrane.toString()})(F, ${WRITE_NAME_RE.toString()}), ${JSON.stringify(PLUGIN_DATA_NS)});
// Write commands run in the write membrane of the core: normal changes pass, a destructive remove() (a page, a
// variable collection, a variable, a style, a component) is refused. Only a confirmed
// gate (mode "gate": owner's words) gets the raw figma.
const RW = PD((${readOnlyMembrane.toString()})(F, ${WRITE_NAME_RE.toString()}, "write"), ${JSON.stringify(PLUGIN_DATA_NS)});
const RAW = PD(F, ${JSON.stringify(PLUGIN_DATA_NS)});
let current = RO;
const encode = ${encodeMessage.toString()};
const decode = ${decodeMessage.toString()};
const outbox = [];
let handler = null;
let showUICount = 0;
const wake = () => { try { if (typeof globalThis.__figmaCompatWake === "function") globalThis.__figmaCompatWake(); } catch (e) { /* no binding */ } };
const post = (m) => { outbox.push(encode(m)); wake(); };
const ui = {
  postMessage(m) { post(m); },
  get onmessage() { return handler; },
  set onmessage(fn) { handler = fn; },
  on(type, fn) { if (type === "message") handler = fn; },
  once(type, fn) { if (type === "message") handler = fn; },
  off(type, fn) { if (type === "message" && handler === fn) handler = null; },
  resize() {}, reposition() {}, show() {}, hide() {}, close() { post({ __compat: "closeUI" }); },
  getPosition() { return { windowSpace: { x: 0, y: 0 }, canvasSpace: { x: 0, y: 0 } }; },
};
const store = new Map();
const clientStorage = {
  async getAsync(k) { return store.get(k); },
  async setAsync(k, v) { store.set(k, v); },
  async deleteAsync(k) { store.delete(k); },
  async keysAsync() { return [...store.keys()]; },
  setSizeLimitAsync: undefined,
};
const overrides = {
  ui,
  clientStorage,
  showUI() { showUICount++; post({ __compat: "showUI", count: showUICount }); },
  closePlugin(message) { post({ __compat: "closePlugin", message: message === undefined ? null : String(message) }); },
  notify(message) { post({ __compat: "notify", message: String(message) }); return { cancel() {} }; },
};
const shim = new Proxy({}, {
  get(_t, k) {
    if (Object.prototype.hasOwnProperty.call(overrides, k)) return overrides[k];
    return Reflect.get(current, k, current);
  },
  has(_t, k) { return Object.prototype.hasOwnProperty.call(overrides, k) || Reflect.has(current, k); },
  set(_t, k, v) { return Reflect.set(current, k, v, current); },
});
const pluginConsole = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
// Change events: the page \`figma\` fires no documentchange / nodechange / stylechange / selectionchange /
// currentpagechange (probe 2026-12-03 on the parity test file: 0 events after a write and a selection change). The host
// diffs a snapshot instead and posts the messages that code.js would post (code.js:7765-7860).
const hooks = { sel: null };
const SIG_PROPS = ["cornerRadius", "topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius", "rotation",
  "strokeWeight", "strokeAlign", "dashPattern", "blendMode", "clipsContent", "layoutMode", "layoutWrap", "itemSpacing",
  "counterAxisSpacing", "paddingLeft", "paddingRight", "paddingTop", "paddingBottom", "primaryAxisAlignItems",
  "counterAxisAlignItems", "layoutSizingHorizontal", "layoutSizingVertical", "layoutAlign", "layoutGrow",
  "layoutPositioning", "constraints", "minWidth", "maxWidth", "minHeight", "maxHeight", "fontSize", "fontName",
  "lineHeight", "letterSpacing", "textAlignHorizontal", "textAlignVertical", "textCase", "textDecoration",
  "boundVariables", "fillStyleId", "strokeStyleId", "effectStyleId", "textStyleId", "isMask", "locked", "annotations",
  // A description-only edit is a PROPERTY_CHANGE in Figma: code.js posts DOCUMENT_CHANGE too.
  "description", "descriptionMarkdown"];
const sigOf = (n) => {
  const g = (k) => { try { const v = n[k]; return typeof v === "symbol" ? "mixed" : v; } catch (e) { return null; } };
  const r = (v) => (typeof v === "number" ? Math.round(v * 100) / 100 : v);
  let paints = null;
  try { paints = JSON.stringify([g("fills"), g("strokes"), g("effects")]); } catch (e) { paints = null; }
  // Other node properties that a write can change alone (a radius-only change).
  let more = null;
  try { more = JSON.stringify(SIG_PROPS.map((k) => { const v = g(k); return typeof v === "number" ? r(v) : v; })); } catch (e) { more = null; }
  return JSON.stringify([g("type"), g("name"), n.parent ? n.parent.id : null, r(g("x")), r(g("y")), r(g("width")), r(g("height")), g("visible"), g("characters"), g("opacity"), paints, g("componentProperties") ? JSON.stringify(g("componentProperties")) : null, more]);
};
// The ids of the children in order (a reorder changes no property of the children themselves).
const kidsOf = (n) => { try { return Array.isArray(n.children) ? n.children.map((c) => c.id) : []; } catch (e) { return []; } };
const snapshot = async () => {
  const nodes = new Map();
  const order = new Map();
  const meta = new Map();
  for (const p of F.root.children) {
    nodes.set(p.id, sigOf(p));
    order.set(p.id, kidsOf(p));
    let all = [];
    try { all = p.findAll(() => true); } catch (e) { all = []; }
    for (const n of all) {
      nodes.set(n.id, sigOf(n));
      if ("children" in n) order.set(n.id, kidsOf(n));
      // description and annotations: the two fields REST never returns (code.js:7800-7830).
      let ann = null;
      try { if ("annotations" in n && Array.isArray(n.annotations)) ann = n.annotations.map((a) => ({ label: a.label || null, labelMarkdown: a.labelMarkdown || null, categoryId: a.categoryId || null, properties: a.properties || [] })); } catch (e) { ann = null; }
      let md;
      try { md = "descriptionMarkdown" in n ? n.descriptionMarkdown : undefined; } catch (e) { md = undefined; }
      if ("description" in n || ann !== null) meta.set(n.id, { description: "description" in n ? n.description : undefined, descriptionMarkdown: md, annotations: ann, annKey: JSON.stringify(ann), node: n });
    }
  }
  const styles = new Map();
  for (const f of ["getLocalPaintStylesAsync", "getLocalTextStylesAsync", "getLocalEffectStylesAsync", "getLocalGridStylesAsync"]) {
    // Name, description and the style values (a colour change alone is a change).
    try { for (const s of await F[f]()) styles.set(s.id, JSON.stringify(["name", "description", "descriptionMarkdown", "paints", "effects", "layoutGrids", "fontName", "fontSize", "lineHeight", "letterSpacing", "paragraphSpacing", "paragraphIndent", "textCase", "textDecoration", "boundVariables"].map((k) => { try { return s[k]; } catch (e) { return null; } }))); } catch (e) { /* not in this editor */ }
  }
  return { nodes, order, meta, styles };
};
let docSnap = null;
let docBaseline = null;
// The selection and the page are sent after each command and at the start of each bridge call,
// without a compare with an earlier state (a page switch with two empty selections changed no key and sent nothing).
const emitState = () => {
  if (typeof hooks.sel === "function") {
    try {
      const data = hooks.sel();
      // The upstream snapshot can omit nodes. Send the complete selection IDs to the runtime only.
      const selectionIds = F.currentPage.selection.map((node) => node.id);
      post({ type: "SELECTION_CHANGE", data, selectionIds });
    } catch (e) { /* skip */ }
  }
  if (F.currentPage) post({ type: "PAGE_CHANGE", data: { pageId: F.currentPage.id, pageName: F.currentPage.name, timestamp: Date.now() } });
};
// One id per host install: a new id means a new baseline snapshot (a reload or a reopen of the tab).
const INSTALL_ID = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
const emitDoc = async () => {
  if (docBaseline === null) docBaseline = snapshot().then((x) => { docSnap = x; });
  await docBaseline;
  const now = await snapshot();
  const old = docSnap;
  docSnap = now;
  const changed = [];
  let count = 0;
  for (const [id, sig] of now.nodes) if (old.nodes.get(id) !== sig) { count++; if (changed.length < 50) changed.push(id); }
  for (const id of old.nodes.keys()) if (!now.nodes.has(id)) { count++; if (changed.length < 50) changed.push(id); }
  // Same children in another order: the parent changed (an add or a remove already reports the child itself).
  for (const [id, kids] of now.order) {
    const before = old.order ? old.order.get(id) : undefined;
    if (before === undefined || before.join(",") === kids.join(",")) continue;
    if ([...before].sort().join(",") !== [...kids].sort().join(",")) continue;
    if (!changed.includes(id)) { count++; if (changed.length < 50) changed.push(id); }
  }
  let styleChanges = 0;
  for (const [id, sig] of now.styles) if (old.styles.get(id) !== sig) styleChanges++;
  for (const id of old.styles.keys()) if (!now.styles.has(id)) styleChanges++;
  const metadata = [];
  for (const [id, m] of now.meta) {
    const o = old.meta.get(id);
    if (o !== undefined && o.description !== m.description)
      metadata.push({ node_id: id, node_name: m.node.name || null, node_type: m.node.type || null, field: "description", new_value: m.description, timestamp: Date.now() });
    // code.js:7806-7824 reports a descriptionMarkdown change as field "description" with the Markdown value.
    if (o !== undefined && o.descriptionMarkdown !== m.descriptionMarkdown)
      metadata.push({ node_id: id, node_name: m.node.name || null, node_type: m.node.type || null, field: "description", new_value: m.descriptionMarkdown, timestamp: Date.now() });
    if (o !== undefined && o.annKey !== m.annKey)
      metadata.push({ node_id: id, node_name: m.node.name || null, node_type: m.node.type || null, field: "annotations", new_value: m.annotations, timestamp: Date.now() });
  }
  if (metadata.length > 0) post({ type: "METADATA_CHANGE", data: { changes: metadata } });
  if (count > 0 || styleChanges > 0)
    post({ type: "DOCUMENT_CHANGE", data: { hasStyleChanges: styleChanges > 0, hasNodeChanges: count > 0, changedNodeIds: changed, changeCount: count + styleChanges, timestamp: Date.now() } });
};
let loadError = null;
try {
  (function (figma, __html__, console) {
${codeJs}
;hooks.sel = typeof getSelectionSnapshot === "function" ? getSelectionSnapshot : null;
  }).call(undefined, shim, "", pluginConsole);
} catch (e) { loadError = String((e && e.message) || e); }
Object.defineProperty(globalThis, "__figmaCompatHost", { value: Object.freeze({
  async dispatch(msg, mode) {
    if (typeof handler !== "function") throw new Error("NO_PLUGIN_HANDLER: code.js did not set figma.ui.onmessage");
    current = mode === "gate" ? RAW : mode === "write" ? RW : RO;
    try {
      await handler(decode(msg), { origin: "null" });
      await new Promise((r) => setTimeout(r, 0));
    } finally {
      current = RO;
    }
    emitState();
    if (mode === "write" || mode === "gate") await emitDoc();
    return outbox.splice(0);
  },
  async changes() {
    emitState();
    await emitDoc();
    return { installId: INSTALL_ID, msgs: outbox.splice(0) };
  },
  announce() {
    emitState();
    return outbox.splice(0);
  },
  async select(ids) {
    const nodes = [];
    for (const id of ids) { const n = await F.getNodeByIdAsync(id); if (!n) throw new Error("NOT_FOUND: node " + id); nodes.push(n); }
    // A selection is on one page: nodes on two pages fail before the page or the selection changes.
    for (const n of nodes) if (n.type === "PAGE" || n.type === "DOCUMENT") throw new Error("USAGE: node " + n.id + " is a " + n.type + "; select layers of one page.");
    const pageOf = (n) => { let p = n.parent; while (p && p.type !== "PAGE") p = p.parent; return p || null; };
    const pages = [...new Set(nodes.map(pageOf))];
    if (pages.includes(null)) throw new Error("USAGE: a node is not on a page.");
    if (pages.length > 1) throw new Error("USAGE: the nodes are on more than one page (" + pages.map((p) => (p ? p.id : "none")).join(", ") + "); select nodes of one page.");
    const page = pages.length > 0 ? pages[0] : null;
    if (page && F.currentPage !== page) await F.setCurrentPageAsync(page);
    // Again after the await: another editor can move a node meanwhile. No await between this check and the assignment.
    const after = [...new Set(nodes.map(pageOf))];
    if (after.length > 1 || after.includes(null) || (page && after[0] !== page)) {
      // The page changed: post its state (PAGE_CHANGE, SELECTION_CHANGE), so readers of the selection see this page.
      emitState();
      throw new Error("USAGE: a node moved to another page during the selection (" + after.map((p) => (p ? p.id : "none")).join(", ") + "); the current page is now " + F.currentPage.id + ".");
    }
    F.currentPage.selection = nodes;
    emitState();
    return outbox.splice(0);
  },
  drain() { return outbox.splice(0); },
  state() { return { handler: typeof handler === "function", queued: outbox.length, showUICount, loadError, mode: current === RAW ? "gate" : current === RW ? "write" : "read" }; },
}), configurable: false, writable: false, enumerable: false });
docBaseline = snapshot().then((x) => { docSnap = x; }, () => { docSnap = { nodes: new Map(), meta: new Map(), styles: new Map() }; });
return { installed: true, installId: INSTALL_ID, fileKey: F.fileKey, editorType: F.editorType, loadError };
`;
}

export const UI_PORT_START = "var WS_PORT_RANGE_START = 9223;";
export const UI_PORT_END = "var WS_PORT_RANGE_END = 9232;";

/**
 * ui.html for a blank page: the port scan is cut to the one port of our upstream (ui.html:1043-1044), and a first
 * script replaces `parent` (a [Replaceable] window attribute) so that parent.postMessage goes to Node. Throws when
 * the pinned text changed (each anchor must be there exactly once).
 */
export function patchUiHtml(html: string, port: number): string {
  const once = (s: string, what: string): void => {
    const n = html.split(what).length - 1;
    if (n !== 1) throw new Error(`ui.html: expected 1 "${what}", found ${n} (${s}).`);
  };
  once("port range start", UI_PORT_START);
  once("port range end", UI_PORT_END);
  once("head", "<head>");
  const boot = `<head>
<script>
window.__compatEncode = ${encodeMessage.toString()};
window.__compatDecode = ${decodeMessage.toString()};
window.parent = { postMessage: function (m) { window.__compatToPlugin(window.__compatEncode(m && typeof m === "object" && "pluginMessage" in m ? m.pluginMessage : m)); } };
</script>`;
  return html
    .replace("<head>", boot)
    .replace(UI_PORT_START, `var WS_PORT_RANGE_START = ${port};`)
    .replace(UI_PORT_END, `var WS_PORT_RANGE_END = ${port};`);
}

/** True for a request URL of the UI page that may reach our upstream: localhost or 127.0.0.1, exactly our port. */
export function uiUrlAllowed(url: string, port: number, schemes: readonly string[]): boolean {
  try {
    const u = new URL(url);
    return (
      schemes.includes(u.protocol) &&
      (u.hostname === "localhost" || u.hostname === "127.0.0.1") &&
      u.port === String(port) &&
      u.username === "" &&
      u.password === ""
    );
  } catch {
    return false;
  }
}
