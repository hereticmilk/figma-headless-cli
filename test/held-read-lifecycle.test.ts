// Background work of a held read script (a timer, a pending promise) after the quiet window must not write.
// Keeping the tab until the next call lets a late timer send after the
// settle; the design changed: the tab of a held read closes with the hold and the REST guard still on.
// After a script timeout, no further evaluate in the hung page; the tab only closes.
import "./isolate.ts";
import { testRoot } from "../src/paths.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { FrameCounter } from "../src/editgate.ts";
import { evalInTab, HELD_CLOSE_MS, type Tab } from "../src/tabs.ts";
import { digestAnswer } from "./digest-fake.ts";

function fakeTab(opts: { hang?: boolean; holdFails?: boolean } = {}) {
  const calls: string[] = [];
  const state = { heldAtEnd: 0 };
  const frames = new FrameCounter();
  const rest = { active: false, blocked: [] as string[] };
  const page = {
    evaluate: (expr: string) => {
      if (expr.includes("ORIGIN_REJECTED")) {
        calls.push("script");
        if (opts.hang === true) return new Promise(() => undefined);
        return Promise.resolve({ fileKey: "K", evalMs: 1, result: 7 });
      }
      if (expr.includes("commitUndo")) {
        calls.push("commitUndo+hold");
        return Promise.resolve(
          opts.holdFails === true ? Promise.reject(new Error("hold failed")) : { undo: true, hold: true },
        );
      }
      if (expr.includes("__figmaCliGate.count()")) {
        calls.push(`count(rest=${String(rest.active)})`);
        return Promise.resolve({ heldMultiplayer: state.heldAtEnd, held: state.heldAtEnd, dropped: 0 });
      }
      if (expr.includes("__figmaCliGate.end()")) {
        calls.push("end");
        const h = state.heldAtEnd;
        state.heldAtEnd = 0;
        return Promise.resolve({ heldMultiplayer: h, held: h, dropped: h });
      }
      if (expr.includes("__figmaCliGate.hold()")) calls.push("hold");
      else if (expr.includes("__figmaCliGate.drop()")) calls.push("drop");
      else if (expr.includes("triggerUndo")) calls.push("triggerUndo");
      else calls.push("other");
      return Promise.resolve(true);
    },
    waitForTimeout: () => Promise.resolve(),
    close: () => {
      calls.push(`close(rest=${String(rest.active)})`);
      return Promise.resolve();
    },
    isClosed: () => calls.some((c) => c.startsWith("close")),
    url: () => "https://www.figma.com/design/ScratchKey00000000000A/x",
  };
  const tab = { key: "K", page, frames, rest, info: { fileName: "f" } } as unknown as Tab;
  return { tab, calls, state, rest };
}

test("a held read: frames counted, never released; the tab closes with the hold and the REST guard on", async () => {
  const { tab, calls } = fakeTab();
  const out = await evalInTab(tab, { code: "return 7;", cls: "read" });
  assert.equal(out.result, 7);
  assert.ok(calls.includes("count(rest=true)"), `calls: ${calls.join(",")}`);
  assert.ok(!calls.includes("end"), "end() releases held frames");
  assert.equal(calls.at(-1), "close(rest=true)", `calls: ${calls.join(",")}`);
});

test("a held frame at the count gives READ_VIOLATION; nothing is released", async () => {
  const { tab, calls, state } = fakeTab();
  state.heldAtEnd = 1;
  await assert.rejects(evalInTab(tab, { code: "return 7;", cls: "read" }), { code: "READ_VIOLATION" });
  assert.ok(!calls.includes("end"));
  assert.ok(calls.some((c) => c.startsWith("close")));
});

test("a named read (hold false) keeps its tab and does not count", async () => {
  const { tab, calls, rest } = fakeTab();
  await evalInTab(tab, { code: "return 7;", cls: "read", hold: false });
  assert.ok(!calls.some((c) => c.startsWith("count") || c.startsWith("close")), `calls: ${calls.join(",")}`);
  assert.equal(rest.active, false);
});

test("timeout: no evaluate in the hung page after the script, the tab closes", async () => {
  const { tab, calls } = fakeTab({ hang: true });
  await assert.rejects(evalInTab(tab, { code: "while(true){}", cls: "read", timeoutSec: 0.05 }), {
    code: "SCRIPT_ERROR",
  });
  const after = calls.slice(calls.indexOf("script") + 1);
  assert.equal(after.length, 1, `calls: ${calls.join(",")}`);
  assert.ok(after[0]?.startsWith("close"), `calls: ${calls.join(",")}`);
});

// A warm sidebar can be stale after a move of the file. The proof for gates and for the first write of a batch
// comes from a new tab; the working tab is not navigated.
function sidebarPage(hrefs: string[], log: string[], name: string) {
  const page = {
    getByRole: (role: string) => {
      if (role === "button")
        return { first: () => ({ count: () => Promise.resolve(0), click: () => Promise.resolve() }) };
      return {
        first: () => ({
          count: () => Promise.resolve(1),
          getByRole: () => ({ evaluateAll: () => Promise.resolve(hrefs) }),
          innerText: () => Promise.resolve(""),
        }),
      };
    },
    locator: () => ({
      getByRole: () => ({ evaluateAll: () => Promise.resolve([]) }),
      innerText: () => Promise.resolve(""),
    }),
    waitForTimeout: () => Promise.resolve(),
    url: () => "https://www.figma.com/design/ScratchKey00000000000A/x",
    goto: () => (log.push(`${name}.goto`), Promise.resolve()),
    title: () => Promise.resolve("x – Figma"),
    close: () => (log.push(`${name}.close`), Promise.resolve()),
    evaluate: () =>
      Promise.resolve({ title: "x – Figma", canvas: true, loginWall: false, uiLoaded: true, apiReady: true }),
  };
  return page;
}

test("the fresh proof reads a new tab, not the stale warm sidebar", async () => {
  // gotoFigma takes a rate-guard slot: a test tool home, no wait (not the guard of the owner's profile).
  const fsm = await import("node:fs");
  const pathm = await import("node:path");
  const home = pathm.join(testRoot(), `fresh-location-${process.pid}`);
  const oldHome = process.env["FIGMA_HEADLESS_CLI_HOME"];
  const oldMin = process.env["FIGMA_HEADLESS_CLI_NAV_MIN_MS"];
  process.env["FIGMA_HEADLESS_CLI_HOME"] = home;
  process.env["FIGMA_HEADLESS_CLI_NAV_MIN_MS"] = "0";
  process.env["FIGMA_HEADLESS_CLI_NAV_GLOBAL_MIN_MS"] = "0";
  test.after(() => {
    if (oldHome === undefined) delete process.env["FIGMA_HEADLESS_CLI_HOME"];
    else process.env["FIGMA_HEADLESS_CLI_HOME"] = oldHome;
    if (oldMin === undefined) delete process.env["FIGMA_HEADLESS_CLI_NAV_MIN_MS"];
    else process.env["FIGMA_HEADLESS_CLI_NAV_MIN_MS"] = oldMin;
    fsm.rmSync(home, { recursive: true, force: true });
  });
  const { freshLocation } = await import("../src/location.ts");
  const log: string[] = [];
  const FOLDER = "https://www.figma.com/files/1000000000000000001/project/111222333";
  const OTHER = "https://www.figma.com/files/1000000000000000001/project/111111111";
  const fresh = sidebarPage([OTHER], log, "fresh");
  const warm = { ...sidebarPage([FOLDER], log, "warm"), context: () => ({ newPage: () => Promise.resolve(fresh) }) };
  assert.deepEqual(await freshLocation({ page: warm as never }), { kind: "project", id: "111111111" });
  assert.deepEqual(log, ["fresh.goto", "fresh.close"]);
});

// An error during the change must not look like a clean failure. It carries the opId of the journal and
// mayHaveApplied (true unless the code proves that the change did not start).
test("an error inside the change carries opId and mayHaveApplied", async () => {
  const { journaled } = await import("../src/policy.ts");
  const { CliFailure } = await import("../src/errors.ts");
  const base = { fileKey: "K", fileName: "n", command: "c", label: "l" };
  const lines: { step?: string; opId?: string; result?: string }[] = [];
  const append = (e: { step?: string; opId?: string; result?: string }) => (lines.push(e), "f");
  await assert.rejects(
    journaled(base, "write", () => Promise.reject(new CliFailure("SCRIPT_ERROR", "boom after 3 of 9 nodes")), append),
    (e: { code?: string; details?: { opId?: string; mayHaveApplied?: boolean } }) =>
      e.code === "SCRIPT_ERROR" && e.details?.mayHaveApplied === true && e.details.opId === lines[0]?.opId,
  );
  assert.match(lines[1]?.result ?? "", /may have applied/);
  await assert.rejects(
    journaled(base, "confirm", () => Promise.reject(new CliFailure("VERSION_FAILED", "no version")), append),
    (e: { details?: { mayHaveApplied?: boolean; opId?: string } }) =>
      e.details?.mayHaveApplied === false && typeof e.details.opId === "string",
  );
  await assert.rejects(
    journaled(base, "write", () => Promise.reject(new Error("socket closed")), append),
    (e: { code?: string; details?: { mayHaveApplied?: boolean } }) =>
      e.code === "INTERNAL" && e.details?.mayHaveApplied === true,
  );
});

// Two names with the same slug must not share one recovery record of file create.
test("recovery records: one per exact name, a record of another name or type is ignored", async () => {
  const fsm = await import("node:fs");
  const pathm = await import("node:path");
  const home = pathm.join(testRoot(), `recovery-records-${process.pid}`);
  const old = process.env["FIGMA_HEADLESS_CLI_HOME"];
  process.env["FIGMA_HEADLESS_CLI_HOME"] = home;
  try {
    const { pendingFile, readPending } = await import("../src/drafts.ts");
    const a = "example test token audit (bot)";
    const b = "example test token-audit (bot)";
    assert.notEqual(pendingFile(a), pendingFile(b));
    fsm.mkdirSync(home, { recursive: true });
    fsm.writeFileSync(pendingFile(a), JSON.stringify({ fileKey: "K1", name: a, type: "design" }));
    assert.deepEqual(readPending(a, "design"), { fileKey: "K1" });
    assert.equal(readPending(a, "figjam"), undefined);
    assert.equal(readPending(b, "design"), undefined);
    fsm.writeFileSync(pendingFile(b), JSON.stringify({ fileKey: "K2" })); // old format without name and type
    assert.equal(readPending(b, "design"), undefined);
  } finally {
    if (old === undefined) delete process.env["FIGMA_HEADLESS_CLI_HOME"];
    else process.env["FIGMA_HEADLESS_CLI_HOME"] = old;
    fsm.rmSync(home, { recursive: true, force: true });
  }
});

