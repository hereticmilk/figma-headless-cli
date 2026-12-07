// COMPAT_OPS: one core OpDef per tool of figma-console-mcp 2.5.1 (route /tools/<name>, id = tool name), registered by
// src/registry.ts of the core (INTERFACES.md section 1). Input = the tool arguments of the upstream schema; gate tools
// also take the core gate fields plan / confirm (and label). Output (data) = the MCP CallToolResult of the upstream.
//
// Guarantees of the core:
//  (1) write and gate go through withWrite / runGate (deny list, test-folder rule) for every target file, also when the
//      tool names the file in its own fileKey argument;
//  (2) the expected file key is the tool's own fileKey / fileKeys / fileUrl argument, else the key pinned by the last
//      figma_navigate; withWrite compares it with figma.fileKey in the page before the write;
//  (3) gate tools use plan / confirm and runGate;
//  (4) read commands run in evalInTab read class with the membrane (src/host.ts, src/runtime.ts).
import { CliFailure } from "../../src/errors.ts";
import type { Input, OpCtx, OpDef, OpResult } from "../../src/ops.ts";
import { withWrite } from "../../src/ops.ts";
import crypto from "node:crypto";
import fs from "node:fs";
import fsPath from "node:path";
import { config } from "../../src/config.ts";
import { realPathLoose, toolHome } from "../../src/paths.ts";
import {
  assertAccessAllowed,
  assertNotWorkBranch,
  BLOCK_ALL_ACCESS_TO_WORK_FILES,
  DENY_KEYS,
  fetchMainKey,
} from "../../src/policy.ts";
import { runGate } from "../../src/ui-ops.ts";
import { assertNotFailStopped, failStop, fileKeyOf, withTimeout, type Tab } from "../../src/tabs.ts";
import { navigationUrl, parseFigmaFileUrl } from "../../src/url.ts";
import { classOf, DESTRUCTIVE_GATES, pinnedTools, type BridgeClass } from "./classes.ts";
import {
  COMMAND_TIMEOUT_SEC,
  getRuntime,
  restSourceNow,
  sessionFileUrl,
  knownFileUrl,
  OPEN_TIMEOUT_SEC,
  BridgeRuntime,
  type CallCtx,
  type ConsoleWatch,
  type FileBridge,
  type DocChange,
} from "./runtime.ts";
import type { ToolDef } from "./schema.ts";
import { CHANGELOG_TOOL, DIFF_TOOL, READ_TOOL, RESOURCES_TOOL, SELECT_TOOL } from "./own-tools.ts";
import { COMPACT_SCRIPT, outline, type CompactNode } from "./compact.ts";
import { compatMeta } from "./meta.ts";
import { TOKEN_BROWSER_NOT_SUPPORTED, TOKEN_BROWSER_TOOLS, TOKEN_BROWSER_URI } from "./refusals.ts";
import { readScript } from "../../src/ops.ts";
import { needsToken } from "../../src/rest.ts";
import { upstreamStateDir } from "./upstream.ts";
import { assertSupportedEditor, FIGJAM_SLIDES_NOT_SUPPORTED } from "../../src/figma.ts";
import { watchKeys, watchNeedsToken } from "./needs-token.ts";
export { markNeedsToken, newWatchRuntime, watchNeedsToken } from "./needs-token.ts";

/** Fields of the core gate flow; removed before the arguments go to the upstream. */
export const GATE_FIELDS = ["plan", "confirm", "label", "expectFileKey", "ownerWord"] as const;

export function fileUrlOf(key: string): string {
  return `https://www.figma.com/design/${key}/`;
}

/** Key of a file URL or a bare key. */
export function keyOfRef(ref: string): string {
  if (/^[A-Za-z0-9]{10,64}$/.test(ref)) return ref;
  return fileKeyOf(ref);
}

/**
 * Target file keys of a call (guarantee 2). fileKeys / allFiles (figma_execute_across_files), fileKey, fileUrl, else
 * the pinned key. Empty when nothing names a file.
 */
export function targetKeys(args: Input, pinned: string | undefined, attached: readonly string[]): string[] {
  if (args["allFiles"] === true) return [...attached];
  const many = args["fileKeys"];
  if (Array.isArray(many) && many.length > 0) return many.map((k) => keyOfRef(String(k)));
  for (const k of ["fileKey", "fileUrl"] as const) {
    const v = args[k];
    if (typeof v === "string" && v.length > 0) return [keyOfRef(v)];
  }
  return pinned !== undefined ? [pinned] : [];
}

/**
 * Label of the core write flow for bridge write tools. The core saves one version per (file, label) before the first
 * write: one label per caller (header X-Figma-Headless-Cli-Caller) = one version per batch of that
 * caller. A new batch: a new caller name (for example the task name).
 */
export function batchLabel(ctx: OpCtx): string {
  return `bridge writes by ${ctx.caller ?? "unknown"}`;
}

/**
 * Config blockWorkFiles : every target of a bridge tool, also a fileUrl or fileKey that a
 * REST tool reads without figma_navigate, must not name a work file or a branch of one. A key that is not a canonical
 * branch URL needs a REST proof of its main key (fail closed), the same rule as a navigation. No-op when the config
 * does not block work files.
 */
export async function assertTargetsReadable(
  args: Input,
  keys: readonly string[],
  resolve: (key: string) => Promise<string> = (k) => fetchMainKey(k),
  bridges: Iterable<Pick<FileBridge, "key" | "hostPage">> = [],
  block = BLOCK_ALL_ACCESS_TO_WORK_FILES,
): Promise<void> {
  if (!block) return;
  const all = new Set(keys);
  const proofTargets = new Set(keys);
  // a branch URL names its main key as a claim of the client: each (main, branch) pair needs a REST proof.
  const branchPairs = new Set<string>(); // "<main>|<branch>": every pair, also two pairs of one branch
  // The deny list also covers a nested value under a file-like name (defence in depth; no schema has one).
  const deep = (name: string, v: unknown, depth: number): void => {
    if (depth > 6) return;
    if (Array.isArray(v)) for (const x of v) deep(name, x, depth + 1);
    else if (v !== null && typeof v === "object")
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) deep(k, x, depth + 1);
    else if (typeof v === "string" && depth > 1 && /file(?:key|url)s?$/i.test(name)) {
      try {
        const r = fileRefOf(name, v.trim());
        all.add(r.key);
        if (r.mainKey !== undefined) all.add(r.mainKey);
      } catch {
        // not a file reference: nothing to deny
      }
    }
  };
  deep("", args, 0);
  // Every argument that names a file (the one table FILE_ARGS of the pinned schemas, top level).
  for (const r of fileRefs("", args)) {
    all.add(r.key);
    if (r.mainKey !== undefined) {
      all.add(r.mainKey);
      branchPairs.add(`${r.mainKey}|${r.key}`);
    } else proofTargets.add(r.key);
  }
  assertAccessAllowed([...all], DENY_KEYS, block);
  // A key that a navigation attached passed the same checks of the core (canonical branch URL or main-key proof), so
  // it needs no new REST proof. The deny list above still applies to it.
  const proven = new Set<string>();
  for (const bridge of bridges) {
    if (bridge.hostPage !== undefined && !bridge.hostPage.isClosed()) proven.add(bridge.key);
  }
  const branches = new Set([...branchPairs].map((p) => p.split("|")[1] as string));
  for (const k of proofTargets)
    if (!branches.has(k) && !proven.has(k)) await assertNotWorkBranch(k, undefined, resolve, block);
  // Each pair is checked, also for an attached branch: an open tab proves its branch only for its own main file
  // The proof is cached in src/policy.ts, so this needs no request after the first.
  for (const p of branchPairs) {
    const [main, branch] = p.split("|") as [string, string];
    await assertNotWorkBranch(main, branch, resolve, block);
  }
}

/** Early refusal of a work file (the core withWrite / runGate refuse it again after the file is open). */
export function precheckTargets(keys: readonly string[]): void {
  const hit = keys.find((k) => DENY_KEYS.includes(k));
  if (hit !== undefined) throw new CliFailure("DENIED_FILE", `File key ${hit} is on the deny list.`, { key: hit });
}

/**
 * the upstream picks its own active file when a tool gets no file argument, and that
 * file can differ from the file that the core checked (lock false, or a read of another file). So every write and gate
 * call names the proven file to the upstream: fileKey if the tool schema has it, else fileUrl. A tool with neither field
 * works only through plugin commands, and the relay runs a command in write class only in a proven tab.
 */
export function bindTarget(tool: string, args: Input, key: string, url: string): Input {
  const props = (TOOL_BY_NAME.get(tool)?.inputSchema["properties"] as Record<string, unknown> | undefined) ?? {};
  // Always the proven value: a client value (also "") could make the upstream fall back to its active file.
  if ("fileKey" in props) return { ...args, fileKey: key };
  if ("fileUrl" in props) return { ...args, fileUrl: url };
  return args;
}

/** Code Connect publish / unpublish act on the files named in the repo's Code Connect files, not on one proven file. */
export const DRY_RUN_ONLY_GATES: readonly string[] = ["figma_publish_code_connect", "figma_unpublish_code_connect"];

/**
 * The hash of the Code Connect CLI that a confirm would run (package.json and its bin files under
 * node_modules/@figma/code-connect, looked up from repoRoot upwards). It is bound to the gate code, so a CLI that
 * changes between plan and confirm makes the code invalid. "none" when no CLI is installed.
 */
/** The HOME of the upstream child (compat/src/upstream.ts upstreamEnv): its lookup checks repoRoot against it. */
export function codeConnectHome(): string {
  return fsPath.join(upstreamStateDir(), "home");
}

/** A failed CLI lookup gives no gate code: the run would fail or use another CLI. */
export function assertCliHashUsable(tool: string, hash: string | undefined): void {
  if (hash?.startsWith("error:") === true)
    throw new CliFailure(
      "USAGE",
      `${tool}: the Code Connect CLI lookup of the upstream failed (${hash.slice(6)}); check repoRoot and project.`,
    );
}

