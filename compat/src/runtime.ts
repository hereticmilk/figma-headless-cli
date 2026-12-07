// Bridge runtime inside the daemon process (one per browser context): the pinned upstream figma-console-mcp child,
// and for each attached file one ui.html page plus the code.js host in the Figma tab. Started by the first bridge
// operation (no lifecycle hook in the core is needed: it is keyed by ctx.context and stops with the process).
//
// Message path (FCM/src/core/websocket-server.ts:13): upstream <-WebSocket-> ui.html page <-Node relay-> code.js host.
// The UI page has no real network: page.route and page.routeWebSocket give it only our upstream port, through Node
// (the browser never connects to localhost; the host-resolver rule of the core stays as it is).
// Classes: every plugin command runs through the core evalInTab in the queue of its tab. A command runs in write
// class only when a write call is in flight for that file key (set by src/ops.ts after the core withWrite checks);
// every other command (events, FILE_INFO, read tools, a command routed to another file) runs in read class with the
// edit hold of the core, so an edit is prevented (READ_VIOLATION).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Page, WebSocketRoute } from "playwright-core";
import WebSocket from "ws";
import { CliFailure } from "../../src/errors.ts";
import type { OpCtx } from "../../src/ops.ts";
import { markNeedsToken, type NeedsTokenWatch } from "./needs-token.ts";
import { toolHome } from "../../src/paths.ts";
import { restToken } from "../../src/rest.ts";
import { imagesDir, pageRead, startEmulator, type Emulator } from "./rest-emulator.ts";
import { parseFigmaUrl } from "../../src/url.ts";
import {
  assertNotFailStopped,
  closeTab,
  evalInTab,
  failStop,
  fileKeyOf,
  KeyedQueue,
  withTimeout,
  type RunInTab,
  type Tab,
} from "../../src/tabs.ts";
import { buildHostInstall, patchUiHtml, uiUrlAllowed } from "./host.ts";
import {
  UPSTREAM_CAPABILITIES,
  assertSafePort,
  findAdvertisedPort,
  pluginFile,
  startUpstream,
  upstreamStateDir,
  type Upstream,
} from "./upstream.ts";

export const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
export const COMMAND_TIMEOUT_SEC = 300;
export const OPEN_TIMEOUT_SEC = 90;

/**
 * Edit hold for a read-class command: only for script text (EXECUTE_CODE). The typed commands are the code of the
 * pinned code.js and run like the core named reads (membrane on, no hold): Figma's engine itself sends node changes on
 * some reads, and a hold turned them into a false READ_VIOLATION (figma_lint_design, figma_get_annotations, ...).
 * A read without the hold does not run undo.
 */
export function readHold(type: string): boolean {
  return type === "EXECUTE_CODE";
}

/** One line per plugin command: <tool home>/compat/relay-<date>.jsonl (command types and results, no arguments). */
export function relayLog(entry: Record<string, unknown>): void {
  try {
    const dir = path.join(toolHome(), "compat");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(
      path.join(dir, `relay-${new Date().toISOString().slice(0, 10)}.jsonl`),
      `${JSON.stringify(entry)}\n`,
      {
        mode: 0o600,
      },
    );
  } catch {
    // the log is a debug aid: a failure does not stop the command
  }
}

export interface CallCtx {
  tool: string;
  cls: "read" | "write";
  /** A confirmed gate (owner's words where needed): plugin commands get the raw figma (host mode "gate"). */
  gate?: boolean;
  /** Write calls: the file keys that passed the core write checks for this call. */
  allowedKeys: ReadonlySet<string>;
  /** Plugin commands seen for this call: type -> count. */
  commands: Record<string, number>;
  /** sha256 of EXECUTE_CODE scripts (saved by the core saveScript). */
  scripts: string[];
  /** The file keys whose tab queue this call holds from its start to its end. */
  held?: ReadonlySet<string>;
  /**
   * Page work runs in order within each held file and in parallel across files to avoid upstream timeouts.
   */
  chains?: Map<string, Promise<unknown>>;
  /** True after the call returned: its late page work goes through the tab queue, not the held chain. */
  ended?: boolean;
}

export interface FileBridge {
  key: string;
  url: string;
  ui: Page | undefined;
  hostPage: Page | undefined;
  busy: number;
  wakePending: boolean;
  /** Plugin commands seen since attach (for the parity suite). */
  log: { type: string; cls: string; ok: boolean; ms: number }[];
  /** The DOCUMENT_CHANGE entries of this file (at most CHANGE_BUFFER), for figma_get_design_changes. */
  changes?: DocChange[];
  /** The install id of the host at the last figma_get_design_changes (a new id: a new baseline). */
  installId?: string;
  /** A new baseline not yet said in an answer (baselineReset). */
  resetAt?: number;
  /** Drains of the host outbox in progress (wake), for figma_watch_console. */
  relaying?: number;
  /** The last console entries of code.js of this file (CONSOLE_CAPTURE, at most CONSOLE_RING), for figma_watch_console. */
  consoleRing?: ConsoleEntry[];
}

/** A change entry as the upstream buffers it (figma-console-mcp 2.5.1 dist/core/websocket-server.js:449-455). */
export interface DocChange {
  hasStyleChanges: boolean;
  hasNodeChanges: boolean;
  changedNodeIds: string[];
  changeCount: number;
  timestamp: number;
}

/** The size of the change buffer of a file (the upstream: documentChangeBufferSize = 200, websocket-server.js:154). */
export const CHANGE_BUFFER = 200;

/** The buffer entry of a DOCUMENT_CHANGE message, as the upstream makes it (websocket-server.js:449-455). */
export function docChange(m: unknown): DocChange | undefined {
  const x = m as { type?: unknown; data?: Record<string, unknown> } | null;
  if (x === null || typeof x !== "object" || x.type !== "DOCUMENT_CHANGE" || !x.data) return undefined;
  const d = x.data;
  return {
    hasStyleChanges: d["hasStyleChanges"] === true,
    hasNodeChanges: d["hasNodeChanges"] === true,
    changedNodeIds: Array.isArray(d["changedNodeIds"]) ? (d["changedNodeIds"] as string[]) : [],
    changeCount: typeof d["changeCount"] === "number" ? d["changeCount"] : 0,
    timestamp: typeof d["timestamp"] === "number" ? d["timestamp"] : Date.now(),
  };
}

