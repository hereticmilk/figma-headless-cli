// Tabs of the daemon: one tab per file, one queue per file. Commands for different files run at the same time.
import { clientGone } from "./caller.ts";
import { assertPollTime, pollTimeLeft } from "./deadline.ts";
import { assertConfigUnchanged, config } from "./config.ts";
import type { BrowserContext, Page } from "playwright-core";
import { gotoFigma, navGuard } from "./browser.ts";
import { CliFailure } from "./errors.ts";
import {
  CDP_DRAIN_MS,
  FrameCounter,
  GATE_INSTALL,
  gateVerdict,
  QUIET_MS,
  RestGuard,
  restAllowedDuringRead,
  type GateEnd,
} from "./editgate.ts";
import { buildEvalExpression, type EvalClass, type EvalOutcome } from "./eval.ts";
import { assertSupportedEditor, buildFileInfo, waitEditorReady, type FileInfo } from "./figma.ts";
import { assertAccessAllowed, assertNotWorkBranch, DENY_KEYS, fetchMainKey } from "./policy.ts";
import { parseFigmaFileUrl, parseFigmaUrl } from "./url.ts";

export interface Tab {
  key: string;
  page: Page;
  info: FileInfo;
  openedAt: Date;
  lastUsedAt: Date;
  queued: number;
  tail: Promise<unknown>;
  /** Version saved before the current batch of writes (one version per batch = per label). */
  versionId?: string | null;
  /** Label of the current write batch on this file. */
  batchLabel?: string;
  /**
   * Set only while a permitted write or gate on a work file runs (withWrite, runGate with --work-file): the in-page
   * deny check of evalInTab then lets this one key pass for write-class scripts with the same expectFileKey.
   */
  workFileKey?: string;
  frames: FrameCounter;
  /**
   * Removes this tab from the map of Tabs: a held read does it before its hold, so no other command
   * gets the tab; the page keeps the hold and the REST guard until it closes. Absent in tests without Tabs.
   */
  detach?: () => void;
  /** The one close of this tab: a second close waits for it, no second time budget. */
  closing?: Promise<boolean>;
  /** REST guard of held reads. Optional: absent in tests without a page route. */
  rest?: RestGuard;
}

/**
 * Fail-stop: a page that does not confirm its close within its limit stops the daemon. No new call
 * starts (Tabs.run gives BUSY with details.failStop); the daemon closes the browser with a limit and exits; the client
 * starts a new daemon at its next command.
 */
let failStopReason: string | undefined;
let failStopHandler: ((reason: string) => void) | undefined;
export function onFailStop(fn: (reason: string) => void): void {
  failStopHandler = fn;
}
export function failStop(reason: string): void {
  if (failStopReason !== undefined) return;
  failStopReason = reason;
  console.error(`[${new Date().toISOString()}] fail-stop: ${reason}`);
  failStopHandler?.(reason);
}
export function failStopped(): string | undefined {
  return failStopReason;
}
/** BUSY when the daemon stops after a fail-stop: nothing ran. */
export function assertNotFailStopped(): void {
  if (failStopReason !== undefined)
    throw new CliFailure("BUSY", `The daemon is stopping (${failStopReason}); start a new call after it ends.`, {
      failStop: failStopReason,
      draining: true,
    });
}
/** Test hook. */
export function resetFailStopForTest(): void {
  failStopReason = undefined;
  failStopHandler = undefined;
}

/** Key of a file URL: the branch key when the URL names a branch, else the file key. */
export function fileKeyOf(url: string): string {
  const u = parseFigmaFileUrl(url);
  return u.branchKey ?? u.fileKey;
}

