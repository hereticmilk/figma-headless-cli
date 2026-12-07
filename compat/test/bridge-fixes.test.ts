// Bridge tests for relay, runtime and op behaviour with fakes.
// Test isolation first (own state, test config): also for a direct node --test run.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import { KeyedQueue as TQueue } from "../../src/tabs.ts";
import { test } from "node:test";
import type { OpCtx } from "../../src/ops.ts";
import { BridgeRuntime, setRuntimeForTest, type FileBridge } from "../src/runtime.ts";
import { CliFailure } from "../../src/errors.ts";
import type { Upstream } from "../src/upstream.ts";

/** Runtime with fakes: tabs.run waits for `gate`, then runs fn with a fake tab that records page evaluations. */
function relayRuntime() {
  const uiCalls: unknown[] = [];
  const evaluated: string[] = [];
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const page = {
    isClosed: () => false,
    evaluate: () => {
      evaluated.push("evaluate");
      return Promise.reject(new Error("fake page"));
    },
    url: () => "https://www.figma.com/design/TESTFILE01/",
  };
  const ctx = {
    tabs: {
      queue: new TQueue(),
      run: async (_url: string, _t: number, fn: (tab: unknown) => Promise<unknown>) => {
        await gate;
        return { value: await fn({ key: "TESTFILE01", page }) };
      },
    },
    context: {},
  } as unknown as OpCtx;
  const rt = new BridgeRuntime(
    ctx,
    { client: {}, pid: 1, close: () => Promise.resolve() } as unknown as Upstream,
    9461,
  );
  const b: FileBridge = {
    key: "TESTFILE01",
    url: "https://www.figma.com/design/TESTFILE01/",
    ui: {
      isClosed: () => false,
      evaluate: (_fn: unknown, arg: unknown) => {
        uiCalls.push(arg);
        return Promise.resolve();
      },
    } as never,
    hostPage: page as never,
    busy: 0,
    wakePending: false,
    log: [],
  };
  return { rt, b, uiCalls, evaluated, open };
}

const cap = (message: string, timestamp: number, level = "log") => ({
  type: "CONSOLE_CAPTURE",
  level,
  message,
  args: [],
  timestamp,
});

void test("relay: a write command queued while its call ended (timeout) does not run", async () => {
  const { rt, b, uiCalls, evaluated, open } = relayRuntime();
  const call = {
    tool: "figma_create_child",
    cls: "write" as const,
    allowedKeys: new Set(["TESTFILE01"]),
    commands: {},
    scripts: [],
  };
  rt.calls.set("TESTFILE01", call);
  const relay = rt.fromUi(b, { type: "CREATE_CHILD", requestId: "w9" });
  // The upstream call timed out: withCall removed its context; then the queue of the tab frees.
  rt.calls.delete("TESTFILE01");
  open();
  await relay;
  assert.deepEqual(evaluated, [], "no dispatch into the page after the call ended");
  assert.equal(uiCalls.length, 1);
  const [id, reason] = uiCalls[0] as [string, string];
  assert.equal(id, "w9");
  assert.match(reason, /BUSY.*call ended; not run/);
});

void test("relay: a command of the call still in flight runs", async () => {
  const { rt, b, evaluated, open } = relayRuntime();
  rt.calls.set("TESTFILE01", {
    tool: "t",
    cls: "write",
    allowedKeys: new Set(["TESTFILE01"]),
    commands: {},
    scripts: [],
  });
  const relay = rt.fromUi(b, { type: "CREATE_CHILD", requestId: "w8" });
  open();
  await relay;
  assert.ok(evaluated.length > 0, "the page was asked");
});

void test("attach: a failed first open leaves no bridge entry, so allFiles does not name the file", async () => {
  const ctx = {
    tabs: { queue: new TQueue(), run: () => Promise.reject(new Error("NAVIGATION_FAILED: no access")) },
    context: {},
  } as unknown as OpCtx;
  const rt = new BridgeRuntime(
    ctx,
    { client: {}, pid: 1, close: () => Promise.resolve() } as unknown as Upstream,
    9461,
  );
  const a: FileBridge = {
    key: "FILEAAAAAA",
    url: "https://www.figma.com/design/FILEAAAAAA/",
    ui: undefined,
    hostPage: undefined,
    busy: 0,
    wakePending: false,
    log: [],
  };
  rt.bridges.set(a.key, a);
  await assert.rejects(rt.attach("https://www.figma.com/design/FILEBBBBBB/x"), /no access/);
  assert.deepEqual([...rt.bridges.keys()], ["FILEAAAAAA"]);
  // A file that was there before a failed re-open stays (it may reconnect).
  await assert.rejects(rt.attach(a.url), /no access/);
  assert.deepEqual([...rt.bridges.keys()], ["FILEAAAAAA"]);
});