// BUSY of the rate guard in the middle of a change does not prove "not applied"; a step can
// also mark mayHaveApplied itself.
test("BUSY inside a change and a step mark give mayHaveApplied true", async () => {
  const { journaled } = await import("../src/policy.ts");
  const { CliFailure } = await import("../src/errors.ts");
  const base = { fileKey: "K", fileName: "n", command: "c", label: "l" };
  const append = () => "f";
  await assert.rejects(
    journaled(base, "write", () => Promise.reject(new CliFailure("BUSY", "slot in 418 s")), append),
    (e: { details?: { mayHaveApplied?: boolean } }) => e.details?.mayHaveApplied === true,
  );
  await assert.rejects(
    journaled(
      base,
      "write",
      () => Promise.reject(new CliFailure("USAGE", "after the click", { mayHaveApplied: true, fileKey: "NEW" })),
      append,
    ),
    (e: { details?: { mayHaveApplied?: boolean; fileKey?: string } }) =>
      e.details?.mayHaveApplied === true && e.details.fileKey === "NEW",
  );
});

// Destructive gates need the owner's words with the code.
test("Destructive gates: confirm without --owner-word -> CONFIRM_REQUIRED; with words -> kept", async () => {
  const { assertOwnerWord } = await import("../src/ui-ops.ts");
  const g = { action: "library.unpublish", destructive: true as const };
  assert.throws(() => assertOwnerWord(g, {}), { code: "CONFIRM_REQUIRED" });
  assert.throws(() => assertOwnerWord(g, { ownerWord: " " }), { code: "CONFIRM_REQUIRED" });
  assert.equal(assertOwnerWord(g, { ownerWord: " да, снимай публикацию " }), "да, снимай публикацию");
  assert.equal(assertOwnerWord({ action: "version.restore" }, {}), undefined);
});

// Seen live 2026-12-03: session status listed the tab that a held raw read had closed.
test("Tabs.list shows open tabs only", async () => {
  const { Tabs } = await import("../src/tabs.ts");
  const t = new Tabs({} as never);
  const map = (t as unknown as { tabs: Map<string, unknown> }).tabs;
  map.set("A", { key: "A", page: { isClosed: () => false } });
  map.set("B", { key: "B", page: { isClosed: () => true } });
  assert.deepEqual(
    t.list().map((x) => x.key),
    ["A"],
  );
});

// file reload keeps the warm tab when the new tab can not open.
test("reload keeps the warm tab when the new tab fails to open", async () => {
  const { Tabs } = await import("../src/tabs.ts");
  const fsm = await import("node:fs");
  const pathm = await import("node:path");
  const home = pathm.join(testRoot(), `reload-${process.pid}`);
  const old = process.env["FIGMA_HEADLESS_CLI_HOME"];
  process.env["FIGMA_HEADLESS_CLI_HOME"] = home;
  let closed = false;
  try {
    // The pre-check passes (no block); the new tab is created and its navigation fails with BUSY (a slot that another
    // profile took in between). The warm tab must stay and serve the next read.
    let newPages = 0;
    const failing = {
      on: () => undefined,
      route: () => Promise.resolve(),
      goto: () => Promise.reject(new Error("unused")),
      close: () => Promise.resolve(),
      isClosed: () => false,
    };
    const t = new Tabs({ newPage: () => (newPages++, Promise.resolve(failing)) } as never);
    const map = (t as unknown as { tabs: Map<string, unknown> }).tabs;
    const warm = {
      key: "ScratchKey00000000000A",
      page: { isClosed: () => closed, close: () => ((closed = true), Promise.resolve()) },
      info: { fileName: "f" },
    };
    map.set("ScratchKey00000000000A", warm);
    const { navGuard } = await import("../src/browser.ts");
    const g = navGuard() as unknown as { acquire: () => Promise<number> };
    const orig = g.acquire.bind(g);
    g.acquire = () => Promise.reject(Object.assign(new Error("slot taken"), { code: "BUSY" }));
    try {
      await assert.rejects(
        t.run("https://www.figma.com/design/ScratchKey00000000000A/x", 5, () => Promise.resolve(1), { reload: true }),
        { code: "BUSY" },
      );
    } finally {
      g.acquire = orig;
    }
    assert.equal(newPages, 1, "the new tab was created");
    assert.equal(closed, false, "the warm tab stays open");
    const next = await t.run("https://www.figma.com/design/ScratchKey00000000000A/x", 5, (tab) => Promise.resolve(tab));
    assert.equal(next.value, warm, "the next read uses the warm tab");
    assert.equal(next.warm, true);
  } finally {
    if (old === undefined) delete process.env["FIGMA_HEADLESS_CLI_HOME"];
    else process.env["FIGMA_HEADLESS_CLI_HOME"] = old;
    fsm.rmSync(home, { recursive: true, force: true });
  }
});

// The script must not run when the hold can not be confirmed.
test("held read: hold not confirmed -> no script, tab closed, READ_VIOLATION", async () => {
  const { tab, calls } = fakeTab({ holdFails: true });
  await assert.rejects(
    evalInTab(tab, { code: "return 7;", cls: "read" }),
    (e: { code?: string; details?: { holdConfirmed?: boolean } }) =>
      e.code === "READ_VIOLATION" && e.details?.holdConfirmed === false,
  );
  assert.ok(!calls.includes("script"), `calls: ${calls.join(",")}`);
  assert.ok(calls.some((c) => c.startsWith("close")));
});

// the owner's word is a traceable record, not an authentication. Accident guard:
// empty text and a clear negation or "not yet" refuse; the full meaning is not parsed.
test("owner words: empty text and a negation or 'not yet' are refused", async () => {
  const { assertOwnerWord } = await import("../src/ui-ops.ts");
  const g = { action: "branch.merge", destructive: true as const };
  for (const w of [
    "",
    "нет, оставь опубликованной",
    "no, keep it",
    "не надо",
    "Да, план верный. Слияние пока не запускай.",
    "wait",
    "not yet",
    "стоп",
  ])
    assert.throws(() => assertOwnerWord(g, { ownerWord: w }), { code: "CONFIRM_REQUIRED" }, w);
  for (const w of ["да, снимай публикацию", "ok", "подтверждаю", "сливай"])
    assert.equal(assertOwnerWord(g, { ownerWord: w }), w);
});

// --out never replaces an existing file.
test("screenshot --out: an existing file is refused, a new path passes", async () => {
  const fsm = await import("node:fs");
  const pathm = await import("node:path");
  const { resolveShotPath } = await import("../src/commands.ts");
  const { toolHome } = await import("../src/paths.ts");
  const dir = pathm.join(toolHome(), "shots-test");
  fsm.mkdirSync(dir, { recursive: true });
  const ref = pathm.join(dir, "baseline.png");
  fsm.writeFileSync(ref, "baseline");
  assert.throws(() => resolveShotPath(ref, "k"), { code: "USAGE" });
  assert.equal(fsm.readFileSync(ref, "utf8"), "baseline");
  assert.equal(resolveShotPath(pathm.join(dir, "new.png"), "k"), pathm.join(dir, "new.png"));
});

// A navigation error message carries no URL query.
test("navigation errors: URL queries and fragments are removed", async () => {
  const { gotoFigma, redactUrls } = await import("../src/browser.ts");
  assert.equal(
    redactUrls("net::ERR_CONNECTION_RESET at https://www.figma.com/design/K/x?token=DEMO_SECRET#frag"),
    "net::ERR_CONNECTION_RESET at https://www.figma.com/design/K/x",
  );
  // The error must come from page.goto (a guard error has no secret either).
  let gotoCalls = 0;
  const page = {
    goto: (u: string) => {
      gotoCalls++;
      return Promise.reject(new Error(`page.goto: net::ERR_CONNECTION_RESET at ${u}?token=DEMO_SECRET#f\nCall log`));
    },
  };
  await assert.rejects(
    gotoFigma(page as never, "https://www.figma.com/design/ScratchKey00000000000A/x", 1000),
    (e: Error & { code?: string }) => {
      assert.equal(e.code, "NAVIGATION_FAILED");
      assert.equal(
        e.message,
        // The navigation URL is the bare file URL.
        "page.goto: net::ERR_CONNECTION_RESET at https://www.figma.com/design/ScratchKey00000000000A/",
      );
      return true;
    },
  );
  assert.equal(gotoCalls, 1);
});

// A merge holds the main file queue from the backup version to the click; a write queued for the
// main file in between runs only after the merge. heldQueue runs inside the held queue without waiting for itself.
test("held main queue: backup version -> merge click, another main write waits; heldQueue does not deadlock", async () => {
  const { Tabs } = await import("../src/tabs.ts");
  const t = new Tabs({} as never);
  const map = (t as unknown as { tabs: Map<string, unknown> }).tabs;
  const main = "MainKey000000000000001";
  map.set(main, { key: main, page: { isClosed: () => false }, info: { fileName: "m" } });
  const order: string[] = [];
  const url = `https://www.figma.com/design/${main}/x`;
  let other: Promise<unknown> | undefined;
  await t.queue.run(main, async () => {
    await t.run(url, 5, () => (order.push("backup version"), Promise.resolve(1)), { heldQueue: true });
    other = t.run(url, 5, () => (order.push("other main write"), Promise.resolve(2)));
    await new Promise((r) => setTimeout(r, 30));
    order.push("merge click");
  });
  await other;
  assert.deepEqual(order, ["backup version", "merge click", "other main write"]);
});

