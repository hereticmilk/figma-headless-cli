// figdiff in figma-headless-cli. The figdiff Inspect engine (../../figdiff)
// reads documents that figma-headless-cli reads in the Figma page: exportAsync({ format: "JSON_REST_V1" }) gives the node JSON of
// the REST file API, with no token and no REST request. Sources: the live file, a branch (a branch URL), and a snapshot.
// A ?version-id= URL is NOT_IMPLEMENTED: its page shows the live document (gate run
// 2026-12-04). No .fig source and no REST source.
// Users: detail "inspect" of figma_cli_read (inspectRead), figma_cli_diff and figma_cli_changelog (diffSources).
import { createHash } from "node:crypto";
import { createInspectDiff } from "../../figdiff/src/inspect/diff.ts";
import { formatInspectValue } from "../../figdiff/src/inspect/format.ts";
import { renderInspectChangelog } from "../../figdiff/src/inspect/changelog.ts";
import type { InspectDiff } from "../../figdiff/src/inspect/model.ts";
import { projectSnapshot } from "../../figdiff/src/inspect/project.ts";
import { renderInspectDiff } from "../../figdiff/src/inspect/render.ts";
import type { ColorProfile } from "../../figdiff/src/normalize/model.ts";
import { normalizeRemoteDocument } from "../../figdiff/src/normalize/remote.ts";
import { parseRemoteSource, type RemoteSourceRef } from "../../figdiff/src/sources/ref.ts";
import { restDocument, type JsonObject } from "../../figdiff/src/sources/rest-json.ts";
import type { SourceSnapshot } from "../../figdiff/src/sources/snapshot.ts";
import { CliFailure } from "../../src/errors.ts";
import { readScript, type OpCtx } from "../../src/ops.ts";
import { parseFigmaUrl } from "../../src/url.ts";
import type { Tab } from "../../src/tabs.ts";
import { DOCUMENT_SCRIPT, loadSnapshot, type PageDocument, type Snapshot } from "../../src/snapshot.ts";

type Json = Record<string, unknown>;

export { DOCUMENT_SCRIPT, type PageDocument } from "../../src/snapshot.ts";

/** figdiff color profile from the Plugin API value (DISPLAY_P3 -> display-p3; SRGB and LEGACY -> srgb). */
export function figdiffColorProfile(v: string | undefined): ColorProfile | undefined {
  if (v === "DISPLAY_P3") return "display-p3";
  if (v === "SRGB" || v === "LEGACY") return "srgb";
  return undefined;
}

/** Revision label for a live capture before its version is assigned. */
export function liveRevision(body: Json): string {
  return `live-${createHash("sha256").update(JSON.stringify(body), "utf8").digest("hex").slice(0, 16)}`;
}

/**
 * The REST-shaped body of a page read. `version` is the pinned version of the read; a live read has no version id, so
 * its revision is "live-" + the sha256 of the body (the same content gives the same revision). A branch URL gives
 * `mainFileKey` (the page states no main file key; figma.fileKey proves the branch key, see MIGRATION.md).
 */
export function bodyOf(d: PageDocument, ref: RemoteSourceRef, revision?: string): JsonObject {
  const body: Json = {
    name: d.fileName,
    document: d.document,
    components: d.components,
    componentSets: d.componentSets,
    styles: d.styles,
    schemaVersion: d.schemaVersion,
    editorType: "figma",
  };
  if (ref.claimedMainFileKey !== undefined) body["mainFileKey"] = ref.claimedMainFileKey;
  body["version"] = revision ?? ref.versionId ?? liveRevision(body);
  return body as JsonObject;
}