/** A console entry as the upstream stores it (figma-console-mcp 2.5.1 dist/core/websocket-server.js:516-528). */
export interface ConsoleEntry {
  timestamp: number;
  level: string;
  message: string;
  args: unknown[];
  source: "plugin";
}

/** One figma_watch_console in flight: the file and the entries that arrived for it. */
export interface ConsoleWatch {
  key: string;
  entries: ConsoleEntry[];
}

export const CONSOLE_RING = 1000;

/** The entry of a CONSOLE_CAPTURE message of code.js (code.js:61-67), else undefined. */
export function consoleEntry(m: unknown): ConsoleEntry | undefined {
  const d = m as { type?: unknown; level?: unknown; message?: unknown; args?: unknown; timestamp?: unknown } | null;
  if (d === null || typeof d !== "object" || d.type !== "CONSOLE_CAPTURE") return undefined;
  return {
    timestamp: typeof d.timestamp === "number" ? d.timestamp : Date.now(),
    level: typeof d.level === "string" ? d.level : "log",
    message: typeof d.message === "string" ? d.message.substring(0, 1000) : String(d.message),
    args: Array.isArray(d.args) ? d.args.slice(0, 10) : [],
    source: "plugin",
  };
}

type PluginMsg = { type?: unknown; requestId?: unknown; code?: unknown } & Record<string, unknown>;

/** Valid close code for a WebSocket close frame (1000 or 3000-4999). */
export function closeCode(code: number | undefined): number {
  return code === 1000 || (code !== undefined && code >= 3000 && code <= 4999) ? code : 1000;
}

export function failureText(e: unknown): string {
  if (e instanceof CliFailure) return `${e.code}: ${e.message}`;
  return e instanceof Error ? e.message : String(e);
}

/**
 * A page read of the REST emulator (no token): inside a bridge call that holds the file it runs on the held queue
 * (BridgeRuntime.inTab), else through the tab queue of the file. A bridge call waits for its upstream REST answer, so a
 * read through the queue would wait for its own call.
 */
export function emulatorPageRead<T>(
  ctx: OpCtx,
  rt: BridgeRuntime | undefined,
  url: string,
  fn: (tab: Tab) => Promise<T>,
): Promise<T> {
  const run = rt !== undefined ? rt.inTab(url, fn) : ctx.tabs.run(url, OPEN_TIMEOUT_SEC, fn);
  return run.then((r) => r.value);
}

export class BridgeRuntime {
  readonly bridges = new Map<string, FileBridge>();
  readonly calls = new Map<string, CallCtx>();
  /** The active file of the upstream (one for all callers); compat/src/ops.ts callOnTarget switches it. */
  upstreamActive: string | undefined;
  /** One bridge call at a time; true while one runs. */
  readonly serial = new KeyedQueue();
  callActive = false;
  /** the time limit of each call into a UI page or a host page (evaluate, close). */
  pageCallMs = 10_000;
  /** the longest wait of a call for its started page work (each page command has its own limit). */
  drainMs = (COMMAND_TIMEOUT_SEC + 30) * 1000;

  /**
   * One call into the UI page of the file with a time limit. A UI page that misses it is closed (its socket is
   * ours: retired) and opened again at the next attach; a close that misses the limit too stops the daemon.
   */
  private async uiCall(b: FileBridge, ui: Page, fn: (ui: Page) => Promise<unknown>): Promise<void> {
    try {
      await withTimeout(fn(ui), this.pageCallMs, "UI page call");
    } catch (e) {
      if (!(e instanceof Error && /^TIMEOUT UI page call/.test(e.message))) throw e;
      this.retired.add(ui);
      if (b.ui === ui) b.ui = undefined;
      const closed = await withTimeout(ui.close(), this.pageCallMs, "UI page close").then(
        () => true,
        () => ui.isClosed(),
      );
      if (!closed) failStop(`the UI page of file ${b.key} did not close within ${this.pageCallMs} ms`);
      throw new CliFailure(
        "PLUGIN_API_UNAVAILABLE",
        `The UI page of file ${b.key} did not answer within ${this.pageCallMs} ms; it was closed and opens again at the next call.`,
      );
    }
  }

  /** One drain of the host outbox with a time limit; a host tab that misses it is closed (fail-stop if not). */
  private async drainHost(b: FileBridge, page: Page): Promise<unknown[]> {
    try {
      return await withTimeout(
        page.evaluate<unknown[]>("globalThis.__figmaCompatHost ? globalThis.__figmaCompatHost.drain() : []"),
        this.pageCallMs,
        "host drain",
      );
    } catch (e) {
      if (e instanceof Error && /^TIMEOUT host drain/.test(e.message)) {
        const tab = this.ctx.tabs.list().find((t) => t.page === page);
        if (tab !== undefined) await closeTab(tab);
        else if (
          !(await withTimeout(page.close(), this.pageCallMs, "host close").then(
            () => true,
            () => page.isClosed(),
          ))
        )
          failStop(`the tab of file ${b.key} did not close within ${this.pageCallMs} ms`);
      }
      return [];
    }
  }

  /**
   * Runs one bridge call (one upstream call at a time in the daemon). noWait (--no-wait): BUSY when a call runs or
   * waits.
   */
  runCall<T>(fn: () => Promise<T>, noWait = false): Promise<T> {
    if (noWait && this.serial.queued("call") > 0)
      return Promise.reject(
        new CliFailure("BUSY", `The bridge is busy: ${this.serial.queued("call")} call(s) running or queued.`, {
          queued: this.serial.queued("call"),
        }),
      );
    return this.serial.run("call", async () => {
      // Also after the wait for the running call: no call starts after a fail-stop.
      assertNotFailStopped();
      this.callActive = true;
      try {
        return await fn();
      } finally {
        this.callActive = false;
      }
    });
  }