// Version.restore binds the code to the whole history row; a reused label on another row fails.
test("version.restore bind: same label on another row -> CONFIRM_INVALID", async () => {
  const { versionRowText } = await import("../src/ui-ops.ts");
  const { assertSameBind, issueCode, consumeCode } = await import("../src/policy.ts");
  const fsm = await import("node:fs");
  const pathm = await import("node:path");
  const { toolHome } = await import("../src/paths.ts");
  const rowPage = (text: string) => ({
    getByRole: () => ({
      filter: () => ({ first: () => ({ count: () => Promise.resolve(1), innerText: () => Promise.resolve(text) }) }),
    }),
  });
  const rowA = await versionRowText(
    rowPage("Baseline\n  Before write\n 3 Dec, 14:02 · Test Editor") as never,
    "Baseline",
  );
  const rowB = await versionRowText(rowPage("Baseline\n other text\n 3 Dec, 19:40 · Test Editor") as never, "Baseline");
  assert.equal(rowA, "Baseline Before write 3 Dec, 14:02 · Test Editor");
  const f = pathm.join(toolHome(), "gates-restore-test.json");
  try {
    const rec = issueCode("ScratchKey00000000000A", "version.restore", { version: "Baseline" }, 1000, f, {
      label: "Baseline",
      row: rowA,
    });
    const got = consumeCode(rec.code, "ScratchKey00000000000A", "version.restore", { version: "Baseline" }, 2000, f);
    assert.doesNotThrow(() => assertSameBind(got, { label: "Baseline", row: rowA }));
    assert.throws(() => assertSameBind(got, { label: "Baseline", row: rowB }), { code: "CONFIRM_INVALID" });
  } finally {
    fsm.rmSync(f, { force: true });
  }
});

// File create returns an existing file only if its type is the requested type.
test("file create: an existing file of another type is refused", async () => {
  const { assertFoundType } = await import("../src/drafts.ts");
  assert.throws(() => assertFoundType("https://www.figma.com/design/Key0000000000000000001/x", "figjam", "n"), {
    code: "USAGE",
  });
  assert.doesNotThrow(() => assertFoundType("https://www.figma.com/board/Key0000000000000000001/x", "figjam", "n"));
  assert.doesNotThrow(() => assertFoundType("https://www.figma.com/design/Key0000000000000000001/x", "design", "n"));
});

// Session.stop refuses while other requests run.
test("session.stop: other requests in progress -> BUSY, no stop", async () => {
  const { OPS } = await import("../src/registry.ts");
  const op = OPS.find((o) => o.id === "session.stop");
  let stopped = 0;
  const ctx = (n: number) => ({ stop: () => void stopped++, inFlight: () => n }) as never;
  await assert.rejects(op!.run(ctx(3), {}), { code: "BUSY" });
  assert.equal(stopped, 0);
  await op!.run(ctx(1), {});
  assert.equal(stopped, 1);
});

// The real runGate holds the main file queue from the backup version to the end of the
// confirm; a main-file write queued right after the backup runs only after the confirm.
test("runGate (merge-like gate): a main-file write queued after the backup runs after the confirm", async () => {
  const { runGate } = await import("../src/ui-ops.ts");
  const { Tabs } = await import("../src/tabs.ts");
  const { issueCode } = await import("../src/policy.ts");
  const { FrameCounter } = await import("../src/editgate.ts");
  const MAIN = "ScratchFileEEEEEEEEEEE"; // gitleaks:allow (scratch key: allowed target by key)
  const BR = "BranchKey0000000000001";
  const branchUrl = `https://www.figma.com/design/${MAIN}/branch/${BR}/x`;
  const mainUrl = `https://www.figma.com/design/${MAIN}/`;
  const order: string[] = [];
  const fakePage = (url: string, key: string) => {
    const page: Record<string, unknown> = {
      url: () => url,
      isClosed: () => false,
      waitForTimeout: () => Promise.resolve(),
      getByRole: () => ({ count: () => Promise.resolve(0), first: () => ({ count: () => Promise.resolve(0) }) }),
      evaluate: (e: unknown) => {
        const d = typeof e === "string" ? digestAnswer(e, key) : undefined;
        if (d !== undefined) return Promise.resolve(d);
        if (typeof e === "string" && e.includes("saveVersionHistoryAsync")) {
          order.push("backup version");
          return Promise.resolve({ fileKey: key, evalMs: 1, result: "v1" });
        }
        if (typeof e === "string" && e.includes("ORIGIN_REJECTED"))
          return Promise.resolve({ fileKey: key, evalMs: 1, result: 1 });
        if (typeof e === "string" && e.includes("fileKey")) return Promise.resolve(key);
        return Promise.resolve(true);
      },
    };
    // Location proof without REST: a new tab; the fake shows no sidebar (unknown); the scratch key is allowed by key.
    page["context"] = () => ({
      newPage: () =>
        Promise.resolve({
          ...page,
          goto: () => Promise.resolve(null),
          title: () => Promise.resolve("x – Figma"),
          close: () => Promise.resolve(),
          evaluate: () =>
            Promise.resolve({ title: "x – Figma", canvas: true, loginWall: false, uiLoaded: true, apiReady: true }),
        }),
    });
    return page;
  };
  const tabs = new Tabs({} as never);
  const map = (tabs as unknown as { tabs: Map<string, unknown> }).tabs;
  const mk = (url: string, key: string) => ({
    key,
    page: fakePage(url, key),
    info: { fileName: "f" },
    frames: new FrameCounter(),
  });
  map.set(MAIN, mk(mainUrl, MAIN));
  const branchTab = mk(branchUrl, BR);
  const ctx = {
    tabs,
    context: {},
    status: () => ({}),
    stop: () => undefined,
    foreignNavigation: () => undefined,
  } as never;
  let other: Promise<unknown> | undefined;
  const g = {
    action: "test.mergeLike",
    params: () => ({}),
    versionTargetUrl: () => mainUrl,
    plan: () => Promise.resolve({ summary: "s", items: [], notes: [], fragile: true, possible: true }),
    confirm: async (_t: unknown, _i: unknown, _check: unknown, beforeClick: () => Promise<void>) => {
      await beforeClick();
      other = tabs.run(mainUrl, 5, () => (order.push("other main write"), Promise.resolve(1)));
      await new Promise((r) => setTimeout(r, 30));
      order.push("merge click");
      return { done: true, notes: [] };
    },
    close: () => Promise.resolve(),
  };
  const rec = issueCode(BR, "test.mergeLike", {});
  await runGate(
    branchTab as never,
    { url: branchUrl, confirm: rec.code, expectFileKey: BR, label: "held queue test" },
    g,
    ctx,
  );
  await other;
  assert.deepEqual(order, ["backup version", "merge click", "other main write"]);
});

// Relative times in a history row do not change the bind.
test("version row bind ignores relative times", async () => {
  const { normalizeRow } = await import("../src/ui-ops.ts");
  assert.equal(
    normalizeRow("Baseline\n Before write · 21 minutes ago · Test Editor"),
    normalizeRow("Baseline Before write · 22 minutes ago · Test Editor"),
  );
  assert.equal(normalizeRow("Baseline · just now"), normalizeRow("Baseline · 1 minute ago"));
  assert.notEqual(normalizeRow("Baseline · 3 Dec, 14:02"), normalizeRow("Baseline · 3 Dec, 19:40"));
});

// File create reads the location by REST (FigJam has no sidebar region).
test("fileLocation: REST folder name gives drafts or the test folder; other folder unknown", async () => {
  const { fileLocation } = await import("../src/location.ts");
  const page = {} as never;
  assert.deepEqual(await fileLocation(page, "K", { token: "t", fetchFolder: () => Promise.resolve("") }), {
    kind: "drafts",
  });
  assert.deepEqual(
    await fileLocation(page, "K", { token: "t", fetchFolder: () => Promise.resolve("example_test folder") }),
    {
      kind: "project",
      id: "111222333",
    },
  );
  assert.deepEqual(await fileLocation(page, "K", { token: "t", fetchFolder: () => Promise.resolve("Other") }), {
    kind: "unknown",
  });
});

// --no-wait also covers the main file of a merge, before the code is used.
test("runGate --no-wait: a busy main file gives BUSY and the code stays valid", async () => {
  const { runGate } = await import("../src/ui-ops.ts");
  const { Tabs } = await import("../src/tabs.ts");
  const { issueCode, consumeCode } = await import("../src/policy.ts");
  const MAIN = "ScratchFileEEEEEEEEEEE"; // gitleaks:allow (scratch key)
  const BR = "BranchKey0000000000002";
  const branchUrl = `https://www.figma.com/design/${MAIN}/branch/${BR}/x`;
  const page: Record<string, unknown> = {
    url: () => branchUrl,
    isClosed: () => false,
    waitForTimeout: () => Promise.resolve(),
    getByRole: () => ({ count: () => Promise.resolve(0), first: () => ({ count: () => Promise.resolve(0) }) }),
    evaluate: (e: unknown) => Promise.resolve(typeof e === "string" && e.includes("fileKey") ? BR : true),
  };
  page["context"] = () => ({
    newPage: () =>
      Promise.resolve({
        ...page,
        goto: () => Promise.resolve(null),
        title: () => Promise.resolve("x – Figma"),
        close: () => Promise.resolve(),
        evaluate: () =>
          Promise.resolve({ title: "x – Figma", canvas: true, loginWall: false, uiLoaded: true, apiReady: true }),
      }),
  });
  const tabs = new Tabs({} as never);
  let release: () => void = () => undefined;
  const busy = tabs.queue.run(MAIN, () => new Promise<void>((r) => (release = r)));
  const ctx = {
    tabs,
    noWait: true,
    context: {},
    status: () => ({}),
    stop: () => undefined,
    foreignNavigation: () => undefined,
  } as never;
  const g = {
    action: "test.noWait",
    params: () => ({}),
    versionTargetUrl: () => `https://www.figma.com/design/${MAIN}/`,
    plan: () => Promise.resolve({ summary: "s", items: [], notes: [], fragile: true, possible: true }),
    confirm: () => Promise.reject(new Error("must not run")),
    close: () => Promise.resolve(),
  };
  const rec = issueCode(BR, "test.noWait", {});
  try {
    await assert.rejects(
      runGate(
        { key: BR, page, info: { fileName: "f" } } as never,
        { url: branchUrl, confirm: rec.code, expectFileKey: BR, label: "no wait test" },
        g,
        ctx,
      ),
      { code: "BUSY" },
    );
    assert.doesNotThrow(() => consumeCode(rec.code, BR, "test.noWait", {}));
  } finally {
    release();
    await busy;
  }
});