/** figdiff snapshot of a page read. The page must be the file that the URL names (else WRONG_FILE). */
export function snapshotOf(d: PageDocument, ref: RemoteSourceRef, revision?: string): SourceSnapshot {
  if (d.fileKey !== ref.fileKey)
    throw new CliFailure("USAGE", `The page shows file ${d.fileKey}, the source names ${ref.fileKey}.`);
  const body = bodyOf(d, ref, revision);
  const request: { fileKey: string; versionId?: string; claimedMainFileKey?: string } = { fileKey: ref.fileKey };
  if (ref.versionId !== undefined) request.versionId = ref.versionId;
  if (ref.claimedMainFileKey !== undefined) request.claimedMainFileKey = ref.claimedMainFileKey;
  const profile = figdiffColorProfile(d.colorProfile);
  return normalizeRemoteDocument(
    restDocument(body, request),
    ref,
    profile !== undefined ? { colorProfile: profile } : {},
  );
}

/** A source of figma_cli_diff: the live file or branch (a URL), or a stored snapshot. */
export type Source =
  { kind: "live"; ref: RemoteSourceRef } | { kind: "snapshot"; ref: RemoteSourceRef; snap: Snapshot };

/** Evidence for the refusal of ?version-id= sources. */
export const VERSION_NOT_IMPLEMENTED =
  "A ?version-id= source is not implemented: the Plugin API in a version page shows the live document (gate run 2026-12-04: views of v1 and v2 both gave the live frame). Use a snapshot: snapshot.save, or version.save --snapshot, then give its snapshotId.";

/**
 * A ?branch-id= URL in the canonical branch form /design/<main>/branch/<branch>/. The core reads the branch from ?branch-id= (src/url.ts parseFigmaUrl). Figdiff reads it from the path. Other URLs, and
 * URLs that the core refuses, stay as they are (figdiff then refuses them).
 */
function branchIdAsPath(v: string): string {
  try {
    const info = parseFigmaUrl(v);
    const u = new URL(v);
    // Only a design URL, also /file/ (a FigJam board URL must stay refused).
    if (!["design", "file"].includes(u.pathname.split("/")[1] ?? "")) return v;
    // A branch named by ?branch-id= or by a /file/ path: the canonical /design/ form (figdiff reads a
    // branch only under /design/).
    if (info.fileKey === undefined || info.branchKey === undefined) return v;
    if (!u.searchParams.has("branch-id") && u.pathname.split("/")[1] === "design") return v;
    u.pathname = `/design/${info.fileKey}/branch/${info.branchKey}/`;
    u.searchParams.delete("branch-id");
    return u.toString();
  } catch {
    return v;
  }
}

export function parseSource(name: string, v: unknown): Source {
  if (typeof v !== "string" || v.length === 0)
    throw new CliFailure("USAGE", `"${name}" must be a Figma file URL or a snapshot id.`);
  if (v.startsWith("snap-")) {
    const snap = loadSnapshot(v);
    return { kind: "snapshot", ref: parseRemoteSource(branchIdAsPath(snap.url)), snap };
  }
  let ref: RemoteSourceRef;
  try {
    ref = parseRemoteSource(branchIdAsPath(v));
  } catch {
    // No part of the rejected URL in the answer: it can hold a secret.
    throw new CliFailure(
      "USAGE",
      `"${name}" is not a Figma design URL of a file or a branch (/design/<main>/branch/<branch>/), nor a snapshot id.`,
    );
  }
  if (ref.versionId !== undefined) throw new CliFailure("NOT_IMPLEMENTED", VERSION_NOT_IMPLEMENTED);
  return { kind: "live", ref };
}

/** The live URL of a source (version-id removed): the tab key of figma-headless-cli is the file key. */
export function liveUrl(ref: RemoteSourceRef): string {
  const u = new URL(ref.url);
  u.searchParams.delete("version-id");
  return u.toString();
}

const MAX_BYTES = 128 * 1024 * 1024;
const OPEN_TIMEOUT_MS = 120_000;

/** Test seam: the read in the tab (default: readScript of DOCUMENT_SCRIPT). */
export interface ReadDeps {
  read?: (tab: Tab, P: Record<string, unknown>) => Promise<PageDocument>;
}

