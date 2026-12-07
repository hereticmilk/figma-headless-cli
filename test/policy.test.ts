// Write policy: deny list, write guard, confirm codes, journal.
import "./isolate.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  appendJournal,
  assertAccessAllowed,
  assertWritable,
  BLOCK_ALL_ACCESS_TO_WORK_FILES,
  consumeCode,
  DENY_KEYS,
  issueCode,
  saveScript,
} from "../src/policy.ts";
import { gotoFigma } from "../src/browser.ts";
import { testRoot } from "../src/paths.ts";
import { parseFigmaUrl } from "../src/url.ts";

const SCRATCH = "https://www.figma.com/design/ScratchKey00000000000A/figma-headless-cli-scratch";
// pageKey "auto" = the key of the final URL; null = figma.fileKey not readable.
const target = (url: string, finalUrl = url, pageKey: string | null = "auto", pageIsBranch = false) => ({
  requested: parseFigmaUrl(url),
  final: parseFigmaUrl(finalUrl),
  pageFileKey:
    pageKey === "auto"
      ? (parseFigmaUrl(finalUrl).branchKey ?? parseFigmaUrl(finalUrl).fileKey)
      : (pageKey ?? undefined),
  pageIsBranch,
});

test("deny list holds the four configured work file keys", () => {
  assert.deepEqual(
    [...DENY_KEYS].sort(),
    ["WorkFileBBBBBBBBBBBBBB", "WorkKitAAAAAAAAAAAAAAA", "WorkFileDDDDDDDDDDDDDD", "WorkFileBranchCCCCCCCC"].sort(),
  ); // gitleaks:allow
});

for (const url of [
  "https://www.figma.com/design/WorkKitAAAAAAAAAAAAAAA/Kit", // gitleaks:allow
  "https://www.figma.com/design/WorkKitAAAAAAAAAAAAAAA/branch/BranchKey0000000000004/Kit", // gitleaks:allow
  "https://www.figma.com/design/WorkFileBBBBBBBBBBBBBB/branch/WorkFileBranchCCCCCCCC/Test-file-B", // gitleaks:allow
  "https://www.figma.com/design/WorkFileDDDDDDDDDDDDDD/Test-file-D", // gitleaks:allow
]) {
  test(`write refused on a work file: ${url.split("/").slice(4, 7).join("/")}`, () => {
    const key = parseFigmaUrl(url).branchKey ?? parseFigmaUrl(url).fileKey;
    assert.throws(() => assertWritable(target(url), key), { code: "DENIED_FILE" });
  });
}

test("a short branch URL of a work file is refused by the final URL or the page key", () => {
  const short = "https://www.figma.com/design/BranchKey0000000000004/x"; // gitleaks:allow
  const canonical = "https://www.figma.com/design/WorkKitAAAAAAAAAAAAAAA/branch/BranchKey0000000000004/x"; // gitleaks:allow
  assert.throws(
    () => assertWritable(target(short, canonical, "BranchKey0000000000004", true), "BranchKey0000000000004"),
    { code: "DENIED_FILE" },
  ); // gitleaks:allow
  // Final URL still short (main key unknown) and the page shows a branch: fail closed.
  assert.throws(() => assertWritable(target(short, short, "BranchKey0000000000004", true), "BranchKey0000000000004"), {
    code: "DENIED_FILE",
  }); // gitleaks:allow
});

test("write permitted on the scratch file only with the matching --expect-file-key", () => {
  assert.equal(assertWritable(target(SCRATCH), "ScratchKey00000000000A"), "ScratchKey00000000000A");
  assert.throws(() => assertWritable(target(SCRATCH), undefined), { code: "USAGE" });
  assert.throws(() => assertWritable(target(SCRATCH), "OtherKey000000000000B"), { code: "DENIED_FILE" });
  assert.throws(() => assertWritable(target(SCRATCH, SCRATCH, null), "ScratchKey00000000000A"), {
    code: "DENIED_FILE",
  });
  assert.throws(() => assertWritable(target(SCRATCH, SCRATCH, "OtherKey000000000000B"), "ScratchKey00000000000A"), {
    code: "DENIED_FILE",
  });
});

const gates = () => path.join(testRoot(), `gates-test-${process.pid}-${Math.random().toString(36).slice(2)}.json`);

