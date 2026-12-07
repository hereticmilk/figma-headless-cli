// Test isolation first (own state, test config): also for a direct node --test run.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import { KeyedQueue as TQueue } from "../../src/tabs.ts";
import path from "node:path";
import { test } from "node:test";
import type { OpCtx } from "../../src/ops.ts";
import { toolHome } from "../../src/paths.ts";
import { assertGateArgs, assertOutputPaths, withoutGateFields } from "../src/ops.ts";
import { BridgeRuntime } from "../src/runtime.ts";
import type { Upstream } from "../src/upstream.ts";

void test("a Code Connect confirm needs ownerWord (the owner's words from the chat)", () => {
  assert.throws(() => assertGateArgs("figma_preview_code_connect", { confirm: "X" }), /ownerWord/);
  assert.throws(() => assertGateArgs("figma_preview_code_connect", { confirm: "X", ownerWord: " " }), /ownerWord/);
  assert.throws(() => assertGateArgs("figma_publish_code_connect", { confirm: "X", dryRun: true }), /ownerWord/);
  assertGateArgs("figma_preview_code_connect", { confirm: "X", ownerWord: "yes, preview Button.figma.tsx" });
  assertGateArgs("figma_publish_code_connect", { confirm: "X", dryRun: true, ownerWord: "ok publish dry run" });
  assertGateArgs("figma_preview_code_connect", { plan: true });
  assert.throws(() => assertGateArgs("figma_publish_code_connect", { confirm: "X", ownerWord: "ok" }), /dry run/);
});

void test("figma_delete_comment takes only a numeric comment id (one URL path segment)", () => {
  assert.throws(() => assertGateArgs("figma_delete_comment", { plan: true, comment_id: "../../x" }), /comment_id/);
  assertGateArgs("figma_delete_comment", { plan: true, comment_id: "1234567" });
});

void test("output paths must be absolute; figma_export_tokens needs outputPath", () => {
  const cwd = path.join(toolHome(), "compat", "upstream");
  assert.throws(() => assertOutputPaths("figma_export_tokens", { outputPath: "tokens.css" }, cwd), /absolute/);
  assert.throws(
    () => assertOutputPaths("figma_export_tokens", { configPath: "/example/a/tokens.config.json" }, cwd),
    /outputPath/,
  );
  assertOutputPaths("figma_export_tokens", { outputPath: path.join(toolHome(), "t.css"), format: "css-vars" }, cwd);
});

void test("two attaches of one file share one open (one UI page)", async () => {
  let opens = 0;
  const ctx = {
    tabs: {
      queue: new TQueue(),
      run: async () => {
        opens++;
        await new Promise((r) => setTimeout(r, 20));
        throw new Error("stop");
      },
    },
    context: {},
  } as unknown as OpCtx;
  const rt = new BridgeRuntime(
    ctx,
    { client: {}, pid: 1, close: () => Promise.resolve() } as unknown as Upstream,
    9461,
  );
  const url = "https://www.figma.com/design/SAMEKEY001/";
  const r = await Promise.allSettled([rt.attach(url), rt.attach(url)]);
  assert.equal(opens, 1);
  assert.equal(r.filter((x) => x.status === "rejected").length, 2);
});

void test("a tool with its own label keeps it (figma_unpublish_code_connect)", () => {
  assert.equal(withoutGateFields("figma_unpublish_code_connect", { label: "React", plan: true })["label"], "React");
  assert.equal(withoutGateFields("figma_post_comment", { label: "journal", plan: true })["label"], undefined);
});

void test("an attach whose UI page the upstream did not list closes that page, and a retry checks again", async () => {
  const ctx = {
    tabs: {
      queue: new TQueue(),
      run: (_u: string, _t: number, fn: (tab: unknown) => Promise<unknown>) => fn({ page: {} }),
    },
    context: {},
  } as unknown as OpCtx;
  const rt = new BridgeRuntime(
    ctx,
    { client: {}, pid: 1, close: () => Promise.resolve() } as unknown as Upstream,
    9461,
  );
  let opens = 0;
  let checks = 0;
  const pages: { closed: boolean }[] = [];
  const r = rt as unknown as Record<string, unknown>;
  r["ensureHost"] = () => Promise.resolve();
  r["openUi"] = (b: { ui: unknown }) => {
    opens++;
    const p = { closed: false, isClosed: () => p.closed, close: () => ((p.closed = true), Promise.resolve()) };
    pages.push(p);
    b.ui = p;
    return Promise.resolve();
  };
  r["waitListed"] = () => {
    checks++;
    return checks === 1 ? Promise.reject(new Error("not listed")) : Promise.resolve();
  };
  const url = "https://www.figma.com/design/RETRYKEY01/";
  await assert.rejects(rt.attach(url), /not listed/);
  assert.equal(pages[0]?.closed, true);
  await rt.attach(url);
  assert.equal(opens, 2);
  assert.equal(checks, 2);
});