/**
 * A branch URL names its main file, but the page does not state it. The URL of the open page must name the same main
 * file (a cached tab of the branch under another main file): true if it does; USAGE if it names another
 * main file; false if it does not show the branch form (then the claim is not proven).
 */
function branchProven(pageUrl: string, ref: RemoteSourceRef): boolean {
  if (ref.claimedMainFileKey === undefined) return true;
  let shown: ReturnType<typeof parseFigmaUrl>;
  try {
    shown = parseFigmaUrl(pageUrl);
  } catch {
    return false;
  }
  if (shown.branchKey !== ref.fileKey) return false;
  if (shown.fileKey !== ref.claimedMainFileKey)
    throw new CliFailure(
      "USAGE",
      `Branch ${ref.fileKey} is open under main file ${shown.fileKey ?? "?"}, the source names main file ${ref.claimedMainFileKey}.`,
    );
  return true;
}

function unproven(ref: RemoteSourceRef): CliFailure {
  return new CliFailure(
    "USAGE",
    `The page of branch ${ref.fileKey} does not show its main file, so main file ${ref.claimedMainFileKey ?? "?"} is not proven.`,
  );
}

const hasVersionId = (pageUrl: string): boolean => {
  try {
    return new URL(pageUrl).searchParams.has("version-id");
  } catch {
    return false;
  }
};

/** The id of the page (a child of the document) that holds the node, if any. */
function pageOfNode(doc: unknown, id: string): string | undefined {
  const pages = (doc as { children?: { id?: unknown }[] }).children ?? [];
  const hit = pages.find((p) => hasNode(p, id));
  return typeof hit?.id === "string" ? hit.id : undefined;
}

/**
 * The stored document with an empty page in place of each page that the snapshot did not export: the
 * page list keeps the order of the file, so a move of a snapshot page is a "child order" change of the document. The
 * stubs hold no layers; the diff is limited to the snapshot scope, so they give no other records. A snapshot without
 * pageOrder is returned as it is.
 */
export function withPageStubs(d: PageDocument): PageDocument {
  if (d.pageOrder === undefined) return d;
  const pages = ((d.document["children"] ?? []) as { id?: unknown }[]).filter(
    (p): p is Record<string, unknown> & { id: string } => typeof p.id === "string",
  );
  const byId = new Map(pages.map((p) => [p.id, p]));
  const listed = new Set(d.pageOrder.map((p) => p.id));
  const children = [
    ...d.pageOrder.map((p) => byId.get(p.id) ?? { id: p.id, name: p.name, type: "CANVAS", children: [] }),
    ...pages.filter((p) => !listed.has(p.id)),
  ];
  return { ...d, document: { ...d.document, children } };
}

/** The id of the DOCUMENT node of a page read (DOCUMENT_SCRIPT). */
export const DOCUMENT_ROOT_ID = "0:0";

/** True if the document holds a node with this id. */
function hasNode(n: unknown, id: string): boolean {
  const o = n as { id?: unknown; children?: unknown[] };
  return o.id === id || (o.children ?? []).some((c) => hasNode(c, id));
}

/**
 * Reads one source. A snapshot: its stored document (no page load). The live file or a branch: all pages in the tab of
 * the file (core queue, read class, membrane, --no-wait).
 */