  /** Work that a call can start (attach, UI reload): inside the running call at once, else as a call of its own. */
  private inCallOrQueued<T>(fn: () => Promise<T>): Promise<T> {
    return this.callActive ? fn() : this.runCall(fn);
  }

  /**
   * Runs fn in the tab of url: on the queue that the current call of that file holds (one page work after the
   * other), else through the tab queue of the file.
   */
  inTab<T>(url: string, fn: (tab: Tab) => Promise<T>, noWait = false): Promise<RunInTab<T>> {
    const call = this.calls.get(fileKeyOf(url));
    if (call?.held?.has(fileKeyOf(url)) !== true || call.ended === true)
      return this.ctx.tabs.run(url, OPEN_TIMEOUT_SEC, fn, noWait ? { noWait: true } : {});
    const key = fileKeyOf(url);
    call.chains ??= new Map();
    const run = (call.chains.get(key) ?? Promise.resolve()).then(() =>
      this.ctx.tabs.run(url, OPEN_TIMEOUT_SEC, fn, { heldQueue: true }),
    );
    call.chains.set(
      key,
      run.catch(() => undefined),
    );
    return run;
  }
  /**
   * The file of the last figma_navigate, per caller (X-Figma-Headless-Cli-Caller): with one shared
   * active file, agent B's figma_navigate between agent A's navigate and write would move A's write to B's file.
   */
  activeKeyFor(caller: string | undefined): string | undefined {
    const url = sessionFileUrl(this.ctx.context, caller);
    return url === undefined ? undefined : fileKeyOf(url);
  }
  setActiveKey(caller: string | undefined, key: string, url = `https://www.figma.com/design/${key}/`): void {
    setSessionFile(this.ctx.context, caller, url);
  }
  /** The file of the last successful audit of each caller (its panel refresh uses it). */
  readonly auditFiles = new Map<string, string>();
  private readonly hostBound = new WeakSet<Page>();
  private codeJs: string | undefined;
  private readonly ctx: OpCtx;
  readonly up: Upstream;
  readonly port: number;
  /** Working folder of the upstream child (relative output paths resolve here). */
  cwd = "";
  /** REST source of the upstream child: the token, the page REST emulator (no token), or none (mode token, no token). */
  restSource: "token" | "page" | "none" = "none";
  /** Bridge reads in flight; the REST emulator marks them when it gives a NEEDS_TOKEN answer (watchNeedsToken). */
  readonly needsTokenWatch: Set<NeedsTokenWatch>;
  /** NEEDS_TOKEN refusals that stay for this runtime: "<tool>|<file keys>" -> message (watchNeedsToken). */
  readonly needsTokenSticky = new Map<string, string>();
  /** Set when another local client replaced a connection of ours on the upstream port. */
  compromised: string | undefined;
  private readonly retired = new WeakSet<object>();

  constructor(ctx: OpCtx, up: Upstream, port: number, needsTokenWatch = new Set<NeedsTokenWatch>()) {
    this.ctx = ctx;
    this.up = up;
    this.port = port;
    this.needsTokenWatch = needsTokenWatch;
  }

  /**
   * Calls an upstream tool. Long tools (imports, exports) get 10 minutes; progress resets the timer. With timeoutMs
   * (a wait with its own deadline): at most that time, also with progress (MCP SDK RequestOptions maxTotalTimeout).
   */
  async callUpstream(
    name: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    // Right before each upstream call: no call after a replaced connection.
    this.assertTrusted();
    return await this.up.client.callTool(
      { name, arguments: args },
      timeoutMs !== undefined
        ? { timeout: timeoutMs, maxTotalTimeout: timeoutMs }
        : { timeout: 600_000, resetTimeoutOnProgress: true },
    );
  }

  /** Text of an upstream tool result (all text blocks). */
  static text(r: Record<string, unknown>): string {
    const c = r["content"];
    return Array.isArray(c)
      ? c
          .map((b) =>
            b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string"
              ? (b as { text: string }).text
              : "",
          )
          .join("\n")
      : "";
  }

  /** Opens the file headless (if needed), installs the host, opens its UI page, waits until the upstream lists it. */
  private readonly attaching = new Map<string, Promise<FileBridge>>();

  /** One open per file at a time (two parallel opens made two UI pages; the upstream replaced the first). */
  /** noWait (--no-wait): the tab open of the attach is BUSY when the file queue is busy. */
  attach(url: string, noWait = false): Promise<FileBridge> {
    const key = fileKeyOf(url);
    const cur = this.attaching.get(key);
    if (cur !== undefined) {
      // --no-wait: no wait for an attach of the same file in progress.
      if (noWait) return Promise.reject(new CliFailure("BUSY", `The file ${key} is busy: its bridge attach runs.`));
      return cur;
    }
    const p = this.attachOnce(url, noWait).finally(() => this.attaching.delete(key));
    this.attaching.set(key, p);
    return p;
  }

  private async attachOnce(url: string, noWait = false): Promise<FileBridge> {
    const key = fileKeyOf(url);
    let b = this.bridges.get(key);
    const fresh = b === undefined;
    if (b === undefined) {
      b = { key, url, ui: undefined, hostPage: undefined, busy: 0, wakePending: false, log: [] };
      this.bridges.set(key, b);
    }
    const bridge = b;
    try {
      await this.inTab(url, (tab) => this.ensureHost(bridge, tab), noWait);
      if (bridge.ui === undefined || bridge.ui.isClosed()) {
        // The upstream makes a newly registered file its active file: register under the lock of the active file, so
        // that no call of another file runs while the upstream switches.
        await this.inCallOrQueued(() => this.openAndList(bridge, key));
      }
    } catch (e) {
      // A first open that failed is not an attached file: allFiles and the keyless watch must not name it.
      if (fresh && this.bridges.get(key) === bridge && (bridge.ui === undefined || bridge.ui.isClosed()))
        this.bridges.delete(key);
      throw e;
    }
    return bridge;
  }

