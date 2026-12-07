// The pinned tool list (upstream/tools-2.5.1.json) equals the live tools/list of the installed upstream 2.5.1.
// Starts the upstream child for a few seconds (isolated: src/upstream.ts) on port 9471-9480.
// Test isolation first (own state, test config): also for a direct node --test run.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { toolHome } from "../../src/paths.ts";
import { pinnedTools } from "../src/classes.ts";
import { normalizeToolList } from "../src/schema.ts";
import { listAllTools, startUpstream, UPSTREAM_CAPABILITIES, upstreamVersion } from "../src/upstream.ts";

void test("pinned tool list = live list of the pinned upstream (names, schemas, annotations, descriptions)", async () => {
  const stateDir = path.join(toolHome(), "compat-test", `live-${process.pid}`);
  fs.mkdirSync(stateDir, { recursive: true });
  const up = await startUpstream({
    env: process.env,
    port: 9471,
    stateDir,
    toolsets: "all",
    capabilities: UPSTREAM_CAPABILITIES,
  });
  try {
    const live = normalizeToolList(upstreamVersion(), await listAllTools(up));
    assert.deepEqual(live, pinnedTools());
  } finally {
    await up.close();
  }
});
