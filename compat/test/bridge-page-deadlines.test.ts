// The bridge sets a time limit for each call into a UI page or a host page, and a
// limit for the wait of a call for its page work. Fakes, no browser.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { KeyedQueue } from "../../src/tabs.ts";
import * as tabsMod from "../../src/tabs.ts";
import type { OpCtx } from "../../src/ops.ts";

const fs = tabsMod as unknown as { failStopped(): string | undefined; resetFailStopForTest(): void };

async function rtWith() {
  const { BridgeRuntime } = await import("../src/runtime.ts");
  const queue = new KeyedQueue();
  const ctx = {
    context: {},
    tabs: {
      queue,
      list: () => [],
      run: (_u: string, _t: number, fn: (t: unknown) => Promise<unknown>) =>
        fn({ page: {} }).then((value) => ({ value })),
    },
  } as unknown as OpCtx;
  const rt = new BridgeRuntime(ctx, { client: {}, pid: 1, close: () => Promise.resolve() } as never, 9461);
  return { rt, ctx };
}

void test("a UI page that does not answer is closed within the page call limit; the next attach opens a new one", async () => {
  const { rt } = await rtWith();
  (rt as unknown as { pageCallMs: number }).pageCallMs = 50;
  let closed = false;
  const ui = {
    isClosed: () => closed,
    evaluate: () => new Promise(() => undefined),
    close: () => ((closed = true), Promise.resolve()),
  };
  const b = {
    key: "FILEAAAAAA",
    url: "https://www.figma.com/design/FILEAAAAAA/",
    ui,
    hostPage: undefined,
    busy: 0,
    wakePending: false,
    log: [],
  };
  const t0 = Date.now();
  await rt.toUi(b as never, [{ type: "SELECTION_CHANGE", data: {} }]).catch(() => undefined);
  assert.ok(Date.now() - t0 < 1000, `${Date.now() - t0} ms`);
  assert.equal(closed, true);
  assert.equal(b.ui, undefined);
});

void test("a call waits for its page work at most its limit; page work that does not end stops the daemon", async () => {
  fs.resetFailStopForTest();
  const { rt, ctx } = await rtWith();
  (rt as unknown as { drainMs: number }).drainMs = 50;
  const { withCallForTest } = await import("../src/ops.ts");
  const t0 = Date.now();
  await withCallForTest(ctx, rt, ["FILEAAAAAA"], () => {
    void rt.inTab("https://www.figma.com/design/FILEAAAAAA/", () => new Promise(() => undefined));
    return Promise.resolve();
  });
  assert.ok(Date.now() - t0 < 1000, `${Date.now() - t0} ms`);
  assert.ok(fs.failStopped() !== undefined);
  fs.resetFailStopForTest();
});

// ReloadUi waited for the close of the old UI page without a limit, so the
// attach entry of the file never settled and the next calls waited. The close has the page call limit; a page that does
// not close stops the daemon.
void test("a UI reload whose old page does not close settles within the limit and stops the daemon", async () => {
  fs.resetFailStopForTest();
  const { rt } = await rtWith();
  (rt as unknown as { pageCallMs: number }).pageCallMs = 50;
  const old = { isClosed: () => false, close: () => new Promise<void>(() => undefined) };
  const b = {
    key: "FILEAAAAAA",
    url: "https://www.figma.com/design/FILEAAAAAA/",
    ui: { isClosed: () => false },
    hostPage: undefined,
    busy: 0,
    wakePending: false,
    log: [],
  };
  const r = rt as unknown as { reloadUi(b: unknown, old: unknown): void; attaching: Map<string, Promise<unknown>> };
  r.reloadUi(b, old);
  const p = r.attaching.get("FILEAAAAAA");
  assert.ok(p !== undefined);
  const t0 = Date.now();
  const settled = await Promise.race([
    p.then(
      () => "resolved",
      () => "rejected",
    ),
    new Promise((res) => setTimeout(() => res("pending"), 2000)),
  ]);
  assert.notEqual(settled, "pending", `${Date.now() - t0} ms`);
  assert.ok(fs.failStopped() !== undefined);
  fs.resetFailStopForTest();
});

// the wake that the host page starts (exposeBinding) ran with `void`: its rejection was unhandled and Node.js stopped
// the daemon although the UI page had closed and the next call would open it again.
void test("a failed background wake is handled, not an unhandled rejection", async () => {
  const { rt } = await rtWith();
  let binding: (() => void) | undefined;
  const page = {
    isClosed: () => false,
    exposeBinding: (_n: string, fn: () => void) => ((binding = fn), Promise.resolve()),
    evaluate: () => Promise.reject(new Error("fake page")),
  };
  const b = {
    key: "FILEAAAAAA",
    url: "https://www.figma.com/design/FILEAAAAAA/",
    hostPage: undefined,
    busy: 0,
    wakePending: false,
    log: [],
  };
  const r = rt as unknown as {
    bridges: Map<string, unknown>;
    wake: (b: unknown) => Promise<void>;
    ensureHost: (b: unknown, tab: unknown) => Promise<void>;
  };
  r.bridges.set("FILEAAAAAA", b);
  r.wake = () => Promise.reject(new Error("PLUGIN_API_UNAVAILABLE: the UI page did not answer"));
  await r.ensureHost(b, { key: "FILEAAAAAA", page, frames: {}, rest: {}, info: {} }).catch(() => undefined);
  assert.ok(binding !== undefined);
  const unhandled: unknown[] = [];
  const on = (e: unknown) => unhandled.push(e);
  process.on("unhandledRejection", on);
  try {
    binding();
    await new Promise((res) => setTimeout(res, 50));
  } finally {
    process.off("unhandledRejection", on);
  }
  assert.deepEqual(unhandled, []);
});