  private async openAndList(bridge: FileBridge, key: string): Promise<void> {
    {
      await this.openUi(bridge);
      try {
        await this.waitListed(key);
      } catch (e) {
        // A UI page that the upstream did not list must not count as attached: close it, so that a retry opens and
        // checks the connection again.
        const ui = bridge.ui;
        bridge.ui = undefined;
        if (ui !== undefined) {
          // One close with a limit; a close that does not end stops the daemon.
          this.retired.add(ui);
          const closed = await withTimeout(ui.close(), this.pageCallMs, "UI page close").then(
            () => true,
            () => ui.isClosed(),
          );
          if (!closed) failStop(`the UI page of file ${key} did not close within ${this.pageCallMs} ms`);
        }
        throw e;
      }
    }
  }

  private async waitListed(key: string): Promise<void> {
    const t0 = Date.now();
    while (Date.now() - t0 < 30_000) {
      // One deadline of 30 s, also for each call (a call had 10 minutes).
      const r = await this.callUpstream("figma_list_open_files", {}, Math.max(1, 30_000 - (Date.now() - t0)));
      if (BridgeRuntime.text(r).includes(key)) return;
      await new Promise((res) => setTimeout(res, 250));
    }
    throw new CliFailure("PLUGIN_API_UNAVAILABLE", `The upstream server did not list file ${key} within 30 s.`);
  }

  /** A failed background wake: logged; the UI page is closed and the next call opens it again. */
  private logWakeError(key: string, e: unknown): void {
    console.error(
      `[${new Date().toISOString()}] wake of file ${key} failed: ${e instanceof Error ? e.message : String(e)}`,
    );
  }

  private async ensureHost(b: FileBridge, tab: Tab): Promise<void> {
    if (b.hostPage === tab.page && !tab.page.isClosed()) return;
    if (!this.hostBound.has(tab.page)) {
      // The bridge of the file now, not the one of the first install: a failed first open drops its entry.
      const key = b.key;
      // Three page call limits (Playwright waits for exposeBinding
      // without a timeout); on a timeout the tab closes (a close that does not end stops the daemon).
      await withTimeout(
        tab.page.exposeBinding("__figmaCompatWake", () => {
          const cur = this.bridges.get(key);
          // A failed background wake is logged, not an unhandled rejection: the UI page is
          // closed and the next call opens it again.
          if (cur !== undefined) this.wake(cur).catch((e: unknown) => this.logWakeError(key, e));
        }),
        this.pageCallMs * 3,
        "host binding",
      ).catch(async (e: unknown) => {
        if (e instanceof Error && e.message.startsWith("TIMEOUT host binding")) {
          // A binding that Chrome does not install blocks the whole browser context in Playwright: the daemon stops (fail-stop), the next call starts a new browser.
          failStop(`Chrome did not install the host binding for file ${key} within ${this.pageCallMs * 3} ms`);
          await closeTab(tab);
          throw new CliFailure(
            "PLUGIN_API_UNAVAILABLE",
            `The tab of file ${key} did not answer the host binding; it was closed.`,
          );
        }
        throw e;
      });
      this.hostBound.add(tab.page);
    }
    this.codeJs ??= pluginFile("code.js");
    const out = await evalInTab(tab, {
      code: buildHostInstall(this.codeJs),
      cls: "read",
      // The pinned code.js loads like a typed command: membrane on, no hold (with the hold, the
      // engine frames during the load of the grown test file gave READ_VIOLATION and figma_navigate failed).
      hold: readHold("HOST_INSTALL"),
      maxBytes: 1024 * 1024,
      timeoutSec: 120,
    });
    const r = out.result as { loadError?: string | null; installId?: string } | null;
    if (r?.loadError) throw new CliFailure("SCRIPT_ERROR", `code.js did not load in the page: ${r.loadError}`);
    if (typeof r?.installId === "string") this.noteInstall(b, r.installId);
    b.hostPage = tab.page;
  }

  private async openUi(b: FileBridge): Promise<void> {
    const port = this.port;
    // A new page that Chrome does not give within the limit: the browser hangs, the daemon stops.
    const page = await withTimeout(this.ctx.context.newPage(), this.pageCallMs * 3, "UI page open").catch(
      (e: unknown) => {
        if (e instanceof Error && e.message.startsWith("TIMEOUT UI page open"))
          failStop(`Chrome did not open a UI page for file ${b.key} within ${this.pageCallMs * 3} ms`);
        throw e;
      },
    );
    try {
      // Three page call limits for the setup (Playwright waits for
      // exposeBinding and setContent without a timeout, and a hung Chrome held the shared bridge queue).
      await withTimeout(this.setupUi(page, b, port), this.pageCallMs * 3, "UI page setup");
    } catch (e) {
      // A page whose setup failed is not attached: close it, so that a retry does not leave a second page. One
      // close with the page call limit.
      const closed = await withTimeout(page.close(), this.pageCallMs, "UI page close").then(
        () => true,
        () => page.isClosed(),
      );
      if (!closed) failStop(`a UI page of file ${b.key} did not close within ${this.pageCallMs} ms`);
      throw e;
    }
    b.ui = page;
  }

  private async setupUi(page: Page, b: FileBridge, port: number): Promise<void> {
    await page.route("**/*", async (route) => {
      const req = route.request();
      if (!uiUrlAllowed(req.url(), port, ["http:"])) return route.abort("blockedbyclient");
      const u = new URL(req.url());
      try {
        const r = await fetch(`http://127.0.0.1:${port}${u.pathname}${u.search}`, { method: req.method() });
        return await route.fulfill({
          status: r.status,
          headers: {
            "content-type": r.headers.get("content-type") ?? "application/json",
            "access-control-allow-origin": "*",
          },
          body: Buffer.from(await r.arrayBuffer()),
        });
      } catch {
        return route.abort("connectionrefused");
      }
    });
    await page.routeWebSocket(/.*/, (ws) => this.pipeWs(ws, b, page));
    await page.exposeBinding("__compatToPlugin", (_src, msg: unknown) => {
      void this.fromUi(b, msg as PluginMsg);
    });
    await page.setContent(patchUiHtml(pluginFile("ui.html"), port), { waitUntil: "load" });
  }

