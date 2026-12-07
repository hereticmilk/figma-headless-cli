// figdiff in figma-headless-cli: the page-read source and the diff ops, without a browser. Expected values come from
// the figdiff contract (spec-v2: render "- old / + new" lines, exit-3 rule hasResult) and from the inputs below.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { parseRemoteSource } from "../../figdiff/src/sources/ref.ts";
import { CliFailure } from "../../src/errors.ts";
import type { OpCtx } from "../../src/ops.ts";
import { classOf } from "../src/classes.ts";
import {
  bodyOf,
  compareSnapshots,
  compareSources,
  DOCUMENT_SCRIPT,
  inspectLines,
  figdiffColorProfile,
  liveUrl,
  parseSource,
  readSource,
  snapshotOf,
  type PageDocument,
  type Source,
} from "../src/figdiff.ts";
import { figdiffRun } from "../src/ops.ts";
import { snapshotsDir, storeSnapshot } from "../../src/snapshot.ts";
import fs from "node:fs";
import path from "node:path";
import { CHANGELOG_TOOL, DIFF_TOOL } from "../src/own-tools.ts";

const KEY = "FileKeyAAAAAAAAAAAAAAA";
const ref = (u: string) => parseRemoteSource(u);
const live = (u: string): Source => ({ kind: "live", ref: ref(u) });
const MAIN = "ZZZZZZZZZZZZZZZZZZZZZZ";

function doc(radius: number, width: number, key = KEY): PageDocument {
  return {
    fileKey: key,
    fileName: "example test library (bot)",
    colorProfile: "SRGB",
    document: {
      id: "0:0",
      name: "Document",
      type: "DOCUMENT",
      children: [
        {
          id: "0:1",
          name: "Page 1",
          type: "CANVAS",
          children: [
            {
              id: "1:2",
              name: "Button",
              type: "FRAME",
              cornerRadius: radius,
              absoluteBoundingBox: { x: 0, y: 0, width, height: 40 },
              size: { x: width, y: 40 },
              children: [],
            },
          ],
        },
      ],
    },
    components: {},
    componentSets: {},
    styles: {},
    schemaVersion: 0,
  };
}

void test("figdiff tools are own tools of class read with the same inputs", () => {
  assert.equal(classOf(DIFF_TOOL), "read");
  assert.equal(classOf(CHANGELOG_TOOL), "read");
  assert.deepEqual(DIFF_TOOL.inputSchema, CHANGELOG_TOOL.inputSchema);
  assert.deepEqual((DIFF_TOOL.inputSchema as { required: string[] }).required, ["before"]);
});

void test("parseSource: file and branch URLs; a version URL is NOT_IMPLEMENTED; other URLs are USAGE", () => {
  const file = parseSource("before", `https://www.figma.com/design/${KEY}/Lib`);
  assert.equal(file.kind, "live");
  assert.equal(file.ref.fileKey, KEY);
  assert.throws(
    () => parseSource("before", `https://www.figma.com/design/${KEY}/Lib?version-id=123`),
    (e: unknown) => e instanceof CliFailure && e.code === "NOT_IMPLEMENTED" && /live document/.test(e.message),
  );
  const branch = parseSource("after", `https://www.figma.com/design/${MAIN}/branch/${KEY}/Lib`);
  assert.equal(branch.ref.fileKey, KEY);
  assert.equal(branch.ref.claimedMainFileKey, MAIN);
  for (const bad of [undefined, "", "https://example.com/design/x", "https://www.figma.com/board/x/y"])
    assert.throws(
      () => parseSource("before", bad),
      (e: unknown) => e instanceof CliFailure && e.code === "USAGE",
    );
});

void test("liveUrl removes only version-id", () => {
  assert.equal(
    liveUrl(ref(`https://www.figma.com/design/${KEY}/Lib?version-id=9&node-id=1-2`)),
    `https://www.figma.com/design/${KEY}/Lib?node-id=1-2`,
  );
});

void test("bodyOf: a version keeps its id; a live read gets a content revision; a branch states its main file", () => {
  const v = bodyOf(doc(8, 120), ref(`https://www.figma.com/design/${KEY}/Lib?version-id=77`));
  assert.equal(v["version"], "77");
  assert.equal(v["mainFileKey"], undefined);
  const l1 = bodyOf(doc(8, 120), ref(`https://www.figma.com/design/${KEY}/Lib`));
  const l2 = bodyOf(doc(8, 120), ref(`https://www.figma.com/design/${KEY}/Lib`));
  const l3 = bodyOf(doc(12, 120), ref(`https://www.figma.com/design/${KEY}/Lib`));
  assert.match(l1["version"] as string, /^live-[0-9a-f]{16}$/);
  assert.equal(l1["version"], l2["version"]);
  assert.notEqual(l1["version"], l3["version"]);
  const b = bodyOf(doc(8, 120), ref(`https://www.figma.com/design/${MAIN}/branch/${KEY}/Lib`));
  assert.equal(b["mainFileKey"], MAIN);
});

void test("snapshotOf: the page must show the file of the URL", () => {
  assert.throws(
    () => snapshotOf(doc(8, 120, MAIN), ref(`https://www.figma.com/design/${KEY}/Lib`)),
    (e: unknown) => e instanceof CliFailure && e.code === "USAGE" && /shows file/.test(e.message),
  );
  const s = snapshotOf(doc(8, 120), ref(`https://www.figma.com/design/${KEY}/Lib?version-id=5`));
  assert.equal(s.revision, "5");
  assert.equal(s.name, "example test library (bot)");
  assert.deepEqual(s.colorProfile, { state: "value", value: "srgb" });
  const branch = snapshotOf(doc(8, 120), ref(`https://www.figma.com/design/${MAIN}/branch/${KEY}/L`));
  assert.equal(branch.branchOfFileKey, MAIN);
});

