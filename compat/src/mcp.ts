// MCP stdio server of figma-headless-cli: a thin client of the daemon HTTP API. The tool list comes from the merged contract
// the merged contract (fullContract(): all daemon operations, core and bridge-compatible); a call is one POST to the route of
// the operation, so the daemon enforces the classes (a client cannot skip them).
//
// Names: a bridge tool keeps its name (figma_get_variables). A core operation id has dots (variables.list); MCP
// clients such as Claude Code accept only [a-zA-Z0-9_-] in a tool name (Anthropic tool name pattern), so the MCP name
// is the id with "." replaced by "_" (variables_list). mcpName() / opIdOf() are the one mapping; test/surfaces.test.ts
// checks it is one-to-one.
// Toolsets: as the upstream (FCM toolsets.ts): FIGMA_TOOLSETS unset = core bridge tools + all figma-headless-cli operations;
// figma_enable_toolsets adds toolsets and sends tools/list_changed; FIGMA_TOOLSETS=all lists everything. The 5 MCP
// App tools are listed only to a client that declares the MCP Apps extension (FCM mcp-apps.ts:37-47).
import { localRefusal, TOKEN_BROWSER_NOT_SUPPORTED, TOKEN_BROWSER_TOOLS, TOKEN_BROWSER_URI } from "./refusals.ts";
import { expandCompact, isBlock, type Json as CJson } from "../../src/compact.ts";
import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { callDaemon, callTimeoutMs, runningDaemon } from "../../src/client.ts";
import { readDaemonFile, type DaemonInfo } from "../../src/daemon-file.ts";
import { assertConfigUnchanged, config } from "../../src/config.ts";
import { CliFailure } from "../../src/errors.ts";
import { errorEnvelope } from "../../src/output.ts";
import { fullContract } from "./openapi.ts";

type Json = Record<string, unknown>;

export interface ContractTool {
  id: string;
  name: string;
  route: string;
  cls: string;
  bridge: boolean;
  description: string;
  inputSchema: Json;
  annotations?: Json;
  meta?: Json;
}

export function mcpName(id: string): string {
  return id.replace(/\./g, "_");
}

/** Inlines local refs (#/components/schemas/X); MCP clients need a self-contained input schema. */
export function deref(schema: unknown, doc: Json, depth = 0): unknown {
  if (depth > 40) throw new Error("schema refs too deep");
  if (Array.isArray(schema)) return schema.map((s) => deref(s, doc, depth + 1));
  if (schema !== null && typeof schema === "object") {
    const o = schema as Json;
    const ref = o["$ref"];
    if (typeof ref === "string" && ref.startsWith("#/")) {
      let target: unknown = doc;
      for (const part of ref.slice(2).split("/")) target = (target as Json)[part];
      const rest: Json = { ...o };
      delete rest["$ref"];
      return { ...(deref(target, doc, depth + 1) as Json), ...(deref(rest, doc, depth + 1) as Json) };
    }
    const out: Json = {};
    for (const [k, v] of Object.entries(o)) out[k] = deref(v, doc, depth + 1);
    return out;
  }
  return schema;
}

/** Daemon operations of the merged contract (CLI-only and not implemented operations are left out). */
export function contractTools(doc: Json = fullContract()): ContractTool[] {
  const out: ContractTool[] = [];
  for (const [route, item] of Object.entries(doc["paths"] as Record<string, Json>)) {
    const op = item["post"] as Json;
    const id = String(op["operationId"]);
    if (id === "auth.login") continue; // CLI only: opens a visible window (core OpDef daemon: false)
    // A disabled operation has no daemon route: MCP does not list it.
    if (op["x-figma-headless-cli-implemented"] === false) continue;
    const body = (
      ((op["requestBody"] as Json | undefined)?.["content"] as Json | undefined)?.["application/json"] as
        Json | undefined
    )?.["schema"];
    const input = body !== undefined ? (deref(body, doc) as Json) : { type: "object", properties: {} };
    const t: ContractTool = {
      id,
      name: mcpName(id),
      route,
      cls: String(op["x-figma-headless-cli-class"]),
      bridge: Array.isArray(op["tags"]) && (op["tags"] as unknown[]).includes("bridge"),
      description: typeof op["description"] === "string" ? op["description"] : "",
      inputSchema: input,
    };
    const ann = op["x-mcp-annotations"];
    if (ann !== null && typeof ann === "object") t.annotations = ann as Json;
    const meta = op["x-mcp-meta"];
    if (meta !== null && typeof meta === "object") t.meta = meta as Json;
    out.push(t);
  }
  return out;
}

