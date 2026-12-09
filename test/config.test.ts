// User config (src/config.ts): file choice, checks, safe defaults, config hash in the daemon file and the journal.
import "./isolate.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { assertSameConfig } from "../src/client.ts";
import { DAEMON_PROTOCOL } from "../src/daemon-file.ts";
import { assertClientProtocol } from "../src/daemon.ts";
import { assertConfigUnchanged, config, configFile, configWatch, loadConfig } from "../src/config.ts";
import { appendJournal } from "../src/policy.ts";
import { testRoot } from "../src/paths.ts";
import { versionTitle } from "../src/versioning.ts";

const SRC = new URL("../src/", import.meta.url);

function tmpDir(name: string): string {
  const d = path.join(testRoot(), `${name}-${process.pid}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function writeCfg(dir: string, body: unknown): string {
  const f = path.join(dir, "config.json");
  fs.writeFileSync(f, typeof body === "string" ? body : JSON.stringify(body));
  return f;
}

test("no config file: safe defaults (no work file, no write target, no create name)", () => {
  const home = tmpDir("cfg-home");
  const c = loadConfig({ HOME: home, XDG_CONFIG_HOME: path.join(home, "xdg") });
  assert.equal(c.file, null);
  assert.equal(c.home, path.join(home, ".figma-headless-cli"));
  assert.equal(c.journalDir, path.join(home, ".figma-headless-cli", "journal"));
  assert.deepEqual(c.workFiles, []);
  assert.deepEqual(c.scratchKeys, []);
  assert.deepEqual(c.releasedKeys, []);
  assert.equal(c.testFolder, null);
  assert.deepEqual(c.draftsFileNames, []);
  assert.equal(c.testFileNamePattern, null);
  assert.deepEqual(c.branchNames, []);
  assert.deepEqual(c.outputRoots, []);
  assert.equal(c.blockWorkFiles, false);
  assert.equal(c.versionSuffix, " (figma-headless-cli)");
});

test("with the defaults every write and gate target is refused and file create permits no name", () => {
  const home = tmpDir("default-deny-policy");
  // A child process: the policy constants are read from the config at import.
  const code = `
    const { assertAllowedTarget, allowedByKey, DENY_KEYS } = await import(${JSON.stringify(new URL("policy.ts", SRC).href)});
    const { createDraft } = await import(${JSON.stringify(new URL("drafts.ts", SRC).href)});
    const out = { deny: DENY_KEYS.length, byKey: allowedByKey("AnyFileKeyAAAAAAAAAAAA", undefined), refused: [] };
    for (const loc of [{ kind: "project", id: "111222333" }, { kind: "project" }, { kind: "drafts" }, { kind: "unknown" }]) {
      try { assertAllowedTarget("AnyFileKeyAAAAAAAAAAAA", undefined, loc); } catch (e) { out.refused.push(e.code); }
    }
    try { await createDraft({}, "example scratch (bot)"); } catch (e) { out.create = e.code; }
    console.log(JSON.stringify(out));`;
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, "xdg") };
  delete env["FIGMA_HEADLESS_CLI_CONFIG"];
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.trim()), {
    deny: 0,
    byKey: false,
    refused: ["DENIED_FILE", "DENIED_FILE", "DENIED_FILE", "DENIED_FILE"],
    create: "DENIED_FILE",
  });
});

test("config file choice: FIGMA_HEADLESS_CLI_CONFIG, else XDG_CONFIG_HOME, else ~/.config", () => {
  const home = tmpDir("cfg-choice");
  const xdg = path.join(home, "xdg", "figma-headless-cli");
  fs.mkdirSync(xdg, { recursive: true });
  const fx = writeCfg(xdg, {});
  assert.equal(configFile({ HOME: home, XDG_CONFIG_HOME: path.join(home, "xdg") }), fs.realpathSync(fx));
  const dot = path.join(home, ".config", "figma-headless-cli");
  fs.mkdirSync(dot, { recursive: true });
  const fd = writeCfg(dot, {});
  assert.equal(configFile({ HOME: home }), fs.realpathSync(fd));
  const own = writeCfg(tmpDir("cfg-own"), {});
  assert.equal(configFile({ HOME: home, FIGMA_HEADLESS_CLI_CONFIG: own }), fs.realpathSync(own));
  assert.throws(() => configFile({ HOME: home, FIGMA_HEADLESS_CLI_CONFIG: path.join(home, "missing.json") }), {
    code: "CONFIG_INVALID",
  });
});

test("config checks: unknown field, bad key, bad test folder, pattern without anchors, key in two lists", () => {
  const dir = tmpDir("cfg-bad");
  const load = (body: unknown) => loadConfig({ HOME: dir, FIGMA_HEADLESS_CLI_CONFIG: writeCfg(dir, body) });
  const cases: unknown[] = [
    "{ not json",
    [],
    { workfiles: [] },
    { workFiles: { short: "x" } },
    { workFiles: { AAAAAAAAAAAAAAAAAAAAAA: "" } },
    { workFiles: { AAAAAAAAAAAAAAAAAAAAAA: 1 } },
    { workFiles: [{ key: "AAAAAAAAAAAAAAAAAAAAAA", name: "x" }] },
    { scratchKeys: ["has space in it 1234"] },
    { blockWorkFiles: "yes" },
    { testFolder: { id: "1", name: "f", url: "https://www.figma.com/files/9/folder/2" } },
    { testFolder: { id: "1", name: "f", url: "https://evil.example/files/9/folder/1" } },
    { testFolder: { id: "1", name: "f", url: "https://www.figma.com/files/9/folder/1" }, testFileNamePattern: "x.*" },
    { testFileNamePattern: "^x$" },
    { workFiles: { AAAAAAAAAAAAAAAAAAAAAA: "x" }, releasedKeys: ["AAAAAAAAAAAAAAAAAAAAAA"] },
    { home: 5 },
    { outputRoots: "/tmp" },
  ];
  for (const c of cases) assert.throws(() => load(c), { code: "CONFIG_INVALID" }, JSON.stringify(c));
});

test("relative paths resolve against the folder of the real config file (a link to the file resolves first)", () => {
  const real = tmpDir("cfg-real");
  const f = writeCfg(real, { home: "state", journalDir: "../runs/journal", outputRoots: [".", "~/work"] });
  const linkDir = tmpDir("cfg-link");
  const link = path.join(linkDir, "config.json");
  fs.symlinkSync(f, link);
  const c = loadConfig({ HOME: "/example/user", FIGMA_HEADLESS_CLI_CONFIG: link });
  const r = fs.realpathSync(real);
  assert.equal(c.file, fs.realpathSync(f));
  assert.equal(c.home, path.join(r, "state"));
  assert.equal(c.journalDir, path.join(path.dirname(r), "runs", "journal"));
  assert.deepEqual(c.outputRoots, [r, "/example/user/work"]);
});

test("Drafts names must not match the test folder pattern", () => {
  const dir = tmpDir("cfg-drafts-overlap");
  const f = writeCfg(dir, {
    draftsFileNames: ["QA Scratch"],
    testFolder: { id: "123", name: "QA", url: "https://www.figma.com/files/456/folder/123" },
    testFileNamePattern: "^QA .+$",
  });
  assert.throws(() => loadConfig({ HOME: dir, FIGMA_HEADLESS_CLI_CONFIG: f }), { code: "CONFIG_INVALID" });
});

test("config hash: same text gives the same hash, a changed work file list gives another", () => {
  const dir = tmpDir("cfg-hash");
  const body = { workFiles: { AAAAAAAAAAAAAAAAAAAAAA: "x" } };
  const f = writeCfg(dir, body);
  const a = loadConfig({ HOME: dir, FIGMA_HEADLESS_CLI_CONFIG: f }).hash;
  assert.equal(loadConfig({ HOME: dir, FIGMA_HEADLESS_CLI_CONFIG: f }).hash, a);
  writeCfg(dir, { workFiles: {} });
  assert.notEqual(loadConfig({ HOME: dir, FIGMA_HEADLESS_CLI_CONFIG: f }).hash, a);
});

test("a client refuses a daemon with another config; session status and stop stay possible", () => {
  const info = {
    pid: 1,
    port: 1,
    token: "t",
    startedAt: "",
    idleStopSec: 1,
    configHash: "aaaa",
    protocol: DAEMON_PROTOCOL,
  };
  assert.throws(() => assertSameConfig(info, "/file/info", "bbbb"), { code: "CONFIG_MISMATCH" });
  assert.throws(() => assertSameConfig({ ...info, configHash: undefined }, "/file/info", "bbbb"), {
    code: "CONFIG_MISMATCH",
  });
  assert.doesNotThrow(() => assertSameConfig(info, "/file/info", "aaaa"));
  assert.doesNotThrow(() => assertSameConfig(info, "/session/stop", "bbbb"));
  assert.doesNotThrow(() => assertSameConfig(info, "/session/status", "bbbb"));
});

test("a client refuses a daemon of another protocol (an update with a running daemon); status and stop stay possible", () => {
  const info = { pid: 1, port: 1, token: "t", startedAt: "", idleStopSec: 1, configHash: "aaaa" };
  // An older daemon writes no protocol: its envelopes differ (TOOL_ERROR, version IDs).
  assert.throws(() => assertSameConfig(info, "/file/info", "aaaa"), { code: "CONFIG_MISMATCH", message: /version/ });
  assert.throws(() => assertSameConfig({ ...info, protocol: DAEMON_PROTOCOL - 1 }, "/file/info", "aaaa"), {
    code: "CONFIG_MISMATCH",
  });
  assert.doesNotThrow(() => assertSameConfig(info, "/session/stop", "aaaa"));
  assert.doesNotThrow(() => assertSameConfig(info, "/session/status", "aaaa"));
});

test("the daemon refuses a client that names another protocol; no header (curl, docs/clients.md) is accepted; status and stop stay possible", () => {
  assert.doesNotThrow(() => assertClientProtocol(String(DAEMON_PROTOCOL), "/file/info"));
  assert.doesNotThrow(() => assertClientProtocol(undefined, "/file/info"));
  assert.throws(() => assertClientProtocol("1", "/tools/figma_set_fills"), {
    code: "CONFIG_MISMATCH",
    message: /reconnect|again/i,
  });
  assert.doesNotThrow(() => assertClientProtocol("1", "/session/stop"));
  assert.doesNotThrow(() => assertClientProtocol("1", "/session/status"));
});

test("every journal line records the config file and its hash", () => {
  const dir = tmpDir("cfg-journal");
  const f = appendJournal(
    { time: "2026-12-04T00:00:00Z", fileKey: "K", fileName: "n", command: "c", label: "l", result: "r", durationMs: 0 },
    dir,
  );
  const line = JSON.parse(fs.readFileSync(f, "utf8").trim()) as Record<string, unknown>;
  assert.equal(line["configFile"], config().file);
  assert.equal(line["configHash"], config().hash);
  assert.match(String(line["configFile"]), /test[/\\]fixtures[/\\]config\.json$/);
});

test("version titles end with the config suffix and stay at most 100 characters", () => {
  assert.equal(versionTitle("write", "task: batch 1"), "Before write: task: batch 1 (bot)");
  assert.equal(versionTitle("write", "x", " (team)"), "Before write: x (team)");
  const long = versionTitle("write", "y".repeat(200));
  assert.equal(long.length, 100);
  assert.ok(long.endsWith(" (bot)"));
});

test("released keys permit only that file, not its branches; scratch keys keep their branches", () => {
  const dir = tmpDir("cfg-released");
  const f = writeCfg(dir, { releasedKeys: ["ReleasedMainAAAAAAAAAA"], scratchKeys: ["ScratchMainBBBBBBBBBBB"] });
  const code = `
    const { assertAllowedTarget, allowedByKey } = await import(${JSON.stringify(new URL("policy.ts", SRC).href)});
    const unknown = { kind: "unknown" };
    const r = (fn) => { try { fn(); return "allowed"; } catch (e) { return e.code; } };
    console.log(JSON.stringify({
      releasedSelf: allowedByKey("ReleasedMainAAAAAAAAAA", undefined),
      releasedBranch: allowedByKey("BranchOfReleasedCCCCCC", "ReleasedMainAAAAAAAAAA"),
      releasedBranchTarget: r(() => assertAllowedTarget("BranchOfReleasedCCCCCC", "ReleasedMainAAAAAAAAAA", unknown)),
      scratchBranch: allowedByKey("BranchOfScratchDDDDDDD", "ScratchMainBBBBBBBBBBB"),
    }));`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    env: { ...process.env, FIGMA_HEADLESS_CLI_CONFIG: f },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.trim()), {
    releasedSelf: true,
    releasedBranch: false,
    releasedBranchTarget: "DENIED_FILE",
    scratchBranch: true,
  });
});

// A merge changes the main file, but the gate checked only the branch key; a released
// branch key let the merge write to a main file that is not released. The main file of a merge needs its own permit.
test("a merge needs a permit for the main file, not only for the branch", () => {
  const dir = tmpDir("cfg-merge-main");
  const f = writeCfg(dir, {
    releasedKeys: ["ReleasedBranchAAAAAAAA", "ReleasedMainCCCCCCCCCC"],
    scratchKeys: ["ScratchMainBBBBBBBBBBB"],
  });
  const code = `
    const { assertMergeMainAllowed } = await import(${JSON.stringify(new URL("policy.ts", SRC).href)});
    const unknown = { kind: "unknown" };
    const r = (fn) => { try { fn(); return "allowed"; } catch (e) { return e.code; } };
    console.log(JSON.stringify({
      otherMain: r(() => assertMergeMainAllowed("OtherMainDDDDDDDDDDDDD", unknown)),
      releasedMain: r(() => assertMergeMainAllowed("ReleasedMainCCCCCCCCCC", unknown)),
      scratchMain: r(() => assertMergeMainAllowed("ScratchMainBBBBBBBBBBB", unknown)),
    }));`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    env: { ...process.env, FIGMA_HEADLESS_CLI_CONFIG: f },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.trim()), {
    otherMain: "DENIED_FILE",
    releasedMain: "allowed",
    scratchMain: "allowed",
  });
});

// The critical fixes: with --work-file the gate returned before the
// permit of the main file; a work-file branch whose main file is not a work file let a merge write to that main file.
test("with --work-file, the main file of a merge must be a work file or have a permit", () => {
  const dir = tmpDir("cfg-merge-main-wf");
  const f = writeCfg(dir, { workFiles: { WorkBranchOnlyAAAAAAAAA: "branch only", WorkMainBBBBBBBBBBBBBB: "main" } });
  const code = `
    const { assertMergeMainAllowed } = await import(${JSON.stringify(new URL("policy.ts", SRC).href)});
    const unknown = { kind: "unknown" };
    const r = (fn) => { try { fn(); return "allowed"; } catch (e) { return e.code; } };
    console.log(JSON.stringify({
      otherMainWorkFile: r(() => assertMergeMainAllowed("OtherMainCCCCCCCCCCCCC", unknown, true)),
      workMainWorkFile: r(() => assertMergeMainAllowed("WorkMainBBBBBBBBBBBBBB", unknown, true)),
      workMainNoFlag: r(() => assertMergeMainAllowed("WorkMainBBBBBBBBBBBBBB", unknown, false)),
    }));`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    env: { ...process.env, FIGMA_HEADLESS_CLI_CONFIG: f },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.trim()), {
    otherMainWorkFile: "DENIED_FILE",
    workMainWorkFile: "allowed",
    workMainNoFlag: "DENIED_FILE",
  });
});

test("a daemon refuses operations after its config file changed; session status and stop stay possible", () => {
  const dir = tmpDir("cfg-changed");
  const f = writeCfg(dir, { blockWorkFiles: false });
  const env = { HOME: dir, FIGMA_HEADLESS_CLI_CONFIG: f };
  const started = loadConfig(env);
  assert.doesNotThrow(() => assertConfigUnchanged("file.info", started, () => loadConfig(env)));
  writeCfg(dir, { blockWorkFiles: true });
  assert.throws(() => assertConfigUnchanged("file.info", started, () => loadConfig(env)), { code: "CONFIG_MISMATCH" });
  assert.throws(() => assertConfigUnchanged("figma_get_variables", started, () => loadConfig(env)), {
    code: "CONFIG_MISMATCH",
  });
  assert.doesNotThrow(() => assertConfigUnchanged("session.status", started, () => loadConfig(env)));
  assert.doesNotThrow(() => assertConfigUnchanged("session.stop", started, () => loadConfig(env)));
  fs.rmSync(f);
  assert.throws(() => assertConfigUnchanged("file.info", started, () => loadConfig(env)), { code: "CONFIG_INVALID" });
});

test("testFileNamePattern must match the whole name, also with an alternation", () => {
  const dir = tmpDir("cfg-pattern");
  const c = loadConfig({
    HOME: dir,
    FIGMA_HEADLESS_CLI_CONFIG: writeCfg(dir, {
      testFolder: { id: "1", name: "f", url: "https://www.figma.com/files/9/folder/1" },
      testFileNamePattern: "^bot design|bot prototype$",
    }),
  });
  const re = c.testFileNamePattern;
  assert.ok(re !== null);
  assert.ok(re.test("bot design") && re.test("bot prototype"));
  assert.ok(!re.test("bot design copy") && !re.test("old bot prototype"));
});

test("a call that waited in the queue of a file is refused when the config changed meanwhile", async () => {
  const { Tabs } = await import("../src/tabs.ts");
  const t = new Tabs({} as never);
  const map = (t as unknown as { tabs: Map<string, unknown> }).tabs;
  const key = "QueueKey00000000000001";
  map.set(key, { key, page: { isClosed: () => false }, info: { fileName: "q" } });
  const url = `https://www.figma.com/design/${key}/`;
  const old = process.env["FIGMA_HEADLESS_CLI_CONFIG"];
  const other = writeCfg(tmpDir("cfg-queue"), { blockWorkFiles: true });
  let queued: Promise<unknown> | undefined;
  try {
    await t.queue.run(key, async () => {
      queued = t.run(url, 5, () => Promise.resolve("read the file"));
      await new Promise((r) => setTimeout(r, 20));
      process.env["FIGMA_HEADLESS_CLI_CONFIG"] = other; // the owner edits the config while the call waits
    });
    await assert.rejects(queued ?? Promise.resolve(), { code: "CONFIG_MISMATCH" });
  } finally {
    process.env["FIGMA_HEADLESS_CLI_CONFIG"] = old;
  }
  // Same config: the queued call runs.
  assert.equal((await t.run(url, 5, () => Promise.resolve("ok"))).value, "ok");
});