void test("figdiffColorProfile maps the Plugin API values", () => {
  assert.equal(figdiffColorProfile("DISPLAY_P3"), "display-p3");
  assert.equal(figdiffColorProfile("SRGB"), "srgb");
  assert.equal(figdiffColorProfile("LEGACY"), "srgb");
  assert.equal(figdiffColorProfile(undefined), undefined);
});

void test("compareSnapshots: two versions give the changed radius and width; the same version gives no change", () => {
  const v1 = snapshotOf(doc(8, 120), ref(`https://www.figma.com/design/${KEY}/Lib?version-id=1`));
  const v2 = snapshotOf(doc(12, 160), ref(`https://www.figma.com/design/${KEY}/Lib?version-id=2`));
  const d = compareSnapshots(v1, v2, "diff");
  assert.equal(d.changes, true);
  assert.equal(d.diff.summary.added, 0);
  assert.equal(d.diff.summary.removed, 0);
  assert.equal(d.diff.summary.changed, 1);
  assert.match(d.text, /^- border-radius: 8px;$/mu);
  assert.match(d.text, /^\+ border-radius: 12px;$/mu);
  assert.match(d.text, /^- width: 120px;$/mu);
  assert.match(d.text, /^\+ width: 160px;$/mu);
  const c = compareSnapshots(v1, v2, "changelog");
  assert.match(c.text, /Changelog for/u);
  assert.match(c.text, /border-radius: 8px -> 12px/u);
  const same = compareSnapshots(v1, v1, "diff");
  assert.equal(same.changes, false);
  assert.deepEqual(
    [same.diff.summary.added, same.diff.summary.removed, same.diff.summary.changed, same.diff.summary.indeterminate],
    [0, 0, 0, 0],
  );
});

void test("figdiffRun refuses bad inputs before any page read", async () => {
  const ctx = {
    tabs: {
      run: () => Promise.reject(new Error("no page read expected")),
      queue: { run: () => Promise.reject(new Error("no page read expected")) },
    },
  } as unknown as OpCtx;
  const usage = (e: unknown): boolean => e instanceof CliFailure && e.code === "USAGE";
  await assert.rejects(figdiffRun(ctx, {}, "diff"), usage);
  await assert.rejects(figdiffRun(ctx, { before: "https://example.com/x" }, "diff"), usage);
  await assert.rejects(
    figdiffRun(ctx, { before: `https://www.figma.com/design/${KEY}/L`, nodeId: "x; drop" }, "changelog"),
    usage,
  );
});

void test("nodeId on one side only: the other side is empty and the diff shows the layer added", () => {
  const empty: PageDocument = {
    ...doc(8, 120),
    missingNode: true,
    document: { id: "0:0", name: "Document", type: "DOCUMENT", children: [] },
  };
  const before = snapshotOf(empty, ref(`https://www.figma.com/design/${KEY}/Lib?version-id=1`));
  const after = snapshotOf(doc(8, 120), ref(`https://www.figma.com/design/${KEY}/Lib?version-id=2`));
  const r = compareSnapshots(before, after, "diff");
  assert.equal(r.changes, true);
  assert.ok(r.diff.summary.added >= 1, JSON.stringify(r.diff.summary));
  assert.equal(r.diff.summary.removed, 0);
});

void test("nodeId on neither side is NOT_FOUND", async () => {
  const empty: PageDocument = {
    ...doc(8, 120),
    missingNode: true,
    document: { id: "0:0", name: "Document", type: "DOCUMENT", children: [] },
  };
  const ctx = { tabs: { run: () => Promise.resolve({ value: empty }) } } as unknown as OpCtx;
  await assert.rejects(
    figdiffRun(ctx, { before: `https://www.figma.com/design/${KEY}/L`, nodeId: "9:9" }, "diff"),
    (e: unknown) => e instanceof CliFailure && e.code === "NOT_FOUND",
  );
});

const frame = (id: string, name: string, x: number, children: unknown[] = [], radius = 0) => ({
  id,
  name,
  type: "FRAME",
  cornerRadius: radius,
  absoluteBoundingBox: { x, y: 0, width: 100, height: 40 },
  size: { x: 100, y: 40 },
  children,
});
function pageDoc(children: unknown[], pages: unknown[] = []): PageDocument {
  return {
    ...doc(8, 120),
    document: {
      id: "0:0",
      name: "Document",
      type: "DOCUMENT",
      children: [{ id: "0:1", name: "Page 1", type: "CANVAS", children }, ...pages],
    },
  };
}
const v = (n: number) => ref(`https://www.figma.com/design/${KEY}/Lib?version-id=${n}`);

void test("nodeId: a move of the node to another parent is a change of the node; other layers are out of scope", () => {
  const before = pageDoc([frame("1:1", "Header", 0, [frame("1:2", "Icon", 0)]), frame("1:3", "Footer", 200, [], 4)]);
  const after = pageDoc([frame("1:1", "Header", 0), frame("1:3", "Footer", 200, [frame("1:2", "Icon", 200)], 9)]);
  const r = compareSnapshots(snapshotOf(before, v(1)), snapshotOf(after, v(2)), "diff", "1:2");
  assert.deepEqual(
    [r.diff.summary.added, r.diff.summary.removed, r.diff.summary.changed],
    [0, 0, 1],
    JSON.stringify(r.diff.summary),
  );
  assert.equal(r.diff.scopes.flatMap((s) => s.layers)[0]?.after?.id, "1:2");
  // Without nodeId the radius of Footer is a change too.
  const all = compareSnapshots(snapshotOf(before, v(1)), snapshotOf(after, v(2)), "diff");
  assert.ok(all.diff.summary.changed > 1, JSON.stringify(all.diff.summary));
});

