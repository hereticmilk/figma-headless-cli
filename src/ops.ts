// Operations of the daemon. One entry per operation of spec/main.tsp (test/contract.test.ts checks the match).
// Read operations run Plugin API scripts in the read class (membrane + detection + undo, src/eval.ts).
// Write operations: assertWritable (deny list, --expect-file-key, branch rule), a version before the first write in
// this daemon session, the write, a journal line. Gate operations: src/gates.ts (plan, then confirm).
import fs from "node:fs";
import path from "node:path";
import type { BrowserContext } from "playwright-core";
import { gotoFigma } from "./browser.ts";
import { authStatusPage, resolveShotPath } from "./commands.ts";
import { config } from "./config.ts";
import { CliFailure } from "./errors.ts";
import { toolHome } from "./paths.ts";
import { policyLocation } from "./location.ts";
import { documentDigest, saveWithVariables } from "./version-vars.ts";
import { allowedByKey, appendJournal, assertAllowedTarget, assertWritable, journaled, saveScript } from "./policy.ts";
import { DOCUMENT_SCRIPT, snapshotInfo, storeSnapshot, type PageDocument } from "./snapshot.ts";
import { ensureBatchVersion } from "./versioning.ts";
import { closePage, evalInTab, pageFileKey as readPageFileKey, tabIsBranch, type Tab, type Tabs } from "./tabs.ts";
import { parseFigmaFileUrl, parseFigmaUrl } from "./url.ts";

export type OpClass = "read" | "write" | "gate" | "session" | "by-flag";
export type Input = Record<string, unknown>;

export interface OpCtx {
  tabs: Tabs;
  /** Caller name of this request (header X-Figma-Headless-Cli-Caller). */
  caller?: string;
  /** True when the caller asked not to wait in the queue of a busy file (header X-Figma-Headless-Cli-Wait: no). */
  noWait?: boolean;
  context: BrowserContext;
  status(): Record<string, unknown>;
  stop(): void;
  /** Requests in progress, this one included (session.stop refuses while others run). */
  inFlight?(): number;
  foreignNavigation(): CliFailure | undefined;
}

export interface OpResult {
  data: unknown;
  warm?: boolean;
  multiplayerFrames?: number;
  queuedMs?: number;
}

export interface OpDef {
  id: string;
  route: string;
  cls: OpClass;
  implemented: boolean;
  /** False: CLI only (auth.login). */
  daemon: boolean;
  needsUrl: boolean;
  run(ctx: OpCtx, input: Input): Promise<OpResult>;
}

/**
 * The handler of an operation. Its metadata (route, class, implemented, daemon, needsUrl) is in spec/openapi.yaml only;
 * src/registry.ts joins handler and metadata by id.
 */
export interface OpHandler {
  id: string;
  run: OpDef["run"];
}

// ---------- input helpers ----------

export function str(input: Input, k: string, required = true): string | undefined {
  const v = input[k];
  if (v === undefined || v === null) {
    if (required) throw new CliFailure("USAGE", `Missing input "${k}".`);
    return undefined;
  }
  if (typeof v !== "string") throw new CliFailure("USAGE", `Input "${k}" must be a string.`);
  return v;
}

export function num(input: Input, k: string, dflt: number, min = 0): number {
  const v = input[k];
  if (v === undefined || v === null) return dflt;
  if (typeof v !== "number" || !Number.isFinite(v) || v < min)
    throw new CliFailure("USAGE", `Input "${k}" must be a number >= ${min}.`);
  return v;
}

export function url(input: Input): string {
  const u = str(input, "url") ?? "";
  parseFigmaFileUrl(u);
  return u;
}

export function timeoutSec(input: Input): number {
  return num(input, "timeoutSec", 90, 1);
}

/** Runs fn in the tab of the input URL. */
export async function inTab<T>(
  ctx: OpCtx,
  input: Input,
  fn: (tab: Tab) => Promise<T>,
  opts: { reload?: boolean; canonical?: boolean } = {},
): Promise<OpResult> {
  let frames = 0;
  const r = await ctx.tabs.run(
    url(input),
    timeoutSec(input),
    async (tab) => {
      const f0 = tab.frames.multiplayer;
      try {
        return await fn(tab);
      } finally {
        frames = tab.frames.multiplayer - f0;
      }
    },
    {
      ...opts,
      // A write needs the main key in the tab URL (policy.ts assertWritable): a canonical branch URL over a tab of the
      // short URL opens the canonical URL.
      ...(input["write"] === true ? { canonical: true } : {}),
      ...(ctx.noWait === true ? { noWait: true } : {}),
    },
  );
  return { data: r.value, warm: r.warm, multiplayerFrames: frames, queuedMs: r.queuedMs };
}