  private pipeWs(route: WebSocketRoute, b: FileBridge, page: Page): void {
    if (!uiUrlAllowed(route.url(), this.port, ["ws:"])) {
      void route.close({ code: 1008, reason: "figma-headless-cli: only the compat upstream port" });
      return;
    }
    const node = new WebSocket(`ws://127.0.0.1:${this.port}`);
    const queue: string[] = [];
    route.onMessage((m) => {
      const s = typeof m === "string" ? m : m.toString("utf8");
      if (node.readyState === WebSocket.OPEN) node.send(s);
      else queue.push(s);
    });
    node.on("open", () => {
      for (const s of queue.splice(0)) node.send(s);
    });
    node.on("message", (d: WebSocket.RawData) => {
      const s = Array.isArray(d) ? Buffer.concat(d).toString("utf8") : Buffer.from(d as Buffer).toString("utf8");
      route.send(s);
    });
    node.on("close", (code: number, reason: Buffer) => {
      this.onUpstreamClose(b, code, reason.toString("utf8"), this.retired.has(page) || page.isClosed());
      void route.close({ code: closeCode(code), reason: reason.toString("utf8") }).catch(() => undefined);
    });
    node.on("error", () => {
      void route.close({ code: 1000, reason: "upstream error" }).catch(() => undefined);
    });
    route.onClose((code, reason) => {
      if (node.readyState === WebSocket.OPEN || node.readyState === WebSocket.CONNECTING)
        node.close(closeCode(code), reason ?? "");
    });
  }

  /** A plugin command from ui.html: run it in the class of the call in flight for this file (default read). */
  async fromUi(b: FileBridge, msg: PluginMsg): Promise<void> {
    const call = this.calls.get(b.key);
    const cls = call?.cls ?? "read";
    const type = typeof msg.type === "string" ? msg.type : "?";
    const t0 = Date.now();
    if (call !== undefined) call.commands[type] = (call.commands[type] ?? 0) + 1;
    try {
      this.assertTrusted();
      if (cls === "write" && !call?.allowedKeys.has(b.key))
        throw new CliFailure(
          "DENIED_FILE",
          `Write command ${type} reached file ${b.key}, which this call did not prove.`,
        );
      if (cls === "write" && type === "EXECUTE_CODE" && typeof msg.code === "string")
        call?.scripts.push((await import("../../src/policy.ts")).saveScript(msg.code));
      const out = await this.inTab(b.url, async (tab) => {
        // The command waited in the queue of the tab; its call may have ended meanwhile (an upstream timeout): then it
        // must not run with the old call context. Checked right before the dispatch.
        // The context stays in this.calls until the started work drains, so also call.ended.
        // Checked again after the host install and just before each send of the script.
        const live = (): void => {
          if (call !== undefined && (call.ended === true || this.calls.get(b.key) !== call))
            throw new CliFailure(
              "BUSY",
              `Command ${type} of ${call.tool} waited in the file queue until its call ended; not run.`,
            );
        };
        live();
        await this.ensureHost(b, tab);
        live();
        b.busy++;
        try {
          const mode = cls === "write" && call?.gate === true ? "gate" : cls;
          const code = `return await globalThis.__figmaCompatHost.dispatch(${JSON.stringify(msg)}, ${JSON.stringify(mode)});`;
          const r = await evalInTab(
            tab,
            cls === "read"
              ? {
                  code,
                  cls: "read",
                  hold: readHold(type),
                  maxBytes: MAX_MESSAGE_BYTES,
                  timeoutSec: COMMAND_TIMEOUT_SEC,
                  beforeSend: live,
                }
              : {
                  code,
                  cls: "write",
                  expectFileKey: b.key,
                  maxBytes: MAX_MESSAGE_BYTES,
                  timeoutSec: COMMAND_TIMEOUT_SEC,
                  beforeSend: live,
                },
          );
          const msgs = (r.result ?? []) as unknown[];
          this.captureMsgs(b, msgs); // while busy
          return msgs;
        } finally {
          b.busy--;
        }
      });
      b.log.push({ type, cls, ok: true, ms: Date.now() - t0 });
      relayLog({
        time: new Date().toISOString(),
        file: b.key,
        tool: call?.tool ?? null,
        type,
        cls,
        ok: true,
        ms: Date.now() - t0,
      });
      await this.toUi(b, out.value);
    } catch (e) {
      b.log.push({ type, cls, ok: false, ms: Date.now() - t0 });
      relayLog({
        time: new Date().toISOString(),
        file: b.key,
        tool: call?.tool ?? null,
        type,
        cls,
        ok: false,
        ms: Date.now() - t0,
        error: failureText(e).slice(0, 300),
      });
      await this.rejectInUi(b, msg.requestId, failureText(e));
    } finally {
      // fromUi runs without a wait (the UI socket handler): a failed deferred wake is logged, never a rejection that
      // stops the daemon.
      if (b.wakePending) await this.wake(b).catch((e: unknown) => this.logWakeError(b.key, e));
    }
  }

  /** Runs a host method in the tab of the file (read class, membrane, no hold) and forwards the messages it posts. */
  private async hostCall(b: FileBridge, code: string, write: boolean): Promise<unknown[]> {
    return (await this.hostCallFull(b, code, write)).msgs;
  }