void test("nodeId on one side only: exactly the node is added (the page is not)", () => {
  const before: PageDocument = { ...pageDoc([frame("1:1", "Header", 0)]), missingNode: true };
  const after = pageDoc([frame("1:1", "Header", 0), frame("1:2", "Icon", 300)]);
  const r = compareSnapshots(snapshotOf(before, v(1)), snapshotOf(after, v(2)), "diff", "1:2");
  assert.deepEqual([r.diff.summary.added, r.diff.summary.removed, r.diff.summary.changed], [1, 0, 0]);
});

/** Runs DOCUMENT_SCRIPT against a fake Plugin API (two pages; node 1:2 on page 2). */
async function runDocumentScript(P: Record<string, unknown>): Promise<PageDocument> {
  const mk = (id: string, type: string, parent: unknown) => {
    const n: Record<string, unknown> = { id, name: id, type, parent };
    n["exportAsync"] = () =>
      Promise.resolve({ document: { id, name: id, type: type === "PAGE" ? "CANVAS" : type, children: [] } });
    return n;
  };
  const p1 = mk("0:1", "PAGE", null);
  const p2 = mk("0:2", "PAGE", null);
  const node = mk("1:2", "FRAME", p2);
  const figma = {
    fileKey: KEY,
    root: { name: "F", documentColorProfile: "SRGB", children: [p1, p2] },
    currentPage: p1,
    loadAllPagesAsync: () => Promise.resolve(),
    getNodeByIdAsync: (id: string) => Promise.resolve(id === "1:2" ? node : null),
  };
  const proto = Object.getPrototypeOf(async function () {
    await Promise.resolve();
  }) as { constructor: new (...a: string[]) => (...x: unknown[]) => Promise<unknown> };
  const AsyncFunction = proto.constructor;
  return (await new AsyncFunction("figma", "P", DOCUMENT_SCRIPT)(figma, P)) as PageDocument;
}
const pageIds = (d: PageDocument) => ((d.document["children"] ?? []) as { id: string }[]).map((c) => c.id);

void test("DOCUMENT_SCRIPT: nodeId exports the page of the node; a missing node falls back to all pages", async () => {
  // Diff: all pages also with nodeId (a node can move to another page).
  assert.deepEqual(pageIds(await runDocumentScript({ nodeId: "1:2" })), ["0:1", "0:2"]);
  const missing = await runDocumentScript({ nodeId: "9:9" });
  assert.equal(missing.missingNode, true);
  assert.deepEqual(pageIds(missing), ["0:1", "0:2"]);
  // Inspect: the page of the node only; a missing node reads no page.
  assert.deepEqual(pageIds(await runDocumentScript({ nodeId: "1:2", pageOfNode: true })), ["0:2"]);
  const strict = await runDocumentScript({ nodeId: "9:9", pageOfNode: true });
  assert.equal(strict.missingNode, true);
  assert.deepEqual(pageIds(strict), []);
  assert.deepEqual(pageIds(await runDocumentScript({ nodeId: null, currentPage: true })), ["0:1"]);
  assert.deepEqual(pageIds(await runDocumentScript({ nodeId: null })), ["0:1", "0:2"]);
});

void test("inspect: a missing node is NOT_FOUND; a node gives only the lines of its subtree", () => {
  const d = pageDoc([
    frame("1:1", "Header", 0, [frame("1:2", "Icon", 0, [], 6)], 3),
    frame("1:3", "Footer", 200, [], 4),
  ]);
  assert.throws(
    () => inspectLines({ ...d, missingNode: true }, "9:9"),
    (e: unknown) => e instanceof CliFailure && e.code === "NOT_FOUND",
  );
  const lines = inspectLines(d, "1:2");
  assert.ok(lines.length > 0);
  assert.ok(
    lines.every((l) => l.startsWith("Icon: ")),
    lines.join("\n"),
  );
  assert.ok(inspectLines(d, null).some((l) => l.startsWith("Footer: ")));
});

/** A fake tab registry: the cached tab shows `cachedUrl`; a reload opens `url` as given. */
function liveTabs(cachedUrl: string, body: PageDocument) {
  const calls: { url: string; reload: boolean }[] = [];
  const ctx = {
    tabs: {
      run: async (url: string, _s: number, fn: (tab: unknown) => Promise<unknown>, opts: { reload?: boolean } = {}) => {
        calls.push({ url, reload: opts.reload === true });
        const shown = opts.reload === true ? url : cachedUrl;
        const tab = { page: { url: () => shown }, __body: body };
        return { value: await fn(tab) };
      },
    },
  } as unknown as OpCtx;
  return { ctx, calls };
}
const fromTab = { read: (tab: unknown) => Promise.resolve((tab as { __body: PageDocument }).__body) };

void test("live read: a cached tab that shows a version is not read as the live file (reload)", async () => {
  const { ctx, calls } = liveTabs(`https://www.figma.com/design/${KEY}/Lib?version-id=7`, doc(12, 120));
  await readSource(ctx, live(`https://www.figma.com/design/${KEY}/Lib`), null, fromTab);
  assert.deepEqual(
    calls.map((c) => c.reload),
    [false, true],
  );
});

void test("branch: a tab of the branch under another main file refuses the claimed main file", async () => {
  const OTHER = "QQQQQQQQQQQQQQQQQQQQQQ";
  const { ctx } = liveTabs(`https://www.figma.com/design/${OTHER}/branch/${KEY}/Lib`, doc(8, 120));
  await assert.rejects(
    readSource(ctx, live(`https://www.figma.com/design/${MAIN}/branch/${KEY}/Lib`), null, fromTab),
    (e: unknown) => e instanceof CliFailure && e.code === "USAGE" && /main file/.test(e.message),
  );
  const ok = liveTabs(`https://www.figma.com/design/${MAIN}/branch/${KEY}/Lib`, doc(8, 120));
  const d = await readSource(ok.ctx, live(`https://www.figma.com/design/${MAIN}/branch/${KEY}/Lib`), null, fromTab);
  assert.equal(d.fileKey, KEY);
});

