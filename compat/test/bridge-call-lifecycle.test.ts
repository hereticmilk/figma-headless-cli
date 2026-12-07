// Bridge design regression tests use simulated tabs and calls.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { CliFailure } from "../../src/errors.ts";
import { KeyedQueue } from "../../src/tabs.ts";
import * as tabsMod from "../../src/tabs.ts";
import type { OpCtx } from "../../src/ops.ts";
import type { FileBridge } from "../src/runtime.ts";

const fs = tabsMod as unknown as {
  failStop(r: string): void;
  failStopped(): string | undefined;
  resetFailStopForTest(): void;
};
const A = "FILEAAAAAA";
const B = "FILEBBBBBB";
const urlOf = (k: string) => `https://www.figma.com/design/${k}/`;

async function setup(opts: { noWait?: boolean; restSource?: "token" | "page" } = {}) {
  const { BridgeRuntime, setRuntimeForTest, setSessionFile } = await import("../src/runtime.ts");
  const context = {};
  const queue = new KeyedQueue();
  const ctx = {
    context,
    caller: "r3",
    ...(opts.noWait === true ? { noWait: true } : {}),
    tabs: { queue, list: () => [], run: () => Promise.reject(new Error("no tab")) },
  } as unknown as OpCtx;
  const rt = new BridgeRuntime(ctx, { client: {}, pid: 1, close: () => Promise.resolve() } as never, 9461);
  rt.restSource = opts.restSource ?? "token";
  const open = { isClosed: () => false } as never;
  const mk = (k: string): FileBridge => ({
    key: k,
    url: urlOf(k),
    ui: open,
    hostPage: open,
    busy: 0,
    wakePending: false,
    log: [],
  });
  rt.bridges.set(A, mk(A));
  const attached: string[] = [];
  rt.attach = (u: string) => {
    attached.push(u);
    const k = /design\/([^/]+)/.exec(u)?.[1] ?? "";
    const b = rt.bridges.get(k) ?? mk(k);
    b.ui = open;
    rt.bridges.set(k, b);
    return Promise.resolve(b);
  };
  const upstream: string[] = [];
  rt.callUpstream = (name: string) => (
    upstream.push(name),
    Promise.resolve({ content: [{ type: "text", text: "{}" }] })
  );
  setSessionFile(context, "r3", urlOf(A));
  setRuntimeForTest(context, rt);
  const { COMPAT_OPS } = await import("../src/ops.ts");
  const op = (id: string) => {
    const o = COMPAT_OPS.find((x) => x.id === id);
    assert.ok(o, id);
    return o;
  };
  return { rt, ctx, queue, attached, upstream, op };
}

void test("figma_get_selection is answered from the host state of this call (no upstream copy)", async () => {
  const s = await setup();
  const sel = {
    nodes: [{ id: "1:2", name: "R", type: "RECTANGLE", width: 1, height: 1 }],
    count: 1,
    page: "B",
    timestamp: 5,
  };
  s.rt.announce = () =>
    Promise.resolve([
      { type: "SELECTION_CHANGE", data: sel },
      { type: "PAGE_CHANGE", data: {} },
    ]);
  const r = (await s.op("figma_get_selection").run(s.ctx, {})) as { data: { content: { text: string }[] } };
  assert.deepEqual(JSON.parse(r.data.content[0]?.text ?? "{}"), {
    selection: sel.nodes,
    count: 1,
    page: "B",
    timestamp: 5,
  });
  assert.deepEqual(s.upstream, []);
  s.rt.announce = () =>
    Promise.resolve([{ type: "SELECTION_CHANGE", data: { nodes: [], count: 0, page: "B", timestamp: 6 } }]);
  const e = (await s.op("figma_get_selection").run(s.ctx, {})) as { data: { content: { text: string }[] } };
  assert.deepEqual(JSON.parse(e.data.content[0]?.text ?? "{}"), {
    selection: [],
    count: 0,
    page: "B",
    message: "Nothing is selected in Figma. Select one or more elements to use this tool.",
  });
});