export async function codeConnectCliHash(repoRoot: string, project?: string): Promise<string> {
  // The lookup of the upstream run itself (figma-console-mcp 2.5.1 dist/core/codeconnect: paths.js resolveRepoRoot and
  // resolveProject, cli-locate.js locateCli), so the hash binds the CLI that the confirm would run.
  // The lookup follows linked projects and skips packages without dist/cli.js.
  const base = "figma-console-mcp/dist/core/codeconnect";
  const paths = (await import(`${base}/paths.js`)) as {
    resolveRepoRoot: (fs: unknown, host: unknown, input: string) => Promise<string>;
    resolveProject: (fs: unknown, root: string, project?: string) => Promise<string>;
  };
  const { locateCli } = (await import(`${base}/cli-locate.js`)) as {
    locateCli: (
      fs: unknown,
      projectAbs: string,
      root: string,
    ) => Promise<{ packageDir: string; cliJs: string; cliId: string }>;
  };
  const { createNodeFsPort } = (await import(`${base}/fs-port.js`)) as { createNodeFsPort: () => Promise<unknown> };
  let info: { packageDir: string; cliJs: string; cliId: string };
  try {
    const port = await createNodeFsPort();
    const root = await paths.resolveRepoRoot(
      port,
      { homedir: codeConnectHome(), platform: process.platform },
      fsPath.resolve(repoRoot),
    );
    info = await locateCli(port, await paths.resolveProject(port, root, project), root);
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    return code === "CC_CLI_NOT_FOUND" ? "none" : `error:${typeof code === "string" ? code : "unknown"}`;
  }
  const h = crypto.createHash("sha256");
  h.update(`${info.cliId}\n`);
  h.update(fs.readFileSync(fsPath.join(info.packageDir, "package.json")));
  h.update("\n");
  h.update(fs.readFileSync(info.cliJs));
  return h.digest("hex");
}

/** Gate tools that run the Code Connect CLI of a repo with the owner's token. */
export const CODE_CONNECT_CLI_GATES: readonly string[] = [...DRY_RUN_ONLY_GATES, "figma_preview_code_connect"];

/** A comment is a message to people (human gate): its confirm needs the owner's words too. */
export const MESSAGE_GATES: readonly string[] = ["figma_post_comment"];

/** Gates whose confirm needs ownerWord. */
export function needsOwnerWord(tool: string): boolean {
  return DESTRUCTIVE_GATES.includes(tool) || CODE_CONNECT_CLI_GATES.includes(tool) || MESSAGE_GATES.includes(tool);
}

/** Gate arguments that the core gate flow can not cover. Throws GATE_REJECTED. */
export function assertGateArgs(tool: string, input: Input): void {
  // The owner gives his word in the chat; the agent confirms with the
  // plan code plus ownerWord (the owner's words), kept in the journal. Honest limit: it stops accidents and makes each
  // run traceable; it does not stop a hostile agent that has a shell as the same user.
  if (needsOwnerWord(tool) && input["confirm"] !== undefined) {
    const w = input["ownerWord"];
    if (typeof w !== "string" || w.trim().length < 2)
      throw new CliFailure(
        "GATE_REJECTED",
        `${tool}: ${DESTRUCTIVE_GATES.includes(tool) ? "a destructive action" : MESSAGE_GATES.includes(tool) ? "a message to people" : "the confirm runs the repo's Code Connect CLI with the owner's token"}. Ask the owner in the chat and give his words as ownerWord.`,
      );
  }
  // The upstream puts comment_id into the REST URL path as it is.
  if (
    tool === "figma_delete_comment" &&
    !(typeof input["comment_id"] === "string" && /^\d{1,20}$/.test(input["comment_id"]))
  )
    throw new CliFailure("GATE_REJECTED", "figma_delete_comment: comment_id must be a numeric comment id.");
  if (DRY_RUN_ONLY_GATES.includes(tool) && input["dryRun"] !== true)
    throw new CliFailure(
      "GATE_REJECTED",
      `${tool}: only as a dry run (dryRun: true in the plan and in the confirm). Its targets are the Figma files named in the Code Connect files of the repo; figma-headless-cli can not prove that none of them is a work file. A real publish needs the owner (Code Connect CLI by hand).`,
    );
}

/** Local tools that write one file at outputPath and have no overwrite field of their own. */
export const OVERWRITE_TOOLS: readonly string[] = ["figma_export_tokens", "figma_generate_component_doc"];

/** Arguments for the upstream: overwrite is our field for OVERWRITE_TOOLS, not theirs. */
export function forwardArgs(tool: string, args: Input): Input {
  if (!OVERWRITE_TOOLS.includes(tool) || !("overwrite" in args)) return args;
  const o = { ...args };
  delete o["overwrite"];
  return o;
}

/** Arguments of local tools that name a place where the upstream writes files. */
export const OUTPUT_PATH_ARGS: readonly string[] = ["outDir", "outputPath", "outputDir"];

/** Tools that write into the analysed project when outDir is missing (FCM design-system-extraction-tools). */
export const NEEDS_OUT_DIR: readonly string[] = [
  "figma_ds_analyze",
  "figma_ds_extract_tokens",
  "figma_ds_extract_component",
  "figma_ds_scaffold",
  "figma_ds_setup_storybook",
  "figma_ds_status",
  "figma_ds_verify",
];

/**
 * local tools write files where the caller says. The daemon serves many agents, so the
 * output paths must stay in the output roots: config "outputRoots" and the tool home.
 * Relative paths resolve against the upstream working folder (cwd), which is in the tool home.
 */
export function assertOutputPaths(tool: string, args: Input, cwd: string): void {
  // figma_generate_component_doc only returns outputPath as suggestedOutputPath; it writes no file.
  if (tool === "figma_generate_component_doc") return;
  // The upstream resolves some relative paths against other folders (configPath of figma_export_tokens).
  if (tool === "figma_export_tokens" && (typeof args["outputPath"] !== "string" || args["outputPath"].length === 0))
    throw new CliFailure("USAGE", "figma_export_tokens: give outputPath (an absolute path inside the output roots).");
  for (const k of OUTPUT_PATH_ARGS) {
    const v = args[k];
    if (typeof v === "string" && v.length > 0 && !fsPath.isAbsolute(v))
      throw new CliFailure("USAGE", `${tool}: ${k} must be an absolute path inside the output roots.`, { argument: k });
  }
  if (NEEDS_OUT_DIR.includes(tool) && (typeof args["outDir"] !== "string" || args["outDir"].length === 0))
    throw new CliFailure(
      "USAGE",
      `${tool}: give outDir (inside the output roots); without it the tool writes into the analysed project.`,
    );
  const keys = [
    ...OUTPUT_PATH_ARGS,
    ...(tool === "figma_generate_code_connect" && args["write"] === true ? ["repoRoot"] : []),
  ];
  const roots = [...config().outputRoots, toolHome()].map((r) => realPathLoose(r));
  for (const k of keys) {
    const v = args[k];
    if (typeof v !== "string" || v.length === 0) continue;
    const real = realPathLoose(fsPath.resolve(cwd, v));
    // No silent replacement of an existing file.
    if (k === "outputPath" && args["overwrite"] !== true && fs.existsSync(real) && fs.statSync(real).isFile())
      throw new CliFailure("USAGE", `${tool}: ${real} exists; give overwrite: true to replace it.`, { path: real });
    // A folder as outputPath: the tool writes files with its own names into it. A non-empty folder
    // can hold one of them, so it also needs overwrite: true.
    if (
      k === "outputPath" &&
      OVERWRITE_TOOLS.includes(tool) &&
      args["overwrite"] !== true &&
      fs.existsSync(real) &&
      fs.statSync(real).isDirectory() &&
      fs.readdirSync(real).length > 0
    )
      throw new CliFailure(
        "USAGE",
        `${tool}: the folder ${real} is not empty; give overwrite: true to write into it.`,
        { path: real },
      );
    if (!roots.some((r) => real === r || real.startsWith(r + fsPath.sep)))
      throw new CliFailure(
        "USAGE",
        `${tool}: ${k} is outside the output roots (config "outputRoots" and the tool home).`,
        {
          argument: k,
        },
      );
  }
  // Without format the export takes file names from a tokens config file, and configPath names one; both can
  // send the write outside the checked outputPath. So figma_export_tokens needs format and takes no configPath.
  if (tool === "figma_export_tokens" && (typeof args["format"] !== "string" || args["format"].length === 0))
    throw new CliFailure(
      "USAGE",
      "figma_export_tokens: give format (the file names then come from outputPath, not from a config file).",
    );
  if (tool === "figma_export_tokens" && args["configPath"] !== undefined)
    throw new CliFailure(
      "USAGE",
      "figma_export_tokens: configPath is not accepted (it can name output files outside the checked paths).",
    );
}

/** The arguments for the upstream: without the core gate fields; a tool with its own `label` keeps it. */
export function withoutGateFields(tool: string, input: Input): Input {
  const own = (TOOL_BY_NAME.get(tool)?.inputSchema["properties"] as Record<string, unknown> | undefined) ?? {};
  const o: Input = { ...input };
  for (const k of GATE_FIELDS) if (!(k in own)) delete o[k];
  return o;
}

/** The tool run by a call: figma_call runs args.tool with args.arguments (FCM toolsets.ts figma_call). */
export function effectiveTool(name: string, input: Input): { name: string; args: Input } {
  if (name !== "figma_call") return { name, args: input };
  const inner = input["tool"];
  if (typeof inner !== "string") throw new CliFailure("USAGE", 'figma_call needs "tool".');
  // The upstream schema has arguments as a JSON object string (FCM toolsets.ts figma_call); an object is read as is.
  let a: unknown = input["arguments"];
  // An empty string is no arguments, as in the upstream (toolsets.js: `if (rawArgs && rawArgs.trim())`).
  if (typeof a === "string" && a.trim() === "") a = {};
  if (typeof a === "string") {
    try {
      a = JSON.parse(a);
    } catch {
      throw new CliFailure("USAGE", 'figma_call "arguments" is not a JSON object string.');
    }
  }
  return { name: inner, args: a !== null && typeof a === "object" && !Array.isArray(a) ? (a as Input) : {} };
}

/**
 * Explicit files for the audit tools. The panel refresh
 * (ds_dashboard_refresh without fileUrl) gets refreshUrl: the file of the caller's last successful audit, else its
 * session file. An audit without fileUrl gets the session file; without a session file it is refused: the shared
 * upstream would read the file that any client registered last.
 */
