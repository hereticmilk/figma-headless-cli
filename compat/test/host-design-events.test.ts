// The bridge answers
// figma_get_design_changes itself from a change buffer of each file in the daemon. Tests with fakes, no browser.
// Test isolation first (own state, test config): also for a direct node --test run.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { CliFailure } from "../../src/errors.ts";
import { KeyedQueue } from "../../src/tabs.ts";
import type { OpCtx } from "../../src/ops.ts";
import type { FileBridge } from "../src/runtime.ts";

const A = "FILEAAAAAA";
const B = "FILEBBBBBB";
const dc = (ids: string[], timestamp: number, style = false) => ({
  type: "DOCUMENT_CHANGE",
  data: {
    hasStyleChanges: style,
    hasNodeChanges: ids.length > 0,
    changedNodeIds: ids,
    changeCount: ids.length,
    timestamp,
  },
});

async function setup(session?: string) {
  const { BridgeRuntime, setRuntimeForTest, setSessionFile } = await import("../src/runtime.ts");
  const context = {};
  const queue = new KeyedQueue();
  const ctx = {
    context,
    caller: "p2",
    tabs: { queue, run: () => Promise.reject(new Error("no tab")), list: () => [] },
  } as unknown as OpCtx;
  const rt = new BridgeRuntime(ctx, { client: {}, pid: 1, close: () => Promise.resolve() } as never, 9461);
  const bridge = (key: string): FileBridge => ({
    key,
    url: `https://www.figma.com/design/${key}/`,
    ui: undefined,
    hostPage: undefined,
    busy: 0,
    wakePending: false,
    log: [],
  });
  const bridges = { [A]: bridge(A), [B]: bridge(B) };
  rt.attach = (url: string) => {
    const k = /design\/([^/]+)/.exec(url)?.[1] ?? "";
    const b = bridges[k as keyof typeof bridges];
    if (b === undefined) return Promise.reject(new Error(`no file ${k}`));
    rt.bridges.set(k, b);
    return Promise.resolve(b);
  };
  // The host of each file: its install id and the events of the next changes() call.
  const host: Record<string, { id: string; next: unknown[] }> = {
    [A]: { id: "i1", next: [] },
    [B]: { id: "j1", next: [] },
  };
  const reads: string[] = [];
  rt.readChanges = (b: FileBridge) => {
    reads.push(`${b.key} held=${queue.queued(b.key) > 0}`);
    const h = host[b.key] as { id: string; next: unknown[] };
    rt.captureMsgs(b, h.next.splice(0));
    return Promise.resolve(h.id);
  };
  const upstream: string[] = [];
  rt.callUpstream = (name: string) => (upstream.push(name), Promise.resolve({ content: [] }));
  if (session !== undefined) setSessionFile(context, "p2", `https://www.figma.com/design/${session}/`);
  setRuntimeForTest(context, rt);
  const { COMPAT_OPS } = await import("../src/ops.ts");
  const op = COMPAT_OPS.find((o) => o.id === "figma_get_design_changes");
  assert.ok(op);
  const call = async (args: Record<string, unknown>) => {
    const r = (await op.run(ctx, args)) as { data: { content: { text: string }[] } };
    return JSON.parse(r.data.content[0]?.text ?? "null") as {
      changes: { changedNodeIds: string[]; timestamp: number }[];
      summary: Record<string, unknown>;
      bufferCleared: boolean;
      baselineReset?: boolean;
      baselineResetAt?: number;
    };
  };
  return { rt, host, reads, upstream, call, bridges };
}

void test("the bridge answers figma_get_design_changes from its own buffer, in the shape of the upstream", async () => {
  const s = await setup(A);
  s.host[A]!.next.push(dc(["1:1"], 1000), dc(["1:2"], 2000, true), { type: "SELECTION_CHANGE", data: {} });
  const r = await s.call({});
  assert.deepEqual(s.upstream, [], "no upstream call");
  assert.deepEqual(s.reads, [`${A} held=true`], "the host read runs in the hold of the file queue");
  assert.deepEqual(
    r.changes.map((c) => c.changedNodeIds),
    [["1:1"], ["1:2"]],
  );
  assert.deepEqual(r.summary, {
    eventCount: 2,
    nodeChangeEvents: 2,
    styleChangeEvents: 1,
    uniqueNodesChanged: 2,
    oldestTimestamp: 1000,
    newestTimestamp: 2000,
  });
  assert.equal(r.bufferCleared, false);
  assert.equal(r.baselineReset, undefined, "the first install is the start of the buffer, no reset");
  // since and count as the upstream (timestamp >= since; the last count events).
  assert.deepEqual(
    (await s.call({ since: 2000 })).changes.map((c) => c.timestamp),
    [2000],
  );
  assert.deepEqual(
    (await s.call({ count: 1 })).changes.map((c) => c.timestamp),
    [2000],
  );
  const cleared = await s.call({ clear: true });
  assert.equal(cleared.bufferCleared, true);
  assert.equal(cleared.changes.length, 2);
  assert.equal((await s.call({})).changes.length, 0, "the buffer is empty after clear");
});

