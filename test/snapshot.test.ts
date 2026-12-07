// Snapshots: snapshot.save and version.save --snapshot keep the figdiff source of
// a scope in the tool home. Keys in this file are test data, not secrets. // gitleaks:allow
import "./isolate.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { parseCli } from "../src/cli.ts";
import { CliFailure } from "../src/errors.ts";
import { scopeIds } from "../src/ops.ts";
import { OP_META } from "../src/optable.ts";
import {
  DOCUMENT_SCRIPT,
  fileUrlOf,
  loadSnapshot,
  SNAPSHOT_ID_RE,
  snapshotsDir,
  storeSnapshot,
  type PageDocument,
} from "../src/snapshot.ts";

const K = "ScratchKey00000000000A"; // gitleaks:allow
const B = "BranchKey000000000000B"; // gitleaks:allow

/** DOCUMENT_SCRIPT against a fake Plugin API: page 0:1 (current) and page 0:2 that holds frame 1:2. */
async function run(P: Record<string, unknown>): Promise<PageDocument> {
  const mk = (id: string, type: string, parent: unknown) => {
    const n: Record<string, unknown> = { id, name: id, type, parent };
    n["exportAsync"] = () =>
      Promise.resolve({ document: { id, name: id, type: type === "PAGE" ? "CANVAS" : type, children: [] } });
    return n;
  };
  const p1 = mk("0:1", "PAGE", null);
  const p2 = mk("0:2", "PAGE", null);
  const nodes: Record<string, unknown> = { "0:1": p1, "0:2": p2, "1:2": mk("1:2", "FRAME", p2) };
  const figma = {
    fileKey: K,
    root: { name: "F", documentColorProfile: "SRGB", children: [p1, p2] },
    currentPage: p1,
    loadAllPagesAsync: () => Promise.resolve(),
    getNodeByIdAsync: (id: string) => Promise.resolve(nodes[id] ?? null),
  };
  const proto = Object.getPrototypeOf(async function () {
    await Promise.resolve();
  }) as { constructor: new (...a: string[]) => (...x: unknown[]) => Promise<unknown> };
  return (await new proto.constructor("figma", "P", DOCUMENT_SCRIPT)(figma, P)) as PageDocument;
}
const pages = (d: PageDocument) => ((d.document["children"] ?? []) as { id: string }[]).map((c) => c.id);

test("snapshot scope: [] is the current page; a node id reads its page; missing ids are listed; pageIds filter", async () => {
  const cur = await run({ scopeIds: [] });
  assert.deepEqual(pages(cur), ["0:1"]);
  assert.deepEqual(cur.scope, { ids: ["0:1"], pageIds: ["0:1"], nodeIds: [], missing: [] });
  const node = await run({ scopeIds: ["1:2", "0:2"] });
  assert.deepEqual(pages(node), ["0:2"]);
  assert.deepEqual(node.scope, { ids: ["1:2", "0:2"], pageIds: ["0:2"], nodeIds: ["1:2"], missing: [] });
  assert.deepEqual((await run({ scopeIds: ["9:9"] })).scope?.missing, ["9:9"]);
  assert.deepEqual(pages(await run({ pageIds: ["0:2"] })), ["0:2"]);
  assert.deepEqual(pages(await run({})), ["0:1", "0:2"]);
});

test("storeSnapshot and loadSnapshot: id form, file in the tool home, the stored document has no scope field; bad ids", async () => {
  const d = await run({ scopeIds: ["1:2"] });
  const s = storeSnapshot(
    d,
    `https://www.figma.com/design/${K}/Name?node-id=1-2&t=x`,
    "123",
    new Date("2026-12-04T02:03:04Z"),
  );
  assert.match(s.snapshotId, SNAPSHOT_ID_RE);
  assert.match(s.snapshotId, /^snap-20261204T020304Z-/);
  assert.equal(s.url, `https://www.figma.com/design/${K}/`);
  assert.equal(s.versionId, "123");
  assert.deepEqual(s.scope, { ids: ["1:2"], pageIds: ["0:2"], nodeIds: ["1:2"] });
  assert.ok(fs.existsSync(`${snapshotsDir()}/${s.snapshotId}.json`));
  assert.deepEqual(loadSnapshot(s.snapshotId), s);
  assert.equal("scope" in s.doc, false);
  assert.throws(
    () => loadSnapshot("snap-../../x"),
    (e: unknown) => e instanceof CliFailure && e.code === "USAGE",
  );
  assert.throws(
    () => loadSnapshot("snap-20261204T020304Z-00000000"),
    (e: unknown) => e instanceof CliFailure && e.code === "NOT_FOUND",
  );
  const missing = await run({ scopeIds: ["9:9"] });
  assert.throws(
    () => storeSnapshot(missing, `https://www.figma.com/design/${K}/`, null),
    (e: unknown) => e instanceof CliFailure && e.code === "NOT_FOUND",
  );
});
test("fileUrlOf keeps the file or the branch and drops the slug and the query", () => {
  assert.equal(
    fileUrlOf(`https://www.figma.com/design/${K}/branch/${B}/Name?version-id=5&node-id=1-2`),
    `https://www.figma.com/design/${K}/branch/${B}/`,
  );
});