void test("nodeId: a move of the node to another page is a change, not a removal", () => {
  const page2 = (children: unknown[]) => ({ id: "0:2", name: "Archive", type: "CANVAS", children });
  const before = pageDoc([frame("1:1", "Card", 0, [frame("1:2", "Icon", 0)])], [page2([])]);
  const after = pageDoc([frame("1:1", "Card", 0)], [page2([frame("1:2", "Icon", 0)])]);
  const r = compareSnapshots(snapshotOf(before, v(1)), snapshotOf(after, v(2)), "diff", "1:1");
  assert.deepEqual([r.diff.summary.added, r.diff.summary.removed, r.diff.summary.changed], [0, 0, 1]);
});

void test("nodeId: a new place of the node among its siblings (child order of the parent) is a change", () => {
  const before = pageDoc([frame("1:1", "Row", 0, [frame("1:2", "Icon", 0), frame("1:3", "Label", 100)])]);
  const after = pageDoc([frame("1:1", "Row", 0, [frame("1:3", "Label", 100), frame("1:2", "Icon", 0)])]);
  const r = compareSnapshots(snapshotOf(before, v(1)), snapshotOf(after, v(2)), "diff", "1:2");
  assert.equal(r.changes, true);
  const props = r.diff.scopes.flatMap((s) => s.layers).flatMap((l) => l.properties);
  assert.deepEqual(
    props.map((p) => (p.group === "projection" ? p.feature : p.property)),
    ["child order"],
  );
  // A change of another property of the parent stays out of scope.
  const after2 = pageDoc([frame("1:1", "Row", 0, [frame("1:2", "Icon", 0), frame("1:3", "Label", 100)], 7)]);
  assert.equal(compareSnapshots(snapshotOf(before, v(1)), snapshotOf(after2, v(2)), "diff", "1:2").changes, false);
});

void test("no-wait: a busy file gives BUSY for the live read", async () => {
  const seen: { noWait?: boolean }[] = [];
  const ctx = {
    noWait: true,
    tabs: {
      run: (_u: string, _s: number, _f: unknown, opts: { noWait?: boolean } = {}) => {
        seen.push(opts);
        return Promise.reject(new CliFailure("BUSY", "busy"));
      },
      queue: {
        queued: () => 1,
        run: () => Promise.reject(new Error("no queue place expected")),
      },
    },
  } as unknown as OpCtx;
  await assert.rejects(
    readSource(ctx, live(`https://www.figma.com/design/${KEY}/Lib`), null),
    (e: unknown) => e instanceof CliFailure && e.code === "BUSY",
  );
  assert.equal(seen[0]?.noWait, true);
});

void test("nodeId: a swap of two other siblings is not a change of the node", () => {
  const row = (ids: [string, string][]) =>
    pageDoc([
      frame(
        "1:1",
        "Row",
        0,
        ids.map(([id, name]) => frame(id, name, 0)),
      ),
    ]);
  const before = row([
    ["1:2", "Selected"],
    ["1:3", "A"],
    ["1:4", "B"],
  ]);
  const after = row([
    ["1:2", "Selected"],
    ["1:4", "B"],
    ["1:3", "A"],
  ]);
  for (const kind of ["diff", "changelog"] as const)
    assert.equal(compareSnapshots(snapshotOf(before, v(1)), snapshotOf(after, v(2)), kind, "1:2").changes, false);
  // The node itself moves among the same siblings: a change.
  const moved = row([
    ["1:3", "A"],
    ["1:2", "Selected"],
    ["1:4", "B"],
  ]);
  assert.equal(compareSnapshots(snapshotOf(before, v(1)), snapshotOf(moved, v(2)), "diff", "1:2").changes, true);
});

void test("a rejected source URL does not come back in the error", async () => {
  const ctx = { tabs: { run: () => Promise.reject(new Error("no read")) } } as unknown as OpCtx;
  for (const bad of [
    "//www.figma.com/proto/DemoFileKey1234567890?token=DEMO_MARKER",
    "https://www.figma.com/proto/DemoFileKey1234567890?token=DEMO_MARKER",
    "https://example.com/design/DemoFileKey1234567890?token=DEMO_MARKER",
  ])
    await assert.rejects(figdiffRun(ctx, { before: bad }, "diff"), (e: unknown) => {
      assert.ok(e instanceof CliFailure && e.code === "USAGE");
      assert.doesNotMatch(JSON.stringify({ m: e.message, d: e.details }), /DEMO_MARKER|DemoFileKey/);
      return true;
    });
});

void test("branch: a tab that does not show the main file is opened again; no proof is USAGE", async () => {
  const short = `https://www.figma.com/design/${KEY}/Lib`;
  const ok = liveTabs(short, doc(8, 120));
  await readSource(ok.ctx, live(`https://www.figma.com/design/${MAIN}/branch/${KEY}/Lib`), null, fromTab);
  assert.deepEqual(
    ok.calls.map((c) => c.reload),
    [false, true],
  );
  // Figma shows the short form also after the reload: the main file is not proven.
  const calls: boolean[] = [];
  const ctx = {
    tabs: {
      run: async (_u: string, _s: number, fn: (tab: unknown) => Promise<unknown>, o: { reload?: boolean } = {}) => {
        calls.push(o.reload === true);
        return { value: await fn({ page: { url: () => short }, __body: doc(8, 120) }) };
      },
    },
  } as unknown as OpCtx;
  await assert.rejects(
    readSource(ctx, live(`https://www.figma.com/design/${MAIN}/branch/${KEY}/Lib`), null, fromTab),
    (e: unknown) => e instanceof CliFailure && e.code === "USAGE" && /main file .* is not proven\.$/.test(e.message),
  );
  assert.deepEqual(calls, [false, true]);
});

// ---------- snapshots as diff sources ----------