void test("a new install id of the host says baselineReset one time", async () => {
  const s = await setup(A);
  await s.call({});
  s.host[A]!.id = "i2"; // the tab was reloaded: a new host and a new baseline
  s.host[A]!.next.push(dc(["2:1"], 3000));
  const t0 = Date.now();
  const r = await s.call({});
  assert.equal(r.baselineReset, true);
  assert.ok(typeof r.baselineResetAt === "number" && r.baselineResetAt >= t0 - 1000);
  assert.deepEqual(
    r.changes.map((c) => c.changedNodeIds),
    [["2:1"]],
    "the changes since the reload are in the answer",
  );
  assert.equal((await s.call({})).baselineReset, undefined, "one time");
});

void test("a call without a file uses the file of the session; no session file is USAGE; fileKey selects the file", async () => {
  const none = await setup(undefined);
  await assert.rejects(none.call({}), (e: unknown) => e instanceof CliFailure && e.code === "USAGE");
  const s = await setup(B);
  s.host[A]!.next.push(dc(["1:1"], 1000));
  s.host[B]!.next.push(dc(["9:9"], 1000));
  assert.deepEqual(
    (await s.call({})).changes.map((c) => c.changedNodeIds),
    [["9:9"]],
  );
  assert.deepEqual(
    (await s.call({ fileKey: A })).changes.map((c) => c.changedNodeIds),
    [["1:1"]],
  );
  assert.deepEqual(s.upstream, []);
});

void test("DOCUMENT_CHANGE posted outside the read (after a write command) is in the buffer; the buffer keeps 200", async () => {
  const s = await setup(A);
  const b = await s.rt.attach(`https://www.figma.com/design/${A}/`);
  for (let i = 0; i < 205; i++) s.rt.captureMsgs(b, [dc([`5:${i}`], 10_000 + i)]);
  const r = await s.call({});
  assert.equal(r.changes.length, 200);
  assert.deepEqual(r.changes[0]?.changedNodeIds, ["5:5"]);
});

void test("each bridge call on a file asks the host for the selection and the page before the upstream call", async () => {
  const { callOnTarget } = await import("../src/ops.ts");
  const log: string[] = [];
  const rt = {
    bridges: new Map([[A, { url: `https://www.figma.com/design/${A}/` }]]),
    upstreamActive: undefined as string | undefined,
    announce: (k: string) => (log.push(`announce ${k}`), Promise.resolve()),
    callUpstream: (name: string) => (log.push(name), Promise.resolve({})),
  };
  await callOnTarget(rt as never, A, "figma_get_selection", {});
  assert.deepEqual(log, [`announce ${A}`, "figma_navigate", "figma_get_selection"]);
});

void test("a reload before the first poll is a baselineReset (the install id is kept at the host install)", async () => {
  const s = await setup(A);
  const b = await s.rt.attach(`https://www.figma.com/design/${A}/`);
  s.rt.noteInstall(b, "i0"); // the host was installed at the attach (figma_navigate)
  s.host[A]!.id = "i1"; // file.reload: a new host before the first figma_get_design_changes
  const r = await s.call({});
  assert.equal(r.baselineReset, true);
});

