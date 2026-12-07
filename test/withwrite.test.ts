// withWrite writes the intent line BEFORE the batch version; an unwritable journal stops
// both the version and the write.
import "./isolate.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { withWrite } from "../src/ops.ts";
import { testRoot } from "../src/paths.ts";
import type { Tab } from "../src/tabs.ts";
import { digestAnswer } from "./digest-fake.ts";

// The fresh location proof navigates through gotoFigma: use a test tool home and no wait, so that the test does not
// write into the rate guard of the owner's profile.
const TEST_HOME = path.join(testRoot(), `withwrite-${process.pid}`);
process.env["FIGMA_HEADLESS_CLI_HOME"] = TEST_HOME;
process.env["FIGMA_HEADLESS_CLI_NAV_MIN_MS"] = "0";
process.env["FIGMA_HEADLESS_CLI_NAV_GLOBAL_MIN_MS"] = "0";

const KEY = "ScratchFileEEEEEEEEEEE"; // gitleaks:allow (scratch file key)
const URL0 = `https://www.figma.com/design/${KEY}/scratch`;

function fakeTab(calls: string[]): Tab {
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
    url: () => URL0,
    evaluate: (expr: string | (() => unknown)) => {
      if (typeof expr === "function")
        return Promise.resolve({
          title: "scratch – Figma",
          canvas: true,
          loginWall: false,
          uiLoaded: true,
          apiReady: true,
        });
      const d = digestAnswer(expr, KEY);
      if (d !== undefined) return Promise.resolve(d);
      if (expr.includes("saveVersionHistoryAsync")) calls.push("saveVersion");
      else if (expr.includes("fileKey") && !expr.includes("ORIGIN_REJECTED")) return Promise.resolve(KEY);
      return Promise.resolve(true);
    },
    getByRole: (role: string) => (role === "region" ? region : loc),
    locator: () => loc,
    waitForTimeout: () => Promise.resolve(),
    // Fresh location proof: a new tab of the same context; here the same fake page.
    goto: () => Promise.resolve(),
    title: () => Promise.resolve("scratch – Figma"),
    close: () => Promise.resolve(),
    context: () => ({ newPage: () => Promise.resolve(page) }),
  };
  return {
    key: KEY,
    page,
    info: { fileName: "example scratch (bot)" },
    frames: { multiplayer: 0 },
  } as unknown as Tab;
}

test("unwritable journal: no version save and no write", async () => {
  const blocker = path.join(testRoot(), `journal-blocker-${process.pid}`);
  fs.mkdirSync(path.dirname(blocker), { recursive: true });
  fs.writeFileSync(blocker, "not a folder");
  const old = process.env["FIGMA_HEADLESS_CLI_JOURNAL"];
  process.env["FIGMA_HEADLESS_CLI_JOURNAL"] = path.join(blocker, "journal");
  const calls: string[] = [];
  try {
    await assert.rejects(
      withWrite(fakeTab(calls), { url: URL0, write: true, label: "batch X", expectFileKey: KEY }, "test.write", () => {
        calls.push("write");
        return Promise.resolve({ data: {}, summary: "s" });
      }),
      // The journal error itself, not an earlier failure.
      (e: { code?: string; message?: string; details?: { cause?: string } }) =>
        e.code === "INTERNAL" &&
        /journal is not writable/.test(e.message ?? "") &&
        /ENOTDIR|EEXIST/.test(e.details?.cause ?? ""),
    );
    assert.deepEqual(calls, [], `calls: ${calls.join(",")}`);
  } finally {
    if (old === undefined) delete process.env["FIGMA_HEADLESS_CLI_JOURNAL"];
    else process.env["FIGMA_HEADLESS_CLI_JOURNAL"] = old;
    fs.rmSync(blocker, { force: true });
  }
});

test.after(() => fs.rmSync(TEST_HOME, { recursive: true, force: true }));

// A key that alone allows the target (the scratch file) needs no location proof, so no
// proof tab is opened (the rate guard could refuse it). Files allowed by folder are covered by policyLocation tests
// (test/location.test.ts) and by the refusal test below.
test("writes to the scratch file open no location proof tab", async () => {
  const calls: string[] = [];
  const tab = fakeTab(calls);
  let fresh = 0;
  const page = tab.page as unknown as {
    context: () => { newPage: () => Promise<unknown> };
    evaluate: (e: unknown) => Promise<unknown>;
  };
  const ev = page.evaluate;
  page.evaluate = (e) =>
    typeof e === "string" && e.includes("saveVersionHistoryAsync")
      ? Promise.resolve({ fileKey: KEY, evalMs: 1, result: "v1" })
      : ev(e);
  const orig = page.context();
  const oldJ = process.env["FIGMA_HEADLESS_CLI_JOURNAL"];
  process.env["FIGMA_HEADLESS_CLI_JOURNAL"] = path.join(TEST_HOME, "journal"); // not the owner's journal
  test.after(() => {
    if (oldJ === undefined) delete process.env["FIGMA_HEADLESS_CLI_JOURNAL"];
    else process.env["FIGMA_HEADLESS_CLI_JOURNAL"] = oldJ;
  });
  page.context = () => ({ newPage: () => (fresh++, orig.newPage()) });
  const input = { url: URL0, write: true, label: "batch Y", expectFileKey: KEY };
  const w = () => withWrite(tab, input, "test.write", () => Promise.resolve({ data: {}, summary: "s" }));
  await w();
  await w();
  assert.equal(fresh, 0);
});