  /** hostCall with the install id of the host, for a host method that returns { installId, msgs }. */
  private async hostCallFull(
    b: FileBridge,
    code: string,
    write: boolean,
    /** The forward to the UI page is a signal only: its failure does not fail the call. */
    forwardBestEffort = false,
  ): Promise<{ msgs: unknown[]; installId?: string }> {
    this.assertTrusted();
    const out = await this.inTab(b.url, async (tab) => {
      await this.ensureHost(b, tab);
      b.busy++;
      try {
        const r = await evalInTab(
          tab,
          write
            ? {
                code,
                cls: "write",
                expectFileKey: b.key,
                maxBytes: MAX_MESSAGE_BYTES,
                timeoutSec: COMMAND_TIMEOUT_SEC,
              }
            : { code, cls: "read", hold: false, maxBytes: MAX_MESSAGE_BYTES, timeoutSec: COMMAND_TIMEOUT_SEC },
        );
        const res = r.result;
        const full =
          res !== null && typeof res === "object" && !Array.isArray(res)
            ? (res as { msgs?: unknown[]; installId?: string })
            : { msgs: (res ?? []) as unknown[] };
        const msgs = full.msgs ?? [];
        this.captureMsgs(b, msgs); // while busy
        return { msgs, ...(typeof full.installId === "string" ? { installId: full.installId } : {}) };
      } finally {
        b.busy--;
      }
    }).catch(async (e: unknown) => {
      // A host method that failed may have posted state (a select refused after its page switch): deliver it.
      if (b.wakePending) await this.wake(b);
      throw e;
    });
    const fwd = this.toUi(b, out.value.msgs);
    await (forwardBestEffort ? fwd.catch(() => undefined) : fwd);
    if (b.wakePending) await this.wake(b);
    return out.value;
  }

  /**
   * The host diffs its snapshot now; its DOCUMENT_CHANGE events go to the buffer of the file
   * (captureMsgs), and all events also go to the upstream (a cache signal; METADATA_CHANGE for its version tools).
   * Returns the install id of the host.
   */
  async readChanges(b: FileBridge): Promise<string> {
    const r = await this.hostCallFull(b, "return await globalThis.__figmaCompatHost.changes();", false, true);
    return r.installId ?? "";
  }

  /**
   * the host sends the selection and the page now (at the start of a bridge call on the file). Also after a
   * reload of the tab: the host call installs the host in the open tab first.
   */
  async announce(key: string): Promise<unknown[]> {
    const b = this.bridges.get(key);
    if (b === undefined) return [];
    // The forward to the UI page is a signal only; the messages are the host state of this moment.
    return (await this.hostCallFull(b, "return globalThis.__figmaCompatHost.announce();", false, true)).msgs;
  }

  /**
   * one rule for a new baseline. The install id of the host is kept at each install and at each change read; an
   * id that differs from the last one is a new baseline (a reload or a reopen), said one time with baselineReset.
   */
  noteInstall(b: FileBridge, id: string): void {
    if (b.installId !== undefined && id !== b.installId) b.resetAt ??= Date.now();
    b.installId = id;
  }

  /**
   * Sets the selection of the file by node ids (write class: a selection change sends a multiplayer frame). Inside a
   * call that holds the file it runs on the held queue.
   */
  async select(b: FileBridge, ids: string[]): Promise<unknown[]> {
    const msgs = await this.hostCall(
      b,
      `return await globalThis.__figmaCompatHost.select(${JSON.stringify(ids)});`,
      true,
    );
    await new Promise((r) => setTimeout(r, 300));
    return msgs;
  }

  /**
   * Reloads the UI page under the attach lock of the file: an attach of the same
   * file during the reload waits for it and opens no second UI page (the upstream would replace the first socket).
   */
  private reloadUi(b: FileBridge, old: Page): void {
    const key = b.key;
    const prev = this.attaching.get(key);
    const p: Promise<FileBridge> = (async () => {
      if (prev !== undefined) await prev.catch(() => undefined);
      await new Promise((r) => setTimeout(r, 200));
      // One close with the page call limit; a close that does not end stops the daemon.
      this.retired.add(old);
      const closed = await withTimeout(old.close(), this.pageCallMs, "UI page close").then(
        () => true,
        () => old.isClosed(),
      );
      if (!closed) {
        failStop(`the old UI page of file ${key} did not close within ${this.pageCallMs} ms`);
        throw new CliFailure("BUSY", `The old UI page of file ${key} did not close; the daemon stops.`);
      }
      if (b.ui === undefined || b.ui.isClosed()) await this.inCallOrQueued(() => this.openAndList(b, key));
      return b;
    })().finally(() => {
      if (this.attaching.get(key) === p) this.attaching.delete(key);
    });
    p.catch(() => undefined);
    this.attaching.set(key, p);
  }

  /** Delivers plugin messages to ui.html as window "message" events. */
  /** The figma_watch_console calls in flight (they collect the console of their file without a lock). */
  readonly consoleWatches = new Set<ConsoleWatch>();

  /**
   * Keeps the console entries of plugin messages for figma_watch_console and the DOCUMENT_CHANGE entries for
   * figma_get_design_changes. Called where the messages leave the
   * page, while the file still counts as busy or relaying, so a watch never ends between the page and this point.
   */
  captureMsgs(b: FileBridge, msgs: unknown[]): void {
    for (const m of msgs) {
      // the change buffer of the file, as the upstream keeps it (websocket-server.js:446-459).
      const doc = docChange(m);
      if (doc !== undefined) {
        const buf = (b.changes ??= []);
        buf.push(doc);
        if (buf.length > CHANGE_BUFFER) buf.shift();
      }
      const ce = consoleEntry(m);
      if (ce === undefined) continue;
      const ring = (b.consoleRing ??= []);
      ring.push(ce);
      if (ring.length > CONSOLE_RING) ring.shift();
      for (const w of this.consoleWatches) if (w.key === b.key && w.entries.length < 100_000) w.entries.push(ce);
    }
  }

  /** The last SELECTION_CHANGE and PAGE_CHANGE state sent to each UI page. */
  private readonly uiState = new WeakMap<Page, Map<string, string>>();

