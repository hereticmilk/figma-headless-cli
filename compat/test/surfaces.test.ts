// The three surfaces list the same tools with the same input: HTTP (registry routes = the merged OpenAPI), CLI (light table OP_META, `figma-headless-cli call <id>`),
// MCP (bin/figma-headless-cli-mcp tools/list with FIGMA_TOOLSETS=all and an app client). CLI-only auth.login is the one
// operation that is not on HTTP and MCP (it opens a visible window; core OpDef daemon: false).
// Test isolation first (own state, test config): also for a direct node --test run.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { test } from "node:test";
import http from "node:http";
import { writeDaemonFile } from "../../src/daemon-file.ts";
import { loadConfig } from "../../src/config.ts";
import { testRoot } from "../../src/paths.ts";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { parse } from "yaml";
import { OP_META } from "../../src/optable.ts";
import { OPS } from "../../src/registry.ts";
import { pinnedTools, classOf } from "../src/classes.ts";
import { contractTools, mcpCallerName, mcpName, toCallResult } from "../src/mcp.ts";
import {
  buildCompatPart,
  COMPAT_SPEC,
  FULL_SPEC,
  GATE_INPUT_PROPS,
  OVERWRITE_PROP,
  RAW_INPUT_PROP,
  OVERWRITE_TOOLS_LIGHT,
  fullContract,
  loadCore,
} from "../src/openapi.ts";
import { APPS_CAPABILITIES } from "../src/upstream.ts";
import { gitIgnore } from "./gitcheck.ts";
import { TOKEN_BROWSER_TOOLS } from "../src/refusals.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
type Json = Record<string, unknown>;
const full = fullContract();
const specOps = Object.entries(full["paths"] as Record<string, Json>).map(([route, item]) => {
  const op = item["post"] as Json;
  return { id: String(op["operationId"]), route, cls: String(op["x-figma-headless-cli-class"]) };
});

void test("generation of the OpenAPI files runs, and its output equals the contract of the code", () => {
  // The YAML files are build output: the script must write them, and
  // they must parse back to the contract that the code and the other tests use.
  const r = spawnSync(process.execPath, [path.join(here, "..", "scripts", "gen-openapi.ts")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const core = loadCore();
  const part = buildCompatPart(core);
  assert.deepEqual(parse(fs.readFileSync(COMPAT_SPEC, "utf8")), JSON.parse(JSON.stringify(part)));
  assert.deepEqual(parse(fs.readFileSync(FULL_SPEC, "utf8")), full);
});

void test(
  "git ignores the generated OpenAPI files (build output; repo check)",
  { skip: gitIgnore(COMPAT_SPEC) === "no-repo" ? "no git work tree (source archive)" : false },
  () => {
    for (const f of [COMPAT_SPEC, FULL_SPEC])
      assert.equal(gitIgnore(f), "ignored", `${f} must be ignored by git (build output)`);
  },
);

void test("HTTP: the registry (daemon routes) and the merged OpenAPI list the same operations, routes and classes", () => {
  const key = (o: { id: string; route: string; cls: string }) => `${o.id} ${o.route} ${o.cls}`;
  assert.deepEqual(OPS.map(key).sort(), specOps.map(key).sort());
  assert.equal(specOps.length, OPS.length);
});

void test("CLI: the light table (figma-headless-cli help, figma-headless-cli call <id>) lists the same operations", () => {
  assert.deepEqual(OP_META.map((o) => o.id).sort(), OPS.map((o) => o.id).sort());
});

void test("bridge tools in the contract: same name and the same input schema as the pinned upstream (gate: + plan/confirm/label)", () => {
  const byId = new Map(contractTools(full).map((t) => [t.id, t]));
  for (const t of pinnedTools().tools) {
    const c = byId.get(t.name);
    assert.ok(c, t.name);
    assert.equal(c.name, t.name);
    const want = JSON.parse(JSON.stringify(t.inputSchema)) as Json;
    if (classOf(t) === "gate") want["properties"] = { ...(want["properties"] ?? {}), ...GATE_INPUT_PROPS };
    if (OVERWRITE_TOOLS_LIGHT.includes(t.name))
      want["properties"] = { ...(want["properties"] ?? {}), ...OVERWRITE_PROP };
    // Read tools also take raw (compact output by default).
    if (classOf(t) === "read") want["properties"] = { ...(want["properties"] ?? {}), ...RAW_INPUT_PROP };
    assert.deepEqual(c.inputSchema, want, t.name);
  }
});

void test("MCP names: one-to-one with operation ids, and valid tool names ([a-zA-Z0-9_-]{1,64})", () => {
  const names = OPS.map((o) => mcpName(o.id));
  assert.equal(new Set(names).size, names.length);
  for (const n of names) assert.match(n, /^[a-zA-Z0-9_-]{1,64}$/);
});

void test("MCP: tools/list of bin/figma-headless-cli-mcp = every daemon operation with the contract input schema", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(here, "..", "..", "bin", "figma-headless-cli-mcp")],
    env: { ...process.env, FIGMA_TOOLSETS: "all", FIGMA_HEADLESS_CLI_NO_DAEMON: "1" },
    stderr: "ignore",
  });
  const client = new Client({ name: "surfaces-test", version: "0" }, { capabilities: APPS_CAPABILITIES });
  await client.connect(transport);
  try {
    const instructions = client.getInstructions() ?? "";
    assert.match(instructions, /You can read work files unless the config blocks them/);
    assert.match(instructions, /For writes to work files, use core operations with --work-file/);
    const listed = (await client.listTools()).tools;
    // The daemon serves only implemented daemon operations (src/daemon.ts byRoute).
    // The full contract lists the enabled core operations.
    // The Token Browser tools are NOT_SUPPORTED and not offered.
    const daemonOps = OPS.filter((o) => o.daemon && o.implemented && !TOKEN_BROWSER_TOOLS.includes(o.id));
    assert.deepEqual(listed.map((t) => t.name).sort(), daemonOps.map((o) => mcpName(o.id)).sort());
    const contract = new Map(contractTools(full).map((t) => [t.name, t]));
    for (const t of listed) assert.deepEqual(t.inputSchema, contract.get(t.name)?.inputSchema, t.name);
  } finally {
    await client.close();
  }
});

