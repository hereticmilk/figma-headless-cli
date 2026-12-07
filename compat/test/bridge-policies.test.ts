// Bridge file, session, and write policies use fakes without a browser.
// Test isolation first (own state, test config): also for a direct node --test run.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import { KeyedQueue as TQueue } from "../../src/tabs.ts";
import { test } from "node:test";
import { CliFailure } from "../../src/errors.ts";
import type { OpCtx } from "../../src/ops.ts";
import { BridgeRuntime, setRuntimeForTest } from "../src/runtime.ts";
import type { Upstream } from "../src/upstream.ts";
import { digestAnswer } from "../../test/digest-fake.ts";

const WORK = "WorkKitAAAAAAAAAAAAAAA"; // gitleaks:allow (deny-listed test key of test/fixtures/config.json)

void test("a write to a deny-listed branch named by ?branch-id= is DENIED_FILE before any file open", async () => {
  const { COMPAT_OPS } = await import("../src/ops.ts");
  const context = {};
  const opened: string[] = [];
  const ctx = {
    context,
    caller: "branch-guard",
    tabs: {
      queue: new TQueue(),
      run: (url: string) => {
        opened.push(url);
        return Promise.reject(new Error("no tab"));
      },
    },
  } as unknown as OpCtx;
  const rt = new BridgeRuntime(
    ctx,
    { client: {}, pid: 1, close: () => Promise.resolve() } as unknown as Upstream,
    9461,
  );
  rt.attach = (url: string) => {
    opened.push(url);
    return Promise.reject(new Error("no attach"));
  };
  setRuntimeForTest(context, rt);
  for (const [tool, input] of [
    [
      "figma_rename_node",
      { nodeId: "1:2", newName: "x", fileUrl: `https://www.figma.com/design/MAINKEY001/Kit?branch-id=${WORK}` },
    ],
    [
      "figma_call",
      {
        tool: "figma_rename_node",
        arguments: JSON.stringify({
          nodeId: "1:2",
          newName: "x",
          fileUrl: `https://www.figma.com/design/MAINKEY001/Kit?branch-id=${WORK}`,
        }),
      },
    ],
  ] as const) {
    const op = COMPAT_OPS.find((o) => o.id === tool);
    assert.ok(op);
    await assert.rejects(op.run(ctx, input), (e: unknown) => e instanceof CliFailure && e.code === "DENIED_FILE", tool);
  }
  assert.deepEqual(opened, []);
});

void test("a selection refused after its batch version keeps it as the batch version (one version per label)", async () => {
  const { COMPAT_OPS } = await import("../src/ops.ts");
  const op = COMPAT_OPS.find((o) => o.id === "figma_cli_select_nodes");
  assert.ok(op);
  const KEY = "ScratchFileEEEEEEEEEEE"; // gitleaks:allow (scratch key of test/fixtures/config.json)
  const URL0 = `https://www.figma.com/design/${KEY}/scratch`;
  const saves: string[] = [];
  const loc = {
    first: () => loc,
    count: () => Promise.resolve(0),
    click: () => Promise.resolve(),
    getByRole: () => loc,
    evaluateAll: () => Promise.resolve([]),
    innerText: () => Promise.resolve("x\nDrafts\ny"),
  };
  const page = {
    url: () => URL0,
    isClosed: () => false,
    evaluate: (e: unknown) => {
      if (typeof e !== "string")
        return Promise.resolve({
          title: "scratch – Figma",
          canvas: true,
          loginWall: false,
          uiLoaded: true,
          apiReady: true,
        });
      const d = digestAnswer(e, KEY);
      if (d !== undefined) return Promise.resolve(d);
      if (e.includes("saveVersionHistoryAsync")) {
        saves.push("save");
        return Promise.resolve({ fileKey: KEY, evalMs: 1, result: `V${saves.length}` });
      }
      if (e.includes("ORIGIN_REJECTED")) return Promise.resolve({ fileKey: KEY, evalMs: 1, result: ["0:1"] });
      if (e.includes("fileKey")) return Promise.resolve(KEY);
      return Promise.resolve(true);
    },
    getByRole: () => loc,
    locator: () => loc,
    waitForTimeout: () => Promise.resolve(),
  };
  const tab = { key: KEY, page, info: { fileName: "scratch" }, frames: { multiplayer: 0 } } as unknown as {
    batchLabel?: string;
    versionId?: string | null;
  };
  const context = {};
  const ctx = {
    context,
    caller: "version-check",
    tabs: {
      queue: new TQueue(),
      run: (_u: string, _t: number, fn: (t: unknown) => Promise<unknown>) => fn(tab).then((value) => ({ value })),
    },
  } as unknown as OpCtx;
  const rt = new BridgeRuntime(
    ctx,
    { client: {}, pid: 1, close: () => Promise.resolve() } as unknown as Upstream,
    9461,
  );
  const b = { key: KEY, url: URL0, ui: undefined, hostPage: undefined, busy: 0, wakePending: false, log: [] };
  rt.bridges.set(KEY, b);
  rt.attach = () => Promise.resolve(b as never);
  rt.select = () =>
    Promise.reject(
      new CliFailure("SCRIPT_ERROR", "Error: USAGE: a node moved to another page during the selection (0:1, 0:2)."),
    );
  setRuntimeForTest(context, rt);
  await assert.rejects(
    op.run(ctx, { nodeIds: ["1:2", "1:3"], fileKey: KEY }),
    (e: unknown) => e instanceof CliFailure && e.code === "USAGE",
  );
  assert.deepEqual(saves, ["save"]);
  // The next write of the batch reuses V1: no second version with the same label.
  assert.equal(tab.versionId, "V1");
  assert.equal(tab.batchLabel, "bridge writes by version-check");
  await assert.rejects(
    op.run(ctx, { nodeIds: ["1:2", "1:3"], fileKey: KEY }),
    (e: unknown) => e instanceof CliFailure && e.code === "USAGE",
  );
  assert.deepEqual(saves, ["save"], "the second call of the batch saved no version");
});