void test("a UI page that fails during the forward does not fail the read; a closed UI page is not waited for", async () => {
  const { BridgeRuntime, setRuntimeForTest, setSessionFile } = await import("../src/runtime.ts");
  const context = {};
  const page = {
    isClosed: () => false,
    waitForTimeout: () => Promise.resolve(),
    url: () => `https://www.figma.com/design/${A}/`,
    evaluate: (e: unknown) =>
      String(e).includes("__figmaCompatHost.changes()")
        ? Promise.resolve({ fileKey: A, evalMs: 1, result: { installId: "i1", msgs: [dc(["1:1"], 1000)] } })
        : Promise.resolve(true),
  };
  const queue = new KeyedQueue();
  const ctx = {
    context,
    caller: "p2u",
    tabs: {
      queue,
      list: () => [],
      run: (_u: string, _t: number, fn: (t: unknown) => Promise<unknown>) =>
        fn({ key: A, page, frames: { multiplayer: 0 } }).then((value) => ({ value })),
    },
  } as unknown as OpCtx;
  const rt = new BridgeRuntime(ctx, { client: {}, pid: 1, close: () => Promise.resolve() } as never, 9461);
  const ui = {
    isClosed: () => false,
    evaluate: () => Promise.reject(new Error("UI page crashed")),
    close: () => Promise.resolve(),
  };
  const b: FileBridge = {
    key: A,
    url: `https://www.figma.com/design/${A}/`,
    ui: ui as never,
    hostPage: page as never,
    busy: 0,
    wakePending: false,
    log: [],
  };
  rt.bridges.set(A, b);
  rt.attach = () => Promise.reject(new Error("attach reached"));
  setSessionFile(context, "p2u", `https://www.figma.com/design/${A}/`);
  setRuntimeForTest(context, rt);
  const { COMPAT_OPS } = await import("../src/ops.ts");
  const op = COMPAT_OPS.find((o) => o.id === "figma_get_design_changes");
  assert.ok(op);
  const r = (await op.run(ctx, {})) as { data: { content: { text: string }[] } };
  assert.equal((JSON.parse(r.data.content[0]?.text ?? "{}") as { changes: unknown[] }).changes.length, 1);
  b.ui = undefined; // the UI page is closed: no attach, the host answers
  await op.run(ctx, {});
});

void test("announce reaches the host also when the old host tab is closed (file.reload)", async () => {
  const s = await setup(A);
  const b = await s.rt.attach(`https://www.figma.com/design/${A}/`);
  b.hostPage = { isClosed: () => true } as never;
  const seen: string[] = [];
  (s.rt as unknown as { hostCallFull: (bb: FileBridge, code: string) => Promise<{ msgs: unknown[] }> }).hostCallFull = (
    bb,
    code,
  ) => (seen.push(`${bb.key} ${code.includes("announce") ? "announce" : "other"}`), Promise.resolve({ msgs: [] }));
  await s.rt.announce(A);
  assert.deepEqual(seen, [`${A} announce`]);
});

void test("figma_call of figma_get_design_changes reads the same buffer as the direct call", async () => {
  const s = await setup(A);
  const { COMPAT_OPS } = await import("../src/ops.ts");
  const fc = COMPAT_OPS.find((o) => o.id === "figma_call");
  assert.ok(fc);
  s.host[A]!.next.push(dc(["1:1"], 1000));
  const ctx = (s.rt as unknown as { ctx: OpCtx }).ctx;
  const viaCall = (await fc.run(ctx, { tool: "figma_get_design_changes", arguments: '{"clear":true}' })) as {
    data: { content: { text: string }[] };
  };
  assert.equal((JSON.parse(viaCall.data.content[0]?.text ?? "{}") as { changes: unknown[] }).changes.length, 1);
  assert.equal((await s.call({ clear: true })).changes.length, 0, "the event was read and cleared once");
  assert.deepEqual(s.upstream, []);
});

void test("arguments of a wrong type are USAGE before the buffer read; no event is cleared", async () => {
  const s = await setup(A);
  s.host[A]!.next.push(dc(["1:1"], 1000), dc(["1:2"], 2000));
  for (const bad of [{ since: "2026-12-06T00:00:00Z", clear: true }, { count: "1", clear: true }, { clear: "yes" }]) {
    await assert.rejects(
      s.call(bad),
      (e: unknown) => e instanceof CliFailure && e.code === "USAGE",
      JSON.stringify(bad),
    );
  }
  assert.equal((await s.call({})).changes.length, 2, "both events stay");
});

void test("figma_call of figma_get_design_changes needs arguments as a JSON object string", async () => {
  const s = await setup(A);
  s.host[A]!.next.push(dc(["1:1"], 1000), dc(["1:2"], 2000));
  const { COMPAT_OPS } = await import("../src/ops.ts");
  const fc = COMPAT_OPS.find((o) => o.id === "figma_call");
  assert.ok(fc);
  const ctx = (s.rt as unknown as { ctx: OpCtx }).ctx;
  for (const bad of [{ count: 1, clear: true }, "null", "[1]", "{bad"]) {
    await assert.rejects(
      fc.run(ctx, { tool: "figma_get_design_changes", arguments: bad }),
      (e: unknown) => e instanceof CliFailure && e.code === "USAGE",
      JSON.stringify(bad),
    );
  }
  assert.equal((await s.call({})).changes.length, 2, "both events stay");
});