export function pinAuditFile(
  name: string,
  input: Input,
  refreshUrl: string | undefined,
  sessionUrl: string | undefined,
): Input {
  const eff = effectiveTool(name, input);
  const audit = AUDIT_TOOLS.includes(eff.name);
  if ((!audit && eff.name !== "ds_dashboard_refresh") || typeof eff.args["fileUrl"] === "string") return input;
  const url = audit ? sessionUrl : refreshUrl;
  // No known file: refused (after a daemon restart the refresh went to the shared upstream).
  if (url === undefined)
    throw new CliFailure("USAGE", `${eff.name}: give fileUrl, or open the file with figma_navigate first.`);
  const args = { ...eff.args, fileUrl: url };
  return name === "figma_call" ? { ...input, arguments: JSON.stringify(args) } : args;
}

const AUDIT_TOOLS = ["figma_audit_design_system", "figma_audit_design_system_report"];

/**
 * The file to keep for the panel of a caller after an audit: only after an answer without an
 * error; the explicit fileUrl of the audit, else the session file. Undefined: keep the earlier one.
 */
export function auditFileAfter(
  name: string,
  input: Input,
  data: unknown,
  sessionUrl: string | undefined,
): string | undefined {
  const eff = effectiveTool(name, input);
  if (!AUDIT_TOOLS.includes(eff.name)) return undefined;
  if (data !== null && typeof data === "object" && (data as { isError?: unknown }).isError === true) return undefined;
  return typeof eff.args["fileUrl"] === "string" ? eff.args["fileUrl"] : sessionUrl;
}

/** Attaches the file and gives its current tab; inside a call that holds the file, on the held queue. */
async function tabOf(rt: BridgeRuntime, key: string, noWait = false): Promise<{ tab: Tab; url: string }> {
  const url = rt.bridges.get(key)?.url ?? fileUrlOf(key);
  // --no-wait: no wait for an attach of the file in progress.
  await rt.attach(url, noWait);
  const r = await rt.inTab(url, (t) => Promise.resolve(t));
  return { tab: r.value, url };
}

/**
 * Runs fn with the call context set for the keys: the call holds the tab queue of each target file
 * (sorted: no deadlock) from its start to its end, so no core command and no other bridge call runs in these files
 * meanwhile; the page work of the call runs on the held queues (BridgeRuntime.inTab). The tabs open only when needed.
 */
/**
 * --no-wait: BUSY instead of a place in a busy file queue. Also before an attach that runs ahead of
 * the hold (figma_navigate, a named file), so that a --no-wait call never waits in the queue.
 */
export function assertNotBusy(ctx: OpCtx, keys: readonly string[]): void {
  if (ctx.noWait !== true) return;
  const busy = keys.find((k) => ctx.tabs.queue.queued(k) > 0);
  if (busy !== undefined)
    throw new CliFailure(
      "BUSY",
      `The file ${busy} is busy: ${ctx.tabs.queue.queued(busy)} call(s) running or queued.`,
      {
        queued: ctx.tabs.queue.queued(busy),
      },
    );
}

/**
 * --no-wait before the bridge start: the files that the arguments or the session name are
 * checked at once; the checks at each attach and at the hold stay.
 */
function noWaitPrecheck(ctx: OpCtx, tool: string, args: Input): void {
  if (ctx.noWait !== true) return;
  const s = sessionFileUrl(ctx.context, ctx.caller);
  let keys: string[];
  try {
    // figma_navigate: the file of its url; other tools: their file arguments, else the session file.
    if (tool === "figma_navigate") keys = typeof args["url"] === "string" ? [fileKeyOf(args["url"])] : [];
    else {
      keys = targetKeys(args, s !== undefined ? fileKeyOf(s) : undefined, []);
      keys = [...keys, ...namedFiles(args, keys).keys()];
    }
  } catch {
    return; // a bad file argument fails later with its own error
  }
  assertNotBusy(ctx, keys);
}

async function withCall<T>(
  ctx: OpCtx,
  rt: BridgeRuntime,
  keys: string[],
  call: CallCtx,
  fn: () => Promise<T>,
): Promise<T> {
  const sorted = [...new Set(keys)].sort();
  assertNotBusy(ctx, sorted);
  const run = async (i: number): Promise<T> => {
    if (i < sorted.length) return ctx.tabs.queue.run(sorted[i] as string, () => run(i + 1));
    // After the wait in the queues: no call starts after a fail-stop.
    assertNotFailStopped();
    rt.assertTrusted();
    call.held = new Set(sorted);
    for (const k of sorted) rt.calls.set(k, call);
    try {
      return await fn();
    } finally {
      // The upstream can answer (a timeout) while a page command of this call still runs: no new page work joins the
      // call, and the queue is released only after the started work ends. Each page command has
      // its own time limit (evalInTab).
      call.ended = true;
      // at most rt.drainMs; page work that does not end in it is a hung page: the daemon stops (fail-stop).
      if (call.chains !== undefined && call.chains.size > 0) {
        const ended = await withTimeout(Promise.all(call.chains.values()), rt.drainMs, "page work").then(
          () => true,
          () => false,
        );
        if (!ended) failStop(`the page work of ${call.tool} did not end within ${rt.drainMs} ms`);
      }
      for (const k of sorted) if (rt.calls.get(k) === call) rt.calls.delete(k);
    }
  };
  return run(0);
}

/**
 * A bridge read with the NEEDS_TOKEN watch: it holds its target files (one call at a time, so a
 * NEEDS_TOKEN answer of the emulator belongs to this call); a file attached during the call is watched too.
 */
export async function watchedRead<T>(
  ctx: OpCtx,
  rt: BridgeRuntime,
  keys: readonly string[],
  watch: () => readonly string[],
  call: CallCtx,
  tool: string,
  args: Record<string, unknown>,
  fn: () => Promise<T>,
): Promise<T> {
  return withCall(ctx, rt, [...keys], call, () => watchNeedsToken(rt, tool, watch(), fn, args, watch));
}

/** Test hook: withCall with an empty read context. */
export function withCallForTest<T>(ctx: OpCtx, rt: BridgeRuntime, keys: string[], fn: () => Promise<T>): Promise<T> {
  return withCall(ctx, rt, keys, { tool: "test", cls: "read", allowedKeys: new Set(), commands: {}, scripts: [] }, fn);
}

/**
 * The answer of figma_get_design_changes in the shape of the upstream (figma-console-mcp 2.5.1 dist/local.js:1605-1640,
 * websocket-server.js:914-941): since (timestamp >= since), count (the last count), clear (after the read).
 */
export function answerChanges(
  buf: DocChange[],
  args: Input,
): { changes: DocChange[]; summary: Record<string, unknown>; bufferCleared: boolean } {
  let changes = [...buf];
  const since = args["since"];
  const count = args["count"];
  if (typeof since === "number") changes = changes.filter((e) => e.timestamp >= since);
  if (typeof count === "number" && count > 0) changes = changes.slice(-count);
  const ids = new Set<string>();
  for (const c of changes) for (const id of c.changedNodeIds) ids.add(id);
  const clear = args["clear"] === true;
  if (clear) buf.length = 0;
  return {
    changes,
    summary: {
      eventCount: changes.length,
      nodeChangeEvents: changes.filter((c) => c.hasNodeChanges).length,
      styleChangeEvents: changes.filter((c) => c.hasStyleChanges).length,
      uniqueNodesChanged: ids.size,
      oldestTimestamp: changes[0]?.timestamp,
      newestTimestamp: changes[changes.length - 1]?.timestamp,
    },
    bufferCleared: clear,
  };
}

/**
 * The input schema of the upstream for figma_get_design_changes (since, count: finite numbers; clear: boolean; fileKey,
 * fileUrl: strings), also through figma_call. Checked first, before the file is chosen: a wrong type never reads or
 * clears the buffer.
 */
function assertChangesArgs(args: Input): void {
  // One file per call: the file of the session, fileKey or fileUrl.
  for (const k of ["fileKeys", "allFiles"])
    if (args[k] !== undefined)
      throw new CliFailure("USAGE", `figma_get_design_changes: "${k}" is not accepted; give one fileKey or fileUrl.`);
  for (const [k, t] of [
    ["since", "number"],
    ["count", "number"],
    ["clear", "boolean"],
    ["fileKey", "string"],
    ["fileUrl", "string"],
  ] as const)
    if (args[k] !== undefined && (typeof args[k] !== t || (t === "number" && !Number.isFinite(args[k]))))
      throw new CliFailure(
        "USAGE",
        `figma_get_design_changes: "${k}" must be a ${t === "number" ? "finite number" : t}.`,
      );
  // fileKey and fileUrl name one file: two files are USAGE before the buffer read.
  if (
    typeof args["fileKey"] === "string" &&
    args["fileKey"] !== "" &&
    typeof args["fileUrl"] === "string" &&
    args["fileUrl"] !== ""
  ) {
    const a = keyOfRef(args["fileKey"]);
    const b = keyOfRef(args["fileUrl"]);
    if (a !== b)
      throw new CliFailure("USAGE", `figma_get_design_changes: fileKey (${a}) and fileUrl (${b}) name two files.`);
  }
}

/**
 * figma_get_design_changes: in one hold of the file queue, the host diffs its snapshot (its events
 * go to the buffer of the file in the daemon), then the answer is built from that buffer. A new install id of the host
 * (a reload or a reopen of the tab: a new baseline) is said one time with baselineReset. A call without a file uses the
 * file of the session; no session file is USAGE.
 */
async function designChanges(ctx: OpCtx, rt: BridgeRuntime, args: Input, keys: string[]): Promise<OpResult> {
  if (keys.length !== 1)
    throw new CliFailure(
      "USAGE",
      "figma_get_design_changes: open a file with figma_navigate first, or give fileKey (one file).",
    );
  const key = keys[0] as string;
  assertNotBusy(ctx, [key]);
  // An attached file needs only its host (a closed UI page is not waited for).
  const b = rt.bridges.get(key) ?? (await rt.attach(fileUrlOf(key), ctx.noWait === true));
  const out = await withCall(
    ctx,
    rt,
    [key],
    { tool: "figma_get_design_changes", cls: "read", allowedKeys: new Set(), commands: {}, scripts: [] },
    async () => {
      rt.noteInstall(b, await rt.readChanges(b));
      const answer: Record<string, unknown> = answerChanges((b.changes ??= []), args);
      if (b.resetAt !== undefined) {
        answer["baselineReset"] = true;
        answer["baselineResetAt"] = b.resetAt;
        b.resetAt = undefined;
      }
      return answer;
    },
  );
  return { data: { content: [{ type: "text", text: JSON.stringify(out) }] } };
}

