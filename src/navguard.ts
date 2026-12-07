// Every navigation through gotoFigma() takes a slot in the rate guard:
// - a minimum interval between two navigations of one profile (FIGMA_HEADLESS_CLI_NAV_MIN_MS, default 20000);
// - at most FIGMA_HEADLESS_CLI_NAV_MAX_10MIN navigations in a rolling 10-minute window (default 10);
// - a global counter for all profiles on this computer (one IP): FIGMA_HEADLESS_CLI_NAV_GLOBAL_MIN_MS (default 10000) and
//   FIGMA_HEADLESS_CLI_NAV_GLOBAL_MAX_10MIN (default 15), file ~/.figma-headless-cli/nav-guard-global.json, lock = a loopback port;
// - after a CDN block page, no navigation at all for FIGMA_HEADLESS_CLI_BLOCK_COOLDOWN_MIN minutes (default 60).
// The state is in <tool home>/nav-guard.json, so a new daemon on the same profile keeps the same limits. One profile
// has one browser (profile lock), so one process at a time writes this file. The global file has a port lock.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { CliFailure } from "./errors.ts";
import { assertTestSandbox } from "./paths.ts";
import { pollTimeLeft } from "./deadline.ts";

export interface NavGuardState {
  times: number[];
  blockedAt?: number;
  blockPage?: string;
}

export interface NavGuardLimits {
  minIntervalMs: number;
  windowMs: number;
  maxInWindow: number;
  cooldownMs: number;
  /** Longest wait for a slot; a longer wait fails at once (no hidden long stalls). */
  maxWaitMs: number;
}

/** A limit from the environment: only in a test run (FIGMA_HEADLESS_CLI_TEST_RUN); in production the defaults. */
function envNum(name: string, dflt: number): number {
  if (process.env["FIGMA_HEADLESS_CLI_TEST_RUN"] === undefined) return dflt;
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? v : dflt;
}

export function limitsFromEnv(): NavGuardLimits {
  return {
    minIntervalMs: envNum("FIGMA_HEADLESS_CLI_NAV_MIN_MS", 20_000),
    windowMs: 10 * 60_000,
    maxInWindow: envNum("FIGMA_HEADLESS_CLI_NAV_MAX_10MIN", 10),
    cooldownMs: envNum("FIGMA_HEADLESS_CLI_BLOCK_COOLDOWN_MIN", 60) * 60_000,
    maxWaitMs: 120_000,
  };
}

export function globalLimitsFromEnv(): NavGuardLimits {
  return {
    minIntervalMs: envNum("FIGMA_HEADLESS_CLI_NAV_GLOBAL_MIN_MS", 10_000),
    windowMs: 10 * 60_000,
    maxInWindow: envNum("FIGMA_HEADLESS_CLI_NAV_GLOBAL_MAX_10MIN", 15),
    cooldownMs: 0,
    maxWaitMs: 120_000,
  };
}

/**
 * Cross-process lock of the global guard: an exclusive listen on a loopback TCP port. The operating system frees the
 * port when the process ends, also after a crash, so there is no stale lock to remove (two
 * daemons removed each other's stale lock file). The port comes from the path of the global file (lockPortFor).
 */
