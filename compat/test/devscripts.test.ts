// Tests of the live dev scripts of compat/scripts. The scripts run against a fake
// daemon or saved captures in the temp folder: no Figma, no network, no real daemon.
// Test isolation first (own state, test config): also for a direct node --test run.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DAEMON_PROTOCOL, writeDaemonFile } from "../../src/daemon-file.ts";
import { testRoot } from "../../src/paths.ts";

const exec = promisify(execFile);
const script = (name: string): string => fileURLToPath(new URL(`../scripts/${name}`, import.meta.url));
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Writes the manifest that a complete capture run writes at its end (parity-suite.ts --save, compact-capture-core.ts). */
const manifest = (dir: string): void =>
  fs.writeFileSync(
    path.join(dir, "_manifest.json"),
    JSON.stringify({ complete: true, captures: fs.readdirSync(dir).filter((f) => !f.startsWith("_")).length }),
  );

/** Runs a script; gives its exit code and output (a non-zero exit does not throw). */
function runScript(name: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  const r = spawnSync(process.execPath, [script(name), ...args], { env, encoding: "utf8", timeout: 60_000 });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

// The parity suite used the default caller id "cli". The active file of figma_navigate is per
// caller, so a plain CLI command for file B between the navigate and the write of the suite sent the write to file B.
/** A fake daemon on loopback (the merge sandbox allows localhost) with the config hash of the script process. */
async function fakeDaemon(
  dir: string,
  answer: (tool: string) => unknown,
  callers: string[] = [],
  other?: (route: string) => unknown,
): Promise<{ env: NodeJS.ProcessEnv; server: http.Server }> {
  const file = path.join(dir, "config.json");
  const home = path.join(dir, "state");
  fs.writeFileSync(file, JSON.stringify({ home }));
  const env = {
    ...process.env,
    FIGMA_HEADLESS_CLI_CONFIG: file,
    FIGMA_HEADLESS_CLI_HOME: home,
    FIGMA_HEADLESS_CLI_NO_DAEMON: "0",
    FIGMA_HEADLESS_CLI_CALLER: "cli",
  };
  // The config hash of the script process (the fake daemon must have the same config, else CONFIG_MISMATCH).
  const configUrl = new URL("../../src/config.ts", import.meta.url).href;
  const hash = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { config } from ${JSON.stringify(configUrl)}; process.stdout.write(config().hash);`,
    ],
    { env, encoding: "utf8" },
  ).stdout;
  assert.match(hash, /\S/);
  const server = http.createServer((request, response) => {
    const tool = request.url?.startsWith("/tools/") === true ? request.url.slice("/tools/".length) : undefined;
    if (tool !== undefined) callers.push(String(request.headers["x-figma-headless-cli-caller"]));
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify(
        tool !== undefined
          ? answer(tool)
          : (other?.(request.url ?? "") ?? { ok: true, data: { content: [{ type: "text", text: "{}" }] } }),
      ),
    );
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address() as import("node:net").AddressInfo;
  writeDaemonFile(
    {
      pid: process.pid,
      port: address.port,
      token: "test",
      startedAt: "",
      idleStopSec: 60,
      configHash: hash,
      protocol: DAEMON_PROTOCOL,
    },
    path.join(home, "daemon.json"),
  );
  return { env, server };
}

void test("parity-suite sends every call with one caller id of its own run", async () => {
  const dir = fs.mkdtempSync(path.join(testRoot(), "parity-caller-"));
  const callers: string[] = [];
  const { env, server } = await fakeDaemon(
    dir,
    () => ({ ok: true, data: { content: [{ type: "text", text: "{}" }] } }),
    callers,
  );
  try {
    await exec(
      process.execPath,
      [
        script("parity-suite.ts"),
        "--design",
        "https://www.figma.com/design/ExampleFileKeyAAAAAAAA/",
        "--files",
        "d",
        "--only",
        "figma_navigate",
        "--out",
        path.join(dir, "out"),
      ],
      { env, timeout: 60_000 },
    );
    assert.ok(callers.length >= 2, `calls: ${callers.length}`);
    assert.equal(new Set(callers).size, 1, `caller ids: ${[...new Set(callers)].join(", ")}`);
    assert.notEqual(callers[0], "cli");
    assert.match(callers[0] ?? "", /^cli-\d+-\d+$/);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Parity-suite --save wrote only successful reads,
// so a BUSY read was not in the capture folder and compact-check passed a run with a failed read.
void test("parity-suite --save keeps a failed read, so compact-check fails the run", async () => {
  const dir = fs.mkdtempSync(path.join(testRoot(), "parity-save-"));
  const { env, server } = await fakeDaemon(dir, (tool) =>
    tool === "figma_get_variables"
      ? { ok: false, error: { code: "BUSY", message: "the file is busy" } }
      : { ok: true, data: { content: [{ type: "text", text: '{"a":1}' }] } },
  );
  try {
    const save = path.join(dir, "caps");
    await exec(
      process.execPath,
      [
        script("parity-suite.ts"),
        "--design",
        "https://www.figma.com/design/ExampleFileKeyAAAAAAAA/",
        "--files",
        "d",
        "--only",
        "figma_get_file_data,figma_get_variables",
        "--out",
        path.join(dir, "out"),
        "--save",
        save,
      ],
      { env, timeout: 60_000 },
    );
    const files = fs.readdirSync(save).sort();
    assert.ok(
      files.some((f) => f.endsWith("-figma_get_variables.json")),
      files.join(", "),
    );
    assert.ok(files.includes("_manifest.json"), files.join(", "));
    const r = runScript("compact-check.ts", [path.join(dir, "check"), save]);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /BUSY/);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A figma_call of a read tool was not captured
// (the capture used the class of figma_call, the daemon the class of the inner tool), and one folder for --out and
// --save stopped the run because the report file was written before the empty check.
void test("a failed figma_call read is captured; --out and --save can be one new folder", async () => {
  const dir = fs.mkdtempSync(path.join(testRoot(), "parity-call-"));
  const { env, server } = await fakeDaemon(dir, (tool) =>
    tool === "figma_call"
      ? { ok: false, error: { code: "BUSY", message: "the file is busy" } }
      : { ok: true, data: { content: [{ type: "text", text: '{"a":1}' }] } },
  );
  try {
    const both = path.join(dir, "both");
    await exec(
      process.execPath,
      [
        script("parity-suite.ts"),
        "--design",
        "https://www.figma.com/design/ExampleFileKeyAAAAAAAA/",
        "--files",
        "d",
        "--only",
        "figma_get_file_data,figma_call",
        "--out",
        both,
        "--save",
        both,
      ],
      { env, timeout: 60_000 },
    );
    const files = fs.readdirSync(both).sort();
    assert.ok(
      files.some((f) => f.endsWith("-figma_get_styles.json")),
      files.join(", "),
    );
    assert.ok(files.includes("parity-run.tsv"), files.join(", "));
    const m = JSON.parse(fs.readFileSync(path.join(both, "_manifest.json"), "utf8")) as Record<string, unknown>;
    assert.equal(m["complete"], true);
    assert.equal(m["captures"], m["expected"]);
    const r = runScript("compact-check.ts", [path.join(dir, "check"), both]);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /figma_get_styles: BUSY/);
    // The read cases in the order of compat/parity/suite.ts (figma_navigate, figma_call of figma_get_styles,
    // figma_get_file_data), as index:file:outer tool:read tool.
    const { CASES } = await import("../parity/suite.ts");
    const at = (tool: string): number => CASES.findIndex((c) => c.file === "d" && c.tool === tool);
    assert.deepEqual(m["cases"], [
      `${at("figma_navigate")}:d:figma_navigate:figma_navigate`,
      `${at("figma_call")}:d:figma_call:figma_get_styles`,
      `${at("figma_get_file_data")}:d:figma_get_file_data:figma_get_file_data`,
    ]);

    // a second run on the same --save folder must not replace
    // the captures of the first run; it stops before any call.
    // Async: the fake daemon of this process must answer the second run (a sync spawn would block it).
    const second = await exec(
      process.execPath,
      [
        script("parity-suite.ts"),
        "--design",
        "https://www.figma.com/design/ExampleFileKeyAAAAAAAA/",
        "--files",
        "d",
        "--only",
        "figma_get_file_data",
        "--out",
        path.join(dir, "out2"),
        "--save",
        both,
      ],
      { env, timeout: 60_000 },
    ).then(
      () => ({ code: 0, stderr: "" }),
      (e: { code?: number; stderr?: string }) => ({ code: e.code ?? -1, stderr: e.stderr ?? "" }),
    );
    assert.notEqual(second.code, 0);
    assert.match(second.stderr, /used by another run/);
    assert.equal(runScript("compact-check.ts", [path.join(dir, "check2"), both]).status, 1);

    // a capture that is not its case (the BUSY figma_call capture
    // replaced by the successful file data capture) fails the check.
    const caps = fs
      .readdirSync(both)
      .filter((f) => /^\d{3}-.*\.json$/.test(f))
      .sort();
    const styles = caps.find((f) => f.endsWith("-figma_get_styles.json")) ?? "";
    const data = caps.find((f) => f.endsWith("-figma_get_file_data.json")) ?? "";
    fs.copyFileSync(path.join(both, data), path.join(both, styles));
    const swapped = runScript("compact-check.ts", [path.join(dir, "check3"), both]);
    assert.equal(swapped.status, 1, swapped.out);
    assert.match(swapped.out, /not the cases of _manifest\.json/);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Figma_get_design_changes is read twice; a copy of
// the first capture over the failed second one must fail the check.
void test("two reads of one tool have their own cases", async () => {
  const dir = fs.mkdtempSync(path.join(testRoot(), "parity-twice-"));
  let n = 0;
  const { env, server } = await fakeDaemon(dir, (tool) =>
    tool === "figma_get_design_changes" && ++n === 2
      ? { ok: false, error: { code: "BUSY", message: "the file is busy" } }
      : { ok: true, data: { content: [{ type: "text", text: '{"a":1}' }] } },
  );
  try {
    const save = path.join(dir, "caps");
    await exec(
      process.execPath,
      [
        script("parity-suite.ts"),
        "--design",
        "https://www.figma.com/design/ExampleFileKeyAAAAAAAA/",
        "--files",
        "d",
        "--only",
        "figma_get_design_changes",
        "--out",
        path.join(dir, "out"),
        "--save",
        save,
      ],
      { env, timeout: 60_000 },
    );
    const caps = fs
      .readdirSync(save)
      .filter((f) => f.endsWith("-figma_get_design_changes.json"))
      .sort();
    assert.equal(caps.length, 2, caps.join(", "));
    const first = runScript("compact-check.ts", [path.join(dir, "c1"), save]);
    assert.equal(first.status, 1, first.out);
    assert.match(first.out, /figma_get_design_changes: BUSY/);
    assert.doesNotMatch(first.out, /not the cases/);
    fs.copyFileSync(path.join(save, caps[0] ?? ""), path.join(save, caps[1] ?? ""));
    const swapped = runScript("compact-check.ts", [path.join(dir, "c2"), save]);
    assert.equal(swapped.status, 1, swapped.out);
    assert.match(swapped.out, /not the cases of _manifest\.json/);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Compact-check skipped error envelopes and counted a tool error (isError) as a checked
// command, so a run where every read failed gave exit 0 and "0 with lost values".
void test("compact-check fails on tool errors, error envelopes and an empty capture", () => {
  const dir = fs.mkdtempSync(path.join(testRoot(), "compact-check-"));
  try {
    const caps = path.join(dir, "caps");
    fs.mkdirSync(caps);
    const route = "/tools/figma_get_variables";
    const write = (name: string, env: unknown): void =>
      fs.writeFileSync(path.join(caps, name), JSON.stringify({ tool: "figma_get_variables", route, env }));
    write("000-figma_get_variables.json", {
      ok: true,
      data: { content: [{ type: "text", text: "timeout" }], isError: true },
    });
    write("001-figma_get_variables.json", { ok: false, error: { code: "BUSY", message: "busy" } });
    manifest(caps);
    const bad = runScript("compact-check.ts", [path.join(dir, "out"), caps]);
    assert.equal(bad.status, 1, bad.out);
    assert.match(bad.out, /0 commands checked/);
    assert.match(bad.out, /2 errors/);
    const tsv = fs.readFileSync(path.join(dir, "out.tsv"), "utf8");
    assert.match(tsv, /isError/);
    assert.match(tsv, /BUSY/);

    const empty = path.join(dir, "empty");
    fs.mkdirSync(empty);
    manifest(empty);
    const none = runScript("compact-check.ts", [path.join(dir, "out-empty"), empty]);
    assert.equal(none.status, 1, none.out);

    // Control: one good answer and nothing else passes.
    const good = path.join(dir, "good");
    fs.mkdirSync(good);
    fs.writeFileSync(
      path.join(good, "000-figma_get_variables.json"),
      JSON.stringify({
        tool: "figma_get_variables",
        route,
        env: { ok: true, data: { content: [{ type: "text", text: '{"a":1}' }] } },
      }),
    );
    manifest(good);
    const ok = runScript("compact-check.ts", [path.join(dir, "out-good"), good]);
    assert.equal(ok.status, 0, ok.out);
    assert.match(ok.out, /1 commands checked, 0 with lost values, 0 errors/);

    // an interrupted capture run (no manifest, or fewer captures than the manifest) fails.
    fs.rmSync(path.join(good, "_manifest.json"));
    const cut = runScript("compact-check.ts", [path.join(dir, "out-cut"), good]);
    assert.equal(cut.status, 1, cut.out);
    assert.match(cut.out, /no _manifest\.json/);
    fs.writeFileSync(path.join(good, "_manifest.json"), JSON.stringify({ complete: true, captures: 2 }));
    const short = runScript("compact-check.ts", [path.join(dir, "out-short"), good]);
    assert.equal(short.status, 1, short.out);
    assert.match(short.out, /names 2 captures, the folder has 1/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Notoken-compare listed only the files of the token folder that both folders have, so a
// no-token run that stopped early hid the missing results and the script exited 0.
void test("notoken-compare reports a result that only one mode has and exits 1", () => {
  const dir = fs.mkdtempSync(path.join(testRoot(), "notoken-compare-"));
  try {
    const tok = path.join(dir, "token");
    const no = path.join(dir, "no-token");
    fs.mkdirSync(tok);
    fs.mkdirSync(no);
    const env = { ok: true, data: { a: 1 } };
    for (const f of ["figma_get_file_data.json", "figma_get_styles.json"])
      fs.writeFileSync(path.join(tok, f), JSON.stringify(env));
    fs.writeFileSync(path.join(no, "figma_get_file_data.json"), JSON.stringify(env));
    fs.writeFileSync(path.join(no, "figma_get_variables.json"), JSON.stringify(env));
    // The comparison needs the manifests of complete runs.
    const mf = (d: string) =>
      fs.writeFileSync(
        path.join(d, "_manifest.json"),
        JSON.stringify({
          complete: true,
          results: fs
            .readdirSync(d)
            .filter((f) => f.endsWith(".json") && !f.startsWith("_"))
            .map((f) => f.replace(/\.json$/, "")),
          source: d === tok ? "token" : "page",
          fileKey: "FILEAAAAAA",
        }),
      );
    mf(tok);
    mf(no);
    const r = runScript("notoken-compare.ts", [tok, no, path.join(dir, "out")]);
    assert.equal(r.status, 1, r.out);
    const tsv = fs.readFileSync(path.join(dir, "out.tsv"), "utf8");
    assert.match(tsv, /^figma_get_styles\t.*\tmissing in no-token$/m);
    assert.match(tsv, /^figma_get_variables\t.*\tmissing in token$/m);
    assert.match(tsv, /^figma_get_file_data\t1\t1\t1\t0\t0\t0\t$/m);

    // Control: the same results on both sides pass.
    fs.rmSync(path.join(tok, "figma_get_styles.json"));
    fs.rmSync(path.join(no, "figma_get_variables.json"));
    mf(tok);
    mf(no);
    const same = runScript("notoken-compare.ts", [tok, no, path.join(dir, "out2")]);
    assert.equal(same.status, 0, same.out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Compat/README.md said that the MCP server does not serve the app UI resources; the server
// serves resources/list and resources/read (compat/src/mcp.ts) through the daemon op figma_cli_resources.
void test("compat README states that the MCP server serves the app UI resources", () => {
  const readme = fs.readFileSync(path.join(root, "compat", "README.md"), "utf8");
  const mcp = fs.readFileSync(path.join(root, "compat", "src", "mcp.ts"), "utf8");
  assert.match(mcp, /setRequestHandler\("resources\/list"/);
  assert.doesNotMatch(readme, /does not serve the app UI resources/);
  assert.match(readme, /`resources\/list`/);
  assert.match(readme, /`resources\/read`/);
});

// Notoken-live.ts wrote into an existing --out, so the results of an earlier
// run stayed next to a new run that stopped early, and notoken-compare.ts took them for new ones. The live run needs a
// new folder and writes _manifest.json at its end; the compare needs a complete manifest on both sides that names
// exactly the result files.
void test("notoken-live refuses an existing --out; notoken-compare needs a complete manifest on both sides", () => {
  const dir = fs.mkdtempSync(path.join(testRoot(), "notoken-existing-output-"));
  try {
    const old = path.join(dir, "old");
    fs.mkdirSync(old);
    fs.writeFileSync(path.join(old, "components.list.json"), "{}");
    const env = { ...process.env, FIGMA_HEADLESS_CLI_NO_DAEMON: "1" };
    const live = runScript("notoken-live.ts", ["--url", "https://www.figma.com/design/KEY/x", "--out", old], env);
    assert.notEqual(live.status, 0, live.out);
    assert.match(live.out, /new folder/);
    assert.doesNotMatch(live.out, /DAEMON_UNAVAILABLE/, "refused before the daemon");
    const tok = path.join(dir, "token");
    const no = path.join(dir, "no-token");
    fs.mkdirSync(tok);
    fs.mkdirSync(no);
    const e = JSON.stringify({ ok: true, data: { a: 1 } });
    for (const d of [tok, no]) fs.writeFileSync(path.join(d, "figma_get_styles.json"), e);
    const none = runScript("notoken-compare.ts", [tok, no, path.join(dir, "o1")]);
    assert.equal(none.status, 1, none.out);
    assert.match(none.out, /_manifest\.json/);
    const mf = (d: string, results: string[]) =>
      fs.writeFileSync(
        path.join(d, "_manifest.json"),
        JSON.stringify({ complete: true, results, source: d === tok ? "token" : "page", fileKey: "FILEAAAAAA" }),
      );
    mf(tok, ["figma_get_styles"]);
    // The no-token manifest names a result whose file is not there (a stale or a lost file).
    mf(no, ["figma_get_styles", "components.list"]);
    const lost = runScript("notoken-compare.ts", [tok, no, path.join(dir, "o2")]);
    assert.equal(lost.status, 1, lost.out);
    mf(no, ["figma_get_styles"]);
    const ok = runScript("notoken-compare.ts", [tok, no, path.join(dir, "o3")]);
    assert.equal(ok.status, 0, ok.out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// two compact-capture-core.ts runs with one empty --save folder could both pass the empty check and overwrite each
// other's files. The run needs a new folder (made atomically) and creates each file with the flag wx.
void test("compact-capture-core refuses an existing --save folder, also an empty one", () => {
  const dir = fs.mkdtempSync(path.join(testRoot(), "capture-existing-folder-"));
  try {
    const env = { ...process.env, FIGMA_HEADLESS_CLI_NO_DAEMON: "1" };
    const r = runScript("compact-capture-core.ts", ["--url", "https://www.figma.com/design/KEY/x", "--save", dir], env);
    assert.notEqual(r.status, 0, r.out);
    assert.match(r.out, /new folder/);
    assert.doesNotMatch(r.out, /DAEMON_UNAVAILABLE/, "refused before the daemon");
    const src = fs.readFileSync(script("compact-capture-core.ts"), "utf8");
    assert.match(src, /flag: "wx"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// compare.ts record took isError from the text ("error" key), so a full MCP result with isError: true and a plain
// error text was recorded as isError false.
void test("compare.ts record keeps isError of a full MCP result", () => {
  const dir = fs.mkdtempSync(path.join(testRoot(), "compare-error-result-"));
  try {
    const file = path.join(dir, "status.json");
    fs.writeFileSync(
      file,
      JSON.stringify({ isError: true, content: [{ type: "text", text: "Error: Figma request timed out" }] }),
    );
    const r = runScript("compare.ts", ["record", "--tool", "figma_get_status", "--file", file, "--out", dir]);
    assert.equal(r.status, 0, r.out);
    const line = JSON.parse(fs.readFileSync(path.join(dir, "bridge.jsonl"), "utf8").trim()) as { isError: boolean };
    assert.equal(line.isError, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// a full result without isError whose JSON text has an "error" key (figma-console-mcp 2.5.1
// COMPONENT_SET_NOT_RENDERABLE) is an error too. A refused compare leaves no old report.
void test("record sees an error text of a full result; a compare never replaces a report", () => {
  const dir = fs.mkdtempSync(path.join(testRoot(), "compare-record-error-"));
  try {
    const file = path.join(dir, "img.json");
    fs.writeFileSync(
      file,
      JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ error: "COMPONENT_SET_NOT_RENDERABLE" }) }] }),
    );
    const r = runScript("compare.ts", ["record", "--tool", "figma_get_component_image", "--file", file, "--out", dir]);
    assert.equal(r.status, 0, r.out);
    const line = JSON.parse(fs.readFileSync(path.join(dir, "bridge.jsonl"), "utf8").trim()) as { isError: boolean };
    assert.equal(line.isError, true);
    const tok = path.join(dir, "t");
    const no = path.join(dir, "n");
    fs.mkdirSync(tok);
    fs.mkdirSync(no);
    // a compare never replaces an existing report (and never removes one): a new path each time.
    for (const d of [tok, no])
      fs.writeFileSync(path.join(d, "_manifest.json"), JSON.stringify({ complete: true, results: [] }));
    fs.writeFileSync(path.join(dir, "rep.tsv"), "old");
    const c = runScript("notoken-compare.ts", [tok, no, path.join(dir, "rep")]);
    assert.notEqual(c.status, 0, c.out);
    assert.equal(fs.readFileSync(path.join(dir, "rep.tsv"), "utf8"), "old");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// the compare removed the old reports before it checked its inputs, so a report path
// inside an input folder (or a typo in the second folder) deleted a saved result. The inputs are checked first, and a
// report path inside an input folder is refused; nothing is removed then.
void test("a report path inside an input folder is refused and removes nothing", () => {
  const dir = fs.mkdtempSync(path.join(testRoot(), "compare-report-in-input-"));
  try {
    const tok = path.join(dir, "token");
    fs.mkdirSync(tok);
    const saved = path.join(tok, "figma_get_styles.json");
    fs.writeFileSync(saved, JSON.stringify({ ok: true, data: { a: 1 } }));
    fs.writeFileSync(
      path.join(tok, "_manifest.json"),
      JSON.stringify({ complete: true, results: ["figma_get_styles"], source: "token", fileKey: "FILEAAAAAA" }),
    );
    // A typo in the second folder, and the report path names the saved result.
    const r = runScript("notoken-compare.ts", [tok, path.join(dir, "no-tkoen"), path.join(tok, "figma_get_styles")]);
    assert.equal(r.status, 1, r.out);
    assert.equal(fs.existsSync(saved), true, "the saved result stays");
    const no = path.join(dir, "no-token");
    fs.mkdirSync(no);
    fs.writeFileSync(path.join(no, "figma_get_styles.json"), JSON.stringify({ ok: true, data: { a: 1 } }));
    fs.writeFileSync(
      path.join(no, "_manifest.json"),
      JSON.stringify({ complete: true, results: ["figma_get_styles"], source: "page", fileKey: "FILEAAAAAA" }),
    );
    const inside = runScript("notoken-compare.ts", [tok, no, path.join(no, "figma_get_styles")]);
    assert.equal(inside.status, 1, inside.out);
    assert.match(inside.out, /inside an input folder/);
    assert.equal(fs.existsSync(path.join(no, "figma_get_styles.json")), true);
    // the same folder by another path (a link, as /tmp -> /private/tmp on macOS).
    const link = path.join(dir, "link-to-no-token");
    fs.symlinkSync(no, link);
    const viaLink = runScript("notoken-compare.ts", [tok, no, path.join(link, "report")]);
    assert.equal(viaLink.status, 1, viaLink.out);
    assert.match(viaLink.out, /inside an input folder/);
    assert.equal(fs.existsSync(path.join(no, "report.tsv")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Notoken-live used the caller id "cli" of every CLI process (a CLI
// navigate to another file in between moved its reads to that file) and went on after a failed figma_navigate. It uses
// an own caller id per run and stops when the navigate fails (no manifest).
void test("notoken-live has its own caller id and stops after a failed navigate", async () => {
  const dir = fs.mkdtempSync(path.join(testRoot(), "notoken-failed-navigation-"));
  const callers: string[] = [];
  const { env, server } = await fakeDaemon(
    dir,
    (tool) =>
      tool === "figma_navigate"
        ? { ok: false, error: { code: "NAVIGATION_FAILED", message: "no access" } }
        : { ok: true, data: { content: [{ type: "text", text: "{}" }] } },
    callers,
    (route) =>
      route === "/session/status" ? { ok: true, data: { running: true, tabs: [], restSource: "page" } } : undefined,
  );
  try {
    const out = path.join(dir, "run");
    const r = await exec(
      process.execPath,
      [script("notoken-live.ts"), "--url", `https://www.figma.com/design/${"K".repeat(22)}/x`, "--out", out],
      { env },
    ).then(
      () => ({ code: 0 }),
      (e: { code?: number }) => ({ code: e.code ?? 1 }),
    );
    assert.notEqual(r.code, 0);
    assert.equal(fs.existsSync(path.join(out, "_manifest.json")), false);
    assert.ok(callers.length > 0);
    assert.ok(
      callers.every((c) => c !== "cli" && c.startsWith("cli")),
      callers.join(","),
    );
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// notoken-compare took two page-sourced runs (no-token, and auto without a token) for the two modes. Each manifest
// names the REST source of the daemon (session status restSource); the compare needs token on the first side and page
// on the second.
void test("notoken-compare needs the REST sources token and page", () => {
  const dir = fs.mkdtempSync(path.join(testRoot(), "notoken-required-source-"));
  try {
    const mk = (name: string, source: string) => {
      const d = path.join(dir, name);
      fs.mkdirSync(d);
      fs.writeFileSync(path.join(d, "figma_get_styles.json"), JSON.stringify({ ok: true, data: { a: 1 } }));
      fs.writeFileSync(
        path.join(d, "_manifest.json"),
        JSON.stringify({ complete: true, results: ["figma_get_styles"], source, fileKey: "FILEAAAAAA" }),
      );
      return d;
    };
    const tok = mk("token", "page");
    const no = mk("no-token", "page");
    const bad = runScript("notoken-compare.ts", [tok, no, path.join(dir, "r1")]);
    assert.equal(bad.status, 1, bad.out);
    assert.match(bad.out, /source/);
    fs.writeFileSync(
      path.join(tok, "_manifest.json"),
      JSON.stringify({ complete: true, results: ["figma_get_styles"], source: "token", fileKey: "FILEAAAAAA" }),
    );
    const ok = runScript("notoken-compare.ts", [tok, no, path.join(dir, "r2")]);
    assert.equal(ok.status, 0, ok.out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Parity-suite --save captured figma_get_library_analytics, a tool
// that the owner skipped (compat/parity/verdicts.ts verdict skipped), and compact-check failed the run on its
// NEEDS_TOKEN. Agreed skips are not captured; the manifest names them; a failed required read still fails.
void test("parity-suite --save does not capture an agreed skip; compact-check passes", async () => {
  const dir = fs.mkdtempSync(path.join(testRoot(), "parity-skip-"));
  const { env, server } = await fakeDaemon(dir, (tool) =>
    tool === "figma_get_library_analytics"
      ? { ok: false, error: { code: "NEEDS_TOKEN", message: "needs a token" } }
      : { ok: true, data: { content: [{ type: "text", text: '{"a":1}' }] } },
  );
  try {
    const save = path.join(dir, "caps");
    await exec(
      process.execPath,
      [
        script("parity-suite.ts"),
        "--design",
        "https://www.figma.com/design/ExampleFileKeyAAAAAAAA/",
        "--files",
        "d",
        "--only",
        "figma_get_file_data,figma_get_library_analytics",
        "--out",
        path.join(dir, "out"),
        "--save",
        save,
      ],
      { env, timeout: 60_000 },
    );
    const files = fs.readdirSync(save).sort();
    assert.ok(!files.some((f) => f.endsWith("-figma_get_library_analytics.json")), files.join(", "));
    const m = JSON.parse(fs.readFileSync(path.join(save, "_manifest.json"), "utf8")) as { skipped?: string[] };
    assert.deepEqual(m.skipped, ["figma_get_library_analytics"]);
    const r = runScript("compact-check.ts", [path.join(dir, "check"), save]);
    assert.equal(r.status, 0, r.out);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A running daemon of an older build (protocol 4 too) gives no restSource; the run must stop
// before the file, not write a manifest with source "unknown" after all reads.
void test("notoken-live stops before the file when the daemon gives no restSource", async () => {
  const dir = fs.mkdtempSync(path.join(testRoot(), "notoken-missing-source-"));
  const callers: string[] = [];
  const { env, server } = await fakeDaemon(
    dir,
    () => ({ ok: true, data: { content: [{ type: "text", text: "{}" }] } }),
    callers,
    (route) => (route === "/session/status" ? { ok: true, data: { running: true, tabs: [] } } : undefined),
  );
  try {
    const out = path.join(dir, "run");
    const r = await exec(
      process.execPath,
      [script("notoken-live.ts"), "--url", `https://www.figma.com/design/${"K".repeat(22)}/x`, "--out", out],
      { env },
    ).then(
      () => ({ code: 0 }),
      (e: { code?: number }) => ({ code: e.code ?? 1 }),
    );
    assert.notEqual(r.code, 0);
    assert.deepEqual(callers, [], "no tool call");
    assert.equal(fs.existsSync(path.join(out, "_manifest.json")), false);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Parity-suite --save captured answers that the contract refuses
// (NEEDS_TOKEN of a REST-only tool without a token) and a case with an agreed environment limit (verdict environment),
// so compact-check failed a normal run. Such answers are not captured; the manifest lists them; other errors stay.
void test("refusals by contract and environment limits are not captures", async () => {
  const dir = fs.mkdtempSync(path.join(testRoot(), "parity-refused-"));
  const { env, server } = await fakeDaemon(
    dir,
    (tool) =>
      tool === "figma_get_comments"
        ? { ok: false, error: { code: "NEEDS_TOKEN", message: "comments need a token" } }
        : tool === "figma_get_library_component_by_key"
          ? { ok: true, data: { isError: true, content: [{ type: "text", text: "key not found" }] } }
          : tool === "figma_execute"
            ? { ok: true, data: { content: [{ type: "text", text: '{"result":{"COMP_KEY":"compkey"}}' }] } }
            : { ok: true, data: { content: [{ type: "text", text: '{"a":1}' }] } },
    [],
    (route) =>
      route === "/session/status" ? { ok: true, data: { running: true, tabs: [], restSource: "page" } } : undefined,
  );
  try {
    const save = path.join(dir, "caps");
    await exec(
      process.execPath,
      [
        script("parity-suite.ts"),
        "--design",
        "https://www.figma.com/design/ExampleFileKeyAAAAAAAA/",
        "--files",
        "d",
        "--only",
        "figma_get_file_data,figma_get_comments,figma_get_library_component_by_key",
        "--out",
        path.join(dir, "out"),
        "--save",
        save,
      ],
      { env, timeout: 60_000 },
    );
    const files = fs.readdirSync(save).sort();
    assert.ok(!files.some((f) => /figma_get_comments|figma_get_library_component_by_key/.test(f)), files.join(", "));
    const m = JSON.parse(fs.readFileSync(path.join(save, "_manifest.json"), "utf8")) as { skipped?: string[] };
    assert.deepEqual([...(m.skipped ?? [])].sort(), ["figma_get_comments", "figma_get_library_component_by_key"]);
    const r = runScript("compact-check.ts", [path.join(dir, "check"), save]);
    assert.equal(r.status, 0, r.out);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Two error envelopes with the same code and message counted as equal
// data. The compare accepted runs of two different files. An error on either side is a failed row (exit 1), and
// both manifests must name the same file.
void test("errors are not equal data; both runs must be of one file", () => {
  const dir = fs.mkdtempSync(path.join(testRoot(), "notoken-error-data-"));
  try {
    const mk = (name: string, source: string, fileKey: string, env: unknown) => {
      const d = path.join(dir, name);
      fs.mkdirSync(d);
      fs.writeFileSync(path.join(d, "figma_get_file_data.json"), JSON.stringify(env));
      fs.writeFileSync(
        path.join(d, "_manifest.json"),
        JSON.stringify({ complete: true, results: ["figma_get_file_data"], source, fileKey }),
      );
      return d;
    };
    const busy = { ok: false, error: { code: "BUSY", message: "the file is busy" } };
    const a = mk("t1", "token", "FILEAAAAAA", busy);
    const b = mk("n1", "page", "FILEAAAAAA", busy);
    const r1 = runScript("notoken-compare.ts", [a, b, path.join(dir, "r1")]);
    assert.equal(r1.status, 1, r1.out);
    const ok = { ok: true, data: { a: 1 } };
    const c = mk("t2", "token", "FILEAAAAAA", ok);
    const d = mk("n2", "page", "FILEBBBBBB", ok);
    const r2 = runScript("notoken-compare.ts", [c, d, path.join(dir, "r2")]);
    assert.equal(r2.status, 1, r2.out);
    assert.match(r2.out, /file/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Without a token figma_get_file_versions gets NEEDS_TOKEN, so the cases that need its version
// ids do not run (NOT_RUN); and figma_get_library_components with libraryFileUrl gets NEEDS_TOKEN by contract although
// it is not REST-only. Any NEEDS_TOKEN, and a case that only misses values of such a refused case, is not a capture.
void test("NEEDS_TOKEN and the cases that depend on it are not captures", async () => {
  const dir = fs.mkdtempSync(path.join(testRoot(), "parity-refused2-"));
  const { env, server } = await fakeDaemon(
    dir,
    (tool) =>
      tool === "figma_get_file_versions" || tool === "figma_get_library_components"
        ? { ok: false, error: { code: "NEEDS_TOKEN", message: "needs a token" } }
        : { ok: true, data: { content: [{ type: "text", text: '{"a":1}' }] } },
    [],
    (route) =>
      route === "/session/status" ? { ok: true, data: { running: true, tabs: [], restSource: "page" } } : undefined,
  );
  try {
    const save = path.join(dir, "caps");
    await exec(
      process.execPath,
      [
        script("parity-suite.ts"),
        "--design",
        "https://www.figma.com/design/ExampleFileKeyAAAAAAAA/",
        "--files",
        "d",
        "--only",
        "figma_get_file_data,figma_get_file_versions,figma_get_file_at_version,figma_get_library_components",
        "--out",
        path.join(dir, "out"),
        "--save",
        save,
      ],
      { env, timeout: 60_000 },
    );
    const files = fs.readdirSync(save).sort();
    assert.ok(!files.some((f) => /file_versions|file_at_version|library_components/.test(f)), files.join(", "));
    const r = runScript("compact-check.ts", [path.join(dir, "check"), save]);
    assert.equal(r.status, 0, r.out);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The no-token run always has NEEDS_TOKEN answers by contract (comments, versions, styles), so
// every compare failed after errors became failed rows. NEEDS_TOKEN only on the no-token side, with data on the token
// side, is a contract row, not a failure; other errors still fail.
void test("NEEDS_TOKEN of the no-token side is a contract row", () => {
  const dir = fs.mkdtempSync(path.join(testRoot(), "notoken-contract-row-"));
  try {
    const mk = (name: string, source: string, env: unknown) => {
      const d = path.join(dir, name);
      fs.mkdirSync(d);
      fs.writeFileSync(path.join(d, "figma_get_comments.json"), JSON.stringify(env));
      fs.writeFileSync(
        path.join(d, "_manifest.json"),
        JSON.stringify({ complete: true, results: ["figma_get_comments"], source, fileKey: "FILEAAAAAA" }),
      );
      return d;
    };
    const a = mk("t", "token", { ok: true, data: { comments: [] } });
    const b = mk("n", "page", { ok: false, error: { code: "NEEDS_TOKEN", message: "comments need a token" } });
    const r = runScript("notoken-compare.ts", [a, b, path.join(dir, "r")]);
    assert.equal(r.status, 0, r.out);
    assert.match(fs.readFileSync(path.join(dir, "r.tsv"), "utf8"), /refused without a token/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The skips hid real failures. An agreed environment limit skips only a tool error of that
// tool (not BUSY); NEEDS_TOKEN is a refusal only for a tool that the contract makes need a token (assertRestTool), not
// for figma_get_file_data, which works without a token.
void test("skips do not hide BUSY or a NEEDS_TOKEN of a no-token read", async () => {
  const dir = fs.mkdtempSync(path.join(testRoot(), "parity-hide-"));
  const { env, server } = await fakeDaemon(dir, (tool) =>
    tool === "figma_get_library_component_by_key"
      ? { ok: false, error: { code: "BUSY", message: "busy" } }
      : tool === "figma_get_file_data"
        ? { ok: false, error: { code: "NEEDS_TOKEN", message: "wrong refusal" } }
        : tool === "figma_execute"
          ? { ok: true, data: { content: [{ type: "text", text: '{"result":{"COMP_KEY":"compkey"}}' }] } }
          : { ok: true, data: { content: [{ type: "text", text: '{"a":1}' }] } },
  );
  try {
    const save = path.join(dir, "caps");
    await exec(
      process.execPath,
      [
        script("parity-suite.ts"),
        "--design",
        "https://www.figma.com/design/ExampleFileKeyAAAAAAAA/",
        "--files",
        "d",
        "--only",
        "figma_get_file_data,figma_get_library_component_by_key",
        "--out",
        path.join(dir, "out"),
        "--save",
        save,
      ],
      { env, timeout: 60_000 },
    );
    const r = runScript("compact-check.ts", [path.join(dir, "check"), save]);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /BUSY/);
    assert.match(r.out, /NEEDS_TOKEN/);
    // The compare: NEEDS_TOKEN of figma_get_file_data on the no-token side is a failure.
    const mk = (name: string, source: string, e: unknown) => {
      const d = path.join(dir, name);
      fs.mkdirSync(d);
      fs.writeFileSync(path.join(d, "figma_get_file_data.d1.summary.json"), JSON.stringify(e));
      fs.writeFileSync(
        path.join(d, "_manifest.json"),
        JSON.stringify({ complete: true, results: ["figma_get_file_data.d1.summary"], source, fileKey: "FILEAAAAAA" }),
      );
      return d;
    };
    const a = mk("t", "token", { ok: true, data: { a: 1 } });
    const b = mk("n", "page", { ok: false, error: { code: "NEEDS_TOKEN", message: "x" } });
    const c = runScript("notoken-compare.ts", [a, b, path.join(dir, "rep")]);
    assert.equal(c.status, 1, c.out);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The environment skip hid a REST 429 tool error, and a daemon with restMode token but no
// token (restSource none) had its NEEDS_TOKEN taken for a contract refusal. Both are captured errors now.
void test("a 429 tool error and a NEEDS_TOKEN of restSource none are errors", async () => {
  const dir = fs.mkdtempSync(path.join(testRoot(), "parity-429-"));
  const { env, server } = await fakeDaemon(
    dir,
    (tool) =>
      tool === "figma_get_library_component_by_key"
        ? { ok: true, data: { isError: true, content: [{ type: "text", text: "REST 429 Too Many Requests" }] } }
        : tool === "figma_get_comments"
          ? { ok: false, error: { code: "NEEDS_TOKEN", message: "restMode token without a token" } }
          : tool === "figma_execute"
            ? { ok: true, data: { content: [{ type: "text", text: '{"result":{"COMP_KEY":"compkey"}}' }] } }
            : { ok: true, data: { content: [{ type: "text", text: '{"a":1}' }] } },
    [],
    (route) =>
      route === "/session/status" ? { ok: true, data: { running: true, tabs: [], restSource: "none" } } : undefined,
  );
  try {
    const save = path.join(dir, "caps");
    await exec(
      process.execPath,
      [
        script("parity-suite.ts"),
        "--design",
        "https://www.figma.com/design/ExampleFileKeyAAAAAAAA/",
        "--files",
        "d",
        "--only",
        "figma_get_file_data,figma_get_comments,figma_get_library_component_by_key",
        "--out",
        path.join(dir, "out"),
        "--save",
        save,
      ],
      { env, timeout: 60_000 },
    );
    const r = runScript("compact-check.ts", [path.join(dir, "check"), save]);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /figma_get_comments/);
    assert.match(r.out, /figma_get_library_component_by_key/);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
