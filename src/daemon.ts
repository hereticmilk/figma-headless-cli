// Daemon: one headless browser, one tab per file, HTTP on 127.0.0.1 only, bearer token from a 0600 file.
// Started by `figma-headless-cli serve` (the CLI starts it on demand). Stops after an idle time. Routes = spec/openapi.yaml.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { openSession, type Session } from "./browser.ts";
import { CALLER_HEADER, sanitizeCaller, WAIT_HEADER, withCaller, withRequest } from "./caller.ts";
import { CliFailure } from "./errors.ts";
import { parsePs, treeRssKiB } from "./metrics.ts";
import { errorEnvelope, resultEnvelope, type RunMeta } from "./output.ts";
import type { OpCtx } from "./ops.ts";
import { OPS } from "./registry.ts";
import { DAEMON_PROTOCOL, daemonFile, readDaemonFile, writeDaemonFile } from "./daemon-file.ts";
import { assertConfigUnchanged, config, configWatch } from "./config.ts";
import { profileDir } from "./paths.ts";
import { restSource } from "./rest.ts";
import { failStopped, onFailStop, Tabs } from "./tabs.ts";
import { execFileSync } from "node:child_process";

/** Constant-time compare of the Authorization header with "Bearer <token>". */
export function authorized(header: string | undefined, token: string): boolean {
  const want = Buffer.from(`Bearer ${token}`);
  const got = Buffer.from(header ?? "");
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

const STATUS_BY_CODE: Record<string, number> = {
  USAGE: 400,
  URL_REJECTED: 400,
  WRITE_REJECTED: 403,
  DENIED_FILE: 403,
  CLICK_REJECTED: 403,
  GATE_REJECTED: 403,
  READ_VIOLATION: 409,
  CONFIRM_REQUIRED: 409,
  CONFIRM_INVALID: 409,
  NOT_FOUND: 404,
  NOT_IMPLEMENTED: 501,
  NEEDS_TOKEN: 403,
  // FigJam and Slides: outside the scope of the tool.
  NOT_SUPPORTED: 501,
  BUSY: 409,
  // The upstream tool failed; the daemon worked.
  TOOL_ERROR: 502,
};

/** Largest request body (bytes). */
export const MAX_BODY_BYTES = 20 * 1024 * 1024;

/**
 * The request body as a JSON object: before, invalid JSON gave INTERNAL (HTTP 500), an oversized
 * body a socket reset, and an array or a primitive passed. Now each is USAGE (HTTP 400) with a JSON envelope.
 */
export function parseBody(chunks: Buffer[], tooBig: boolean): Record<string, unknown> {
  if (tooBig) throw new CliFailure("USAGE", `The request body is larger than ${MAX_BODY_BYTES / 1024 / 1024} MiB.`);
  if (chunks.length === 0) return {};
  let text: string;
  try {
    // RFC 8259 section 8.1: JSON text is UTF-8; a bad byte is refused, not replaced.
    text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new CliFailure("USAGE", "The request body is not UTF-8.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CliFailure("USAGE", "The request body is not JSON.");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    throw new CliFailure("USAGE", "The request body must be a JSON object.");
  return parsed as Record<string, unknown>;
}

/**
 * Reads a request body. Over MAX_BODY_BYTES it resolves at once with tooBig without waiting for the rest of a slow upload.
 * The caller answers 400 and closes the connection.
 */
export function readBody(req: http.IncomingMessage): Promise<{ chunks: Buffer[]; tooBig: boolean }> {
  // A declared size over the limit: no wait for any body byte.
  if (Number(req.headers["content-length"] ?? 0) > MAX_BODY_BYTES) {
    req.pause();
    return Promise.resolve({ chunks: [], tooBig: true });
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on("data", (c: Buffer) => {
      if (done) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        done = true;
        req.pause();
        resolve({ chunks: [], tooBig: true });
      } else chunks.push(c);
    });
    req.on("end", () => {
      if (!done) resolve({ chunks, tooBig: false });
      done = true;
    });
    req.on("error", () => {
      if (!done) resolve({ chunks: [], tooBig: true });
      done = true;
    });
  });
}

/** Splits the input "raw" (boolean, default false) from the body of a request. Other types of "raw" are USAGE. */
export function takeRaw(parsed: unknown): { body: Record<string, unknown>; raw: boolean } {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { body: {}, raw: false };
  const { raw, ...body } = parsed as Record<string, unknown>;
  if (raw !== undefined && typeof raw !== "boolean") throw new CliFailure("USAGE", '"raw" must be true or false.');
  return { body, raw: raw === true };
}

/** Header of the client protocol (src/daemon-file.ts DAEMON_PROTOCOL); src/client.ts post sends it. */
export const PROTOCOL_HEADER = "x-figma-headless-cli-protocol";

/**
 * Refuses a client that names another protocol. A request without
 * the header is accepted: plain HTTP clients (docs/clients.md, curl) do not send it, so an MCP server of version 1 that
 * is still connected after an update is not detected here; CHANGELOG.md tells to reconnect MCP servers after an update.
 * session status and stop stay possible.
 */
export function assertClientProtocol(header: string | string[] | undefined, route: string): void {
  if (route === "/session/status" || route === "/session/stop") return;
  if (header === undefined || header === String(DAEMON_PROTOCOL)) return;
  throw new CliFailure(
    "CONFIG_MISMATCH",
    `The client is of another version of figma-headless-cli (protocol ${String(header)}, daemon ${DAEMON_PROTOCOL}). Reconnect the MCP server or update the client, then call again.`,
    { clientProtocol: String(header), daemonProtocol: DAEMON_PROTOCOL },
  );
}

export function httpStatusFor(code: string): number {
  return STATUS_BY_CODE[code] ?? 500;
}

function rssMiB(profile: string): number | undefined {
  try {
    const kib = treeRssKiB(
      parsePs(execFileSync("ps", ["-axo", "pid=,ppid=,rss=,command="], { encoding: "utf8", maxBuffer: 32 << 20 })),
      `--user-data-dir=${profile}`,
    );
    return kib > 0 ? Math.round((kib / 1024) * 10) / 10 : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Meta of a daemon answer: no process-table scan (two or three ps scans per call, and an instant value
 * reported as the sampled peak). session.status reports the current memory once.
 */
export function daemonMeta(
  t0: number,
  channel: "chrome" | "chromium",
  version: string | undefined,
  extra: { warm?: boolean; multiplayerFrames?: number; queuedMs?: number } = {},
): RunMeta {
  const m: RunMeta = { durationMs: Date.now() - t0, browser: { channel, headless: true }, daemon: true };
  if (version !== undefined) m.browser.version = version;
  if (extra.warm !== undefined) m.warm = extra.warm;
  if (extra.multiplayerFrames !== undefined) m.multiplayerFrames = extra.multiplayerFrames;
  if (extra.queuedMs !== undefined) m.queuedMs = extra.queuedMs;
  return m;
}

/**
 * BUSY of a stopping daemon (nothing ran). After a fail-stop it carries details.failStop, so the client returns it to
 * the caller and does not send the call again.
 */
export function stoppingBusy(clientProtocol?: string | string[]): CliFailure {
  const reason = failStopped();
  // A client of another protocol does not know failStop and sends a draining call again to the next daemon: no draining
  // for it at any stop; it reports the BUSY or a config mismatch.
  const old = clientProtocol !== undefined && String(clientProtocol) !== String(DAEMON_PROTOCOL);
  return new CliFailure("BUSY", "The daemon is stopping; start a new call after it ends.", {
    ...(old ? {} : { draining: true }),
    ...(reason !== undefined ? { failStop: reason } : {}),
  });
}

/** Time for the browser close at the daemon stop. */
const BROWSER_CLOSE_MS = 10_000;

export async function serve(idleStopSec: number): Promise<void> {
  const profile = profileDir();
  const session: Session = await openSession({ profile, headless: true });
  const tabs = new Tabs(session.context);
  const started = new Date();
  const version = session.context.browser()?.version();
  let idleTimer: NodeJS.Timeout | undefined;
  let inFlight = 0;
  let stopping = false;
  let draining = false;
  const token = crypto.randomBytes(32).toString("hex");

  const stop = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    server.close();
    // each close has a limit (a hung page never keeps the daemon; session stop and fail-stop use this path).
    await tabs.closeAll();
    await Promise.race([
      session.close().catch(() => undefined),
      new Promise<void>((r) => setTimeout(r, BROWSER_CLOSE_MS).unref()),
    ]);
    const cur = readDaemonFile();
    if (cur?.pid === process.pid) fs.rmSync(daemonFile(), { force: true });
    process.exit(0);
  };
  const touch = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      // An upload in progress also keeps the daemon.
      if (inFlight === 0 && reading.size === 0) void stop();
      else touch();
    }, idleStopSec * 1000);
  };
  // Config watch: an edited or broken config stops the daemon. New calls get BUSY at once; the
  // running calls end first (a write is not cut), then the daemon stops. The next call starts a daemon with the new
  // config.
  // Requests that still read their body: a stop refuses them (BUSY, nothing ran) instead of waiting for a slow upload
  // Operations that already run are waited for.
  const reading = new Set<() => void>();
  const startDraining = (): void => {
    draining = true;
    for (const refuse of [...reading]) refuse();
  };
  const watch = configWatch(config(), (reason) => {
    if (!draining) console.error(`[${new Date().toISOString()}] stopping: ${reason}`);
    startDraining();
    if (inFlight === 0) void stop();
  });
  setInterval(watch, 5000).unref();
  // Fail-stop: a page that did not close. No new request (draining), the browser closes with a limit, the daemon
  // exits; the running calls are not waited for (one of them may wait for the hung page).
  onFailStop(() => {
    startDraining();
    void stop();
  });

  const ctx: OpCtx = {
    tabs,
    context: session.context,
    status: () => {
      const rss = rssMiB(profile);
      return {
        running: true,
        pid: process.pid,
        startedAt: started.toISOString(),
        idleStopSec,
        tabs: tabs.list().map((t) => ({
          fileKey: t.key,
          fileName: t.info.fileName,
          openedAt: t.openedAt.toISOString(),
          lastUsedAt: t.lastUsedAt.toISOString(),
          queued: tabs.queue.queued(t.key),
        })),
        ...(rss !== undefined ? { rssMiB: rss } : {}),
        restSource: restSource(),
      };
    },
    // Draining: from this moment no new request is accepted; the stop runs when the
    // accepted requests (this stop request included) have ended.
    stop: () => {
      startDraining();
      const wait = (): void => {
        if (inFlight <= 0) void stop();
        else setTimeout(wait, 50);
      };
      setTimeout(wait, 50);
    },
    inFlight: () => inFlight,
    foreignNavigation: () => session.foreignNavigation(),
  };

  // Implemented daemon operations only: a disabled operation has no route.
  const byRoute = new Map(OPS.filter((o) => o.daemon && o.implemented).map((o) => [o.route, o]));
  const server = http.createServer((req, res) => {
    const t0 = Date.now();
    const send = (status: number, body: unknown): void => {
      const s = JSON.stringify(body);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(s) });
      res.end(s);
    };
    const meta = (warm?: boolean, multiplayerFrames?: number, queuedMs?: number): RunMeta =>
      daemonMeta(t0, session.channel, version, {
        ...(warm !== undefined ? { warm } : {}),
        ...(multiplayerFrames !== undefined ? { multiplayerFrames } : {}),
        ...(queuedMs !== undefined ? { queuedMs } : {}),
      });
    const op = byRoute.get((req.url ?? "").split("?")[0] ?? "");
    const id = op?.id ?? "unknown";
    if (!authorized(req.headers.authorization, token)) {
      send(401, errorEnvelope(id, new CliFailure("USAGE", "Missing or wrong bearer token.")));
      return;
    }
    if (req.method !== "POST" || op === undefined) {
      send(404, errorEnvelope(id, new CliFailure("NOT_FOUND", "No such operation.")));
      return;
    }
    // A stopping daemon takes no new request, also before its body so an upload cannot delay the stop. details.draining: nothing ran.
    if (draining) {
      res.setHeader("connection", "close");
      send(409, errorEnvelope(op.id, stoppingBusy(req.headers[PROTOCOL_HEADER])));
      req.resume();
      return;
    }
    // An upload is in `reading` (it keeps the idle stop away); inFlight counts only the
    // operations that run, so session stop is not refused for an upload (a hung upload blocked
    // the stop).
    touch();
    const ended = (): void => {
      touch();
      // The last request of a stopping daemon ends: stop now so a config change cannot leave it in the stopping state.
      if (draining && inFlight === 0 && reading.size === 0) void stop();
    };
    let refused = false;
    const refuse = (): void => {
      refused = true;
      reading.delete(refuse);
      res.setHeader("connection", "close");
      send(409, errorEnvelope(op.id, stoppingBusy(req.headers[PROTOCOL_HEADER])));
      // Close after the answer is out (a destroy before it could cut the JSON).
      res.on("finish", () => req.destroy());
      ended();
    };
    reading.add(refuse);
    void readBody(req).then(({ chunks, tooBig }) => {
      reading.delete(refuse);
      if (refused) return;
      if (tooBig) {
        // At once, also while the client still sends; then close the connection.
        res.setHeader("connection", "close");
        res.on("finish", () => req.destroy());
        const env = errorEnvelope(
          op.id,
          new CliFailure("USAGE", `The request body is larger than ${MAX_BODY_BYTES / 1024 / 1024} MiB.`),
        );
        send(400, env);
        ended();
        return;
      }
      if (draining) {
        // details.draining: the client takes the start path (src/client.ts callDaemon); nothing ran.
        send(409, errorEnvelope(op.id, stoppingBusy(req.headers[PROTOCOL_HEADER])));
        ended();
        return;
      }
      inFlight++;
      void (async () => {
        try {
          assertConfigUnchanged(op.id, config());
          assertClientProtocol(req.headers[PROTOCOL_HEADER], op.route);
          const parsed = parseBody(chunks, false);
          // raw: true (read operations): the raw output; the input never reaches the operation (or the upstream).
          const { body, raw } = takeRaw(parsed);
          if (raw && op.cls !== "read")
            throw new CliFailure("USAGE", `"raw" is an input of read operations only (${op.id} is ${op.cls}).`);
          const caller = sanitizeCaller(req.headers[CALLER_HEADER]);
          const reqCtx: OpCtx = { ...ctx, caller, noWait: req.headers[WAIT_HEADER] === "no" };
          // A client that closes the connection before the answer no longer waits: no version is saved for it.
          const state = { gone: false };
          res.on("close", () => {
            if (!res.writableEnded) state.gone = true;
          });
          const { data, warm, multiplayerFrames, queuedMs } = await withRequest(state, () =>
            withCaller(caller, () => op.run(reqCtx, body)),
          );
          const foreign = session.foreignNavigation();
          if (foreign !== undefined) throw foreign;
          send(200, resultEnvelope(op, data, meta(warm, multiplayerFrames, queuedMs), raw));
        } catch (e) {
          const env = errorEnvelope(op.id, e, meta());
          send(httpStatusFor(env.error.code), env);
        } finally {
          inFlight--;
          ended();
        }
      })();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  writeDaemonFile({
    pid: process.pid,
    port,
    token,
    startedAt: started.toISOString(),
    idleStopSec,
    configHash: config().hash,
    protocol: DAEMON_PROTOCOL,
    mcpApps: process.env["ENABLE_MCP_APPS"] ?? "",
  });
  // No process-wide uncaughtException handler: the egress proxy handles its own socket errors
  // (src/proxy.ts, test/proxy.test.ts); any other uncaught error stops the daemon instead of serving in an unknown
  // state. The next call starts a new daemon.
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
  session.context.on("close", () => void stop());
  touch();
}
