// Bridge file routing, events, and queue behavior use fakes without a browser.
// Test isolation first (own state, test config): also for a direct node --test run.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import { KeyedQueue as TQueue } from "../../src/tabs.ts";
import { test } from "node:test";
import { CliFailure } from "../../src/errors.ts";
import type { OpCtx } from "../../src/ops.ts";

void test("the Token Browser app tools are NOT_SUPPORTED before the bridge starts; the answer names the data tools", async () => {
  const { COMPAT_OPS } = await import("../src/ops.ts");
  const ctx = {
    get context(): never {
      throw new Error("runtime reached");
    },
  } as unknown as OpCtx;
  for (const id of ["figma_browse_tokens", "token_browser_refresh", "token_browser_export"]) {
    const op = COMPAT_OPS.find((o) => o.id === id);
    assert.ok(op, id);
    await assert.rejects(
      op.run(ctx, { fileUrl: "https://www.figma.com/design/TESTFILE01/x", format: "css-vars" }),
      (e: unknown) =>
        e instanceof CliFailure &&
        e.code === "NOT_SUPPORTED" &&
        /figma_get_variables/.test(e.message) &&
        /figma_export_tokens/.test(e.message),
    );
    const call = COMPAT_OPS.find((o) => o.id === "figma_call");
    await assert.rejects(
      call!.run(ctx, { tool: id, arguments: "{}" }),
      (e: unknown) => e instanceof CliFailure && e.code === "NOT_SUPPORTED",
    );
  }
});

void test("the contract states that the Token Browser tools are NOT_SUPPORTED", async () => {
  const { fullContract } = await import("../src/openapi.ts");
  const paths = (fullContract() as { paths: Record<string, { post: { description: string } }> }).paths;
  for (const id of ["figma_browse_tokens", "token_browser_refresh", "token_browser_export"])
    assert.match(paths[`/tools/${id}`]?.post.description ?? "", /NOT_SUPPORTED: the Token Browser keeps one file/, id);
});

void test("refused without the daemon, not offered in the MCP list, skipped in the parity table", async () => {
  const { localRefusal } = await import("../src/refusals.ts");
  for (const id of ["figma_browse_tokens", "token_browser_refresh", "token_browser_export"]) {
    assert.equal(localRefusal(id, {})?.code, "NOT_SUPPORTED");
    assert.equal(localRefusal("figma_call", { tool: id })?.code, "NOT_SUPPORTED");
  }
  assert.equal(localRefusal("figma_get_variables", {}), undefined);
  const { contractTools, loadToolsets, visible } = await import("../src/mcp.ts");
  const ts = await loadToolsets();
  const listed = visible(contractTools(), ts, "all", true, undefined).map((t) => t.id);
  assert.ok(!listed.some((n) => ["figma_browse_tokens", "token_browser_refresh", "token_browser_export"].includes(n)));
  assert.ok(listed.includes("figma_audit_design_system"), "the other app tool stays");
  const { verdictOf } = await import("../parity/verdicts.ts");
  assert.equal(verdictOf("ok", "figma_browse_tokens").v, "skipped");
});

void test("figma_cli_resources does not serve the Token Browser view", async () => {
  const { COMPAT_OPS } = await import("../src/ops.ts");
  const op = COMPAT_OPS.find((o) => o.id === "figma_cli_resources");
  assert.ok(op);
  const ctx = {
    get context(): never {
      throw new Error("runtime reached");
    },
  } as unknown as OpCtx;
  await assert.rejects(
    op.run(ctx, { action: "read", uri: "ui://figma-console/token-browser" }),
    (e: unknown) => e instanceof CliFailure && e.code === "NOT_SUPPORTED",
  );
});

void test("two different branch-id values are refused; figma_cli_read of a navigated branch key keeps its main key", async () => {
  const { parseFigmaUrl } = await import("../../src/url.ts");
  assert.throws(
    () => parseFigmaUrl("https://www.figma.com/design/MAINKEY001/x?branch-id=BRANCHKEY1&branch-id=BRANCHKEY2"),
    (e: unknown) => e instanceof CliFailure && e.code === "URL_REJECTED",
  );
  assert.equal(
    parseFigmaUrl("https://www.figma.com/design/MAINKEY001/x?branch-id=&branch-id=BRANCHKEY2").branchKey,
    "BRANCHKEY2",
  );
  const { compactRead } = await import("../src/ops.ts");
  const { setSessionFile } = await import("../src/runtime.ts");
  const context = {};
  setSessionFile(context, "nav", "https://www.figma.com/design/MAINKEY001/branch/BRANCHKEY1/");
  const urls: string[] = [];
  const ctx = {
    context,
    caller: "other",
    tabs: { queue: new TQueue(), run: (u: string) => (urls.push(u), Promise.reject(new CliFailure("BUSY", "b"))) },
  } as unknown as OpCtx;
  await assert.rejects(
    compactRead(ctx, { fileKey: "BRANCHKEY1" }),
    (e: unknown) => e instanceof CliFailure && e.code === "BUSY",
  );
  assert.deepEqual(urls, ["https://www.figma.com/design/MAINKEY001/branch/BRANCHKEY1/"]);
});