const snapOf = (
  d: PageDocument,
  pageIdsIn: string[],
  nodeIds: string[] = [],
  ids: string[] = nodeIds.length > 0 ? nodeIds : pageIdsIn,
) =>
  storeSnapshot(
    { ...d, scope: { ids, pageIds: pageIdsIn, nodeIds, missing: [] } },
    `https://www.figma.com/design/${KEY}/Lib`,
    null,
  ).snapshotId;
/** Fake tabs: the live tab shows the file; the read gets P and returns `body`. */
function liveRead(body: PageDocument) {
  const seen: Record<string, unknown>[] = [];
  const ctx = {
    tabs: {
      run: async (_u: string, _s: number, fn: (tab: unknown) => Promise<unknown>) => ({
        value: await fn({ page: { url: () => `https://www.figma.com/design/${KEY}/Lib` } }),
      }),
    },
  } as unknown as OpCtx;
  return { ctx, seen, read: (_t: unknown, P: Record<string, unknown>) => (seen.push(P), Promise.resolve(body)) };
}

void test("a version URL source is NOT_IMPLEMENTED with the evidence, before any read", async () => {
  const ctx = { tabs: { run: () => Promise.reject(new Error("no read")) } } as unknown as OpCtx;
  await assert.rejects(
    figdiffRun(ctx, { before: `https://www.figma.com/design/${KEY}/Lib?version-id=5` }, "diff"),
    (e: unknown) => e instanceof CliFailure && e.code === "NOT_IMPLEMENTED" && /snapshot/.test(e.message),
  );
});

void test("snapshot -> live: the live side reads the snapshot pages; exactly the edit; same state is empty", async () => {
  const before = pageDoc([frame("1:2", "Gate", 0, [], 8)]);
  const id = snapOf(before, ["0:1"]);
  const edited = liveRead(pageDoc([frame("1:2", "Gate", 0, [], 12)]));
  const src = parseSource("before", id);
  assert.equal(src.kind, "snapshot");
  const readLive = (l: ReturnType<typeof liveRead>) => (s: Source, n: string | null) =>
    readSource(l.ctx, s, n, { read: l.read });
  const r = await compareSources(
    src,
    parseSource("after", `https://www.figma.com/design/${KEY}/Lib`),
    "diff",
    null,
    readLive(edited),
  );
  assert.deepEqual(edited.seen, [{ nodeId: null }]);
  assert.deepEqual([r.diff.summary.added, r.diff.summary.removed, r.diff.summary.changed], [0, 0, 1]);
  assert.match(r.text, /^- border-radius: 8px;$/mu);
  assert.match(r.text, /^\+ border-radius: 12px;$/mu);
  const same = liveRead(before);
  assert.equal(
    (
      await compareSources(
        src,
        parseSource("after", `https://www.figma.com/design/${KEY}/Lib`),
        "diff",
        null,
        readLive(same),
      )
    ).changes,
    false,
  );
});

void test("two snapshots: exactly the edit; other page scopes are USAGE; node ids of the scope limit the diff", async () => {
  const s1 = snapOf(pageDoc([frame("1:2", "Gate", 0, [], 8), frame("1:3", "Other", 200, [], 1)]), ["0:1"], ["1:2"]);
  const s2 = snapOf(pageDoc([frame("1:2", "Gate", 0, [], 12), frame("1:3", "Other", 200, [], 2)]), ["0:1"], ["1:2"]);
  const ctx = { tabs: { run: () => Promise.reject(new Error("no live read")) } } as unknown as OpCtx;
  const r = (await figdiffRun(ctx, { before: s1, after: s2 }, "diff")).data as {
    structuredContent: { summary: { changed: number; propertiesChanged: number } };
  };
  // Only Gate (1:2, the node of the scope): the radius of Other is out of scope.
  assert.deepEqual([r.structuredContent.summary.changed, r.structuredContent.summary.propertiesChanged], [1, 1]);
  const s3 = snapOf(
    pageDoc([frame("1:2", "Gate", 0, [], 12)], [{ id: "0:2", name: "P2", type: "CANVAS", children: [] }]),
    ["0:1", "0:2"],
  );
  await assert.rejects(
    figdiffRun(ctx, { before: s1, after: s3 }, "diff"),
    (e: unknown) => e instanceof CliFailure && e.code === "USAGE" && /same scope/.test(e.message),
  );
});

void test("snapshot -> live: the live side reads all pages, so a move of the node to another page is a change", async () => {
  const p2 = (children: unknown[]) => ({ id: "0:2", name: "P2", type: "CANVAS", children });
  const id = snapOf(pageDoc([frame("1:1", "Card", 0, [frame("1:2", "Icon", 0)])]), ["0:1"], ["1:2"]);
  const l = liveRead(pageDoc([frame("1:1", "Card", 0)], [p2([frame("1:2", "Icon", 0)])]));
  const r = await compareSources(
    parseSource("b", id),
    live(`https://www.figma.com/design/${KEY}/Lib`),
    "diff",
    null,
    (s, n) => readSource(l.ctx, s, n, { read: l.read }),
  );
  assert.deepEqual(l.seen, [{ nodeId: null }]);
  assert.deepEqual([r.diff.summary.added, r.diff.summary.removed, r.diff.summary.changed], [0, 0, 1]);
});

void test("a scope of a page and a node keeps the changes of the whole page", async () => {
  const p2 = (children: unknown[]) => ({ id: "0:2", name: "P2", type: "CANVAS", children });
  const before = pageDoc([frame("1:2", "Gate", 0, [], 8)], [p2([frame("2:1", "Other", 0, [], 1)])]);
  const after = pageDoc([frame("1:2", "Gate", 0, [], 8)], [p2([frame("2:1", "Other", 0, [], 5)])]);
  const s1 = snapOf(before, ["0:1", "0:2"], ["1:2"], ["1:2", "0:2"]);
  const s2 = snapOf(after, ["0:1", "0:2"], ["1:2"], ["1:2", "0:2"]);
  const ctx = { tabs: { run: () => Promise.reject(new Error("no live read")) } } as unknown as OpCtx;
  const r = (await figdiffRun(ctx, { before: s1, after: s2 }, "diff")).data as {
    structuredContent: { summary: { changed: number } };
  };
  assert.equal(r.structuredContent.summary.changed, 1);
});