  async toUi(b: FileBridge, msgs: unknown[]): Promise<void> {
    for (const m of msgs) {
      const c = (m as { __compat?: unknown } | null)?.__compat;
      if (c !== undefined) {
        // showUI a second time = the plugin reloads its UI (RELOAD_UI, code.js:4343-4360): reload the UI page.
        if (c === "showUI" && ((m as { count?: number }).count ?? 1) > 1 && b.ui !== undefined) {
          const old = b.ui;
          this.retired.add(old);
          b.ui = undefined;
          this.reloadUi(b, old);
        }
        continue;
      }
      if (b.ui === undefined || b.ui.isClosed()) continue;
      // The upstream makes the sender of SELECTION_CHANGE or PAGE_CHANGE its active file (2.5.1
      // dist/core/websocket-server.js:492-515), as for a user action. The host posts both at each bridge call: forward
      // them only when the state differs from the last one sent to this UI page.
      const ui = b.ui;
      const kind = (m as { type?: unknown } | null)?.type;
      const state = kind === "SELECTION_CHANGE" || kind === "PAGE_CHANGE" ? stateKey(m) : undefined;
      const last = this.uiState.get(ui) ?? new Map<string, string>();
      if (state !== undefined && last.get(kind as string) === state) continue;
      const message = kind === "SELECTION_CHANGE" ? { type: kind, data: (m as { data: unknown }).data } : m;
      await this.uiCall(b, ui, (page) =>
        page.evaluate((x) => {
          const w = window as unknown as { __compatDecode(v: unknown): unknown };
          window.dispatchEvent(new MessageEvent("message", { data: { pluginMessage: w.__compatDecode(x) } }));
        }, message),
      );
      if (state !== undefined) this.uiState.set(ui, last.set(kind as string, state));
    }
  }

  /** Rejects the pending request of ui.html with the reason (its handler then returns {success:false,error}). */
  async rejectInUi(b: FileBridge, requestId: unknown, reason: string): Promise<void> {
    if (typeof requestId !== "string" || b.ui === undefined || b.ui.isClosed()) return;
    await this.uiCall(b, b.ui, (ui) =>
      ui.evaluate(
        ([id, why]) => {
          const w = window as unknown as Record<string, Map<string, { reject(e: Error): void; timeoutId?: number }>>;
          for (const name of ["__figmaPendingRequests", "__figmaComponentRequests"]) {
            const map = w[name];
            const p = map?.get(id);
            if (p !== undefined) {
              if (p.timeoutId !== undefined) clearTimeout(p.timeoutId);
              map?.delete(id);
              p.reject(new Error(why));
            }
          }
        },
        [requestId, `figma-headless-cli: ${reason}`] as const,
      ),
    ).catch(() => undefined);
  }

  /** Messages that code.js posted outside a command (events): forward them, unless a command is in flight. */
  /**
   * Drains the host outbox of the file now (figma_watch_console at its end: a message that the page queued before the
   * end but whose wake signal came late). False when the host page is gone or the drain failed.
   */
  async flushOutbox(b: FileBridge): Promise<boolean> {
    const page = b.hostPage;
    if (page === undefined || page.isClosed()) return false;
    b.relaying = (b.relaying ?? 0) + 1;
    try {
      // A page that does not answer within 5 s: no drain and the watch reports incomplete.
      const msgs = await Promise.race([
        page.evaluate<unknown[]>("globalThis.__figmaCompatHost ? globalThis.__figmaCompatHost.drain() : []"),
        new Promise<never>((_r, reject) => setTimeout(() => reject(new Error("drain timeout")), 5000).unref()),
      ]);
      this.captureMsgs(b, msgs);
      await this.toUi(b, msgs);
      return true;
    } catch {
      return false;
    } finally {
      b.relaying = (b.relaying ?? 1) - 1;
    }
  }

  async wake(b: FileBridge): Promise<void> {
    if (b.busy > 0) {
      b.wakePending = true;
      return;
    }
    const page = b.hostPage;
    if (page === undefined || page.isClosed()) {
      b.wakePending = false;
      return;
    }
    // relaying covers the drain: a watch that ends now waits until its messages are captured.
    b.relaying = (b.relaying ?? 0) + 1;
    b.wakePending = false;
    try {
      const msgs = await this.drainHost(b, page);
      this.captureMsgs(b, msgs);
      await this.toUi(b, msgs);
    } finally {
      b.relaying = (b.relaying ?? 1) - 1;
    }
  }

  /** A close of an upstream socket: "Replaced by ..." on a socket that we did not retire = another client took the file. */
  onUpstreamClose(b: FileBridge, code: number, reason: string, retired: boolean): void {
    if (!retired && /^Replaced by /.test(reason))
      this.compromised ??= `The upstream connection of file ${b.key} was replaced by another local client (close ${code} "${reason}").`;
  }

  /** Throws INTERNAL after a replaced connection: results could come from another client. Restart the daemon. */
  assertTrusted(): void {
    if (this.compromised !== undefined)
      throw new CliFailure(
        "INTERNAL",
        `${this.compromised} Bridge tools are stopped; restart the daemon (figma-headless-cli session stop).`,
      );
  }

  async close(): Promise<void> {
    for (const b of this.bridges.values()) await b.ui?.close().catch(() => undefined);
    await this.up.close();
  }
}

const runtimes = new WeakMap<object, Promise<BridgeRuntime>>();

/** Port of the upstream: FIGMA_HEADLESS_CLI_COMPAT_PORT or 9461 (never in 9223-9232, src/upstream.ts). */
export function compatPort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env["FIGMA_HEADLESS_CLI_COMPAT_PORT"];
  // Default: a random port in 20000-59990 so there is no fixed port.
  return assertSafePort(raw === undefined ? 20000 + crypto.randomInt(0, 4000) * 10 : Number(raw));
}

/** The runtime of this browser context (started on first use). */
/**
 * The file of each session (caller) of a browser context: the URL of its last figma_navigate. Kept outside the
 * runtime, so figma_cli_read finds the session file without the bridge start.
 */