void test("a short URL of a navigated branch does not replace its main-key URL; a dot-segment URI is the same view", async () => {
  const { setSessionFile, knownFileUrl } = await import("../src/runtime.ts");
  const context = {};
  setSessionFile(context, "a", "https://www.figma.com/design/MAINKEY001/branch/BRANCHKEY1/");
  setSessionFile(context, "b", "https://www.figma.com/design/BRANCHKEY1/");
  assert.equal(knownFileUrl(context, "BRANCHKEY1"), "https://www.figma.com/design/MAINKEY001/branch/BRANCHKEY1/");
  const { COMPAT_OPS } = await import("../src/ops.ts");
  const op = COMPAT_OPS.find((o) => o.id === "figma_cli_resources");
  const ctx = {
    get context(): never {
      throw new Error("runtime reached");
    },
  } as unknown as OpCtx;
  await assert.rejects(
    op!.run(ctx, { action: "read", uri: "ui://figma-console/./token-browser" }),
    (e: unknown) => e instanceof CliFailure && e.code === "NOT_SUPPORTED",
  );
});

void test("figma_cli_read without arguments reads the navigated branch with its main key", async () => {
  const { compactRead } = await import("../src/ops.ts");
  const { setSessionFile } = await import("../src/runtime.ts");
  const context = {};
  setSessionFile(context, "a", "https://www.figma.com/design/MAINKEY001/branch/BRANCHKEY1/");
  setSessionFile(context, "a", "https://www.figma.com/design/BRANCHKEY1/");
  const urls: string[] = [];
  const ctx = {
    context,
    caller: "a",
    tabs: { run: (u: string) => (urls.push(u), Promise.reject(new CliFailure("BUSY", "b"))) },
  } as unknown as OpCtx;
  await assert.rejects(compactRead(ctx, {}), (e: unknown) => e instanceof CliFailure && e.code === "BUSY");
  assert.deepEqual(urls, ["https://www.figma.com/design/MAINKEY001/branch/BRANCHKEY1/"]);
});

void test("figma_cli_select_nodes holds the tab queue of its file; a USAGE of the page check stops before any version save", async () => {
  const { COMPAT_OPS } = await import("../src/ops.ts");
  const { BridgeRuntime, setRuntimeForTest } = await import("../src/runtime.ts");
  const { KeyedQueue } = await import("../../src/tabs.ts");
  const op = COMPAT_OPS.find((o) => o.id === "figma_cli_select_nodes");
  assert.ok(op);
  const evaluated: string[] = [];
  const queue = new KeyedQueue();
  const page = {
    isClosed: () => false,
    url: () => "https://www.figma.com/design/TESTFILE01/",
    waitForTimeout: () => Promise.resolve(),
    evaluate: (e: unknown) => {
      const t = String(e);
      if (t.includes("saveVersionHistoryAsync")) evaluated.push("save");
      if (t.includes("more than one page")) {
        evaluated.push("precheck");
        return Promise.resolve({
          fileKey: "TESTFILE01",
          evalMs: 1,
          error: "Error: USAGE: the nodes are on more than one page (0:1, 0:2).",
        });
      }
      return Promise.resolve(true);
    },
  };
  const held: boolean[] = [];
  const context = {};
  const ctx = {
    context,
    tabs: {
      queue,
      run: (_u: string, _t: number, fn: (t: unknown) => Promise<unknown>, opts?: { heldQueue?: boolean }) => {
        held.push(opts?.heldQueue === true && queue.queued("TESTFILE01") > 0);
        return fn({ key: "TESTFILE01", page, frames: { multiplayer: 0 } }).then((value) => ({ value }));
      },
    },
  } as unknown as OpCtx;
  const rt = new BridgeRuntime(ctx, { client: {}, pid: 1, close: () => Promise.resolve() } as never, 9461);
  const b = {
    key: "TESTFILE01",
    url: "https://www.figma.com/design/TESTFILE01/",
    ui: undefined,
    hostPage: undefined,
    busy: 0,
    wakePending: false,
    log: [],
  };
  rt.bridges.set(b.key, b);
  rt.attach = () => Promise.resolve(b as never);
  setRuntimeForTest(context, rt);
  await assert.rejects(
    op.run(ctx, { nodeIds: ["1:2", "2:2"], fileKey: "TESTFILE01" }),
    (e: unknown) => e instanceof CliFailure && e.code === "USAGE",
  );
  assert.deepEqual(evaluated, ["precheck"], "no version save");
  assert.ok(held.length > 0 && held.every(Boolean), "page work only on the held queue of the file");
});