/** figma_call arguments: absent, empty, or a string with one JSON object (figma-console-mcp 2.5.1 toolsets.js:353). */
function assertObjectString(raw: unknown): void {
  if (raw === undefined || (typeof raw === "string" && raw.trim() === "")) return;
  let v: unknown;
  try {
    v = typeof raw === "string" ? JSON.parse(raw) : undefined;
  } catch {
    v = undefined;
  }
  if (v === null || typeof v !== "object" || Array.isArray(v))
    throw new CliFailure("USAGE", 'figma_call: "arguments" must be a string with one JSON object.');
}

/** The details script of figma_get_selection verbose (figma-console-mcp 2.5.1 dist/local.js:1517-1537, async node read). */
const SELECTION_DETAILS = `const results = [];
for (const id of P.ids) {
  const node = await figma.getNodeByIdAsync(id);
  if (!node) continue;
  const info = { id: node.id, name: node.name, type: node.type };
  if ('fills' in node) info.fills = node.fills;
  if ('strokes' in node) info.strokes = node.strokes;
  if ('effects' in node) info.effects = node.effects;
  if ('characters' in node) info.characters = node.characters;
  if ('fontSize' in node) info.fontSize = node.fontSize;
  if ('fontName' in node) info.fontName = node.fontName;
  if ('opacity' in node) info.opacity = node.opacity;
  if ('cornerRadius' in node) info.cornerRadius = node.cornerRadius;
  if ('componentProperties' in node) info.componentProperties = node.componentProperties;
  if ('annotations' in node && node.annotations && node.annotations.length > 0) info.annotations = node.annotations;
  results.push(info);
}
return results;`;

/**
 * figma_get_selection: the host sends its selection in this call (one hold of the file
 * queue) and the bridge answers from it in the shape of the upstream (figma-console-mcp 2.5.1 dist/local.js:1432-1550).
 * The copy of the upstream could still hold the state before a reload while the event was on its way.
 */
async function selectionAnswer(ctx: OpCtx, rt: BridgeRuntime, args: Input, keys: string[]): Promise<OpResult> {
  if (keys.length !== 1)
    throw new CliFailure("USAGE", "figma_get_selection: open a file with figma_navigate first, or give fileKey.");
  const key = keys[0] as string;
  assertNotBusy(ctx, [key]);
  const b = rt.bridges.get(key) ?? (await rt.attach(fileUrlOf(key), ctx.noWait === true));
  const out = await withCall(
    ctx,
    rt,
    [key],
    { tool: "figma_get_selection", cls: "read", allowedKeys: new Set(), commands: {}, scripts: [] },
    async () => {
      const msgs = await rt.announce(key);
      const last = msgs.filter((m) => (m as { type?: unknown } | null)?.type === "SELECTION_CHANGE").pop() as
        { data?: { nodes?: { id: string }[]; count?: number; page?: string; timestamp?: number } } | undefined;
      const sel = last?.data;
      if (sel === undefined)
        throw new CliFailure(
          "PLUGIN_API_UNAVAILABLE",
          `figma_get_selection: the host of file ${key} sent no selection.`,
        );
      if (!sel.count)
        return {
          selection: [],
          count: 0,
          page: sel.page ?? "unknown",
          message: "Nothing is selected in Figma. Select one or more elements to use this tool.",
        };
      const result: Record<string, unknown> = {
        selection: sel.nodes,
        count: sel.count,
        page: sel.page,
        timestamp: sel.timestamp,
      };
      const nodes = sel.nodes ?? [];
      if (args["verbose"] === true && nodes.length > 0 && nodes.length <= 10) {
        try {
          result["details"] = (
            await rt.inTab(b.url, (tab) => readScript(tab, SELECTION_DETAILS, { ids: nodes.map((n) => n.id) }))
          ).value;
        } catch {
          result["detailsError"] = "Could not fetch detailed properties";
        }
      }
      return result;
    },
  );
  return { data: { content: [{ type: "text", text: JSON.stringify(out) }] } };
}

/**
 * Calls an upstream tool for one proven target file. A call whose arguments name no file uses the active file of the
 * upstream, which is shared by all callers: switch it to the target first and hold it during the call so that a read or write from another agent cannot change the active file.
 */
export async function callOnTarget(
  rt: Pick<BridgeRuntime, "bridges" | "callUpstream" | "upstreamActive" | "announce">,
  key: string | undefined,
  name: string,
  args: Input,
): Promise<Record<string, unknown>> {
  // figma_call carries the arguments of its inner tool: look there for the file.
  const eff = effectiveTool(name, args);
  const inner = eff.args;
  const named = ["fileKey", "fileUrl"].some((k) => typeof inner[k] === "string" && inner[k] !== "");
  // the host sends the selection and the page at the start of each bridge call on a file (the upstream answers
  // figma_get_selection from its copy).
  // A signal only: its failure does not stop the call (a REST read by fileUrl needs no tab).
  if (key !== undefined) await rt.announce(key).catch(() => undefined);
  if (key === undefined || named) return rt.callUpstream(name, args);
  // Always pin the target: the upstream also changes its active file by itself, for example when a new file registers
  // One bridge call runs at a time, so no other call moves the active file meanwhile.
  const url = rt.bridges.get(key)?.url;
  if (url === undefined) throw new CliFailure("INTERNAL", `File ${key} is not attached.`);
  const nav = await rt.callUpstream("figma_navigate", { url, lock: true });
  if (nav["isError"] === true) throw new CliFailure("INTERNAL", `The upstream did not switch to file ${key}.`);
  rt.upstreamActive = key;
  return rt.callUpstream(name, args);
}

async function navigate(ctx: OpCtx, rt: BridgeRuntime, input: Input): Promise<OpResult> {
  const url = input["url"];
  if (typeof url !== "string") throw new CliFailure("USAGE", 'figma_navigate needs "url".');
  const u = parseFigmaFileUrl(url);
  const key = u.branchKey ?? u.fileKey;
  assertNotBusy(ctx, [key]);
  await rt.attach(url, ctx.noWait === true);
  // Pinned by default: in the headless session a newly attached file would else become the active file of the
  // upstream (FCM websocket-server.ts:829-831). lock: false keeps the upstream behaviour.
  const args = { ...input, lock: input["lock"] ?? true };
  const r = await withCall(
    ctx,
    rt,
    [key],
    { tool: "figma_navigate", cls: "read", allowedKeys: new Set(), commands: {}, scripts: [] },
    async () => {
      const out = await rt.callUpstream("figma_navigate", args);
      rt.upstreamActive = out["isError"] === true ? undefined : key;
      return out;
    },
  );
  if (r["isError"] !== true) rt.setActiveKey(ctx.caller, key, navigationUrl(url));
  return { data: r };
}

async function writeCall(ctx: OpCtx, rt: BridgeRuntime, name: string, input: Input, keys: string[]): Promise<OpResult> {
  if (keys.length === 0)
    throw new CliFailure(
      "USAGE",
      `${name} is a write tool: open a test file with figma_navigate first, or give fileKey.`,
    );
  precheckTargets(keys);
  const call: CallCtx = {
    tool: name,
    cls: "write",
    ...(rawWrite(effectiveTool(name, input).name) ? { gate: true } : {}),
    allowedKeys: new Set(keys),
    commands: {},
    scripts: [],
  };
  const journals: unknown[] = [];
  let result: Record<string, unknown> = {};
  let bound: Input = input;
  // Guarantee (1)+(2): one withWrite per target file, nested; the upstream call runs inside all of them. The call
  // holds the tab queue of each target from the first check to the journal line.
  const nest = async (i: number): Promise<void> => {
    if (i === keys.length) {
      result = await callOnTarget(rt, keys.length === 1 ? keys[0] : undefined, name, bound);
      return;
    }
    const key = keys[i] as string;
    const { tab, url } = await tabOf(rt, key, ctx.noWait === true);
    if (keys.length === 1) bound = bindTarget(name, input, key, url);
    const out = await withWrite(
      tab,
      { write: true, label: batchLabel(ctx), expectFileKey: key, url },
      `bridge:${name}`,
      async () => {
        await nest(i + 1);
        const cmds = Object.entries(call.commands)
          .map(([t, n]) => `${t}x${n}`)
          .join(",");
        return {
          data: {},
          summary: `${result["isError"] === true ? "tool error" : "ok"}; commands ${cmds || "none"}`.slice(0, 300),
          ...(call.scripts[0] !== undefined ? { scriptSha256: call.scripts[0] } : {}),
        };
      },
    );
    journals.push({ fileKey: key, ...(out as { journal: object }).journal });
  };
  await withCall(ctx, rt, keys, call, () => nest(0));
  return {
    data: { ...result, _meta: { ...((result["_meta"] as object) ?? {}), "figma-headless-cli/journal": journals } },
  };
}

/**
 * figma_import_tokens with strategy "replace" deletes the variables that the import does not name. A variable delete
 * needs a gate with the owner's words; this tool has none in figma-headless-cli, so "replace" runs only as a dry run. The core write membrane also refuses variable.remove().
 */
export function assertImportTokensNoReplace(tool: string, args: Input): void {
  if (tool === "figma_import_tokens" && args["strategy"] === "replace" && args["dryRun"] !== true)
    throw new CliFailure(
      "USAGE",
      'figma_import_tokens strategy "replace" deletes variables: run it with dryRun: true, or use strategy "merge". A delete of variables needs the owner\'s words (figma_delete_variable_collection is a gate).',
    );
}

/**
 * Write tools that need the raw figma: a single variable delete is a normal write (see START.md
 * section 7), but the core write membrane refuses variable.remove().
 */
export const RAW_WRITE_TOOLS: readonly string[] = ["figma_delete_variable"];
export function rawWrite(tool: string): boolean {
  return RAW_WRITE_TOOLS.includes(tool);
}

/** FigJam diagram tools whose dryRun checks the Mermaid text without a connection to a file. */
export const OFFLINE_DRY_RUN_TOOLS: readonly string[] = ["figjam_generate_diagram", "figjam_replace_diagram"];

export function isOfflineDryRun(tool: string, args: Input): boolean {
  return OFFLINE_DRY_RUN_TOOLS.includes(tool) && args["dryRun"] === true;
}

/** figma_delete_node may not delete a slide or a slide row: that is figma_delete_slide (gate, owner's words). */
export function assertNotSlideDelete(type: unknown): void {
  if (type === "SLIDE" || type === "SLIDE_ROW")
    throw new CliFailure(
      "USAGE",
      `figma_delete_node does not delete a ${String(type)}: use figma_delete_slide (gate: plan, then confirm with ownerWord).`,
    );
}