void test("a snapshot without scope.ids limits to its node ids, else its pages", async () => {
  const before = pageDoc([frame("1:2", "Gate", 0, [], 8), frame("1:3", "Other", 200, [], 1)]);
  const after = pageDoc([frame("1:2", "Gate", 0, [], 12), frame("1:3", "Other", 200, [], 2)]);
  const old = (d: PageDocument) => {
    const s = storeSnapshot(
      { ...d, scope: { ids: [], pageIds: ["0:1"], nodeIds: ["1:2"], missing: [] } },
      `https://www.figma.com/design/${KEY}/Lib`,
      null,
    );
    const legacy = { ...s, scope: { pageIds: ["0:1"], nodeIds: ["1:2"] } };
    fs.writeFileSync(path.join(snapshotsDir(), `${s.snapshotId}.json`), JSON.stringify(legacy));
    return s.snapshotId;
  };
  const ctx = { tabs: { run: () => Promise.reject(new Error("no live read")) } } as unknown as OpCtx;
  const r = (await figdiffRun(ctx, { before: old(before), after: old(after) }, "diff")).data as {
    structuredContent: { summary: { changed: number; propertiesChanged: number } };
  };
  assert.deepEqual([r.structuredContent.summary.changed, r.structuredContent.summary.propertiesChanged], [1, 1]);
});

// figdiff with a snapshot side, a nodeId on a page outside
// the snapshot pages showed as added (or removed): the snapshot has no data there. Now USAGE; a node on a snapshot
// page that the snapshot does not have is still a real addition.
void test("figdiff nodeId on a page outside the snapshot pages is USAGE, not a false addition", async () => {
  const p2 = (children: unknown[]) => ({ id: "0:2", name: "P2", type: "CANVAS", children });
  const id = snapOf(pageDoc([frame("1:2", "Gate", 0, [], 8)]), ["0:1"]);
  const l = liveRead(
    pageDoc([frame("1:2", "Gate", 0, [], 8), frame("1:9", "New", 300)], [p2([frame("2:1", "Other", 0)])]),
  );
  const run = (nodeId: string, swap = false) => {
    const snap = parseSource("s", id);
    const lv = live(`https://www.figma.com/design/${KEY}/Lib`);
    return compareSources(swap ? lv : snap, swap ? snap : lv, "diff", nodeId, (s, n) =>
      readSource(l.ctx, s, n, { read: l.read }),
    );
  };
  for (const swap of [false, true])
    await assert.rejects(
      run("2:1", swap),
      (e: unknown) =>
        e instanceof CliFailure && e.code === "USAGE" && /outside the pages of the snapshot/.test(e.message),
    );
  const r = await run("1:9");
  assert.deepEqual([r.diff.summary.added, r.diff.summary.removed], [1, 0]);
});

// figdiff a move of Button from the first Slot to the second
// Slot (two frames with the same name in Container) showed the same path on both sides. An ambiguous path segment now
// carries the place of that frame among its same-name siblings.
void test("figdiff a move between two same-name frames shows the old and the new place", () => {
  const btn = frame("1:9", "Button", 0);
  const container = (a: unknown[], b: unknown[]) =>
    frame("1:1", "Container", 0, [frame("1:2", "Slot", 0, a), frame("1:3", "Slot", 200, b)]);
  const s1 = snapshotOf(pageDoc([container([btn], [])]), ref(`https://www.figma.com/design/${KEY}/Lib`), "1");
  const s2 = snapshotOf(pageDoc([container([], [btn])]), ref(`https://www.figma.com/design/${KEY}/Lib`), "2");
  const diff = compareSnapshots(s1, s2, "diff");
  assert.match(diff.text, /"Slot"\[1 of 2\]"\/Button" -> FRAME "Slot"\[2 of 2\]"\/Button"/u, diff.text);
  const log = compareSnapshots(s1, s2, "changelog");
  assert.match(log.text, /Slot"\[1 of 2\]"\/Button/u, log.text);
  assert.match(log.text, /Slot"\[2 of 2\]"\/Button/u, log.text);
});

// figdiff when the second Slot also moves to the first place,
// each snapshot numbers it 1, so both sides showed "Slot [1 of 2]". The after side now uses the numbers of the before
// snapshot for a frame that exists there.
void test("figdiff a move to a same-name frame that also changed its place shows two places", () => {
  const btn = frame("1:9", "Button", 0);
  const s1 = snapshotOf(
    pageDoc([frame("1:1", "Container", 0, [frame("1:2", "Slot", 0, [btn]), frame("1:3", "Slot", 200, [])])]),
    ref(`https://www.figma.com/design/${KEY}/Lib`),
    "1",
  );
  const s2 = snapshotOf(
    pageDoc([frame("1:1", "Container", 0, [frame("1:3", "Slot", 200, [btn]), frame("1:2", "Slot", 0, [])])]),
    ref(`https://www.figma.com/design/${KEY}/Lib`),
    "2",
  );
  const diff = compareSnapshots(s1, s2, "diff", "1:9");
  assert.match(diff.text, /"Slot"\[1 of 2\]"\/Button" -> FRAME "Slot"\[2 of 2\]"\/Button"/u, diff.text);
  const log = compareSnapshots(s1, s2, "changelog", "1:9");
  assert.match(log.text, /Slot"\[1 of 2\]"\/Button.*->.*Slot"\[2 of 2\]"\/Button/u, log.text);
});