// Session status/stop answer with an envelope when the daemon ends during the call
// (ECONNRESET), not with an unhandled rejection. session status sends one
// request (no separate liveness check any more), so the reset comes on that request.
test("session status: a reset of the daemon during the call gives DAEMON_UNAVAILABLE", async () => {
  const http = await import("node:http");
  const { writeDaemonFile } = await import("../src/daemon-file.ts");
  const { main } = await import("../src/cli.ts");
  const server = http.createServer((req) => {
    req.socket.destroy(); // the daemon ended
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as import("node:net").AddressInfo).port;
  writeDaemonFile({ pid: process.pid, port, token: "t", startedAt: new Date().toISOString(), idleStopSec: 900 });
  try {
    const env = (await main(["session", "status"])) as { ok: boolean; error?: { code: string } };
    assert.equal(env.ok, false);
    assert.equal(env.error?.code, "DAEMON_UNAVAILABLE");
  } finally {
    server.close();
    const { daemonFile } = await import("../src/daemon-file.ts");
    (await import("node:fs")).rmSync(daemonFile(), { force: true });
  }
});

// A short open timeout must not close a view-only tab (no Plugin API).
test("open with a short timeout keeps a tab without Plugin API", async () => {
  const { Tabs } = await import("../src/tabs.ts");
  const url = "https://www.figma.com/design/ScratchKey00000000000B/x";
  let closed = false;
  const page = {
    on: () => undefined,
    route: () => Promise.resolve(),
    goto: () => Promise.resolve(null),
    title: () => Promise.resolve("x – Figma"),
    content: () => Promise.resolve(""),
    url: () => url,
    isClosed: () => closed,
    close: () => ((closed = true), Promise.resolve()),
    waitForTimeout: () => Promise.resolve(),
    evaluate: (e: unknown) => {
      if (typeof e === "function")
        return Promise.resolve({ title: "x – Figma", canvas: true, loginWall: false, uiLoaded: true, apiReady: false });
      if (typeof e === "string" && e.includes("loadAllPagesAsync")) return new Promise(() => undefined); // waits for the API
      return Promise.resolve(true);
    },
  };
  const t = new Tabs({ newPage: () => Promise.resolve(page) } as never);
  const r = await t.run(url, 1, (tab) => Promise.resolve(tab.info.fileName));
  assert.equal(typeof r.value, "string");
  assert.equal(closed, false);
});

// FigJam/Slides create needs a working REST location proof before any click.
test("file create precondition: a REST error refuses before any click; no token selects the page proof", async () => {
  const { assertRestLocationWorks } = await import("../src/drafts.ts");
  // No token: no REST probe, the page proof (folderListingProof) is used.
  assert.equal(await assertRestLocationWorks(() => Promise.reject(new Error("must not be called")), ""), false);
  assert.equal(await assertRestLocationWorks(() => Promise.reject(new Error("must not be called")), undefined), false);
  await assert.rejects(
    assertRestLocationWorks(() => Promise.reject(new Error("REST 503")), "t"),
    { code: "USAGE" },
  );
  assert.equal(await assertRestLocationWorks(() => Promise.resolve(""), "t"), true);
  // The probe uses a key of the config, never an empty key; no key -> USAGE.
  const probed: string[] = [];
  await assertRestLocationWorks(
    (k) => {
      probed.push(k);
      return Promise.resolve("");
    },
    "t",
    ["ReleasedOnlyKeyAAAAAAA"],
  );
  assert.deepEqual(probed, ["ReleasedOnlyKeyAAAAAAA"]);
  // a key that REST refuses (403) does not stop the probe; the next key decides.
  const tried: string[] = [];
  await assertRestLocationWorks(
    (k) => {
      tried.push(k);
      return k === "NoAccessKeyAAAAAAAAAAA" ? Promise.reject(new Error("REST 403")) : Promise.resolve("");
    },
    "t",
    ["NoAccessKeyAAAAAAAAAAA", "ReadableKeyBBBBBBBBBBB"],
  );
  assert.deepEqual(tried, ["NoAccessKeyAAAAAAAAAAA", "ReadableKeyBBBBBBBBBBB"]);
  const fourth = [
    "ClosedKeyAAAAAAAAAAAAA",
    "ClosedKeyBBBBBBBBBBBBB",
    "ClosedKeyCCCCCCCCCCCCC",
    "OpenKeyDDDDDDDDDDDDDD",
  ];
  await assertRestLocationWorks(
    (k) => (k === fourth[3] ? Promise.resolve("") : Promise.reject(new Error("REST 403"))),
    "t",
    fourth,
  );

  await assert.rejects(
    assertRestLocationWorks(() => Promise.reject(new Error("REST 403")), "t", ["A1234567890", "B1234567890"]),
    { code: "USAGE" },
  );
  await assert.rejects(
    assertRestLocationWorks(() => Promise.resolve(""), "t", []),
    { code: "USAGE" },
  );
});

// a folder with only published library cards counts as loaded.
test("file list load check accepts published cards", async () => {
  const { FILE_CARD_RE } = await import("../src/drafts.ts");
  assert.match("example test library (bot), Published file", FILE_CARD_RE);
  assert.match("example test parity board (bot), FigJam file", FILE_CARD_RE);
  assert.doesNotMatch("New file", FILE_CARD_RE);
});

// the PNG size comes from the file (a page has no width or height).
test("pngSize reads width and height from the PNG header", async () => {
  const { pngSize } = await import("../src/ops.ts");
  const png = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(13, 8);
  png.write("IHDR", 12, "latin1");
  png.writeUInt32BE(4758, 16);
  png.writeUInt32BE(6015, 20);
  assert.deepEqual(pngSize(png), { width: 4758, height: 6015 });
  assert.throws(() => pngSize(Buffer.from("not a png at all, sorry")), { code: "SCRIPT_ERROR" });
});

// the daemon client never uses a proxy of the environment for 127.0.0.1.
test("daemon client ignores HTTP_PROXY / NODE_USE_ENV_PROXY", async () => {
  const http = await import("node:http");
  const { spawn } = await import("node:child_process");
  const { fileURLToPath, pathToFileURL } = await import("node:url");
  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, command: "session.status", data: {}, meta: { durationMs: 0 } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as import("node:net").AddressInfo).port;
  const mod = pathToFileURL(fileURLToPath(new URL("../src/client.ts", import.meta.url))).href;
  const script = `const { post } = await import(${JSON.stringify(mod)}); const r = await post({ port: ${port}, token: "t" }, "/session/status", {}, 5000); console.log(r.ok ? "ok" : "bad");`;
  const env = {
    ...process.env,
    NODE_USE_ENV_PROXY: "1",
    HTTP_PROXY: "http://proxy.example.invalid:3128",
    http_proxy: "http://proxy.example.invalid:3128",
    NO_PROXY: "",
    no_proxy: "",
  };
  try {
    const out = await new Promise<string>((resolve) => {
      const c = spawn(process.execPath, ["--input-type=module", "-e", script], { env });
      let o = "";
      let e = "";
      c.stdout.on("data", (d: Buffer) => (o += d.toString()));
      c.stderr.on("data", (d: Buffer) => (e += d.toString()));
      c.on("close", () => resolve(o.trim() || e.slice(0, 300)));
    });
    assert.equal(out, "ok");
    assert.equal(hits, 1);
  } finally {
    server.close();
  }
});

// a gate that changes another file needs ctx; refused before the code is used.
test("runGate: versionTargetUrl without ctx -> INTERNAL, the code stays valid", async () => {
  const { runGate } = await import("../src/ui-ops.ts");
  const { issueCode, consumeCode } = await import("../src/policy.ts");
  const MAIN = "ScratchFileEEEEEEEEEEE"; // gitleaks:allow (scratch key)
  const BR = "BranchKey0000000000003";
  const branchUrl = `https://www.figma.com/design/${MAIN}/branch/${BR}/x`;
  const page = {
    url: () => branchUrl,
    getByRole: () => ({ count: () => Promise.resolve(0), first: () => ({ count: () => Promise.resolve(0) }) }),
    evaluate: (e: unknown) => Promise.resolve(typeof e === "string" && e.includes("fileKey") ? BR : true),
  };
  const g = {
    action: "test.noCtx",
    params: () => ({}),
    versionTargetUrl: () => `https://www.figma.com/design/${MAIN}/`,
    plan: () => Promise.resolve({ summary: "s", items: [], notes: [], fragile: true, possible: true }),
    confirm: () => Promise.reject(new Error("must not run")),
    close: () => Promise.resolve(),
  };
  const rec = issueCode(BR, "test.noCtx", {});
  await assert.rejects(
    runGate(
      { key: BR, page, info: { fileName: "f" } } as never,
      { url: branchUrl, confirm: rec.code, expectFileKey: BR, label: "no ctx test" },
      g,
    ),
    { code: "INTERNAL" },
  );
  assert.doesNotThrow(() => consumeCode(rec.code, BR, "test.noCtx", {}));
});