void test("an announce that fails does not stop the bridge call", async () => {
  const { callOnTarget } = await import("../src/ops.ts");
  const log: string[] = [];
  const rt = {
    bridges: new Map([[A, { url: urlOf(A) }]]),
    upstreamActive: undefined as string | undefined,
    announce: () => Promise.reject(new Error("the editor did not open")),
    callUpstream: (name: string) => (log.push(name), Promise.resolve({})),
  };
  await callOnTarget(rt as never, A, "figma_get_file_data", { fileUrl: urlOf(A) });
  assert.deepEqual(log, ["figma_get_file_data"]);
});

void test("a bridge call that waited does not start after a fail-stop", async () => {
  fs.resetFailStopForTest();
  const s = await setup();
  const { withCallForTest } = await import("../src/ops.ts");
  let release!: () => void;
  const first = s.rt.runCall(() => new Promise<void>((r) => (release = r)));
  const second = s.rt
    .runCall(() => Promise.resolve("ran"))
    .then(
      (v) => v,
      (e: unknown) => (e instanceof CliFailure ? e.code : "other"),
    );
  let free!: () => void;
  const core = s.queue.run(A, () => new Promise<void>((r) => (free = r)));
  const held = withCallForTest(s.ctx, s.rt, [A], () => Promise.resolve("ran")).then(
    (v) => v,
    (e: unknown) => (e instanceof CliFailure ? e.code : "other"),
  );
  while (typeof release !== "function" || typeof free !== "function") await new Promise((r) => setTimeout(r, 1));
  fs.failStop("test");
  release();
  free();
  await Promise.all([first, core]);
  assert.equal(await second, "BUSY");
  assert.equal(await held, "BUSY");
  fs.resetFailStopForTest();
});

void test("a UI page close after a failed registration has a limit", async () => {
  fs.resetFailStopForTest();
  const s = await setup();
  s.rt.pageCallMs = 50;
  const b = s.rt.bridges.get(A) as FileBridge;
  const priv = s.rt as unknown as {
    openUi: (bb: FileBridge) => Promise<void>;
    waitListed: (k: string) => Promise<void>;
    openAndList: (bb: FileBridge, k: string) => Promise<void>;
  };
  priv.openUi = (bb) => (
    (bb.ui = { isClosed: () => false, close: () => new Promise(() => undefined) } as never),
    Promise.resolve()
  );
  priv.waitListed = () => Promise.reject(new CliFailure("PLUGIN_API_UNAVAILABLE", "not listed"));
  const t0 = Date.now();
  await assert.rejects(
    priv.openAndList(b, A),
    (e: unknown) => e instanceof CliFailure && e.code === "PLUGIN_API_UNAVAILABLE",
  );
  assert.ok(Date.now() - t0 < 1000, `${Date.now() - t0} ms`);
  assert.ok(fs.failStopped() !== undefined);
  fs.resetFailStopForTest();
});

void test("--no-wait covers the library files that a read attaches", async () => {
  const s = await setup({ noWait: true, restSource: "page" });
  let free!: () => void;
  const core = s.queue.run(B, () => new Promise<void>((r) => (free = r)));
  while (typeof free !== "function") await new Promise((r) => setTimeout(r, 1));
  const got = await s
    .op("figma_audit_adherence")
    .run(s.ctx, { fileKey: A, libraryFileKeys: [B] })
    .then(
      () => "ok",
      (e: unknown) => (e instanceof CliFailure ? e.code : String(e)),
    );
  free();
  await core;
  assert.equal(got, "BUSY");
  assert.ok(!s.attached.some((u) => u.includes(B)), JSON.stringify(s.attached));
});

void test("a bridge call attaches again a file whose UI page was closed", async () => {
  const s = await setup({ restSource: "token" });
  (s.rt.bridges.get(A) as FileBridge).ui = undefined; // a UI page call timed out
  s.rt.announce = () => Promise.resolve([]);
  await s.op("figma_get_text_styles").run(s.ctx, {});
  assert.deepEqual(s.attached, [urlOf(A)]);
});

void test("no upstream call after a replaced connection, also when announce failed", async () => {
  const { BridgeRuntime } = await import("../src/runtime.ts");
  const sent: string[] = [];
  const rt = new BridgeRuntime(
    { tabs: { queue: new KeyedQueue(), list: () => [] }, context: {} } as unknown as OpCtx,
    {
      client: { callTool: (p: { name: string }) => (sent.push(p.name), Promise.resolve({})) },
      pid: 1,
      close: () => Promise.resolve(),
    } as never,
    9461,
  );
  rt.onUpstreamClose({ key: A } as never, 1000, "Replaced by another client", false);
  await assert.rejects(
    rt.callUpstream("figma_execute", { code: "1" }),
    (e: unknown) => e instanceof CliFailure && e.code === "INTERNAL",
  );
  assert.deepEqual(sent, []);
});