/** Runs tasks for one key in order; tasks for other keys do not wait. */
export class KeyedQueue {
  private tails = new Map<string, Promise<unknown>>();
  private counts = new Map<string, number>();
  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
    const next = prev
      .catch(() => undefined)
      .then(() => {
        assertConfigUnchanged("queued", config());
        return fn();
      });
    const tail = next.finally(() => {
      this.counts.set(key, (this.counts.get(key) ?? 1) - 1);
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    this.tails.set(
      key,
      tail.catch(() => undefined),
    );
    return next;
  }
  queued(key: string): number {
    return this.counts.get(key) ?? 0;
  }
}

export interface RunInTab<T> {
  value: T;
  warm: boolean;
  tab: Tab;
  /** ms that the call waited in the queue of the file. */
  queuedMs: number;
}

export class Tabs {
  private tabs = new Map<string, Tab>();
  readonly queue = new KeyedQueue();
  private readonly context: BrowserContext;
  constructor(context: BrowserContext) {
    this.context = context;
  }

  /** Open tabs only (a held raw read closes its tab; a closed tab is not listed, seen live 2026-12-03). */
  list(): Tab[] {
    return [...this.tabs.values()].filter((t) => !t.page.isClosed());
  }

  /** Runs fn in the tab of the file (opens it when needed), in the queue of that file. */
  run<T>(
    url: string,
    timeoutSec: number,
    fn: (tab: Tab) => Promise<T>,
    /** canonical: a canonical branch URL over a tab of its short URL opens the canonical URL (snapshots need it). */
    opts: { reload?: boolean; noWait?: boolean; heldQueue?: boolean; canonical?: boolean } = {},
  ): Promise<RunInTab<T>> {
    assertNotFailStopped();
    const key = fileKeyOf(url);
    const u = parseFigmaUrl(url);
    assertAccessAllowed([u.fileKey, u.branchKey]);
    // FigJam and Slides: not supported, before any page load.
    assertSupportedEditor(url);
    // A caller that cannot wait gets a clear BUSY answer instead of a queue place (requirement 4, 2026-12-03).
    if (opts.noWait === true && this.queue.queued(key) > 0) {
      throw new CliFailure("BUSY", `The file ${key} is busy: ${this.queue.queued(key)} call(s) running or queued.`, {
        queued: this.queue.queued(key),
      });
    }
    const arrived = Date.now();
    // heldQueue: the caller already holds the queue of this file (a merge holds the main file queue from its backup
    // version to the end of the merge); running through the queue again would wait for itself.
    const inner = async (): Promise<RunInTab<T>> => {
      // Also after the wait in the queue: no command starts after a fail-stop.
      assertNotFailStopped();
      const queuedMs = Date.now() - arrived;
      let tab = this.tabs.get(key);
      let warm = tab !== undefined && !tab.page.isClosed();
      // A warm tab of a branch is used only for the main file that was proved for it (another
      // claimed main key with the same branch key). A cold open proves it in gotoFigma within the open deadline; here
      // the proof is cached, else one request within the time of this call.
      if (warm && u.branchKey !== undefined)
        await assertNotWorkBranch(u.fileKey, u.branchKey, (k) => fetchMainKey(k), undefined, timeoutSec * 1000);
      // Reload = close the tab and open the file again. page.reload() got a CloudFront 403 page from www.figma.com
      // (seen twice 2026-12-03; a fresh navigation to the same URL worked).
      // A canonical branch URL over a tab of the short URL (snapshot.save then
      // kept giving USAGE): open the canonical URL, as for a reload.
      // Only for an operation that stores the URL (a reopen for every operation spent navigations).
      const shortTab =
        opts.canonical === true &&
        tab !== undefined &&
        u.branchKey !== undefined &&
        parseFigmaUrl(tab.page.url()).branchKey === undefined;
      if (tab !== undefined && warm && (opts.reload === true || shortTab)) {
        // Open the new tab first; close the old one only after the new one loaded. A refusal of the rate guard
        // keeps the warm tab.
        navGuard().check();
        const old = tab;
        try {
          tab = await this.open(key, url, timeoutSec);
        } catch (e) {
          this.tabs.set(key, old);
          throw e;
        }
        // One close with a limit: a hung close stops the daemon and ends this call.
        if (!(await closeTab(old))) assertNotFailStopped();
        warm = false;
      }
      if (tab === undefined || tab.page.isClosed()) {
        tab = await this.open(key, url, timeoutSec);
        warm = false;
      }
      tab.lastUsedAt = new Date();
      const value = await fn(tab);
      return { value, warm, tab, queuedMs };
    };
    return opts.heldQueue === true ? inner() : this.queue.run(key, inner);
  }