// two items for one variable and mode with different values refuse the batch before the first write;
// equal duplicates are written once.
test("variables.setValues: conflicting duplicates refuse the batch before any write", async () => {
  const { W } = await import("../src/ops.ts");
  const { buildEvalExpression } = await import("../src/eval.ts");
  const writes: string[] = [];
  const mkVar = (id: string, name: string) => {
    const values: Record<string, unknown> = { m1: 8 };
    return {
      id,
      name,
      resolvedType: "FLOAT",
      variableCollectionId: "C:1",
      get valuesByMode() {
        return { ...values };
      },
      setValueForMode(m: string, v: unknown) {
        values[m] = v;
        writes.push(`${id}=${String(v)}`);
      },
    };
  };
  const vars = [mkVar("VariableID:1:1", "Spacing/md")];
  const figma = {
    fileKey: "SCRATCHKEY0001",
    loadAllPagesAsync: () => Promise.resolve(),
    variables: {
      getLocalVariablesAsync: () => Promise.resolve(vars),
      getLocalVariableCollectionsAsync: () =>
        Promise.resolve([{ id: "C:1", name: "Space", modes: [{ modeId: "m1", name: "Web" }] }]),
      getVariableCollectionByIdAsync: () => Promise.resolve({ id: "C:1", modes: [{ modeId: "m1", name: "Web" }] }),
      getVariableByIdAsync: (id: string) => Promise.resolve(vars.find((v) => v.id === id) ?? null),
      createVariableAlias: (a: unknown) => a,
    },
  };
  const run = async (items: unknown[]) => {
    const g = globalThis as { figma?: unknown; location?: unknown; __figmaCliPagesLoaded?: unknown };
    g.figma = figma;
    g.location = { origin: "https://www.figma.com" };
    try {
      const code = `const P = ${JSON.stringify({ items })};\n${W.setValues}`;
      return (await (0, eval)(
        buildEvalExpression(code, { cls: "write", maxBytes: 100_000, denyKeys: [], expectFileKey: "SCRATCHKEY0001" }),
      )) as { result?: { refused?: string; written: number; already: number } };
    } finally {
      delete g.figma;
      delete g.location;
      delete g.__figmaCliPagesLoaded;
    }
  };
  const bad = await run([
    { variable: "Spacing/md", mode: "Web", value: 16 },
    { variable: "VariableID:1:1", mode: "m1", value: 24 },
  ]);
  assert.match(bad.result?.refused ?? "", /different values/);
  assert.deepEqual(writes, [], "no write before the refusal");
  // Exact compare: 16 and 16.001 are a conflict.
  const close = await run([
    { variable: "Spacing/md", mode: "Web", value: 16 },
    { variable: "VariableID:1:1", mode: "m1", value: 16.001 },
  ]);
  assert.match(close.result?.refused ?? "", /different values/);
  assert.deepEqual(writes, []);
  const ok = await run([
    { variable: "Spacing/md", mode: "Web", value: 16 },
    { variable: "VariableID:1:1", mode: "m1", value: 16 },
  ]);
  assert.equal(ok.result?.written, 1);
  assert.equal(ok.result?.already, 1);
  assert.deepEqual(writes, ["VariableID:1:1=16"]);
});

// (security): a short link of a branch of a work file is refused before navigation; without a proof the
// navigation is refused (fail closed).
test("short branch link of a work file: refused before navigation; no proof -> refused", async () => {
  // opened reads of work files (BLOCK_ALL_ACCESS_TO_WORK_FILES false); the block path is tested with block=true.
  const { assertNotWorkBranch } = await import("../src/policy.ts");
  const KIT = "WorkKitAAAAAAAAAAAAAAA"; // gitleaks:allow (public work file key)
  const BR = "ShortBranchKey00000001";
  await assert.rejects(
    assertNotWorkBranch(BR, undefined, () => Promise.resolve(KIT), true),
    { code: "DENIED_FILE" },
  );
  await assert.rejects(
    assertNotWorkBranch(BR, undefined, () => Promise.reject(new Error("no FIGMA_ACCESS_TOKEN")), true),
    {
      code: "DENIED_FILE",
    },
  );
  await assertNotWorkBranch(BR, undefined, () => Promise.resolve(BR), true); // a main file of its own
  await assertNotWorkBranch("ScratchFileEEEEEEEEEEE", undefined, () => Promise.reject(new Error("unused")), true); // gitleaks:allow (scratch)
  // Block off: no proof needed for a read navigation.
  await assertNotWorkBranch(BR, undefined, () => Promise.reject(new Error("unused")), false);
  // gotoFigma with the block off: the read navigation of a short work-branch link reaches page.goto. A write there is
  // refused by assertWritable (main key unknown; test/workfile.test.ts).
  const { gotoFigma } = await import("../src/browser.ts");
  const g = globalThis as { __figmaCliMainKey?: (key: string) => Promise<string> };
  const prev = g.__figmaCliMainKey;
  g.__figmaCliMainKey = () => Promise.resolve(KIT);
  let gotoCalls = 0;
  try {
    await gotoFigma(
      { goto: () => (gotoCalls++, Promise.resolve(null)) } as never,
      `https://www.figma.com/design/${BR}/x`,
      1000,
    ).catch(() => undefined);
  } finally {
    g.__figmaCliMainKey = prev;
  }
  assert.equal(gotoCalls, 1);
});

// a daemon answer cut after the headers and part of the body gives the CLI a JSON error.
test("cut daemon answer: post() rejects, session status prints DAEMON_UNAVAILABLE", async () => {
  const http = await import("node:http");
  const { post } = await import("../src/client.ts");
  const { writeDaemonFile, daemonFile } = await import("../src/daemon-file.ts");
  const { main } = await import("../src/cli.ts");
  let n = 0;
  const server = http.createServer((_req, res) => {
    n++;
    if (n === 1) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ ok: true, command: "session.status", data: { running: true }, meta: { durationMs: 0 } }),
      );
      return;
    }
    res.writeHead(200, { "content-type": "application/json", "content-length": "500" });
    res.write('{"ok":true,"comm');
    setTimeout(() => res.socket?.destroy(), 20);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as import("node:net").AddressInfo).port;
  try {
    n = 1; // the next answer is cut
    await assert.rejects(post({ port, token: "t" } as never, "/session/status", {}, 5000));
    // session status sends one request (no liveness probe first), so that
    // request is the cut one.
    n = 1;
    writeDaemonFile({ pid: process.pid, port, token: "t", startedAt: new Date().toISOString(), idleStopSec: 900 });
    const env = (await main(["session", "status"])) as { ok: boolean; error?: { code: string } };
    assert.equal(env.ok, false);
    assert.equal(env.error?.code, "DAEMON_UNAVAILABLE");
  } finally {
    server.close();
    (await import("node:fs")).rmSync(daemonFile(), { force: true });
  }
});

// the main-key proof needs a file answer (name and document); {} is no proof.
test("fetchMainKey: an answer without name and document is no proof", async () => {
  const { fetchMainKey } = await import("../src/policy.ts");
  const orig = globalThis.fetch;
  const answer = (body: unknown) => () => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  try {
    globalThis.fetch = answer({});
    await assert.rejects(fetchMainKey("Key0000000000000000001", "t"), /unexpected REST answer/);
    globalThis.fetch = answer({ name: "f", document: [] });
    await assert.rejects(fetchMainKey("Key0000000000000000001", "t"), /unexpected REST answer/);
    globalThis.fetch = answer({ name: "f", document: {}, mainFileKey: "Main000000000000000001" });
    assert.equal(await fetchMainKey("Key0000000000000000001", "t"), "Main000000000000000001");
    globalThis.fetch = answer({ name: "f", document: {} });
    assert.equal(await fetchMainKey("Key0000000000000000001", "t"), "Key0000000000000000001");
  } finally {
    globalThis.fetch = orig;
  }
});

// a live daemon process that cuts the FIRST answer is DAEMON_UNAVAILABLE, not "not running".
test("session status: a cut first answer of a live daemon gives DAEMON_UNAVAILABLE", async () => {
  const http = await import("node:http");
  const { writeDaemonFile, daemonFile } = await import("../src/daemon-file.ts");
  const { main } = await import("../src/cli.ts");
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json", "content-length": "500" });
    res.write('{"ok":tr');
    setTimeout(() => res.socket?.destroy(), 20);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as import("node:net").AddressInfo).port;
  writeDaemonFile({ pid: process.pid, port, token: "t", startedAt: new Date().toISOString(), idleStopSec: 900 });
  try {
    const env = (await main(["session", "status"])) as { ok: boolean; error?: { code: string } };
    assert.equal(env.ok, false);
    assert.equal(env.error?.code, "DAEMON_UNAVAILABLE");
  } finally {
    server.close();
    (await import("node:fs")).rmSync(daemonFile(), { force: true });
  }
});