interface Toolsets {
  CORE_TOOLS: string[];
  APP_TOOLS: string[];
  APP_LAUNCHER_TOOLS: string[];
  toolsetOf(name: string): string | undefined;
  parseToolsetsEnv(v: string | undefined): "all" | Set<string>;
}

export async function loadToolsets(): Promise<Toolsets> {
  return await import("figma-console-mcp/dist/core/toolsets.js");
}

/**
 * ENABLE_MCP_APPS that decides the app tools: the value of the running daemon (its upstream child registers them;
 *), else the own environment (a daemon that this process starts inherits it). The daemon must
 * answer its status request with its token (a daemon file whose pid now belongs to another process).
 */
export async function daemonAppsEnv(
  probe: () => Promise<DaemonInfo | undefined> = () => runningDaemon(),
): Promise<string | undefined> {
  const d = await probe().catch(() => undefined);
  if (d !== undefined && typeof d.mcpApps === "string") return d.mcpApps;
  return process.env["ENABLE_MCP_APPS"];
}

/**
 * The same value from the daemon file and its process only, without a request (each status
 * request resets the idle timer of the daemon, so a background check every 5 s kept the daemon alive). For the
 * background check; a list uses daemonAppsEnv.
 */
export function daemonAppsEnvFromFile(): string | undefined {
  const d = readDaemonFile();
  if (d !== undefined && typeof d.mcpApps === "string" && typeof d.pid === "number") {
    try {
      process.kill(d.pid, 0);
      return d.mcpApps;
    } catch (e) {
      void e; // no such process
    }
  }
  return process.env["ENABLE_MCP_APPS"];
}

/**
 * Watches the ENABLE_MCP_APPS that decides the app tools: after a list, a
 * change of it (the daemon stopped, a new daemon with another value) sends one tools/list_changed.
 */
export function appsWatcher(
  read: () => Promise<string | undefined>,
  notify: () => void,
): { listed(v: string | undefined): void; tick(): Promise<void> } {
  let last: { v: string | undefined } | undefined;
  return {
    listed: (v) => {
      last = { v };
    },
    tick: async () => {
      if (last === undefined) return;
      const v = await read();
      if (last === undefined || v === last.v) return;
      last = undefined;
      notify();
    },
  };
}

/** The tools listed to a client: core operations always; bridge tools by toolset; app tools only to app clients. */
export function visible(
  tools: ContractTool[],
  ts: Toolsets,
  selection: "all" | Set<string>,
  appClient: boolean,
  appsEnv: string | undefined = process.env["ENABLE_MCP_APPS"],
): ContractTool[] {
  const apps = [...ts.APP_TOOLS, ...ts.APP_LAUNCHER_TOOLS];
  // ENABLE_MCP_APPS off: the upstream does not register its app tools (figma-console-mcp dist/local.js:3025-3044,
  // core/mcp-apps.js appsMode), so the list must not offer them. The values of appsMode "off".
  const appsOff = ["false", "0", "off", "no"].includes((appsEnv ?? "").trim().toLowerCase());
  return tools.filter((t) => {
    if (!t.bridge) return true;
    if (TOKEN_BROWSER_TOOLS.includes(t.id)) return false; // NOT_SUPPORTED: not offered
    if (apps.includes(t.id) && (!appClient || appsOff)) return false;
    if (selection === "all") return true;
    const set = ts.toolsetOf(t.id);
    return set === undefined || selection.has(set);
  });
}

