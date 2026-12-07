// Batch versions of withWrite.
// a new tab state (file.reload, or batches of two clients that interleave) saved a second version with the same
// label, and version.restore by that title then refused (2 versions). a batch version saved while another editor
// changed the document had no document digest, so its restore without a token was unverified.
import "./isolate.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { withWrite } from "../src/ops.ts";
import { testRoot } from "../src/paths.ts";
import type { Tab } from "../src/tabs.ts";
import { versionByLabel } from "../src/ui-ops.ts";

const TEST_HOME = path.join(testRoot(), `batch-version-${process.pid}`);
process.env["FIGMA_HEADLESS_CLI_HOME"] = TEST_HOME;
process.env["FIGMA_HEADLESS_CLI_NAV_MIN_MS"] = "0";
process.env["FIGMA_HEADLESS_CLI_NAV_GLOBAL_MIN_MS"] = "0";
test.after(() => fs.rmSync(TEST_HOME, { recursive: true, force: true }));

const KEY = "ScratchFileEEEEEEEEEEE"; // gitleaks:allow (scratch file key)
const URL0 = `https://www.figma.com/design/${KEY}/scratch`;

/**
 * A fake tab of the scratch file. Each script gets the result of the wrapper ({ fileKey, evalMs, result }). docs gives
 * the document digest of each read in turn (the last one repeats; "FAIL" makes that read fail).
 */
