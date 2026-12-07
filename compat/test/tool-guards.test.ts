// Test isolation first (own state, test config): also for a direct node --test run.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { config } from "../../src/config.ts";
import type { OpCtx } from "../../src/ops.ts";
import { toolHome } from "../../src/paths.ts";
import { assertGateArgs, assertOutputPaths, bindTarget } from "../src/ops.ts";
import { BridgeRuntime, readHold, type FileBridge } from "../src/runtime.ts";
import type { Upstream } from "../src/upstream.ts";

const URL = "https://www.figma.com/design/PROVENKEY1/";

void test("a write or gate call names its proven target to the upstream (fileKey or fileUrl of the schema)", () => {
  assert.deepEqual(bindTarget("figma_post_comment", { message: "m" }, "PROVENKEY1", URL), {
    message: "m",
    fileUrl: URL,
  });
  assert.deepEqual(bindTarget("figma_set_layout", { nodeId: "1:2" }, "PROVENKEY1", URL), {
    nodeId: "1:2",
    fileKey: "PROVENKEY1",
  });
  // An explicit target stays (it is the proven key: targetKeys took it from there).
  assert.deepEqual(bindTarget("figma_set_layout", { fileKey: "PROVENKEY1" }, "PROVENKEY1", URL), {
    fileKey: "PROVENKEY1",
  });
  // A tool with neither field: unchanged (its plugin commands are checked per tab by the relay).
  assert.deepEqual(bindTarget("figma_set_fills", { nodeId: "1:2" }, "PROVENKEY1", URL), { nodeId: "1:2" });
});

void test("Code Connect publish / unpublish run only as a dry run (targets come from repo files)", () => {
  assert.throws(() => assertGateArgs("figma_publish_code_connect", { confirm: "X" }), /GATE_REJECTED|dry run|owner/);
  assert.throws(() => assertGateArgs("figma_unpublish_code_connect", { plan: true, dryRun: false }), /dry run/);
  assertGateArgs("figma_publish_code_connect", { plan: true, dryRun: true }); // dryRun is required at the plan step
  // A comment confirm needs ownerWord without the Code Connect rules.
  assertGateArgs("figma_post_comment", { confirm: "X", ownerWord: "yes, post it" });
});

void test("local output paths only inside the output roots (config outputRoots, tool home)", () => {
  const cwd = path.join(toolHome(), "compat", "upstream");
  assert.throws(() => assertOutputPaths("figma_export_tokens", { outputPath: "/etc/x.css" }, cwd), /outside/);
  assert.throws(
    () =>
      assertOutputPaths("figma_ds_scaffold", { outDir: path.join(process.env["HOME"] ?? "/", "Desktop", "x") }, cwd),
    /outside/,
  );
  // Relative output paths are refused (the upstream resolves some against other folders).
  assert.throws(() => assertOutputPaths("figma_export_assets", { outputDir: "../../tmp/x" }, cwd), /absolute/);
  assertOutputPaths(
    "figma_export_tokens",
    { outputPath: path.join(toolHome(), "x", "t.css"), format: "css-vars" },
    cwd,
  );
  // An output root of the config (test config: "../.." = the package folder).
  assertOutputPaths(
    "figma_export_tokens",
    { outputPath: path.join(config().outputRoots[0] ?? "/nonexistent", "tmp-out", "t.css"), format: "css-vars" },
    cwd,
  );
  assertOutputPaths("figma_generate_code_connect", { repoRoot: "/etc", write: false }, cwd);
  assert.throws(
    () => assertOutputPaths("figma_generate_code_connect", { repoRoot: "/etc", write: true }, cwd),
    /outside/,
  );
});

void test("a WebSocket replaced by another local client marks the runtime as compromised; our own retired sockets do not", () => {
  const ctx = { tabs: {}, context: {} } as unknown as OpCtx;
  const rt = new BridgeRuntime(
    ctx,
    { client: {}, pid: 1, close: () => Promise.resolve() } as unknown as Upstream,
    9461,
  );
  const b = { key: "K1" } as unknown as FileBridge;
  rt.onUpstreamClose(b, 1000, "Replaced by new connection", true);
  assert.equal(rt.compromised, undefined);
  rt.onUpstreamClose(b, 1000, "Manual disconnect", false);
  assert.equal(rt.compromised, undefined);
  rt.onUpstreamClose(b, 1000, "Replaced by new connection", false);
  assert.match(String(rt.compromised), /replaced/i);
  assert.throws(() => rt.assertTrusted(), /INTERNAL|replaced/i);
});

void test("typed read commands run without the hold; script text keeps it", () => {
  assert.equal(readHold("EXECUTE_CODE"), true);
  assert.equal(readHold("GET_ANNOTATIONS"), false);
  assert.equal(readHold("LINT_DESIGN"), false);
  assert.equal(readHold("HOST_INSTALL"), false, "the load of the pinned code.js");
});

void test("batch label: one label per caller (one version per batch of a caller)", async () => {
  const { batchLabel } = await import("../src/ops.ts");
  assert.equal(batchLabel({ caller: "codex-task-7" } as unknown as OpCtx), "bridge writes by codex-task-7");
  assert.equal(batchLabel({} as unknown as OpCtx), "bridge writes by unknown");
  assert.equal(batchLabel({ caller: "a" } as unknown as OpCtx), batchLabel({ caller: "a" } as unknown as OpCtx));
});