void test("MCP: with FIGMA_TOOLSETS unset a client sees the core bridge tools and all figma-headless-cli operations, not the rest", async () => {
  const env = { ...process.env, FIGMA_HEADLESS_CLI_NO_DAEMON: "1" } as Record<string, string>;
  delete env["FIGMA_TOOLSETS"];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(here, "..", "..", "bin", "figma-headless-cli-mcp")],
    env,
    stderr: "ignore",
  });
  const client = new Client({ name: "surfaces-test", version: "0" });
  await client.connect(transport);
  try {
    const names = new Set((await client.listTools()).tools.map((t) => t.name));
    assert.ok(names.has("figma_get_status"));
    assert.ok(names.has("figma_enable_toolsets"));
    assert.ok(names.has("variables_list"));
    assert.ok(!names.has("figma_get_file_data"), "inspect toolset is off by default");
    assert.ok(!names.has("figma_browse_tokens"), "app tools only for app clients");
  } finally {
    await client.close();
  }
});

void test("MCP Apps: an app client sees the ui resource of the app tools in tools/list (_meta.ui.resourceUri)", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(here, "..", "..", "bin", "figma-headless-cli-mcp")],
    env: { ...process.env, FIGMA_TOOLSETS: "all", FIGMA_HEADLESS_CLI_NO_DAEMON: "1" },
    stderr: "ignore",
  });
  const client = new Client({ name: "apps-test", version: "0" }, { capabilities: APPS_CAPABILITIES });
  await client.connect(transport);
  try {
    const tools = (await client.listTools()).tools;
    const meta = (n: string) =>
      (tools.find((t) => t.name === n)?._meta as { ui?: { resourceUri?: string } } | undefined)?.ui?.resourceUri;
    assert.equal(meta("figma_browse_tokens"), undefined, "the Token Browser is not offered");
    assert.equal(meta("figma_audit_design_system"), "ui://figma-console/design-system-dashboard");
    assert.ok(client.getServerCapabilities()?.resources !== undefined, "the server declares resources");
  } finally {
    await client.close();
  }
});

