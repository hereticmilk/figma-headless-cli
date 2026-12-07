// Test isolation first (own state, test config): also for a direct node --test run.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import { KeyedQueue as TQueue } from "../../src/tabs.ts";
import { CliFailure } from "../../src/errors.ts";
import { test } from "node:test";
import type { OpCtx } from "../../src/ops.ts";
import { pinnedTools } from "../src/classes.ts";
import { compatMeta } from "../src/meta.ts";
import {
  COMPAT_OPS,
  OFFLINE_DRY_RUN_TOOLS,
  assertImportTokensNoReplace,
  assertNotSlideDelete,
  isOfflineDryRun,
  rawWrite,
  confirmAfterVersion,
  effectiveTool,
  keyOfRef,
  targetKeys,
  hostFailure,
} from "../src/ops.ts";
import { BridgeRuntime, closeCode, type FileBridge } from "../src/runtime.ts";
import type { Upstream } from "../src/upstream.ts";

void test("COMPAT_OPS: one op per tool, route /tools/<name>, and the light table equals it", () => {
  assert.equal(COMPAT_OPS.length, 165); // 160 bridge tools + 5 own tools (select_nodes, resources, read, diff, changelog)
  const meta = (o: {
    id: string;
    route: string;
    cls: string;
    implemented: boolean;
    daemon: boolean;
    needsUrl: boolean;
  }) => [o.id, o.route, o.cls, o.implemented, o.daemon, o.needsUrl];
  assert.deepEqual(COMPAT_OPS.map(meta), compatMeta().map(meta));
  for (const o of COMPAT_OPS) assert.equal(o.route, `/tools/${o.id}`);
});

void test("keyOfRef: a bare key or a file URL (branch URL gives the branch key)", () => {
  assert.equal(keyOfRef("ScratchFileEEEEEEEEEEE"), "ScratchFileEEEEEEEEEEE");
  assert.equal(keyOfRef("https://www.figma.com/design/ScratchFileEEEEEEEEEEE/x"), "ScratchFileEEEEEEEEEEE");
  assert.equal(
    keyOfRef("https://www.figma.com/design/ScratchFileEEEEEEEEEEE/branch/BranchKey0000000000005/x"),
    "BranchKey0000000000005",
  );
  assert.throws(() => keyOfRef("https://evil.example/design/abc/"));
});

void test("targetKeys: own arguments first (fileKeys, allFiles, fileKey, fileUrl), else the pinned key", () => {
  assert.deepEqual(targetKeys({ fileKeys: ["aaaaaaaaaa", "bbbbbbbbbb"] }, "PINNEDKEY1", []), [
    "aaaaaaaaaa",
    "bbbbbbbbbb",
  ]);
  assert.deepEqual(targetKeys({ allFiles: true }, "PINNEDKEY1", ["x1x1x1x1x1", "y1y1y1y1y1"]), [
    "x1x1x1x1x1",
    "y1y1y1y1y1",
  ]);
  assert.deepEqual(targetKeys({ fileKey: "cccccccccc" }, "PINNEDKEY1", []), ["cccccccccc"]);
  assert.deepEqual(targetKeys({ fileUrl: "https://www.figma.com/design/dddddddddd/n" }, "PINNEDKEY1", []), [
    "dddddddddd",
  ]);
  assert.deepEqual(targetKeys({}, "PINNEDKEY1", []), ["PINNEDKEY1"]);
  assert.deepEqual(targetKeys({}, undefined, []), []);
  // A work-file key given as the tool's own argument is a target (then withWrite refuses it: deny list).
  assert.deepEqual(targetKeys({ fileKey: "WorkKitAAAAAAAAAAAAAAA" }, "PINNEDKEY1", []), ["WorkKitAAAAAAAAAAAAAAA"]); // gitleaks:allow
});

