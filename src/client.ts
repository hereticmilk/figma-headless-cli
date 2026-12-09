// Client of the daemon: finds it through the 0600 daemon file, starts it when it is not up, sends one operation.
import { OP_META } from "./optable.ts";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DAEMON_PROTOCOL, daemonFile, readDaemonFile, type DaemonInfo } from "./daemon-file.ts";
import { config } from "./config.ts";
import { CliFailure } from "./errors.ts";
import { PUBLISH_WAIT_MS } from "./deadline.ts";
import type { ErrorEnvelope, OkEnvelope } from "./output.ts";
import { toolHome } from "./paths.ts";

// ".ts" from the sources, ".js" from the build (dist/): the daemon starts from the same tree as this module.
const SELF = fileURLToPath(import.meta.url);
const CLI = path.join(path.dirname(SELF), `cli${path.extname(SELF)}`);

export function post(
  info: DaemonInfo,
  route: string,
  body: unknown,
  timeoutMs: number,
): Promise<OkEnvelope<unknown> | ErrorEnvelope> {
  const data = JSON.stringify(body ?? {});
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: info.port,
        path: route,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(data),
          authorization: `Bearer ${info.token}`,
          "x-figma-headless-cli-caller": process.env["FIGMA_HEADLESS_CLI_CALLER"] ?? "cli",
          // The protocol of this client: the daemon refuses another one (src/daemon.ts assertClientProtocol).
          "x-figma-headless-cli-protocol": String(DAEMON_PROTOCOL),
          ...(process.env["FIGMA_HEADLESS_CLI_NO_WAIT"] === "1" ? { "x-figma-headless-cli-wait": "no" } : {}),
        },
        timeout: timeoutMs,
        // An own agent: the daemon is on 127.0.0.1 and never goes through a proxy of the environment
        // (NODE_USE_ENV_PROXY / HTTP_PROXY).
        agent: new http.Agent({ keepAlive: false }),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let ended = false;
        res.on("data", (c: Buffer) => chunks.push(c));
        // a cut answer (error or close before the end) rejects, so that the CLI prints a JSON error.
        res.on("error", (e) => reject(e));
        res.on("close", () => {
          if (!ended) reject(new Error("the daemon answer was cut before its end"));
        });
        res.on("end", () => {
          ended = true;
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as OkEnvelope<unknown> | ErrorEnvelope);
          } catch (e) {
            reject(e instanceof Error ? e : new Error(String(e)));
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("daemon request timeout")));
    req.on("error", reject);
    req.end(data);
  });
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Returns the info of a running daemon, or undefined. A stale file (dead pid) is removed. */
export async function runningDaemon(strict = false): Promise<DaemonInfo | undefined> {
  const info = readDaemonFile();
  if (info === undefined) return undefined;
  if (!alive(info.pid)) {
    fs.rmSync(daemonFile(), { force: true });
    return undefined;
  }
  let reply: OkEnvelope<unknown> | ErrorEnvelope;
  try {
    reply = await post(info, "/session/status", {}, 5000);
  } catch (e) {
    // strict (session status/stop): a live daemon process that does not answer gives DAEMON_UNAVAILABLE.
    if (strict)
      throw new CliFailure(
        "DAEMON_UNAVAILABLE",
        `The daemon process ${info.pid} runs but did not answer: ${e instanceof Error ? (e.message.split("\n")[0] ?? "") : String(e)}`,
      );
    return undefined;
  }
  if (!reply.ok && strict)
    throw new CliFailure(
      reply.error.code === "BUSY" ? "BUSY" : "DAEMON_UNAVAILABLE",
      reply.error.message,
      reply.error.details,
    );
  return reply.ok ? info : undefined;
}

/** Starts `figma-headless-cli serve` detached (log in <tool home>/daemon.log) and waits until it answers. */
/** Spawn lock: only one client starts the daemon; a lock older than 120 s is stale. */
export function acquireSpawnLock(file: string, now = Date.now()): boolean {
  try {
    fs.closeSync(fs.openSync(file, "wx", 0o600));
    return true;
  } catch {
    try {
      if (now - fs.statSync(file).mtimeMs > 120_000) {
        fs.rmSync(file, { force: true });
        fs.closeSync(fs.openSync(file, "wx", 0o600));
        return true;
      }
    } catch {
      // another client took it
    }
    return false;
  }
}

async function waitForAnyDaemon(ms: number): Promise<DaemonInfo | undefined> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const d = await runningDaemon();
    if (d !== undefined) return d;
    await new Promise((r) => setTimeout(r, 500));
  }
  return undefined;
}