const sessionFiles = new WeakMap<object, Map<string, string>>();

/** The navigation URL of each file key that figma_navigate opened (a branch keeps its main key). */
const knownFiles = new WeakMap<object, Map<string, string>>();

export function setSessionFile(context: object, caller: string | undefined, url: string): void {
  let m = sessionFiles.get(context);
  if (m === undefined) sessionFiles.set(context, (m = new Map<string, string>()));
  m.set(caller ?? "", url);
  let k = knownFiles.get(context);
  if (k === undefined) knownFiles.set(context, (k = new Map<string, string>()));
  // A short URL of a file does not replace a URL that names its main file.
  const prev = k.get(fileKeyOf(url));
  const isBranchForm = (u: string) => {
    try {
      return parseFigmaUrl(u).branchKey !== undefined;
    } catch {
      return false;
    }
  };
  if (!(prev !== undefined && isBranchForm(prev) && !isBranchForm(url))) k.set(fileKeyOf(url), url);
}

/** The URL that figma_navigate used for a file key, if any. */
export function knownFileUrl(context: object, key: string): string | undefined {
  return knownFiles.get(context)?.get(key);
}

export function sessionFileUrl(context: object, caller: string | undefined): string | undefined {
  return sessionFiles.get(context)?.get(caller ?? "");
}

/** Test hook: the runtime of a browser context (no upstream child, no emulator). */
export function setRuntimeForTest(context: object, rt: BridgeRuntime | Promise<BridgeRuntime>): void {
  runtimes.set(context, Promise.resolve(rt));
}

/**
 * The REST source that a runtime made now would have (the same rule as getRuntime): "token", "page" (no-token mode,
 * the page emulator) or "none" (restMode "token" without a token). Needs no runtime (a REST-only tool is
 * refused before the bridge start).
 */
export function restSourceNow(): "token" | "page" | "none" {
  try {
    return restToken("the bridge REST tools") !== undefined ? "token" : "page";
  } catch {
    return "none";
  }
}

export function getRuntime(ctx: OpCtx): Promise<BridgeRuntime> {
  let p = runtimes.get(ctx.context);
  if (p === undefined) {
    p = (async () => {
      const stateDir = upstreamStateDir();
      // REST source of the child (src/rest.ts): the token, or (no token) the page REST emulator of this process.
      let token: string | undefined;
      let tokenMode = false;
      try {
        token = restToken("the bridge REST tools");
      } catch {
        tokenMode = true; // restMode "token" without a token: a deny-all emulator; REST reads give NEEDS_TOKEN
      }
      let emu: Emulator | undefined;
      // The runtime, when made: page reads of the emulator run on the queue that the current call holds.
      const made: { rt?: BridgeRuntime } = {};
      // The runtime is made after the emulator starts: the emulator marks the reads of this set.
      const watch = new Set<NeedsTokenWatch>();
      if (token === undefined)
        emu = await startEmulator(
          (key, params) => {
            // Only a file with an open daemon tab (no navigation from the emulator).
            const open = ctx.tabs.list().find((t) => t.key === key);
            if (open === undefined) return Promise.resolve(undefined);
            return emulatorPageRead(ctx, made.rt, open.page.url(), (t) => pageRead(t, params));
          },
          {
            // restMode "token" without a token: no page answers; every REST request of the upstream is NEEDS_TOKEN.
            denyAll: tokenMode,
            onNeedsToken: (m, fileKey) =>
              markNeedsToken({ needsTokenWatch: watch, needsTokenSticky: new Map() }, m, fileKey),
          },
        );
      const up = await startUpstream({
        env: process.env,
        port: compatPort(),
        stateDir,
        toolsets: "all",
        capabilities: UPSTREAM_CAPABILITIES,
        ...(token !== undefined
          ? { rest: { token } }
          : emu !== undefined
            ? { rest: { emulator: { url: emu.url, secret: emu.secret, images: imagesDir() } } }
            : {}),
      }).catch(async (e: unknown) => {
        await emu?.close();
        throw e;
      });
      // The WebSocket server binds after start; its port file names our child pid (port-discovery.ts:51-54).
      const t0 = Date.now();
      let port: number | undefined;
      while (Date.now() - t0 < 20_000) {
        if (up.pid !== null) port = findAdvertisedPort(path.join(stateDir, "tmp"), up.pid);
        if (port !== undefined) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      if (port === undefined) {
        await up.close();
        await emu?.close();
        throw new CliFailure("INTERNAL", "The upstream figma-console-mcp did not bind a WebSocket port within 20 s.");
      }
      const rt = new BridgeRuntime(ctx, up, assertSafePort(port), watch);
      made.rt = rt;
      rt.cwd = stateDir;
      rt.restSource = token !== undefined ? "token" : tokenMode ? "none" : "page";
      ctx.context.on("close", () => void rt.close());
      if (emu !== undefined) ctx.context.on("close", () => void emu.close());
      return rt;
    })();
    p.catch(() => runtimes.delete(ctx.context));
    runtimes.set(ctx.context, p);
  }
  return p;
}

/**
 * The state of a SELECTION_CHANGE or PAGE_CHANGE message: the page id, or the number and the ids of the selected
 * nodes. A resize or a rename is not a change of this state: each sent event makes the sender the active file of the
 * upstream. So figma_get_status of the upstream can show an old page or layer name
 * after a rename (docs/operations.md, Known limitations).
 */
function stateKey(m: unknown): string {
  const msg = m as { type?: unknown; data?: Record<string, unknown> | null; selectionIds?: unknown[] } | null;
  const data = msg?.data ?? {};
  if (msg?.type === "PAGE_CHANGE") return JSON.stringify([data["pageId"] ?? null]);
  const nodes = Array.isArray(data["nodes"]) ? (data["nodes"] as { id?: unknown }[]) : [];
  return JSON.stringify(msg?.selectionIds ?? [data["count"] ?? null, ...nodes.map((node) => node?.id ?? null)]);
}
