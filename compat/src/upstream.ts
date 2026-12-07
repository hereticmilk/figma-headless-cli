// Upstream figma-console-mcp (pinned in compat/package.json) as a child MCP server over stdio, isolated from the
// owner's Desktop Bridge:
//  - FIGMA_WS_PORT outside 9223-9232: the owner's Desktop Bridge plugin scans only 9223-9232
//    (figma-desktop-bridge/ui.html:1043-1044) and connects to every server it finds there, so a port in that range
//    would give the owner's Figma Desktop files to this server.
//  - TMPDIR in our state folder: the port advertisement files and the stale-instance cleanup of the upstream work in
//    os.tmpdir() (src/core/port-discovery.ts:54) and only in the port range of FIGMA_WS_PORT (port-discovery.ts:744).
//  - HOME in our state folder: at start the upstream copies its plugin files to ~/.figma-console-mcp/plugin
//    (src/local.ts:146-160).
//  - FIGMA_MCP_HTTP_PORT is removed (no HTTP transport); FIGMA_WS_HOST is 127.0.0.1.
import fs from "node:fs";
import path from "node:path";
import { toolHome } from "../../src/paths.ts";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

export const UPSTREAM_PACKAGE = "figma-console-mcp";
export const BRIDGE_PORT_FIRST = 9223;
export const BRIDGE_PORT_LAST = 9232;
/** The upstream tries FIGMA_WS_PORT and the next 9 ports (port-discovery.ts:48 PORT_RANGE_SIZE = 10). */
export const UPSTREAM_RANGE_SIZE = 10;
export const DEFAULT_COMPAT_PORT = 9461;
/** Client capabilities that make the upstream list its MCP App tools (src/core/mcp-apps.ts:20-21). */
export const APPS_CAPABILITIES = {
  extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } },
};

/**
 * Capabilities of the figma-headless-cli client to the upstream: the MCP App extension, and form elicitation. With forms the
 * upstream asks before its destructive steps (dev resource delete, SVG update of a used component, token import
 * replace; src/core/confirm.js): it returns resultType "input_required" and does nothing. figma-headless-cli never answers it, so
 * these steps do not run without a person. Without forms the upstream ran them at once.
 */
export const UPSTREAM_CAPABILITIES = { ...APPS_CAPABILITIES, elicitation: { form: {} } };

/** Throws unless port..port+9 is outside the Desktop Bridge scan range 9223-9232 and inside 1024-65535. */
export function assertSafePort(port: number): number {
  if (!Number.isInteger(port) || port < 1024 || port + UPSTREAM_RANGE_SIZE - 1 > 65535) {
    throw new Error(`COMPAT_PORT ${String(port)} is not a usable port.`);
  }
  const last = port + UPSTREAM_RANGE_SIZE - 1;
  if (port <= BRIDGE_PORT_LAST && last >= BRIDGE_PORT_FIRST) {
    throw new Error(
      `COMPAT_PORT ${port}-${last} overlaps 9223-9232, the scan range of the owner's Desktop Bridge plugin.`,
    );
  }
  return port;
}

const require = createRequire(import.meta.url);

/** Folder of the installed upstream package. */
export function upstreamRoot(): string {
  return path.dirname(require.resolve(`${UPSTREAM_PACKAGE}/package.json`));
}

export function upstreamVersion(): string {
  return (JSON.parse(fs.readFileSync(path.join(upstreamRoot(), "package.json"), "utf8")) as { version: string })
    .version;
}

/** Text of a plugin file of the upstream package (code.js, ui.html, manifest.json). */
export function pluginFile(name: "code.js" | "ui.html" | "manifest.json"): string {
  return fs.readFileSync(path.join(upstreamRoot(), "figma-desktop-bridge", name), "utf8");
}

/** Placeholder token for the upstream child in no-token mode: it builds its REST client, the shim never sends it. */
export const PLACEHOLDER_TOKEN = "figma-headless-cli-no-token-page-emulator";

/**
 * Environment variables passed from our process to the upstream (all others are dropped). FIGMA_ACCESS_TOKEN is not
 * in the list: UpstreamEnvInput.rest decides it (src/rest.ts mode; no-token must not reach the child).
 */
export const PASS_ENV = [
  "PATH",
  "LANG",
  "LC_ALL",
  "FIGMA_TOOLSETS",
  "ENABLE_MCP_APPS",
  "LOG_LEVEL",
  // The owner's allow list of local folders for figma_import_html file:// URLs; the upstream
  // keeps its own real-path check.
  "FIGMA_HTML_IMPORT_FILE_ROOTS",
] as const;

export interface UpstreamEnvInput {
  env: NodeJS.ProcessEnv;
  port: number;
  stateDir: string;
  /** Overrides FIGMA_TOOLSETS (the schema dump uses "all"). */
  toolsets?: string;
  /**
   * REST source of the child (src/rest.ts): `{ token }` passes the Figma token (mode auto with a token, or token);
   * `{ emulator }` (no token) sets the placeholder token and the address and secret of the page REST emulator
   * (compat/src/rest-emulator.ts) and loads the preload compat/src/rest-shim.ts. Absent: no token, no emulator.
   */
  rest?: { token: string } | { emulator: { url: string; secret: string; images: string } };
}

