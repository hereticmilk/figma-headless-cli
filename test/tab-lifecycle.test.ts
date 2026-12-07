// A held read uses its
// tab one time, each page call has a time limit, a page that does not close stops the daemon (fail-stop), and the first
// error of a call stays its error. Fake pages, no browser.
import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { GATE_INSTALL } from "../src/editgate.ts";
import { CliFailure } from "../src/errors.ts";
import * as tabsMod from "../src/tabs.ts";
import { evalInTab, HELD_CLOSE_MS, Tabs } from "../src/tabs.ts";
import { DAEMON_PROTOCOL as DAEMON_PROTOCOL_NOW } from "../src/daemon-file.ts";

type FailStopApi = {
  onFailStop(fn: (reason: string) => void): void;
  failStopped(): string | undefined;
  resetFailStopForTest(): void;
};
const fs = tabsMod as unknown as FailStopApi;

function page(opts: { closeHangs?: boolean; gateHangs?: boolean; heldAtEnd?: number; onHold?: () => void } = {}) {
  let closed = false;
  const calls: string[] = [];
  const ready = { title: "f – Figma", canvas: true, loginWall: false, uiLoaded: true, apiReady: true };
  return {
    calls,
    on: () => undefined,
    route: () => Promise.resolve(),
    goto: () => Promise.resolve(null),
    title: () => Promise.resolve("f – Figma"),
    url: () => "https://www.figma.com/design/ScratchKey00000000000A/x",
    waitForTimeout: () => Promise.resolve(),
    evaluate: (e: unknown) => {
      if (typeof e === "function") return Promise.resolve(ready);
      const x = String(e);
      if (x === GATE_INSTALL) {
        calls.push("gate");
        return opts.gateHangs === true && calls.filter((c) => c === "gate").length > 1
          ? new Promise(() => undefined)
          : Promise.resolve(true);
      }
      if (x.includes("commitUndo")) {
        calls.push("hold");
        opts.onHold?.();
        return Promise.resolve({ undo: true, hold: true });
      }
      if (x.includes("__figmaCliGate.count()")) {
        const h = opts.heldAtEnd ?? 0;
        return Promise.resolve({ heldMultiplayer: h, held: h, dropped: 0 });
      }
      if (x.includes("ORIGIN_REJECTED"))
        return Promise.resolve({ fileKey: "ScratchKey00000000000A", evalMs: 1, result: 7 });
      return Promise.resolve(true);
    },
    close: () => {
      calls.push("close");
      if (opts.closeHangs === true) return new Promise<void>(() => undefined);
      closed = true;
      return Promise.resolve();
    },
    isClosed: () => closed,
  };
}

async function openTab(p: ReturnType<typeof page>) {
  const { navGuard } = await import("../src/browser.ts");
  const g = navGuard() as unknown as { acquire: () => Promise<number> };
  g.acquire = () => Promise.resolve(0);
  const t = new Tabs({ newPage: () => Promise.resolve(p) } as never);
  const url = "https://www.figma.com/design/ScratchKey00000000000A/x";
  const tab = (await t.run(url, 5, (x) => Promise.resolve(x))).value;
  return { t, tab, url };
}

void test("a held read removes its tab from the map of Tabs before the hold; the next command opens a new tab", async () => {
  fs.resetFailStopForTest();
  let inMapAtHold: boolean | undefined;
  const p = page({ onHold: () => (inMapAtHold = t.list().some((x) => x.page === (p as unknown))) });
  const { t, tab } = await openTab(p);
  assert.equal(t.list().length, 1);
  await evalInTab(tab, { code: "return 7;", cls: "read" });
  assert.equal(inMapAtHold, false, "the tab is not in the map while the hold is on");
  assert.equal(t.list().length, 0);
});