test("the daemon config watch stops the daemon when the config changes or becomes invalid", () => {
  const dir = tmpDir("cfg-watch");
  const f = writeCfg(dir, {});
  const env = { HOME: dir, FIGMA_HEADLESS_CLI_CONFIG: f };
  const started = loadConfig(env);
  const stops: string[] = [];
  const check = configWatch(
    started,
    (why) => stops.push(why),
    () => loadConfig(env),
  );
  check();
  assert.deepEqual(stops, []);
  writeCfg(dir, "{ broken");
  check();
  assert.equal(stops.length, 1);
  assert.match(stops[0] ?? "", /CONFIG_INVALID|not valid JSON/);
  writeCfg(dir, { blockWorkFiles: true });
  check();
  assert.equal(stops.length, 2);
});

test("the global navigation guard has one file per user, whatever the state root of the config", () => {
  const home = tmpDir("cfg-global");
  const files: string[] = [];
  for (const h of ["state-a", "state-b"]) {
    const f = writeCfg(tmpDir(`cfg-global-${h}`), { home: h });
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, FIGMA_HEADLESS_CLI_CONFIG: f };
    delete env["FIGMA_HEADLESS_CLI_TEST_RUN"];
    delete env["FIGMA_HEADLESS_CLI_HOME"];
    const code = `const { globalGuardFile } = await import(${JSON.stringify(new URL("paths.ts", SRC).href)}); console.log(globalGuardFile());`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    files.push(r.stdout.trim());
  }
  assert.equal(files[0], files[1]);
  assert.equal(files[0], path.join(home, ".figma-headless-cli", "nav-guard-global.json"));
});