export async function readSource(
  ctx: OpCtx,
  src: Source,
  nodeId: string | null,
  deps: ReadDeps = {},
): Promise<PageDocument> {
  if (src.kind === "snapshot") {
    const d = src.snap.doc;
    // The stubs are siblings of the snapshot pages: only the place of a page uses them. compareSources reads the
    // document root (0:0) as the snapshot scope, so no node id selects a stub subtree.
    const full = withPageStubs(d);
    return nodeId !== null && !hasNode(d.document, nodeId) ? { ...full, missingNode: true } : full;
  }
  const ref = src.ref;
  const P = { nodeId };
  const read =
    deps.read ??
    ((tab: Tab, p) => readScript(tab, DOCUMENT_SCRIPT, p, { maxBytes: MAX_BYTES }) as Promise<PageDocument>);
  // A tab of the file that shows a version (file.open of a ?version-id= URL) is not the live file.
  const once = (reload: boolean) =>
    ctx.tabs.run(
      liveUrl(ref),
      OPEN_TIMEOUT_MS / 1000,
      async (tab: Tab): Promise<PageDocument | "version" | "unproven"> => {
        if (hasVersionId(tab.page.url())) return "version";
        if (!branchProven(tab.page.url(), ref)) return "unproven";
        return read(tab, P);
      },
      { ...(reload ? { reload: true } : {}), ...(ctx.noWait === true ? { noWait: true } : {}) },
    );
  // A tab that shows a version or a short branch URL: open the file again from the source URL (one reload).
  let d = (await once(false)).value;
  if (typeof d === "string") d = (await once(true)).value;
  if (d === "version")
    throw new CliFailure("NOT_FOUND", `The tab of ${ref.fileKey} still shows a version after a reload.`);
  if (d === "unproven") throw unproven(ref);
  return d;
}

export interface DiffResult {
  diff: InspectDiff;
  text: string;
  /** Added, removed, changed or indeterminate records exist (figdiff --exit-code gives 3). */
  changes: boolean;
}

/** figdiff rule of exit code 3 (src/cli.ts hasResult of figdiff 0.2.0). */
export function hasResult(diff: InspectDiff): boolean {
  const s = diff.summary;
  return s.added !== 0 || s.removed !== 0 || s.changed !== 0 || s.indeterminate !== 0;
}

/** Ids of the node and its descendants in a snapshot (empty if the node is not there). */
export function subtreeIds(snapshot: SourceSnapshot, nodeId: string): Set<string> {
  const children = new Map<string, string[]>();
  for (const n of snapshot.nodes)
    if (n.parentId !== null) children.set(n.parentId, [...(children.get(n.parentId) ?? []), n.id]);
  const ids = new Set<string>();
  if (!snapshot.nodes.some((n) => n.id === nodeId)) return ids;
  const stack = [nodeId];
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    ids.add(id);
    stack.push(...(children.get(id) ?? []));
  }
  return ids;
}

/** True if the node has the same parent on both sides and other siblings in front of it among the common siblings. */
function placeChanged(before: SourceSnapshot, after: SourceSnapshot, nodeId: string): boolean {
  const bn = before.nodes.find((n) => n.id === nodeId);
  const an = after.nodes.find((n) => n.id === nodeId);
  if (bn === undefined || an === undefined || bn.parentId === null || bn.parentId !== an.parentId) return false;
  const siblings = (s: SourceSnapshot) =>
    s.nodes
      .filter((n) => n.parentId === bn.parentId)
      .sort((x, y) => x.childIndex - y.childIndex)
      .map((n) => n.id);
  const b = siblings(before);
  const a = siblings(after);
  const common = (ids: string[], other: string[]) => ids.filter((id) => other.includes(id));
  const front = (ids: string[]) => new Set(ids.slice(0, ids.indexOf(nodeId)));
  const fb = front(common(b, a));
  const fa = front(common(a, b));
  return fb.size !== fa.size || [...fb].some((id) => !fa.has(id));
}

/**
 * The diff of the whole read, limited to the subtree of nodeId on either side (the documents keep the
 * parents of the node, so a move of the node is a change of the node). The summary counts only the kept records, by
 * the rule of createInspectDiff (figdiff src/inspect/diff.ts).
 */