void test("figma_call of figma_get_selection goes to the upstream (its refusal stays)", async () => {
  const s = await setup();
  s.rt.announce = () => Promise.resolve([{ type: "SELECTION_CHANGE", data: { nodes: [], count: 0, page: "B" } }]);
  // The upstream refuses a core tool through figma_call (figma-console-mcp 2.5.1 toolsets.js:364): the refusal reaches
  // the client as TOOL_ERROR.
  s.rt.callUpstream = (name: string) => (
    s.upstream.push(name),
    Promise.resolve(
      name === "figma_call"
        ? {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: '"figma_get_selection" is a core tool' }) }],
          }
        : { content: [{ type: "text", text: "{}" }] },
    )
  );
  await assert.rejects(
    s.op("figma_call").run(s.ctx, { tool: "figma_get_selection", arguments: "{}" }),
    (e: unknown) => e instanceof CliFailure && e.code === "TOOL_ERROR",
  );
  assert.ok(s.upstream.includes("figma_call"), JSON.stringify(s.upstream));
});

void test("an attach of a file for a --no-wait call is BUSY when the file queue becomes busy", async () => {
  const { BridgeRuntime } = await import("../src/runtime.ts");
  const runs: { noWait?: boolean }[] = [];
  const ctx = {
    context: {},
    tabs: {
      queue: new KeyedQueue(),
      list: () => [],
      run: (_u: string, _t: number, _fn: unknown, opts?: { noWait?: boolean }) => (
        runs.push(opts ?? {}),
        Promise.reject(new CliFailure("BUSY", "busy"))
      ),
    },
  } as unknown as OpCtx;
  const rt = new BridgeRuntime(ctx, { client: {}, pid: 1, close: () => Promise.resolve() } as never, 9461);
  await assert.rejects(rt.attach(urlOf(B), true), (e: unknown) => e instanceof CliFailure && e.code === "BUSY");
  assert.equal(runs[0]?.noWait, true);
});

void test("a failed attach of a closed UI page ends the call with its error (fail closed)", async () => {
  for (const restSource of ["token", "page"] as const) {
    const s = await setup({ restSource });
    (s.rt.bridges.get(A) as FileBridge).ui = undefined;
    (s.ctx.tabs as unknown as { list: () => unknown[] }).list = () => [{ key: A, page: {} }];
    s.rt.attach = () => Promise.reject(new CliFailure("PLUGIN_API_UNAVAILABLE", "not listed"));
    s.rt.announce = () => Promise.resolve([]);
    await assert.rejects(
      s.op("figma_get_design_system_kit").run(s.ctx, { fileKey: A, include: ["tokens"] }),
      (e: unknown) => e instanceof CliFailure && e.code === "PLUGIN_API_UNAVAILABLE",
      restSource,
    );
    assert.deepEqual(s.upstream, [], restSource);
  }
});

void test("the slide check of figma_delete_node with --no-wait opens its tab with noWait", async () => {
  const s = await setup({ noWait: true });
  const runs: { noWait?: boolean }[] = [];
  s.rt.inTab = (_u: string, _fn: unknown, noWait?: boolean) => (
    runs.push({ noWait: noWait === true }),
    Promise.reject(new CliFailure("BUSY", "busy"))
  );
  const attachArgs: boolean[] = [];
  const attach = s.rt.attach.bind(s.rt);
  s.rt.attach = (u: string, nw?: boolean) => (attachArgs.push(nw === true), attach(u));
  await assert.rejects(
    s.op("figma_delete_node").run(s.ctx, { fileKey: A, nodeId: "1:2" }),
    (e: unknown) => e instanceof CliFailure && e.code === "BUSY",
  );
  assert.deepEqual(attachArgs, [true]);
  assert.deepEqual(runs, [{ noWait: true }]);
});