void test("an attach during a UI reload waits for it and opens no second UI page", async () => {
  const ctx = {
    tabs: {
      queue: new TQueue(),
      run: (_u: string, _t: number, fn: (tab: unknown) => Promise<unknown>) => fn({ page: {} }),
    },
    context: {},
  } as unknown as OpCtx;
  const rt = new BridgeRuntime(
    ctx,
    { client: {}, pid: 1, close: () => Promise.resolve() } as unknown as Upstream,
    9461,
  );
  let opens = 0;
  const r = rt as unknown as Record<string, unknown>;
  r["ensureHost"] = () => Promise.resolve();
  r["waitListed"] = () => Promise.resolve();
  const mkPage = () => {
    const p = { closed: false, isClosed: () => p.closed, close: () => ((p.closed = true), Promise.resolve()) };
    return p;
  };
  r["openUi"] = async (b: { ui: unknown }) => {
    opens++;
    await new Promise((res) => setTimeout(res, 20));
    b.ui = mkPage();
  };
  const url = "https://www.figma.com/design/RELOADKEY1/";
  await rt.attach(url);
  assert.equal(opens, 1);
  const b = rt.bridges.get("RELOADKEY1") as { ui: unknown };
  const old = b.ui as { closed: boolean };
  await rt.toUi(b as never, [{ __compat: "showUI", count: 2 }]);
  await rt.attach(url); // during the reload
  await new Promise((res) => setTimeout(res, 400)); // let any late reload run
  assert.equal(opens, 2, "one reload, no extra UI page");
  assert.equal(old.closed, true);
});

void test("the active file of figma_navigate is per caller", () => {
  const rt = new BridgeRuntime(
    { tabs: {}, context: {} } as unknown as OpCtx,
    { client: {}, pid: 1, close: () => Promise.resolve() } as unknown as Upstream,
    9461,
  );
  rt.setActiveKey("agent-a", "FILEAAAAAA");
  rt.setActiveKey("agent-b", "FILEBBBBBB");
  assert.equal(rt.activeKeyFor("agent-a"), "FILEAAAAAA");
  assert.equal(rt.activeKeyFor("agent-b"), "FILEBBBBBB");
  assert.equal(rt.activeKeyFor("agent-c"), undefined);
});

void test("a call without a file argument switches the shared upstream file to its own target first", async () => {
  const { callOnTarget } = await import("../src/ops.ts");
  const log: string[] = [];
  const rt = {
    bridges: new Map([
      ["FILEAAAAAA", { url: "https://www.figma.com/design/FILEAAAAAA/" }],
      ["FILEBBBBBB", { url: "https://www.figma.com/design/FILEBBBBBB/" }],
    ]),
    upstreamActive: "FILEBBBBBB" as string | undefined,
    announce: () => Promise.resolve([]), // the host state before the call (host-design-events.test.ts)
    callUpstream: (name: string, args: Record<string, unknown>) => {
      log.push(name === "figma_navigate" ? `navigate ${String(args["url"])}` : name);
      return Promise.resolve({});
    },
  };
  await callOnTarget(rt as never, "FILEAAAAAA", "figma_get_selection", {});
  assert.deepEqual(log, ["navigate https://www.figma.com/design/FILEAAAAAA/", "figma_get_selection"]);
  assert.equal(rt.upstreamActive, "FILEAAAAAA");
  log.length = 0;
  // The upstream may switch by itself (a new file registers): pin again also for the same target.
  await callOnTarget(rt as never, "FILEAAAAAA", "figma_rename_node", {});
  assert.deepEqual(log, ["navigate https://www.figma.com/design/FILEAAAAAA/", "figma_rename_node"]);
  log.length = 0;
  await callOnTarget(rt as never, "FILEBBBBBB", "figma_get_variables", { fileKey: "FILEBBBBBB" });
  assert.deepEqual(log, ["figma_get_variables"], "a call that names its file needs no switch");
});