  private async open(key: string, url: string, timeoutSec: number): Promise<Tab> {
    const page = await this.context.newPage();
    const frames = new FrameCounter();
    const rest = new RestGuard();
    try {
      attachFrameCounter(page, frames);
      await page.route("https://www.figma.com/api/**", (route) => {
        const req = route.request();
        if (rest.active && !restAllowedDuringRead(req.method(), req.url())) {
          rest.blocked.push(`${req.method()} ${new URL(req.url()).pathname.replace(/[A-Za-z0-9]{16,}/g, "<id>")}`);
          return route.abort("blockedbyclient");
        }
        return route.fallback();
      });
      // One deadline for the navigation and the editor probe.
      const deadline = Date.now() + timeoutSec * 1000;
      const t0 = await gotoFigma(page, url, timeoutSec * 1000, deadline);
      const probe = await waitEditorReady(page, Math.max(1, deadline - Date.now()));
      // The send wrapper first, within the open deadline: it holds nothing until a read holds (src/editgate.ts), so the
      // page load below still runs without a hold. A hung install ends by the deadline (the critical
      // fixes: a fixed 10 s limit held the file queue past the open timeout). The install is not a condition of the
      // Open (with a short timeout a ready, also view-only, tab closed): a read installs the
      // wrapper again, with a limit, before it holds (evalInTab).
      try {
        await withTimeout(page.evaluate(GATE_INSTALL), Math.max(1, deadline - Date.now()), "gate install");
      } catch (e) {
        if (!(e instanceof Error && /^TIMEOUT gate install/.test(e.message))) throw e;
      }
      // Load all pages before any held read (src/editgate.ts, "Load first"), within the rest of the open deadline.
      try {
        await withTimeout(page.evaluate(LOAD_PAGES), Math.max(1, deadline - Date.now()), "loadAllPagesAsync");
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // Seen 2026-12-03 on a merged (locked, "View only") branch: no Plugin API in the page. The tab stays open
        // (file open, screenshot --page work); commands that need the Plugin API get PLUGIN_API_UNAVAILABLE from
        // the script.
        // A short open timeout (file open --timeout 10) ends the wait for the Plugin API first: treat it the same way
        //; a later script loads the pages itself.
        if (!/PLUGIN_API_NOT_READY|TIMEOUT loadAllPagesAsync/.test(msg)) throw e;
      }
      const info = buildFileInfo(probe.url, probe.title, Date.now() - t0);
      const fu = parseFigmaUrl(probe.url);
      assertAccessAllowed([fu.fileKey, fu.branchKey]);
      const tab: Tab = {
        key,
        page,
        info,
        openedAt: new Date(),
        lastUsedAt: new Date(),
        queued: 0,
        tail: Promise.resolve(),
        frames,
        rest,
        detach: () => {
          if (this.tabs.get(key) === tab) this.tabs.delete(key);
        },
      };
      this.tabs.set(key, tab);
      return tab;
    } catch (e) {
      // The error of the open stays the error of the call.
      await closePage(page, `the page of a failed open of ${key}`);
      throw e;
    }
  }