// Two batches use one tab. The second saves its version while the first waits in its write. The
// first must record its own version, not the last one of the tab.
test("parallel batches: each write records the version of its own batch", async () => {
  const calls: string[] = [];
  const tab = fakeTab(calls);
  const page = tab.page as unknown as { evaluate: (e: unknown) => Promise<unknown> };
  const ev = page.evaluate;
  let n = 0;
  page.evaluate = (e) =>
    typeof e === "string" && e.includes("saveVersionHistoryAsync")
      ? Promise.resolve({ fileKey: KEY, evalMs: 1, result: `V${++n}` })
      : ev(e);
  const oldJ = process.env["FIGMA_HEADLESS_CLI_JOURNAL"];
  process.env["FIGMA_HEADLESS_CLI_JOURNAL"] = path.join(TEST_HOME, "journal-batch-version");
  try {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const seen: Record<string, string | null | undefined> = {};
    const a = withWrite(tab, { url: URL0, write: true, label: "batch A1", expectFileKey: KEY }, "test.a", async (w) => {
      seen["a"] = w.versionId;
      await gate;
      return { data: {}, summary: "a" };
    });
    while (seen["a"] === undefined) await new Promise((r) => setTimeout(r, 5));
    const b = await withWrite(tab, { url: URL0, write: true, label: "batch B1", expectFileKey: KEY }, "test.b", (w) => {
      seen["b"] = w.versionId;
      return Promise.resolve({ data: {}, summary: "b" });
    });
    release();
    const ra = await a;
    assert.deepEqual(seen, { a: "V1", b: "V2" });
    assert.equal(ra.journal.versionId, "V1");
    assert.equal(b.journal.versionId, "V2");
    const lines = fs
      .readFileSync(
        fs
          .readdirSync(path.join(TEST_HOME, "journal-batch-version"))
          .map((f) => path.join(TEST_HOME, "journal-batch-version", f))[0] ?? "",
        "utf8",
      )
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { command?: string; versionId?: string | null; step?: string });
    const results = lines.filter((l) => l.command === "test.a" && l.versionId !== undefined && l.step !== "intent");
    assert.ok(results.length > 0, JSON.stringify(lines));
    assert.ok(
      results.every((l) => l.versionId === "V1"),
      JSON.stringify(results),
    );
  } finally {
    if (oldJ === undefined) delete process.env["FIGMA_HEADLESS_CLI_JOURNAL"];
    else process.env["FIGMA_HEADLESS_CLI_JOURNAL"] = oldJ;
  }
});

test("a failed write carries the version of its batch in the error line and the error", async () => {
  const tab = fakeTab([]);
  const page = tab.page as unknown as { evaluate: (e: unknown) => Promise<unknown> };
  const ev = page.evaluate;
  page.evaluate = (e) =>
    typeof e === "string" && e.includes("saveVersionHistoryAsync")
      ? Promise.resolve({ fileKey: KEY, evalMs: 1, result: "V9" })
      : ev(e);
  const dir = path.join(TEST_HOME, "journal-write-error");
  const oldJ = process.env["FIGMA_HEADLESS_CLI_JOURNAL"];
  process.env["FIGMA_HEADLESS_CLI_JOURNAL"] = dir;
  try {
    await assert.rejects(
      withWrite(tab, { url: URL0, write: true, label: "batch ", expectFileKey: KEY }, "test.writeError", () =>
        Promise.reject(new Error("boom")),
      ),
      (e: { details?: { versionId?: string } }) => e.details?.versionId === "V9",
    );
    const lines = fs
      .readdirSync(dir)
      .flatMap((f) => fs.readFileSync(path.join(dir, f), "utf8").trim().split("\n"))
      .map((l) => JSON.parse(l) as { command?: string; result?: string; versionId?: string });
    const err = lines.find((l) => l.command === "test.writeError" && (l.result ?? "").startsWith("error"));
    assert.equal(err?.versionId, "V9", JSON.stringify(lines));
  } finally {
    if (oldJ === undefined) delete process.env["FIGMA_HEADLESS_CLI_JOURNAL"];
    else process.env["FIGMA_HEADLESS_CLI_JOURNAL"] = oldJ;
  }
});
