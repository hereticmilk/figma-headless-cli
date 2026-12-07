// Dumps the full tool list (name, description, inputSchema, annotations, _meta) of the pinned upstream
// figma-console-mcp to compat/upstream/tools-<version>/ (index.json and tools/<name>.json: one small file per tool). The upstream runs isolated (src/upstream.ts) with
// FIGMA_TOOLSETS=all and ENABLE_MCP_APPS=true (the owner's MCP entry sets ENABLE_MCP_APPS=true), and the client
// declares the MCP Apps extension, so the list is the full surface (an app-capable client sees all of it).
// Usage: node compat/scripts/dump-upstream-tools.ts [--check]
//   --check: compare with the saved files, exit 1 on a difference (no write).
// Side effects: starts one upstream child for a few seconds on port 9461-9470 (127.0.0.1); writes the JSON files
//   (and removes tool files that are no longer in the list).
import fs from "node:fs";
import path from "node:path";
import { toolHome } from "../../src/paths.ts";
import {
  APPS_CAPABILITIES,
  DEFAULT_COMPAT_PORT,
  listAllTools,
  startUpstream,
  upstreamVersion,
} from "../src/upstream.ts";
import { normalizeToolList } from "../src/schema.ts";
import { toolListDir, toolListFiles } from "../src/classes.ts";

const version = upstreamVersion();
const out = toolListDir(version);
const stateDir = path.join(toolHome(), "compat", "dump");
const up = await startUpstream({
  env: { ...process.env, ENABLE_MCP_APPS: "true" },
  port: DEFAULT_COMPAT_PORT,
  stateDir,
  toolsets: "all",
  capabilities: APPS_CAPABILITIES,
});
try {
  const tools = await listAllTools(up);
  const files = toolListFiles(normalizeToolList(version, tools));
  const read = (rel: string): string | null => {
    const p = path.join(out, rel);
    return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
  };
  const toolsDir = path.join(out, "tools");
  const extra = fs.existsSync(toolsDir)
    ? fs
        .readdirSync(toolsDir)
        .map((f) => path.join("tools", f))
        .filter((rel) => !files.has(rel))
    : [];
  if (process.argv.includes("--check")) {
    const diff = [...files].filter(([rel, text]) => read(rel) !== text).map(([rel]) => rel);
    if (diff.length > 0 || extra.length > 0) {
      console.error(`DIFFERENT: ${out}: ${[...diff, ...extra].join(", ")} (live tool list of ${version}).`);
      process.exitCode = 1;
    } else console.log(`EQUAL: ${tools.length} tools, ${version}.`);
  } else {
    fs.mkdirSync(toolsDir, { recursive: true });
    for (const [rel, text] of files) fs.writeFileSync(path.join(out, rel), text);
    for (const rel of extra) fs.rmSync(path.join(out, rel));
    console.log(`WROTE ${out}: ${tools.length} tools, ${version}.`);
  }
} finally {
  await up.close();
}