void test("MCP list: ENABLE_MCP_APPS=false hides the app tools also from an app client", async () => {
  const { contractTools, loadToolsets, visible } = await import("../src/mcp.ts");
  const ts = await loadToolsets();
  const tools = contractTools();
  // The Token Browser tools are never offered: the other app tools.
  const { TOKEN_BROWSER_TOOLS } = await import("../src/refusals.ts");
  const apps = [...ts.APP_TOOLS, ...ts.APP_LAUNCHER_TOOLS].filter((a) => !TOKEN_BROWSER_TOOLS.includes(a));
  const names = (env: string | undefined) => visible(tools, ts, "all", true, env).map((t) => t.id);
  assert.ok(apps.length > 0);
  for (const off of ["false", "0", "off", "no", " FALSE "]) {
    const listed = names(off);
    assert.deepEqual(
      listed.filter((n) => apps.includes(n)),
      [],
      off,
    );
    assert.ok(listed.includes("figma_get_status"), "the other tools stay");
  }
  assert.ok(
    apps.every((a) => names(undefined).includes(a)),
    "default: listed to an app client",
  );
});

void test("contract: figma_export_tokens states the required outputPath and format and the refused zero-arg call", async () => {
  const { fullContract } = await import("../src/openapi.ts");
  const { assertOutputPaths } = await import("../src/ops.ts");
  const full = fullContract() as { paths: Record<string, { post: { description: string } }> };
  const d = full.paths["/tools/figma_export_tokens"]?.post.description ?? "";
  assert.match(d, /figma-headless-cli: outputPath .* and format are required; configPath is refused/);
  assert.match(d, /ZERO-ARG USAGE above .* does not run here/);
  // The stated limit is the handler behaviour.
  assert.throws(() => assertOutputPaths("figma_export_tokens", {}, "/"), /USAGE|outputPath/);
});

void test("select precheck: nodes on two pages are USAGE, a missing node NOT_FOUND, one page passes", async () => {
  const { SELECT_PAGES_SCRIPT } = await import("../src/ops.ts");
  const p1 = { id: "0:1", type: "PAGE", parent: null };
  const p2 = { id: "0:2", type: "PAGE", parent: null };
  const nodes: Record<string, unknown> = {
    "1:2": { id: "1:2", type: "RECTANGLE", parent: p1 },
    "1:3": { id: "1:3", type: "TEXT", parent: { id: "1:9", type: "FRAME", parent: p1 } },
    "2:2": { id: "2:2", type: "RECTANGLE", parent: p2 },
  };
  const figma = { getNodeByIdAsync: (id: string) => Promise.resolve(nodes[id] ?? null) };
  type Fn = (figma: unknown, P: unknown) => Promise<unknown>;
  const AsyncFunction = (
    Object.getPrototypeOf(async () => {
      await Promise.resolve();
    }) as { constructor: new (...a: string[]) => Fn }
  ).constructor;
  const run = (ids: string[]) => new AsyncFunction("figma", "P", SELECT_PAGES_SCRIPT)(figma, { ids });
  assert.deepEqual(await run(["1:2", "1:3"]), ["0:1"]);
  await assert.rejects(run(["1:2", "2:2"]), /^Error: USAGE: .*0:1, 0:2/);
  await assert.rejects(run(["9:9"]), /NOT_FOUND: node 9:9/);
  assert.deepEqual(await run([]), []);
  // A page or the document is not a selectable node (before any version save or page switch).
  nodes["0:2"] = p2;
  nodes["0:0"] = { id: "0:0", type: "DOCUMENT", parent: null };
  nodes["7:7"] = { id: "7:7", type: "FRAME", parent: null };
  await assert.rejects(run(["0:2"]), /^Error: USAGE: node 0:2 is a PAGE/);
  await assert.rejects(run(["0:0"]), /^Error: USAGE: node 0:0 is a DOCUMENT/);
  await assert.rejects(run(["7:7"]), /^Error: USAGE: node 7:7 is not on a page/);
});

