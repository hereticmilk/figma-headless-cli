// Release cleanup: no no-op flags, no incident trace by default, no rate
// limit env overrides outside a test run.
import "./isolate.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { parseCli } from "../src/cli.ts";
import { limitsFromEnv, globalLimitsFromEnv } from "../src/navguard.ts";
import { journalDir } from "../src/policy.ts";
import { testRoot } from "../src/paths.ts";

test("--json is not a flag any more (it had no effect): USAGE", () => {
  assert.throws(() => parseCli(["file", "info", "https://www.figma.com/design/ExampleFileKeyAAAAAAAA/", "--json"]), {
    code: "USAGE",
  });
});

test("call accepts only --input, --raw, --caller, --no-wait: another flag is USAGE, not ignored", () => {
  assert.throws(() => parseCli(["call", "file.info", "--input", "{}", "--limit", "5"]), {
    code: "USAGE",
    message: /--limit/,
  });
  assert.doesNotThrow(() =>
    parseCli([
      "call",
      "file.info",
      "--input",
      '{"url":"https://www.figma.com/design/ExampleFileKeyAAAAAAAA/"}',
      "--caller",
      "x",
    ]),
  );
});

test("rate limit env variables apply only in a test run", () => {
  const run = process.env["FIGMA_HEADLESS_CLI_TEST_RUN"];
  const min = process.env["FIGMA_HEADLESS_CLI_NAV_MIN_MS"];
  const gmin = process.env["FIGMA_HEADLESS_CLI_NAV_GLOBAL_MIN_MS"];
  try {
    process.env["FIGMA_HEADLESS_CLI_NAV_MIN_MS"] = "0";
    process.env["FIGMA_HEADLESS_CLI_NAV_GLOBAL_MIN_MS"] = "0";
    assert.equal(limitsFromEnv().minIntervalMs, 0);
    delete process.env["FIGMA_HEADLESS_CLI_TEST_RUN"];
    assert.equal(limitsFromEnv().minIntervalMs, 20_000);
    assert.equal(globalLimitsFromEnv().minIntervalMs, 10_000);
    assert.equal(limitsFromEnv().maxInWindow, 10);
    assert.equal(limitsFromEnv().cooldownMs, 60 * 60_000);
  } finally {
    process.env["FIGMA_HEADLESS_CLI_TEST_RUN"] = run;
    process.env["FIGMA_HEADLESS_CLI_NAV_MIN_MS"] = min;
    process.env["FIGMA_HEADLESS_CLI_NAV_GLOBAL_MIN_MS"] = gmin;
  }
});

test("no navigation trace file by default; FIGMA_HEADLESS_CLI_NAV_TRACE=1 writes it", async () => {
  const { gotoFigma } = await import("../src/browser.ts");
  // An own journal folder in the test root (the test removed the nav-log.jsonl
  // of the configured journal, which can be the owner's trace). Only this folder is removed.
  const dir = fs.mkdtempSync(path.join(testRoot(), "navtrace-"));
  const oldJournal = process.env["FIGMA_HEADLESS_CLI_JOURNAL"];
  process.env["FIGMA_HEADLESS_CLI_JOURNAL"] = path.join(dir, "journal");
  const log = path.join(path.dirname(journalDir()), "nav-log.jsonl");
  assert.equal(log, path.join(dir, "nav-log.jsonl"));
  // The run may inherit FIGMA_HEADLESS_CLI_NAV_TRACE: the default case needs it unset.
  const inherited = process.env["FIGMA_HEADLESS_CLI_NAV_TRACE"];
  delete process.env["FIGMA_HEADLESS_CLI_NAV_TRACE"];
  const page = {
    goto: () => Promise.resolve(null),
    title: () => Promise.resolve("x – Figma"),
    content: () => Promise.resolve(""),
    context: () => ({}),
  };
  await gotoFigma(page as never, "https://www.figma.com/design/ExampleFileKeyAAAAAAAA/", 1000);
  assert.equal(fs.existsSync(log), false);
  process.env["FIGMA_HEADLESS_CLI_NAV_TRACE"] = "1";
  try {
    await gotoFigma(page as never, "https://www.figma.com/design/ExampleFileKeyAAAAAAAA/", 1000);
    assert.equal(fs.existsSync(log), true);
  } finally {
    if (inherited === undefined) delete process.env["FIGMA_HEADLESS_CLI_NAV_TRACE"];
    else process.env["FIGMA_HEADLESS_CLI_NAV_TRACE"] = inherited;
    if (oldJournal === undefined) delete process.env["FIGMA_HEADLESS_CLI_JOURNAL"];
    else process.env["FIGMA_HEADLESS_CLI_JOURNAL"] = oldJournal;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the npm package has CHANGELOG.md and no figdiff merge engine", () => {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    files: string[];
    scripts: Record<string, string>;
  };
  assert.ok(pkg.files.includes("CHANGELOG.md"));
  const build = JSON.parse(fs.readFileSync(new URL("../tsconfig.build.json", import.meta.url), "utf8")) as {
    exclude?: string[];
  };
  assert.ok(build.exclude?.includes("figdiff/src/inspect/merge.ts"));
  assert.ok(build.exclude?.includes("figdiff/src/inspect/merge-render.ts"));
  assert.match(pkg.scripts["release:check"] ?? "", /test:pack/);
  assert.match(pkg.scripts["check"] ?? "", /compat\/tsconfig\.json/);
});