/** Runs an internal read script (params as JSON in P) and returns its result. */
export async function readScript(
  tab: Tab,
  body: string,
  params: unknown = null,
  opts: { maxBytes?: number; membrane?: boolean } = {},
): Promise<unknown> {
  const out = await evalInTab(tab, {
    code: `const P = ${JSON.stringify(params)};\n${body}`,
    cls: "read",
    hold: false,
    ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
    ...(opts.membrane !== undefined ? { membrane: opts.membrane } : {}),
  });
  return out.result;
}

// ---------- write flow ----------

/** Saves a named version of the open file (write class, in-page key check). Returns the id or null. */
export async function saveVersion(
  tab: Tab,
  fileKey: string,
  title: string,
  description: string,
): Promise<string | null> {
  // The local-variable digest goes into the journal with the id (a restore proves variable values against it).
  return saveWithVariables(
    tab,
    fileKey,
    async () => {
      const out = await evalInTab(tab, {
        code: `const r = await figma.saveVersionHistoryAsync(${JSON.stringify(title)}, ${JSON.stringify(description)}); return r ? r.id : null;`,
        cls: "write",
        expectFileKey: fileKey,
      });
      return (out.result as string | null) ?? null;
    },
    undefined,
    // A batch or gate version saved during another edit is refused.
    { title, requireDocument: true },
  );
}

export interface WriteCtx {
  tab: Tab;
  fileKey: string;
  versionId: string | null | undefined;
  journalFile: string;
}

/** Checks the target, saves a version before the first write of each batch (file and label), journals. */
export async function withWrite<T extends Record<string, unknown>>(
  tab: Tab,
  input: Input,
  command: string,
  run: (w: WriteCtx) => Promise<{ data: T; summary: string; scriptSha256?: string }>,
): Promise<T & { journal: { file: string; versionId: string | null } }> {
  if (input["write"] !== true) throw new CliFailure("USAGE", "Write class needs --write.");
  const label = str(input, "label") ?? "";
  if (label.length < 3) throw new CliFailure("USAGE", "--label needs 3 or more characters.");
  const expect = str(input, "expectFileKey");
  const workFile = input["workFile"] === true;
  const pageFileKey = await readPageFileKey(tab);
  // Work files: only with --work-file; assertWritable refuses --work-file on any other file.
  const fileKey = assertWritable(
    {
      requested: parseFigmaUrl(url(input)),
      final: parseFigmaUrl(tab.page.url()),
      pageFileKey: pageFileKey ?? undefined,
      pageIsBranch: await tabIsBranch(tab),
    },
    expect,
    undefined,
    workFile,
  );
  // Else only the scratch file, the test folder or a released key.
  // A key that alone allows the target needs no location proof (the proof tab of a
  // scratch write could be refused by the rate guard). Others: REST /meta, else a new tab.
  const mainKeyW =
    parseFigmaUrl(tab.page.url()).branchKey !== undefined ? parseFigmaUrl(tab.page.url()).fileKey : undefined;
  if (!workFile && !allowedByKey(fileKey, mainKeyW))
    assertAllowedTarget(
      fileKey,
      mainKeyW,
      await policyLocation(
        tab,
        [fileKey, mainKeyW].filter((k): k is string => k !== undefined),
      ),
    );

  const base = { fileKey, fileName: tab.info.fileName, label, ...(workFile ? { workFile: true as const } : {}) };
  // Intent line first, then the batch version, the write and the result line: if the
  // journal is not writable, neither the version nor the write runs.
  if (workFile) tab.workFileKey = fileKey;
  // The version of this batch, not tab.versionId: another batch can save its version on the same tab while this write
  // waits.
  let batchVersion: string | null = null;
  const progress: { versionId?: string | null } = {};
  const done = await journaled(
    { ...base, command },
    "write",
    async () => {
      const tv = Date.now();
      const v = await ensureBatchVersion(tab, label, (title, description) =>
        saveVersion(tab, fileKey, title, description),
      ).catch((e: unknown) => {
        // A saved but refused version: the error line names it.
        const id = e instanceof CliFailure ? e.details?.["versionId"] : undefined;
        if (typeof id === "string") progress.versionId = id;
        throw e;
      });
      batchVersion = v.versionId;
      progress.versionId = v.versionId;
      let journalFile = "";
      if (v.saved) {
        journalFile = appendJournal({
          time: new Date().toISOString(),
          ...base,
          command: "version.autosave",
          versionId: v.versionId,
          versionTitle: v.title,
          step: "write",
          result: `version ${v.versionId}`,
          durationMs: Date.now() - tv,
        });
      }
      const r = await run({ tab, fileKey, versionId: batchVersion, journalFile });
      return {
        value: r.data,
        summary: r.summary,
        versionId: batchVersion,
        ...(r.scriptSha256 !== undefined ? { scriptSha256: r.scriptSha256 } : {}),
      };
    },
    appendJournal,
    progress,
  ).finally(() => {
    delete tab.workFileKey;
  });
  return { ...done.value, journal: { file: done.journalFile, versionId: batchVersion } };
}