test("confirm code: works once, for its file, action and parameters, within 15 minutes", () => {
  const f = gates();
  try {
    const t0 = 1_000_000;
    const rec = issueCode("ScratchKey00000000000A", "branch.merge", { b: 1 }, t0, f);
    assert.match(rec.code, /^[0-9A-F]{10}$/);
    assert.equal(fs.statSync(f).mode & 0o777, 0o600);
    assert.throws(() => consumeCode("WRONGCODE0", "ScratchKey00000000000A", "branch.merge", { b: 1 }, t0, f), {
      code: "CONFIRM_INVALID",
    });
    assert.throws(
      () => consumeCode(rec.code, "OtherKey000000000000B", "branch.merge", { b: 1 }, t0, f),
      (e: { details?: { reason?: string } }) => e.details?.reason === "other file",
    );
    assert.throws(
      () => consumeCode(rec.code, "ScratchKey00000000000A", "version.restore", { b: 1 }, t0, f),
      (e: { details?: { reason?: string } }) => e.details?.reason === "other action",
    );
    assert.throws(
      () => consumeCode(rec.code, "ScratchKey00000000000A", "branch.merge", { b: 2 }, t0, f),
      (e: { details?: { reason?: string } }) => e.details?.reason === "other parameters",
    );
    assert.throws(
      () => consumeCode(rec.code, "ScratchKey00000000000A", "branch.merge", { b: 1 }, t0 + 15 * 60 * 1000, f),
      (e: { details?: { reason?: string } }) => e.details?.reason === "expired",
    );
    assert.equal(
      consumeCode(rec.code, "ScratchKey00000000000A", "branch.merge", { b: 1 }, t0 + 1000, f).code,
      rec.code,
    );
    assert.throws(() => consumeCode(rec.code, "ScratchKey00000000000A", "branch.merge", { b: 1 }, t0 + 2000, f), {
      code: "CONFIRM_INVALID",
    });
  } finally {
    fs.rmSync(f, { force: true });
  }
});

