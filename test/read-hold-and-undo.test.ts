// A read without the hold (named reads) must never call figma.triggerUndo, even when CDP
// counts multiplayer frames (engine frames). Else it undoes the last write of the session.
import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { FrameCounter } from "../src/editgate.ts";
import { evalInTab, type Tab } from "../src/tabs.ts";

function fakeTab(framesDuringScript: number, opts: { framesAtHold?: number; url?: string; undoPoint?: boolean } = {}) {
  const calls: string[] = [];
  const frames = new FrameCounter();
  const page = {
    evaluate: (expr: string) => {
      if (expr.includes("triggerUndo")) calls.push("triggerUndo");
      else if (expr.includes("commitUndo")) {
        calls.push("commitUndo+hold");
        frames.multiplayer += opts.framesAtHold ?? 0; // an engine frame sent just before the hold, reported late
        return Promise.resolve({ undo: opts.undoPoint ?? true, hold: true });
      } else if (expr.includes("__figmaCliGate.end()")) {
        calls.push("end");
        return Promise.resolve({ heldMultiplayer: 0, held: 0, dropped: 0 });
      } else if (expr.includes("loadAllPagesAsync()") && !expr.includes("ORIGIN_REJECTED")) {
        calls.push("load pages");
        return Promise.resolve(true);
      } else if (expr.includes("ORIGIN_REJECTED")) {
        calls.push("script");
        frames.multiplayer += framesDuringScript; // Figma's engine sends node-change frames during the read
        return Promise.resolve({ fileKey: "K", evalMs: 1, result: 7 });
      }
      return Promise.resolve(true);
    },
    waitForTimeout: () => Promise.resolve(),
    close: () => {
      calls.push("close");
      return Promise.resolve();
    },
    isClosed: () => false,
    url: () => opts.url ?? "https://www.figma.com/design/ScratchKey00000000000A/x",
  };
  const tab = { key: "K", page, frames, info: { fileName: "f" } } as unknown as Tab;
  return { tab, calls };
}

test("named read (hold false) with engine frames: no triggerUndo, no close, result returned", async () => {
  const { tab, calls } = fakeTab(3);
  const out = await evalInTab(tab, { code: "return 7;", cls: "read", hold: false });
  assert.equal(out.result, 7);
  assert.ok(!calls.includes("triggerUndo"), `calls: ${calls.join(",")}`);
  assert.ok(!calls.includes("close"));
  assert.ok(!calls.includes("commitUndo+hold"));
});

// A leak is never undone automatically (the hold would have to end, and a late
// background frame could go out with the undo). The undo point is still set before the script; the tab closes.
test("held read with a leak: undo point before the script, no triggerUndo, tab closed", async () => {
  const { tab, calls } = fakeTab(1);
  await assert.rejects(evalInTab(tab, { code: "return 7;", cls: "read" }), { code: "READ_VIOLATION" });
  assert.ok(calls.indexOf("commitUndo+hold") >= 0 && calls.indexOf("commitUndo+hold") < calls.indexOf("script"));
  assert.ok(!calls.includes("triggerUndo"), `calls: ${calls.join(",")}`);
  assert.ok(calls.indexOf("close") > calls.indexOf("script"));
});

test("a frame reported at hold time is not a leak (counter starts after hold + drain)", async () => {
  const { tab, calls } = fakeTab(0, { framesAtHold: 1 });
  const out = await evalInTab(tab, { code: "return 7;", cls: "read" });
  assert.equal(out.result, 7);
  assert.ok(!calls.includes("triggerUndo"));
});

test("a real leak on a deny-listed file is reported, never undone", async () => {
  const { tab, calls } = fakeTab(1, { url: "https://www.figma.com/design/WorkKitAAAAAAAAAAAAAAA/Kit" }); // gitleaks:allow
  await assert.rejects(
    evalInTab(tab, { code: "return 7;", cls: "read" }),
    (e: { code?: string; details?: { undoTriggered?: boolean } }) =>
      e.code === "READ_VIOLATION" && e.details?.undoTriggered === false,
  );
  assert.ok(!calls.includes("triggerUndo"));
});

test("a leak never calls triggerUndo, with or without an undo point", async () => {
  for (const undoPoint of [false, true]) {
    const { tab, calls } = fakeTab(1, { undoPoint });
    await assert.rejects(
      evalInTab(tab, { code: "return 7;", cls: "read" }),
      (e: { code?: string; details?: { undoTriggered?: boolean; undoPoint?: boolean } }) =>
        e.code === "READ_VIOLATION" && e.details?.undoTriggered === false && e.details.undoPoint === undoPoint,
    );
    assert.ok(!calls.includes("triggerUndo"));
    assert.ok(calls.includes("close"));
  }
});

// a tab whose open ended before the pages
// loaded made a held read load them under the hold (src/editgate.ts "Load first"): SCRIPT_ERROR. A held read loads the
// pages first, without the hold.
test("held read: the pages load before the hold", async () => {
  const { tab, calls } = fakeTab(0);
  const out = await evalInTab(tab, { code: "return 7;", cls: "read" });
  assert.equal(out.result, 7);
  assert.ok(calls.includes("load pages"), `calls: ${calls.join(",")}`);
  assert.ok(calls.indexOf("load pages") < calls.indexOf("commitUndo+hold"), `calls: ${calls.join(",")}`);
});

// when the Plugin API was not ready for the page load, the read went
// on to the hold, and the script loaded the pages under it. The read now stops before the hold.
test("held read: no Plugin API for the page load stops the read before the hold", async () => {
  const { tab, calls } = fakeTab(0);
  const page = (tab as unknown as { page: { evaluate: (e: string) => Promise<unknown> } }).page;
  const orig = page.evaluate;
  page.evaluate = (e: string) =>
    e.includes("loadAllPagesAsync()") && !e.includes("ORIGIN_REJECTED")
      ? Promise.reject(new Error("PLUGIN_API_NOT_READY"))
      : orig(e);
  await assert.rejects(evalInTab(tab, { code: "return 7;", cls: "read" }), { code: "PLUGIN_API_UNAVAILABLE" });
  assert.ok(!calls.includes("commitUndo+hold"), `calls: ${calls.join(",")}`);
});