/** The preload of the child in no-token mode: the shim file next to this module (.ts in a checkout, .js in dist). */
export function shimFile(): string {
  const here = fileURLToPath(import.meta.url);
  return path.join(path.dirname(here), `rest-shim${path.extname(here)}`);
}

/** The state folder of the upstream child (compat/src/runtime.ts getRuntime); its HOME is <stateDir>/home. */
export function upstreamStateDir(): string {
  return path.join(toolHome(), "compat", "upstream");
}

/** The isolated environment of the upstream child. Creates <stateDir>/home and <stateDir>/tmp (mode 0700). */
export function upstreamEnv(i: UpstreamEnvInput): Record<string, string> {
  const port = assertSafePort(i.port);
  const home = path.join(i.stateDir, "home");
  const tmp = path.join(i.stateDir, "tmp");
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
  const out: Record<string, string> = {};
  for (const k of PASS_ENV) {
    const v = i.env[k];
    if (v !== undefined) out[k] = v;
  }
  out["HOME"] = home;
  // Windows: os.homedir() reads USERPROFILE (Node.js os.homedir docs), and the MCP stdio transport adds USERPROFILE of
  // the parent (@modelcontextprotocol/client dist/stdio.mjs getDefaultEnvironment, 2.4.0): the child gets its own home
  // (the upstream copies its plugin files into <homedir>/.figma-console-mcp).
  out["USERPROFILE"] = home;
  out["TMPDIR"] = tmp;
  // Windows: os.tmpdir() reads TEMP, then TMP, not TMPDIR (Node.js lib/os.js tmpdir): the port file of the upstream must
  // land in the folder that the daemon reads.
  out["TEMP"] = tmp;
  out["TMP"] = tmp;
  out["FIGMA_WS_PORT"] = String(port);
  out["FIGMA_WS_HOST"] = "127.0.0.1";
  if (i.toolsets !== undefined) out["FIGMA_TOOLSETS"] = i.toolsets;
  if (i.rest !== undefined && "token" in i.rest) out["FIGMA_ACCESS_TOKEN"] = i.rest.token;
  if (i.rest !== undefined && "emulator" in i.rest) {
    out["FIGMA_ACCESS_TOKEN"] = PLACEHOLDER_TOKEN;
    out["FIGMA_HEADLESS_CLI_REST_EMU_URL"] = i.rest.emulator.url;
    out["FIGMA_HEADLESS_CLI_REST_EMU_SECRET"] = i.rest.emulator.secret;
    out["FIGMA_HEADLESS_CLI_REST_EMU_IMAGES"] = i.rest.emulator.images;
  }
  return out;
}

export interface Upstream {
  client: Client;
  /** Pid of the upstream child process. */
  pid: number | null;
  close(): Promise<void>;
}

/** The port that the upstream child bound: its advertisement file <TMPDIR>/figma-console-mcp-<port>.json with our pid. */
export function findAdvertisedPort(tmpDir: string, pid: number): number | undefined {
  let names: string[];
  try {
    names = fs.readdirSync(tmpDir);
  } catch {
    return undefined;
  }
  for (const n of names) {
    const m = /^figma-console-mcp-(\d+)\.json$/.exec(n);
    if (m === null) continue;
    try {
      const d = JSON.parse(fs.readFileSync(path.join(tmpDir, n), "utf8")) as { pid?: number; port?: number };
      if (d.pid === pid && typeof d.port === "number") return d.port;
    } catch {
      // a file being written: try the next poll
    }
  }
  return undefined;
}

/** Starts the upstream server (node <pkg>/dist/local.js) and connects an MCP client to it. */
export async function startUpstream(
  i: UpstreamEnvInput & { stderr?: "ignore" | "inherit"; capabilities?: Record<string, unknown> },
): Promise<Upstream> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      ...(i.rest !== undefined && "emulator" in i.rest ? ["--import", pathToFileURL(shimFile()).href] : []),
      path.join(upstreamRoot(), "dist", "local.js"),
    ],
    env: upstreamEnv(i),
    cwd: i.stateDir,
    stderr: i.stderr ?? "ignore",
  });
  // The capabilities of the real MCP client go to the upstream: it lists the MCP App tools only to a client that
  // declares the extension io.modelcontextprotocol/ui (src/core/mcp-apps.ts:37-47 of the upstream).
  const client = new Client(
    { name: "figma-headless-cli-compat", version: "0.0.1" },
    i.capabilities !== undefined ? { capabilities: i.capabilities } : {},
  );
  await client.connect(transport);
  return {
    client,
    pid: transport.pid,
    close: async () => {
      await client.close().catch(() => undefined);
    },
  };
}

/** All tools that the upstream lists to this client (all pages of tools/list). */
export async function listAllTools(up: Upstream): Promise<import("./schema.ts").ToolDef[]> {
  const tools: import("./schema.ts").ToolDef[] = [];
  let cursor: string | undefined;
  do {
    const r = await up.client.listTools(cursor !== undefined ? { cursor } : {});
    tools.push(...(r.tools as import("./schema.ts").ToolDef[]));
    cursor = r.nextCursor;
  } while (cursor !== undefined);
  return tools;
}