test("session status preserves BUSY while the daemon closes its browser", async () => {
  const http = await import("node:http");
  const { writeDaemonFile, daemonFile } = await import("../src/daemon-file.ts");
  const { main } = await import("../src/cli.ts");
  const server = http.createServer((_req, res) => {
    res.writeHead(409, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: { code: "BUSY", message: "The browser is still closing." } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as import("node:net").AddressInfo).port;
  writeDaemonFile({ pid: process.pid, port, token: "t", startedAt: new Date().toISOString(), idleStopSec: 900 });
  try {
    const env = await main(["session", "status"]);
    assert.equal(env.ok, false);
    if (!env.ok) assert.equal(env.error.code, "BUSY");
  } finally {
    server.close();
    (await import("node:fs")).rmSync(daemonFile(), { force: true });
  }
});

// Color conflict checks compare exact values regardless of field order.
test("setValues conflict compare: colors exact, field order free", async () => {
  const { W } = await import("../src/ops.ts");
  const m = /const norm = \(t\) => [^\n]*\n\s*const same = \(a, b\) => norm\(a\) === norm\(b\);/.exec(W.setValues);
  assert.ok(m, "norm/same in the script");
  const same = (0, eval)(`(() => { ${m[0]} return same; })()`) as (a: unknown, b: unknown) => boolean;
  assert.equal(same({ r: 0.2, g: 0.4, b: 0.6, a: 0.5 }, { a: 0.5, b: 0.6, g: 0.4, r: 0.2 }), true);
  assert.equal(same({ r: 0.2, g: 0.4, b: 0.6, a: 0.5 }, { r: 0.2, g: 0.4, b: 0.6, a: 0.501 }), false);
  assert.equal(same({ r: 0, g: 0, b: 0 }, { r: 0, g: 0, b: 0, a: 1 }), true);
  assert.equal(same(16, 16), true);
  assert.equal(same(16, 16.001), false);
});

// restMode token with an expired or limited token passed the early
// check, made the file, and then the REST location check failed after the click ("Untitled" left).
test("file create in restMode token proves REST before any click; auto and no-token do not probe", async () => {
  const { assertCreateRestReady } = await import("../src/drafts.ts");
  const calls: string[] = [];
  const probe = (tok: string | undefined): Promise<boolean> => {
    calls.push(String(tok));
    return tok === "expired"
      ? Promise.reject(Object.assign(new Error("The REST location proof does not work now"), { code: "USAGE" }))
      : Promise.resolve(true);
  };
  await assert.rejects(
    assertCreateRestReady("token", () => "expired", probe),
    { code: "USAGE" },
  );
  await assertCreateRestReady("token", () => "good", probe);
  assert.deepEqual(calls, ["expired", "good"]);
  // restMode token without a token: NEEDS_TOKEN, no probe.
  await assert.rejects(
    assertCreateRestReady("token", () => undefined, probe),
    { code: "NEEDS_TOKEN" },
  );
  // auto: a REST error falls back to the editor sidebar (src/location.ts fileLocation), so no probe is needed.
  await assertCreateRestReady("auto", () => "expired", probe);
  await assertCreateRestReady("no-token", () => undefined, probe);
  assert.deepEqual(calls, ["expired", "good"]);
  // a first setup with no file key in the config (no scratch, released or work file) has no
  // file to probe: no probe and no refusal.
  await assertCreateRestReady("token", () => "good", probe, []);
  // no keys and no token is still NEEDS_TOKEN before any click.
  await assert.rejects(
    assertCreateRestReady("token", () => undefined, probe, []),
    { code: "NEEDS_TOKEN" },
  );
  assert.deepEqual(calls, ["expired", "good"]);
  await assertCreateRestReady("token", () => "good", probe, ["ScratchKeyAAAAAAAAAAAA"]);
  assert.deepEqual(calls, ["expired", "good", "good"]);
});

// Spike the open of a tab had a time limit for the
// navigation and another for the editor probe, so with --timeout 1 a load of 800 ms and a hung probe held the file queue
// for about 1.8 s. One deadline covers the navigation and the probe.
test("one deadline for the navigation and the editor probe of a tab open", async () => {
  const { Tabs } = await import("../src/tabs.ts");
  let closed = false;
  const page = {
    on: () => undefined,
    route: () => Promise.resolve(),
    goto: () => new Promise((r) => setTimeout(() => r(null), 800)),
    title: () => Promise.resolve(""),
    url: () => "https://www.figma.com/design/ScratchKey00000000000A/x",
    evaluate: () => new Promise(() => undefined),
    close: () => ((closed = true), Promise.resolve()),
    isClosed: () => closed,
  };
  const t = new Tabs({ newPage: () => Promise.resolve(page) } as never);
  const { navGuard } = await import("../src/browser.ts");
  const g = navGuard() as unknown as { acquire: () => Promise<number> };
  const orig = g.acquire.bind(g);
  g.acquire = () => Promise.resolve(0);
  const t0 = Date.now();
  try {
    await assert.rejects(
      t.run("https://www.figma.com/design/ScratchKey00000000000A/x", 1, () => Promise.resolve(1)),
      { code: "EDITOR_TIMEOUT" },
    );
  } finally {
    g.acquire = orig;
  }
  const took = Date.now() - t0;
  assert.ok(took < 1500, `took ${took} ms`);
  assert.equal(closed, true);
});

// Spike the slot wait and the title read of the CDN check
// in gotoFigma were outside the open deadline.
test("the slot wait and the CDN title read count against the open deadline", async () => {
  const { Tabs } = await import("../src/tabs.ts");
  const { navGuard } = await import("../src/browser.ts");
  const g = navGuard() as unknown as { acquire: (limitMs?: number) => Promise<number> };
  const orig = g.acquire.bind(g);
  for (const slow of ["slot", "title"] as const) {
    let closed = false;
    const page = {
      on: () => undefined,
      route: () => Promise.resolve(),
      goto: () => Promise.resolve(null),
      title: () => new Promise((r) => setTimeout(() => r(""), slow === "title" ? 3000 : 0)),
      url: () => "https://www.figma.com/design/ScratchKey00000000000A/x",
      evaluate: () => new Promise(() => undefined),
      close: () => ((closed = true), Promise.resolve()),
      isClosed: () => closed,
    };
    const t = new Tabs({ newPage: () => Promise.resolve(page) } as never);
    g.acquire = (limitMs?: number) =>
      new Promise((r) => setTimeout(() => r(0), slow === "slot" ? Math.min(3000, limitMs ?? 3000) : 0));
    const t0 = Date.now();
    try {
      await assert.rejects(
        t.run("https://www.figma.com/design/ScratchKey00000000000A/x", 1, () => Promise.resolve(1)),
        (e: unknown) => ["BUSY", "EDITOR_TIMEOUT"].includes((e as { code?: string }).code ?? ""),
      );
    } finally {
      g.acquire = orig;
    }
    assert.ok(Date.now() - t0 < 1500, `${slow}: took ${Date.now() - t0} ms`);
  }
});

// Spike the HTML read of a CDN block page, the page load
// of the Plugin API and the install of the send wrapper had no limit from the open deadline.
// The critical fixes: the wrapper install runs before the page load
// and within the open deadline; a page load that ends by the deadline keeps the tab (test below).
test("CDN page HTML, wrapper install and page load end within the open deadline", async () => {
  const { Tabs } = await import("../src/tabs.ts");
  const { navGuard } = await import("../src/browser.ts");
  const g = navGuard() as unknown as { acquire: () => Promise<number>; markBlocked: (p?: string) => void };
  const orig = { acquire: g.acquire.bind(g), markBlocked: g.markBlocked.bind(g) };
  g.acquire = () => Promise.resolve(0);
  g.markBlocked = () => undefined;
  try {
    for (const hang of ["cdn-html", "load-pages", "gate-install"] as const) {
      let closed = false;
      const ready = { title: "f – Figma", canvas: true, loginWall: false, uiLoaded: true, apiReady: true };
      const page = {
        on: () => undefined,
        route: () => Promise.resolve(),
        goto: () => new Promise((r) => setTimeout(() => r(null), 300)),
        title: () => Promise.resolve(hang === "cdn-html" ? "ERROR: The request could not be satisfied" : "f – Figma"),
        content: () => new Promise(() => undefined),
        url: () => "https://www.figma.com/design/ScratchKey00000000000A/x",
        evaluate: (fn: unknown) => {
          if (typeof fn === "function") return Promise.resolve(ready);
          const code = String(fn);
          if (code.includes("loadAllPagesAsync") && hang === "load-pages") return new Promise(() => undefined);
          if (!code.includes("loadAllPagesAsync") && hang === "gate-install") return new Promise(() => undefined);
          return Promise.resolve(true);
        },
        close: () => ((closed = true), Promise.resolve()),
        isClosed: () => closed,
      };
      const t = new Tabs({ newPage: () => Promise.resolve(page) } as never);
      const t0 = Date.now();
      await t
        .run("https://www.figma.com/design/ScratchKey00000000000A/x", 1, () => Promise.resolve(1))
        .catch(() => undefined);
      assert.ok(Date.now() - t0 < 1500, `${hang}: took ${Date.now() - t0} ms`);
    }
  } finally {
    g.acquire = orig.acquire;
    g.markBlocked = orig.markBlocked;
  }
});

// The page load took the rest of the open
// deadline, so the wrapper install got 1 ms and a ready tab closed with EDITOR_TIMEOUT. The page load has its own time
// again and the install has its own limit: the open succeeds and the tab stays.
test("a slow page load does not leave the wrapper install without time", async () => {
  const { Tabs } = await import("../src/tabs.ts");
  const { navGuard } = await import("../src/browser.ts");
  const g = navGuard() as unknown as { acquire: () => Promise<number> };
  const orig = g.acquire.bind(g);
  g.acquire = () => Promise.resolve(0);
  let closed = false;
  const ready = { title: "f – Figma", canvas: true, loginWall: false, uiLoaded: true, apiReady: true };
  const page = {
    on: () => undefined,
    route: () => Promise.resolve(),
    goto: () => new Promise((r) => setTimeout(() => r(null), 300)),
    title: () => Promise.resolve("f – Figma"),
    url: () => "https://www.figma.com/design/ScratchKey00000000000A/x",
    evaluate: (fn: unknown) => {
      if (typeof fn === "function") return Promise.resolve(ready);
      const code = String(fn);
      if (code.includes("loadAllPagesAsync")) return new Promise((r) => setTimeout(() => r(true), 900));
      return new Promise((r) => setTimeout(() => r(true), 25));
    },
    close: () => ((closed = true), Promise.resolve()),
    isClosed: () => closed,
  };
  const t = new Tabs({ newPage: () => Promise.resolve(page) } as never);
  try {
    const r = await t.run("https://www.figma.com/design/ScratchKey00000000000A/x", 1, () => Promise.resolve("read"));
    assert.equal(r.value, "read");
    assert.equal(closed, false);
  } finally {
    g.acquire = orig;
  }
});

// A color value that differs from the stored value by less than 0.5/255 was reported as already
// written and not written. "already" needs the same value; the read back keeps the 8-bit tolerance.
test("variables.setValues writes a color whose alpha differs by 0.001", async () => {
  const { W } = await import("../src/ops.ts");
  const writes: unknown[] = [];
  const values: Record<string, unknown> = { m1: { r: 0.2, g: 0.4, b: 0.6, a: 0.5 } };
  const v = {
    id: "VariableID:1:1",
    name: "Brand/primary",
    resolvedType: "COLOR",
    variableCollectionId: "C:1",
    get valuesByMode() {
      return { ...values };
    },
    setValueForMode(m: string, x: unknown) {
      values[m] = x;
      writes.push(x);
    },
  };
  const figma = {
    variables: {
      getLocalVariablesAsync: () => Promise.resolve([v]),
      getLocalVariableCollectionsAsync: () =>
        Promise.resolve([{ id: "C:1", name: "Brand", modes: [{ modeId: "m1", name: "Web" }] }]),
      getVariableCollectionByIdAsync: () => Promise.resolve({ id: "C:1", modes: [{ modeId: "m1", name: "Web" }] }),
      getVariableByIdAsync: () => Promise.resolve(v),
      createVariableAlias: (a: unknown) => a,
    },
  };
  const AsyncFn = (
    Object.getPrototypeOf(async () => undefined) as {
      constructor: new (...a: string[]) => (f: unknown, p: unknown) => Promise<unknown>;
    }
  ).constructor;
  const run = (value: unknown) =>
    new AsyncFn("figma", "P", W.setValues)(figma, {
      items: [{ variable: "Brand/primary", mode: "Web", value }],
    }) as Promise<{
      written: number;
      already: number;
    }>;
  const r = await run({ r: 0.2, g: 0.4, b: 0.6, a: 0.501 });
  assert.equal(r.written, 1);
  assert.equal(r.already, 0);
  assert.deepEqual(writes, [{ r: 0.2, g: 0.4, b: 0.6, a: 0.501 }]);
  // The same value again: already, no write.
  const r2 = await run({ r: 0.2, g: 0.4, b: 0.6, a: 0.501 });
  assert.equal(r2.already, 1);
  assert.equal(writes.length, 1);
});

// The conflicting pair through the handler variables.setValues: USAGE, no version, no write.
test("variables.setValues handler refuses a conflicting pair before the version save", async () => {
  const { CORE_OPS } = await import("../src/ops.ts");
  const op = CORE_OPS.find((o) => o.id === "variables.setValues")!;
  const KEY = "ScratchFileEEEEEEEEEEE"; // gitleaks:allow (scratch file key)
  const URL0 = `https://www.figma.com/design/${KEY}/scratch`;
  const calls: string[] = [];
  const v = {
    id: "VariableID:1:1",
    name: "Spacing/md",
    resolvedType: "FLOAT",
    variableCollectionId: "C:1",
    valuesByMode: { m1: 8 },
    setValueForMode: () => void calls.push("setValueForMode"),
  };
  const figma = {
    fileKey: KEY,
    loadAllPagesAsync: () => Promise.resolve(),
    saveVersionHistoryAsync: () => (calls.push("saveVersion"), Promise.resolve({ id: "v1" })),
    variables: {
      getLocalVariablesAsync: () => Promise.resolve([v]),
      getLocalVariableCollectionsAsync: () =>
        Promise.resolve([{ id: "C:1", name: "Space", modes: [{ modeId: "m1", name: "Web" }] }]),
      getVariableCollectionByIdAsync: () => Promise.resolve({ id: "C:1", modes: [{ modeId: "m1", name: "Web" }] }),
      getVariableByIdAsync: () => Promise.resolve(v),
      createVariableAlias: (a: unknown) => a,
    },
  };
  const page = {
    url: () => URL0,
    evaluate: async (expr: string | (() => unknown)) => {
      if (typeof expr !== "string") return true;
      if (expr.includes("ORIGIN_REJECTED")) {
        if (expr.includes("saveVersionHistoryAsync")) calls.push("saveVersion");
        const g = globalThis as { figma?: unknown; location?: unknown; __figmaCliPagesLoaded?: unknown };
        g.figma = figma;
        g.location = { origin: "https://www.figma.com" };
        try {
          return (await (0, eval)(expr)) as unknown;
        } finally {
          delete g.figma;
          delete g.location;
          delete g.__figmaCliPagesLoaded;
        }
      }
      if (expr.includes("fileKey")) return KEY;
      return true;
    },
    getByRole: () => ({ count: () => Promise.resolve(0), first: () => ({ count: () => Promise.resolve(0) }) }),
    waitForTimeout: () => Promise.resolve(),
  };
  const tab = { key: KEY, page, info: { fileName: "example scratch (bot)" }, frames: { multiplayer: 0 } };
  const ctx = {
    tabs: {
      run: async (_u: string, _t: number, fn: (t: unknown) => Promise<unknown>) => ({
        value: await fn(tab),
        warm: true,
        queuedMs: 0,
      }),
    },
  };
  await assert.rejects(
    op.run(ctx as never, {
      url: URL0,
      expectFileKey: KEY,
      label: "conflict test",
      write: true,
      items: [
        { variable: "Spacing/md", mode: "Web", value: 16 },
        { variable: "VariableID:1:1", mode: "m1", value: 24 },
      ],
    }),
    { code: "USAGE" },
  );
  assert.deepEqual(calls, []);
});

// An evaluate before the script (wrapper install, page load check, hold) or after it (the count of
// held frames) had no time limit, so a hung page held the file queue. Each has the time limit of the script; on a
// timeout the tab closes and the read fails.
test("a hung wrapper install, hold or count ends within the script limit and closes the tab", async () => {
  for (const hang of ["install", "hold", "count"] as const) {
    const calls: string[] = [];
    let closed = false;
    const page = {
      evaluate: (expr: string) => {
        if (expr.includes("ORIGIN_REJECTED"))
          return (calls.push("script"), Promise.resolve({ fileKey: "K", evalMs: 1, result: 7 }));
        if (expr.includes("commitUndo"))
          return hang === "hold" ? new Promise(() => undefined) : Promise.resolve({ undo: true, hold: true });
        if (expr.includes("__figmaCliGate.count()"))
          return hang === "count"
            ? new Promise(() => undefined)
            : Promise.resolve({ heldMultiplayer: 0, held: 0, dropped: 0 });
        if (expr.includes("__figmaCliPagesLoaded === true")) return Promise.resolve(true);
        // The wrapper install.
        return hang === "install" ? new Promise(() => undefined) : Promise.resolve(true);
      },
      waitForTimeout: () => Promise.resolve(),
      close: () => ((closed = true), Promise.resolve()),
      isClosed: () => closed,
      url: () => "https://www.figma.com/design/ScratchKey00000000000A/x",
    };
    const tab = {
      key: "K",
      page,
      frames: new FrameCounter(),
      rest: { active: false, blocked: [] },
      info: { fileName: "f" },
    } as unknown as Tab;
    const t0 = Date.now();
    await assert.rejects(evalInTab(tab, { code: "return 7;", cls: "read", timeoutSec: 0.05 }), (e: unknown) =>
      ["EDITOR_TIMEOUT", "SCRIPT_ERROR", "READ_VIOLATION"].includes((e as { code?: string }).code ?? ""),
    );
    assert.ok(Date.now() - t0 < 1000, `${hang}: took ${Date.now() - t0} ms`);
    assert.equal(closed, true, hang);
    if (hang !== "count") assert.deepEqual(calls, [], `${hang}: the script must not run`);
  }
});

// With a short open timeout the editor probe used almost all of the deadline; the wrapper install
// then got 1 ms, and a ready tab (also a view-only one) closed with EDITOR_TIMEOUT. The install is not a condition of
// the open: a read installs the wrapper before it holds (evalInTab).
test("open with a short timeout keeps a ready tab when the wrapper install has no time left", async () => {
  const { Tabs } = await import("../src/tabs.ts");
  const { navGuard } = await import("../src/browser.ts");
  const g = navGuard() as unknown as { acquire: () => Promise<number> };
  const orig = g.acquire.bind(g);
  g.acquire = () => Promise.resolve(0);
  let closed = false;
  const ready = { title: "f – Figma", canvas: true, loginWall: false, uiLoaded: true, apiReady: false };
  const page = {
    on: () => undefined,
    route: () => Promise.resolve(),
    goto: () => Promise.resolve(null),
    title: () => Promise.resolve("f – Figma"),
    url: () => "https://www.figma.com/design/ScratchKey00000000000A/x",
    evaluate: (fn: unknown) => {
      // The editor probe answers after 990 ms of the 1 s deadline; the install takes 10 ms.
      if (typeof fn === "function") return new Promise((r) => setTimeout(() => r(ready), 990));
      if (String(fn).includes("loadAllPagesAsync")) return new Promise(() => undefined);
      return new Promise((r) => setTimeout(() => r(true), 10));
    },
    close: () => ((closed = true), Promise.resolve()),
    isClosed: () => closed,
  };
  const t = new Tabs({ newPage: () => Promise.resolve(page) } as never);
  try {
    const r = await t.run("https://www.figma.com/design/ScratchKey00000000000A/x", 1, () => Promise.resolve("shot"));
    assert.equal(r.value, "shot");
    assert.equal(closed, false);
  } finally {
    g.acquire = orig;
  }
});

// A publish code that an older build issued (no owner-word decision in the record) was spent
// by a confirm without words; the spec then asked for the words, so the owner had to plan again.
test("a publish code without the owner-word decision of its plan needs the words before it is used", async () => {
  const { runGate } = await import("../src/ui-ops.ts");
  const { issueCode, consumeCode } = await import("../src/policy.ts");
  const { toolHome } = await import("../src/paths.ts");
  const fsm = await import("node:fs");
  const pathm = await import("node:path");
  const KEY = "ScratchFileEEEEEEEEEEE"; // gitleaks:allow (scratch key)
  const url = `https://www.figma.com/design/${KEY}/x`;
  const page = {
    url: () => url,
    isClosed: () => false,
    waitForTimeout: () => Promise.resolve(),
    getByRole: () => ({ count: () => Promise.resolve(0), first: () => ({ count: () => Promise.resolve(0) }) }),
    evaluate: (e: unknown) => Promise.resolve(typeof e === "string" && e.includes("fileKey") ? KEY : true),
  };
  const confirms: string[] = [];
  const g = {
    action: "library.publish",
    params: () => ({}),
    plan: () => Promise.resolve({ summary: "s", items: [], notes: [], fragile: true, possible: true }),
    confirm: () => (confirms.push("confirm"), Promise.reject(new Error("confirm reached"))),
    close: () => Promise.resolve(),
  };
  const tab = { key: KEY, page, info: { fileName: "example scratch (bot)" } } as never;
  const input = (code: string) => ({ url, confirm: code, expectFileKey: KEY, label: "publish test" });
  // An old record: the fields of a record before the owner-word decision (no needsOwnerWord, no ownerWordDecided).
  const old = issueCode(KEY, "library.publish", {});
  const file = pathm.join(toolHome(), "gates.json");
  const recs = JSON.parse(fsm.readFileSync(file, "utf8")) as Record<string, unknown>[];
  for (const r of recs) if (r["code"] === old.code) delete r["ownerWordDecided"];
  fsm.writeFileSync(file, JSON.stringify(recs));
  await assert.rejects(runGate(tab, input(old.code), g), { code: "CONFIRM_REQUIRED" });
  assert.deepEqual(confirms, []);
  assert.doesNotThrow(() => consumeCode(old.code, KEY, "library.publish", {})); // the code stayed valid
  // A record of this build without removals: no words needed, the confirm runs.
  const now = issueCode(KEY, "library.publish", {});
  await assert.rejects(runGate(tab, input(now.code), g), /confirm reached/);
  assert.deepEqual(confirms, ["confirm"]);
});

// A write or a named read in the same tab (outside its queue: a bridge write saves its
// batch version so) must not end the REST guard of a held read that runs at the same time.
test("a non-held eval during a held read keeps the REST guard on", async () => {
  const { tab, calls } = fakeTab();
  const page = tab.page as unknown as { evaluate: (e: string) => Promise<unknown> };
  const ev = page.evaluate;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let first = true;
  page.evaluate = (e: string) => {
    if (e.includes("ORIGIN_REJECTED") && first) {
      first = false;
      calls.push("script");
      return gate.then(() => ({ fileKey: "K", evalMs: 1, result: 7 }));
    }
    return ev(e);
  };
  const held = evalInTab(tab, { code: "return 7;", cls: "read" });
  while (!calls.includes("script")) await new Promise((r) => setTimeout(r, 1));
  await evalInTab(tab, { code: "return 8;", cls: "write", expectFileKey: "K" });
  release();
  await held;
  assert.ok(calls.includes("count(rest=true)"), `calls: ${calls.join(",")}`);
  assert.equal(calls.at(-1), "close(rest=true)");
});

test("a held read that fails before its close closes its tab with the guard on", async () => {
  const { tab, rest, calls } = fakeTab();
  const page = tab.page as unknown as { evaluate: (e: string) => Promise<unknown> };
  const ev = page.evaluate;
  page.evaluate = (e: string) =>
    e.includes("__figmaCliGate.count()") ? Promise.reject(new Error("page crashed")) : ev(e);
  await assert.rejects(evalInTab(tab, { code: "return 7;", cls: "read" }), /page crashed/);
  assert.equal(rest.active, true);
  assert.equal(calls.at(-1), "close(rest=true)");
});

test("a held read whose tab does not close keeps the guard and stops the daemon", async () => {
  const { failStopped, resetFailStopForTest } = await import("../src/tabs.ts");
  resetFailStopForTest();
  const { tab, rest } = fakeTab();
  const page = tab.page as unknown as { close: () => Promise<void>; isClosed: () => boolean };
  page.close = () => Promise.reject(new Error("close failed"));
  page.isClosed = () => false;
  await assert.rejects(evalInTab(tab, { code: "return 7;", cls: "read" }), { code: "READ_VIOLATION" });
  assert.equal(rest.active, true);
  assert.ok(failStopped() !== undefined, "the daemon stops when the retired tab does not close");
  resetFailStopForTest();
});

test("a non-held eval never turns the REST guard off", async () => {
  const { tab, rest } = fakeTab();
  rest.active = true; // a held read in this tab is closing it now
  await evalInTab(tab, { code: "return 1;", cls: "read", hold: false });
  await evalInTab(tab, { code: "return 1;", cls: "write", expectFileKey: "K" });
  assert.equal(rest.active, true);
});

test("a close that never answers ends within the limit: the daemon stops, the guard stays on", async () => {
  const { failStopped, resetFailStopForTest } = await import("../src/tabs.ts");
  resetFailStopForTest();
  const { tab, rest } = fakeTab();
  const page = tab.page as unknown as { close: () => Promise<void>; isClosed: () => boolean };
  page.close = () => new Promise<void>(() => undefined);
  page.isClosed = () => false;
  const t0 = Date.now();
  await assert.rejects(evalInTab(tab, { code: "return 7;", cls: "read" }), { code: "READ_VIOLATION" });
  assert.ok(Date.now() - t0 < HELD_CLOSE_MS + 1500, `bounded by one close budget: ${Date.now() - t0} ms`);
  assert.equal(rest.active, true);
  assert.ok(failStopped() !== undefined, "the daemon stops when the retired tab does not close");
  resetFailStopForTest();
});

test("every close path of a held read is bounded and stops the daemon", async () => {
  const { failStopped, resetFailStopForTest } = await import("../src/tabs.ts");
  for (const kind of ["holdFails", "violation", "timeout"] as const) {
    resetFailStopForTest();
    const { tab, state } = fakeTab({ holdFails: kind === "holdFails", hang: kind === "timeout" });
    if (kind === "violation") state.heldAtEnd = 1;
    const page = tab.page as unknown as { close: () => Promise<void>; isClosed: () => boolean };
    page.close = () => new Promise<void>(() => undefined);
    page.isClosed = () => false;
    const t0 = Date.now();
    await assert.rejects(evalInTab(tab, { code: "return 7;", cls: "read", timeoutSec: 0.05 }));
    assert.ok(Date.now() - t0 < HELD_CLOSE_MS + 1500, `${kind}: ${Date.now() - t0} ms`);
    assert.ok(failStopped() !== undefined, `${kind}: the daemon stops when the retired tab does not close`);
  }
  resetFailStopForTest();
});

//  (security): a branch URL /design/<main>/branch/<branch>/ is a claim of the client; with the block
// on, the main key of the branch must be proved by REST and equal <main>; without a proof the branch is refused.
test("a branch URL is trusted only with a REST proof of its main key (fail closed)", async () => {
  const { assertNotWorkBranch } = await import("../src/policy.ts");
  const KIT = "WorkKitAAAAAAAAAAAAAAA"; // gitleaks:allow (deny-listed test key)
  const MAIN = "AllowedMainKey00000001";
  // Each case has its own branch key: a proof is kept for the process (the main file of a branch never changes).
  // The branch belongs to the work file, the URL claims an allowed main key: refused.
  await assert.rejects(
    assertNotWorkBranch(MAIN, "BranchOfKit00000000001", () => Promise.resolve(KIT), true),
    {
      code: "DENIED_FILE",
    },
  );
  // The proof names another main file than the URL: refused.
  await assert.rejects(
    assertNotWorkBranch(MAIN, "BranchOther00000000001", () => Promise.resolve("OtherMainKey0000000001"), true),
    { code: "DENIED_FILE" },
  );
  // No proof (no token): refused.
  await assert.rejects(
    assertNotWorkBranch(MAIN, "BranchNoProof000000001", () => Promise.reject(new Error("no REST token")), true),
    { code: "DENIED_FILE" },
  );
  // Proved: passes; the same branch with another claimed main key is refused without a new request.
  let asked = 0;
  await assertNotWorkBranch(MAIN, "BranchProved0000000001", () => (asked++, Promise.resolve(MAIN)), true);
  await assert.rejects(
    assertNotWorkBranch(
      "OtherMainKey0000000001",
      "BranchProved0000000001",
      () => (asked++, Promise.resolve("x")),
      true,
    ),
    { code: "DENIED_FILE" },
  );
  assert.equal(asked, 1);
  // Block off: no proof needed.
  await assertNotWorkBranch(MAIN, "BranchBlockOff00000001", () => Promise.reject(new Error("unused")), false);
});

test("a scratch key as the branch of another main file needs a proof too", async () => {
  const { assertNotWorkBranch } = await import("../src/policy.ts");
  await assert.rejects(
    assertNotWorkBranch(
      "AllowedMainKey00000002",
      "ScratchFileEEEEEEEEEEE",
      () => Promise.reject(new Error("no REST token")),
      true,
    ), // gitleaks:allow (scratch)
    { code: "DENIED_FILE" },
  );
});

test("a file that is not a branch is refused as a branch, also as its own main", async () => {
  const { assertNotWorkBranch } = await import("../src/policy.ts");
  const S = "ScratchFileEEEEEEEEEEE"; // gitleaks:allow (scratch)
  await assert.rejects(
    assertNotWorkBranch(S, S, (k) => Promise.resolve(k), true),
    { code: "DENIED_FILE" },
  );
});

test("two proofs of one branch at the same time send one request", async () => {
  const { assertNotWorkBranch } = await import("../src/policy.ts");
  let asked = 0;
  let release!: (v: string) => void;
  const gate = new Promise<string>((r) => (release = r));
  const resolve = () => (asked++, gate);
  const a = assertNotWorkBranch("AllowedMainKey00000005", "BranchTwice0000000005", resolve, true);
  const b = assertNotWorkBranch("AllowedMainKey00000005", "BranchTwice0000000005", resolve, true);
  release("AllowedMainKey00000005");
  await Promise.all([a, b]);
  assert.equal(asked, 1);
  // A failed proof is not kept: the next call asks again.
  let n = 0;
  await assert.rejects(
    assertNotWorkBranch(
      "AllowedMainKey00000006",
      "BranchFail00000000006",
      () => (n++, Promise.reject(new Error("429"))),
      true,
    ),
    { code: "DENIED_FILE" },
  );
  await assertNotWorkBranch(
    "AllowedMainKey00000006",
    "BranchFail00000000006",
    () => (n++, Promise.resolve("AllowedMainKey00000006")),
    true,
  );
  assert.equal(n, 2);
});

test("each call has its own wait; a short wait does not end the shared proof of another call", async () => {
  const { assertNotWorkBranch } = await import("../src/policy.ts");
  const M = "AllowedMainKey00000007";
  for (const [order, br] of [
    ["short first", "BranchWaitA0000000007"],
    ["long first", "BranchWaitB0000000007"],
  ] as const) {
    let asked = 0;
    // The REST answer comes after 150 ms.
    const resolve = () => (asked++, new Promise<string>((r) => setTimeout(() => r(M), 150)));
    const t0 = Date.now();
    const short = () =>
      assertNotWorkBranch(M, br, resolve, true, 30).then(
        () => ({ ok: true, ms: Date.now() - t0 }),
        (e: unknown) => ({ ok: false, ms: Date.now() - t0, code: (e as { code?: string }).code }),
      );
    const long = () => assertNotWorkBranch(M, br, resolve, true, 5000).then(() => ({ ok: true, ms: Date.now() - t0 }));
    const [s, l] =
      order === "short first"
        ? await Promise.all([short(), long()])
        : await Promise.all([long(), short()]).then(([a, b]) => [b, a] as const);
    assert.equal(asked, 1, order);
    assert.equal(s.ok, false, `${order}: the short wait ends`);
    assert.ok(s.ms < 120, `${order}: the short wait ends at its own limit (${s.ms} ms)`);
    assert.equal(l.ok, true, `${order}: the long wait gets the proof`);
  }
});