void test("no token: the design system audit and the component doc are NEEDS_TOKEN before the upstream call", async () => {
  const { assertRestTool } = await import("../src/ops.ts");
  for (const t of [
    "figma_audit_design_system",
    "figma_audit_design_system_report",
    "ds_dashboard_refresh",
    "figma_generate_component_doc",
  ]) {
    assert.throws(
      () => assertRestTool(t, "page", { fileUrl: "https://www.figma.com/design/TESTFILE01/x" }),
      (e: unknown) => e instanceof CliFailure && e.code === "NEEDS_TOKEN",
      t,
    );
    assert.doesNotThrow(() => assertRestTool(t, "token", {}), t);
  }
});

void test("figma_cli_read --no-wait: the compact read asks the tab queue not to wait", async () => {
  const { compactRead } = await import("../src/ops.ts");
  const seen: unknown[] = [];
  const context = {};
  const ctx = {
    context,
    noWait: true,
    tabs: {
      queue: new TQueue(),
      run: (_u: string, _t: number, _fn: unknown, opts: unknown) => {
        seen.push(opts);
        return Promise.reject(new CliFailure("BUSY", "busy"));
      },
    },
  } as unknown as OpCtx;
  // The bridge never becomes ready: a read with a url must not wait for it.
  setRuntimeForTest(context, new Promise<BridgeRuntime>(() => undefined));
  await assert.rejects(compactRead(ctx, { url: "https://www.figma.com/design/TESTFILE01/x" }), /busy/);
  assert.deepEqual(seen, [{ noWait: true }]);
});

void test("figma_watch_console: logs of the interval from the runtime, also those delivered after the end; none after the end", async () => {
  const { watchConsole } = await import("../src/ops.ts");
  const { consoleEntry } = await import("../src/runtime.ts");
  const rt = {
    consoleWatches: new Set<{ key: string; entries: unknown[] }>(),
    flushOutbox: () => Promise.resolve(true),
  };
  const b = { key: "FILEAAAAAA", busy: 0, wakePending: false, consoleRing: [] as unknown[] };
  const deliver = (m: ReturnType<typeof cap>) => {
    for (const w of rt.consoleWatches) w.entries.push(consoleEntry(m));
  };
  let t = 1_000_000;
  let waits = 0;
  const sleep = (ms: number) => {
    if (ms === 2000) {
      deliver(cap("marker", 1_000_500));
      deliver(cap("warned", 1_000_600, "warn"));
      t += ms;
      b.busy = 1; // a figma_execute still runs: its messages come when it ends
      return Promise.resolve();
    }
    waits++;
    t += ms;
    if (waits === 3) {
      deliver(cap("delayed", 1_001_900)); // written inside the interval, delivered after the end
      deliver(cap("late", 1_002_301)); // written after the end
      b.busy = 0;
    }
    return Promise.resolve();
  };
  const r = await watchConsole({ duration: 2 }, rt as never, b as never, sleep, () => t);
  const body = JSON.parse((r["content"] as { text: string }[])[0]?.text ?? "{}") as Record<string, unknown>;
  assert.deepEqual(
    (body["logs"] as { message: string }[]).map((l) => l.message),
    ["marker", "warned", "delayed"],
  );
  assert.deepEqual(body["statistics"], { totalLogsInBuffer: 0, logsAddedDuringWatch: 3, logsMatchingFilter: 3 });
  assert.equal(body["endTime"], new Date(1_002_000).toISOString());
  assert.equal(rt.consoleWatches.size, 0, "the watch is removed");
  // level filter
  const r2 = await watchConsole(
    { duration: 0, level: "warn" },
    rt as never,
    b as never,
    (ms) => {
      if (ms === 0) {
        deliver(cap("w2", t, "warn"));
        deliver(cap("l2", t));
      }
      return Promise.resolve();
    },
    () => t,
  );
  const body2 = JSON.parse((r2["content"] as { text: string }[])[0]?.text ?? "{}") as Record<string, unknown>;
  assert.deepEqual(
    (body2["logs"] as { message: string }[]).map((l) => l.message),
    ["w2"],
  );
  await assert.rejects(watchConsole({ duration: 301 }, rt as never, b as never), /duration/);
});

