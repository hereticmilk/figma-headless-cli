// Work-file policy: reads of work files are open; a write needs --write --work-file
// --expect-file-key --label and saves a version per batch; a gate confirm on a work file needs the owner's words.
// Files that are not work files, not the scratch file and not in the test folder stay refused.
import "./isolate.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { withWrite } from "../src/ops.ts";
import { testRoot } from "../src/paths.ts";
import { assertAccessAllowed, assertWritable, BLOCK_ALL_ACCESS_TO_WORK_FILES } from "../src/policy.ts";
import { gotoFigma } from "../src/browser.ts";
import type { Tab } from "../src/tabs.ts";
import { runGate, type GateSpec } from "../src/ui-ops.ts";
import { parseFigmaUrl } from "../src/url.ts";
import { digestAnswer } from "./digest-fake.ts";

const TEST_HOME = path.join(testRoot(), `workfile-${process.pid}`);
process.env["FIGMA_HEADLESS_CLI_HOME"] = TEST_HOME;
process.env["FIGMA_HEADLESS_CLI_JOURNAL"] = path.join(TEST_HOME, "journal");
test.after(() => fs.rmSync(TEST_HOME, { recursive: true, force: true }));

const KIT = "WorkKitAAAAAAAAAAAAAAA"; // gitleaks:allow (public work file key)
const KIT_URL = `https://www.figma.com/design/${KIT}/Kit`;
const BRANCH = "BranchKey0000000000004"; // gitleaks:allow (fake branch key)
const KIT_BRANCH_URL = `https://www.figma.com/design/${KIT}/branch/${BRANCH}/Kit`;
const OTHER = "OtherFileKey000000000A";
const OTHER_URL = `https://www.figma.com/design/${OTHER}/other`;

const target = (url: string, finalUrl = url, pageIsBranch = false) => ({
  requested: parseFigmaUrl(url),
  final: parseFigmaUrl(finalUrl),
  pageFileKey: parseFigmaUrl(finalUrl).branchKey ?? parseFigmaUrl(finalUrl).fileKey,
  pageIsBranch,
});

// ---------- reads ----------

test("reads of work files are open: the access block is off", async () => {
  assert.equal(BLOCK_ALL_ACCESS_TO_WORK_FILES, false);
  assert.doesNotThrow(() => assertAccessAllowed([KIT]));
  assert.doesNotThrow(() => assertAccessAllowed([undefined, "WorkFileBranchCCCCCCCC"])); // gitleaks:allow
  // GotoFigma goes past the policy to page.goto (the fake page throws a marker there). the
  // navigation must start (goto called once, NAVIGATION_FAILED with the marker), not any other refusal before it.
  let gotos = 0;
  const page = {
    goto: () => ((gotos += 1), Promise.reject(new Error("GOTO_REACHED"))),
  };
  await assert.rejects(gotoFigma(page as never, KIT_URL, 1000), (e: { code?: string; message?: string }) => {
    assert.equal(e.code, "NAVIGATION_FAILED");
    assert.match(e.message ?? "", /GOTO_REACHED/);
    return true;
  });
  assert.equal(gotos, 1);
});

// ---------- assertWritable ----------

test("work file write without --work-file is refused and names the flag", () => {
  assert.throws(
    () => assertWritable(target(KIT_URL), KIT),
    (e: { code?: string; message?: string }) => {
      assert.equal(e.code, "DENIED_FILE");
      assert.match(e.message ?? "", /--work-file/);
      return true;
    },
  );
});

test("work file write with --work-file passes the key checks (main file and canonical branch)", () => {
  assert.equal(assertWritable(target(KIT_URL), KIT, undefined, true), KIT);
  assert.equal(assertWritable(target(KIT_BRANCH_URL, KIT_BRANCH_URL, true), BRANCH, undefined, true), BRANCH);
});

test("--work-file does not open a short branch URL with an unknown main key", () => {
  const short = `https://www.figma.com/design/${BRANCH}/x`;
  assert.throws(() => assertWritable(target(short, short, true), BRANCH, undefined, true), { code: "DENIED_FILE" });
});

test("--work-file on a file that is not a work file is a usage error", () => {
  assert.throws(() => assertWritable(target(OTHER_URL), OTHER, undefined, true), { code: "USAGE" });
});

test("--work-file with a wrong --expect-file-key is refused", () => {
  assert.throws(() => assertWritable(target(KIT_URL), OTHER, undefined, true), { code: "DENIED_FILE" });
});

// ---------- withWrite ----------