test("a write queued for a non-tab key is refused after a config edit", async () => {
  const { KeyedQueue } = await import("../src/tabs.ts");
  const queue = new KeyedQueue();
  const original = process.env["FIGMA_HEADLESS_CLI_CONFIG"];
  const other = writeCfg(tmpDir("cfg-file-create"), { draftsFileNames: [] });
  let attemptedWrite = false;
  let checked: Promise<void> | undefined;
  try {
    await queue.run("file.create:Draft", async () => {
      const queued = queue.run("file.create:Draft", async () => {
        attemptedWrite = true;
      });
      process.env["FIGMA_HEADLESS_CLI_CONFIG"] = other;
      checked = assert.rejects(queued, { code: "CONFIG_MISMATCH" });
    });
    await checked;
    assert.equal(attemptedWrite, false);
  } finally {
    process.env["FIGMA_HEADLESS_CLI_CONFIG"] = original;
  }
});

// A running daemon of the build before the integrated fixes
// (protocol 3) published without the owner's words and had no mcpApps in its daemon file; a new client used it. The
// protocol is 4: a new client refuses a protocol 3 daemon (stop it and call again).
const info0 = () => ({ pid: process.pid, port: 1, token: "t", startedAt: "", idleStopSec: 1, configHash: "aaaa" });