void test("a tab that does not close stops the daemon; no new call starts; the first error stays with the close status", async () => {
  fs.resetFailStopForTest();
  const reasons: string[] = [];
  fs.onFailStop((r) => reasons.push(r));
  const p = page({ closeHangs: true, heldAtEnd: 1 });
  const { t, tab, url } = await openTab(p);
  const t0 = Date.now();
  const err = await evalInTab(tab, { code: "return 7;", cls: "read" }).then(
    () => undefined,
    (e: unknown) => e,
  );
  assert.ok(Date.now() - t0 < HELD_CLOSE_MS + 1500, "bounded by the close limit");
  assert.ok(err instanceof CliFailure && err.code === "READ_VIOLATION", String(err));
  assert.match(err.message, /edit frames|Node-change frames/, "the first error (the violation), not the close");
  assert.equal((err.details as { tabClosed?: boolean } | undefined)?.tabClosed, false);
  assert.equal(reasons.length, 1);
  assert.ok(fs.failStopped() !== undefined);
  await assert.rejects(
    async () => t.run(url, 5, () => Promise.resolve(1)),
    (e: unknown) =>
      e instanceof CliFailure && e.code === "BUSY" && (e.details as { failStop?: string })?.failStop !== undefined,
  );
  fs.resetFailStopForTest();
});

void test("the wrapper install of a command has a time limit; the hung tab is closed", async () => {
  fs.resetFailStopForTest();
  const p = page({ gateHangs: true });
  const { t, tab } = await openTab(p);
  const t0 = Date.now();
  await assert.rejects(
    evalInTab(tab, { code: "return 1;", cls: "write", expectFileKey: "ScratchKey00000000000A", timeoutSec: 0.1 }),
    (e: unknown) => e instanceof CliFailure && e.code === "EDITOR_TIMEOUT",
  );
  assert.ok(Date.now() - t0 < 2000, `${Date.now() - t0} ms`);
  assert.ok(p.calls.includes("close"));
  assert.equal(t.list().length, 0);
});

void test("a command that waited in the queue does not start after a fail-stop", async () => {
  fs.resetFailStopForTest();
  const p = page();
  const { t, url } = await openTab(p);
  let release!: () => void;
  const first = t.run(url, 5, () => new Promise<void>((r) => (release = r)));
  const second = t
    .run(url, 5, () => Promise.resolve("ran"))
    .then(
      (v) => v,
      (e: unknown) =>
        e instanceof CliFailure
          ? `${e.code} ${String((e.details as { failStop?: string })?.failStop !== undefined)}`
          : "other",
    );
  while (typeof release !== "function") await new Promise((r) => setTimeout(r, 1));
  tabsMod.failStop("test: a page did not close");
  release();
  await first;
  assert.equal(await second, "BUSY true");
  fs.resetFailStopForTest();
});

void test("file.reload closes the old tab within the limit; a hung close stops the daemon", async () => {
  fs.resetFailStopForTest();
  const old = page({ closeHangs: true });
  const fresh = page();
  const pages = [old, fresh];
  const { navGuard } = await import("../src/browser.ts");
  const g = navGuard() as unknown as { acquire: () => Promise<number>; check: () => void };
  g.acquire = () => Promise.resolve(0);
  g.check = () => undefined;
  const t = new Tabs({ newPage: () => Promise.resolve(pages.shift()) } as never);
  const url = "https://www.figma.com/design/ScratchKey00000000000A/x";
  await t.run(url, 5, () => Promise.resolve(1));
  const t0 = Date.now();
  await t.run(url, 5, () => Promise.resolve(2), { reload: true }).catch(() => undefined);
  assert.ok(Date.now() - t0 < HELD_CLOSE_MS + 1500, `${Date.now() - t0} ms`);
  assert.ok(fs.failStopped() !== undefined);
  fs.resetFailStopForTest();
});

void test("a write timeout whose tab does not close says so in the details", async () => {
  fs.resetFailStopForTest();
  const p = page({ closeHangs: true });
  const { tab } = await openTab(p);
  const ev = p.evaluate;
  p.evaluate = (e: unknown) => (String(e).includes("ORIGIN_REJECTED") ? new Promise(() => undefined) : ev(e));
  const err = await evalInTab(tab, {
    code: "while(true){}",
    cls: "write",
    expectFileKey: "ScratchKey00000000000A",
    timeoutSec: 0.05,
  }).then(
    () => undefined,
    (e: unknown) => e,
  );
  assert.ok(err instanceof CliFailure && err.code === "SCRIPT_ERROR", String(err));
  assert.equal((err.details as { tabClosed?: boolean } | undefined)?.tabClosed, false);
  assert.doesNotMatch(err.message, /tab closed/);
  fs.resetFailStopForTest();
});