  /** Closes all tabs, each within HELD_CLOSE_MS (no close without a limit; the daemon exits after it). */
  async closeAll(): Promise<void> {
    const all = [...this.tabs.values()];
    this.tabs.clear();
    await Promise.all(all.map((t) => closeTab(t, false)));
  }
}

/** True if the tab shows a branch: the final URL has /branch/ or the interface shows the branch file name control. */
export async function tabIsBranch(tab: Tab): Promise<boolean> {
  if (parseFigmaUrl(tab.page.url()).branchKey !== undefined) return true;
  return (await tab.page.getByRole("button", { name: /, branch file name$/ }).count()) > 0;
}

export interface EvalCall {
  code: string;
  cls: EvalClass;
  expectFileKey?: string;
  maxBytes?: number;
  /** Read class: false skips the membrane for trusted internal scripts (the edit gate stays). */
  membrane?: boolean;
  /** Time limit of the script in seconds (default 120). */
  timeoutSec?: number;
  /**
   * Read class: hold multiplayer frames (default true). Named read commands (our scripts, membrane on) pass false:
   * Figma's engine itself sends node changes on some reads (getMainComponentAsync on instances, seen on the kit), and
   * a hold would turn them into a false READ_VIOLATION. Their count goes to meta.multiplayerFrames.
   */
  hold?: boolean;
  /**
   * Called just before each send of the script (also a retry). A throw sends no script and is the error of the call
   * (a bridge call that ended during the preparation still sent its script).
   */
  beforeSend?: () => void;
}

/** Rejects with "TIMEOUT <what>" when p does not settle within ms. */
export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<never>((_r, reject) => {
    timer = setTimeout(() => reject(new Error(`TIMEOUT ${what} after ${ms} ms`)), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

/** Result of a script with the edit gate counts. */
export type EvalResult = EvalOutcome & { localChanges: number };

function mapEvalError(msg: string): CliFailure {
  if (/DENIED_FILE|EXPECT_FILE_KEY/.test(msg))
    return new CliFailure("DENIED_FILE", msg.replace(/^.*?(DENIED_FILE|EXPECT_FILE_KEY)/, "$1"));
  if (/ORIGIN_REJECTED/.test(msg))
    return new CliFailure("NAVIGATION_FAILED", "The tab is not on https://www.figma.com.");
  if (/PLUGIN_API_NOT_READY/.test(msg))
    return new CliFailure("PLUGIN_API_UNAVAILABLE", "No Plugin API (global figma) in the main world of the page.");
  return new CliFailure("SCRIPT_ERROR", msg);
}

/**
 * Runs a script in the main world of the tab with the enforced class (src/editgate.ts). Read class: the page wrapper
 * holds multiplayer and livegraph frames during the script and QUIET_MS after it; a held multiplayer frame is an
 * edit: the frames are dropped, the tab is closed, READ_VIOLATION (undone true). A multiplayer frame seen by CDP in
 * the read window went around the wrapper: READ_VIOLATION (undone false). Write class: frames pass and are counted.
 */
/** Loads all pages without a hold (src/editgate.ts, "Load first"); sets __figmaCliPagesLoaded. Runs in the page. */
export const LOAD_PAGES =
  '(async () => { for (let i = 0; i < 600 && !(globalThis.figma && typeof globalThis.figma.fileKey === "string"); i++) await new Promise((r) => setTimeout(r, 100)); if (!globalThis.figma) throw new Error("PLUGIN_API_NOT_READY"); await globalThis.figma.loadAllPagesAsync(); globalThis.__figmaCliPagesLoaded = true; return true; })()';

export async function evalInTab(tab: Tab, call: EvalCall): Promise<EvalResult> {
  const mark = { held: false };
  let first: unknown;
  let out: EvalResult | undefined;
  try {
    out = await evalInTabOnce(tab, call, mark);
  } catch (e) {
    first = e;
  }
  // A held read never ends the guard: its tab closes with the guard on. A tab that an error path left open is closed
  // now (one close with a limit; a close that does not end stops the daemon).
  if (mark.held && tab.rest && !tab.page.isClosed()) {
    const closed = await closeTab(tab);
    if (!closed) {
      // The first error stays the error of the call; the close status is in its details.
      if (first instanceof CliFailure)
        throw new CliFailure(first.code, first.message, { ...(first.details ?? {}), tabClosed: false, failStop: true });
      if (first !== undefined) throw first as Error;
      throw new CliFailure(
        "READ_VIOLATION",
        "The tab of the held read did not close; the result is discarded and the daemon stops.",
        { tabClosed: false, failStop: true },
      );
    }
  }
  if (first !== undefined) throw first as Error;
  return out as EvalResult;
}

/** Time for the close of a tab; a close that does not end in it stops the daemon. */
export const HELD_CLOSE_MS = 5000;

/**
 * The file key of the page (figma.fileKey) within HELD_CLOSE_MS. A page that does not answer is closed and the call
 * fails (the read without a limit held the file queue).
 */
export async function pageFileKey(tab: Tab): Promise<string | undefined> {
  try {
    return await withTimeout(
      tab.page.evaluate<string | undefined>("globalThis.figma && globalThis.figma.fileKey"),
      HELD_CLOSE_MS,
      "file key read",
    );
  } catch (e) {
    if (!(e instanceof Error && e.message.startsWith("TIMEOUT file key read"))) throw e;
    await closeTab(tab);
    throw new CliFailure(
      "EDITOR_TIMEOUT",
      `The page did not answer the file key read within ${HELD_CLOSE_MS} ms; the tab was closed.`,
    );
  }
}

/**
 * Removes the tab from the map of Tabs and closes it within HELD_CLOSE_MS. False when the close did not end: then
 * the daemon stops (failStop), unless stopOnFail is false (the daemon stops already).
 */
export async function closeTab(tab: Tab, stopOnFail = true): Promise<boolean> {
  tab.detach?.();
  tab.closing ??= closeOnce(tab);
  const closed = await tab.closing;
  if (!closed && stopOnFail) failStop(`the tab of file ${tab.key} did not close within ${HELD_CLOSE_MS} ms`);
  return closed;
}

async function closeOnce(tab: Tab): Promise<boolean> {
  return closeWithin(tab.page);
}

async function closeWithin(page: { close(): Promise<unknown>; isClosed(): boolean }): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    page.close().then(
      () => true,
      () => page.isClosed(),
    ),
    new Promise<boolean>((r) => {
      timer = setTimeout(() => r(false), HELD_CLOSE_MS);
      timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Closes a page that is not a tab of Tabs (a failed open, a proof tab, a gate tab) within HELD_CLOSE_MS; a page that does
 * not close stops the daemon (an unbounded close held the file queue). Never
 * throws.
 */
export async function closePage(
  page: { close(): Promise<unknown>; isClosed(): boolean },
  what: string,
): Promise<boolean> {
  const closed = await closeWithin(page);
  if (!closed) failStop(`${what} did not close within ${HELD_CLOSE_MS} ms`);
  return closed;
}

async function evalInTabOnce(tab: Tab, call: EvalCall, mark: { held: boolean }): Promise<EvalResult> {
  // Inside a gate poll: no Plugin API read starts after the poll deadline.
  assertPollTime("Plugin API read");
  const opts = {
    cls: call.cls,
    maxBytes: call.maxBytes ?? 200 * 1024,
    denyKeys:
      tab.workFileKey !== undefined && call.cls === "write" && call.expectFileKey === tab.workFileKey
        ? DENY_KEYS.filter((k) => k !== tab.workFileKey)
        : DENY_KEYS,
    membrane: call.membrane !== false,
  };
  const expr = buildEvalExpression(
    call.code,
    call.expectFileKey !== undefined ? { ...opts, expectFileKey: call.expectFileKey } : opts,
  );
  const read = call.cls === "read" && call.hold !== false;
  // Each page call before and after the script has the time limit of the script (a hung
  // install or count held the file queue). On a timeout the tab closes (held frames die with the page) and the call fails.
  const limitMs = (call.timeoutSec ?? 120) * 1000;
  const step = async <T>(p: Promise<T>, what: string): Promise<T> => {
    try {
      return await withTimeout(p, limitMs, what);
    } catch (e) {
      if (e instanceof Error && e.message.startsWith(`TIMEOUT ${what}`)) {
        await closeTab(tab);
        throw new CliFailure(
          "EDITOR_TIMEOUT",
          `The page did not answer the ${what} within ${limitMs / 1000} s; the tab was closed${what === "count of held frames" ? " with the hold on; the result is discarded" : "; the script did not run"}.`,
        );
      }
      throw e;
    }
  };
  await step(tab.page.evaluate(GATE_INSTALL), "wrapper install");
  // A held read loads the pages first, without the hold (the critical fixes: an open that ended by its
  // deadline before the load made the script load them under the hold). A load that does not end in the time of the
  // script fails the read before the hold.
  if (read) {
    try {
      await withTimeout(
        tab.page.evaluate(`globalThis.__figmaCliPagesLoaded === true || ${LOAD_PAGES}`),
        (call.timeoutSec ?? 120) * 1000,
        "loadAllPagesAsync",
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/TIMEOUT loadAllPagesAsync/.test(msg))
        throw new CliFailure(
          "EDITOR_TIMEOUT",
          "The pages of the file did not load before the read; the read did not run.",
        );
      // No Plugin API (a view-only branch, or not ready yet): stop before the hold. The page load must not run under the hold.
      if (/PLUGIN_API_NOT_READY/.test(msg))
        throw new CliFailure(
          "PLUGIN_API_UNAVAILABLE",
          "The Plugin API of the page is not available; the read did not run.",
        );
      throw e;
    }
  }
  // Read: an undo point first (figma.commitUndo, plugin-api.d.ts:294), then hold the frames. The leak counter starts
  // after the hold and a drain of CDP events: a frame sent just before the hold and reported late by CDP made a
  // false leak.
  // No automatic triggerUndo any more; the undo point is kept for a manual undo by the owner.
  let undoPointSet = false;
  if (read) {
    // The hold must be on before the script runs (a failed commitUndo skipped hold()). The undo
    // point is optional; the hold is required: if it can not be confirmed, the tab closes and the read is refused.
    // A hold that does not answer within the limit is not confirmed.
    // The tab of a held read is used one time; no other command gets it from now.
    tab.detach?.();
    const h = await withTimeout(
      tab.page.evaluate<{ undo: boolean; hold: boolean }>(
        "(() => { let undo = false; try { if (globalThis.figma && typeof globalThis.figma.commitUndo === 'function') { globalThis.figma.commitUndo(); undo = true; } } catch { undo = false; } globalThis.__figmaCliGate.hold(); return { undo, hold: true }; })()",
      ),
      limitMs,
      "hold",
    ).catch(() => ({ undo: false, hold: false }));
    if (h.hold !== true) {
      await closeTab(tab);
      throw new CliFailure(
        "READ_VIOLATION",
        "The read guard (hold of multiplayer frames) could not be confirmed; the script did not run; the tab was closed.",
        { holdConfirmed: false },
      );
    }
    undoPointSet = h.undo;
    await tab.page.waitForTimeout(CDP_DRAIN_MS);
    if (tab.rest) {
      tab.rest.blocked = [];
      tab.rest.active = true;
      mark.held = true;
    }
  }
  const c0 = tab.frames.multiplayer;
  let out: EvalOutcome | undefined;
  let failure: CliFailure | undefined;
  // Seen once 2026-12-03: `figma` was undefined right after the editor was ready. Retry up to 10 s.
  for (let attempt = 0; ; attempt++) {
    // Each try, also the first after the preparation, is a new read: none after the poll deadline. The failure goes through the normal end below (hold count, tab close on a leak).
    if ((pollTimeLeft() ?? 0) < 0) {
      failure = new CliFailure("EDITOR_TIMEOUT", "poll deadline: Plugin API read not started");
      break;
    }
    try {
      // No write script after a fail-stop, and none after the client of
      // the request left (a version save went out after the CLI had stopped waiting).
      if (call.cls === "write") {
        assertNotFailStopped();
        if (clientGone())
          throw new CliFailure("BUSY", "The client stopped waiting for this request; the write script was not sent.");
      }
      call.beforeSend?.();
    } catch (e) {
      failure = e instanceof CliFailure ? e : new CliFailure("BUSY", e instanceof Error ? e.message : String(e));
      break;
    }
    try {
      out = await withTimeout(tab.page.evaluate<EvalOutcome>(expr), (call.timeoutSec ?? 120) * 1000, "script");
      break;
    } catch (e) {
      const msg = e instanceof Error ? (e.message.split("\n")[0] ?? "") : String(e);
      if (msg.startsWith("TIMEOUT")) {
        // The page may hang (a sync loop): no further evaluate in it. Closing the tab drops the held
        // frames with the page context; nothing leaves.
        const closed = await closeTab(tab);
        throw new CliFailure(
          "SCRIPT_ERROR",
          closed
            ? `The script did not end within ${call.timeoutSec ?? 120} s; held frames dropped, tab closed.`
            : `The script did not end within ${call.timeoutSec ?? 120} s; the tab did not close and the daemon stops.`,
          closed ? undefined : { tabClosed: false, failStop: true },
        );
      }
      failure = mapEvalError(msg);
      if (failure.code !== "PLUGIN_API_UNAVAILABLE" || attempt >= 20) break;
      failure = undefined;
      await tab.page.waitForTimeout(500);
    }
  }
  await tab.page.waitForTimeout(QUIET_MS);
  // Held read: count the held frames, do not release them. The tab closes below with the hold still on, so that
  // background work of the script (a timer, a pending promise) can never send.
  const end = read
    ? await step(tab.page.evaluate<GateEnd>("globalThis.__figmaCliGate.count()"), "count of held frames")
    : { heldMultiplayer: 0, held: 0, dropped: 0 };
  const cdp = tab.frames.multiplayer - c0;
  // only a held read has an undo point (commitUndo above). A read without the hold (named reads,
  // membrane on) never undoes: its multiplayer frames come from Figma's engine and are only counted (meta).
  const blockedRest = read && tab.rest ? [...tab.rest.blocked] : [];
  // The REST guard stays on for a held read until the tab is closed below.
  // Only a held read turns the guard on, and its tab closes with the guard on (or the daemon stops); a non-held eval never
  // turns it off, so it can not end the guard of a held read in the same tab.
  const v0 = read ? gateVerdict("read", end, cdp) : "clean";
  const verdict = v0 === "clean" && blockedRest.length > 0 ? "prevented" : v0;
  // A leak is reported without an automatic undo: to let the undo
  // frames out, the hold must end, and then a late background frame of the script could also go out. The tab closes
  // with the hold on; the caller restores the file from its version (version list / version restore).
  const undoTriggered = false;
  if (verdict !== "clean") {
    // The local document may hold the dropped edit: close the tab; the next command opens the file fresh.
    await closeTab(tab);
    throw new CliFailure(
      "READ_VIOLATION",
      verdict === "prevented"
        ? "Node-change frames or a REST write were stopped during the read and not sent: the script changed the file, or Figma's engine sent changes (seen for getMainComponentAsync on instances). The result is discarded; the tab was closed. For such reads use a named command."
        : "The read script sent edit frames to the server around the guard. Nothing was undone automatically; the tab was closed with the hold on. Check the file and restore a version if needed (version list / version restore).",
      {
        heldMultiplayer: end.heldMultiplayer,
        blockedRest,
        dropped: end.dropped,
        sentMultiplayer: cdp,
        undone: verdict === "prevented",
        undoTriggered,
        undoPoint: undoPointSet,
      },
    );
  }
  if (read) {
    // Close the tab with the hold and the REST guard still on: held frames die with the page. The next call opens
    // the file again (one navigation; raw reads only, named reads keep their tab).
    await closeTab(tab);
  }
  if (failure !== undefined) throw failure;
  if (out === undefined) throw new CliFailure("INTERNAL", "No result.");
  if (out.error !== undefined) {
    if (/WRITE_REJECTED/.test(out.error)) throw new CliFailure("WRITE_REJECTED", out.error);
    throw new CliFailure("SCRIPT_ERROR", out.error, { localChanges: cdp });
  }
  return { ...out, localChanges: call.cls === "read" ? 0 : cdp };
}

/** Counts the multiplayer frames that the page sends (CDP, passive; no change to the socket). */
export function attachFrameCounter(page: Page, counter: FrameCounter): void {
  page.on("websocket", (ws) => {
    if (ws.url().includes("/api/multiplayer")) ws.on("framesent", () => counter.multiplayer++);
  });
}