void test("effectiveTool: figma_call runs its inner tool with its inner arguments", () => {
  assert.deepEqual(effectiveTool("figma_call", { tool: "figma_delete_node", arguments: { nodeId: "1:2" } }), {
    name: "figma_delete_node",
    args: { nodeId: "1:2" },
  });
  assert.deepEqual(effectiveTool("figma_get_status", { probe: true }), {
    name: "figma_get_status",
    args: { probe: true },
  });
  assert.throws(() => effectiveTool("figma_call", {}), /needs "tool"/);
});

void test("closeCode: only codes that a close frame may carry", () => {
  assert.equal(closeCode(1000), 1000);
  assert.equal(closeCode(4001), 4001);
  assert.equal(closeCode(1006), 1000);
  assert.equal(closeCode(undefined), 1000);
});

/** Runtime with fakes: no browser, no upstream. */
function fakeRuntime() {
  const uiCalls: unknown[] = [];
  const ran: string[] = [];
  const ctx = {
    tabs: {
      queue: new TQueue(),
      run: () => {
        ran.push("tabs.run");
        return Promise.reject(new Error("must not run"));
      },
    },
    context: {},
  } as unknown as OpCtx;
  const rt = new BridgeRuntime(
    ctx,
    { client: {}, pid: 1, close: () => Promise.resolve() } as unknown as Upstream,
    9461,
  );
  const ui = {
    isClosed: () => false,
    evaluate: (_fn: unknown, arg: unknown) => {
      uiCalls.push(arg);
      return Promise.resolve();
    },
  };
  const b: FileBridge = {
    key: "OTHERFILE1",
    url: "https://www.figma.com/design/OTHERFILE1/",
    ui: ui as never,
    hostPage: undefined,
    busy: 0,
    wakePending: false,
    log: [],
  };
  return { rt, b, uiCalls, ran };
}

void test("relay: a write command that reaches a file the call did not prove is refused before the page (DENIED_FILE)", async () => {
  const { rt, b, uiCalls, ran } = fakeRuntime();
  rt.calls.set("OTHERFILE1", {
    tool: "figma_set_fills",
    cls: "write",
    allowedKeys: new Set(["PROVENKEY1"]),
    commands: {},
    scripts: [],
  });
  await rt.fromUi(b, { type: "SET_NODE_FILLS", requestId: "q1" });
  assert.deepEqual(ran, []);
  assert.equal(uiCalls.length, 1);
  const [id, reason] = uiCalls[0] as [string, string];
  assert.equal(id, "q1");
  assert.match(reason, /DENIED_FILE/);
  assert.deepEqual(
    b.log.map((l) => [l.type, l.cls, l.ok]),
    [["SET_NODE_FILLS", "write", false]],
  );
});

void test("relay: a command with no call in flight runs as read class", async () => {
  const { rt, b } = fakeRuntime();
  await rt.fromUi(b, { type: "GET_FILE_INFO", requestId: "q2" });
  assert.equal(b.log[0]?.cls, "read");
});

void test("relay: events are held while a command is in flight (busy), then delivered", async () => {
  const { rt, b } = fakeRuntime();
  b.busy = 1;
  await rt.wake(b);
  assert.equal(b.wakePending, true);
});

void test("precheckTargets: a work-file key is refused before the file is opened", async () => {
  const { precheckTargets } = await import("../src/ops.ts");
  assert.throws(() => precheckTargets(["PINNEDKEY1", "WorkKitAAAAAAAAAAAAAAA"]), /DENIED_FILE|deny list/); // gitleaks:allow
  assert.throws(() => precheckTargets(["WorkFileDDDDDDDDDDDDDD"]), /deny list/); // gitleaks:allow
  precheckTargets(["ScratchFileEEEEEEEEEEE"]);
});

void test("effectiveTool: figma_call arguments is a JSON object string in the upstream schema", () => {
  assert.deepEqual(effectiveTool("figma_call", { tool: "figma_delete_node", arguments: '{"nodeId":"1:2"}' }), {
    name: "figma_delete_node",
    args: { nodeId: "1:2" },
  });
  assert.throws(() => effectiveTool("figma_call", { tool: "x", arguments: "not json" }), /arguments/);
});