test("the light core table is generated from the spec; the registry joins handlers by id and refuses a gap", async () => {
  const { generate } = await import("../scripts/gen-optable.ts");
  const { joinHandlers } = await import("../src/registry.ts");
  const spec = fs.readFileSync(new URL("../spec/openapi.yaml", import.meta.url), "utf8");
  assert.equal(generate(spec), fs.readFileSync(new URL("../src/optable.gen.ts", import.meta.url), "utf8"));
  const meta = [
    { id: "a.b", route: "/a/b", cls: "read" as const, implemented: true, daemon: true, needsUrl: true },
    { id: "a.c", route: "/a/c", cls: "gate" as const, implemented: false, daemon: true, needsUrl: true },
  ];
  const run = () => Promise.resolve({ data: 1 });
  assert.throws(() => joinHandlers(meta, [{ id: "a.b", run }]), /no handler for a\.c/);
  assert.throws(
    () =>
      joinHandlers(meta.slice(0, 1), [
        { id: "a.b", run },
        { id: "x", run },
      ]),
    /without an operation: x/,
  );
  const ops = joinHandlers(meta, [
    { id: "a.b", run },
    { id: "a.c", run },
  ]);
  assert.equal(ops[0]?.route, "/a/b");
  await assert.rejects(ops[1]?.run({} as never, {}) ?? Promise.resolve(), { code: "NOT_IMPLEMENTED" });
});

test("serve takes only --idle <seconds>, help takes no argument: another argument is USAGE before any start", async () => {
  const { serveIdle, runCli } = await import("../src/cli.ts");
  assert.equal(serveIdle(["serve"], {}), 900);
  assert.equal(serveIdle(["serve", "--idle", "60"], {}), 60);
  assert.equal(serveIdle(["serve"], { FIGMA_HEADLESS_CLI_IDLE_SEC: "30" }), 30);
  assert.throws(() => serveIdle(["serve", "--json"], {}), { code: "USAGE" });
  assert.throws(() => serveIdle(["serve", "--idle", "x"], {}), { code: "USAGE" });
  const out: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (s: string) => (out.push(s), true);
  const code = process.exitCode;
  try {
    await runCli(["help", "--json"]);
    assert.equal(process.exitCode, 2);
    assert.match(out.join(""), /USAGE/);
  } finally {
    process.stdout.write = write;
    process.exitCode = code;
  }
});

test("Homebrew formula: setFormula writes the registry url and the sha256 once; a placeholder is not a release value", async () => {
  const { FORMULA, setFormula, tarballUrl } = await import("../scripts/formula.ts");
  const text = fs.readFileSync(FORMULA, "utf8");
  assert.equal(
    tarballUrl("figma-headless-cli", "1.2.3"),
    "https://registry.npmjs.org/figma-headless-cli/-/figma-headless-cli-1.2.3.tgz",
  );
  const sha = "ab".repeat(32);
  const out = setFormula(text, tarballUrl("figma-headless-cli", "1.2.3"), sha);
  assert.match(
    out,
    /^ {2}url "https:\/\/registry\.npmjs\.org\/figma-headless-cli\/-\/figma-headless-cli-1\.2\.3\.tgz"$/m,
  );
  assert.match(out, new RegExp(`^ {2}sha256 "${sha}"$`, "m"));
  assert.equal(setFormula(out, tarballUrl("figma-headless-cli", "1.2.3"), sha), out);
  assert.throws(() => setFormula(text, "u", "0"), /not a sha256/);
  assert.throws(() => setFormula(`${text}\n  sha256 "x"\n`, "u", sha), /exactly one sha256/);
  // The formula in the repo has a real sha256 (not the 64 zeros placeholder).
  assert.doesNotMatch(text, /sha256 "0{64}"/);
});