void test("figma_call with a file in its inner arguments needs no switch and no attached file", async () => {
  const { callOnTarget } = await import("../src/ops.ts");
  const log: string[] = [];
  const rt = {
    bridges: new Map(),
    upstreamActive: undefined,
    announce: () => Promise.resolve([]),
    callUpstream: (name: string) => {
      log.push(name);
      return Promise.resolve({});
    },
  };
  const args = {
    tool: "figma_get_file_data",
    arguments: JSON.stringify({ fileUrl: "https://www.figma.com/design/XKEY000001/" }),
  };
  await callOnTarget(rt, "XKEY000001", "figma_call", args);
  assert.deepEqual(log, ["figma_call"]);
});

void test("a UI page whose setup fails is closed; a retry opens one new page", async () => {
  const pages: { closed: boolean }[] = [];
  let fail = true;
  const ctx = {
    context: {
      newPage: () => {
        const p = {
          closed: false,
          route: () => Promise.resolve(),
          routeWebSocket: () => Promise.resolve(),
          exposeBinding: () => Promise.resolve(),
          setContent: () => (fail ? Promise.reject(new Error("setContent failed")) : Promise.resolve()),
          isClosed: () => p.closed,
          close: () => ((p.closed = true), Promise.resolve()),
        };
        pages.push(p);
        return Promise.resolve(p);
      },
    },
  } as unknown as OpCtx;
  const rt = new BridgeRuntime(
    ctx,
    { client: {}, pid: 1, close: () => Promise.resolve() } as unknown as Upstream,
    9461,
  );
  const openUi = (rt as unknown as Record<string, (b: { ui: unknown }) => Promise<void>>)["openUi"];
  assert.ok(openUi);
  const b: { ui: unknown } = { ui: undefined };
  await assert.rejects(openUi.call(rt, b), /setContent failed/);
  assert.equal(pages[0]?.closed, true);
  assert.equal(b.ui, undefined);
  fail = false;
  await openUi.call(rt, b);
  assert.equal(pages.filter((p) => !p.closed).length, 1);
});

void test("the readiness wait gives each upstream call at most the time left of its 30 s", async () => {
  const timeouts: number[] = [];
  let calls = 0;
  const up = {
    client: {
      callTool: (_r: unknown, o: { timeout?: number; resetTimeoutOnProgress?: boolean }) => {
        timeouts.push(o.timeout ?? -1);
        calls++;
        return Promise.resolve({ content: [{ type: "text", text: calls > 1 ? "LISTEDKEY1" : "" }] });
      },
    },
    pid: 1,
    close: () => Promise.resolve(),
  } as unknown as Upstream;
  const rt = new BridgeRuntime({} as unknown as OpCtx, up, 9461);
  const waitListed = (rt as unknown as Record<string, (k: string) => Promise<void>>)["waitListed"];
  assert.ok(waitListed);
  await waitListed.call(rt, "LISTEDKEY1");
  assert.equal(timeouts.length, 2);
  for (const t of timeouts) assert.ok(t > 0 && t <= 30_000, `timeout ${t}`);
});

// parity figma_reconnect pinned to
// file A holds the active-file lock; the plugin reloads its UI (RELOAD_UI) and the new UI of the same file registers
// under that lock. The registration of the same file must not wait for the call that holds the lock for it.
void test("a UI reload during a call registers inside it; outside a call it waits for the running call", async () => {
  const ctx = {
    tabs: { queue: new TQueue(), run: () => Promise.reject(new Error("no tab")) },
    context: {},
  } as unknown as OpCtx;
  const rt = new BridgeRuntime(
    ctx,
    { client: {}, pid: 1, close: () => Promise.resolve() } as unknown as Upstream,
    9461,
  );
  const inCall = (rt as unknown as { inCallOrQueued: <T>(fn: () => Promise<T>) => Promise<T> }).inCallOrQueued.bind(rt);
  // Inside the call: at once (the tool checks the new UI before it returns).
  const inside = await rt.runCall(() =>
    Promise.race([
      inCall(() => Promise.resolve("registered")),
      new Promise((r) => setTimeout(() => r("timeout"), 200)),
    ]),
  );
  assert.equal(inside, "registered");
  // Outside: after the running call.
  const order: string[] = [];
  let release!: () => void;
  const running = rt.runCall(() => new Promise<void>((r) => (release = r)).then(() => void order.push("call")));
  const later = inCall(() => (order.push("registered"), Promise.resolve()));
  while (typeof release !== "function") await new Promise((r) => setTimeout(r, 1));
  release();
  await Promise.all([running, later]);
  assert.deepEqual(order, ["call", "registered"]);
});