test("scopeIds: node ids only; absent is undefined", () => {
  assert.equal(scopeIds({}, "ids"), undefined);
  assert.deepEqual(scopeIds({ ids: [] }, "ids"), []);
  assert.deepEqual(scopeIds({ ids: ["0:1", "12:3"] }, "ids"), ["0:1", "12:3"]);
  assert.throws(
    () => scopeIds({ ids: ["x; y"] }, "ids"),
    (e: unknown) => e instanceof CliFailure && e.code === "USAGE",
  );
});

test("CLI: snapshot save is a read op; version save --snapshot page|ids", () => {
  assert.equal(OP_META.find((o) => o.id === "snapshot.save")?.cls, "read");
  const s = parseCli(["snapshot", "save", `https://www.figma.com/design/${K}/`, "--ids", "1-2,0:2"]);
  assert.equal(s.op.id, "snapshot.save");
  assert.deepEqual(s.body["ids"], ["1:2", "0:2"]);
  const base = [
    "version",
    "save",
    `https://www.figma.com/design/${K}/`,
    "--write",
    "--expect-file-key",
    K,
    "--label",
    "lbl",
  ];
  assert.deepEqual(parseCli([...base, "--title", "t", "--snapshot", "page"]).body["snapshot"], []);
  assert.deepEqual(parseCli([...base, "--title", "t", "--snapshot", "1-2"]).body["snapshot"], ["1:2"]);
  assert.equal(parseCli([...base, "--title", "t"]).body["snapshot"], undefined);
});

test("snapshot scope: pages in document order, whatever the order of the ids; the ids are kept", async () => {
  const d = await run({ scopeIds: ["0:2", "0:1"] });
  assert.deepEqual(pages(d), ["0:1", "0:2"]);
  assert.deepEqual(d.scope?.ids, ["0:2", "0:1"]);
});

test("snapshot.save and version.save --snapshot refuse a ?version-id= URL before any page read", async () => {
  const { CORE_OPS } = await import("../src/ops.ts");
  const ctx = {
    tabs: { run: () => Promise.reject(new Error("no page read expected")) },
  } as never;
  const url = `https://www.figma.com/design/${K}/?version-id=5`;
  for (const [id, input] of [
    ["snapshot.save", { url }],
    ["version.save", { url, write: true, expectFileKey: K, label: "lbl", title: "t", snapshot: [] }],
  ] as const) {
    const op = CORE_OPS.find((o) => o.id === id);
    await assert.rejects(op!.run(ctx, input), (e: unknown) => e instanceof CliFailure && e.code === "NOT_IMPLEMENTED");
  }
  const { takeSnapshot } = await import("../src/ops.ts");
  await assert.rejects(
    takeSnapshot({ page: { url: () => url } } as never, [], null),
    (e: unknown) => e instanceof CliFailure && e.code === "NOT_IMPLEMENTED",
  );
});

test("a snapshot failure after version.save keeps the version id in the error", async () => {
  const { snapshotAfterVersion } = await import("../src/ops.ts");
  await assert.rejects(
    snapshotAfterVersion("777", () => Promise.reject(new CliFailure("NOT_FOUND", "Not in the file: 9:9."))),
    (e: unknown) =>
      e instanceof CliFailure &&
      e.code === "NOT_FOUND" &&
      (e.details as { versionId?: string }).versionId === "777" &&
      /version 777 was saved/.test(e.message),
  );
});

test("any snapshot failure after version.save keeps the version id (also a non-CLI error)", async () => {
  const { snapshotAfterVersion } = await import("../src/ops.ts");
  await assert.rejects(
    snapshotAfterVersion("777", () => Promise.reject(Object.assign(new Error("ENOSPC: no space"), { code: "ENOSPC" }))),
    (e: unknown) => e instanceof CliFailure && (e.details as { versionId?: string }).versionId === "777",
  );
});