/** Gate confirm of a bridge tool: the backup version first (core beforeClick), then the tool; no tool call if the version fails. */
export async function confirmAfterVersion<T>(beforeClick: () => Promise<unknown>, run: () => Promise<T>): Promise<T> {
  await beforeClick();
  return run();
}

async function gateCall(ctx: OpCtx, rt: BridgeRuntime, name: string, input: Input, keys: string[]): Promise<OpResult> {
  if (keys.length !== 1)
    throw new CliFailure("USAGE", `${name} is a gate tool: name exactly one target file (fileUrl or fileKey).`);
  precheckTargets(keys);
  assertGateArgs(name, input);
  const key = keys[0] as string;
  // the gate holds the tab queue of its file from the plan to the journal line.
  return withCall(
    ctx,
    rt,
    [key],
    { tool: name, cls: "write", gate: true, allowedKeys: new Set([key]), commands: {}, scripts: [] },
    () => gateInHold(ctx, rt, name, input, key),
  );
}

async function gateInHold(ctx: OpCtx, rt: BridgeRuntime, name: string, input: Input, key: string): Promise<OpResult> {
  const { tab, url } = await tabOf(rt, key, ctx.noWait === true);
  const args = bindTarget(name, withoutGateFields(name, input), key, url);
  // The CLI of a Code Connect gate, read at each call (plan and confirm): params() is synchronous.
  const cliHash = CODE_CONNECT_CLI_GATES.includes(name)
    ? await codeConnectCliHash(
        fsPath.resolve(rt.cwd, typeof args["repoRoot"] === "string" ? args["repoRoot"] : "."),
        typeof args["project"] === "string" ? args["project"] : undefined,
      )
    : undefined;
  assertCliHashUsable(name, cliHash);
  let upstream: Record<string, unknown> | undefined;
  const data = await runGate(
    tab,
    {
      ...input,
      url,
      expectFileKey: key,
      label: typeof input["label"] === "string" ? input["label"] : `bridge ${name}`,
    },
    {
      action: `bridge:${name}`,
      // Core mechanism (ui-ops.ts assertOwnerWord): the confirm needs ownerWord; the journal keeps it.
      ...(needsOwnerWord(name) ? { destructive: true as const } : {}),
      // The code also binds the installed Code Connect CLI.
      params: () =>
        CODE_CONNECT_CLI_GATES.includes(name)
          ? {
              ...args,
              cliHash,
            }
          : args,
      plan: () =>
        Promise.resolve({
          summary: `${name} on ${key} with ${Object.keys(args).sort().join(", ") || "no arguments"}`,
          items: Object.keys(args)
            .sort()
            .map((k) => ({ name: k, change: JSON.stringify(args[k]).slice(0, 500) })),
          notes: ["The upstream tool runs only after confirm with the code."],
          fragile: false,
          possible: true,
        }),
      // The core saves the backup version in beforeClick (a version before each gate confirm). It must run
      // before the upstream call: without it the tool runs with no backup version.
      confirm: async (_tab, _input, _check, beforeClick) => {
        upstream = await confirmAfterVersion(beforeClick, () => callOnTarget(rt, key, name, args));
        return { done: upstream["isError"] !== true, notes: [] };
      },
      close: () => Promise.resolve(),
    },
  );
  return { data: upstream !== undefined ? { ...data, result: upstream } : data };
}

// These upstream tools resolve library component keys to file keys during the call. The bridge cannot check the
// resulting file keys before the upstream reads the libraries.
const OPAQUE_LIBRARY_TOOLS = new Set([
  "figma_get_library_component_by_key",
  "figma_generate_code_connect",
  "figma_get_code_connect_map",
  "figma_audit_code_connect",
]);

/** Runs one bridge tool with the class rules. */
/**
 * Bridge tools that need the Figma REST API by design: comments,
 * library analytics, Code Connect (the repo CLI sends the token to Figma), version tools that need version ids,
 * and library lookup
 * by component key (no Plugin API member gives the library file of a key: @figma/plugin-typings 1.143.0
 * plugin-api.d.ts:79 is only the key of the open file; importComponentByKeyAsync :1619 materializes the component into
 * the file, :1644, a write). Without a token they give NEEDS_TOKEN before any code, version or upstream call.
 */
export const REST_ONLY_TOOLS: Readonly<Record<string, string>> = {
  figma_get_comments: "comments are only in the REST API",
  figma_post_comment: "comments are only in the REST API",
  figma_delete_comment: "comments are only in the REST API",
  figma_get_library_analytics: "library analytics are only in the REST API",
  figma_preview_code_connect: "the Code Connect CLI sends the token to Figma",
  figma_publish_code_connect: "the Code Connect CLI sends the token to Figma",
  figma_unpublish_code_connect: "the Code Connect CLI sends the token to Figma",
  figma_get_file_versions:
    "version ids are only in the REST API (the core version.list reads the panel: titles, no ids)",
  figma_get_file_at_version: "an old version is only in the REST API",
  figma_blame_node: "the history of a node needs old versions from the REST API",
  figma_generate_changelog: "a changelog between versions needs old versions from the REST API",
  figma_get_styles:
    "its data is the published style list of the file (GET /v1/files/:key/styles); the page can not see a published style that is deleted in the file (figma_get_text_styles reads the local styles)",
  figma_get_library_component_by_key:
    "no Plugin API member gives the library file of a component key (importComponentByKeyAsync writes into the file)",
  // The audit fetcher always asks GET /v1/files/:key/styles (figma-console-mcp 2.5.1 dist/apps/shared/data.js
  // 404-420) and caches an incomplete report (data.js:467). Refused before the call, so nothing incomplete is cached.
  figma_audit_design_system:
    "the audit always reads the published style list of the file (GET /v1/files/:key/styles); without it the report is incomplete",
  figma_audit_design_system_report:
    "the audit always reads the published style list of the file (GET /v1/files/:key/styles); without it the report is incomplete",
  ds_dashboard_refresh:
    "the audit always reads the published style list of the file (GET /v1/files/:key/styles); without it the report is incomplete",
  // The component doc always asks GET /v1/files/:key/components
  // (dist/core/design-code-tools.js); without it a variant loses the data of its component set.
  figma_generate_component_doc:
    "the doc always reads the published component list (GET /v1/files/:key/components); without it a variant loses its component set data",
};

/** NEEDS_TOKEN for a REST-only tool (or a REST-only use of a tool) when the child has no REST token. */
export function assertRestTool(tool: string, source: BridgeRuntime["restSource"], args: Input = {}): void {
  if (source === "token") return;
  const why = REST_ONLY_TOOLS[tool];
  if (why !== undefined) throw needsToken(tool, why);
  // A library catalog is the published list of the library (the page can not see a deleted
  // published asset), and an exported image URL must work on another computer.
  // Only a library that the arguments name (an empty list reads the local file only).
  const named = (v: unknown) => (Array.isArray(v) ? v.some(named) : typeof v === "string" && v !== "");
  if (
    LIBRARY_LIST_TOOLS.includes(tool) &&
    Object.entries(args).some(([k, v]) => /^libraryFile(?:Key|Url)s?$/.test(k) && named(v))
  )
    throw needsToken(tool, "a library catalog is the published list of the library, which only the REST API gives");
  if (tool === "figma_export_assets" && args["output"] === "urls")
    throw needsToken(
      tool,
      'output "urls" gives Figma image URLs for other computers; without a token use a local output',
    );
}

/** Tools that read the published component and style lists of a library file (libraryFileKey/Url arguments). */
export const LIBRARY_LIST_TOOLS: readonly string[] = [
  "figma_search_components",
  "figma_get_library_components",
  "figma_resolve_components",
  "figma_check_library_parity",
];

/**
 * No token: a read tool that names a file (fileUrl, fileKey) in a session without figma_navigate opens that
 * file through the normal tab open (navigation guard, access check after the load) before the call, so that the REST
 * emulator (it reads only open files) can serve it.
 */
export async function openNamedFiles(ctx: OpCtx, rt: BridgeRuntime, args: Input, keys: string[]): Promise<void> {
  if (rt.restSource !== "page") return;
  const open = new Set(ctx.tabs.list().map((t) => t.key));
  for (const [k, named] of namedFiles(args, keys)) {
    // Attach (tab, host and UI page, as figma_navigate does): the bridge tools read some data through the plugin
    // (figma_get_variables) and the rest through the emulator.
    if (open.has(k) && rt.bridges.get(k)?.ui !== undefined) continue;
    await rt.attach(named ?? rt.bridges.get(k)?.url ?? fileUrlOf(k), ctx.noWait === true);
  }
}

/**
 * The files that a read names: the target keys and the keys or URLs of the library arguments (libraryFileKey,
 * libraryFileUrl; a library read without a token gave a false empty result). Key -> URL as given
 * (canonical branch URLs stay), else undefined. Pure: tested in compat/test/rest-emulator.test.ts.
 */
export function namedFiles(args: Input, keys: readonly string[]): Map<string, string | undefined> {
  const out = new Map<string, string | undefined>();
  for (const k of keys) out.set(k, undefined);
  // the one table of file arguments; a URL reference carries the navigation URL built from its keys.
  for (const r of fileRefs("", args))
    if (r.url !== undefined) out.set(r.key, r.url);
    else if (!out.has(r.key)) out.set(r.key, undefined);
  return out;
}

/**
 * Replaces only the sentences of the upstream about the 30-day image URL (the rest of a
 * note, for example the composition of a component, stays). Sources: figma-console-mcp 2.5.1 dist/core/figma-tools.js
 * :2649 and :3099.
 */
function localNote(note: string): string {
  return note
    .replace("Image URL provided (valid for 30 days).", "Image: a local file of figma-headless-cli (no REST token).")
    .replace("Image URLs expire after 30 days.", "The image is a local file of figma-headless-cli (no REST token).");
}