test("a client refuses a daemon of protocol 3 (the build before library.publish needed ownerWord)", () => {
  // A protocol 4 daemon could save a version after the client left. A protocol 5 daemon has no unattendedPublish rule.
  // A protocol 6 daemon closes the tab 120 s after the publish click (the kit publish stopped while Figma assembled it).
  assert.equal(DAEMON_PROTOCOL, 7);
  assert.throws(() => assertSameConfig({ ...info0(), protocol: 4 }, "/version/save", "aaaa"), {
    code: "CONFIG_MISMATCH",
  });
  assert.throws(() => assertSameConfig({ ...info0(), protocol: 6 }, "/library/publish", "aaaa"), {
    code: "CONFIG_MISMATCH",
  });
  const info = {
    pid: process.pid,
    port: 1,
    token: "t",
    startedAt: "",
    idleStopSec: 1,
    configHash: "aaaa",
    protocol: 3,
  };
  assert.throws(() => assertSameConfig(info, "/library/publish", "aaaa"), { code: "CONFIG_MISMATCH" });
  assert.throws(() => assertClientProtocol("3", "/library/publish"), { code: "CONFIG_MISMATCH" });
});

// "Publish without a person" is opt-in, off by default.
test("unattendedPublish: off by default; the config field; the environment variable overrides; bad values are CONFIG_INVALID", () => {
  const d = tmpDir("cfg-unattended");
  const env = (body: unknown, extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
    HOME: d,
    FIGMA_HEADLESS_CLI_CONFIG: writeCfg(d, body),
    ...extra,
  });
  const home = tmpDir("cfg-unattended-home");
  const none = loadConfig({ HOME: home, XDG_CONFIG_HOME: path.join(home, "xdg") });
  assert.equal(none.unattendedPublish, false);
  assert.equal(none.unattendedPublishSource, "default");
  let c = loadConfig(env({}));
  assert.equal(c.unattendedPublish, false);
  assert.equal(c.unattendedPublishSource, "default");
  c = loadConfig(env({ unattendedPublish: true }));
  assert.equal(c.unattendedPublish, true);
  assert.equal(c.unattendedPublishSource, "config");
  c = loadConfig(env({ unattendedPublish: false }));
  assert.equal(c.unattendedPublish, false);
  assert.equal(c.unattendedPublishSource, "config");
  for (const v of ["1", "true"]) {
    c = loadConfig(env({}, { FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH: v }));
    assert.equal(c.unattendedPublish, true, v);
    assert.equal(c.unattendedPublishSource, "env", v);
  }
  for (const v of ["0", "false"]) {
    c = loadConfig(env({ unattendedPublish: true }, { FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH: v }));
    assert.equal(c.unattendedPublish, false, v);
    assert.equal(c.unattendedPublishSource, "env", v);
  }
  // An empty value is "not set".
  c = loadConfig(env({ unattendedPublish: true }, { FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH: "" }));
  assert.equal(c.unattendedPublishSource, "config");
  assert.throws(() => loadConfig(env({ unattendedPublish: "yes" })), { code: "CONFIG_INVALID" });
  for (const v of ["yes", "on", "TRUE ", "2"])
    assert.throws(
      () => loadConfig(env({}, { FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH: v })),
      { code: "CONFIG_INVALID" },
      v,
    );
});

test("unattendedPublish is part of the config hash: a daemon with another setting gives CONFIG_MISMATCH", () => {
  const d = tmpDir("cfg-unattended-hash");
  const env = { HOME: d, FIGMA_HEADLESS_CLI_CONFIG: writeCfg(d, {}) };
  const off = loadConfig(env);
  const on = loadConfig({ ...env, FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH: "1" });
  assert.notEqual(off.hash, on.hash);
  assert.throws(() => assertConfigUnchanged("library.publish", off, () => on), { code: "CONFIG_MISMATCH" });
});

test("the test run does not take the user's FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH", () => {
  assert.equal(process.env["FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH"] ?? "", "");
  assert.equal(config().unattendedPublish, false);
});