/**
 * The compact data of a bridge read tool as an MCP CallToolResult:
 * the content blocks in their order; a value that is an image, audio, resource or resource_link block (also through a
 * dictionary reference) is that typed block again; every other value is a text block with its compact JSON; the
 * dictionary is one more text block {"dict": ...} with only the entries that the text blocks use. structuredContent is
 * the full (expanded) value, as the raw result had.
 */
export function compactBridgeResult(data: CJson, dict: Record<string, CJson> | undefined): Json {
  const d = (data !== null && typeof data === "object" && !Array.isArray(data) ? data : { result: data }) as Record<
    string,
    CJson
  >;
  const values: CJson[] = Array.isArray(d["results"]) ? d["results"] : [d["result"] ?? null];
  const deref = (v: CJson): CJson => {
    let x = v;
    for (let i = 0; i < 100 && typeof x === "string" && /^§[0-9]+$/.test(x); i++) {
      const next = dict?.[x];
      if (next === undefined) break;
      x = next;
    }
    return x;
  };
  // The dictionary entries that the text blocks use (also through other entries). A typed block is written expanded,
  // so its data is not written again in the dictionary block.
  const used: Record<string, CJson> = {};
  const mark = (v: CJson): void => {
    if (typeof v === "string") {
      const next = /^§[0-9]+$/.test(v) ? dict?.[v] : undefined;
      if (next !== undefined && !(v in used)) {
        used[v] = next;
        mark(next);
      }
    } else if (Array.isArray(v)) v.forEach(mark);
    else if (v !== null && typeof v === "object") Object.values(v).forEach(mark);
  };
  const content: Json[] = values.map((v) => {
    const x = deref(v);
    if (isBlock(x)) return expandCompact(x, dict) as Json;
    mark(v);
    return { type: "text", text: typeof v === "string" && !/^§[0-9]+$/.test(v) ? v : JSON.stringify(v) };
  });
  if (Object.keys(used).length > 0) {
    const kept = Object.fromEntries(
      Object.keys(dict ?? {})
        .filter((k) => k in used)
        .map((k) => [k, used[k] ?? null]),
    );
    content.push({ type: "text", text: JSON.stringify({ dict: kept }) });
  }
  const out: Json = { content };
  if (d["isError"] === true) out["isError"] = true;
  const sc = d["sameAsResult"] === true ? values[0] : d["structuredContent"];
  if (sc !== undefined && sc !== null) {
    const full = expandCompact(sc, dict);
    if (typeof full === "object" && !Array.isArray(full)) out["structuredContent"] = full;
  }
  if (d["_meta"] !== undefined) out["_meta"] = d["_meta"];
  return out;
}

/**
 * The body of the daemon call of an MCP tool. A tool with an MCP App view (_meta.ui: the result goes to the view, or the
 * view calls the tool) gets the raw result: the views of the upstream parse its JSON, and the compact form (rule R
 * references, rule D defaults) broke the dashboard view (MCP Inspector 2.15.0 check 2026-12-06).
 */
export function daemonArgs(t: ContractTool, args: Json): Json {
  const ui = (t.meta as { ui?: unknown } | undefined)?.ui;
  return ui !== undefined && t.cls === "read" ? { ...args, raw: true } : args;
}