void test("figma_watch_console handler: the file of the start only, when the caller opens another file", async () => {
  const { COMPAT_OPS } = await import("../src/ops.ts");
  const op = COMPAT_OPS.find((o) => o.id === "figma_watch_console");
  assert.ok(op);
  const context = {};
  const ctx = {
    context,
    caller: "s1",
    tabs: { queue: new TQueue(), run: () => Promise.reject(new Error("no tab")), list: () => [] },
  } as unknown as OpCtx;
  const rt = new BridgeRuntime(
    ctx,
    { client: {}, pid: 1, close: () => Promise.resolve() } as unknown as Upstream,
    9461,
  );
  const ui = { isClosed: () => false, evaluate: () => Promise.resolve() } as never;
  const mk = (k: string): FileBridge => ({
    key: k,
    url: `https://www.figma.com/design/${k}/`,
    ui,
    hostPage: undefined,
    busy: 0,
    wakePending: false,
    log: [],
  });
  const A = mk("FILEAAAAAA");
  const B = mk("FILEBBBBBB");
  rt.bridges.set(A.key, A);
  rt.bridges.set(B.key, B);
  rt.setActiveKey("s1", A.key);
  rt.callUpstream = () => Promise.reject(new Error("no upstream call"));
  setRuntimeForTest(context, rt);
  setTimeout(() => {
    rt.setActiveKey("s1", B.key);
    rt.captureMsgs(A, [cap("A marker", Date.now())]);
    rt.captureMsgs(B, [cap("B marker", Date.now())]);
  }, 20);
  const r = await op.run(ctx, { duration: 0.2 });
  const body = JSON.parse((r.data as { content: { text: string }[] }).content[0]?.text ?? "{}") as Record<
    string,
    unknown
  >;
  assert.deepEqual(
    (body["logs"] as { message: string }[]).map((l) => l.message),
    ["A marker"],
  );
  assert.equal(A.consoleRing?.length, 1);
});

void test("figma_watch_console: a command that still runs at the wait limit gives status incomplete", async () => {
  const { watchConsole } = await import("../src/ops.ts");
  const rt = {
    consoleWatches: new Set<{ key: string; entries: unknown[] }>(),
    flushOutbox: () => Promise.resolve(true),
  };
  const b = { key: "FILEAAAAAA", busy: 1, wakePending: false };
  let t = 0;
  const r = await watchConsole(
    { duration: 1 },
    rt as never,
    b as never,
    (ms) => ((t += ms), Promise.resolve()),
    () => t,
  );
  const body = JSON.parse((r["content"] as { text: string }[])[0]?.text ?? "{}") as Record<string, unknown>;
  assert.equal(body["status"], "incomplete");
  assert.match(String(body["note"]), /may be missing/);
  assert.ok(t >= 1000 + 310_000, `waited ${t} ms: up to the relay command limit and a margin`);
});

void test("figma_cli_read --no-wait with a fileKey: BUSY before the bridge start", async () => {
  const { compactRead } = await import("../src/ops.ts");
  const context = {};
  const ctx = {
    context,
    noWait: true,
    tabs: {
      // The tab queue gives BUSY for a busy file with noWait (src/tabs.ts run); here the fake answers so.
      run: (_u: string, _t: number, _fn: unknown, opts: { noWait?: boolean }) =>
        Promise.reject(opts.noWait === true ? new CliFailure("BUSY", "busy") : new Error("waited")),
    },
  } as unknown as OpCtx;
  // The bridge never starts: The call reads the session file without it.
  setRuntimeForTest(context, new Promise<BridgeRuntime>(() => undefined));
  await assert.rejects(
    compactRead(ctx, { fileKey: "TESTFILE01" }),
    (e: unknown) => e instanceof CliFailure && e.code === "BUSY",
  );
  // Without url or fileKey: the session file of figma_navigate, also without the runtime.
  const { setSessionFile } = await import("../src/runtime.ts");
  setSessionFile(context, "s9", "https://www.figma.com/design/SESSIONKEY1/");
  const urls: string[] = [];
  const ctx2 = {
    ...ctx,
    caller: "s9",
    tabs: { queue: new TQueue(), run: (u: string) => (urls.push(u), Promise.reject(new CliFailure("BUSY", "b"))) },
  } as unknown as OpCtx;
  await assert.rejects(compactRead(ctx2, {}), (e: unknown) => e instanceof CliFailure && e.code === "BUSY");
  assert.deepEqual(urls, ["https://www.figma.com/design/SESSIONKEY1/"]);
});

void test("figma_watch_console: a drain in progress at the end is waited for", async () => {
  const { watchConsole } = await import("../src/ops.ts");
  const { consoleEntry } = await import("../src/runtime.ts");
  const rt = {
    consoleWatches: new Set<{ key: string; entries: unknown[] }>(),
    flushOutbox: () => Promise.resolve(true),
  };
  const b = { key: "FILEAAAAAA", busy: 0, wakePending: false, relaying: 0 };
  let t = 0;
  let n = 0;
  const sleep = (ms: number) => {
    t += ms;
    if (ms === 1000)
      b.relaying = 1; // a wake drains the host outbox right at the end
    else if (++n === 2) {
      for (const w of rt.consoleWatches) w.entries.push(consoleEntry(cap("warned", 500, "warn")));
      b.relaying = 0;
    }
    return Promise.resolve();
  };
  const r = await watchConsole({ duration: 1, level: "warn" }, rt as never, b as never, sleep, () => t);
  const body = JSON.parse((r["content"] as { text: string }[])[0]?.text ?? "{}") as Record<string, unknown>;
  assert.equal(body["status"], "completed");
  assert.deepEqual(
    (body["logs"] as { message: string }[]).map((l) => l.message),
    ["warned"],
  );
});