test("journal line has no script text; the script is saved by its hash", () => {
  const dir = path.join(testRoot(), `journal-test-${process.pid}`);
  try {
    const code = "const token = 'SYNTHETIC_SECRET'; return 1;";
    const sha = saveScript(code, dir);
    const f = appendJournal(
      {
        time: "2026-12-03T12:00:00.000Z",
        fileKey: "K",
        fileName: "n",
        command: "plugin.eval",
        label: "l",
        scriptSha256: sha,
        versionId: "1",
        step: "write",
        result: "ok",
        durationMs: 5,
      },
      dir,
    );
    const line = fs.readFileSync(f, "utf8");
    assert.doesNotMatch(line, /SYNTHETIC_SECRET/);
    assert.equal((JSON.parse(line) as { scriptSha256: string }).scriptSha256, sha);
    assert.equal(fs.readFileSync(path.join(dir, "scripts", `${sha}.js`), "utf8"), code);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("work file block switch: with block=true no access (also read) to work files; turned it off", async () => {
  assert.equal(BLOCK_ALL_ACCESS_TO_WORK_FILES, false); // reads of work files are open
  assert.throws(() => assertAccessAllowed(["WorkKitAAAAAAAAAAAAAAA"], DENY_KEYS, true), { code: "DENIED_FILE" }); // gitleaks:allow
  assert.throws(() => assertAccessAllowed([undefined, "WorkFileBranchCCCCCCCC"], DENY_KEYS, true), {
    code: "DENIED_FILE",
  }); // gitleaks:allow
  assert.doesNotThrow(() => assertAccessAllowed(["ScratchFileEEEEEEEEEEE"], DENY_KEYS, true)); // gitleaks:allow
  assert.doesNotThrow(() => assertAccessAllowed(["WorkKitAAAAAAAAAAAAAAA"], DENY_KEYS, false)); // gitleaks:allow
  // Block off: gotoFigma goes past the policy (the fake page has no goto: a TypeError, not DENIED_FILE).
  await assert.rejects(
    gotoFigma({} as never, "https://www.figma.com/design/WorkFileDDDDDDDDDDDDDD/Test-file-D", 1000),
    (e: { code?: string }) => e.code !== "DENIED_FILE",
  ); // gitleaks:allow
});

test("journaled: no intent line -> no change; failed result line -> applied true with opId", async () => {
  const { journaled } = await import("../src/policy.ts");
  const base = { fileKey: "K", fileName: "n", command: "c", label: "l" };
  let ran = false;
  await assert.rejects(
    journaled(
      base,
      "write",
      () => ((ran = true), Promise.resolve({ value: 1, summary: "s" })),
      () => {
        throw new Error("ENOSPC");
      },
    ),
    { code: "INTERNAL" },
  );
  assert.equal(ran, false, "the change ran without an intent line");
  const lines: { step?: string; opId?: string }[] = [];
  let n = 0;
  await assert.rejects(
    journaled(
      base,
      "write",
      () => Promise.resolve({ value: 1, summary: "s" }),
      (e) => {
        if (n++ === 1) throw new Error("ENOSPC");
        lines.push(e);
        return "f";
      },
    ),
    (e: { details?: { applied?: boolean; opId?: string } }) =>
      e.details?.applied === true && typeof e.details.opId === "string",
  );
  assert.equal(lines[0]?.step, "intent");
  const ok: { step?: string; opId?: string }[] = [];
  await journaled(
    base,
    "write",
    () => Promise.resolve({ value: 1, summary: "s", versionId: "v" }),
    (e) => (ok.push(e), "f"),
  );
  assert.deepEqual(
    ok.map((e) => e.step),
    ["intent", "write"],
  );
  assert.equal(ok[0]?.opId, ok[1]?.opId);
});

test("confirm code bound to the plan: same items pass; other items -> CONFIRM_INVALID before the click", async () => {
  const { assertSameBind } = await import("../src/policy.ts");
  const f = gates();
  try {
    const items = [{ name: "example test tokens", change: "update" }];
    const rec = issueCode("TestKey000000000000001", "library.acceptUpdates", {}, 1000, f, items);
    assert.equal(typeof rec.bindHash, "string");
    const got = consumeCode(rec.code, "TestKey000000000000001", "library.acceptUpdates", {}, 2000, f);
    assert.doesNotThrow(() => assertSameBind(got, [{ name: "example test tokens", change: "update" }]));
    assert.throws(
      () => assertSameBind(got, [...items, { name: "new update", change: "update" }]),
      (e: { code?: string; details?: { reason?: string } }) =>
        e.code === "CONFIRM_INVALID" && e.details?.reason === "plan changed",
    );
    assert.doesNotThrow(() => assertSameBind({}, ["anything"]));
  } finally {
    fs.rmSync(f, { force: true });
  }
});

// npm test must not touch the owner's journal or tool state.
test("a test run refuses to write the owner's journal and tool state", async () => {
  const { appendJournal } = await import("../src/policy.ts");
  const { assertTestSandbox, stateRoot } = await import("../src/paths.ts");
  const { config } = await import("../src/config.ts");
  const old = process.env["FIGMA_HEADLESS_CLI_TEST_RUN"];
  process.env["FIGMA_HEADLESS_CLI_TEST_RUN"] = "unit";
  try {
    assert.throws(
      () =>
        appendJournal(
          {
            time: "2026-12-03T00:00:00Z",
            fileKey: "K",
            fileName: "n",
            command: "c",
            label: "l",
            result: "r",
            durationMs: 0,
          },
          config().journalDir,
        ),
      { code: "INTERNAL" },
    );
    // Any folder outside the test root is refused: the state root of the config and any other place.
    const real = stateRoot();
    for (const f of [
      "nav-guard.json",
      "gates.json",
      "daemon.json",
      "blocks",
      path.join("test-home", "x", "gates.json"),
    ])
      assert.throws(() => assertTestSandbox(path.join(real, f)), { code: "INTERNAL" });
    assert.throws(() => assertTestSandbox(path.join(process.cwd(), "gates.json")), { code: "INTERNAL" });
    assert.doesNotThrow(() => assertTestSandbox(path.join(testRoot(), "x", "gates.json")));
  } finally {
    if (old === undefined) delete process.env["FIGMA_HEADLESS_CLI_TEST_RUN"];
    else process.env["FIGMA_HEADLESS_CLI_TEST_RUN"] = old;
  }
});

test("every test run has its own journal and tool home (test-isolated.ts or isolate.ts)", async () => {
  // npm test (scripts/test-isolated.ts) or a direct run (test/isolate.ts) always sets a test run.
  assert.ok(process.env["FIGMA_HEADLESS_CLI_TEST_RUN"]);
  const { journalDir } = await import("../src/policy.ts");
  const { config } = await import("../src/config.ts");
  assert.notEqual(path.resolve(journalDir()), path.resolve(config().journalDir));
  assert.ok(path.resolve(journalDir()).startsWith(testRoot() + path.sep));
  // The tool home of the run is under the test root (temp folder), never the owner's tool home.
  assert.ok(path.resolve(process.env["FIGMA_HEADLESS_CLI_HOME"] ?? "").startsWith(testRoot() + path.sep));
});