void test("two bridge calls run one after the other", async () => {
  const { BridgeRuntime } = await import("../src/runtime.ts");
  const rt = new BridgeRuntime(
    { tabs: {}, context: {} } as unknown as OpCtx,
    { client: {}, pid: 1, close: () => Promise.resolve() } as never,
    9461,
  );
  const order: string[] = [];
  let release!: () => void;
  const a = rt.runCall(() => new Promise<void>((r) => (release = r)).then(() => void order.push("a")));
  const b = rt.runCall(() => (order.push("b"), Promise.resolve()));
  while (typeof release !== "function") await new Promise((r) => setTimeout(r, 1));
  release();
  await Promise.all([a, b]);
  assert.deepEqual(order, ["a", "b"]);
});

function p1Rt(queue: InstanceType<typeof TQueue>, log: string[]) {
  const ctx = {
    context: {},
    tabs: {
      queue,
      list: () => [],
      // Like Tabs.run: through the file queue, unless the caller holds it (heldQueue).
      run: (url: string, _t: number, fn: (t: unknown) => Promise<unknown>, opts?: { heldQueue?: boolean }) => {
        const key = /design\/([^/]+)/.exec(url)?.[1] ?? "";
        const go = () => fn({ key, page: {} }).then((value) => ({ value }));
        log.push(`run ${key} held=${opts?.heldQueue === true}`);
        return opts?.heldQueue === true ? go() : queue.run(key, go);
      },
    },
  } as unknown as OpCtx;
  return ctx;
}

void test("a REST emulator page read during a call runs on the held queue (no wait for its own call)", async () => {
  const { BridgeRuntime, emulatorPageRead } = await import("../src/runtime.ts");
  const { withCallForTest } = await import("../src/ops.ts");
  const queue = new TQueue();
  const log: string[] = [];
  const ctx = p1Rt(queue, log);
  const rt = new BridgeRuntime(ctx, { client: {}, pid: 1, close: () => Promise.resolve() } as never, 9461);
  const url = "https://www.figma.com/design/TESTFILE01/";
  const timeout = new Promise<string>((r) => setTimeout(() => r("timeout"), 500).unref());
  const got = await withCallForTest(ctx, rt, ["TESTFILE01"], () =>
    Promise.race([emulatorPageRead(ctx, rt, url, () => Promise.resolve("page data")), timeout]),
  );
  assert.equal(got, "page data");
});

void test("a call releases the file queue only after its page work ends", async () => {
  const { BridgeRuntime } = await import("../src/runtime.ts");
  const { withCallForTest } = await import("../src/ops.ts");
  const queue = new TQueue();
  const log: string[] = [];
  const ctx = p1Rt(queue, log);
  const rt = new BridgeRuntime(ctx, { client: {}, pid: 1, close: () => Promise.resolve() } as never, 9461);
  const url = "https://www.figma.com/design/TESTFILE01/";
  const order: string[] = [];
  let release!: () => void;
  // The upstream answers (a timeout) while the page still runs a command of this call.
  const firstCall = withCallForTest(ctx, rt, ["TESTFILE01"], () => {
    void rt.inTab(url, () => new Promise<void>((r) => (release = r)).then(() => void order.push("page work end")));
    return Promise.resolve();
  }).then(() => void order.push("call end"));
  while (typeof release !== "function") await new Promise((r) => setTimeout(r, 1));
  const next = withCallForTest(ctx, rt, ["TESTFILE01"], () => (order.push("next call"), Promise.resolve()));
  await new Promise((r) => setTimeout(r, 20));
  release();
  await Promise.all([firstCall, next]);
  assert.deepEqual(order.indexOf("page work end") < order.indexOf("next call"), true, JSON.stringify(order));
});