/** An Ok or error envelope of the daemon as an MCP CallToolResult. */
export function toCallResult(t: ContractTool, env: Json): Json {
  if (env["ok"] === true && (env["meta"] as Json | undefined)?.["format"] === "compact") {
    const dict = env["dict"] as Record<string, CJson> | undefined;
    if (t.bridge) return compactBridgeResult(env["data"] as CJson, dict);
    // One shape for every compact core read: { data, dict? }.
    const body = { data: env["data"], ...(dict !== undefined ? { dict } : {}) };
    return { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body };
  }
  if (env["ok"] === true) {
    const data = env["data"];
    if (t.bridge && data !== null && typeof data === "object" && Array.isArray((data as Json)["content"]))
      return data as Json;
    // A gate confirm wraps the tool result in data.result; its error flag is the error flag of the call.
    const inner = data !== null && typeof data === "object" ? (data as Json)["result"] : undefined;
    const nestedError =
      inner !== null && typeof inner === "object" && (inner as Json)["isError"] === true ? { isError: true } : {};
    return {
      ...nestedError,
      content: [{ type: "text", text: JSON.stringify(data) }],
      ...(data !== null && typeof data === "object" && !Array.isArray(data) ? { structuredContent: data } : {}),
    };
  }
  // An upstream tool error (TOOL_ERROR): the upstream result as the upstream gives it, with isError.
  const err = env["error"] as Json | undefined;
  const details = err?.["details"] as Json | undefined;
  const up = details?.["result"] as Json | undefined;
  if (t.bridge && err?.["code"] === "TOOL_ERROR" && Array.isArray(up?.["content"])) {
    const gate = details?.["gate"] as Json | undefined;
    // A write or gate confirm that may have changed the file says so.
    const applied = details?.["mayHaveApplied"] === true;
    if (gate === undefined) {
      if (!applied) return { ...up, isError: true };
      return {
        ...up,
        isError: true,
        content: [
          ...(up["content"] as Json[]),
          {
            type: "text",
            text: JSON.stringify({
              mayHaveApplied: true,
              note: "The change may have applied: check the file before a retry.",
            }),
          },
        ],
        _meta: { ...(up["_meta"] ?? {}), "figma-headless-cli/mayHaveApplied": true },
      };
    }
    // A gate confirm keeps the shape of before: {...gate, result}.
    const full = { ...gate, result: up, ...(applied ? { mayHaveApplied: true } : {}) };
    return { isError: true, content: [{ type: "text", text: JSON.stringify(full) }], structuredContent: full };
  }
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ ok: false, command: env["command"], error: env["error"] }) }],
  };
}

export const INSTRUCTIONS = [
  "figma-headless-cli drives Figma in a headless browser (no Figma Desktop, no plugin). Bridge tools keep the names and inputs of figma-console-mcp.",
  "Start with figma_navigate { url } to open a file (it opens it headless and pins it). You can read work files unless the config blocks them.",
  "Bridge write tools use the scratch files, the released keys and the test folder of the user config. For writes to work files, use core operations with --work-file in the CLI or workFile: true in MCP, the expected file key and a batch label. The first write in each batch saves a version, and every write is journaled.",
  "Gate tools (comments, Code Connect publish, branch merge, library publish, accept updates, version restore): call once with plan: true, show the plan to the owner, then call again with confirm: <code>.",
  "Core operations use their ids with '_' (variables_list = variables.list); see the README of figma-headless-cli.",
  ...(config().mcpInstructions !== "" ? [config().mcpInstructions] : []),
].join("\n");

/** Caller name of one MCP server process: "<name>@<pid>" (the journal still shows the name). */
export function mcpCallerName(name: string | undefined, pid: number): string {
  const base = name !== undefined && /^[A-Za-z0-9._:-]{1,50}$/.test(name) ? name : "mcp";
  return `${base}@${pid}`;
}

function assertMcpConfigCurrent(): void {
  try {
    assertConfigUnchanged("mcp", config());
  } catch (error) {
    if (!(error instanceof CliFailure)) throw error;
    throw new CliFailure(
      error.code,
      `${error.message} Reconnect the MCP server to load the current config.`,
      error.details,
    );
  }
}