test("version.save --snapshot refuses a tab that shows a version before the write", async () => {
  const { assertNotVersionTab } = await import("../src/ops.ts");
  assert.throws(
    () => assertNotVersionTab({ page: { url: () => `https://www.figma.com/design/${K}/?version-id=5` } } as never),
    (e: unknown) => e instanceof CliFailure && e.code === "NOT_IMPLEMENTED",
  );
  assertNotVersionTab({ page: { url: () => `https://www.figma.com/design/${K}/` } } as never);
});

test("a stored snapshot of a work file is refused while the work-file block is on", async () => {
  const W = "WorkKitAAAAAAAAAAAAAAA"; // gitleaks:allow (deny-listed work file key, src/policy.ts)
  const d = { ...(await run({ scopeIds: [] })), fileKey: W };
  const s = storeSnapshot(d, `https://www.figma.com/design/${W}/`, null);
  assert.throws(
    () => loadSnapshot(s.snapshotId, true),
    (e: unknown) => e instanceof CliFailure && e.code === "DENIED_FILE",
  );
  assert.equal(loadSnapshot(s.snapshotId, false).fileKey, W);
});

test("a snapshot of a short branch URL needs the main file proof while the work-file block is on", async () => {
  const { assertSnapshotAllowed } = await import("../src/snapshot.ts");
  const BR = "ShortBranchKey00000000"; // gitleaks:allow (test data)
  const W = "WorkKitAAAAAAAAAAAAAAA"; // gitleaks:allow (deny-listed work file key, src/policy.ts)
  const s = storeSnapshot(
    { ...(await run({ scopeIds: [] })), fileKey: BR },
    `https://www.figma.com/design/${BR}/`,
    null,
  );
  const snap = loadSnapshot(s.snapshotId, true);
  await assert.rejects(
    assertSnapshotAllowed(snap, () => Promise.resolve(W), true),
    (e: unknown) => e instanceof CliFailure && e.code === "DENIED_FILE",
  );
  await assert.rejects(
    assertSnapshotAllowed(snap, () => Promise.reject(new Error("no token")), true),
    (e: unknown) => e instanceof CliFailure && e.code === "DENIED_FILE",
  );
  await assertSnapshotAllowed(snap, () => Promise.resolve("OtherMainKey0000000000"), true); // gitleaks:allow
  await assertSnapshotAllowed(snap, () => Promise.reject(new Error("unused")), false);
});

// figdiff (see src/snapshot.ts fileUrlOf): a snapshot of a branch taken from a tab with the short URL
// /design/<branch>/ stores no main file key, so a later diff has no branch lineage. The save is refused before the read.
test("figdiff snapshot save of a branch tab with the short URL is USAGE before any read", async () => {
  const { takeSnapshot } = await import("../src/ops.ts");
  let reads = 0;
  const page = {
    url: () => "https://www.figma.com/design/BranchKeyAAAAAAAAAAAAA/Name",
    getByRole: () => ({ count: () => Promise.resolve(1) }),
    evaluate: () => (reads++, Promise.reject(new Error("no read"))),
  };
  await assert.rejects(
    takeSnapshot({ page, key: "BranchKeyAAAAAAAAAAAAA" } as never, [], null),
    (e: unknown) => e instanceof CliFailure && e.code === "USAGE" && /\/branch\//.test(e.message),
  );
  assert.equal(reads, 0);
});

// figdiff version.save --snapshot read the variables digest
// between the version and the snapshot, so an edit in that time went into the snapshot of the version. The snapshot is
// stored only when the document digest after its read equals the digest before the version.
test("figdiff an edit between the version and the snapshot stores no snapshot and keeps the version id", async () => {
  const { versionSnapshot } = await import("../src/ops.ts");
  let stored = 0;
  const take = async (verify: () => Promise<void>) => {
    await verify();
    stored++;
    return { snapshotId: "snap-x" };
  };
  await assert.rejects(
    versionSnapshot("777", "doc-1", take, () => Promise.resolve("doc-2")),
    (e: unknown) =>
      e instanceof CliFailure && e.code === "BUSY" && (e.details as { versionId?: string }).versionId === "777",
  );
  assert.equal(stored, 0);
  assert.deepEqual(await versionSnapshot("777", "doc-1", take, () => Promise.resolve("doc-1")), {
    snapshotId: "snap-x",
  });
  assert.equal(stored, 1);
});