void test("every BUSY of a stopping daemon carries failStop after a fail-stop (the client then does not send again)", async () => {
  fs.resetFailStopForTest();
  const { stoppingBusy } = (await import("../src/daemon.ts")) as unknown as { stoppingBusy: () => CliFailure };
  assert.equal((stoppingBusy().details as { failStop?: string }).failStop, undefined, "a normal stop: no failStop");
  tabsMod.failStop("test: a tab did not close");
  const e = stoppingBusy();
  assert.equal(e.code, "BUSY");
  assert.equal((e.details as { draining?: boolean }).draining, true);
  assert.equal((e.details as { failStop?: string }).failStop, "test: a tab did not close");
  fs.resetFailStopForTest();
});

void test("a client refuses a daemon of protocol 2 (a daemon without failStop in its BUSY)", async () => {
  const { assertSameConfig } = await import("../src/client.ts");
  const { DAEMON_PROTOCOL } = await import("../src/daemon-file.ts");
  assert.ok(DAEMON_PROTOCOL >= 3, `protocol ${DAEMON_PROTOCOL}`);
  assert.throws(
    () =>
      assertSameConfig(
        { pid: 1, port: 1, token: "t", startedAt: "", idleStopSec: 60, protocol: 2 },
        "/tools/figma_set_fills",
        "h",
      ),
    (e: unknown) => e instanceof CliFailure && e.code === "CONFIG_MISMATCH",
  );
});

void test("after a fail-stop a client of another protocol gets no draining (it would send the call again)", async () => {
  fs.resetFailStopForTest();
  const { stoppingBusy } = (await import("../src/daemon.ts")) as unknown as {
    stoppingBusy: (clientProtocol?: string) => CliFailure;
  };
  tabsMod.failStop("test");
  const old = stoppingBusy("2").details as { draining?: boolean; failStop?: string };
  assert.equal(old.draining, undefined);
  assert.equal(old.failStop, "test");
  assert.equal((stoppingBusy(String(DAEMON_PROTOCOL_NOW)).details as { draining?: boolean }).draining, true);
  assert.equal((stoppingBusy(undefined).details as { draining?: boolean }).draining, true);
  fs.resetFailStopForTest();
});

void test("a client of another protocol gets no draining at any stop", async () => {
  fs.resetFailStopForTest();
  const { stoppingBusy } = (await import("../src/daemon.ts")) as unknown as {
    stoppingBusy: (clientProtocol?: string) => CliFailure;
  };
  assert.equal((stoppingBusy("2").details as { draining?: boolean }).draining, undefined);
  assert.equal((stoppingBusy(String(DAEMON_PROTOCOL_NOW)).details as { draining?: boolean }).draining, true);
});

// A failed open closed its new page without a limit, so a page that did not
// answer the close held the file queue. The close has the limit HELD_CLOSE_MS; a page that does not close stops the
// daemon; the call keeps the error of the open.
void test("a failed open closes its page within the limit; a hung close stops the daemon", async () => {
  fs.resetFailStopForTest();
  const { navGuard } = await import("../src/browser.ts");
  const g = navGuard() as unknown as { acquire: () => Promise<number> };
  g.acquire = () => Promise.resolve(0);
  const p = page({ closeHangs: true });
  // The editor probe shows a login wall: the open fails at once.
  p.evaluate = (e: unknown) =>
    typeof e === "function"
      ? Promise.resolve({ title: "f – Figma", canvas: false, loginWall: true, uiLoaded: true, apiReady: false })
      : Promise.resolve(true);
  const t = new Tabs({ newPage: () => Promise.resolve(p) } as never);
  const t0 = Date.now();
  const err = await t
    .run("https://www.figma.com/design/ScratchKey00000000000A/x", 5, (x) => Promise.resolve(x))
    .then(
      () => undefined,
      (e: unknown) => e,
    );
  assert.ok(err instanceof CliFailure && err.code !== "BUSY", String(err));
  assert.ok(Date.now() - t0 < HELD_CLOSE_MS + 3000, `${Date.now() - t0} ms`);
  assert.ok(p.calls.includes("close"));
  assert.ok(fs.failStopped() !== undefined, "a page that does not close stops the daemon");
  fs.resetFailStopForTest();
});