// figdiff: a one-page snapshot did not show a move of its page in
// the page list. The page read now states the order of all pages; a snapshot keeps it; a snapshot older than this
// change has no page order and stays readable.
void test("figdiff DOCUMENT_SCRIPT states the order of all pages, also for a one-page read", async () => {
  for (const P of [{ scopeIds: ["0:2"] }, { nodeId: null, currentPage: true }, { nodeId: null }]) {
    const d = await runDocumentScript(P);
    assert.deepEqual(d.pageOrder, [
      { id: "0:1", name: "0:1" },
      { id: "0:2", name: "0:2" },
    ]);
  }
});

void test("figdiff a move of the page of a one-page snapshot is a change; an old snapshot is still readable", async () => {
  const p0 = (children: unknown[]) => ({ id: "0:0x", name: "P0", type: "CANVAS", children });
  const p2 = (children: unknown[]) => ({ id: "0:2", name: "P2", type: "CANVAS", children });
  const order = (ids: string[]) =>
    ids.map((id) => ({ id, name: id === "0:1" ? "Page 1" : id === "0:2" ? "P2" : "P0" }));
  // The snapshot holds page 0:1 only; the file has pages 0:1, 0:2.
  const snap: PageDocument = { ...pageDoc([frame("1:2", "Gate", 0, [], 8)]), pageOrder: order(["0:1", "0:2"]) };
  const id = snapOf(snap, ["0:1"]);
  const moved: PageDocument = {
    ...doc(8, 120),
    document: {
      id: "0:0",
      name: "Document",
      type: "DOCUMENT",
      children: [p2([]), (pageDoc([frame("1:2", "Gate", 0, [], 8)]).document["children"] as unknown[])[0]],
    },
    pageOrder: order(["0:2", "0:1"]),
  };
  const run = async (body: PageDocument, snapId = id) => {
    const l = liveRead(body);
    return compareSources(
      parseSource("b", snapId),
      live(`https://www.figma.com/design/${KEY}/Lib`),
      "diff",
      null,
      (s, n) => readSource(l.ctx, s, n, { read: l.read }),
    );
  };
  const r = await run(moved);
  assert.ok(r.changes, r.text);
  assert.equal(r.diff.summary.changed, 1, JSON.stringify(r.diff.summary));
  assert.match(r.text, /child order/u, r.text);
  // No page move: no change (the stubs of the pages outside the scope are not changes).
  const same: PageDocument = {
    ...pageDoc([frame("1:2", "Gate", 0, [], 8)], [p2([frame("2:1", "Other", 0)])]),
    pageOrder: order(["0:1", "0:2"]),
  };
  const r0 = await run(same);
  assert.equal(r0.changes, false, r0.text);
  // A new page in front of the scope page is an insertion, not a move of the scope page (the engine rule of child
  // order, figdiff src/inspect/diff.ts childOrderChange); the new page is outside the scope.
  const added: PageDocument = {
    ...pageDoc([frame("1:2", "Gate", 0, [], 8)], [p2([])]),
    pageOrder: order(["0:0x", "0:1", "0:2"]),
  };
  added.document["children"] = [p0([]), ...(added.document["children"] as unknown[])];
  assert.equal((await run(added)).changes, false);
  // The scope page moved behind a page that the file already had: a move.
  const behind: PageDocument = {
    ...pageDoc([frame("1:2", "Gate", 0, [], 8)], [p2([])]),
    pageOrder: order(["0:0x", "0:2", "0:1"]),
  };
  behind.document["children"] = [p0([]), p2([]), (behind.document["children"] as unknown[])[0]];
  const snap3 = snapOf({ ...pageDoc([frame("1:2", "Gate", 0, [], 8)]), pageOrder: order(["0:0x", "0:1", "0:2"]) }, [
    "0:1",
  ]);
  assert.equal((await run(behind, snap3)).changes, true);
  // a snapshot by a frame id (scope.ids = the frame) also shows a move of its page.
  const byFrame = snapOf(snap, ["0:1"], ["1:2"]);
  const rf = await run(moved, byFrame);
  assert.ok(rf.changes, rf.text);
  assert.match(rf.text, /child order/u, rf.text);
  // A snapshot made before this change (no pageOrder) is read as before: no page order check.
  const oldId = snapOf(pageDoc([frame("1:2", "Gate", 0, [], 8)]), ["0:1"]);
  assert.equal((await run(moved, oldId)).changes, false);
});

// a page deleted during the read
// is exported but not in pageOrder; the snapshot would show a false move. The save is refused.
void test("figdiff a snapshot whose exported page is not in pageOrder is not stored", () => {
  const p2 = { id: "0:2", name: "P2", type: "CANVAS", children: [] };
  const d: PageDocument = {
    ...pageDoc([frame("1:2", "Gate", 0)], [p2]),
    pageOrder: [{ id: "0:2", name: "P2" }],
    scope: { ids: ["0:1", "0:2"], pageIds: ["0:1", "0:2"], nodeIds: [], missing: [] },
  };
  assert.throws(
    () => storeSnapshot(d, `https://www.figma.com/design/${KEY}/Lib`, null),
    (e: unknown) => e instanceof CliFailure && e.code === "BUSY",
  );
});

// with nodeId (for example the
// document root 0:0), the page stubs of a new snapshot showed as added pages against an old snapshot. Stubs are only
// for the page order of a diff without nodeId.
void test("figdiff page stubs give no record with nodeId, old and new snapshot in both orders", async () => {
  const page = pageDoc([frame("1:2", "Gate", 0, [], 8)]);
  const order = [
    { id: "0:1", name: "Page 1" },
    { id: "0:2", name: "Specs" },
    { id: "0:3", name: "Archive" },
  ];
  const oldId = snapOf(page, ["0:1"]);
  const newId = snapOf({ ...page, pageOrder: order }, ["0:1"]);
  const ctx = { tabs: { run: () => Promise.reject(new Error("no live read")) } } as unknown as OpCtx;
  for (const [b, a] of [
    [oldId, newId],
    [newId, oldId],
  ] as const) {
    const r = await compareSources(parseSource("b", b), parseSource("a", a), "diff", "0:0", (s, n) =>
      readSource(ctx, s, n),
    );
    assert.equal(r.changes, false, r.text);
  }
});