function fakeTab(calls: string[], docs: string[], saved: { id: string; title: string }[] = []): Tab {
  let docReads = 0;
  const wrap = (result: unknown) => Promise.resolve({ fileKey: KEY, evalMs: 1, result });
  const loc = {
    first: () => loc,
    count: () => Promise.resolve(0),
    click: () => Promise.resolve(),
    getByRole: () => loc,
    evaluateAll: () => Promise.resolve([]),
    innerText: () => Promise.resolve("x\nDrafts\ny"),
  };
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
      if (expr.includes("saveVersionHistoryAsync")) {
        calls.push("saveVersion");
        const id = `V${saved.length + 1}`;
        saved.push({ id, title: /Before write: [^"\\]*/.exec(expr)?.[0] ?? "" });
        return wrap(id);
      }
      if (expr.includes("return await exportDigest()")) {
        const d = docs[Math.min(docReads++, docs.length - 1)];
        // "FAIL": the digest read fails (a page error or a timeout).
        return d === "FAIL" ? Promise.reject(new Error("digest read failed")) : wrap({ digest: d });
      }
      if (expr.includes("variableIdRows(new Map(), true)")) return wrap("ids");
      if (expr.includes("variableRows(await idNames())")) return wrap("vars");
      if (expr.includes("fileKey") && !expr.includes("ORIGIN_REJECTED")) return Promise.resolve(KEY);
      return Promise.resolve(true);
    },
    getByRole: () => loc,
    locator: () => loc,
    waitForTimeout: () => Promise.resolve(),
    close: () => Promise.resolve(),
    isClosed: () => false,
  };
  return { key: KEY, page, info: { fileName: "example scratch (bot)" }, frames: { multiplayer: 0 } } as unknown as Tab;
}

function withJournal<T>(name: string, f: (dir: string) => Promise<T>): Promise<T> {
  const old = process.env["FIGMA_HEADLESS_CLI_JOURNAL"];
  const dir = path.join(TEST_HOME, name);
  process.env["FIGMA_HEADLESS_CLI_JOURNAL"] = dir;
  return f(dir).finally(() => {
    if (old === undefined) delete process.env["FIGMA_HEADLESS_CLI_JOURNAL"];
    else process.env["FIGMA_HEADLESS_CLI_JOURNAL"] = old;
  });
}

function journalLines(dir: string): Record<string, unknown>[] {
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .flatMap((f) => fs.readFileSync(path.join(dir, f), "utf8").split("\n"))
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const write = (tab: Tab, calls: string[], label: string) =>
  withWrite(tab, { url: URL0, write: true, label, expectFileKey: KEY }, "test.write", () => {
    calls.push("write");
    return Promise.resolve({ data: {}, summary: "s" });
  });

test("without a token, a batch version saved during another edit is refused before the write; the next call saves a new version", async () => {
  await withJournal("digest-changed", async (dir) => {
    const calls: string[] = [];
    // The document digest before the save is d1, after the save d2 (another editor), then stable.
    const tab = fakeTab(calls, ["d1", "d2"]);
    await assert.rejects(
      write(tab, calls, "batch "),
      (e: { code?: string; details?: { versionId?: unknown; mayHaveApplied?: unknown } }) =>
        e.code === "VERSION_FAILED" && e.details?.versionId === "V1" && e.details.mayHaveApplied === false,
    );
    assert.deepEqual(calls, ["saveVersion"], "no write after an unproved batch version");
    const err = journalLines(dir).find((l) => l["command"] === "test.write" && String(l["result"]).startsWith("error"));
    assert.equal(err?.["versionId"], "V1", "the error line names the saved version");
    // The same label again: a new version (with a document digest), not V1.
    const r = await write(tab, calls, "batch ");
    assert.deepEqual(calls, ["saveVersion", "saveVersion", "write"]);
    assert.equal(r.journal.versionId, "V2");
    const v2 = journalLines(dir).find((l) => l["command"] === "version.variables" && l["versionId"] === "V2");
    assert.equal(v2?.["documentDigest"], "d2");
  });
});

test("control: without a token, a stable document gives the batch version with its digest and the write", async () => {
  await withJournal("digest-stable", async (dir) => {
    const calls: string[] = [];
    const r = await write(fakeTab(calls, ["d1"]), calls, "batch control");
    assert.deepEqual(calls, ["saveVersion", "write"]);
    assert.equal(r.journal.versionId, "V1");
    const v1 = journalLines(dir).find((l) => l["command"] === "version.variables" && l["versionId"] === "V1");
    assert.equal(v1?.["documentDigest"], "d1");
  });
});

test("two batch versions of one label (new tab state after file.reload) have different titles; restore by title finds one", async () => {
  await withJournal("unique-title", async () => {
    const calls: string[] = [];
    const saved: { id: string; title: string }[] = [];
    // file.reload gives a new Tab object: the batch state of the old tab is gone.
    await write(fakeTab(calls, ["d1"], saved), calls, "batch reload");
    const r2 = await write(fakeTab(calls, ["d1"], saved), calls, "batch reload");
    assert.deepEqual(
      saved.map((v) => v.id),
      ["V1", "V2"],
    );
    assert.equal(r2.journal.versionId, "V2");
    assert.ok(
      saved.every((v) => v.title.startsWith("Before write: batch reload #")),
      saved.map((v) => v.title).join(" | "),
    );
    assert.notEqual(saved[0]?.title, saved[1]?.title);
    // The REST version list has both versions; each title names exactly one.
    const list = { versions: saved.map((v) => ({ id: v.id, created_at: "", label: v.title, description: "" })) };
    for (const v of saved) {
      const hit = await versionByLabel(KEY, v.title, "token", () => Promise.resolve(list));
      assert.equal(hit.reason, undefined);
      assert.equal(hit.version?.id, v.id);
    }
  });
});

test("a gate version saved during another edit stops the confirm before the click", async () => {
  const { saveWithVariables } = await import("../src/version-vars.ts");
  const { versionThenConfirm } = await import("../src/versioning.ts");
  const tab = { key: KEY, info: { fileName: "example scratch (bot)" } } as unknown as Tab;
  const docs = ["d1", "d2"];
  const clicks: string[] = [];
  await withJournal("gate-digest-changed", () =>
    assert.rejects(
      versionThenConfirm(
        (title) =>
          saveWithVariables(
            tab,
            KEY,
            () => Promise.resolve("gate-version"),
            () => Promise.resolve("vars"),
            {
              title,
              withDocument: true,
              requireDocument: true,
              readIds: () => Promise.resolve("ids"),
              readDocument: () => Promise.resolve(docs.shift() ?? "d2"),
            },
          ),
        "version.restore",
        "gate ",
        () => (clicks.push("click"), Promise.resolve("done")),
      ),
      (e: { code?: string; details?: { versionId?: unknown } }) =>
        e.code === "VERSION_FAILED" && e.details?.versionId === "gate-version",
    ),
  );
  assert.deepEqual(clicks, []);
});

test("without a token, a failed digest read before the save saves no version and does not write", async () => {
  await withJournal("digest-fail-before", async () => {
    const calls: string[] = [];
    await assert.rejects(
      write(fakeTab(calls, ["FAIL", "d1"]), calls, "batch fail"),
      (e: { code?: string; message?: string; details?: { mayHaveApplied?: unknown } }) =>
        e.code === "VERSION_FAILED" &&
        /digest read of the file failed/.test(e.message ?? "") &&
        /REST token/.test(e.message ?? "") &&
        e.details?.mayHaveApplied === false,
    );
    assert.deepEqual(calls, [], "no version and no write");
  });
});

test("without a token, a failed digest read after the save refuses the write and names the version", async () => {
  await withJournal("digest-fail-after", async () => {
    const calls: string[] = [];
    const tab = fakeTab(calls, ["d1", "FAIL", "d1"]);
    await assert.rejects(
      write(tab, calls, "batch fail after"),
      (e: { code?: string; message?: string; details?: { versionId?: unknown } }) =>
        e.code === "VERSION_FAILED" && e.details?.versionId === "V1" && /new plan/.test(e.message ?? ""),
    );
    assert.deepEqual(calls, ["saveVersion"]);
    // The next call does not reuse V1.
    const r = await write(tab, calls, "batch fail after");
    assert.equal(r.journal.versionId, "V2");
  });
});

test("without a token, a changed or unreadable digest of the variables with ids refuses the write", async () => {
  const { saveWithVariables } = await import("../src/version-vars.ts");
  const tab = { key: KEY, info: { fileName: "example scratch (bot)" } } as unknown as Tab;
  for (const ids of [
    ["i1", "i2"],
    ["i1", "FAIL"],
  ]) {
    const seq = [...ids];
    await withJournal(`variable-ids-${ids[1]}`, () =>
      assert.rejects(
        saveWithVariables(
          tab,
          KEY,
          () => Promise.resolve("V1"),
          () => Promise.resolve("vars"),
          {
            title: "Before write: x #abcdef",
            withDocument: true,
            requireDocument: true,
            readIds: () => {
              const v = seq.shift() ?? "i1";
              return v === "FAIL" ? Promise.reject(new Error("read failed")) : Promise.resolve(v);
            },
            readDocument: () => Promise.resolve("d1"),
          },
        ),
        (e: { code?: string; details?: { versionId?: unknown } }) =>
          e.code === "VERSION_FAILED" && e.details?.versionId === "V1",
        ids.join(","),
      ),
    );
  }
});

test("the journal time of a version is the time of its save, not of the digest reads after it", async () => {
  const { saveWithVariables, journaledByTitle } = await import("../src/version-vars.ts");
  const tab = { key: KEY, info: { fileName: "example scratch (bot)" } } as unknown as Tab;
  let savedAt = 0;
  let reads = 0;
  await withJournal("version-time", async (dir) => {
    await saveWithVariables(
      tab,
      KEY,
      () => ((savedAt = Date.now()), Promise.resolve("V1")),
      () => Promise.resolve("vars"),
      {
        title: "Before write: t #abcdef",
        withDocument: true,
        requireDocument: true,
        readIds: () => Promise.resolve("ids"),
        // The document read after the save takes 300 ms (a large file takes minutes).
        readDocument: () =>
          ++reads === 2 ? new Promise((r) => setTimeout(() => r("d1"), 300)) : Promise.resolve("d1"),
      },
    );
    const [v] = journaledByTitle(KEY, "Before write: t #abcdef", dir);
    assert.ok(v?.time !== undefined);
    const t = Date.parse(v.time);
    assert.ok(t >= savedAt && t - savedAt < 200, `journal time ${v.time} is ${t - savedAt} ms after the save`);
  });
});

test("a failed digest read before a gate version says that the confirm needs a new plan", async () => {
  const { saveWithVariables } = await import("../src/version-vars.ts");
  const tab = { key: KEY, info: { fileName: "example scratch (bot)" } } as unknown as Tab;
  await assert.rejects(
    saveWithVariables(
      tab,
      KEY,
      () => Promise.resolve("gate-version"),
      () => Promise.resolve("vars"),
      {
        title: "Before version.restore: g #abcdef",
        withDocument: true,
        requireDocument: true,
        readIds: () => Promise.resolve("ids"),
        readDocument: () => Promise.reject(new Error("read failed")),
      },
    ),
    (e: { code?: string; message?: string }) => e.code === "VERSION_FAILED" && /new plan/.test(e.message ?? ""),
  );
});

test("restMode token without a token refuses the write before the version save", async () => {
  const old = process.env["FIGMA_HEADLESS_CLI_REST_MODE"];
  process.env["FIGMA_HEADLESS_CLI_REST_MODE"] = "token";
  const { reloadConfig } = await import("../src/config.ts");
  reloadConfig();
  try {
    await withJournal("token-mode", async () => {
      const calls: string[] = [];
      await assert.rejects(
        write(fakeTab(calls, ["d1"]), calls, "batch token mode"),
        (e: { code?: string; message?: string; details?: { mayHaveApplied?: unknown } }) =>
          e.code === "VERSION_FAILED" &&
          /FIGMA_ACCESS_TOKEN/.test(`${e.message ?? ""} ${JSON.stringify(e.details)}`) &&
          e.details?.mayHaveApplied === false,
      );
      assert.deepEqual(calls, [], "no version and no write");
    });
  } finally {
    if (old === undefined) delete process.env["FIGMA_HEADLESS_CLI_REST_MODE"];
    else process.env["FIGMA_HEADLESS_CLI_REST_MODE"] = old;
    reloadConfig();
  }
});

test("any failed gate version says that the confirm needs a new plan", async () => {
  const { versionThenConfirm } = await import("../src/versioning.ts");
  const clicks: string[] = [];
  await assert.rejects(
    versionThenConfirm(
      () => Promise.resolve(null),
      "version.restore",
      "gate null",
      () => (clicks.push("click"), Promise.resolve("done")),
    ),
    (e: { code?: string; message?: string }) => e.code === "VERSION_FAILED" && /new plan/.test(e.message ?? ""),
  );
  assert.deepEqual(clicks, []);
});

// The CLI stopped waiting (its timeout) while the daemon went on and
// saved the requested version later; a retry made a second version. No version is saved after the client of the
// request closed its connection.
test("no version save after the client of the request is gone", async () => {
  const { withRequest } = await import("../src/caller.ts");
  const { ensureBatchVersion } = await import("../src/versioning.ts");
  const saves: string[] = [];
  const save = (t: string) => (saves.push(t), Promise.resolve("V1"));
  await assert.rejects(
    withRequest({ gone: true }, () => ensureBatchVersion({}, "batch gone", save)),
    (e: { code?: string; message?: string }) => e.code === "VERSION_FAILED" && /stopped waiting/.test(e.message ?? ""),
  );
  assert.deepEqual(saves, []);
  const ok = await withRequest({ gone: false }, () => ensureBatchVersion({}, "batch here", save));
  assert.equal(ok.versionId, "V1");
});

// The check ran before the digest reads, which can take minutes; the client closed during them
// and the version was saved anyway. The check runs again just before the save (all version saves go through
// saveWithVariables, also the explicit version.save).
test("the client that leaves during the digest reads gets no version", async () => {
  const { withRequest } = await import("../src/caller.ts");
  const { saveWithVariables } = await import("../src/version-vars.ts");
  const tab = { key: KEY, info: { fileName: "example scratch (bot)" } } as unknown as Tab;
  const state = { gone: false };
  const saves: string[] = [];
  await withJournal("second-batch", () =>
    assert.rejects(
      withRequest(state, () =>
        saveWithVariables(
          tab,
          KEY,
          () => (saves.push("save"), Promise.resolve("V1")),
          () => Promise.resolve("vars"),
          {
            title: "t",
            withDocument: true,
            requireDocument: true,
            readIds: () => Promise.resolve("ids"),
            // The slow document read: the client leaves meanwhile.
            readDocument: () => ((state.gone = true), Promise.resolve("d1")),
          },
        ),
      ),
      { code: "VERSION_FAILED" },
    ),
  );
  assert.deepEqual(saves, []);
});

// The new reader dropped every journal line of format 2, also of files without same-name
// collections, variables or styles, where formats 2 and 3 give the same digest (uniqueNames keeps the names then). A
// line of format 2 counts; for a file with same-name items its digest differs and the restore is not verified.
test("a document digest of format 2 still counts", async () => {
  const { journaledByTitle } = await import("../src/version-vars.ts");
  await withJournal("formatted-batch", async (dir) => {
    fs.mkdirSync(dir, { recursive: true });
    const line = {
      time: new Date().toISOString(),
      fileKey: KEY,
      command: "version.variables",
      versionId: "V9",
      versionTitle: "Baseline",
      variablesDigest: "vars",
      documentDigest: "doc2",
      documentDigestFormat: 2,
      result: "variables vars",
      durationMs: 0,
    };
    fs.writeFileSync(path.join(dir, `${line.time.slice(0, 10)}.jsonl`), `${JSON.stringify(line)}\n`);
    const [v] = journaledByTitle(KEY, "Baseline", dir);
    assert.equal(v?.documentDigest, "doc2");
  });
});