/** The image text of the upstream promises a URL for 30 days; an emulated image is a local file. */
export function localImageText(result: Record<string, unknown>): Record<string, unknown> {
  const c = result["content"];
  if (!Array.isArray(c)) return result;
  // Only the service fields of an image answer change (author text with the same words stays):
  // expiresIn, expiresInDays and a note object field next to a file:// imageUrl.
  const fix = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(fix);
    if (v === null || typeof v !== "object") return v;
    const o = Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, fix(x)]));
    const local = Object.values(o).some((x) => typeof x === "string" && x.startsWith("file://"));
    if (!local) return o;
    if ("expiresIn" in o) o["expiresIn"] = "local file (kept until deleted; no REST token)";
    if ("expiresInDays" in o) o["expiresInDays"] = null;
    if (typeof o["note"] === "string") o["note"] = localNote(o["note"]);
    return o;
  };
  return {
    ...result,
    content: c.map((b: unknown) => {
      if (b === null || typeof b !== "object") return b;
      const t = (b as { text?: unknown }).text;
      if (typeof t !== "string" || !t.includes("file://")) return b;
      try {
        const parsed = JSON.parse(t) as unknown;
        const meta =
          parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>)["metadata"] : undefined;
        const out = fix(parsed) as Record<string, unknown>;
        // figma_get_component_for_development: metadata.note "Image URL provided (valid for 30 days)."
        if (
          meta !== null &&
          typeof meta === "object" &&
          typeof (meta as Record<string, unknown>)["note"] === "string"
        ) {
          const m = out["metadata"] as Record<string, unknown>;
          m["note"] = localNote(String(m["note"]));
        }
        return { ...b, text: JSON.stringify(out) };
      } catch {
        return b;
      }
    }),
  };
}

/**
 * An upstream tool error (isError) is a failed call: before, HTTP gave 200 and ok: true, and the CLI
 * exit code was 0, so a script went on after a failed write. TOOL_ERROR carries the upstream result (content and the
 * write journal in _meta) in details.result; a gate confirm also keeps its gate data in details.gate.
 */
export function assertNoToolError(name: string, data: unknown, cls: BridgeClass): void {
  if (data === null || typeof data !== "object") return;
  const d = data as Record<string, unknown>;
  const inner = d["result"];
  let result: Record<string, unknown> | undefined;
  let gate: Record<string, unknown> | undefined;
  if (d["isError"] === true) result = d;
  else if (inner !== null && typeof inner === "object" && (inner as Record<string, unknown>)["isError"] === true) {
    result = inner as Record<string, unknown>;
    gate = Object.fromEntries(Object.entries(d).filter(([k]) => k !== "result"));
  }
  if (result === undefined) return;
  const text = BridgeRuntime.text(result).split("\n")[0]?.slice(0, 300) || "the upstream tool reported an error";
  // A write or a gate confirm can have changed the file before the tool reported the error (the journal is in
  // result._meta or in gate.journal): check the file before a retry.
  throw new CliFailure("TOOL_ERROR", `${name}: ${text}`, {
    result,
    ...(gate !== undefined ? { gate } : {}),
    mayHaveApplied: cls !== "read",
  });
}

/**
 * The class of a bridge call for TOOL_ERROR.mayHaveApplied: figma_navigate and an offline dry run read (a Mermaid dry run said "may have applied").
 */
export function toolErrorClass(name: string, input: Input): BridgeClass {
  const eff = effectiveTool(name, input);
  if (name === "figma_navigate" || isOfflineDryRun(eff.name, eff.args)) return "read";
  const def = TOOL_BY_NAME.get(eff.name);
  return def !== undefined ? classOf(def) : "write";
}

/** FigJam and Slides tools of the upstream (not supported): figjam_* and every "slide" name. */
export function isUnsupportedTool(tool: string): boolean {
  return tool.startsWith("figjam_") || tool.includes("slide");
}

/**
 * The top-level arguments that name a file (one table). From the pinned schemas of the 160 tools
 * (compat/upstream/tools-2.5.1/tools/*.json): fileKey 36 tools, fileUrl 23, fileKeys 1, libraryFileKey 3,
 * libraryFileKeys 3, libraryFileUrl 2, libraryFileUrls 1; and url of figma_navigate. Elsewhere url is a web page
 * (figma_import_html) or data (items[].url of a dev resource).
 */
export const FILE_ARGS: readonly string[] = [
  "fileKey",
  "fileUrl",
  "fileKeys",
  "libraryFileKey",
  "libraryFileKeys",
  "libraryFileUrl",
  "libraryFileUrls",
];

export interface FileRef {
  arg: string;
  /** The file key: the branch key for a branch. */
  key: string;
  /** The main key that a branch URL names (a claim; src/policy.ts assertNotWorkBranch proves it). */
  mainKey?: string;
  /** The navigation URL that figma-headless-cli built from the keys (a URL argument only). */
  url?: string;
}

const FILE_KEY_RE = /^[A-Za-z0-9]{10,64}$/;

/** One file reference of a value: a key, or a Figma file URL (src/url.ts: ?branch-id= is the branch). */
function fileRefOf(arg: string, v: string): FileRef {
  if (FILE_KEY_RE.test(v)) return { arg, key: v };
  const u = parseFigmaFileUrl(v); // URL_REJECTED for a value that is not a Figma file URL
  const url = navigationUrl(v);
  return u.branchKey !== undefined ? { arg, key: u.branchKey, mainKey: u.fileKey, url } : { arg, key: u.fileKey, url };
}

/** The file references of the arguments of a tool. Refuses a value that is not a key and not a Figma file URL. */
export function fileRefs(tool: string, args: Input): FileRef[] {
  const names = tool === "figma_navigate" ? [...FILE_ARGS, "url"] : FILE_ARGS;
  const out: FileRef[] = [];
  for (const arg of names) {
    const v = args[arg];
    if (v === undefined || v === null || v === "") continue;
    for (const x of Array.isArray(v) ? v : [v]) {
      if (typeof x !== "string")
        throw new CliFailure("USAGE", `"${arg}" must name a file (a key or a Figma file URL).`);
      if (x === "") continue;
      out.push(fileRefOf(arg, x));
    }
  }
  return out;
}

/**
 * The arguments with each file URL rebuilt from its keys: the upstream gets only values that figma-headless-cli
 * built, so its parser and ours can not disagree (a space before the URL, ?branch-id=, a name slug). Keys stay.
 */
export function normalizeFileArgs(tool: string, args: Input): Input {
  const out: Input = { ...args };
  const names = tool === "figma_navigate" ? [...FILE_ARGS, "url"] : FILE_ARGS;
  for (const arg of names) {
    const v = args[arg];
    if (typeof v === "string" && v !== "") out[arg] = fileRefOf(arg, v).url ?? v;
    else if (Array.isArray(v))
      out[arg] = (v as unknown[]).map((x) => (typeof x === "string" && x !== "" ? (fileRefOf(arg, x).url ?? x) : x));
  }
  return out;
}

export async function runBridgeTool(ctx: OpCtx, name: string, input0: Input): Promise<OpResult> {
  // figma_get_design_changes: its argument types first, before any file argument is read.
  const eff00 = effectiveTool(name, input0);
  if (eff00.name === "figma_get_design_changes") {
    // Through figma_call the arguments are a JSON object string (the upstream schema): any other form is USAGE before
    // the buffer is read or cleared.
    if (name === "figma_call") assertObjectString(input0["arguments"]);
    assertChangesArgs(eff00.args);
  }
  // file arguments rebuilt from their keys; figma_call carries its inner arguments as a JSON string (or an object):
  // the same there. Any other value of arguments goes on unchanged (a JSON "null" stays "null").
  let input = name === "figma_call" ? input0 : normalizeFileArgs(name, input0);
  if (name === "figma_call" && typeof input["tool"] === "string") {
    const a = input["arguments"];
    let parsed: unknown = a;
    if (typeof a === "string") {
      try {
        parsed = JSON.parse(a);
      } catch {
        parsed = undefined;
      }
    }
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const fixed = normalizeFileArgs(input["tool"], parsed as Input);
      input = { ...input, arguments: typeof a === "string" ? JSON.stringify(fixed) : fixed };
    }
  }
  const eff0 = effectiveTool(name, input);
  const inner = eff0.name;
  if (isUnsupportedTool(inner)) throw new CliFailure("NOT_SUPPORTED", `${inner}: ${FIGJAM_SLIDES_NOT_SUPPORTED}`);
  if (TOKEN_BROWSER_TOOLS.includes(inner))
    throw new CliFailure("NOT_SUPPORTED", `${inner}: ${TOKEN_BROWSER_NOT_SUPPORTED}`);
  // A FigJam or Slides URL in a file argument (url, fileUrl, libraryFileUrl(s), ...): also for REST reads with a token,
  // which open no tab.
  for (const r of fileRefs(inner, eff0.args)) if (r.url !== undefined) assertSupportedEditor(r.url);
  if (BLOCK_ALL_ACCESS_TO_WORK_FILES && DENY_KEYS.length > 0) {
    const tool = effectiveTool(name, input).name;
    if (OPAQUE_LIBRARY_TOOLS.has(tool))
      throw new CliFailure("DENIED_FILE", `${tool} cannot prove the source file of each library component.`);
  }
  // A tool that always needs the REST API is refused before the bridge start (no wait, no start error).
  assertRestTool(eff0.name, restSourceNow(), eff0.args);
  if (eff0.name !== "figma_watch_console") noWaitPrecheck(ctx, eff0.name, eff0.args);
  const rt = await getRuntime(ctx);
  rt.assertTrusted();
  // one bridge call at a time; figma_watch_console holds nothing (it waits outside the calls).
  const r =
    eff0.name === "figma_watch_console"
      ? await runChecked(ctx, rt, name, input)
      : await rt.runCall(async () => {
          // Explicit files for the audit tools, chosen inside the call: the audit
          // and the panel refresh never use the shared upstream file.
          const session = sessionFileUrl(ctx.context, ctx.caller);
          const pinned = pinAuditFile(name, input, rt.auditFiles.get(ctx.caller ?? "") ?? session, session);
          const out = await runChecked(ctx, rt, name, pinned);
          // Inside the call: the file of a successful audit of this caller for its panel.
          const kept = auditFileAfter(name, pinned, out.data, undefined);
          if (kept !== undefined) rt.auditFiles.set(ctx.caller ?? "", kept);
          return out;
        }, ctx.noWait === true);
  // A connection replaced during the call: its results can come from another local client.
  rt.assertTrusted();
  assertNoToolError(name, r.data, toolErrorClass(name, input));
  return r;
}

/**
 * figma_watch_console without a file lock: the upstream tool sleeps `duration` seconds inside the call
 * (figma-console-mcp 2.5.1 dist/local.js:760-790), so a locked call kept out the figma_execute it should watch. Here the
 * runtime collects the CONSOLE_CAPTURE messages of the file while they pass to the UI page (src/runtime.ts toUi):
 * no upstream read, no lock, no file switch (the file is fixed at the start; a log after the end does
 * not count; a full upstream buffer can not drop a log of the interval). After the end it waits until a command that
 * ran in the file has delivered its messages. The answer has the shape of the upstream answer.
 */
