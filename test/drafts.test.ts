import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { pickNewFileTab } from "../src/drafts.ts";

const tab = (u: string) => ({ url: () => u });

test("new file tab: only this page or its own popup, never another daemon tab", () => {
  const listing = tab("https://www.figma.com/files/1000000000000000001/folder/111222333");
  assert.equal(pickNewFileTab(listing, undefined), undefined);
  const popup = tab("https://www.figma.com/design/NewKey00000000000000A/Untitled");
  assert.equal(pickNewFileTab(listing, popup), popup);
  const sameTab = tab("https://www.figma.com/design/NewKey00000000000000B/Untitled");
  assert.equal(pickNewFileTab(sameTab, undefined), sameTab);
});

test("rename target: Untitled or the target name, in Drafts or the test folder", async () => {
  const { assertRenameTarget } = await import("../src/drafts.ts");
  assert.doesNotThrow(() =>
    assertRenameTarget("Untitled", "example test x (bot)", { kind: "project", id: "47000001" }),
  );
  assert.doesNotThrow(() =>
    assertRenameTarget("example test x (bot)", "example test x (bot)", { kind: "project", id: "111222333" }),
  );
  assert.throws(() => assertRenameTarget("Test file A", "example test x (bot)", { kind: "project", id: "47000001" }), {
    code: "UI_CHANGED",
  });
  assert.throws(() => assertRenameTarget("Untitled", "example test x (bot)", { kind: "project", id: "222333444" }), {
    code: "UI_CHANGED",
  });
  assert.throws(() => assertRenameTarget("Untitled", "example test x (bot)", { kind: "unknown" }), {
    code: "UI_CHANGED",
  });
});

test("file create names: scratch in Drafts, 'example test … (bot)' in the test folder, nothing else", async () => {
  const { TEST_FILE_NAME_RE, CREATE_NAME_ALLOW } = await import("../src/drafts.ts");
  assert.deepEqual([...CREATE_NAME_ALLOW], ["example scratch (bot)"]);
  assert.ok(TEST_FILE_NAME_RE !== undefined);
  for (const ok of ["example test library (bot)", "example test parity board (bot)"])
    assert.ok(TEST_FILE_NAME_RE.test(ok), ok);
  for (const bad of [
    "example test (bot)",
    "Example test x (bot)",
    "example test x (bot) copy",
    "kit (bot)",
    "example test x",
  ])
    assert.ok(!TEST_FILE_NAME_RE.test(bad), bad);
});

test("file button name: any kind suffix, exact name (published library seen 2026-12-03)", async () => {
  const { fileButtonName } = await import("../src/drafts.ts");
  const re = fileButtonName("example test library (bot)");
  assert.ok(re.test("example test library (bot), Published file"));
  assert.ok(re.test("example test library (bot), Design file"));
  assert.ok(!re.test("example test duplicate library (bot), Design file"));
  assert.ok(!re.test("example test library (bot) 2, Design file"));
});

// File create went on (open, rename, pending record removed) after the
// creation tab did not close and the daemon began to stop. A failed close ends the command with BUSY; the file key is in
// the details and the pending record stays for a retry.
test("a creation tab that does not close stops file create with BUSY and the file key", async () => {
  const { closeCreationTab } = await import("../src/drafts.ts");
  const tabsMod = await import("../src/tabs.ts");
  tabsMod.resetFailStopForTest();
  const page = { close: () => Promise.resolve(), isClosed: () => false };
  const hung = { close: () => new Promise<void>(() => undefined), isClosed: () => false };
  await assert.doesNotReject(closeCreationTab(page as never, page as never, "NewKey00000000000000A"));
  await assert.rejects(
    closeCreationTab(hung as never, page as never, "NewKey00000000000000A"),
    (e: { code?: string; details?: { fileKey?: string; failStop?: string } }) =>
      e.code === "BUSY" && e.details?.fileKey === "NewKey00000000000000A" && e.details.failStop !== undefined,
  );
  tabsMod.resetFailStopForTest();
});

// a second file.create that waited in its queue while the daemon began to stop wrote its intent
// line and opened a page, then gave INTERNAL with mayHaveApplied. It gets BUSY before the journal and the page.
test("file.create after a fail-stop is BUSY before the journal and any page", async () => {
  const { UI_OPS } = await import("../src/ui-ops.ts");
  const { KeyedQueue } = await import("../src/tabs.ts");
  const tabsMod = await import("../src/tabs.ts");
  const op = UI_OPS.find((o) => o.id === "file.create");
  assert.ok(op);
  let pages = 0;
  const ctx = {
    tabs: { queue: new KeyedQueue() },
    context: { newPage: () => (pages++, Promise.reject(new Error("no page"))) },
  };
  tabsMod.resetFailStopForTest();
  tabsMod.failStop("test: a tab did not close");
  try {
    await assert.rejects(
      op.run(ctx as never, { write: true, label: "create test", name: "figma-cli test create" }),
      (e: { code?: string; details?: { mayHaveApplied?: unknown; opId?: unknown } }) =>
        e.code === "BUSY" && e.details?.opId === undefined,
    );
    assert.equal(pages, 0);
  } finally {
    tabsMod.resetFailStopForTest();
  }
});

// File create typed the new name and pressed Enter after a fail-stop
// (only clicks were checked). The name entry is one step that checks the fail-stop before the fill and before Enter.
test("the file name entry types nothing after a fail-stop", async () => {
  const { typeFileName } = await import("../src/drafts.ts");
  const tabsMod = await import("../src/tabs.ts");
  const done: string[] = [];
  const box = {
    fill: (t: string) => (done.push(`fill ${t}`), Promise.resolve()),
    press: (k: string) => (done.push(`press ${k}`), Promise.resolve()),
  };
  tabsMod.resetFailStopForTest();
  await typeFileName(box, "figma-cli test");
  assert.deepEqual(done, ["fill figma-cli test", "press Enter"]);
  done.length = 0;
  tabsMod.failStop("test: a tab did not close");
  try {
    await assert.rejects(typeFileName(box, "figma-cli test"), { code: "BUSY" });
    assert.deepEqual(done, []);
  } finally {
    tabsMod.resetFailStopForTest();
  }
});