void test("since and count must be finite numbers (an HTTP body 1e309 is Infinity)", async () => {
  const s = await setup(A);
  s.host[A]!.next.push(dc(["1:1"], 1000), dc(["1:2"], 2000));
  const parsed = JSON.parse('{"since":1e309,"clear":true}') as Record<string, unknown>;
  await assert.rejects(s.call(parsed), (e: unknown) => e instanceof CliFailure && e.code === "USAGE");
  await assert.rejects(
    s.call({ count: Number.NaN, clear: true }),
    (e: unknown) => e instanceof CliFailure && e.code === "USAGE",
  );
  assert.equal((await s.call({})).changes.length, 2, "both events stay");
});

void test("figma_call with empty arguments runs figma_get_design_changes without filters (as the upstream)", async () => {
  const { effectiveTool } = await import("../src/ops.ts");
  assert.deepEqual(effectiveTool("figma_call", { tool: "figma_get_design_changes", arguments: "  " }).args, {});
  const s = await setup(A);
  s.host[A]!.next.push(dc(["1:1"], 1000));
  const { COMPAT_OPS } = await import("../src/ops.ts");
  const fc = COMPAT_OPS.find((o) => o.id === "figma_call");
  assert.ok(fc);
  const ctx = (s.rt as unknown as { ctx: OpCtx }).ctx;
  const r = (await fc.run(ctx, { tool: "figma_get_design_changes", arguments: "" })) as {
    data: { content: { text: string }[] };
  };
  assert.equal((JSON.parse(r.data.content[0]?.text ?? "{}") as { changes: unknown[] }).changes.length, 1);
});

void test("a file argument that is not a string is USAGE (no fall back to the session file)", async () => {
  const s = await setup(A);
  s.host[A]!.next.push(dc(["1:1"], 1000));
  for (const bad of [
    { fileKey: [B], clear: true },
    { fileUrl: 7, clear: true },
  ])
    await assert.rejects(
      s.call(bad),
      (e: unknown) => e instanceof CliFailure && e.code === "USAGE",
      JSON.stringify(bad),
    );
  assert.equal((await s.call({})).changes.length, 1, "the session file keeps its event");
});

void test("the argument types are checked before the file is chosen (USAGE, not URL_REJECTED or BUSY)", async () => {
  const s = await setup(A);
  await assert.rejects(
    s.call({ fileUrl: ["https://www.figma.com/"], clear: true }),
    (e: unknown) => e instanceof CliFailure && e.code === "USAGE",
  );
});

void test("fileKeys and allFiles are USAGE for figma_get_design_changes (one file only)", async () => {
  const s = await setup(A);
  s.host[B]!.next.push(dc(["9:1"], 1000), dc(["9:2"], 2000));
  for (const bad of [
    { fileKey: A, fileKeys: [B], count: 1, clear: true },
    { allFiles: true, clear: true },
  ])
    await assert.rejects(
      s.call(bad),
      (e: unknown) => e instanceof CliFailure && e.code === "USAGE",
      JSON.stringify(bad),
    );
  assert.equal((await s.call({ fileKey: B })).changes.length, 2, "both events of B stay");
});

void test("fileKey and fileUrl of two files are USAGE; both buffers stay", async () => {
  const s = await setup(A);
  s.host[A]!.next.push(dc(["1:1"], 1000), dc(["1:2"], 2000));
  await assert.rejects(
    s.call({ fileKey: A, fileUrl: `https://www.figma.com/design/MAINKEY001/branch/${B}/`, count: 1, clear: true }),
    (e: unknown) => e instanceof CliFailure && e.code === "USAGE",
  );
  assert.equal((await s.call({ fileKey: A, fileUrl: `https://www.figma.com/design/${A}/` })).changes.length, 2);
});

void test("an empty second file field is not a second file", async () => {
  const s = await setup(A);
  s.host[A]!.next.push(dc(["1:1"], 1000));
  assert.equal((await s.call({ fileKey: A, fileUrl: "" })).changes.length, 1);
  assert.equal((await s.call({ fileKey: "", fileUrl: `https://www.figma.com/design/${A}/` })).changes.length, 1);
});