void test("--no-wait does not wait for an attach of the same file in progress", async () => {
  const { BridgeRuntime } = await import("../src/runtime.ts");
  const ctx = {
    context: {},
    tabs: { queue: new KeyedQueue(), list: () => [], run: () => new Promise(() => undefined) },
  } as unknown as OpCtx;
  const rt = new BridgeRuntime(ctx, { client: {}, pid: 1, close: () => Promise.resolve() } as never, 9461);
  void rt.attach(urlOf(B)).catch(() => undefined); // an attach of B in progress (it never ends here)
  const got = await Promise.race([
    rt.attach(urlOf(B), true).then(
      () => "ok",
      (e: unknown) => (e instanceof CliFailure ? e.code : "other"),
    ),
    new Promise<string>((r) => setTimeout(() => r("waited"), 300)),
  ]);
  assert.equal(got, "BUSY");
});

void test("figma_cli_select_nodes --no-wait does not wait for an attach in progress", async () => {
  const s = await setup({ noWait: true });
  const seen: boolean[] = [];
  s.rt.attach = (_u: string, nw?: boolean) => (
    seen.push(nw === true),
    nw === true ? Promise.reject(new CliFailure("BUSY", "attach runs")) : new Promise(() => undefined)
  );
  const got = await Promise.race([
    s
      .op("figma_cli_select_nodes")
      .run(s.ctx, { nodeIds: ["1:2"], fileKey: A })
      .then(
        () => "ok",
        (e: unknown) => (e instanceof CliFailure ? e.code : String(e)),
      ),
    new Promise<string>((r) => setTimeout(() => r("waited"), 300)),
  ]);
  assert.equal(got, "BUSY");
  assert.ok(seen.every(Boolean), JSON.stringify(seen));
});

void test("--no-wait on a busy file is BUSY before the bridge start", async () => {
  const { setRuntimeForTest, setSessionFile } = await import("../src/runtime.ts");
  const { COMPAT_OPS } = await import("../src/ops.ts");
  const context = {};
  const queue = new KeyedQueue();
  const ctx = {
    context,
    caller: "r20",
    noWait: true,
    tabs: { queue, list: () => [], run: () => Promise.reject(new Error("no tab")) },
  } as unknown as OpCtx;
  setRuntimeForTest(context, new Promise(() => undefined) as never); // the bridge start never ends here
  setSessionFile(context, "r20", urlOf(A));
  let free!: () => void;
  const core = queue.run(A, () => new Promise<void>((r) => (free = r)));
  while (typeof free !== "function") await new Promise((r) => setTimeout(r, 1));
  const run = (id: string, input: Record<string, unknown>) =>
    Promise.race([
      COMPAT_OPS.find((o) => o.id === id)!
        .run(ctx, input)
        .then(
          () => "ok",
          (e: unknown) => (e instanceof CliFailure ? e.code : String(e)),
        ),
      new Promise<string>((r) => setTimeout(() => r("waited"), 300)),
    ]);
  assert.equal(await run("figma_cli_select_nodes", { nodeIds: ["1:2"], fileKey: A }), "BUSY");
  assert.equal(await run("figma_get_variables", {}), "BUSY", "the session file");
  free();
  await core;
});

void test("figma_navigate --no-wait checks the file of its url, not the session file", async () => {
  const { setRuntimeForTest, setSessionFile } = await import("../src/runtime.ts");
  const { COMPAT_OPS } = await import("../src/ops.ts");
  const context = {};
  const queue = new KeyedQueue();
  const ctx = {
    context,
    caller: "r21",
    noWait: true,
    tabs: { queue, list: () => [], run: () => Promise.reject(new Error("no tab")) },
  } as unknown as OpCtx;
  setRuntimeForTest(context, new Promise(() => undefined) as never);
  setSessionFile(context, "r21", urlOf(A));
  let free!: () => void;
  const core = queue.run(B, () => new Promise<void>((r) => (free = r)));
  while (typeof free !== "function") await new Promise((r) => setTimeout(r, 1));
  const got = await Promise.race([
    COMPAT_OPS.find((o) => o.id === "figma_navigate")!
      .run(ctx, { url: urlOf(B) })
      .then(
        () => "ok",
        (e: unknown) => (e instanceof CliFailure ? `${e.code} ${e.message}` : String(e)),
      ),
    new Promise<string>((r) => setTimeout(() => r("waited"), 300)),
  ]);
  free();
  await core;
  assert.match(got, new RegExp(`^BUSY .*${B}`));
});