function fakeTab(url: string, key: string, calls: string[], exprs: string[]): Tab {
  const loc = {
    first: () => loc,
    count: () => Promise.resolve(0),
    click: () => Promise.resolve(),
    getByRole: () => loc,
    evaluateAll: () => Promise.resolve([]),
    innerText: () => Promise.resolve("x\nDrafts\ny"),
  };
  const region = { ...loc, first: () => region, count: () => Promise.resolve(1) };
  const page = {
    url: () => url,
    evaluate: (expr: string | (() => unknown)) => {
      if (typeof expr === "function")
        return Promise.resolve({ title: "f – Figma", canvas: true, loginWall: false, uiLoaded: true, apiReady: true });
      if (expr.includes("ORIGIN_REJECTED")) {
        exprs.push(expr);
        const d = digestAnswer(expr, key);
        if (d !== undefined) return Promise.resolve(d);
        if (expr.includes("saveVersionHistoryAsync")) {
          calls.push("saveVersion");
          return Promise.resolve({ fileKey: key, evalMs: 1, result: "v1" });
        }
        return Promise.resolve({ fileKey: key, evalMs: 1, result: null });
      }
      if (expr.includes("fileKey")) return Promise.resolve(key);
      return Promise.resolve(true);
    },
    getByRole: (role: string) => (role === "region" ? region : loc),
    locator: () => loc,
    waitForTimeout: () => Promise.resolve(),
    goto: () => {
      calls.push("goto");
      return Promise.resolve();
    },
    title: () => Promise.resolve("f – Figma"),
    close: () => Promise.resolve(),
    context: () => ({
      newPage: () => {
        calls.push("proofTab");
        return Promise.resolve(page);
      },
    }),
  };
  return { key, page, info: { fileName: "Work file" }, frames: { multiplayer: 0 } } as unknown as Tab;
}

const journalLines = (): Record<string, unknown>[] => {
  const dir = process.env["FIGMA_HEADLESS_CLI_JOURNAL"] ?? "";
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .flatMap((f) => fs.readFileSync(path.join(dir, f), "utf8").trim().split("\n"))
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
};

test("withWrite on a work file without --work-file: refused, no version, no write", async () => {
  const calls: string[] = [];
  await assert.rejects(
    withWrite(
      fakeTab(KIT_URL, KIT, calls, []),
      { url: KIT_URL, write: true, label: "batch W1", expectFileKey: KIT },
      "test.write",
      () => {
        calls.push("write");
        return Promise.resolve({ data: {}, summary: "s" });
      },
    ),
    { code: "DENIED_FILE" },
  );
  assert.deepEqual(calls, []);
});