export async function watchConsole(
  args: Input,
  rt: Pick<BridgeRuntime, "consoleWatches"> & { flushOutbox(b: FileBridge): Promise<boolean> },
  b: FileBridge,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => number = Date.now,
): Promise<Record<string, unknown>> {
  const duration = args["duration"] ?? 30;
  if (typeof duration !== "number" || !Number.isFinite(duration) || duration < 0 || duration > 300)
    throw new CliFailure("USAGE", 'figma_watch_console: "duration" must be a number of seconds 0..300.');
  const level = args["level"] ?? "all";
  if (typeof level !== "string" || !["log", "info", "warn", "error", "debug", "all"].includes(level))
    throw new CliFailure("USAGE", 'figma_watch_console: "level" must be log, info, warn, error, debug or all.');
  const w: ConsoleWatch = { key: b.key, entries: [] };
  // A tab replaced during the watch (file.reload) loses the messages that its page had not handed over yet.
  const startPage = b.hostPage;
  rt.consoleWatches.add(w);
  const startTime = now();
  let endTime = startTime;
  let complete: boolean;
  try {
    await sleep(duration * 1000);
    endTime = now();
    // A command that runs in the file posts its console messages when it ends (src/runtime.ts wake): wait for it, up
    // to the command time limit of the relay (COMMAND_TIMEOUT_SEC) and a margin.
    const until = endTime + COMMAND_WAIT_MS;
    const moving = () => b.busy > 0 || b.wakePending || (b.relaying ?? 0) > 0;
    while (moving() && now() < until) await sleep(50);
    // A message queued in the page before the end whose wake signal is late: drain the outbox now.
    complete = !moving() && (await rt.flushOutbox(b)) && b.hostPage === startPage;
  } finally {
    rt.consoleWatches.delete(w);
  }
  const inWatch = w.entries.filter((e) => e.timestamp >= startTime && e.timestamp <= endTime);
  const logs = level === "all" ? inWatch : inWatch.filter((e) => e.level === level);
  // A command of the file still ran at the wait limit: its messages may be missing.
  const data = {
    status: complete ? "completed" : "incomplete",
    ...(complete
      ? {}
      : { note: "A command of this file still ran after the wait limit; its console messages may be missing." }),
    duration: `${duration} seconds`,
    startTime: new Date(startTime).toISOString(),
    endTime: new Date(endTime).toISOString(),
    filter: level,
    transport: "websocket",
    statistics: {
      totalLogsInBuffer: b.consoleRing?.length ?? 0,
      logsAddedDuringWatch: inWatch.length,
      logsMatchingFilter: logs.length,
    },
    logs,
    ai_instruction: "Console logs captured via WebSocket Bridge (plugin sandbox only).",
  };
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}
/** The longest wait of figma_watch_console for a command of its file after the end (the command time limit). */
const COMMAND_WAIT_MS = (COMMAND_TIMEOUT_SEC + 10) * 1000;

async function runChecked(ctx: OpCtx, rt: BridgeRuntime, name: string, input: Input): Promise<OpResult> {
  if (name === "figma_navigate") return navigate(ctx, rt, input);
  const eff = effectiveTool(name, input);
  // Also through figma_call: the watch never holds a file lock.
  if (eff.name === "figma_watch_console") {
    // The file is fixed at the start.
    const wk = targetKeys(eff.args, rt.activeKeyFor(ctx.caller), [...rt.bridges.keys()]);
    if (wk.length !== 1) throw new CliFailure("USAGE", "figma_watch_console: open a file with figma_navigate first.");
    const wb = rt.bridges.get(wk[0] as string);
    if (wb === undefined || wb.ui === undefined || wb.ui.isClosed())
      throw new CliFailure("USAGE", `figma_watch_console: file ${String(wk[0])} is not open; use figma_navigate.`);
    return { data: await watchConsole(eff.args, rt, wb) };
  }
  const def = TOOL_BY_NAME.get(eff.name);
  const cls: BridgeClass = def !== undefined ? classOf(def) : "write";
  assertRestTool(eff.name, rt.restSource, eff.args);
  const keys = targetKeys(eff.args, rt.activeKeyFor(ctx.caller), [...rt.bridges.keys()]);
  // A routed call is checked with its full file URL (including the main and branch keys in the path).
  await assertTargetsReadable(eff.args, keys, undefined, rt.bridges.values());
  assertOutputPaths(eff.name, eff.args, rt.cwd);
  // --no-wait before any attach of a target or a named library file because an attach runs before the hold.
  assertNotBusy(ctx, [...keys, ...namedFiles(eff.args, keys).keys()]);
  if (cls === "gate") {
    if (name === "figma_call") throw new CliFailure("USAGE", `${eff.name} is a gate tool: call it by its own name.`);
    return gateCall(ctx, rt, name, input, keys);
  }
  // The bridge answers from the change buffer of the file in the daemon (no upstream call).
  // Also through figma_call (an inspect tool that the upstream runs so): one buffer.
  if (eff.name === "figma_get_design_changes") return designChanges(ctx, rt, eff.args, keys);
  // Only by its own name: figma_get_selection is a core tool, the upstream refuses it through figma_call.
  // The selection from the host state of this call, not from the copy of the upstream.
  if (name === "figma_get_selection") return selectionAnswer(ctx, rt, eff.args, keys);
  // A file whose UI page was closed (a UI page call timed out) is attached again before a bridge call.
  for (const k of keys) {
    const kb = rt.bridges.get(k);
    // Fail closed: a failed attach ends the call with its error, including for a REST read. A best-effort attach could give a partial result.
    if (kb !== undefined && (kb.ui === undefined || kb.ui.isClosed())) await rt.attach(kb.url, ctx.noWait === true);
  }
  assertImportTokensNoReplace(eff.name, eff.args);
  if (isOfflineDryRun(eff.name, eff.args)) {
    // Mermaid check without a file (the tool schema promises it): no target file, no write
    // check; a plugin command that the handler might send runs in read class (no call context = read).
    const result = await withCall(
      ctx,
      rt,
      [],
      { tool: name, cls: "read", allowedKeys: new Set(), commands: {}, scripts: [] },
      () => rt.callUpstream(name, input),
    );
    return { data: result };
  }
  if (cls === "write") {
    // A slide is deleted only through the gate figma_delete_slide (destructive: owner's words). figma_delete_node of
    // a slide would skip that gate: check the node type in the page first.
    if (eff.name === "figma_delete_node" && keys.length === 1 && typeof eff.args["nodeId"] === "string") {
      // In the tab queue of the file (no page work outside the queue).
      const url = rt.bridges.get(keys[0] as string)?.url ?? fileUrlOf(keys[0] as string);
      // --no-wait: BUSY when the file queue is busy.
      await rt.attach(url, ctx.noWait === true);
      const type = (
        await rt.inTab(
          url,
          (tab) =>
            readScript(tab, "const n = await figma.getNodeByIdAsync(P.id); return n ? n.type : null;", {
              id: eff.args["nodeId"],
            }),
          ctx.noWait === true,
        )
      ).value;
      assertNotSlideDelete(type);
    }
    return writeCall(ctx, rt, name, input, keys);
  }
  // Read: commands of this call run in read class (also without a call context). Lock the target to keep a write call
  // of another agent out of this file while the read runs.
  // A plugin tool with its own fileKey argument needs that file attached (REST tools with fileUrl do not).
  const own = eff.args["fileKey"];
  if (typeof own === "string" && !rt.bridges.has(keyOfRef(own)))
    await rt.attach(fileUrlOf(keyOfRef(own)), ctx.noWait === true);
  await openNamedFiles(ctx, rt, eff.args, keys);
  const r = await watchedRead(
    ctx,
    rt,
    keys,
    () => watchKeys([...namedFiles(eff.args, keys).keys()], rt.bridges.keys()),
    { tool: name, cls: "read", allowedKeys: new Set(), commands: {}, scripts: [] },
    eff.name,
    Object.fromEntries(Object.entries(eff.args).filter(([k]) => k !== "raw")),
    () => callOnTarget(rt, keys.length === 1 ? keys[0] : undefined, name, forwardArgs(name, input)),
  );
  return { data: rt.restSource === "page" ? localImageText(r) : r };
}

/**
 * url with the main key that figma_navigate used for its branch, if any: only the file identity comes from the known
 * URL; the parameters (node-id) stay those of url, never those of another session.
 */
function withKnownMain(context: object, url: string): string {
  const known = knownFileUrl(context, fileKeyOf(url));
  if (known === undefined) return url;
  const k = parseFigmaFileUrl(known);
  const u = parseFigmaFileUrl(url);
  if (k.branchKey === undefined || u.branchKey !== undefined) return url;
  return `https://www.figma.com/design/${k.fileKey}/branch/${k.branchKey}/${new URL(url).search}`;
}

interface ReadOut {
  tree?: CompactNode | null;
  dictionary?: unknown;
  stats?: unknown;
  lines?: string[];
}

/** Text of a figma_cli_read result (json, or outline: one line per node, then the dictionary and the stats). */
export function renderRead(out: ReadOut, format: string): string {
  if (format !== "outline") return JSON.stringify(out);
  if (out.lines !== undefined) return out.lines.join("\n");
  const head =
    out.tree === null || out.tree === undefined
      ? ["(no visible node: the root is hidden; includeHidden: true shows it)"]
      : outline(out.tree);
  return [...head, `dictionary ${JSON.stringify(out.dictionary)}`, `stats ${JSON.stringify(out.stats)}`].join("\n");
}