// with nodeId of the
// snapshot page, a move of that page shows; with the document root 0:0, pages outside the snapshot give no record.
void test("figdiff nodeId of a page shows its move; the document root means the snapshot scope", async () => {
  const archive = (children: unknown[]) => ({ id: "0:2", name: "Archive", type: "CANVAS", children });
  const order = (ids: string[]) => ids.map((id) => ({ id, name: id === "0:1" ? "Page 1" : "Archive" }));
  const page = pageDoc([frame("1:2", "Gate", 0, [], 8)]);
  const id = snapOf({ ...page, pageOrder: order(["0:1", "0:2"]) }, ["0:1"]);
  const run = async (body: PageDocument, nodeId: string | null) => {
    const l = liveRead(body);
    return compareSources(
      parseSource("b", id),
      live(`https://www.figma.com/design/${KEY}/Lib`),
      "diff",
      nodeId,
      (s, n) => readSource(l.ctx, s, n, { read: l.read }),
    );
  };
  const same: PageDocument = {
    ...pageDoc([frame("1:2", "Gate", 0, [], 8)], [archive([frame("2:1", "Old", 0)])]),
    pageOrder: order(["0:1", "0:2"]),
  };
  const moved: PageDocument = { ...same, pageOrder: order(["0:2", "0:1"]) };
  moved.document = { ...same.document, children: [...(same.document["children"] as unknown[])].reverse() };
  const r1 = await run(moved, "0:1");
  assert.ok(r1.changes, r1.text);
  assert.match(r1.text, /child order/u, r1.text);
  for (const body of [
    same,
    { ...same, document: { ...same.document, children: [(same.document["children"] as unknown[])[0], archive([])] } },
  ]) {
    const r0 = await run(body, "0:0");
    assert.equal(r0.changes, false, r0.text);
  }
  const rm = await run(moved, "0:0");
  assert.match(rm.text, /child order/u, rm.text);
});

// A ?branch-id= URL names the branch for the core (src/url.ts), but figdiff
// took the main key as the source, so diff and changelog failed with USAGE on the branch tab. The source of such a URL
// is the branch with its claimed main file, as for /design/<main>/branch/<branch>/.
void test("a ?branch-id= source is the branch, as the canonical branch URL", async () => {
  const { parseSource } = await import("../src/figdiff.ts");
  const MAIN = "FFFFFFFFFFFFFF00000001";
  const BR = "FFFFFFFFFFFFFF00000002";
  const q = parseSource("before", `https://www.figma.com/design/${MAIN}/Design?branch-id=${BR}`);
  const c = parseSource("before", `https://www.figma.com/design/${MAIN}/branch/${BR}/Design`);
  assert.equal(q.kind, "live");
  assert.equal(q.ref.fileKey, BR);
  assert.equal(q.ref.claimedMainFileKey, MAIN);
  assert.equal(q.ref.fileKey, c.ref.fileKey);
  assert.equal(q.ref.claimedMainFileKey, c.ref.claimedMainFileKey);
});

// a FigJam board URL with ?branch-id= became a design branch URL; it must stay refused.
void test("a board URL with ?branch-id= stays USAGE", async () => {
  const { parseSource } = await import("../src/figdiff.ts");
  assert.throws(
    () =>
      parseSource("before", "https://www.figma.com/board/FFFFFFFFFFFFFF00000001/x?branch-id=FFFFFFFFFFFFFF00000002"),
    { code: "USAGE" },
  );
});

// A /file/<main>/...?branch-id= URL (the core reads /file/ as
// a design URL) stayed the main file for figdiff.
void test("a /file/ URL with ?branch-id= is the branch too", async () => {
  const { parseSource } = await import("../src/figdiff.ts");
  const q = parseSource(
    "before",
    "https://www.figma.com/file/FFFFFFFFFFFFFF00000001/Kit?branch-id=FFFFFFFFFFFFFF00000002",
  );
  assert.equal(q.ref.fileKey, "FFFFFFFFFFFFFF00000002");
  assert.equal(q.ref.claimedMainFileKey, "FFFFFFFFFFFFFF00000001");
});

// A move of an INSTANCE between two same-name frames, compared with
// the nodeId of the instance, rendered the scope header without the places: one path on both sides.
void test("an instance moved between same-name frames shows both places in the diff", () => {
  const inst = { ...frame("1:9", "Button", 0), type: "INSTANCE", componentId: "9:9" };
  const card = (a: unknown[], b: unknown[]) => [frame("1:2", "Card", 0, a), frame("1:3", "Card", 200, b)];
  const s1 = snapshotOf(pageDoc(card([inst], [])), ref(`https://www.figma.com/design/${KEY}/Lib`), "1");
  const s2 = snapshotOf(pageDoc(card([], [inst])), ref(`https://www.figma.com/design/${KEY}/Lib`), "2");
  const diff = compareSnapshots(s1, s2, "diff", "1:9");
  assert.match(diff.text, /Card"\[1 of 2\]"\/Button/u, diff.text);
  assert.match(diff.text, /Card"\[2 of 2\]"\/Button/u, diff.text);
});

// The core keeps /file/<main>/branch/<branch>/ (a /file/ URL of a
// branch), and snapshot save stores it, but figdiff reads a branch only under /design/. A /file/ source is the same
// design URL.
void test("a /file/<main>/branch/<branch>/ source is the branch", async () => {
  const { parseSource } = await import("../src/figdiff.ts");
  const q = parseSource(
    "before",
    "https://www.figma.com/file/FFFFFFFFFFFFFF00000001/branch/FFFFFFFFFFFFFF00000002/Kit",
  );
  assert.equal(q.ref.fileKey, "FFFFFFFFFFFFFF00000002");
  assert.equal(q.ref.claimedMainFileKey, "FFFFFFFFFFFFFF00000001");
});