// The host posts SELECTION_CHANGE and PAGE_CHANGE at each bridge call without a compare, and
// upstream 2.5.1 makes the sender the active file on each of them (websocket-server.js:492-515). A keyless read of a
// caller could then read another file. toUi forwards these two events to a UI page only when their state differs from
// the last state sent to that UI page; a new UI page gets the first state.
void test("toUi forwards SELECTION_CHANGE and PAGE_CHANGE only on a real change for each UI page", async () => {
  const { BridgeRuntime } = await import("../src/runtime.ts");
  const rt = new BridgeRuntime(
    { tabs: {}, context: {} } as never,
    { client: {}, pid: 1, close: () => Promise.resolve() } as never,
    9462,
  );
  const sent: string[] = [];
  const mkUi = () => ({
    isClosed: () => false,
    evaluate: (_fn: unknown, m: { type: string }) => (sent.push(m.type), Promise.resolve()),
  });
  const b = { key: "FILEAAAAAA", url: "u", ui: mkUi(), hostPage: undefined, busy: 0, wakePending: false, log: [] };
  const sel = (ids: string[], t: number) => ({
    type: "SELECTION_CHANGE",
    data: { nodes: ids.map((id) => ({ id })), count: ids.length, page: "P1", timestamp: t },
  });
  const pg = (id: string, t: number) => ({ type: "PAGE_CHANGE", data: { pageId: id, pageName: id, timestamp: t } });
  await rt.toUi(b as never, [sel([], 1), pg("0:1", 1)]);
  assert.deepEqual(sent, ["SELECTION_CHANGE", "PAGE_CHANGE"], "first state");
  await rt.toUi(b as never, [sel([], 2), pg("0:1", 2)]);
  assert.deepEqual(sent, ["SELECTION_CHANGE", "PAGE_CHANGE"], "same state, other timestamps: nothing sent");
  await rt.toUi(b as never, [sel(["1:2"], 3), pg("0:1", 3)]);
  assert.deepEqual(sent.slice(2), ["SELECTION_CHANGE"], "a selection change only");
  await rt.toUi(b as never, [sel(["1:2"], 4), pg("0:9", 4)]);
  assert.deepEqual(sent.slice(3), ["PAGE_CHANGE"], "a page change only");
  // Other events pass as before.
  await rt.toUi(b as never, [{ type: "DOCUMENT_CHANGE", data: {} }]);
  assert.deepEqual(sent.slice(4), ["DOCUMENT_CHANGE"]);
  // A new UI page (reload or reopen) gets the state again.
  b.ui = mkUi();
  await rt.toUi(b as never, [sel(["1:2"], 5), pg("0:9", 5)]);
  assert.deepEqual(sent.slice(5), ["SELECTION_CHANGE", "PAGE_CHANGE"], "new UI page");
});

// a resize of a selected node changed the width in SELECTION_CHANGE, so the bridge sent
// it and the upstream switched its active file. Only the page and the ids of the selected nodes are a change.
void test("a resize of a selected node is not a selection change", async () => {
  const { BridgeRuntime } = await import("../src/runtime.ts");
  const rt = new BridgeRuntime(
    { tabs: {}, context: {} } as never,
    { client: {}, pid: 1, close: () => Promise.resolve() } as never,
    9463,
  );
  const sent: string[] = [];
  const ui = {
    isClosed: () => false,
    evaluate: (_f: unknown, m: { type: string }) => (sent.push(m.type), Promise.resolve()),
  };
  const b = { key: "FILEAAAAAA", url: "u", ui, hostPage: undefined, busy: 0, wakePending: false, log: [] };
  const sel = (w: number, name: string, page = "P1") => ({
    type: "SELECTION_CHANGE",
    data: { nodes: [{ id: "1:2", name, type: "FRAME", width: w, height: 10 }], count: 1, page, timestamp: w },
  });
  const pg = (name: string) => ({ type: "PAGE_CHANGE", data: { pageId: "0:1", pageName: name, timestamp: 1 } });
  await rt.toUi(b as never, [sel(10, "A"), pg("P1")]);
  await rt.toUi(b as never, [sel(20, "A"), pg("P1")]);
  assert.deepEqual(sent, ["SELECTION_CHANGE", "PAGE_CHANGE"], "a resize: nothing sent");
  // a rename by a collaborator made B the active file. Only the page id and the ids of
  // the selected nodes are a change; figma_get_status can show an old name (docs/operations.md, Known limitations).
  await rt.toUi(b as never, [sel(20, "B", "P1 renamed"), pg("P1 renamed")]);
  assert.deepEqual(sent, ["SELECTION_CHANGE", "PAGE_CHANGE"], "a rename: nothing sent");
});