// The setup of a new UI page (exposeBinding, setContent) had no limit
// (Playwright waits without a timeout), so a hung Chrome held the shared bridge queue. The setup has three page call
// limits; then the page is closed with the limit and the attach fails.
void test("a UI page setup that hangs ends within its limit and closes the page", async () => {
  fs.resetFailStopForTest();
  const { BridgeRuntime } = await import("../src/runtime.ts");
  let closed = false;
  const page = {
    isClosed: () => closed,
    route: () => Promise.resolve(),
    routeWebSocket: () => Promise.resolve(),
    exposeBinding: () => new Promise(() => undefined),
    setContent: () => Promise.resolve(),
    close: () => ((closed = true), Promise.resolve()),
  };
  const ctx = {
    context: { newPage: () => Promise.resolve(page) },
    tabs: { queue: new KeyedQueue(), list: () => [] },
  } as unknown as OpCtx;
  const rt = new BridgeRuntime(ctx, { client: {}, pid: 1, close: () => Promise.resolve() } as never, 9461);
  (rt as unknown as { pageCallMs: number }).pageCallMs = 30;
  const b = {
    key: "FILEAAAAAA",
    url: "https://www.figma.com/design/FILEAAAAAA/",
    busy: 0,
    wakePending: false,
    log: [],
  };
  const t0 = Date.now();
  await assert.rejects((rt as unknown as { openUi: (b: unknown) => Promise<void> }).openUi(b));
  assert.ok(Date.now() - t0 < 1000, `${Date.now() - t0} ms`);
  assert.equal(closed, true);
  fs.resetFailStopForTest();
});

// Page work of one call for two files went through one chain, so
// figma_execute_across_files ran the files one after the other while the upstream waited for each in parallel; the
// second file timed out in the upstream although its write ran. Page work of a call is serial per file, parallel across
// files.
void test("page work of one call runs in parallel for two files, in order for one file", async () => {
  const { rt, ctx } = await rtWith();
  const { withCallForTest } = await import("../src/ops.ts");
  const order: string[] = [];
  const work = (name: string) => () =>
    new Promise<void>((r) => {
      order.push(`${name} start`);
      setTimeout(() => (order.push(`${name} end`), r()), 30);
    });
  await withCallForTest(ctx, rt, ["FILEAAAAAA", "FILEBBBBBB"], async () => {
    await Promise.all([
      rt.inTab("https://www.figma.com/design/FILEAAAAAA/", work("A1")),
      rt.inTab("https://www.figma.com/design/FILEAAAAAA/", work("A2")),
      rt.inTab("https://www.figma.com/design/FILEBBBBBB/", work("B1")),
    ]);
  });
  assert.ok(order.indexOf("B1 start") < order.indexOf("A1 end"), order.join(", "));
  assert.ok(order.indexOf("A2 start") > order.indexOf("A1 end"), order.join(", "));
});

// The host install of a Figma tab waited for exposeBinding without a
// limit (Playwright has none), so a hung Chrome held the file queue and the shared bridge queue. The binding has three
// page call limits; on a timeout the tab closes and the call fails.
void test("a hung exposeBinding of the host install ends within its limit and closes the tab", async () => {
  fs.resetFailStopForTest();
  const { rt } = await rtWith();
  (rt as unknown as { pageCallMs: number }).pageCallMs = 30;
  let closed = false;
  const page = {
    isClosed: () => closed,
    exposeBinding: () => new Promise(() => undefined),
    close: () => ((closed = true), Promise.resolve()),
  };
  const tab = { key: "FILEAAAAAA", page, frames: {}, rest: {}, info: {} };
  const b = {
    key: "FILEAAAAAA",
    url: "https://www.figma.com/design/FILEAAAAAA/",
    busy: 0,
    wakePending: false,
    log: [],
  };
  const t0 = Date.now();
  await assert.rejects((rt as unknown as { ensureHost: (b: unknown, t: unknown) => Promise<void> }).ensureHost(b, tab));
  assert.ok(Date.now() - t0 < 1000, `${Date.now() - t0} ms`);
  assert.equal(closed, true);
  // a binding that Chrome does not install blocks the browser context: the daemon stops.
  assert.ok(fs.failStopped() !== undefined);
  fs.resetFailStopForTest();
});