void test("gate confirm: the backup version runs before the bridge tool, and a failed version stops the tool", async () => {
  const calls: string[] = [];
  const out = await confirmAfterVersion(
    () => {
      calls.push("version");
      return Promise.resolve();
    },
    () => {
      calls.push("tool");
      return Promise.resolve("ok");
    },
  );
  assert.equal(out, "ok");
  assert.deepEqual(calls, ["version", "tool"]);
  const after: string[] = [];
  await assert.rejects(
    confirmAfterVersion(
      () => Promise.reject(new Error("version failed")),
      () => {
        after.push("tool");
        return Promise.resolve("ok");
      },
    ),
    /version failed/,
  );
  assert.deepEqual(after, []);
});

void test("figma_delete_node refuses a slide and a slide row; other nodes pass", () => {
  for (const t of ["SLIDE", "SLIDE_ROW"])
    assert.throws(
      () => assertNotSlideDelete(t),
      (e: unknown) => e instanceof CliFailure && e.code === "USAGE" && /figma_delete_slide/.test(e.message),
    );
  for (const t of ["FRAME", "RECTANGLE", null]) assert.doesNotThrow(() => assertNotSlideDelete(t));
});

void test("figjam diagram dryRun runs without a file; without dryRun it stays a write", () => {
  assert.equal(isOfflineDryRun("figjam_generate_diagram", { dryRun: true, mermaid: "flowchart LR\nA-->B" }), true);
  assert.equal(isOfflineDryRun("figjam_replace_diagram", { dryRun: true, diagramId: "12:34" }), true);
  assert.equal(isOfflineDryRun("figjam_generate_diagram", { mermaid: "x" }), false);
  assert.equal(isOfflineDryRun("figma_execute", { dryRun: true }), false);
  for (const t of OFFLINE_DRY_RUN_TOOLS) {
    const s = pinnedTools().tools.find((x) => x.name === t)?.inputSchema as
      { properties?: Record<string, unknown> } | undefined;
    assert.ok(s?.properties?.["dryRun"], `${t} has dryRun in its schema`);
  }
});

void test("figma_import_tokens: strategy replace only as a dry run", () => {
  assert.throws(
    () => assertImportTokensNoReplace("figma_import_tokens", { strategy: "replace" }),
    (e: unknown) => e instanceof CliFailure && e.code === "USAGE",
  );
  assert.throws(() => assertImportTokensNoReplace("figma_import_tokens", { strategy: "replace", dryRun: false }));
  assert.doesNotThrow(() => assertImportTokensNoReplace("figma_import_tokens", { strategy: "replace", dryRun: true }));
  assert.doesNotThrow(() => assertImportTokensNoReplace("figma_import_tokens", { strategy: "merge" }));
});

void test("figma_delete_variable runs with the raw figma (single delete = normal write); other writes do not", () => {
  assert.equal(rawWrite("figma_delete_variable"), true);
  for (const t of ["figma_delete_node", "figma_import_tokens", "figma_execute", "figma_delete_variable_collection"])
    assert.equal(rawWrite(t), false, t);
});

void test("hostFailure: a USAGE or NOT_FOUND page error keeps its code; other errors pass unchanged", () => {
  const usage = new CliFailure("SCRIPT_ERROR", "Error: USAGE: the nodes are on more than one page (0:1, 0:2).");
  assert.throws(
    () => hostFailure(usage),
    (e: unknown) => e instanceof CliFailure && e.code === "USAGE" && /0:2/.test(e.message),
  );
  const nf = new CliFailure("SCRIPT_ERROR", "Error: NOT_FOUND: node 9:9");
  assert.throws(
    () => hostFailure(nf),
    (e: unknown) => e instanceof CliFailure && e.code === "NOT_FOUND" && e.message === "node 9:9",
  );
  const other = new CliFailure("SCRIPT_ERROR", "boom");
  assert.throws(
    () => hostFailure(other),
    (e: unknown) => e === other,
  );
});
