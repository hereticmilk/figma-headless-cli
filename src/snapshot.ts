// Snapshots: the figdiff source of a scope of the open file, exported in the page and kept in the tool home.
// figma-headless-cli can not read an old version through the Plugin API (a ?version-id= page shows the live document), so the "before" of our own work is a snapshot taken before the change.
// Users: snapshot.save and version.save --snapshot (src/ops.ts), figma_cli_diff / figma_cli_changelog (compat).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CliFailure } from "./errors.ts";
import { assertTestSandbox, toolHome } from "./paths.ts";
import { assertAccessAllowed, assertNotWorkBranch, BLOCK_ALL_ACCESS_TO_WORK_FILES, DENY_KEYS } from "./policy.ts";
import { parseFigmaUrl } from "./url.ts";
import { navigationUrl } from "./url.ts";

type Json = Record<string, unknown>;

/** One document read in the page: the JSON_REST_V1 export of each page in scope, around a DOCUMENT. */
export interface PageDocument {
  /** figma.fileKey of the page: the branch key in a branch. */
  fileKey: string;
  fileName: string;
  /** figma.root.documentColorProfile (REST does not state it; figdiff README). */
  colorProfile?: string;
  /** nodeId was given and this document has no such node. */
  missingNode?: boolean;
  /** P.scopeIds: the pages read and the ids that are nodes (not pages); ids not found. */
  scope?: { ids: string[]; pageIds: string[]; nodeIds: string[]; missing: string[] };
  /**
   * The id and name of every page of the file, in document order, also when the read exports fewer pages (figdiff
   * a move of a snapshot page in the page list). A snapshot saved before this field has none.
   */
  pageOrder?: { id: string; name: string }[];
  document: Json;
  components: Json;
  componentSets: Json;
  styles: Json;
  schemaVersion: number;
}

/**
 * In-page read (read class). Pages: P.scopeIds (snapshot scope: the pages that hold these page or node ids; an empty
 * list is the current page), else P.pageIds (these pages), else P.currentPage, else every page. P.nodeId: missingNode
 * when the file has no such node; with P.pageOfNode only the page of that node. Reads only: loadAllPagesAsync,
 * getNodeByIdAsync, exportAsync.
 */
export const DOCUMENT_SCRIPT = `
if (typeof figma === "undefined" || figma === null) throw new Error("PLUGIN_API_UNAVAILABLE: no Plugin API in this page");
await figma.loadAllPagesAsync();
const merge = (to, from) => { for (const k of Object.keys(from || {})) to[k] = from[k]; };
const out = { components: {}, componentSets: {}, styles: {}, schemaVersion: 0 };
const canvases = [];
const add = async (page) => {
  const rest = await page.exportAsync({ format: "JSON_REST_V1" });
  canvases.push(rest.document);
  merge(out.components, rest.components); merge(out.componentSets, rest.componentSets); merge(out.styles, rest.styles);
  if (typeof rest.schemaVersion === "number") out.schemaVersion = rest.schemaVersion;
};
const pageOf = (n) => { let p = n; while (p && p.type !== "PAGE") p = p.parent; return p; };
let pages = figma.root.children;
if (Array.isArray(P.scopeIds)) {
  const ids = P.scopeIds.length ? P.scopeIds : [figma.currentPage.id];
  out.scope = { ids, pageIds: [], nodeIds: [], missing: [] };
  const wanted = new Set();
  for (const id of ids) {
    const n = await figma.getNodeByIdAsync(id);
    const p = pageOf(n);
    if (!p) { out.scope.missing.push(id); continue; }
    if (n.type !== "PAGE") out.scope.nodeIds.push(id);
    wanted.add(p.id);
  }
  // Document order, whatever the order of the ids.
  pages = figma.root.children.filter((p) => wanted.has(p.id));
  out.scope.pageIds = pages.map((p) => p.id);
} else if (Array.isArray(P.pageIds)) {
  pages = figma.root.children.filter((p) => P.pageIds.includes(p.id));
} else if (P.currentPage) pages = [figma.currentPage];
if (P.nodeId) {
  const p = pageOf(await figma.getNodeByIdAsync(P.nodeId));
  if (!p) out.missingNode = true;
  if (P.pageOfNode) pages = p ? [p] : [];
}
for (const page of pages) await add(page);
return { fileKey: figma.fileKey, fileName: figma.root.name, colorProfile: figma.root.documentColorProfile,
  pageOrder: figma.root.children.map((p) => ({ id: p.id, name: p.name })),
  document: { id: "0:0", name: "Document", type: "DOCUMENT", children: canvases }, ...out };`;