export function limitToNode(
  diff: InspectDiff,
  before: SourceSnapshot,
  after: SourceSnapshot,
  nodeIds: readonly string[],
  /** Ids whose place among their siblings is kept (default nodeIds); a snapshot adds its pages. */
  placeIds: readonly string[] = nodeIds,
): InspectDiff {
  const union = (s: SourceSnapshot) => new Set(nodeIds.flatMap((id) => [...subtreeIds(s, id)]));
  const b = union(before);
  const a = union(after);
  // The place of the node among its siblings is the "child order" of its parent (figdiff diff.ts childOrderChange):
  // keep that one property of the parent on either side.
  // Only when the node itself has new siblings in front of it among the siblings on both sides (a swap
  // of two other siblings is not a change of the node).
  const parents = new Set(
    placeIds
      .filter((id) => placeChanged(before, after, id))
      .map((id) => before.nodes.find((n) => n.id === id)?.parentId),
  );
  const keep = (l: InspectDiff["scopes"][number]["layers"][number]) => {
    if ((l.before !== null && b.has(l.before.id)) || (l.after !== null && a.has(l.after.id))) return [l];
    if (l.kind !== "changed" || !parents.has(l.after?.id ?? null)) return [];
    const properties = l.properties.filter((p) => p.group === "structure" && p.property === "child order");
    return properties.length > 0 ? [{ ...l, properties }] : [];
  };
  const scopes = diff.scopes.map((s) => ({ ...s, layers: s.layers.flatMap(keep) })).filter((s) => s.layers.length > 0);
  const layers = scopes.flatMap((s) => s.layers);
  const props = layers.flatMap((l) => l.properties);
  const summary = {
    added: layers.filter((l) => l.kind === "added").length,
    removed: layers.filter((l) => l.kind === "removed").length,
    changed: layers.filter((l) => l.kind === "changed").length,
    indeterminate: props.filter((p) => p.kind === "indeterminate").length,
    propertiesChanged: props.filter((p) => p.kind === "changed").length,
  };
  return { ...diff, scopes, summary, complete: summary.indeterminate === 0 };
}

/** Diff of two snapshots, as git-style text (diff) or as the changelog; node ids limit it to their subtrees. Pure. */
export function compareSnapshots(
  before: SourceSnapshot,
  after: SourceSnapshot,
  kind: "diff" | "changelog",
  nodeIds: string | readonly string[] | null = null,
  placeIds?: readonly string[],
): DiffResult {
  const ids = nodeIds === null ? [] : typeof nodeIds === "string" ? [nodeIds] : nodeIds;
  const full = createInspectDiff(before, after);
  const diff = ids.length === 0 ? full : limitToNode(full, before, after, ids, placeIds ?? ids);
  const text = kind === "changelog" ? renderInspectChangelog(diff) : renderInspectDiff(diff);
  return { diff, text, changes: hasResult(diff) };
}

/**
 * Diff of two sources. With a snapshot on a side, the diff is limited to the scope ids of the snapshot (pages or nodes,
 * as given; nodeId overrides). The live side reads all pages, so a move out of the scope pages is a change, not a
 * removal. Two snapshots must hold the same pages.
 */