void test("--no-wait gives BUSY when the bridge or the file queue is busy", async () => {
  const { BridgeRuntime } = await import("../src/runtime.ts");
  const { withCallForTest } = await import("../src/ops.ts");
  const queue = new TQueue();
  const ctx = p1Rt(queue, []);
  const rt = new BridgeRuntime(ctx, { client: {}, pid: 1, close: () => Promise.resolve() } as never, 9461);
  let release!: () => void;
  const first = rt.runCall(() => new Promise<void>((r) => (release = r)));
  while (typeof release !== "function") await new Promise((r) => setTimeout(r, 1));
  const busy = rt
    .runCall(() => Promise.resolve("ran"), true)
    .then(
      (v) => v,
      (e: unknown) => (e instanceof CliFailure ? e.code : "other"),
    );
  release();
  await first;
  assert.equal(await busy, "BUSY", "a bridge call with --no-wait behind a running call");
  let free!: () => void;
  const core = queue.run("TESTFILE01", () => new Promise<void>((r) => (free = r)));
  while (typeof free !== "function") await new Promise((r) => setTimeout(r, 1));
  const nw = { ...ctx, noWait: true } as OpCtx;
  const held = withCallForTest(nw, rt, ["TESTFILE01"], () => Promise.resolve("ran")).then(
    (v) => v,
    (e: unknown) => (e instanceof CliFailure ? e.code : "other"),
  );
  free();
  await core;
  assert.equal(await held, "BUSY", "a bridge call with --no-wait on a busy file queue");
});

void test("figma_cli_read keeps the URL parameters of its own session, only the main key comes from navigate", async () => {
  const { compactRead } = await import("../src/ops.ts");
  const { setSessionFile } = await import("../src/runtime.ts");
  const context = {};
  setSessionFile(context, "a", "https://www.figma.com/design/MAINKEY001/branch/BRANCHKEY1/?node-id=101-1");
  setSessionFile(context, "b", "https://www.figma.com/design/MAINKEY001/branch/BRANCHKEY1/?node-id=202-2");
  const urls: string[] = [];
  const mk = (caller: string) =>
    ({
      context,
      caller,
      tabs: { run: (u: string) => (urls.push(u), Promise.reject(new CliFailure("BUSY", "b"))) },
    }) as unknown as OpCtx;
  await assert.rejects(compactRead(mk("a"), {}), (e: unknown) => e instanceof CliFailure && e.code === "BUSY");
  await assert.rejects(
    compactRead(mk("c"), { fileKey: "BRANCHKEY1" }),
    (e: unknown) => e instanceof CliFailure && e.code === "BUSY",
  );
  assert.equal(urls[0], "https://www.figma.com/design/MAINKEY001/branch/BRANCHKEY1/?node-id=101-1");
  assert.equal(
    urls[1],
    "https://www.figma.com/design/MAINKEY001/branch/BRANCHKEY1/",
    "no parameters of another session",
  );
});

void test("an explicit short url of a navigated branch gets its main key and keeps its node-id", async () => {
  const { compactRead } = await import("../src/ops.ts");
  const { setSessionFile } = await import("../src/runtime.ts");
  const context = {};
  setSessionFile(context, "a", "https://www.figma.com/design/MAINKEY001/branch/BRANCHKEY1/");
  const urls: string[] = [];
  const ctx = {
    context,
    caller: "z",
    tabs: { run: (u: string) => (urls.push(u), Promise.reject(new CliFailure("BUSY", "b"))) },
  } as unknown as OpCtx;
  await assert.rejects(
    compactRead(ctx, { url: "https://www.figma.com/design/BRANCHKEY1/?node-id=303-3" }),
    (e: unknown) => e instanceof CliFailure && e.code === "BUSY",
  );
  assert.deepEqual(urls, ["https://www.figma.com/design/MAINKEY001/branch/BRANCHKEY1/?node-id=303-3"]);
});

void test("figma_navigate with --no-wait on a busy file is BUSY before any attach", async () => {
  const { COMPAT_OPS } = await import("../src/ops.ts");
  const { BridgeRuntime, setRuntimeForTest } = await import("../src/runtime.ts");
  const queue = new TQueue();
  const context = {};
  const ctx = {
    context,
    caller: "nw",
    noWait: true,
    tabs: { queue, run: () => Promise.reject(new Error("no tab")), list: () => [] },
  } as unknown as OpCtx;
  const rt = new BridgeRuntime(ctx, { client: {}, pid: 1, close: () => Promise.resolve() } as never, 9461);
  const attached: string[] = [];
  rt.attach = (u: string) => (attached.push(u), Promise.reject(new Error("attach reached")));
  setRuntimeForTest(context, rt);
  let free!: () => void;
  const core = queue.run("TESTFILE01", () => new Promise<void>((r) => (free = r)));
  while (typeof free !== "function") await new Promise((r) => setTimeout(r, 1));
  const op = COMPAT_OPS.find((o) => o.id === "figma_navigate");
  assert.ok(op);
  const got = await op.run(ctx, { url: "https://www.figma.com/design/TESTFILE01/" }).then(
    () => "ok",
    (e: unknown) => (e instanceof CliFailure ? e.code : String(e)),
  );
  free();
  await core;
  assert.equal(got, "BUSY");
  assert.deepEqual(attached, []);
});
