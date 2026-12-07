// MCP App check: an app-capable MCP client (declares io.modelcontextprotocol/ui) against bin/figma-headless-cli-mcp and the
// daemon: tools/list _meta, resources/list, resources/read of the ui:// view, and a call of the app tool.
// Usage: FIGMA_HEADLESS_CLI_HOME=(state folder) node compat/scripts/mcp-app-check.ts (design url) (out.json)
// Side effects: the MCP server uses the running daemon (starts it if needed); figma_navigate opens the test file.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { APPS_CAPABILITIES } from "../src/upstream.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const [url, out] = process.argv.slice(2);
if (url === undefined || out === undefined) throw new Error("usage: mcp-app-check.ts <design url> <out.json>");
const client = new Client({ name: "mcp-app-check", version: "0" }, { capabilities: APPS_CAPABILITIES });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [path.join(here, "..", "..", "bin", "figma-headless-cli-mcp")],
    env: { ...process.env, FIGMA_HEADLESS_CLI_CALLER: "mcp-app-check" },
    stderr: "inherit",
  }),
);
try {
  const tools = (await client.listTools()).tools
    .filter((t) => t._meta !== undefined)
    .map((t) => ({ name: t.name, meta: t._meta }));
  const res = (await client.listResources()).resources.map((r) => ({ uri: r.uri, mimeType: r.mimeType }));
  const ui = await client.readResource({ uri: "ui://figma-console/design-system-dashboard" });
  const view = ui.contents.map((c) => ({
    uri: c.uri,
    mimeType: c.mimeType,
    bytes: "text" in c ? String(c.text).length : 0,
  }));
  await client.callTool({ name: "figma_navigate", arguments: { url } });
  const call = await client.callTool({ name: "figma_audit_design_system", arguments: { fileUrl: url } }); // the Token Browser is NOT_SUPPORTED
  const report = {
    tools,
    resources: res,
    uiRead: view,
    appCall: {
      isError: call.isError === true,
      meta: call._meta ?? null,
      content: JSON.stringify(call.content).slice(0, 400),
    },
  };
  fs.writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report).slice(0, 1500));
} finally {
  await client.close();
}