void test("relay: console entries are kept when the page answers, before the UI hand-over", async () => {
  const ctx = {
    tabs: { queue: new TQueue(), run: () => Promise.reject(new Error("no tab")), list: () => [] },
    context: {},
  } as unknown as OpCtx;
  const rt = new BridgeRuntime(
    ctx,
    { client: {}, pid: 1, close: () => Promise.resolve() } as unknown as Upstream,
    9461,
  );
  const w = { key: "FILEAAAAAA", entries: [] as unknown[] };
  rt.consoleWatches.add(w as never);
  let release!: () => void;
  const slowUi = new Promise<void>((r) => (release = r));
  const b: FileBridge = {
    key: "FILEAAAAAA",
    url: "https://www.figma.com/design/FILEAAAAAA/",
    ui: { isClosed: () => false, evaluate: () => slowUi } as never,
    hostPage: {
      isClosed: () => false,
      evaluate: () => Promise.resolve([cap("first", 1), cap("second", 2, "warn")]),
    } as never,
    busy: 0,
    wakePending: false,
    log: [],
  };
  const waking = rt.wake(b);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(w.entries.length, 2, "both kept while the UI page is slow");
  release();
  await waking;
  assert.equal(b.relaying, 0);
});

void test("no token: the audit report and the component doc are NEEDS_TOKEN before the bridge start", async () => {
  const { COMPAT_OPS } = await import("../src/ops.ts");
  const saved = process.env["FIGMA_ACCESS_TOKEN"];
  delete process.env["FIGMA_ACCESS_TOKEN"];
  try {
    for (const id of ["figma_audit_design_system_report", "figma_generate_component_doc"]) {
      const op = COMPAT_OPS.find((o) => o.id === id);
      assert.ok(op);
      const context = {};
      setRuntimeForTest(context, new Promise<BridgeRuntime>(() => undefined)); // the bridge never starts
      const ctx = {
        context,
        caller: "nt",
        tabs: { queue: new TQueue(), run: () => Promise.reject(new Error("no tab")), list: () => [] },
      } as unknown as OpCtx;
      await assert.rejects(
        op.run(ctx, { fileUrl: "https://www.figma.com/design/TESTFILE01/x", nodeId: "1:2" }),
        (e: unknown) => e instanceof CliFailure && e.code === "NEEDS_TOKEN",
        id,
      );
    }
  } finally {
    if (saved !== undefined) process.env["FIGMA_ACCESS_TOKEN"] = saved;
  }
});

void test("figma_watch_console: a message queued in the page before the end with a late signal is drained at the end", async () => {
  const { watchConsole } = await import("../src/ops.ts");
  const { consoleEntry } = await import("../src/runtime.ts");
  const watches = new Set<{ key: string; entries: unknown[] }>();
  const rt = {
    consoleWatches: watches,
    flushOutbox: () => {
      for (const w of watches) w.entries.push(consoleEntry(cap("marker", 999, "warn")));
      return Promise.resolve(true);
    },
  };
  const b = { key: "FILEAAAAAA", busy: 0, wakePending: false };
  let t = 0;
  const r = await watchConsole(
    { duration: 1 },
    rt as never,
    b as never,
    (ms) => ((t += ms), Promise.resolve()),
    () => t,
  );
  const body = JSON.parse((r["content"] as { text: string }[])[0]?.text ?? "{}") as Record<string, unknown>;
  assert.deepEqual(
    (body["logs"] as { message: string }[]).map((l) => l.message),
    ["marker"],
  );
  assert.equal(body["status"], "completed");
  // A drain that fails (the page is gone) gives incomplete.
  const r2 = await watchConsole(
    { duration: 1 },
    { consoleWatches: watches, flushOutbox: () => Promise.resolve(false) } as never,
    b as never,
    (ms) => ((t += ms), Promise.resolve()),
    () => t,
  );
  assert.equal(
    (JSON.parse((r2["content"] as { text: string }[])[0]?.text ?? "{}") as Record<string, unknown>)["status"],
    "incomplete",
  );
});