/** A stored snapshot. */
export interface Snapshot {
  snapshotId: string;
  savedAt: string;
  /** figma.fileKey of the page (the branch key in a branch). */
  fileKey: string;
  /** The bare URL of the file (src/url.ts navigationUrl, version-id and node-id removed): main file or branch. */
  url: string;
  /** The version that version.save --snapshot saved just before; null for snapshot.save. */
  versionId: string | null;
  /** ids: the scope as given (page or node ids; the current page for an empty list): a diff is limited to them. */
  scope: { ids: string[]; pageIds: string[]; nodeIds: string[] };
  doc: PageDocument;
}

export const SNAPSHOT_ID_RE = /^snap-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$/;

export function snapshotsDir(): string {
  return path.join(toolHome(), "snapshots");
}

/** The bare URL of a file page (no version-id, no node-id). */
export function fileUrlOf(pageUrl: string): string {
  const u = new URL(navigationUrl(pageUrl));
  u.search = "";
  return u.toString();
}

/** Builds and stores a snapshot from a page read with P.scopeIds. Ids that the file does not have are NOT_FOUND. */
export function storeSnapshot(d: PageDocument, pageUrl: string, versionId: string | null, now = new Date()): Snapshot {
  const scope = d.scope;
  if (scope === undefined) throw new CliFailure("INTERNAL", "The snapshot read gave no scope.");
  if (scope.missing.length > 0) throw new CliFailure("NOT_FOUND", `Not in the file: ${scope.missing.join(", ")}.`);
  // pageOrder is read after the pages: an exported page that is not in it was deleted during the read, and the
  // snapshot would show a false page move.
  if (d.pageOrder !== undefined) {
    const listed = new Set(d.pageOrder.map((p) => p.id));
    const exported = ((d.document["children"] ?? []) as { id?: unknown }[]).map((p) => String(p.id));
    const gone = exported.filter((id) => !listed.has(id));
    if (gone.length > 0)
      throw new CliFailure(
        "BUSY",
        `The file changed during the read (page ${gone.join(", ")} is gone). Save the snapshot again when nobody edits the file.`,
      );
  }
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  const snapshotId = `snap-${stamp}-${crypto.randomBytes(4).toString("hex")}`;
  const doc: PageDocument = { ...d };
  delete doc.scope;
  const s: Snapshot = {
    snapshotId,
    savedAt: now.toISOString(),
    fileKey: d.fileKey,
    url: fileUrlOf(pageUrl),
    versionId,
    scope: { ids: scope.ids, pageIds: scope.pageIds, nodeIds: scope.nodeIds },
    doc,
  };
  const dir = snapshotsDir();
  assertTestSandbox(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, `${snapshotId}.json`), JSON.stringify(s), { flag: "wx", mode: 0o600 });
  return s;
}

/**
 * Reads a stored snapshot. An id of another form is USAGE; an unknown id is NOT_FOUND. A snapshot of a work file is
 * DENIED_FILE while the work-file block is on, like a live read.
 */
export function loadSnapshot(id: string, block = BLOCK_ALL_ACCESS_TO_WORK_FILES): Snapshot {
  if (!SNAPSHOT_ID_RE.test(id)) throw new CliFailure("USAGE", "A snapshot id has the form snap-<time>-<8 hex>.");
  const file = path.join(snapshotsDir(), `${id}.json`);
  if (!fs.existsSync(file)) throw new CliFailure("NOT_FOUND", `No snapshot ${id} in ${snapshotsDir()}.`);
  const s = JSON.parse(fs.readFileSync(file, "utf8")) as Snapshot;
  let main: string | undefined;
  try {
    main = parseFigmaUrl(s.url).fileKey;
  } catch {
    main = undefined;
  }
  assertAccessAllowed([s.fileKey, main], DENY_KEYS, block);
  return s;
}

/** A snapshot without its document, as an answer shows it. */
export type SnapshotInfo = Omit<Snapshot, "doc"> & { fileName: string };

/**
 * A snapshot from a short URL (/design/<key>/) can be a branch of a work file: while the work-file block is on, its
 * main file must be proved, like a live navigation (src/policy.ts assertNotWorkBranch).
 */
export async function assertSnapshotAllowed(
  s: Snapshot,
  resolve?: (key: string) => Promise<string>,
  block = BLOCK_ALL_ACCESS_TO_WORK_FILES,
): Promise<void> {
  const u = parseFigmaUrl(s.url);
  await assertNotWorkBranch(u.fileKey, u.branchKey, resolve, block);
}

/** Summary of a snapshot for an answer (no document). */
export function snapshotInfo(s: Snapshot): SnapshotInfo {
  const { doc, ...rest } = s;
  return { ...rest, fileName: doc.fileName };
}
