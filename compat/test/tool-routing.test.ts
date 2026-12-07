// Test isolation first (own state, test config): also for a direct node --test run.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import type { OpCtx } from "../../src/ops.ts";
import { toolHome } from "../../src/paths.ts";
import { classOf, pinnedTools } from "../src/classes.ts";
import { assertGateArgs, assertOutputPaths, bindTarget } from "../src/ops.ts";
import { BridgeRuntime, type FileBridge } from "../src/runtime.ts";
import type { Upstream } from "../src/upstream.ts";

const URL = "https://www.figma.com/design/PROVENKEY1/";

void test("the proven target replaces any client value of fileUrl / fileKey (also an empty string)", () => {
  assert.equal(bindTarget("figma_post_comment", { fileUrl: "" }, "PROVENKEY1", URL)["fileUrl"], URL);
  assert.equal(bindTarget("figma_set_layout", { fileKey: "" }, "PROVENKEY1", URL)["fileKey"], "PROVENKEY1");
});

void test("figma_preview_code_connect runs the repo's Code Connect CLI with the token: gate class", () => {
  const t = pinnedTools().tools.find((x) => x.name === "figma_preview_code_connect");
  assert.ok(t);
  assert.equal(classOf(t), "gate");
});

void test("ds tools need an explicit outDir (else the upstream writes into the analysed project)", () => {
  const cwd = path.join(toolHome(), "compat", "upstream");
  assert.throws(() => assertOutputPaths("figma_ds_analyze", { targets: ["/example/demo-app"] }, cwd), /outDir/);
  assertOutputPaths("figma_ds_analyze", { targets: ["x"], outDir: path.join(toolHome(), "o") }, cwd);
});

void test("after a replaced connection, a queued call does not send, and the relay refuses commands", async () => {
  const { KeyedQueue } = await import("../../src/tabs.ts");
  const ctx = {
    tabs: { run: () => Promise.reject(new Error("must not run")), queue: new KeyedQueue() },
    context: {},
  } as unknown as OpCtx;
  const rt = new BridgeRuntime(
    ctx,
    { client: {}, pid: 1, close: () => Promise.resolve() } as unknown as Upstream,
    9461,
  );
  const calls: unknown[] = [];
  const b = {
    key: "K1",
    url: "https://www.figma.com/design/K1/",
    ui: { isClosed: () => false, evaluate: (_f: unknown, a: unknown) => (calls.push(a), Promise.resolve()) },
    hostPage: undefined,
    busy: 0,
    wakePending: false,
    log: [],
  } as unknown as FileBridge;
  rt.onUpstreamClose(b, 1000, "Replaced by new connection", false);
  await rt.fromUi(b, { type: "GET_FILE_INFO", requestId: "r1" });
  assert.match(String((calls[0] as [string, string])[1]), /replaced/i);
  const { withCallForTest } = await import("../src/ops.ts");
  await assert.rejects(
    withCallForTest(ctx, rt, ["K1"], () => Promise.resolve(1)),
    /replaced/i,
  );
});

void test("Code Connect gates need dryRun: true already at the plan step", () => {
  assert.throws(() => assertGateArgs("figma_publish_code_connect", { plan: true }), /dry run/);
  assertGateArgs("figma_publish_code_connect", { plan: true, dryRun: true });
});