export async function withPortLock<T>(
  fn: () => T,
  sleep: (ms: number) => Promise<void>,
  port: number,
  onWait?: () => void,
  /** True when the caller's deadline is over: BUSY at once, no further lock wait. */
  expired?: () => boolean,
): Promise<T> {
  for (let i = 0; ; i++) {
    if (expired?.() === true) throw new CliFailure("BUSY", "Navigation rate guard: no slot before the deadline.");
    const server = net.createServer();
    const got = await new Promise<boolean>((resolve) => {
      server.once("error", () => resolve(false));
      server.listen({ port, host: "127.0.0.1", exclusive: true }, () => resolve(true));
    });
    if (got) {
      try {
        return fn();
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    }
    if (i === 0) onWait?.();
    if (i > 400) throw new CliFailure("BUSY", "The global navigation guard is locked by another process.");
    await sleep(25);
  }
}

/**
 * Lock port of a global state file: derived from the file path, so every process that shares the file uses the same
 * lock (a port from the environment of each daemon could differ). Range 40000-49999.
 */
export function lockPortFor(file: string): number {
  let h = 0;
  for (const ch of path.resolve(file)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return 40000 + (h % 10000);
}

/**
 * Pure decision: how long to wait before the next navigation, or a refusal. Tested in test/navguard.test.ts.
 */
export function nextSlot(
  state: NavGuardState,
  now: number,
  l: NavGuardLimits,
): { waitMs: number } | { refuse: CliFailure } {
  if (state.blockedAt !== undefined && now - state.blockedAt < l.cooldownMs) {
    const left = Math.ceil((l.cooldownMs - (now - state.blockedAt)) / 60_000);
    return {
      refuse: new CliFailure(
        "NAVIGATION_FAILED",
        `Figma's CDN blocked this profile at ${new Date(state.blockedAt).toISOString()}. No navigation for ${left} more minute(s). Do not retry; report to the owner.`,
        {
          blockedAt: new Date(state.blockedAt).toISOString(),
          ...(state.blockPage ? { blockPage: state.blockPage } : {}),
        },
      ),
    };
  }
  const recent = state.times.filter((t) => now - t < l.windowMs).sort((a, b) => a - b);
  let wait = 0;
  const last = recent[recent.length - 1];
  if (last !== undefined) wait = Math.max(wait, last + l.minIntervalMs - now);
  if (recent.length >= l.maxInWindow) {
    const oldest = recent[recent.length - l.maxInWindow];
    if (oldest !== undefined) wait = Math.max(wait, oldest + l.windowMs - now);
  }
  if (wait > l.maxWaitMs) {
    return {
      refuse: new CliFailure(
        "BUSY",
        `Navigation rate guard: ${recent.length} navigations in the last 10 minutes; the next slot is in ${Math.ceil(wait / 1000)} s. Reuse open tabs or try later.`,
        { navigationsIn10Min: recent.length, nextSlotSec: Math.ceil(wait / 1000) },
      ),
    };
  }
  return { waitMs: Math.max(0, wait) };
}

export interface GlobalGuard {
  file: string;
  limits: () => NavGuardLimits;
}

function readState(file: string): NavGuardState {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    // Only a missing file means "no navigations yet".
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { times: [] };
    throw new CliFailure("INTERNAL", `The navigation guard state can not be read: ${file}.`);
  }
  try {
    const s = JSON.parse(raw) as NavGuardState;
    if (!Array.isArray(s.times)) throw new Error("no times");
    return { ...s, times: s.times.filter((t) => typeof t === "number") };
  } catch {
    // A damaged state never resets the limits: refuse until the owner checks the file.
    throw new CliFailure("INTERNAL", `The navigation guard state is damaged: ${file}. Check or delete it by hand.`);
  }
}

function writeState(file: string, s: NavGuardState): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  assertTestSandbox(file);
  // Atomic: a crash during the write leaves the old file, never an empty one.
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export class NavGuard {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;
  private readonly limits: () => NavGuardLimits;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly global: GlobalGuard | undefined;
  /** Called once when the lock port is busy at the first try (diagnostics and tests). */
  onLockWait: (() => void) | undefined;
  constructor(
    file: string,
    limits: () => NavGuardLimits = limitsFromEnv,
    now: () => number = Date.now,
    sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
    global?: GlobalGuard,
  ) {
    this.file = file;
    this.limits = limits;
    this.now = now;
    this.sleep = sleep;
    this.global = global;
  }

  read(): NavGuardState {
    return readState(this.file);
  }

  /** Takes a navigation slot (waits up to maxWaitMs). Returns the wait in ms. Serial in one process. */
  acquire(limitMs?: number): Promise<number> {
    // One deadline per call: the time in the local queue and all waits count against maxWaitMs.
    // Inside a gate poll the poll deadline is the limit when it is shorter; a tab
    // open gives the rest of its open deadline as limitMs.
    const t0 = this.now();
    const polled = pollTimeLeft();
    const pollLeft = limitMs === undefined ? polled : polled === undefined ? limitMs : Math.min(polled, limitMs);
    const run = async (): Promise<number> => {
      const left = (x: NavGuardLimits): NavGuardLimits => ({
        ...x,
        maxWaitMs: Math.max(0, x.maxWaitMs - (this.now() - t0)),
      });
      const lim0 = this.limits();
      const l0 =
        pollLeft !== undefined ? { ...lim0, maxWaitMs: Math.max(0, Math.min(lim0.maxWaitMs, pollLeft)) } : lim0;
      const glim0 = this.global?.limits();
      const gl0 =
        glim0 !== undefined && pollLeft !== undefined
          ? { ...glim0, maxWaitMs: Math.max(0, Math.min(glim0.maxWaitMs, pollLeft)) }
          : glim0;
      let waited = 0;
      // Re-read the state after each wait: a block page recorded during the wait must
      // stop this navigation, and the write must not drop blockedAt. The global file is read and written under its
      // lock, so two daemons (two profiles, one IP) can not take the same slot.
      for (;;) {
        const step = (): number => {
          // A slot after the deadline is no slot (a lock wait of another process).
          if (this.now() - t0 > l0.maxWaitMs)
            throw new CliFailure(
              "BUSY",
              `Navigation rate guard: no slot within ${Math.ceil(l0.maxWaitMs / 1000)} s. Reuse open tabs or try later.`,
            );
          const lim = left(l0);
          const gl = gl0 !== undefined ? left(gl0) : undefined;
          const s = this.read();
          const d = nextSlot(s, this.now(), lim);
          if ("refuse" in d) throw d.refuse;
          let wait = d.waitMs;
          let g: NavGuardState | undefined;
          if (this.global !== undefined && gl !== undefined) {
            g = readState(this.global.file);
            const dg = nextSlot(g, this.now(), gl);
            if ("refuse" in dg) throw dg.refuse;
            wait = Math.max(wait, dg.waitMs);
          }
          if (wait > 0) return wait;
          const t = this.now();
          writeState(this.file, { ...s, times: [...s.times.filter((x) => t - x < lim.windowMs), t] });
          if (this.global !== undefined && g !== undefined && gl !== undefined)
            writeState(this.global.file, { times: [...g.times.filter((x) => t - x < gl.windowMs), t] });
          return 0;
        };
        const wait =
          this.global !== undefined
            ? await withPortLock(
                step,
                (ms) => new Promise((r) => setTimeout(r, ms)),
                lockPortFor(this.global.file),
                this.onLockWait,
                () => this.now() - t0 > l0.maxWaitMs,
              )
            : step();
        if (wait === 0) return waited;
        await this.sleep(wait);
        waited += wait;
      }
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    // A caller whose limit passes while it waits in the local queue gets BUSY at once;
    // its run() later refuses the slot (the elapsed check above), so no navigation starts after the limit.
    const limit = Math.min(this.limits().maxWaitMs, pollLeft ?? Infinity);
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new CliFailure("BUSY", "Navigation rate guard: no slot before the deadline (queued).")),
        Math.max(0, limit),
      );
      timer.unref();
    });
    expired.catch(() => undefined);
    return Promise.race([p, expired]).finally(() => clearTimeout(timer));
  }

  /** Throws if a navigation now would be refused (cool-down or a long wait); takes no slot. */
  check(): void {
    const d = nextSlot(this.read(), this.now(), this.limits());
    if ("refuse" in d) throw d.refuse;
    // The global counter too (a global refusal came after the reload closed the tab).
    if (this.global !== undefined) {
      const g = nextSlot(readState(this.global.file), this.now(), this.global.limits());
      if ("refuse" in g) throw g.refuse;
    }
  }

  /** Records a CDN block page: all navigations stop for the cool-down. */
  markBlocked(blockPage?: string): void {
    const s = this.read();
    writeState(this.file, { ...s, blockedAt: this.now(), ...(blockPage !== undefined ? { blockPage } : {}) });
  }
}

/** Title of the CloudFront error page (seen 2026-12-03 for page.reload and for a first navigation of a daemon). */
export const CDN_BLOCK_TITLE_RE = /^ERROR: The request could not be satisfied/;