void test("figma_cli_read: a ?branch-id= url reads and queues on the branch", async () => {
  const { compactRead } = await import("../src/ops.ts");
  const urls: string[] = [];
  const ctx = {
    context: {},
    noWait: true,
    tabs: {
      queue: new TQueue(),
      run: (u: string) => {
        urls.push(u);
        return Promise.reject(new CliFailure("BUSY", "busy"));
      },
      list: () => [],
    },
  } as unknown as OpCtx;
  await assert.rejects(
    compactRead(ctx, { url: "https://www.figma.com/design/MAINKEY001/Kit?branch-id=BRANCHKEY1" }),
    /busy/,
  );
  // the core parser reads ?branch-id= as the branch, so the queue and the tab are the branch's.
  const { fileKeyOf } = await import("../../src/tabs.ts");
  assert.deepEqual(
    urls.map((u) => fileKeyOf(u)),
    ["BRANCHKEY1"],
  );
});

void test("figma_watch_console: a tab replaced during the watch, or a page that does not answer the drain, gives incomplete", async () => {
  const { watchConsole } = await import("../src/ops.ts");
  const p1 = { isClosed: () => false };
  const b = { key: "FILEAAAAAA", busy: 0, wakePending: false, hostPage: p1 as unknown };
  const rt = { consoleWatches: new Set(), flushOutbox: () => Promise.resolve(true) };
  let t = 0;
  const r = await watchConsole(
    { duration: 1 },
    rt as never,
    b as never,
    (ms) => {
      t += ms;
      if (ms === 1000) b.hostPage = { isClosed: () => false }; // file.reload during the watch
      return Promise.resolve();
    },
    () => t,
  );
  assert.equal(
    (JSON.parse((r["content"] as { text: string }[])[0]?.text ?? "{}") as Record<string, unknown>)["status"],
    "incomplete",
  );
  // flushOutbox of a page that never answers ends within its limit with false.
  const ctx = {
    tabs: { queue: new TQueue(), run: () => Promise.reject(new Error("no tab")), list: () => [] },
    context: {},
  } as unknown as OpCtx;
  const real = new BridgeRuntime(
    ctx,
    { client: {}, pid: 1, close: () => Promise.resolve() } as unknown as Upstream,
    9461,
  );
  const hung: FileBridge = {
    key: "FILEAAAAAA",
    url: "https://www.figma.com/design/FILEAAAAAA/",
    ui: undefined,
    hostPage: { isClosed: () => false, evaluate: () => new Promise(() => undefined) } as never,
    busy: 0,
    wakePending: false,
    log: [],
  };
  const t0 = Date.now();
  assert.equal(await real.flushOutbox(hung), false);
  assert.ok(Date.now() - t0 < 7000);
  assert.equal(hung.relaying, 0);
});

// The call context stays in rt.calls until its started page work drains, so
// a command that waited in the queue after the call ended (an upstream timeout of figma_execute_across_files) passed
// the check and wrote. call.ended refuses it too.
void test("a write command queued after its call ended (still in rt.calls) does not run", async () => {
  const { rt, b, uiCalls, evaluated, open } = relayRuntime();
  const call: Record<string, unknown> = {
    tool: "figma_execute_across_files",
    cls: "write" as const,
    allowedKeys: new Set(["TESTFILE01"]),
    commands: {},
    scripts: [],
  };
  rt.calls.set("TESTFILE01", call as never);
  const relay = rt.fromUi(b, { type: "EXECUTE_CODE", requestId: "w7", code: "return 1" });
  // The upstream answered (timeout): withCall marks the call ended and drains; the context is still in rt.calls.
  call["ended"] = true;
  open();
  await relay;
  assert.deepEqual(evaluated, [], "no dispatch into the page after the call ended");
  const [id, reason] = uiCalls[0] as [string, string];
  assert.equal(id, "w7");
  assert.match(reason, /BUSY.*call ended; not run/);
});