/** Starts `figma-headless-cli serve` detached (log in <tool home>/daemon.log) and waits until a daemon answers. */
export async function ensureDaemon(idleStopSec?: number): Promise<DaemonInfo> {
  // Tests set FIGMA_HEADLESS_CLI_NO_DAEMON=1: a test must never start a browser on the owner's profile by accident.
  if (process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"] === "1")
    throw new CliFailure("DAEMON_UNAVAILABLE", "FIGMA_HEADLESS_CLI_NO_DAEMON=1: the daemon is not started.");
  const cur = await runningDaemon();
  if (cur !== undefined) return cur;
  fs.mkdirSync(toolHome(), { recursive: true, mode: 0o700 });
  const lock = path.join(toolHome(), "daemon.spawn.lock");
  if (!acquireSpawnLock(lock)) {
    // Another client starts the daemon now: wait for it.
    const other = await waitForAnyDaemon(90_000);
    if (other !== undefined) return other;
    throw new CliFailure("DAEMON_UNAVAILABLE", "Another client started the daemon, but it did not answer within 90 s.");
  }
  try {
    const log = fs.openSync(path.join(toolHome(), "daemon.log"), "a", 0o600);
    const args = [CLI, "serve", ...(idleStopSec !== undefined ? ["--idle", String(idleStopSec)] : [])];
    const child = spawn(process.execPath, args, { detached: true, stdio: ["ignore", log, log], env: process.env });
    child.unref();
    fs.closeSync(log);
    const t0 = Date.now();
    while (Date.now() - t0 < 60_000) {
      await new Promise((r) => setTimeout(r, 300));
      const ok = await runningDaemon();
      if (ok !== undefined) return ok; // ours or one that another process started
      if (child.exitCode !== null) break;
    }
    // Our child stopped (for example the profile was locked by another daemon): look for that daemon.
    const other = await waitForAnyDaemon(15_000);
    if (other !== undefined) return other;
    throw new CliFailure("DAEMON_UNAVAILABLE", `The daemon did not start. See ${path.join(toolHome(), "daemon.log")}.`);
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/**
 * Throws CONFIG_MISMATCH if the daemon runs with another config than this client (the config decides the policy).
 * session status and session stop stay possible, so that the user can stop that daemon.
 */
export function assertSameConfig(info: DaemonInfo, route: string, hash = config().hash): void {
  if (route === "/session/status" || route === "/session/stop") return;
  if (info.protocol !== DAEMON_PROTOCOL)
    throw new CliFailure(
      "CONFIG_MISMATCH",
      `The daemon (pid ${info.pid}) is of another version of figma-headless-cli (protocol ${info.protocol ?? 1}, this client ${DAEMON_PROTOCOL}). Stop it with "figma-headless-cli session stop", then call again.`,
      { daemonProtocol: info.protocol ?? 1, clientProtocol: DAEMON_PROTOCOL },
    );
  if (info.configHash !== hash)
    throw new CliFailure(
      "CONFIG_MISMATCH",
      `The daemon (pid ${info.pid}) runs with another config (${info.configHash ?? "unknown"}, this client ${hash}). Stop it with "figma-headless-cli session stop", then call again.`,
      { daemonConfigHash: info.configHash ?? null, clientConfigHash: hash },
    );
}

/**
 * Client time limit of one call: the base limit, plus the publish wait (PUBLISH_WAIT_MS) for a confirm of library.publish.
 * After the click the daemon waits until Figma ends the publish (more than 4 minutes on the Design Kit, live 2026-12-08);
 * a client that stops waiting earlier gets DAEMON_UNAVAILABLE while the publish still runs.
 */
export function callTimeoutMs(route: string, body: unknown, baseMs: number): number {
  const confirm =
    typeof body === "object" && body !== null && typeof (body as Record<string, unknown>)["confirm"] === "string";
  return route === "/library/publish" && confirm ? baseMs + PUBLISH_WAIT_MS : baseMs;
}

/** Client time limit of one MCP tool call (MCP name: library_publish = library.publish), as callTimeoutMs. */
export function toolCallTimeoutMs(tool: string, args: unknown, baseMs: number): number {
  const op = OP_META.find((o) => o.id.replace(".", "_") === tool);
  return op !== undefined ? callTimeoutMs(op.route, args, baseMs) : baseMs;
}

/**
 * Sends one operation to the daemon (starts it when needed). A live daemon gets the operation only: no
 * /session/status probe first. A refused connection (a dead daemon whose pid is reused) or a draining
 * daemon (BUSY with details.draining: nothing ran) takes the start path.
 */
export async function callDaemon(
  route: string,
  body: unknown,
  timeoutMs: number,
): Promise<OkEnvelope<unknown> | ErrorEnvelope> {
  const cur = process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"] === "1" ? undefined : readDaemonFile();
  if (cur !== undefined && alive(cur.pid)) {
    try {
      assertSameConfig(cur, route);
    } catch (mismatch) {
      // Only a daemon that answers can mismatch: a stale file (crash, pid reused) takes the start path; a stopping daemon (for example after a config change) is waited for. This rare
      // path costs one status request.
      let st: OkEnvelope<unknown> | ErrorEnvelope;
      try {
        st = await post(cur, "/session/status", {}, 5000);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ECONNREFUSED") throw mismatch;
        if (isDaemonProcess(cur.pid)) await waitForExit(cur.pid);
        return callAfterStart(route, body, timeoutMs);
      }
      if (st.ok || st.error.details?.["draining"] !== true) throw mismatch;
      // A daemon of another protocol may not say failStop: no send after its stop.
      if (cur.protocol !== DAEMON_PROTOCOL) throw mismatch;
      // A fail-stop goes back to the caller here too.
      if (st.error.details["failStop"] !== undefined) throw new CliFailure("BUSY", st.error.message, st.error.details);
      await waitForExit(cur.pid);
      return callAfterStart(route, body, timeoutMs);
    }
    try {
      const r = await post(cur, route, body, timeoutMs);
      // A fail-stop BUSY goes back to the caller: the call may have waited in a queue, so a new send could change the
      // order of writes.
      if (r.ok || r.error.details?.["draining"] !== true || r.error.details["failStop"] !== undefined) return r;
      // A stopping daemon still holds the profile: wait until its process ends, then start a new one (a start during the stop failed on the profile lock).
      await waitForExit(cur.pid);
    } catch (e) {
      if (e instanceof CliFailure) throw e;
      if ((e as NodeJS.ErrnoException).code !== "ECONNREFUSED")
        throw new CliFailure("DAEMON_UNAVAILABLE", e instanceof Error ? e.message : String(e));
      // A stopping daemon closes its port before its browser: wait for it.
      if (isDaemonProcess(cur.pid)) await waitForExit(cur.pid);
    }
  }
  return callAfterStart(route, body, timeoutMs);
}

/**
 * True when the process of the pid is a figma-headless-cli daemon (its command line has the CLI and "serve"). Only for
 * a refused connection with a live pid: a stopping daemon (port closed, browser still open) is waited for, a reused
 * pid is a stale file. One ps call for one pid, on this rare path only.
 */
export function isDaemonProcess(pid: number): boolean {
  const cmd = processIo.commandOf(pid);
  return cmd !== undefined && isDaemonCommand(cmd);
}

/** True when a command line starts a figma-headless-cli daemon. Pure: tested. */
export function isDaemonCommand(cmd: string): boolean {
  // node .../src/cli.ts serve (the client start), node .../dist/src/cli.js serve, bin/figma-headless-cli serve.
  return /(?:\bcli\.(?:ts|js)|\bfigma-headless-cli)\s+serve\b/.test(cmd);
}

/** The command line of a process (ps), or undefined. Tests replace it: a sandbox can deny the process table. */
export const processIo = {
  commandOf: (pid: number): string | undefined => {
    try {
      return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
    } catch {
      return undefined;
    }
  },
};

/** Waits until a stopping daemon process ends (at most 90 s); no second daemon while it holds the profile. */
async function waitForExit(pid: number): Promise<void> {
  for (const t0 = Date.now(); alive(pid);) {
    if (Date.now() - t0 >= 90_000)
      throw new CliFailure("DAEMON_UNAVAILABLE", `The stopping daemon (pid ${pid}) did not end within 90 s.`);
    await new Promise((res) => setTimeout(res, 200));
  }
}

async function callAfterStart(
  route: string,
  body: unknown,
  timeoutMs: number,
): Promise<OkEnvelope<unknown> | ErrorEnvelope> {
  const info = await ensureDaemon();
  assertSameConfig(info, route);
  try {
    return await post(info, route, body, timeoutMs);
  } catch (e) {
    throw new CliFailure("DAEMON_UNAVAILABLE", e instanceof Error ? e.message : String(e));
  }
}

/**
 * The body with raw: true when the route is a read operation: scripts that
 * parse the raw output (parity, compare, speed, MCP resources) ask for it; other classes are unchanged.
 */
export function rawBody(route: string, body: Record<string, unknown>): Record<string, unknown> {
  return OP_META.find((m) => m.route === route)?.cls === "read" ? { ...body, raw: true } : body;
}
