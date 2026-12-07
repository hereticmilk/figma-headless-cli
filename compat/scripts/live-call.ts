// Runs bridge tools in-process (no daemon) on the parity profile: opens a session like the daemon does, then calls
// each tool of a JSON plan through runBridgeTool and prints one JSON line per call (name, ok, ms, a text preview).
// Usage: FIGMA_HEADLESS_CLI_HOME=<cache>/figma-headless-cli/profile-parity node compat/scripts/live-call.ts <plan.json> [--out <file.jsonl>]
//   plan.json: [{"tool": "figma_navigate", "args": {"url": "..."}}, ...]
// Side effects: starts headless Chrome on the profile (stop the daemon first: one run per profile) and the upstream
//   child on port FIGMA_HEADLESS_CLI_COMPAT_PORT (default 9461); write tools change the named test file (core policy applies).
import fs from "node:fs";
import { openSession } from "../../src/browser.ts";
import { CliFailure } from "../../src/errors.ts";
import type { OpCtx } from "../../src/ops.ts";
import { profileDir } from "../../src/paths.ts";
import { Tabs } from "../../src/tabs.ts";
import { runBridgeTool } from "../src/ops.ts";
import { getRuntime } from "../src/runtime.ts";

const planFile = process.argv[2];
if (planFile === undefined) throw new Error("usage: live-call.ts <plan.json> [--out file.jsonl]");
const outIdx = process.argv.indexOf("--out");
const outFile = outIdx > 0 ? process.argv[outIdx + 1] : undefined;
const plan = JSON.parse(fs.readFileSync(planFile, "utf8")) as { tool: string; args?: Record<string, unknown> }[];
const session = await openSession({ profile: profileDir(), headless: true });
const tabs = new Tabs(session.context);
const ctx: OpCtx = {
  tabs,
  context: session.context,
  status: () => ({}),
  stop: () => undefined,
  foreignNavigation: () => session.foreignNavigation(),
};
try {
  for (const step of plan) {
    const t0 = Date.now();
    let line: Record<string, unknown>;
    try {
      const r = await runBridgeTool(ctx, step.tool, step.args ?? {});
      const data = r.data as Record<string, unknown>;
      const text = JSON.stringify(data["content"] ?? data).slice(0, 1500);
      line = { tool: step.tool, ok: true, isError: data["isError"] === true, ms: Date.now() - t0, preview: text };
    } catch (e) {
      line = {
        tool: step.tool,
        ok: false,
        ms: Date.now() - t0,
        error: e instanceof CliFailure ? { code: e.code, message: e.message } : String(e),
      };
    }
    const rt = await getRuntime(ctx).catch(() => undefined);
    line["commands"] = rt ? [...rt.bridges.values()].flatMap((b) => b.log.splice(0)) : [];
    console.log(JSON.stringify(line));
    if (outFile !== undefined) fs.appendFileSync(outFile, `${JSON.stringify(line)}\n`);
  }
} finally {
  const rt = await getRuntime(ctx).catch(() => undefined);
  await rt?.close();
  await session.close();
}
