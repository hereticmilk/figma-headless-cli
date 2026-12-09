// Calls tools through the MCP server (bin/figma-headless-cli-mcp) as an MCP client would; prints one JSON line per call.
// Usage: FIGMA_HEADLESS_CLI_HOME=<cache>/figma-headless-cli/profile-parity node compat/scripts/mcp-call.ts <plan.json>
//   plan.json: [{"tool": "figma_navigate", "args": {...}}, ...] (MCP names: variables_list = variables.list)
// Side effects: the MCP server starts the daemon on demand; write tools change the named test file.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { toolCallTimeoutMs } from "../../src/client.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const plan = JSON.parse(fs.readFileSync(process.argv[2] ?? "", "utf8")) as {
  tool: string;
  args?: Record<string, unknown>;
}[];
const client = new Client({ name: "mcp-call", version: "0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [path.join(here, "..", "..", "bin", "figma-headless-cli-mcp")],
    env: { ...process.env, FIGMA_TOOLSETS: "all", FIGMA_HEADLESS_CLI_CALLER: "mcp-call" },
    stderr: "inherit",
  }),
);
try {
  for (const s of plan) {
    const t0 = Date.now();
    const r = await client.callTool(
      { name: s.tool, arguments: s.args ?? {} },
      { timeout: toolCallTimeoutMs(s.tool, s.args ?? {}, 900_000) },
    );
    console.log(
      JSON.stringify({
        tool: s.tool,
        isError: r.isError === true,
        ms: Date.now() - t0,
        preview: JSON.stringify(r.content).slice(0, 300),
      }),
    );
  }
} finally {
  await client.close();
}