/** Width and height from the IHDR chunk of a PNG (bytes 16-23, big endian). */
export function pngSize(buf: Buffer): { width: number; height: number } {
  if (buf.length < 24 || buf.toString("latin1", 12, 16) !== "IHDR")
    throw new CliFailure("SCRIPT_ERROR", "The export is not a PNG.");
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** Writes a new file only: flag "wx" fails if the path exists (no overwrite, also in a race). */
function writeNew(file: string, data: Buffer): void {
  try {
    fs.writeFileSync(file, data, { flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST")
      throw new CliFailure("USAGE", `${file} exists; figma-headless-cli does not overwrite. Give a new path.`);
    throw e;
  }
}

/** A write script (class write) with the journal hash. */
export async function writeScript(
  w: WriteCtx,
  body: string,
  params: unknown,
  maxBytes?: number,
): Promise<{ result: unknown; localChanges: number; sha: string }> {
  const code = `const P = ${JSON.stringify(params)};\n${body}`;
  const sha = saveScript(code);
  const out = await evalInTab(w.tab, {
    code,
    cls: "write",
    expectFileKey: w.fileKey,
    ...(maxBytes !== undefined ? { maxBytes } : {}),
  });
  return { result: out.result, localChanges: out.localChanges, sha };
}

// ---------- scripts (run in the page) ----------

const RESOLVE = `
const findCollection = async (ref) => {
  const cs = await figma.variables.getLocalVariableCollectionsAsync();
  return cs.find((c) => c.id === ref) || cs.find((c) => c.name === ref) || null;
};
const findVariable = async (ref, colRef) => {
  if (/^VariableID:/.test(ref)) return await figma.variables.getVariableByIdAsync(ref);
  const vars = await figma.variables.getLocalVariablesAsync();
  let col = null;
  if (colRef) { col = await findCollection(colRef); if (!col) return null; }
  const hits = vars.filter((v) => v.name === ref && (!col || v.variableCollectionId === col.id));
  return hits.length === 1 ? hits[0] : (hits.length > 1 ? "AMBIGUOUS" : null);
};
const varOut = (v) => ({ id: v.id, name: v.name, resolvedType: v.resolvedType, collectionId: v.variableCollectionId, valuesByMode: v.valuesByMode, scopes: v.scopes });
`;

const S = {
  collections: `const cs = await figma.variables.getLocalVariableCollectionsAsync();
return cs.map((c) => ({ id: c.id, name: c.name, modes: c.modes.map((m) => ({ modeId: m.modeId, name: m.name })), defaultModeId: c.defaultModeId, variableCount: c.variableIds.length, remote: c.remote }));`,
  varList: `${RESOLVE}
let vars = await figma.variables.getLocalVariablesAsync();
if (P.collection) { const c = await findCollection(P.collection); if (!c) throw new Error("NOT_FOUND: collection " + P.collection); vars = vars.filter((v) => v.variableCollectionId === c.id); }
return { total: vars.length, variables: vars.slice(0, P.limit).map(varOut) };`,
  varGet: `${RESOLVE}
const v = await findVariable(P.idOrName, P.collection);
if (v === "AMBIGUOUS") throw new Error("NOT_FOUND: name is not unique, give the collection");
if (!v) throw new Error("NOT_FOUND: variable " + P.idOrName);
return varOut(v);`,
  nodesGet: `const bv = (n) => { const b = n.boundVariables || {}; const o = {}; for (const k of Object.keys(b)) { const x = b[k]; o[k] = Array.isArray(x) ? x.map((a) => a && a.id) : (x && x.id) || x; } return o; };
const out = [], missing = [];
for (const id of P.ids) { const n = await figma.getNodeByIdAsync(id); if (!n) { missing.push(id); continue; }
  const o = { id: n.id, name: n.name, type: n.type, parentId: n.parent ? n.parent.id : null, boundVariables: bv(n) };
  const props = {}; for (const k of ["x", "y", "width", "height", "visible", "opacity", "cornerRadius", "itemSpacing", "layoutMode", "characters"]) { if (k in n && typeof n[k] !== "symbol" && typeof n[k] !== "function") props[k] = n[k]; }
  o.props = props; out.push(o); }
return { nodes: out, missing };`,
  nodesFind: `const out = []; let truncated = false;
const pages = figma.root.children.filter((p) => !P.pageName || p.name === P.pageName);
for (const p of pages) {
  const hits = P.type ? p.findAllWithCriteria({ types: [P.type] }) : p.findAll(() => true);
  for (const n of hits) { if (P.name && !n.name.includes(P.name)) continue; if (out.length >= P.limit) { truncated = true; break; } out.push({ id: n.id, name: n.name, type: n.type, parentId: n.parent ? n.parent.id : null }); }
  if (truncated) break;
}
return { nodes: out, truncated };`,
  nodesTree: `let count = 0;
const walk = (n, d) => { count++; const o = { id: n.id, name: n.name, type: n.type }; if (d > 0 && "children" in n) o.children = n.children.map((c) => walk(c, d - 1)); return o; };
const root = P.rootId ? await figma.getNodeByIdAsync(P.rootId) : figma.currentPage;
if (!root) throw new Error("NOT_FOUND: node " + P.rootId);
const r = walk(root, P.depth); return { root: r, nodeCount: count };`,
  componentsList: `const pageOf = (n) => { let p = n; while (p && p.type !== "PAGE") p = p.parent; return p ? p.name : undefined; };
const all = figma.root.findAllWithCriteria({ types: ["COMPONENT", "COMPONENT_SET"] }).filter((n) => !(n.type === "COMPONENT" && n.parent && n.parent.type === "COMPONENT_SET"));
const hits = all.filter((n) => !P.name || n.name.includes(P.name));
return { truncated: hits.length > P.limit, components: hits.slice(0, P.limit).map((n) => ({ id: n.id, name: n.name, type: n.type, key: n.key, pageName: pageOf(n), ...(n.type === "COMPONENT_SET" ? { variantCount: n.children.length } : {}) })) };`,
  componentsGet: `const n = await figma.getNodeByIdAsync(P.id);
if (!n || (n.type !== "COMPONENT" && n.type !== "COMPONENT_SET")) throw new Error("NOT_FOUND: component " + P.id);
const owner = n.type === "COMPONENT" && n.parent && n.parent.type === "COMPONENT_SET" ? n.parent : n;
return { id: n.id, name: n.name, type: n.type, key: n.key, properties: owner.componentPropertyDefinitions, ...(n.type === "COMPONENT_SET" ? { variants: n.children.map((c) => c.name), variantCount: n.children.length } : {}) };`,
  fileInfo: `return { pageCount: figma.root.children.length, pageFileKey: figma.fileKey, rootName: figma.root.name };`,
  pages: `return figma.root.children.map((p) => ({ id: p.id, name: p.name }));`,
  exportNode: `const n = await figma.getNodeByIdAsync(P.nodeId);
if (!n || typeof n.exportAsync !== "function") throw new Error("NOT_FOUND: exportable node " + P.nodeId);
const bytes = await n.exportAsync({ format: "PNG", constraint: { type: "SCALE", value: P.scale } });
let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 0x8000)));
return { b64: btoa(bin), width: Math.round(n.width * P.scale), height: Math.round(n.height * P.scale) };`,
};

// Writes (class write). Idempotent: compare first, then set, then read back.
export const W = {
  setValues: `${RESOLVE}
// eq: the read back after a write (Figma can round a channel: tolerance 0.5/255). same: "already" before a write needs
// The same value at float32 precision (0.500 and 0.501 were "already" and not written).
const eqWith = (a, b, chan) => { if (a && typeof a === "object" && b && typeof b === "object") { if (a.type === "VARIABLE_ALIAS" || b.type === "VARIABLE_ALIAS") return a.type === b.type && a.id === b.id; return ["r", "g", "b", "a"].every((k) => chan(a[k] ?? 1, b[k] ?? 1)); } return a === b; };
const eq = (a, b) => eqWith(a, b, (x, y) => Math.abs(x - y) < 0.5 / 255);
const sameNow = (a, b) => eqWith(a, b, (x, y) => Math.fround(x) === Math.fround(y));
const hex = (s) => { const m = /^#?([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(s); if (!m) return null; const n = parseInt(m[1], 16); return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255, a: m[2] ? parseInt(m[2], 16) / 255 : 1 }; };
let written = 0, already = 0, conflict = 0, failed = 0; const problems = [];
const note = (i, r) => { if (problems.length < 50) problems.push({ index: i, reason: r }); };
// Pass 1 (no write): resolve names and ids of all items. Two items for one variable and mode with different values
// refuse the whole batch before the first write (a retry could leave the old
// value). Equal duplicates are written once.
const plan = []; const byPair = new Map();
for (let i = 0; i < P.items.length; i++) {
  const it = P.items[i];
  try {
    const v = await findVariable(it.variable, it.collection);
    if (!v || v === "AMBIGUOUS") { failed++; note(i, v ? "variable name not unique" : "variable not found"); continue; }
    const col = await figma.variables.getVariableCollectionByIdAsync(v.variableCollectionId);
    const mode = col.modes.find((m) => m.modeId === it.mode || m.name === it.mode);
    if (!mode) { failed++; note(i, "mode not found"); continue; }
    let target;
    if (it.alias !== undefined) { const a = await findVariable(it.alias); if (!a || a === "AMBIGUOUS") { failed++; note(i, "alias target not found"); continue; } if (a.resolvedType !== v.resolvedType) { conflict++; note(i, "alias type " + a.resolvedType + " != " + v.resolvedType); continue; } target = { type: "VARIABLE_ALIAS", id: a.id, __alias: a }; }
    else {
      target = it.value;
      if (v.resolvedType === "COLOR" && typeof target === "string") target = hex(target);
      const ok = (v.resolvedType === "FLOAT" && typeof target === "number") || (v.resolvedType === "STRING" && typeof target === "string") || (v.resolvedType === "BOOLEAN" && typeof target === "boolean") || (v.resolvedType === "COLOR" && target && typeof target === "object" && "r" in target);
      if (!ok) { conflict++; note(i, "value does not fit type " + v.resolvedType); continue; }
    }
    const pair = v.id + "|" + mode.modeId;
    const prev = byPair.get(pair);
    // Exact compare of the inputs (no tolerance): 0.500 and 0.501 are a conflict.
    const norm = (t) => t && t.__alias ? "alias:" + t.id : t && typeof t === "object" && "r" in t ? JSON.stringify([t.r, t.g, t.b, t.a ?? 1]) : JSON.stringify(t);
    const same = (a, b) => norm(a) === norm(b);
    if (prev !== undefined) {
      if (!same(prev.target, target)) return { refused: "items " + prev.i + " and " + i + " set different values for one variable and mode", written: 0, already: 0, conflict: 0, failed: 0, problems: [] };
      already++; continue;
    }
    const entry = { i, v, modeId: mode.modeId, target };
    byPair.set(pair, entry); plan.push(entry);
  } catch (e) { failed++; note(i, String((e && e.message) || e).slice(0, 200)); }
}
if (P.checkOnly) return { refused: undefined, written: 0, already, conflict, failed, problems };
// Pass 2: the writes.
for (const { i, v, modeId, target } of plan) {
  try {
    const value = target && target.__alias ? figma.variables.createVariableAlias(target.__alias) : target;
    if (sameNow(v.valuesByMode[modeId], value)) { already++; continue; }
    v.setValueForMode(modeId, value);
    const back = (await figma.variables.getVariableByIdAsync(v.id)).valuesByMode[modeId];
    if (eq(back, value)) written++; else { failed++; note(i, "read back differs"); }
  } catch (e) { failed++; note(i, String((e && e.message) || e).slice(0, 200)); }
}
return { written, already, conflict, failed, problems };`,
  rebind: `${RESOLVE}
let written = 0, already = 0, failed = 0; const problems = [];
const note = (i, r) => { if (problems.length < 50) problems.push({ index: i, reason: r }); };
for (let i = 0; i < P.items.length; i++) {
  const it = P.items[i];
  try {
    const n = await figma.getNodeByIdAsync(it.nodeId);
    if (!n) { failed++; note(i, "node not found"); continue; }
    const v = await findVariable(it.variable, it.collection);
    if (!v || v === "AMBIGUOUS") { failed++; note(i, "variable not found or not unique"); continue; }
    const bound = (n.boundVariables || {})[it.field];
    if (it.field === "fills" || it.field === "strokes") {
      const paints = n[it.field];
      if (!Array.isArray(paints) || paints.length === 0 || paints[0].type !== "SOLID") { failed++; note(i, "first paint is not SOLID"); continue; }
      if (Array.isArray(bound) && bound[0] && bound[0].id === v.id) { already++; continue; }
      const p0 = figma.variables.setBoundVariableForPaint(paints[0], "color", v);
      n[it.field] = [p0, ...paints.slice(1)];
      const back = (n.boundVariables || {})[it.field];
      if (Array.isArray(back) && back[0] && back[0].id === v.id) written++; else { failed++; note(i, "read back differs"); }
    } else {
      if (bound && bound.id === v.id) { already++; continue; }
      n.setBoundVariable(it.field, v);
      const back = (n.boundVariables || {})[it.field];
      if (back && back.id === v.id) written++; else { failed++; note(i, "read back differs"); }
    }
  } catch (e) { failed++; note(i, String((e && e.message) || e).slice(0, 200)); }
}
return { written, already, failed, problems };`,
};

function notFound(e: unknown): never {
  if (e instanceof CliFailure && e.code === "SCRIPT_ERROR" && /NOT_FOUND:/.test(e.message)) {
    throw new CliFailure("NOT_FOUND", e.message.replace(/^.*NOT_FOUND:\s*/, ""));
  }
  throw e;
}

function items(input: Input): Record<string, unknown>[] {
  const v = input["items"];
  if (!Array.isArray(v) || v.length === 0) throw new CliFailure("USAGE", 'Input "items" must be a non-empty array.');
  if (v.length > 20000) throw new CliFailure("USAGE", "At most 20000 items in one call.");
  return v as Record<string, unknown>[];
}

// ---------- table ----------

const read = (id: string, run: OpDef["run"]): OpHandler => ({ id, run });

export const CORE_OPS: OpHandler[] = [
  {
    id: "auth.login",
    run: () => Promise.reject(new CliFailure("USAGE", "auth login runs only from the CLI (it opens a window).")),
  },
  {
    id: "auth.status",
    run: async (ctx) => {
      const page = await ctx.context.newPage();
      try {
        return { data: { ...(await authStatusPage(page)), toolHome: toolHome(), configFile: config().file } };
      } finally {
        await closePage(page, "the auth status tab");
      }
    },
  },
  {
    id: "session.status",
    run: (ctx) => Promise.resolve({ data: ctx.status() }),
  },
  {
    id: "session.stop",
    run: async (ctx) => {
      // An explicit stop must not cut writes of other agents. Other requests in progress -> BUSY.
      const others = (ctx.inFlight?.() ?? 1) - 1;
      if (others > 0)
        throw new CliFailure("BUSY", `The daemon runs ${others} other request(s); stop it when they end.`, {
          inFlight: others,
        });
      ctx.stop();
      return await Promise.resolve({ data: { stopped: true } });
    },
  },
  read("file.open", (ctx, i) => inTab(ctx, i, (t) => Promise.resolve(t.info))),
  read("file.reload", (ctx, i) => inTab(ctx, i, (t) => Promise.resolve(t.info), { reload: true })),
  read("file.info", (ctx, i) =>
    inTab(ctx, i, async (t) => {
      const r = (await readScript(t, S.fileInfo)) as { pageCount: number; pageFileKey: string };
      return { ...t.info, pageCount: r.pageCount, pageFileKey: r.pageFileKey };
    }),
  ),
  read("file.pages", (ctx, i) => inTab(ctx, i, async (t) => ({ pages: await readScript(t, S.pages) }))),
  {
    id: "plugin.eval",
    run: (ctx, i) =>
      inTab(ctx, i, async (t) => {
        const code = str(i, "code") ?? "";
        const cls = (str(i, "class", false) ?? "read") as "read" | "write";
        if (cls !== "read" && cls !== "write") throw new CliFailure("USAGE", "class must be read or write.");
        if (cls === "read") {
          const out = await evalInTab(t, { code, cls: "read" });
          return {
            reachedVia: "main-world",
            result: out.result ?? null,
            evalMs: out.evalMs,
            class: "read",
            localChanges: out.localChanges,
          };
        }
        return withWrite(t, i, "plugin.eval", async (w) => {
          const sha = saveScript(code);
          const out = await evalInTab(w.tab, { code, cls: "write", expectFileKey: w.fileKey });
          return {
            data: {
              reachedVia: "main-world",
              result: out.result ?? null,
              evalMs: out.evalMs,
              class: "write",
              localChanges: out.localChanges,
            },
            summary: `ok; edit frames ${out.localChanges}`,
            scriptSha256: sha,
          };
        });
      }),
  },
  read("variables.collections", (ctx, i) =>
    inTab(ctx, i, async (t) => ({ collections: await readScript(t, S.collections) })),
  ),
  read("variables.list", (ctx, i) =>
    inTab(ctx, i, async (t) =>
      readScript(
        t,
        S.varList,
        { collection: str(i, "collection", false) ?? null, limit: num(i, "limit", 10000, 1) },
        { maxBytes: 20 << 20 },
      ).catch(notFound),
    ),
  ),
  read("variables.get", (ctx, i) =>
    inTab(ctx, i, async (t) =>
      readScript(t, S.varGet, { idOrName: str(i, "idOrName"), collection: str(i, "collection", false) ?? null }).catch(
        notFound,
      ),
    ),
  ),
  {
    id: "variables.setValues",
    run: (ctx, i) =>
      inTab(ctx, i, async (t) => {
        const list = items(i);
        // The conflict check runs as a read before withWrite saves a version: a refused batch
        // changes nothing, also no version.
        const pre = (await readScript(t, W.setValues, { items: list, checkOnly: true })) as { refused?: string };
        if (pre.refused !== undefined)
          throw new CliFailure("USAGE", `The batch is refused, nothing was written: ${pre.refused}.`, {
            mayHaveApplied: false,
          });
        return withWrite(t, i, "variables.setValues", async (w) => {
          const r = await writeScript(w, W.setValues, { items: list });
          const c = r.result as {
            written: number;
            already: number;
            conflict: number;
            failed: number;
            problems: unknown[];
            refused?: string;
          };
          // Refused before the first write: nothing applied.
          if (c.refused !== undefined)
            throw new CliFailure("USAGE", `The batch is refused, nothing was written: ${c.refused}.`, {
              mayHaveApplied: false,
            });
          return {
            data: { ...c, localChanges: r.localChanges },
            summary: `written ${c.written}, already ${c.already}, conflict ${c.conflict}, failed ${c.failed}`,
            scriptSha256: r.sha,
          };
        });
      }),
  },
  read("nodes.get", (ctx, i) =>
    inTab(ctx, i, async (t) => {
      const ids = i["ids"];
      if (!Array.isArray(ids) || ids.length === 0)
        throw new CliFailure("USAGE", 'Input "ids" must be a non-empty array.');
      return readScript(t, S.nodesGet, { ids }, { maxBytes: 20 << 20 });
    }),
  ),
  read("nodes.find", (ctx, i) =>
    inTab(ctx, i, async (t) =>
      readScript(
        t,
        S.nodesFind,
        {
          name: str(i, "name", false) ?? null,
          type: str(i, "type", false) ?? null,
          pageName: str(i, "pageName", false) ?? null,
          limit: num(i, "limit", 100, 1),
        },
        { maxBytes: 20 << 20 },
      ),
    ),
  ),
  read("nodes.tree", (ctx, i) =>
    inTab(ctx, i, async (t) =>
      readScript(
        t,
        S.nodesTree,
        { rootId: str(i, "rootId", false) ?? null, depth: num(i, "depth", 2, 0) },
        { maxBytes: 20 << 20 },
      ).catch(notFound),
    ),
  ),
  {
    id: "nodes.rebind",
    run: (ctx, i) =>
      inTab(ctx, i, async (t) => {
        const list = items(i);
        return withWrite(t, i, "nodes.rebind", async (w) => {
          const r = await writeScript(w, W.rebind, { items: list });
          const c = r.result as { written: number; already: number; failed: number; problems: unknown[] };
          return {
            data: { ...c, localChanges: r.localChanges },
            summary: `written ${c.written}, already ${c.already}, failed ${c.failed}`,
            scriptSha256: r.sha,
          };
        });
      }),
  },
  read("components.list", (ctx, i) =>
    inTab(ctx, i, async (t) =>
      readScript(
        t,
        S.componentsList,
        { name: str(i, "name", false) ?? null, limit: num(i, "limit", 1000, 1) },
        { maxBytes: 20 << 20 },
      ),
    ),
  ),
  read("components.get", (ctx, i) =>
    inTab(ctx, i, async (t) => readScript(t, S.componentsGet, { id: str(i, "id") }).catch(notFound)),
  ),
  // the figdiff source of a scope of the open file, kept in <tool home>/snapshots/ (a diff source by its id).
  read("snapshot.save", async (ctx, i) => {
    refuseVersionUrl(url(i));
    const scope = scopeIds(i, "ids") ?? [];
    return inTab(ctx, i, (t) => takeSnapshot(t, scope, null), { canonical: true });
  }),
  read("screenshot", (ctx, i) =>
    inTab(ctx, i, async (t) => {
      const nodeId = str(i, "nodeId", false);
      const out = resolveShotPath(str(i, "out", false), t.key);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      if (nodeId !== undefined && i["page"] !== true) {
        const scale = num(i, "scale", 1, 0.1);
        if (scale > 4) throw new CliFailure("USAGE", "scale must be <= 4.");
        const r = (await readScript(t, S.exportNode, { nodeId, scale }, { maxBytes: 64 << 20, membrane: false }).catch(
          notFound,
        )) as { b64: string; width: number; height: number };
        const buf = Buffer.from(r.b64, "base64");
        writeNew(out, buf);
        // The size comes from the PNG itself: a page has no width or height.
        const size = pngSize(buf);
        return {
          path: out,
          bytes: buf.length,
          widthPx: size.width,
          heightPx: size.height,
          via: "exportAsync",
          file: t.info,
        };
      }
      await t.page.waitForTimeout(1500);
      const buf = await t.page.screenshot();
      writeNew(out, buf);
      const vp = t.page.viewportSize();
      return {
        path: out,
        bytes: buf.length,
        widthPx: vp?.width ?? 0,
        heightPx: vp?.height ?? 0,
        via: "viewport",
        file: t.info,
      };
    }),
  ),
  {
    id: "version.save",
    run: async (ctx, i) => {
      // --snapshot: checked before the tab, so a bad scope or a version URL saves no version.
      const scope = scopeIds(i, "snapshot");
      if (scope !== undefined) refuseVersionUrl(url(i));
      return inTab(
        ctx,
        i,
        async (t) => {
          if (scope !== undefined) assertNotVersionTab(t);
          const title = str(i, "title") ?? "";
          const description = str(i, "description", false) ?? "";
          // The document before the version: the snapshot must show the same document.
          const docBefore = scope !== undefined ? await documentDigest(t) : undefined;
          const saved = await withWrite(t, i, "version.save", async (w) => {
            let r: Awaited<ReturnType<typeof writeScript>> | undefined;
            await saveWithVariables(
              t,
              w.fileKey,
              async () => {
                r = await writeScript(
                  w,
                  `const v = await figma.saveVersionHistoryAsync(P.title, P.description); return v ? v.id : null;`,
                  { title, description },
                );
                return typeof r.result === "string" ? r.result : null;
              },
              undefined,
              { title },
            );
            if (r === undefined || typeof r.result !== "string")
              throw new CliFailure("SCRIPT_ERROR", "saveVersionHistoryAsync returned no id.");
            return { data: { versionId: r.result }, summary: `version ${r.result}`, scriptSha256: r.sha };
          });
          // --snapshot: the content of this version, read right after it in the same tab and queue turn.
          if (scope === undefined) return saved;
          return {
            ...saved,
            snapshot: await versionSnapshot(
              saved.versionId,
              docBefore ?? "",
              (verify) => takeSnapshot(t, scope, saved.versionId, verify),
              () => documentDigest(t),
            ),
          };
        },
        scope !== undefined ? { canonical: true } : {},
      );
    },
  },
];

/** Scope ids of a snapshot input (page or node ids; an empty list is the current page); undefined if not given. */
export function scopeIds(input: Input, k: string): string[] | undefined {
  const v = input[k];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !/^I?[0-9]+:[0-9]+(;[0-9]+:[0-9]+)*$/.test(x)))
    throw new CliFailure(
      "USAGE",
      `"${k}" must be a list of node ids, for example ["0:1", "12:3"] ([] = current page).`,
    );
  return v as string[];
}

/** A ?version-id= page shows the live document: a snapshot of it would be labelled wrong. */
function refuseVersionUrl(u: string): void {
  let has: boolean;
  try {
    has = new URL(u).searchParams.has("version-id");
  } catch {
    return;
  }
  if (has)
    throw new CliFailure(
      "NOT_IMPLEMENTED",
      "A snapshot of a ?version-id= page is not possible: the Plugin API there shows the live document. Give the file URL.",
    );
}

/** A snapshot failure after a saved version keeps the version id in the error. */
export async function snapshotAfterVersion<T>(versionId: string, take: () => Promise<T>): Promise<T> {
  try {
    return await take();
  } catch (e) {
    // Any error (also a disk error of the store) keeps the version id.
    const f = e instanceof CliFailure ? e : new CliFailure("INTERNAL", e instanceof Error ? e.message : String(e));
    throw new CliFailure(f.code, `${f.message} The version ${versionId} was saved; the snapshot was not.`, {
      ...(f.details ?? {}),
      versionId,
    });
  }
}

/** version.save --snapshot: a tab that shows a version is refused before the write. */
export function assertNotVersionTab(t: Pick<Tab, "page">): void {
  refuseVersionUrl(t.page.url());
}

/** Reads the scope in the tab (read class) and stores the snapshot (src/snapshot.ts). */
/**
 * version.save --snapshot: the snapshot belongs to the version only when the file did
 * not change between the version and the snapshot read. `take` calls the verify step after its read and before it
 * stores the snapshot; a changed document digest stores nothing (BUSY), and the error keeps the version id.
 */
export async function versionSnapshot<T>(
  versionId: string,
  docBefore: string,
  take: (verify: () => Promise<void>) => Promise<T>,
  readDoc: () => Promise<string>,
): Promise<T> {
  return snapshotAfterVersion(versionId, () =>
    take(async () => {
      if ((await readDoc()) !== docBefore)
        throw new CliFailure(
          "BUSY",
          "The file changed between the version and the snapshot read, so the snapshot would not show the version. Save the version and the snapshot again.",
        );
    }),
  );
}

export async function takeSnapshot(
  t: Tab,
  scope: string[],
  versionId: string | null,
  verify: () => Promise<void> = () => Promise.resolve(),
) {
  refuseVersionUrl(t.page.url());
  // A branch by its short URL (/design/<branch>/): the snapshot would store no main file key, so a later diff has no
  // branch lineage. The canonical URL names both keys.
  if (parseFigmaUrl(t.page.url()).branchKey === undefined && (await tabIsBranch(t)))
    throw new CliFailure(
      "USAGE",
      "This tab shows a branch by its short URL. Open the branch by its canonical URL /design/<main>/branch/<branch>/ and save the snapshot again.",
    );
  const d = (await readScript(t, DOCUMENT_SCRIPT, { scopeIds: scope }, { maxBytes: 128 << 20 })) as PageDocument;
  await verify();
  return snapshotInfo(storeSnapshot(d, t.page.url(), versionId));
}

/** Navigates a fresh page of the context to a Figma URL (used by UI operations outside a file tab). */
export async function freshPage(ctx: OpCtx, target: string, timeoutMs = 60_000) {
  const page = await ctx.context.newPage();
  await gotoFigma(page, target, timeoutMs);
  return page;
}