export async function serveMcp(): Promise<void> {
  // One caller name per MCP server process: the active file of figma_navigate is per caller. The process id is
  // always added, so two sessions with the same FIGMA_HEADLESS_CLI_CALLER (for example "codex") do not share it.
  process.env["FIGMA_HEADLESS_CLI_CALLER"] = mcpCallerName(process.env["FIGMA_HEADLESS_CLI_CALLER"], process.pid);
  const ts = await loadToolsets();
  const tools = contractTools();
  const byName = new Map(tools.map((t) => [t.name, t]));
  const enabled = new Set<string>();
  const selection = (): "all" | Set<string> => {
    const s = ts.parseToolsetsEnv(process.env["FIGMA_TOOLSETS"]);
    if (s === "all") return s;
    return new Set([...s, ...enabled]);
  };
  const server = new Server(
    { name: "figma-headless-cli", version: "0.2.0" },
    { capabilities: { tools: { listChanged: true }, resources: {} }, instructions: INSTRUCTIONS },
  );
  const appClient = (): boolean => {
    const caps = server.getClientCapabilities() as { extensions?: Json } | undefined;
    return caps?.extensions?.["io.modelcontextprotocol/ui"] !== undefined;
  };
  const apps = appsWatcher(
    () => Promise.resolve(daemonAppsEnvFromFile()),
    () => void server.sendToolListChanged(),
  );
  setInterval(() => void apps.tick(), 5000).unref();
  server.setRequestHandler("tools/list", async () => {
    const appsEnv = await daemonAppsEnv();
    apps.listed(appsEnv);
    return {
      tools: visible(tools, ts, selection(), appClient(), appsEnv).map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema as { type: "object" },
        ...(t.annotations !== undefined ? { annotations: t.annotations } : {}),
        ...(t.meta !== undefined ? { _meta: t.meta } : {}),
      })),
    };
  });
  server.setRequestHandler("tools/call", async (req) => {
    const t = byName.get(req.params.name);
    if (t === undefined)
      return { isError: true, content: [{ type: "text" as const, text: `Unknown tool ${req.params.name}.` }] };
    const args = req.params.arguments ?? {};
    // A tool that the bridge does not support: the answer without the daemon.
    const refusal = localRefusal(t.id, args);
    if (refusal !== undefined) return toCallResult(t, errorEnvelope(t.id, refusal) as unknown as Json) as never;
    let env: Json;
    try {
      assertMcpConfigCurrent();
      // No status probe before the call. A daemon with another config or protocol, or no daemon: a
      // tool result with the error code.
      const body = daemonArgs(t, args);
      env = (await callDaemon(t.route, body, callTimeoutMs(t.route, body, 15 * 60 * 1000))) as unknown as Json;
    } catch (error) {
      return toCallResult(t, errorEnvelope(t.id, error) as unknown as Json) as never;
    }
    if (t.id === "figma_enable_toolsets" && env["ok"] === true) {
      const want = args["toolsets"];
      if (Array.isArray(want)) for (const s of want) if (typeof s === "string") enabled.add(s);
      void server.sendToolListChanged();
    }
    return toCallResult(t, env) as never;
  });
  // Resources of the upstream (MCP App views ui://..., skill://...), through the daemon op figma_cli_resources.
  const resourceCall = async (body: Json): Promise<Json> => {
    assertMcpConfigCurrent();
    const env = (await callDaemon("/tools/figma_cli_resources", { ...body, raw: true }, 120_000)) as unknown as Json;
    if (env["ok"] !== true) throw new Error(`figma_cli_resources: ${JSON.stringify(env["error"])}`);
    return ((env["data"] as Json)["structuredContent"] as Json) ?? {};
  };
  // The Token Browser view is not served.
  server.setRequestHandler("resources/list", async () => {
    const r = await resourceCall({ action: "list" });
    const list = Array.isArray(r["resources"]) ? (r["resources"] as Json[]) : [];
    return { ...r, resources: list.filter((x) => x["uri"] !== TOKEN_BROWSER_URI) } as never;
  });
  server.setRequestHandler(
    "resources/templates/list",
    async () => (await resourceCall({ action: "templates" })) as never,
  );
  server.setRequestHandler("resources/read", async (req) => {
    if (req.params.uri === TOKEN_BROWSER_URI) throw new Error(`${TOKEN_BROWSER_URI}: ${TOKEN_BROWSER_NOT_SUPPORTED}`);
    return (await resourceCall({ action: "read", uri: req.params.uri })) as never;
  });
  await server.connect(new StdioServerTransport());
}