void test("other links and non-object figma_call arguments stay unchanged", async () => {
  const { normalizeFileArgs, hostFailure } = await import("../src/ops.ts");
  const docs = "https://docs.example.com/projects/guide?branch-id=release";
  assert.deepEqual(normalizeFileArgs("figma_manage_dev_resources", { items: [{ nodeId: "1:2", url: docs }] }), {
    items: [{ nodeId: "1:2", url: docs }],
  });
  // The page switched before the refusal: it may have applied.
  assert.throws(
    () =>
      hostFailure(
        new CliFailure(
          "SCRIPT_ERROR",
          "Error: USAGE: a node moved to another page during the selection (0:2, 0:3); the current page is now 0:2.",
        ),
      ),
    (e: unknown) => e instanceof CliFailure && e.code === "USAGE" && e.details?.["mayHaveApplied"] === true,
  );
  assert.throws(
    () => hostFailure(new CliFailure("SCRIPT_ERROR", "Error: USAGE: the nodes are on more than one page (0:1, 0:2).")),
    (e: unknown) => e instanceof CliFailure && e.details?.["mayHaveApplied"] === undefined,
  );
});

void test("figma_call with arguments that are not a JSON object reaches the upstream unchanged", async () => {
  const { COMPAT_OPS } = await import("../src/ops.ts");
  const op = COMPAT_OPS.find((o) => o.id === "figma_call");
  assert.ok(op);
  const context = {};
  const ctx = {
    context,
    caller: "branch-guardb",
    tabs: { queue: new TQueue(), run: () => Promise.reject(new Error("no tab")), list: () => [] },
  } as unknown as OpCtx;
  const rt = new BridgeRuntime(
    ctx,
    { client: {}, pid: 1, close: () => Promise.resolve() } as unknown as Upstream,
    9461,
  );
  const open = { isClosed: () => false } as never;
  rt.bridges.set("FILEAAAAAA", {
    key: "FILEAAAAAA",
    url: "https://www.figma.com/design/FILEAAAAAA/",
    ui: open,
    hostPage: open,
    busy: 0,
    wakePending: false,
    log: [],
  });
  rt.setActiveKey("branch-guardb", "FILEAAAAAA");
  rt.announce = () => Promise.resolve([]); // the host state before the call (host-design-events.test.ts)
  const sent: unknown[] = [];
  rt.callUpstream = (name: string, args: Record<string, unknown>) => {
    if (name === "figma_call") sent.push(args["arguments"]);
    return Promise.resolve({ content: [{ type: "text", text: "{}" }] });
  };
  setRuntimeForTest(context, rt);
  await op.run(ctx, { tool: "figma_get_selection", arguments: "null" });
  assert.deepEqual(sent, ["null"]);
});