export async function compareSources(
  before: Source,
  after: Source,
  kind: "diff" | "changelog",
  nodeIdIn: string | null,
  read: (src: Source, nodeId: string | null) => Promise<PageDocument>,
): Promise<DiffResult> {
  // The document root names the whole document: with a snapshot side that is its scope, as without nodeId. Else the
  // pages that a snapshot did not export would show as added or removed.
  const nodeId = nodeIdIn === DOCUMENT_ROOT_ID ? null : nodeIdIn;
  const snaps = [before, after].flatMap((x) => (x.kind === "snapshot" ? [x.snap] : []));
  const same = (x: string[], y: string[]) => x.length === y.length && x.every((v) => y.includes(v));
  const [s0, s1] = snaps;
  if (s0 !== undefined && s1 !== undefined && !same(s0.scope.pageIds, s1.scope.pageIds))
    throw new CliFailure(
      "USAGE",
      `The snapshots read other pages (${s0.scope.pageIds.join(",")} / ${s1.scope.pageIds.join(",")}): compare snapshots of the same scope.`,
    );
  // A snapshot made before scope.ids existed: its node ids, else its pages.
  const idsOf = (x: Snapshot) =>
    (x.scope.ids as string[] | undefined) ?? (x.scope.nodeIds.length > 0 ? x.scope.nodeIds : x.scope.pageIds);
  const limit = nodeId !== null ? [nodeId] : [...new Set(snaps.flatMap(idsOf))];
  const bd = await read(before, nodeId);
  const ad = await read(after, nodeId);
  if (bd.missingNode === true && ad.missingNode === true)
    throw new CliFailure("NOT_FOUND", `Node ${String(nodeId)} is on neither side.`);
  // A snapshot has no data outside its pages: a node that only the other side has on such a page is not
  // an addition or a removal.
  for (const [src, own, other] of [
    [before, bd, ad],
    [after, ad, bd],
  ] as const) {
    if (src.kind !== "snapshot" || own.missingNode !== true || nodeId === null) continue;
    const page = pageOfNode(other.document, nodeId);
    if (page !== undefined && !src.snap.scope.pageIds.includes(page))
      throw new CliFailure(
        "USAGE",
        `Node ${nodeId} is on page ${page}, outside the pages of the snapshot ${src.snap.snapshotId} (${src.snap.scope.pageIds.join(",")}): the snapshot has no data there.`,
      );
  }
  const rev = (x: Source) => (x.kind === "snapshot" ? x.snap.snapshotId : undefined);
  // Without nodeId, the place of each snapshot page in the page list is kept too, also for a snapshot of node ids
  const placeIds = nodeId !== null ? limit : [...new Set([...limit, ...snaps.flatMap((x) => x.scope.pageIds)])];
  return compareSnapshots(
    snapshotOf(bd, before.ref, rev(before)),
    snapshotOf(ad, after.ref, rev(after)),
    kind,
    limit,
    placeIds,
  );
}

/** Inspect lines (figdiff projection): "<layer name>: <group> <property>: <value>"; `only`: these node ids. */
export function projectLines(snapshot: SourceSnapshot, only?: Set<string>): string[] {
  const names = new Map(snapshot.nodes.map((n) => [n.id, n.name ?? n.id]));
  const lines: string[] = [];
  for (const [id, p] of projectSnapshot(snapshot)) {
    if (only !== undefined && !only.has(id)) continue;
    for (const prop of p.properties.values()) {
      if (prop.value.state === "absent") continue;
      const syntax = prop.group === "content" ? "quoted" : "css";
      lines.push(
        `${names.get(id) ?? id}: ${prop.group} ${prop.displayName}: ${formatInspectValue(prop.value, syntax)}`,
      );
    }
  }
  return lines;
}

/** Inspect lines of a read: the subtree of nodeId (NOT_FOUND if the node is missing), else the whole read. */
export function inspectLines(d: PageDocument, nodeId: string | null): string[] {
  if (d.missingNode === true) throw new CliFailure("NOT_FOUND", `Node ${String(nodeId)} is not in the file.`);
  const ref: RemoteSourceRef = {
    kind: "remote",
    url: `https://www.figma.com/design/${d.fileKey}/`,
    fileKey: d.fileKey,
  };
  const snapshot = snapshotOf(d, ref);
  return projectLines(snapshot, nodeId === null ? undefined : subtreeIds(snapshot, nodeId));
}

/**
 * detail "inspect" of figma_cli_read: the node (in its page), or the current page without nodeId, as before the port
 * Read class, then the figdiff projection.
 */
export async function inspectRead(tab: Tab, nodeId: string | null): Promise<{ lines: string[]; source: string }> {
  const P = { nodeId, currentPage: nodeId === null, pageOfNode: true };
  const d = (await readScript(tab, DOCUMENT_SCRIPT, P, { maxBytes: MAX_BYTES })) as PageDocument;
  return { lines: inspectLines(d, nodeId), source: "figdiff projectSnapshot over exportAsync JSON_REST_V1" };
}