test("withWrite on a work file with --work-file: no location proof, a version first, the in-page deny check lets the key pass, journal says workFile", async () => {
  const calls: string[] = [];
  const exprs: string[] = [];
  const tab = fakeTab(KIT_URL, KIT, calls, exprs);
  const input = { url: KIT_URL, write: true, workFile: true, label: "batch W2", expectFileKey: KIT };
  const r = await withWrite(tab, input, "test.write", () => {
    calls.push("write");
    return Promise.resolve({ data: { ok: true }, summary: "s" });
  });
  assert.deepEqual(calls, ["saveVersion", "write"]);
  assert.equal(r.journal.versionId, "v1");
  const save = exprs.find((e) => e.includes("saveVersionHistoryAsync")) ?? "";
  assert.match(save, /const deny = \[/);
  assert.doesNotMatch(save, new RegExp(`const deny = \\[[^\\]]*${KIT}`));
  const lines = journalLines().filter((l) => l["label"] === "batch W2");
  assert.ok(lines.length >= 2);
  assert.ok(lines.every((l) => l["workFile"] === true));
  // The second write of the same batch saves no second version.
  await withWrite(tab, input, "test.write", () => Promise.resolve({ data: {}, summary: "s" }));
  assert.equal(calls.filter((c) => c === "saveVersion").length, 1);
});

test("the in-page deny check still holds the work keys for a write without --work-file", async () => {
  const exprs: string[] = [];
  const SCRATCH = "ScratchFileEEEEEEEEEEE"; // gitleaks:allow (scratch file key)
  const u = `https://www.figma.com/design/${SCRATCH}/scratch`;
  await withWrite(
    fakeTab(u, SCRATCH, [], exprs),
    { url: u, write: true, label: "batch W3", expectFileKey: SCRATCH },
    "test.write",
    () => Promise.resolve({ data: {}, summary: "s" }),
  );
  const save = exprs.find((e) => e.includes("saveVersionHistoryAsync")) ?? "";
  assert.match(save, new RegExp(`const deny = \\[[^\\]]*${KIT}`));
});

test("withWrite on another file outside the test folder stays refused (location proof: Drafts)", async () => {
  const calls: string[] = [];
  await assert.rejects(
    withWrite(
      fakeTab(OTHER_URL, OTHER, calls, []),
      { url: OTHER_URL, write: true, label: "batch W4", expectFileKey: OTHER },
      "test.write",
      () => {
        calls.push("write");
        return Promise.resolve({ data: {}, summary: "s" });
      },
    ),
    { code: "DENIED_FILE" },
  );
  assert.ok(!calls.includes("write"));
  assert.ok(!calls.includes("saveVersion"));
});

// ---------- gates ----------

const fakeGate: GateSpec = {
  action: "test.gate",
  params: () => ({}),
  plan: () => Promise.reject(new Error("PLAN_REACHED")),
  confirm: () => Promise.reject(new Error("CONFIRM_REACHED")),
  close: () => Promise.resolve(),
};

test("gate on a work file without --work-file is refused before any step", async () => {
  await assert.rejects(
    runGate(fakeTabForGate(), { url: KIT_URL, plan: true, label: "work file plan", expectFileKey: KIT }, fakeGate),
    { code: "DENIED_FILE" },
  );
});

test("gate confirm on a work file needs the owner's words (also for a non-destructive gate)", async () => {
  await assert.rejects(
    runGate(
      fakeTabForGate(),
      { url: KIT_URL, confirm: "ABC", workFile: true, label: "confirm without words", expectFileKey: KIT },
      fakeGate,
    ),
    { code: "CONFIRM_REQUIRED" },
  );
  // With the words, the check goes on to the code (unknown code -> CONFIRM_INVALID): the words were accepted.
  await assert.rejects(
    runGate(
      fakeTabForGate(),
      {
        url: KIT_URL,
        confirm: "ABC",
        workFile: true,
        ownerWord: "да, сливай ветку",
        label: "confirm with words",
        expectFileKey: KIT,
      },
      fakeGate,
    ),
    { code: "CONFIRM_INVALID" },
  );
});

function fakeTabForGate(): Tab {
  return fakeTab(KIT_URL, KIT, [], []);
}

test("CLI: --work-file maps to workFile in the request body", async () => {
  const { parseCli } = await import("../src/cli.ts");
  const p = parseCli([
    "variables",
    "set-values",
    KIT_URL,
    "--write",
    "--work-file",
    "--expect-file-key",
    KIT,
    "--label",
    "abc",
  ]);
  assert.equal(p.body["workFile"], true);
  assert.equal(parseCli(["variables", "set-values", KIT_URL, "--write"]).body["workFile"], undefined);
});

// the work-file status must come from the open tab, not from the request URL. A tab
// of another file X (opened by its own URL) is reused for a request URL /design/<kit>/branch/X/.
test("--work-file: a request URL that names a work file over a tab of another file is refused", async () => {
  const X = "PlainFileKey000000000X";
  const spoof = `https://www.figma.com/design/${KIT}/branch/${X}/x`;
  const plain = `https://www.figma.com/design/${X}/x`;
  assert.throws(() => assertWritable(target(spoof, plain), X, undefined, true), { code: "DENIED_FILE" });
  const calls: string[] = [];
  await assert.rejects(
    withWrite(
      fakeTab(plain, X, calls, []),
      { url: spoof, write: true, workFile: true, label: "batch W5", expectFileKey: X },
      "test.write",
      () => {
        calls.push("write");
        return Promise.resolve({ data: {}, summary: "s" });
      },
    ),
    { code: "DENIED_FILE" },
  );
  assert.deepEqual(calls, []);
});

// The critical fixes: a publish that removes assets checked the
// owner's words only after the code was used, so a confirm without them spent the code. A plan can mark its code as
// needing the owner's words; runGate checks them before the code is used.
test("a code whose plan needs the owner's words stays valid when the words are missing", async () => {
  const { issueCode } = await import("../src/policy.ts");
  const S = "ScratchFileEEEEEEEEEEE"; // gitleaks:allow (scratch key)
  const SURL = `https://www.figma.com/design/${S}/x`;
  let confirmed = 0;
  const g: GateSpec = {
    action: "test.removing",
    params: () => ({}),
    plan: () => Promise.reject(new Error("unused")),
    confirm: async (_t, _i, _c, beforeClick) => {
      await beforeClick();
      confirmed++;
      return { done: true, notes: [] };
    },
    close: () => Promise.resolve(),
  };
  const rec = issueCode(S, "test.removing", {}, Date.now(), undefined, undefined, true);
  await assert.rejects(
    runGate(fakeTab(SURL, S, [], []), { url: SURL, confirm: rec.code, label: "restore gate", expectFileKey: S }, g),
    { code: "CONFIRM_REQUIRED" },
  );
  assert.equal(confirmed, 0);
  await runGate(
    fakeTab(SURL, S, [], []),
    { url: SURL, confirm: rec.code, ownerWord: "Yes, remove them.", label: "restore gate", expectFileKey: S },
    g,
  );
  assert.equal(confirmed, 1);
});

// ---------- unattended publish (config unattendedPublish, FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH) ----------
// An opt-in setting, off by default. On: a library.publish confirm needs only the plan code.
// Other destructive gates and gates on work files keep the owner's words.

const UNATTENDED = "FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH";

async function withUnattended(value: string | undefined, fn: () => Promise<void>): Promise<void> {
  const { reloadConfig } = await import("../src/config.ts");
  const old = process.env[UNATTENDED];
  if (value === undefined) delete process.env[UNATTENDED];
  else process.env[UNATTENDED] = value;
  reloadConfig();
  try {
    await fn();
  } finally {
    if (old === undefined) delete process.env[UNATTENDED];
    else process.env[UNATTENDED] = old;
    reloadConfig();
  }
}

function countingGate(action: string): { g: GateSpec; confirmed: () => number } {
  let n = 0;
  const g: GateSpec = {
    action,
    destructive: true,
    params: () => ({}),
    plan: () => Promise.reject(new Error("unused")),
    confirm: async (_t, _i, _c, beforeClick) => {
      await beforeClick();
      n++;
      return { done: true, notes: [] };
    },
    close: () => Promise.resolve(),
  };
  return { g, confirmed: () => n };
}

const S_KEY = "ScratchFileEEEEEEEEEEE"; // gitleaks:allow (scratch key)
const S_URL = `https://www.figma.com/design/${S_KEY}/x`;

test("unattended publish off (default): a library.publish confirm without the owner's words is refused, the code stays valid", async () => {
  const { issueCode } = await import("../src/policy.ts");
  await withUnattended(undefined, async () => {
    const { g, confirmed } = countingGate("library.publish");
    const rec = issueCode(S_KEY, "library.publish", {}, Date.now(), undefined, undefined, true);
    const input = { url: S_URL, confirm: rec.code, label: "publish off", expectFileKey: S_KEY };
    await assert.rejects(runGate(fakeTab(S_URL, S_KEY, [], []), input, g), { code: "CONFIRM_REQUIRED" });
    assert.equal(confirmed(), 0);
    await runGate(fakeTab(S_URL, S_KEY, [], []), { ...input, ownerWord: "yes, publish the test library" }, g);
    assert.equal(confirmed(), 1);
  });
});

test("unattended publish on: a library.publish confirm needs only the plan code; the journal records the mode and its source", async () => {
  const { issueCode } = await import("../src/policy.ts");
  await withUnattended("1", async () => {
    const { g, confirmed } = countingGate("library.publish");
    const rec = issueCode(S_KEY, "library.publish", {}, Date.now(), undefined, undefined, true);
    const label = `unattended publish ${process.pid}`;
    const r = await runGate(
      fakeTab(S_URL, S_KEY, [], []),
      { url: S_URL, confirm: rec.code, label, expectFileKey: S_KEY },
      g,
    );
    assert.equal(confirmed(), 1);
    assert.equal(r["done"], true);
    const lines = journalLines().filter((l) => l["label"] === label && l["command"] === "library.publish");
    const confirmLine = lines.find((l) => l["step"] === "confirm");
    assert.ok(confirmLine !== undefined, JSON.stringify(lines));
    for (const l of lines.filter((x) => x["step"] === "intent" || x["step"] === "confirm")) {
      assert.equal(l["unattendedPublish"], true);
      assert.equal(l["unattendedPublishSource"], "env");
      assert.equal(l["ownerWord"], undefined);
    }
  });
});

test("unattended publish on: a code of an older build (no owner-word decision) also needs only the code", async () => {
  const { issueCode } = await import("../src/policy.ts");
  await withUnattended("true", async () => {
    const { g, confirmed } = countingGate("library.publish");
    const rec = issueCode(S_KEY, "library.publish", {}, Date.now(), undefined, undefined, false);
    await runGate(
      fakeTab(S_URL, S_KEY, [], []),
      { url: S_URL, confirm: rec.code, label: "unattended old code", expectFileKey: S_KEY },
      g,
    );
    assert.equal(confirmed(), 1);
  });
});

test("unattended publish on: unpublish, branch merge and other destructive gates still need the owner's words", async () => {
  const { issueCode } = await import("../src/policy.ts");
  await withUnattended("1", async () => {
    for (const action of ["library.unpublish", "branch.merge", "version.restore", "test.destructive"]) {
      const { g, confirmed } = countingGate(action);
      const rec = issueCode(S_KEY, action, {}, Date.now());
      await assert.rejects(
        runGate(
          fakeTab(S_URL, S_KEY, [], []),
          { url: S_URL, confirm: rec.code, label: "unattended other", expectFileKey: S_KEY },
          g,
        ),
        { code: "CONFIRM_REQUIRED" },
        action,
      );
      assert.equal(confirmed(), 0, action);
    }
  });
});

test("unattended publish on: a publish on a work file still needs the owner's words", async () => {
  const { issueCode } = await import("../src/policy.ts");
  await withUnattended("1", async () => {
    const { g, confirmed } = countingGate("library.publish");
    const rec = issueCode(KIT, "library.publish", {}, Date.now(), undefined, undefined, true);
    await assert.rejects(
      runGate(
        fakeTab(KIT_URL, KIT, [], []),
        { url: KIT_URL, confirm: rec.code, workFile: true, label: "unattended work file", expectFileKey: KIT },
        g,
      ),
      { code: "CONFIRM_REQUIRED" },
    );
    assert.equal(confirmed(), 0);
  });
});

// With unattended publish on, the words may be absent; a given refusal in ownerWord refuses before the code is used.
test("unattended publish on: an ownerWord with a refusal is refused, the code stays valid; absent words run", async () => {
  const { issueCode } = await import("../src/policy.ts");
  await withUnattended("1", async () => {
    const { g, confirmed } = countingGate("library.publish");
    const rec = issueCode(S_KEY, "library.publish", {}, Date.now(), undefined, undefined, true);
    const input = { url: S_URL, confirm: rec.code, label: "unattended refusal", expectFileKey: S_KEY };
    for (const w of ["wait", "no", "не публикуй"])
      await assert.rejects(
        runGate(fakeTab(S_URL, S_KEY, [], []), { ...input, ownerWord: w }, g),
        { code: "CONFIRM_REQUIRED" },
        w,
      );
    assert.equal(confirmed(), 0);
    // The same code: still valid, and the words may be absent.
    await runGate(fakeTab(S_URL, S_KEY, [], []), input, g);
    assert.equal(confirmed(), 1);
  });
});

// A given ownerWord shorter than 2 characters ("N", the answer to a [y/N] prompt) does not count as absent. Only an
// absent field skips the check.
test("unattended publish on: a short or empty ownerWord (N, n, empty) is refused, the code stays valid", async () => {
  const { issueCode } = await import("../src/policy.ts");
  await withUnattended("1", async () => {
    const { g, confirmed } = countingGate("library.publish");
    const rec = issueCode(S_KEY, "library.publish", {}, Date.now(), undefined, undefined, true);
    const input = { url: S_URL, confirm: rec.code, label: "unattended short", expectFileKey: S_KEY };
    for (const w of ["N", "n", " ", "", "нет"])
      await assert.rejects(
        runGate(fakeTab(S_URL, S_KEY, [], []), { ...input, ownerWord: w }, g),
        { code: "CONFIRM_REQUIRED" },
        JSON.stringify(w),
      );
    assert.equal(confirmed(), 0);
    await runGate(fakeTab(S_URL, S_KEY, [], []), input, g);
    assert.equal(confirmed(), 1);
  });
});

// An explicit "ownerWord": null must not skip the check. Only a missing field skips it.
test("unattended publish on: ownerWord null or another non-string value is refused, the code stays valid", async () => {
  const { issueCode } = await import("../src/policy.ts");
  await withUnattended("1", async () => {
    const { g, confirmed } = countingGate("library.publish");
    const rec = issueCode(S_KEY, "library.publish", {}, Date.now(), undefined, undefined, true);
    const input = { url: S_URL, confirm: rec.code, label: "unattended null", expectFileKey: S_KEY };
    for (const w of [null, 0, false, {}, ["yes"]])
      await assert.rejects(
        runGate(fakeTab(S_URL, S_KEY, [], []), { ...input, ownerWord: w }, g),
        { code: "CONFIRM_REQUIRED" },
        JSON.stringify(w),
      );
    assert.equal(confirmed(), 0);
    await runGate(fakeTab(S_URL, S_KEY, [], []), input, g);
    assert.equal(confirmed(), 1);
  });
});