// The MCP list read ENABLE_MCP_APPS of the MCP server process, but the app
// tools are registered by the upstream child of the running daemon, with the environment of the daemon. The list now
// follows the daemon that answers with its token (its mcpApps), and the own environment only without such a daemon.
// a daemon file whose pid now belongs to another process (a crash, then pid reuse) does not count: the
// daemon must answer its status request.
void test("the MCP list follows ENABLE_MCP_APPS of the running daemon that answers", async () => {
  const { daemonAppsEnv } = await import("../src/mcp.ts");
  const { writeDaemonFile, daemonFile } = await import("../../src/daemon-file.ts");
  const nodeFs = await import("node:fs");
  const old = process.env["ENABLE_MCP_APPS"];
  delete process.env["ENABLE_MCP_APPS"];
  try {
    const info = { pid: process.pid, port: 1, token: "t", startedAt: "", idleStopSec: 1, protocol: 4 };
    assert.equal(await daemonAppsEnv(() => Promise.resolve({ ...info, mcpApps: "off" })), "off");
    assert.equal(await daemonAppsEnv(() => Promise.resolve(undefined)), undefined);
    // A daemon file of a live process that is not the daemon (pid reuse): no answer on its port, own environment.
    writeDaemonFile({ ...info, mcpApps: "off" });
    assert.equal(await daemonAppsEnv(), undefined);
    // An older daemon without the field: the own environment.
    process.env["ENABLE_MCP_APPS"] = "true";
    assert.equal(await daemonAppsEnv(() => Promise.resolve(info)), "true");
  } finally {
    nodeFs.rmSync(daemonFile(), { force: true });
    if (old === undefined) delete process.env["ENABLE_MCP_APPS"];
    else process.env["ENABLE_MCP_APPS"] = old;
  }
});

// the check ran when the command left the queue, but the tab preparation (ensureHost) can take
// time; a call that ended meanwhile still sent the script. The check runs again just before the send.
void test("a call that ends during the tab preparation sends no script", async () => {
  const { rt, b, uiCalls, evaluated, open } = relayRuntime();
  const call: Record<string, unknown> = {
    tool: "figma_execute_across_files",
    cls: "write" as const,
    allowedKeys: new Set(["TESTFILE01"]),
    commands: {},
    scripts: [],
  };
  rt.calls.set("TESTFILE01", call as never);
  (rt as unknown as { ensureHost: () => Promise<void> }).ensureHost = () => {
    call["ended"] = true; // the upstream answered (timeout) while the host was installed
    return Promise.resolve();
  };
  const relay = rt.fromUi(b, { type: "EXECUTE_CODE", requestId: "w6", code: "return 1" });
  open();
  await relay;
  assert.deepEqual(evaluated, [], "no script sent after the call ended");
  const [id, reason] = uiCalls[0] as [string, string];
  assert.equal(id, "w6");
  assert.match(reason, /BUSY.*call ended; not run/);
});

// fromUi runs from the UI socket handler without a wait (void); the deferred wake in its finally
// rejected after the UI page closed, and Node.js stopped the daemon. fromUi never rejects; the wake error is logged.
void test("a deferred wake that fails does not make fromUi reject", async () => {
  const { rt, b, open } = relayRuntime();
  rt.calls.set("TESTFILE01", {
    tool: "t",
    cls: "read",
    allowedKeys: new Set(["TESTFILE01"]),
    commands: {},
    scripts: [],
  } as never);
  b.wakePending = true;
  (rt as unknown as { wake: () => Promise<void> }).wake = () =>
    Promise.reject(new Error("PLUGIN_API_UNAVAILABLE: the UI page did not answer"));
  const relay = rt.fromUi(b, { type: "GET_SELECTION", requestId: "r1" });
  open();
  await assert.doesNotReject(relay);
});

// a client keeps the tool list until tools/list_changed. When the ENABLE_MCP_APPS that decides the
// app tools changes after a list (the daemon stopped, a new daemon runs with another value), the server sends one
// tools/list_changed.
void test("a change of the deciding ENABLE_MCP_APPS after a list sends one tools/list_changed", async () => {
  const { appsWatcher } = await import("../src/mcp.ts");
  let cur: string | undefined = "off";
  let sent = 0;
  const w = appsWatcher(
    () => Promise.resolve(cur),
    () => sent++,
  );
  await w.tick();
  assert.equal(sent, 0, "no list yet: nothing to change");
  w.listed(cur);
  await w.tick();
  assert.equal(sent, 0);
  cur = undefined; // the daemon stopped: the own environment decides now
  await w.tick();
  assert.equal(sent, 1);
  await w.tick();
  assert.equal(sent, 1, "one notice until the next list");
});