/** figma_cli_read: compact read in the tab of the file (read class: core readScript, membrane on). */
export async function compactRead(ctx: OpCtx, input: Input): Promise<OpResult> {
  const num = (k: string, d: number, max: number): number => {
    const v = input[k];
    if (v === undefined) return d;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > max)
      throw new CliFailure("USAGE", `"${k}" must be an integer 0..${max}.`);
    return v;
  };
  const detail =
    typeof input["detail"] === "string" ? input["detail"] : input["detail"] === undefined ? "compact" : "?";
  if (!["minimal", "compact", "full", "inspect"].includes(detail))
    throw new CliFailure("USAGE", '"detail" must be minimal, compact, full or inspect.');
  const format = input["format"] ?? "json";
  if (format !== "json" && format !== "outline") throw new CliFailure("USAGE", '"format" must be json or outline.');
  // A ?branch-id= link reads (and queues on) the branch, as the bridge tools do.
  let url = typeof input["url"] === "string" ? input["url"] : undefined; // src/url.ts reads ?branch-id=
  // The bridge runtime only finds the file of a fileKey or of the session; with a url the read goes to the tab queue at
  // once, so --no-wait gives BUSY without a wait for the bridge start.
  // The session file without the bridge runtime: no wait for the bridge start, also with --no-wait.
  if (url === undefined && typeof input["fileKey"] === "string") {
    const k = keyOfRef(input["fileKey"]);
    url = fileUrlOf(k);
  }
  // The session file.
  url ??= sessionFileUrl(ctx.context, ctx.caller);
  if (url === undefined)
    throw new CliFailure("USAGE", "figma_cli_read: give url or fileKey, or open a file with figma_navigate.");
  // One rule for each source of the URL: a branch opened by figma_navigate keeps its main key (also an explicit short url).
  url = withKnownMain(ctx.context, url);
  const P = {
    nodeId: typeof input["nodeId"] === "string" ? input["nodeId"] : null,
    depth: num("depth", 3, 30),
    detail,
    includeHidden: input["includeHidden"] === true,
    dedupe: input["dedupe"] !== false,
    maxNodes: num("maxNodes", 2000, 20000),
    maxText: num("maxText", 200, 5000),
  };
  // --no-wait: a busy file gives BUSY at once, as the core reads do (src/ops.ts runInTab).
  const r = await ctx.tabs.run(
    url,
    OPEN_TIMEOUT_SEC,
    async (tab) => {
      if (detail === "inspect") {
        const { inspectRead } = await import("./figdiff.ts");
        return inspectRead(tab, P.nodeId);
      }
      return (await readScript(tab, COMPACT_SCRIPT, P, { maxBytes: 32 * 1024 * 1024 })) as Record<string, unknown>;
    },
    ctx.noWait === true ? { noWait: true } : {},
  );
  const text = renderRead(r.value, format);
  return { data: { content: [{ type: "text", text }] }, warm: r.warm };
}

/**
 * figma_cli_diff / figma_cli_changelog: figdiff over two sources (src/figdiff.ts): the live file or a branch (read in
 * the Figma page), or a snapshot. With a snapshot on a side, the live side reads only the
 * pages of the snapshot scope, and the diff is limited to the node ids of that scope (nodeId overrides). Read class.
 */
export async function figdiffRun(ctx: OpCtx, input: Input, kind: "diff" | "changelog"): Promise<OpResult> {
  const f = await import("./figdiff.ts");
  const nodeId = input["nodeId"] ?? null;
  if (nodeId !== null && (typeof nodeId !== "string" || !/^I?[0-9]+:[0-9]+(;[0-9]+:[0-9]+)*$/.test(nodeId)))
    throw new CliFailure("USAGE", '"nodeId" must be a node id, for example "12:3".');
  const before = f.parseSource("before", input["before"]);
  const { assertSnapshotAllowed } = await import("../../src/snapshot.ts");
  const after = f.parseSource(
    "after",
    input["after"] ?? (before.kind === "snapshot" ? before.snap.url : f.liveUrl(before.ref)),
  );
  for (const x of [before, after]) if (x.kind === "snapshot") await assertSnapshotAllowed(x.snap);
  const r = await f.compareSources(before, after, kind, nodeId, (src, n) => f.readSource(ctx, src, n));
  const structured = { summary: r.diff.summary, changes: r.changes, before: r.diff.before, after: r.diff.after };
  return { data: { content: [{ type: "text", text: r.text }], structuredContent: structured } };
}

/** Two resource URIs after URL normalisation (dot segments): the upstream normalises before its lookup. */
function sameUri(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return a === b;
  }
}

async function resources(ctx: OpCtx, input: Input): Promise<OpResult> {
  const action = input["action"];
  // The Token Browser view is not served, before the bridge starts.
  if (action === "read" && typeof input["uri"] === "string" && sameUri(input["uri"], TOKEN_BROWSER_URI))
    throw new CliFailure("NOT_SUPPORTED", `${TOKEN_BROWSER_URI}: ${TOKEN_BROWSER_NOT_SUPPORTED}`);
  const rt = await getRuntime(ctx);
  rt.assertTrusted();
  const c = rt.up.client;
  let data: Record<string, unknown>;
  if (action === "list")
    data = { resources: (await c.listResources()).resources.filter((r) => !sameUri(r.uri, TOKEN_BROWSER_URI)) };
  else if (action === "templates") data = { resourceTemplates: (await c.listResourceTemplates()).resourceTemplates };
  else if (action === "read") {
    const uri = input["uri"];
    if (typeof uri !== "string" || uri.length === 0)
      throw new CliFailure("USAGE", 'figma_cli_resources read needs "uri".');
    data = { contents: (await c.readResource({ uri })).contents };
  } else throw new CliFailure("USAGE", "action must be list, templates or read.");
  const summary = JSON.stringify(data).slice(0, 2000);
  return { data: { content: [{ type: "text", text: summary }], structuredContent: data } };
}

/** A page error "USAGE: ..." or "NOT_FOUND: ..." of the host (src/host.ts select) keeps its code. */
export function hostFailure(e: unknown): never {
  const m =
    e instanceof CliFailure && e.code === "SCRIPT_ERROR" ? /\b(USAGE|NOT_FOUND):\s*([^]*)$/.exec(e.message) : null;
  // A refusal after the host switched the page changed the current page: it may have applied.
  if (m !== null)
    throw new CliFailure(
      m[1] as "USAGE" | "NOT_FOUND",
      String(m[2]),
      /the current page is now/.test(String(m[2])) ? { mayHaveApplied: true } : undefined,
    );
  throw e;
}

/**
 * Read check of figma_cli_select_nodes before it saves the batch version: every node is
 * there and all are on one page. The host checks again right before the page and selection change (src/host.ts).
 */
export const SELECT_PAGES_SCRIPT = `
const pages = new Set();
for (const id of P.ids) {
  const n = await figma.getNodeByIdAsync(id);
  if (!n) throw new Error("NOT_FOUND: node " + id);
  // A page, the document or a node outside a page can not be selected (PageNode.selection takes scene nodes).
  if (n.type === "PAGE" || n.type === "DOCUMENT") throw new Error("USAGE: node " + id + " is a " + n.type + "; select layers of one page.");
  let p = n.parent;
  while (p && p.type !== "PAGE") p = p.parent;
  if (!p) throw new Error("USAGE: node " + id + " is not on a page.");
  pages.add(p.id);
}
if (pages.size > 1) throw new Error("USAGE: the nodes are on more than one page (" + [...pages].join(", ") + "); select nodes of one page.");
return [...pages];`;

async function selectNodes(ctx: OpCtx, input: Input): Promise<OpResult> {
  noWaitPrecheck(ctx, SELECT_TOOL.name, input);
  const rt = await getRuntime(ctx);
  rt.assertTrusted();
  const ids = input["nodeIds"];
  if (!Array.isArray(ids) || ids.some((x) => typeof x !== "string"))
    throw new CliFailure("USAGE", '"nodeIds" must be an array of node ids.');
  const keys = targetKeys(input, rt.activeKeyFor(ctx.caller), [...rt.bridges.keys()]);
  if (keys.length !== 1)
    throw new CliFailure("USAGE", "figma_cli_select_nodes: open a file with figma_navigate first, or give fileKey.");
  precheckTargets(keys);
  const key = keys[0] as string;
  // one hold of the tab queue of the file from the page check to the selection; no page work outside it.
  let msgs: unknown[] = [];
  await rt
    .runCall(
      () =>
        withCall(
          ctx,
          rt,
          [key],
          { tool: SELECT_TOOL.name, cls: "write", allowedKeys: new Set([key]), commands: {}, scripts: [] },
          async () => {
            const { tab, url } = await tabOf(rt, key, ctx.noWait === true);
            const b = rt.bridges.get(key);
            if (b === undefined) throw new CliFailure("INTERNAL", `File ${key} is not attached.`);
            await readScript(tab, SELECT_PAGES_SCRIPT, { ids }).catch(hostFailure);
            // A selection refused after the batch version (a node moved or was deleted meanwhile) keeps that version as the
            // batch version: it was saved before any write of the batch, so the next write reuses it and no second version
            // with the same label exists.
            await withWrite(
              tab,
              { write: true, label: batchLabel(ctx), expectFileKey: key, url },
              "bridge:figma_cli_select_nodes",
              async () => {
                msgs = await rt.select(b, ids as string[]).catch(hostFailure);
                return { data: {}, summary: `selected ${ids.length}` };
              },
            );
          },
        ),
      ctx.noWait === true,
    )
    .catch(hostFailure);
  const sel = msgs.find((m) => (m as { type?: unknown } | null)?.type === "SELECTION_CHANGE") as
    { data?: unknown } | undefined;
  // No SELECTION_CHANGE: the selection was already these nodes (all found, all on one page; a repeated id counts once).
  const data = { success: true, fileKey: key, selection: sel?.data ?? { count: new Set(ids).size, unchanged: true } };
  return { data: { content: [{ type: "text", text: JSON.stringify(data) }] } };
}

const TOOLS: ToolDef[] = pinnedTools().tools;

/** Runners of the own tools, in the order of OWN_TOOLS (src/own-tools.ts, also used by src/meta.ts). */
const OWN_RUNS: Record<string, OpDef["run"]> = {
  [SELECT_TOOL.name]: (ctx, input) => selectNodes(ctx, input),
  [RESOURCES_TOOL.name]: (ctx, input) => resources(ctx, input),
  [READ_TOOL.name]: (ctx, input) => compactRead(ctx, input),
  [DIFF_TOOL.name]: (ctx, input) => figdiffRun(ctx, input, "diff"),
  [CHANGELOG_TOOL.name]: (ctx, input) => figdiffRun(ctx, input, "changelog"),
};
const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

/**
 * The bridge and own tools with their handlers. The metadata comes from the light table compatMeta() only (one source;
 *).
 */
export const COMPAT_OPS: OpDef[] = compatMeta().map((m) => ({
  ...m,
  run: TOOL_BY_NAME.has(m.id)
    ? (ctx: OpCtx, input: Input) => runBridgeTool(ctx, m.id, input)
    : (OWN_RUNS[m.id] ?? (() => Promise.reject(new CliFailure("INTERNAL", `No runner for ${m.id}.`)))),
}));
