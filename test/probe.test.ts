// Routine calls do no extra work: no status probe before
// a call to a live daemon, no process-table scan in routine meta, the real browser channel, no sampler in the daemon,
// no process-wide exception handler.
import "./isolate.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { openSession } from "../src/browser.ts";
import { callDaemon, isDaemonCommand, isDaemonProcess, processIo } from "../src/client.ts";
import { main } from "../src/cli.ts";
import { config } from "../src/config.ts";
import { DAEMON_PROTOCOL, daemonFile, writeDaemonFile } from "../src/daemon-file.ts";
import { daemonMeta } from "../src/daemon.ts";
import { testRoot } from "../src/paths.ts";

// Own state folder: other test files of the run write daemon.json too.
process.env["FIGMA_HEADLESS_CLI_HOME"] = fs.mkdtempSync(path.join(testRoot(), "probe-home-"));

async function withFakeDaemon(
  answer: (route: string) => { status: number; body: unknown },
  fn: (routes: string[]) => Promise<void>,
): Promise<void> {
  const routes: string[] = [];
  const server = http.createServer((req, res) => {
    routes.push(req.url ?? "");
    const a = answer(req.url ?? "");
    res.writeHead(a.status, { "content-type": "application/json" });
    res.end(JSON.stringify(a.body));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const old = process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"];
  process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"] = "0";
  try {
    writeDaemonFile({
      pid: process.pid,
      port: (server.address() as AddressInfo).port,
      token: "t",
      startedAt: "",
      idleStopSec: 60,
      configHash: config().hash,
      protocol: DAEMON_PROTOCOL,
    });
    await fn(routes);
  } finally {
    process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"] = old;
    fs.rmSync(daemonFile(), { force: true });
    server.close();
  }
}

test("a call to a live daemon sends the operation only (no /session/status probe first)", async () => {
  await withFakeDaemon(
    () => ({ status: 200, body: { ok: true, command: "file.info", data: {}, meta: {} } }),
    async (routes) => {
      const env = await callDaemon("/file/info", { url: "u" }, 5000);
      assert.equal(env.ok, true);
      assert.deepEqual(routes, ["/file/info"]);
    },
  );
});

test("daemon meta: no RSS (no process-table scan), the real browser channel", () => {
  const m = daemonMeta(Date.now() - 5, "chromium", "131.0", { warm: true });
  assert.equal(m.browser.channel, "chromium");
  assert.equal(m.browser.version, "131.0");
  assert.equal(m.peakRssMiB, undefined);
  assert.equal(m.warm, true);
  assert.equal(m.daemon, true);
});

test("openSession without sampleMemory starts no memory sampler; meta has no peak", async () => {
  const profile = path.join(testRoot(), `session-nosample-${process.pid}`);
  const context = {
    on: () => undefined,
    route: () => Promise.resolve(),
    pages: () => [{}],
    browser: () => null,
    close: () => Promise.resolve(),
  };
  try {
    const s = await openSession({
      profile,
      headless: true,
      proxy: false,
      launcher: (() => Promise.resolve(context)) as unknown as NonNullable<
        Parameters<typeof openSession>[0]["launcher"]
      >,
    });
    assert.equal(s.channel === "chrome" || s.channel === "chromium", true);
    const m = await s.meta();
    assert.equal(m.peakRssMiB, undefined);
    await s.close();
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

test("the daemon installs no process-wide uncaughtException handler (the proxy handles its socket errors)", () => {
  const src = fs.readFileSync(new URL("../src/daemon.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /process\.on\(\s*["']uncaughtException/);
});

test("a stale daemon file (pid reused, port closed) with another config takes the start path, not CONFIG_MISMATCH", async () => {
  const server = http.createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((r) => server.close(() => r()));
  const old = process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"];
  process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"] = "0";
  writeDaemonFile({ pid: process.pid, port, token: "t", startedAt: "", idleStopSec: 60, configHash: "other" });
  try {
    const p = callDaemon("/file/info", { url: "u" }, 5000);
    process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"] = "1"; // the start path stops here with DAEMON_UNAVAILABLE
    // The start path (DAEMON_UNAVAILABLE of FIGMA_HEADLESS_CLI_NO_DAEMON=1), not CONFIG_MISMATCH.
    await assert.rejects(p, { code: "DAEMON_UNAVAILABLE", message: /NO_DAEMON/ });
  } finally {
    process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"] = old;
    fs.rmSync(daemonFile(), { force: true });
  }
});

test("session status sends one request", async () => {
  await withFakeDaemon(
    () => ({ status: 200, body: { ok: true, command: "session.status", data: { running: true }, meta: {} } }),
    async (routes) => {
      const env = await main(["session", "status"]);
      assert.equal(env.ok, true);
      assert.deepEqual(routes, ["/session/status"]);
    },
  );
});

test("a draining daemon: the client waits until its process ends before the start path", async () => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 400)"], { stdio: "ignore" });
  const routes: string[] = [];
  const server = http.createServer((req, res) => {
    routes.push(req.url ?? "");
    res.writeHead(409, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        ok: false,
        command: "file.info",
        error: { code: "BUSY", message: "m", details: { draining: true } },
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const old = process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"];
  process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"] = "0";
  try {
    writeDaemonFile({
      pid: child.pid ?? 0,
      port: (server.address() as AddressInfo).port,
      token: "t",
      startedAt: "",
      idleStopSec: 60,
      configHash: config().hash,
      protocol: DAEMON_PROTOCOL,
    });
    const p = callDaemon("/file/info", { url: "u" }, 5000);
    process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"] = "1";
    await assert.rejects(p, { code: "DAEMON_UNAVAILABLE" });
    // The start path ran only after the old daemon process ended.
    assert.notEqual(child.exitCode, null);
    // The operation went once (nothing ran on the draining daemon).
    assert.deepEqual(routes, ["/file/info"]);
  } finally {
    process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"] = old;
    fs.rmSync(daemonFile(), { force: true });
    server.close();
    child.kill();
  }
});

test("session status: a live pid that refuses the connection gives DAEMON_UNAVAILABLE; the file stays", async () => {
  const server = http.createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((r) => server.close(() => r()));
  writeDaemonFile({ pid: process.pid, port, token: "t", startedAt: "", idleStopSec: 60, protocol: DAEMON_PROTOCOL });
  try {
    const env = await main(["session", "status"]);
    assert.equal(env.ok, false);
    assert.equal(env.ok === false ? env.error.code : "", "DAEMON_UNAVAILABLE");
    assert.equal(fs.existsSync(daemonFile()), true);
  } finally {
    fs.rmSync(daemonFile(), { force: true });
  }
});

test("a stopping daemon with another config: the client waits until its process ends, then starts", async () => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 400)"], { stdio: "ignore" });
  const routes: string[] = [];
  const server = http.createServer((req, res) => {
    routes.push(req.url ?? "");
    res.writeHead(409, { "content-type": "application/json" });
    res.end(
      JSON.stringify({ ok: false, command: "x", error: { code: "BUSY", message: "m", details: { draining: true } } }),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const old = process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"];
  process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"] = "0";
  try {
    writeDaemonFile({
      pid: child.pid ?? 0,
      port: (server.address() as AddressInfo).port,
      token: "t",
      startedAt: "",
      idleStopSec: 60,
      configHash: "other",
      protocol: DAEMON_PROTOCOL,
    });
    const p = callDaemon("/file/info", { url: "u" }, 5000);
    process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"] = "1";
    await assert.rejects(p, { code: "DAEMON_UNAVAILABLE", message: /NO_DAEMON/ });
    assert.notEqual(child.exitCode, null);
    assert.deepEqual(routes, ["/session/status"]);
  } finally {
    process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"] = old;
    fs.rmSync(daemonFile(), { force: true });
    server.close();
    child.kill();
  }
});

test("a refused connection: a stopping daemon process is waited for, another process (reused pid) is a stale file", async () => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 500)", "/x/src/cli.ts", "serve"], {
    stdio: "ignore",
  });
  // The command line comes from a fake process lookup: the merge sandbox denies the process table (ps).
  const commandOf = processIo.commandOf;
  processIo.commandOf = (pid) =>
    pid === child.pid ? `${process.execPath} -e x /x/src/cli.ts serve` : `${process.execPath} --test`;
  assert.equal(isDaemonProcess(child.pid ?? 0), true);
  assert.equal(isDaemonProcess(process.pid), false);
  const server = http.createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((r) => server.close(() => r()));
  const old = process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"];
  process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"] = "0";
  try {
    const info = {
      port,
      token: "t",
      startedAt: "",
      idleStopSec: 60,
      configHash: config().hash,
      protocol: DAEMON_PROTOCOL,
    };
    writeDaemonFile({ ...info, pid: child.pid ?? 0 });
    const p = callDaemon("/file/info", { url: "u" }, 5000);
    process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"] = "1";
    await assert.rejects(p, { code: "DAEMON_UNAVAILABLE", message: /NO_DAEMON/ });
    assert.notEqual(child.exitCode, null); // the start path came after the stopping daemon ended
  } finally {
    processIo.commandOf = commandOf;
    process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"] = old;
    fs.rmSync(daemonFile(), { force: true });
    child.kill();
  }
});

test("isDaemonCommand knows the documented start bin/figma-headless-cli serve and the built cli.js", () => {
  assert.equal(isDaemonCommand("/usr/local/bin/node /x/bin/figma-headless-cli serve"), true);
  assert.equal(isDaemonCommand("/usr/local/bin/node /x/dist/src/cli.js serve --idle 60"), true);
  assert.equal(isDaemonCommand("/usr/local/bin/node /x/src/cli.ts serve"), true);
  assert.equal(isDaemonCommand("/usr/local/bin/node --test test/probe.test.ts"), false);
  assert.equal(isDaemonCommand("/usr/local/bin/node /x/bin/figma-headless-cli session stop"), false);
  // isDaemonProcess uses the process lookup; no command (ps denied or no process) is not a daemon.
  const commandOf = processIo.commandOf;
  try {
    processIo.commandOf = () => undefined;
    assert.equal(isDaemonProcess(1), false);
    processIo.commandOf = () => "node /x/bin/figma-headless-cli serve";
    assert.equal(isDaemonProcess(1), true);
  } finally {
    processIo.commandOf = commandOf;
  }
});

test("session status with a tool home outside the state root gives a JSON USAGE error", async () => {
  const old = process.env["FIGMA_HEADLESS_CLI_HOME"];
  process.env["FIGMA_HEADLESS_CLI_HOME"] = "/nonexistent-figma-headless-cli-home";
  try {
    for (const words of [
      ["session", "status"],
      ["session", "stop"],
    ]) {
      const env = await main(words);
      assert.equal(env.ok, false);
      assert.equal(env.ok === false ? env.error.code : "", "USAGE");
    }
  } finally {
    process.env["FIGMA_HEADLESS_CLI_HOME"] = old;
  }
});

test("a BUSY of a fail-stop goes back to the caller; the client does not send the call again", async () => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 2000)"], { stdio: "ignore" });
  const routes: string[] = [];
  const server = http.createServer((req, res) => {
    routes.push(req.url ?? "");
    res.writeHead(409, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        ok: false,
        command: "file.info",
        error: { code: "BUSY", message: "m", details: { draining: true, failStop: "a tab did not close" } },
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const old = process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"];
  process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"] = "0";
  try {
    writeDaemonFile({
      pid: child.pid ?? 0,
      port: (server.address() as AddressInfo).port,
      token: "t",
      startedAt: "",
      idleStopSec: 60,
      configHash: config().hash,
      protocol: DAEMON_PROTOCOL,
    });
    const t0 = Date.now();
    const r = await callDaemon("/file/info", { url: "u" }, 5000);
    assert.equal(r.ok, false);
    assert.equal(r.ok === false ? r.error.code : "", "BUSY");
    assert.ok(Date.now() - t0 < 1500, "no wait for the old daemon and no new start");
    assert.deepEqual(routes, ["/file/info"]);
  } finally {
    process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"] = old;
    fs.rmSync(daemonFile(), { force: true });
    server.close();
    child.kill();
  }
});

test("a fail-stop BUSY of the status request (another config) goes back to the caller", async () => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 2000)"], { stdio: "ignore" });
  const routes: string[] = [];
  const server = http.createServer((req, res) => {
    routes.push(req.url ?? "");
    res.writeHead(409, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        ok: false,
        command: "x",
        error: { code: "BUSY", message: "m", details: { draining: true, failStop: "a tab did not close" } },
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const old = process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"];
  process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"] = "0";
  try {
    writeDaemonFile({
      pid: child.pid ?? 0,
      port: (server.address() as AddressInfo).port,
      token: "t",
      startedAt: "",
      idleStopSec: 60,
      configHash: "other",
      protocol: DAEMON_PROTOCOL,
    });
    const t0 = Date.now();
    // Thrown like the other refusals of this path, so that the caller builds the envelope of its own command.
    await assert.rejects(callDaemon("/file/info", { url: "u" }, 5000), (e: unknown) => {
      const f = e as { code?: string; details?: Record<string, unknown> };
      return f.code === "BUSY" && f.details?.["failStop"] === "a tab did not close";
    });
    assert.ok(Date.now() - t0 < 1500, "no wait for the old daemon and no new start");
    assert.deepEqual(routes, ["/session/status"]);
  } finally {
    process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"] = old;
    fs.rmSync(daemonFile(), { force: true });
    server.close();
    child.kill();
  }
});

test("a daemon of another protocol that is stopping gives CONFIG_MISMATCH; the call is not sent", async () => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 2000)"], { stdio: "ignore" });
  const routes: string[] = [];
  const server = http.createServer((req, res) => {
    routes.push(req.url ?? "");
    res.writeHead(409, { "content-type": "application/json" });
    res.end(
      JSON.stringify({ ok: false, command: "x", error: { code: "BUSY", message: "m", details: { draining: true } } }),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const old = process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"];
  process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"] = "0";
  try {
    writeDaemonFile({
      pid: child.pid ?? 0,
      port: (server.address() as AddressInfo).port,
      token: "t",
      startedAt: "",
      idleStopSec: 60,
      configHash: config().hash,
      protocol: 2,
    });
    const t0 = Date.now();
    await assert.rejects(callDaemon("/tools/figma_set_fills", { nodeId: "1:2" }, 5000), { code: "CONFIG_MISMATCH" });
    assert.ok(Date.now() - t0 < 1500, "no wait for the old daemon");
    assert.deepEqual(routes, ["/session/status"]);
  } finally {
    process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"] = old;
    fs.rmSync(daemonFile(), { force: true });
    server.close();
    child.kill();
  }
});