void test("MCP: a gate confirm whose tool result is an error gives isError on the call result", () => {
  const t = contractTools(full).find((x) => x.name === "figma_delete_comment");
  assert.ok(t);
  const env = {
    ok: true,
    data: { step: "confirm", result: { isError: true, content: [{ type: "text", text: "gone" }] } },
  };
  const r = toCallResult(t, env);
  assert.equal(r["isError"], true);
  assert.deepEqual(r["structuredContent"], env.data);
  const ok = toCallResult(t, { ok: true, data: { step: "confirm", result: { content: [] } } });
  assert.equal(ok["isError"], undefined);
});

void test("MCP: each server process has its own caller name, also with the same FIGMA_HEADLESS_CLI_CALLER", () => {
  assert.notEqual(mcpCallerName("codex", 101), mcpCallerName("codex", 102));
  assert.equal(mcpCallerName("codex", 101), "codex@101");
  assert.equal(mcpCallerName(undefined, 7), "mcp@7");
  assert.equal(mcpCallerName("bad name!", 7), "mcp@7");
});

void test("MCP tells a connected caller to reconnect after the config changes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "figma-mcp-config-"));
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify({ home: "state" }));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(here, "..", "..", "bin", "figma-headless-cli-mcp")],
    env: { ...process.env, FIGMA_HEADLESS_CLI_CONFIG: file, FIGMA_HEADLESS_CLI_NO_DAEMON: "1" },
    stderr: "ignore",
  });
  const client = new Client({ name: "config-change-test", version: "0" }, { capabilities: APPS_CAPABILITIES });
  try {
    await client.connect(transport);
    fs.writeFileSync(file, JSON.stringify({ home: "state", versionSuffix: " (new)" }));
    const result = await client.callTool({ name: "file_info", arguments: {} });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /CONFIG_MISMATCH.*Reconnect/);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

void test("MCP: a running daemon of another protocol gives CONFIG_MISMATCH as a tool result, no operation is sent", async () => {
  const dir = fs.mkdtempSync(path.join(testRoot(), "mcp-protocol-"));
  const file = path.join(dir, "config.json");
  const home = path.join(dir, "state");
  const routes: string[] = [];
  const daemon = http.createServer((request, response) => {
    routes.push(request.url ?? "");
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ ok: true, data: {} }));
  });
  fs.writeFileSync(file, JSON.stringify({ home }));
  await new Promise<void>((ready) => daemon.listen(0, "127.0.0.1", ready));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(here, "..", "..", "bin", "figma-headless-cli-mcp")],
    env: {
      ...process.env,
      FIGMA_HEADLESS_CLI_CONFIG: file,
      FIGMA_HEADLESS_CLI_HOME: home,
      FIGMA_HEADLESS_CLI_NO_DAEMON: "0",
    },
    stderr: "ignore",
  });
  const client = new Client({ name: "protocol-test", version: "0" }, { capabilities: APPS_CAPABILITIES });
  try {
    const port = (daemon.address() as import("node:net").AddressInfo).port;
    await client.connect(transport);
    // The config hash of the MCP server: the daemon differs only in its protocol (absent = a daemon before 2).
    writeDaemonFile(
      {
        pid: process.pid,
        port,
        token: "test",
        startedAt: "",
        idleStopSec: 60,
        configHash: loadConfig({ ...process.env, FIGMA_HEADLESS_CLI_CONFIG: file, FIGMA_HEADLESS_CLI_HOME: home }).hash,
      },
      path.join(home, "daemon.json"),
    );
    const result = await client.callTool({ name: "file_info", arguments: {} });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /CONFIG_MISMATCH.*protocol/);
    // The operation is not sent. A mismatch costs one status request: only a daemon that answers can mismatch (step 3
    // a stale file takes the start path).
    assert.deepEqual(routes, ["/session/status"]);
  } finally {
    await client.close();
    daemon.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// parity the upstream schema of figma_import_tokens
// promises strategy "replace" (wipe and rewrite); figma-headless-cli refuses it without dryRun (assertImportTokensNoReplace).
// The tool description of the contract and of the MCP tool list states that limit; the input schema stays the upstream one.
void test("the contract states the replace limit of figma_import_tokens", () => {
  const op = (full["paths"] as Record<string, Record<string, Record<string, unknown>>>)["/tools/figma_import_tokens"]?.[
    "post"
  ];
  assert.ok(op);
  assert.match(String(op["description"]), /figma-headless-cli: strategy "replace" runs only with dryRun: true/);
});