void test("a bridge branch argument (path form or ?branch-id=) is trusted only with a REST proof of its main key", async () => {
  const { assertTargetsReadable } = await import("../src/ops.ts");
  const KIT = "WorkKitAAAAAAAAAAAAAAA"; // gitleaks:allow (deny-listed test key)
  const deny = (e: unknown) => e instanceof CliFailure && e.code === "DENIED_FILE";
  // Own branch keys per case (the proof of a branch is kept for the process).
  for (const [i, form] of ["path", "query"].entries()) {
    const url = (main: string, br: string) =>
      form === "path"
        ? `https://www.figma.com/design/${main}/branch/${br}/x`
        : `https://www.figma.com/design/${main}/x?branch-id=${br}`;
    const A = "AllowedMainKey00000001";
    const kit = { fileUrl: url(A, `BranchOfKit0000000000${i}`) };
    await assert.rejects(
      assertTargetsReadable(kit, [], () => Promise.resolve(KIT), [], true),
      deny,
      form,
    );
    const none = { fileUrl: url(A, `BranchNoProof00000000${i}`) };
    await assert.rejects(
      assertTargetsReadable(none, [], () => Promise.reject(new Error("no REST token")), [], true),
      deny,
      form,
    );
    const asked: string[] = [];
    const ok = { fileUrl: url(A, `BranchProved000000000${i}`) };
    await assertTargetsReadable(ok, [], (k) => (asked.push(k), Promise.resolve(A)), [], true);
    assert.deepEqual(asked, [`BranchProved000000000${i}`], form);
    // Two pairs of one branch (the second claims another main): both checked; an open tab of the branch is no proof
    // for another main key.
    const two = {
      libraryFileUrls: [
        url(A, `BranchProved000000000${i}`),
        url("OtherMainKey0000000001", `BranchProved000000000${i}`),
      ],
    };
    await assert.rejects(
      assertTargetsReadable(two, [], () => Promise.resolve(A), [], true),
      deny,
      form,
    );
    const open = [{ key: `BranchProved000000000${i}`, hostPage: { isClosed: () => false } }];
    await assert.rejects(
      assertTargetsReadable(
        { fileUrl: url("OtherMainKey0000000001", `BranchProved000000000${i}`) },
        [],
        () => Promise.resolve(A),
        open as never,
        true,
      ),
      deny,
      form,
    );
  }
});

void test("one table of file arguments; URLs rebuilt from their keys; data links and other values stay", async () => {
  const { fileRefs, normalizeFileArgs } = await import("../src/ops.ts");
  const link = " https://www.figma.com/design/MAINKEY0001/Library?branch-id=BRANCHKEY01&node-id=1-2";
  assert.deepEqual(
    fileRefs("figma_get_variables", { fileUrl: link, libraryFileKeys: ["LIBKEY00001"], text: link }).map((r) => [
      r.arg,
      r.key,
      r.mainKey,
    ]),
    [
      ["fileUrl", "BRANCHKEY01", "MAINKEY0001"],
      ["libraryFileKeys", "LIBKEY00001", undefined],
    ],
  );
  assert.deepEqual(
    normalizeFileArgs("figma_get_variables", { fileUrl: link, items: [{ url: link }], fileKey: "FILEKEY0001" }),
    {
      fileUrl: "https://www.figma.com/design/MAINKEY0001/branch/BRANCHKEY01/?node-id=1-2",
      items: [{ url: link }],
      fileKey: "FILEKEY0001",
    },
  );
  // url is a file only for figma_navigate; figma_import_html keeps its web page.
  assert.equal(
    normalizeFileArgs("figma_navigate", { url: link })["url"],
    "https://www.figma.com/design/MAINKEY0001/branch/BRANCHKEY01/?node-id=1-2",
  );
  assert.equal(normalizeFileArgs("figma_import_html", { url: link, fileKey: "FILEKEY0001" })["url"], link);
  // A value that is neither a key nor a Figma file URL is refused.
  assert.throws(
    () => fileRefs("figma_get_variables", { fileUrl: "https://docs.example.com/x" }),
    (e: unknown) => e instanceof CliFailure && e.code === "URL_REJECTED",
  );
  // An empty branch-id names no branch.
  assert.equal(
    fileRefs("figma_get_variables", { fileUrl: "https://www.figma.com/design/MAINKEY0001/0123456789?branch-id=" })[0]
      ?.key,
    "MAINKEY0001",
  );
});