// the background check every 5 s sent /session/status, and each request reset the idle timer
// of the daemon, so a connected MCP kept the daemon and its browser alive. The background check reads the daemon file
// and the process only; no request to the daemon.
void test("the background check of the app mode sends no request to the daemon", async () => {
  const { daemonAppsEnvFromFile } = await import("../src/mcp.ts");
  const { writeDaemonFile, daemonFile } = await import("../../src/daemon-file.ts");
  const nodeFs = await import("node:fs");
  const http = await import("node:http");
  let requests = 0;
  const server = http.createServer((_q, r) => (requests++, r.end("{}")));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    writeDaemonFile({ pid: process.pid, port, token: "t", startedAt: "", idleStopSec: 1, protocol: 4, mcpApps: "off" });
    assert.equal(daemonAppsEnvFromFile(), "off");
    assert.equal(requests, 0);
    const src = nodeFs.readFileSync(new URL("../src/mcp.ts", import.meta.url), "utf8");
    assert.match(src, /appsWatcher\(\s*\(\) => Promise\.resolve\(daemonAppsEnvFromFile\(\)\)/);
  } finally {
    server.close();
    nodeFs.rmSync(daemonFile(), { force: true });
  }
});

// The audit panel refresh (ds_dashboard_refresh without fileUrl) used
// the last audit file of the shared upstream, so the panel of session A showed the file that session B audited last.
// The refresh gets the session file of its caller; no memory of audits (a failed or refused audit does
// not change the panel; a session without a file keeps the upstream behaviour).
void test("the panel refresh gets the session file of its caller", async () => {
  const { pinAuditFile } = await import("../src/ops.ts");
  const A = "https://www.figma.com/design/FILEAAAAAA/";
  const B = "https://www.figma.com/design/FILEBBBBBB/";
  assert.deepEqual(pinAuditFile("ds_dashboard_refresh", {}, A, A), { fileUrl: A });
  const viaCall = pinAuditFile("figma_call", { tool: "ds_dashboard_refresh", arguments: "{}" }, A, A);
  assert.deepEqual(JSON.parse(String(viaCall["arguments"])), { fileUrl: A });
  assert.deepEqual(pinAuditFile("ds_dashboard_refresh", { fileUrl: B }, A, A), { fileUrl: B });
  // No known file (for example after a daemon restart): refused.
  assert.throws(() => pinAuditFile("ds_dashboard_refresh", {}, undefined, undefined), { code: "USAGE" });
  assert.deepEqual(pinAuditFile("figma_audit_design_system", { fileUrl: B }, A, A), { fileUrl: B });
});

// An audit with an explicit fileUrl of another file than the session file made the refresh
// show the session file. The file of the last successful audit of the caller (explicit fileUrl, else the session file)
// is kept after the audit answered without an error; a failed or refused audit keeps the earlier one.
void test("the refresh uses the file of the caller's last successful audit", async () => {
  const { auditFileAfter, pinAuditFile } = await import("../src/ops.ts");
  const A = "https://www.figma.com/design/FILEAAAAAA/";
  const B = "https://www.figma.com/design/FILEBBBBBB/";
  const ok = { content: [{ type: "text", text: "{}" }] };
  assert.equal(auditFileAfter("figma_audit_design_system", { fileUrl: B }, ok, A), B);
  assert.equal(auditFileAfter("figma_audit_design_system_report", {}, ok, A), A);
  assert.equal(auditFileAfter("figma_audit_design_system", { fileUrl: B }, { ...ok, isError: true }, A), undefined);
  assert.equal(auditFileAfter("figma_get_styles", { fileUrl: B }, ok, A), undefined);
  assert.equal(
    auditFileAfter(
      "figma_call",
      { tool: "figma_audit_design_system", arguments: JSON.stringify({ fileUrl: B }) },
      ok,
      A,
    ),
    B,
  );
  // The refresh: the kept audit file before the session file.
  assert.deepEqual(pinAuditFile("ds_dashboard_refresh", {}, B, A), { fileUrl: B });
});

// An audit without fileUrl read the active file of the shared upstream
// (another file registered last), while the daemon kept another file for the panel. An audit without fileUrl gets the
// session file explicitly; without a session file it is refused (no guess of the active upstream file).
void test("an audit without fileUrl gets the session file; without one it is USAGE", async () => {
  const { pinAuditFile } = await import("../src/ops.ts");
  const A = "https://www.figma.com/design/FILEAAAAAA/";
  assert.deepEqual(pinAuditFile("figma_audit_design_system", {}, A, A), { fileUrl: A });
  const viaCall = pinAuditFile("figma_call", { tool: "figma_audit_design_system_report", arguments: "{}" }, A, A);
  assert.deepEqual(JSON.parse(String(viaCall["arguments"])), { fileUrl: A });
  assert.throws(() => pinAuditFile("figma_audit_design_system", {}, undefined, undefined), { code: "USAGE" });
});