// A warm tab opened by the short URL of a branch was used again for its
// canonical URL, so snapshot.save kept giving USAGE ("open the canonical URL"). A canonical request over a short tab
// opens the canonical URL.
void test("a canonical branch URL over a warm short-URL tab opens the canonical URL", async () => {
  fs.resetFailStopForTest();
  const { navGuard } = await import("../src/browser.ts");
  const g = navGuard() as unknown as { acquire: () => Promise<number>; check: () => void };
  g.acquire = () => Promise.resolve(0);
  g.check = () => undefined;
  const opened: string[] = [];
  const mk = () => {
    const p = page();
    let at = "";
    (p as unknown as { goto: (u: string) => Promise<null> }).goto = (u) => (
      (at = u),
      opened.push(u),
      Promise.resolve(null)
    );
    p.url = () => at;
    return p;
  };
  const t = new Tabs({ newPage: () => Promise.resolve(mk()) } as never);
  const BR = "BranchKey0000000000002";
  const short = `https://www.figma.com/design/${BR}/x`;
  const canonical = `https://www.figma.com/design/ScratchKey00000000000A/branch/${BR}/x`;
  await t.run(short, 5, (x) => Promise.resolve(x));
  // an operation that does not need the canonical URL (file.pages) keeps the warm short tab, so it
  // does not spend a navigation of the rate guard.
  const plain = await t.run(canonical, 5, (x) => Promise.resolve(x.page.url()));
  assert.equal(plain.warm, true);
  assert.equal(opened.length, 1);
  const r = await t.run(canonical, 5, (x) => Promise.resolve(x.page.url()), { canonical: true });
  assert.match(r.value, new RegExp(`/design/ScratchKey00000000000A/branch/${BR}/`));
  assert.equal(r.warm, false);
  assert.equal(opened.length, 2);
  assert.match(opened[1] ?? "", /\/branch\//);
  // A short request over a canonical tab keeps the warm tab.
  const again = await t.run(short, 5, (x) => Promise.resolve(x.page.url()));
  assert.equal(again.warm, true);
});

// A branch opened by its short URL gave DENIED_FILE ("open the canonical URL") to a write or
// a gate by its canonical URL, because the warm short tab served them. A write (input write: true) and a gate open the
// canonical URL over a short tab, as snapshot.save does; a canonical tab serves a later short request (one identity).
void test("a write and a gate by the canonical branch URL over a warm short-URL tab open the canonical URL", async () => {
  fs.resetFailStopForTest();
  const { navGuard } = await import("../src/browser.ts");
  const { inTab } = await import("../src/ops.ts");
  const { GATE_OPS } = await import("../src/ui-ops.ts");
  const g = navGuard() as unknown as { acquire: () => Promise<number>; check: () => void };
  g.acquire = () => Promise.resolve(0);
  g.check = () => undefined;
  const BR = "BranchKey0000000000003";
  const short = `https://www.figma.com/design/${BR}/x`;
  const canonical = `https://www.figma.com/design/ScratchKey00000000000A/branch/${BR}/x`;
  for (const kind of ["write", "gate"] as const) {
    const opened: string[] = [];
    const mk = () => {
      const p = page();
      let at = "";
      (p as unknown as { goto: (u: string) => Promise<null> }).goto = (u) => (
        (at = u),
        opened.push(u),
        Promise.resolve(null)
      );
      p.url = () => at;
      return p;
    };
    const t = new Tabs({ newPage: () => Promise.resolve(mk()) } as never);
    const ctx = { tabs: t } as never;
    await t.run(short, 5, (x) => Promise.resolve(x));
    let seen = "";
    if (kind === "write") {
      await inTab(ctx, { url: canonical, write: true }, (x) => Promise.resolve((seen = x.page.url())));
    } else {
      const op = GATE_OPS.find((o) => o.id === "version.restore");
      assert.ok(op !== undefined);
      // No label: runGate refuses with USAGE after the tab is ready; the URL of that tab is what the gate would check.
      const orig = t.run.bind(t);
      t.run = ((u: string, s: number, fn: (tab: never) => Promise<unknown>, o: never) =>
        orig(u, s, (tab) => ((seen = (tab as { page: { url(): string } }).page.url()), fn(tab as never)), o)) as never;
      await assert.rejects(op.run(ctx, { url: canonical, plan: true }), (e: unknown) => e instanceof CliFailure);
      const canonicalTabUrl = seen;
      assert.match(canonicalTabUrl, new RegExp(`/design/ScratchKey00000000000A/branch/${BR}/`));
      seen = "";
      await assert.rejects(op.run(ctx, { url: short, plan: true }), (e: unknown) => e instanceof CliFailure);
      assert.equal(seen, canonicalTabUrl, "a gate by its short URL reuses the already open canonical tab");
    }
    assert.match(seen, new RegExp(`/design/ScratchKey00000000000A/branch/${BR}/`), kind);
    assert.equal(opened.length, 2, kind);
    // The reverse: a short request (read, write) over the canonical tab keeps the warm canonical tab.
    const back = await inTab(ctx, { url: short, write: true }, (x) => Promise.resolve(x.page.url()));
    assert.equal(back.warm, true, kind);
    assert.match(String(back.data), /\/branch\//, kind);
    assert.equal(opened.length, 2, kind);
  }
});

// EvalInTab asks beforeSend just before each send of the script (also a
// retry); a refusal there sends no script.
void test("evalInTab sends no script when beforeSend refuses", async () => {
  fs.resetFailStopForTest();
  const p = page();
  const { tab } = await openTab(p);
  const sent: string[] = [];
  const ev = p.evaluate;
  p.evaluate = (e: unknown) => {
    if (String(e).includes("ORIGIN_REJECTED")) sent.push("script");
    return ev(e);
  };
  await assert.rejects(
    evalInTab(tab, {
      code: "return 1;",
      cls: "write",
      expectFileKey: "ScratchKey00000000000A",
      beforeSend: () => {
        throw new CliFailure("BUSY", "the call ended");
      },
    }),
    { code: "BUSY" },
  );
  assert.deepEqual(sent, []);
});

// A fail-stop does not end an operation that runs, so file create clicked
// "Design" while the daemon stopped. No interface click and no write script starts after a fail-stop.
void test("no click and no write script after a fail-stop", async () => {
  const { safeClick } = await import("../src/commands.ts");
  fs.resetFailStopForTest();
  const clicks: string[] = [];
  const loc = {
    evaluate: () => Promise.resolve("Design"),
    click: () => (clicks.push("Design"), Promise.resolve()),
  };
  tabsMod.failStop("test: a tab did not close");
  try {
    await assert.rejects(safeClick(loc as never, "Design"), { code: "BUSY" });
    assert.deepEqual(clicks, []);
  } finally {
    fs.resetFailStopForTest();
  }
  const p = page();
  const { tab } = await openTab(p);
  const sent: string[] = [];
  const ev = p.evaluate;
  p.evaluate = (e: unknown) => {
    if (String(e).includes("ORIGIN_REJECTED")) sent.push("script");
    return ev(e);
  };
  tabsMod.failStop("test: a tab did not close");
  try {
    await assert.rejects(evalInTab(tab, { code: "return 1;", cls: "write", expectFileKey: "ScratchKey00000000000A" }), {
      code: "BUSY",
    });
    assert.deepEqual(sent, []);
  } finally {
    fs.resetFailStopForTest();
  }
});

// WithWrite (and a gate) read the file key of the page with
// page.evaluate without a limit, so an editor that stopped to answer held the file queue. The read has the limit
// HELD_CLOSE_MS; on a timeout the tab closes and the call fails.
void test("a page that does not answer the file key read is closed within the limit", async () => {
  fs.resetFailStopForTest();
  const { pageFileKey } = await import("../src/tabs.ts");
  const p = page();
  const { t, tab } = await openTab(p);
  p.evaluate = (e: unknown) =>
    String(e).includes("figma.fileKey") ? new Promise(() => undefined) : Promise.resolve(true);
  const t0 = Date.now();
  await assert.rejects(pageFileKey(tab), { code: "EDITOR_TIMEOUT" });
  assert.ok(Date.now() - t0 < HELD_CLOSE_MS + 2000, `${Date.now() - t0} ms`);
  assert.ok(p.calls.includes("close"));
  assert.equal(t.list().length, 0);
});

// The client left while the browser installed the wrapper, after the check before the save;
// the save script still went out. No write script (a version save is one) is sent after the client of the request left.
void test("no write script after the client of the request left", async () => {
  fs.resetFailStopForTest();
  const { withRequest } = await import("../src/caller.ts");
  const p = page();
  const { tab } = await openTab(p);
  const sent: string[] = [];
  const ev = p.evaluate;
  p.evaluate = (e: unknown) => {
    if (String(e).includes("ORIGIN_REJECTED")) sent.push("script");
    return ev(e);
  };
  await assert.rejects(
    withRequest({ gone: true }, () =>
      evalInTab(tab, { code: "return 1;", cls: "write", expectFileKey: "ScratchKey00000000000A" }),
    ),
    { code: "BUSY" },
  );
  assert.deepEqual(sent, []);
});
