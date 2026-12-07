// Navigation rate guard. Expected values come from the rule: minimum
// interval, a cap in a rolling 10-minute window, no navigation during the cool-down after a CDN block page.
import "./isolate.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { NavGuard, nextSlot, type NavGuardLimits } from "../src/navguard.ts";
import { testRoot } from "../src/paths.ts";

const L: NavGuardLimits = {
  minIntervalMs: 3000,
  windowMs: 600_000,
  maxInWindow: 3,
  cooldownMs: 3_600_000,
  maxWaitMs: 120_000,
};

test("minimum interval between two navigations", () => {
  assert.deepEqual(nextSlot({ times: [] }, 10_000, L), { waitMs: 0 });
  assert.deepEqual(nextSlot({ times: [9_000] }, 10_000, L), { waitMs: 2000 });
  assert.deepEqual(nextSlot({ times: [5_000] }, 10_000, L), { waitMs: 0 });
});

test("cap in the rolling window: wait until the oldest slot leaves; a long wait is refused", () => {
  // 3 navigations at 0, 100 s, 200 s; now 300 s: the oldest leaves the window at 600 s -> wait 300 s > maxWait.
  const r = nextSlot({ times: [0, 100_000, 200_000] }, 300_000, L);
  assert.ok("refuse" in r && r.refuse.code === "BUSY");
  // now 550 s: the next slot is at 600 s -> wait 50 s.
  assert.deepEqual(nextSlot({ times: [0, 100_000, 200_000] }, 550_000, L), { waitMs: 50_000 });
  // Old entries outside the window do not count.
  assert.deepEqual(nextSlot({ times: [0, 1, 2] }, 700_000, L), { waitMs: 0 });
});

test("cool-down after a CDN block: refused, also for a new process; ends after the cool-down", () => {
  const r = nextSlot({ times: [], blockedAt: 1_000_000 }, 1_000_000 + 60_000, L);
  assert.ok("refuse" in r && r.refuse.code === "NAVIGATION_FAILED");
  assert.deepEqual(nextSlot({ times: [], blockedAt: 1_000_000 }, 1_000_000 + 3_600_000, L), { waitMs: 0 });
});

test("NavGuard keeps the state in a file (a new daemon on the profile sees it) and serializes slots", async () => {
  const dir = path.join(testRoot(), `navguard-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "nav-guard.json");
  let now = 1_000_000;
  const waits: number[] = [];
  const sleep = (ms: number) => {
    waits.push(ms);
    now += ms;
    return Promise.resolve();
  };
  try {
    const g = new NavGuard(
      file,
      () => L,
      () => now,
      sleep,
    );
    await Promise.all([g.acquire(), g.acquire()]);
    assert.deepEqual(waits, [3000]);
    assert.equal((fs.statSync(file).mode & 0o777).toString(8), "600");
    const g2 = new NavGuard(
      file,
      () => L,
      () => now,
      sleep,
    );
    assert.equal(g2.read().times.length, 2);
    g2.markBlocked("x.html");
    await assert.rejects(
      new NavGuard(
        file,
        () => L,
        () => now,
        sleep,
      ).acquire(),
      { code: "NAVIGATION_FAILED" },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a CDN block page is saved and stops the navigations of the profile", async () => {
  const { checkCdnBlock, navGuard } = await import("../src/browser.ts");
  const dir = path.join(testRoot(), `cdn-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const old = process.env["FIGMA_HEADLESS_CLI_HOME"];
  process.env["FIGMA_HEADLESS_CLI_HOME"] = dir;
  try {
    await checkCdnBlock({ title: () => Promise.resolve("Figma"), content: () => Promise.resolve("") });
    await assert.rejects(
      checkCdnBlock({
        title: () => Promise.resolve("ERROR: The request could not be satisfied"),
        content: () => Promise.resolve("<html>403 cloudfront</html>"),
      }),
      (e: { code?: string; details?: { blockPage?: string } }) =>
        e.code === "NAVIGATION_FAILED" && fs.readFileSync(e.details?.blockPage ?? "", "utf8").includes("cloudfront"),
    );
    await assert.rejects(navGuard().acquire(), { code: "NAVIGATION_FAILED" });
  } finally {
    if (old === undefined) delete process.env["FIGMA_HEADLESS_CLI_HOME"];
    else process.env["FIGMA_HEADLESS_CLI_HOME"] = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A block recorded while a navigation waits for its slot stops that navigation, and the
// slot write keeps blockedAt.
test("a block recorded during the wait stops the waiting navigation and is kept", async () => {
  const dir = path.join(testRoot(), `navguard-wait-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "nav-guard.json");
  let now = 1_000_000;
  let g: NavGuard | undefined;
  const sleep = (ms: number) => {
    now += ms;
    g?.markBlocked("b.html"); // the first navigation got the block page while this one waited
    return Promise.resolve();
  };
  try {
    g = new NavGuard(
      file,
      () => L,
      () => now,
      sleep,
    );
    fs.writeFileSync(file, JSON.stringify({ times: [now - 1000] }));
    await assert.rejects(g.acquire(), { code: "NAVIGATION_FAILED" });
    assert.equal(typeof g.read().blockedAt, "number");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("check() refuses during the cool-down and takes no slot", () => {
  const dir = path.join(testRoot(), `navguard-check-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "nav-guard.json");
  try {
    const g = new NavGuard(
      file,
      () => L,
      () => 5_000_000,
    );
    g.check();
    assert.equal(g.read().times.length, 0);
    g.markBlocked();
    assert.throws(() => g.check(), { code: "NAVIGATION_FAILED" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A global counter across the profiles of this computer (one IP).
test("two profiles share the global counter: the second navigation waits for the global interval", async () => {
  const dir = path.join(testRoot(), `navguard-global-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  let now = 2_000_000;
  const waits: number[] = [];
  const sleep = (ms: number) => {
    if (ms !== 25) waits.push(ms);
    now += ms;
    return Promise.resolve();
  };
  const G = { minIntervalMs: 10_000, windowMs: 600_000, maxInWindow: 15, cooldownMs: 0, maxWaitMs: 120_000 };
  const global = { file: path.join(dir, "nav-guard-global.json"), limits: () => G };
  try {
    const a = new NavGuard(
      path.join(dir, "a.json"),
      () => L,
      () => now,
      sleep,
      global,
    );
    const b = new NavGuard(
      path.join(dir, "b.json"),
      () => L,
      () => now,
      sleep,
      global,
    );
    await a.acquire();
    await b.acquire(); // own profile is free, the global interval is not
    assert.deepEqual(waits, [10_000]);
    assert.equal((JSON.parse(fs.readFileSync(global.file, "utf8")) as { times: number[] }).times.length, 2);
    // The port lock is free again.
    const { withPortLock, lockPortFor } = await import("../src/navguard.ts");
    assert.equal(
      await withPortLock(
        () => "free",
        () => Promise.resolve(),
        lockPortFor(global.file),
      ),
      "free",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("default limits after the third block: 20 s and 10 per 10 min per profile; global 10 s and 15", async () => {
  const { limitsFromEnv, globalLimitsFromEnv } = await import("../src/navguard.ts");
  const keep = [
    "FIGMA_HEADLESS_CLI_NAV_MIN_MS",
    "FIGMA_HEADLESS_CLI_NAV_MAX_10MIN",
    "FIGMA_HEADLESS_CLI_NAV_GLOBAL_MIN_MS",
    "FIGMA_HEADLESS_CLI_NAV_GLOBAL_MAX_10MIN",
  ].map((k) => [k, process.env[k]] as const);
  for (const [k] of keep) delete process.env[k];
  try {
    assert.equal(limitsFromEnv().minIntervalMs, 20_000);
    assert.equal(limitsFromEnv().maxInWindow, 10);
    assert.equal(globalLimitsFromEnv().minIntervalMs, 10_000);
    assert.equal(globalLimitsFromEnv().maxInWindow, 15);
  } finally {
    for (const [k, v] of keep) if (v !== undefined) process.env[k] = v;
  }
});

// two daemons must never take the same global slot, also after a crash of a lock holder.
// No fixed time (the test failed under load when the holder started after 5 s): the
// holder listens on a free port that the system gives and writes it; the test waits for steps, not for a time.
test("global port lock: another process holds it until it ends; a crashed holder frees it", async () => {
  const { withPortLock } = await import("../src/navguard.ts");
  const { spawn } = await import("node:child_process");
  // A holder process takes a free port, writes it, and lives until it is killed (a crash).
  const child = spawn(process.execPath, [
    "-e",
    `const s = require("node:net").createServer(); s.listen({ port: 0, host: "127.0.0.1", exclusive: true }, () => process.stdout.write(s.address().port + "\\n")); setInterval(() => undefined, 1000)`,
  ]);
  const exited = new Promise<void>((r) => child.once("exit", () => r()));
  try {
    const port = await new Promise<number>((resolve, reject) => {
      let out = "";
      child.stdout.on("data", (d: Buffer) => {
        out += d.toString();
        if (out.includes("\n")) resolve(Number(out.trim()));
      });
      void exited.then(() => reject(new Error(`the holder ended before it listened: ${out}`)));
    });
    assert.ok(port > 0, String(port));
    let blocked = true;
    // The first six attempts run while the holder lives (it is killed only below); later attempts wait until it ended.
    let sleeps = 0;
    let sixRefused!: () => void;
    const refused = new Promise<void>((r) => (sixRefused = r));
    const waiting = withPortLock(
      () => (blocked = false),
      (ms) => {
        if (++sleeps === 6) sixRefused();
        const timer = () => new Promise<void>((r) => setTimeout(r, ms));
        return sleeps >= 6 ? exited.then(timer) : timer();
      },
      port,
    );
    // A lock taken (or a holder that ended) before the sixth refusal fails the test at once instead of a hang.
    await Promise.race([
      refused,
      waiting.then(() => assert.fail("the lock was taken while the holder lived")),
      exited.then(() => assert.fail("the holder ended before the sixth refusal")),
    ]);
    assert.equal(blocked, true, "the lock holds while the holder lives");
    assert.equal(child.kill("SIGKILL"), true, "the holder got the kill signal");
    await waiting;
    assert.equal(blocked, false, "the lock is free after the crash");
  } finally {
    child.kill("SIGKILL");
  }
});

// a crash during a write must not reset the limits; a damaged state refuses.
test("guard state: atomic write; a damaged file refuses instead of resetting", async () => {
  const dir = path.join(testRoot(), `navguard-atomic-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "nav-guard.json");
  try {
    const g = new NavGuard(
      file,
      () => ({ ...L, minIntervalMs: 0 }),
      () => 9_000_000,
    );
    await g.acquire();
    assert.deepEqual(fs.readdirSync(dir), ["nav-guard.json"], "no temp file left");
    fs.writeFileSync(file, ""); // a file emptied by a crash of an old non-atomic writer
    await assert.rejects(g.acquire(), { code: "INTERNAL" });
    assert.throws(() => g.check(), { code: "INTERNAL" });
    fs.rmSync(file);
    await g.acquire(); // missing file = no navigations yet
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// the port lock must guard the global slot across processes. The parent holds
// the lock port; both children start and wait; no slot may be written while the port is held (a missing lock would
// write at once); after the release exactly one child gets the last free slot.
test("two processes, one free global slot: both wait for the lock, then exactly one is granted", async () => {
  const { spawn } = await import("node:child_process");
  const { lockPortFor } = await import("../src/navguard.ts");
  const { fileURLToPath, pathToFileURL } = await import("node:url");
  const netm = await import("node:net");
  const moduleUrl = pathToFileURL(fileURLToPath(new URL("../src/navguard.ts", import.meta.url))).href;
  const dir = path.join(testRoot(), `navguard-2proc-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const global = path.join(dir, "nav-guard-global.json");
  fs.writeFileSync(global, JSON.stringify({ times: [Date.now()] })); // 1 of 2 used: one free slot
  const holder = netm.createServer();
  await new Promise<void>((r) => holder.listen({ port: lockPortFor(global), host: "127.0.0.1", exclusive: true }, r));
  const script = (profile: string) => `
    const { NavGuard, globalLimitsFromEnv } = await import(${JSON.stringify(moduleUrl)});
    const L = { minIntervalMs: 0, windowMs: 600000, maxInWindow: 10, cooldownMs: 0, maxWaitMs: 120000 };
    const g = new NavGuard(${JSON.stringify(profile)}, () => L, Date.now, undefined, { file: ${JSON.stringify(global)}, limits: globalLimitsFromEnv });
    g.onLockWait = () => console.log("waiting");
    console.log("ready");
    try { await g.acquire(); console.log("granted"); } catch (e) { console.log("refused " + e.code); }`;
  const env = {
    ...process.env,
    FIGMA_HEADLESS_CLI_NAV_GLOBAL_MIN_MS: "0",
    FIGMA_HEADLESS_CLI_NAV_GLOBAL_MAX_10MIN: "2",
  };
  let waiting = 0;
  let early = 0;
  let released = false;
  const runOne = (profile: string) =>
    new Promise<string>((resolve) => {
      const c = spawn(process.execPath, ["--input-type=module", "-e", script(profile)], { env });
      let out = "";
      let err = "";
      c.stdout.on("data", (d: Buffer) => {
        const t = d.toString();
        out += t;
        if (t.includes("waiting")) waiting++;
        if (!released && (t.includes("granted") || t.includes("refused"))) early++;
      });
      c.stderr.on("data", (d: Buffer) => (err += d.toString()));
      c.on("close", (code) =>
        resolve(out.replace(/ready|waiting/g, "").trim() || `no result (exit ${String(code)}): ${err.slice(0, 300)}`),
      );
    });
  try {
    const p = Promise.all([runOne(path.join(dir, "a.json")), runOne(path.join(dir, "b.json"))]);
    // Release the port only after both children met the busy lock (their first lock attempt failed).
    for (let i = 0; i < 400 && waiting < 2; i++) await new Promise((r) => setTimeout(r, 25));
    if (waiting < 2) {
      holder.close();
      assert.fail(`both children must wait for the lock; outputs: ${(await p).join(" | ")}`);
    }
    assert.equal(early, 0, "no child got a result while the lock port was held");
    assert.equal(
      (JSON.parse(fs.readFileSync(global, "utf8")) as { times: number[] }).times.length,
      1,
      "no slot is written while the lock port is held",
    );
    released = true;
    await new Promise<void>((r) => holder.close(() => r()));
    const results = await p;
    assert.deepEqual([...results].sort(), ["granted", "refused BUSY"], results.join(" | "));
    assert.equal((JSON.parse(fs.readFileSync(global, "utf8")) as { times: number[] }).times.length, 2);
  } finally {
    holder.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// a failed write after a partial write keeps the old state (temp file + rename).
test("a write that fails after a partial write keeps the old guard state", async (t) => {
  const dir = path.join(testRoot(), `navguard-partial-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "nav-guard.json");
  fs.writeFileSync(file, JSON.stringify({ times: [1, 2, 3] }));
  const real = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    void rest;
    real(p, "{"); // partial content, then the crash
    throw new Error("ENOSPC");
  });
  try {
    const g = new NavGuard(
      file,
      () => ({ ...L, minIntervalMs: 0 }),
      () => 9_000_000,
    );
    assert.throws(() => g.markBlocked());
    t.mock.restoreAll();
    assert.deepEqual(g.read().times, [1, 2, 3]);
  } finally {
    t.mock.restoreAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// every process that shares a global file uses the same lock port (no port from the environment).
test("the lock port follows the global file path", async () => {
  const { lockPortFor } = await import("../src/navguard.ts");
  const prev = process.env["FIGMA_HEADLESS_CLI_NAV_LOCK_PORT"];
  process.env["FIGMA_HEADLESS_CLI_NAV_LOCK_PORT"] = "47392"; // ignored
  try {
    const a = lockPortFor("/x/.cache/figma-headless-cli/nav-guard-global.json");
    assert.equal(lockPortFor("/x/.cache/figma-headless-cli/nav-guard-global.json"), a);
    assert.ok(a >= 40000 && a < 50000);
    assert.notEqual(a, 47392);
  } finally {
    if (prev === undefined) delete process.env["FIGMA_HEADLESS_CLI_NAV_LOCK_PORT"];
    else process.env["FIGMA_HEADLESS_CLI_NAV_LOCK_PORT"] = prev;
  }
});

// With a short open timeout the title read of a CloudFront 403 page
// did not come in time, so the block was not recorded and the next navigation went out at once. The 403 answer of
// CloudFront itself (status and server header of the navigation) records the block, without the title.
test("a CloudFront 403 answer records the block also when the title is late", async () => {
  const { checkCdnBlock, navGuard } = await import("../src/browser.ts");
  const dir = path.join(testRoot(), `cdn-late-title-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const old = process.env["FIGMA_HEADLESS_CLI_HOME"];
  process.env["FIGMA_HEADLESS_CLI_HOME"] = dir;
  try {
    const late = {
      title: () => new Promise<string>(() => undefined),
      content: () => Promise.resolve("<html>403</html>"),
    };
    const resp = { status: () => 403, headers: () => ({ server: "CloudFront", "x-cache": "Error from cloudfront" }) };
    await assert.rejects(checkCdnBlock(late, 5, resp), { code: "NAVIGATION_FAILED" });
    await assert.rejects(navGuard().acquire(), { code: "NAVIGATION_FAILED" });
  } finally {
    if (old === undefined) delete process.env["FIGMA_HEADLESS_CLI_HOME"];
    else process.env["FIGMA_HEADLESS_CLI_HOME"] = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The block was recorded only after the title and HTML reads, which together could pass the
// deadline. A CloudFront 403 answer records the block at once, before any page read.
test("a CloudFront 403 records the block before any page read", async () => {
  const { checkCdnBlock, navGuard } = await import("../src/browser.ts");
  const dir = path.join(testRoot(), `cdn-before-read-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const old = process.env["FIGMA_HEADLESS_CLI_HOME"];
  process.env["FIGMA_HEADLESS_CLI_HOME"] = dir;
  try {
    let blockedAtFirstRead: boolean | undefined;
    const g = navGuard();
    const page = {
      title: () => {
        blockedAtFirstRead = (() => {
          try {
            g.check();
            return false;
          } catch {
            return true;
          }
        })();
        return Promise.resolve("ERROR: The request could not be satisfied");
      },
      content: () => Promise.resolve("<html>403</html>"),
    };
    const resp = { status: () => 403, headers: () => ({ server: "CloudFront" }) };
    await assert.rejects(checkCdnBlock(page, 1000, resp), { code: "NAVIGATION_FAILED" });
    // A 403 answer reads no page at all, and the block is recorded.
    assert.equal(blockedAtFirstRead, undefined);
    assert.throws(() => g.check(), { code: "NAVIGATION_FAILED" });
  } finally {
    if (old === undefined) delete process.env["FIGMA_HEADLESS_CLI_HOME"];
    else process.env["FIGMA_HEADLESS_CLI_HOME"] = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// (1) after a CloudFront 403 the title and HTML reads still used the rest of the deadline;
// (2) when DOMContentLoaded came after the deadline, page.goto failed before the answer was checked and no block was
// recorded. The block is recorded from the response event of the navigation, and a 403 answer reads no page.
test("a 403 response records the block also when goto fails; no page read after it", async () => {
  const { gotoFigma, navGuard } = await import("../src/browser.ts");
  const dir = path.join(testRoot(), `cdn-goto-failure-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const old = process.env["FIGMA_HEADLESS_CLI_HOME"];
  process.env["FIGMA_HEADLESS_CLI_HOME"] = dir;
  try {
    const g = navGuard() as unknown as { acquire: () => Promise<number> };
    const acq = g.acquire;
    g.acquire = () => Promise.resolve(0);
    const listeners: ((r: unknown) => void)[] = [];
    const reads: string[] = [];
    const resp = {
      status: () => 403,
      headers: () => ({ server: "CloudFront" }),
      request: () => ({ isNavigationRequest: () => true }),
      frame: () => "main",
    };
    const page = {
      mainFrame: () => "main",
      on: (_e: string, f: (r: unknown) => void) => void listeners.push(f),
      off: () => undefined,
      goto: () => {
        for (const f of listeners) f(resp);
        return Promise.reject(new Error("Timeout 1000ms exceeded"));
      },
      title: () => (reads.push("title"), Promise.resolve("")),
      content: () => (reads.push("html"), Promise.resolve("")),
    };
    await assert.rejects(gotoFigma(page as never, "https://www.figma.com/design/ScratchKey00000000000A/x", 1000), {
      code: "NAVIGATION_FAILED",
    });
    g.acquire = acq;
    await assert.rejects(navGuard().acquire(), { code: "NAVIGATION_FAILED" });
    // No title read; the HTML is saved best effort.
    assert.ok(!reads.includes("title"), reads.join(","));
  } finally {
    if (old === undefined) delete process.env["FIGMA_HEADLESS_CLI_HOME"];
    else process.env["FIGMA_HEADLESS_CLI_HOME"] = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// (1) a failed write of the block (a full disk) threw out of the Playwright event handler and
// stopped the process; (2) a 403 answer no longer saved the block page HTML for the owner. The handler never throws; a
// 403 answer saves the HTML within the rest of the time (best effort) and names it.
test("the 403 handler never throws; the block page is saved when it can be read", async () => {
  const { gotoFigma, navGuard } = await import("../src/browser.ts");
  const dir = path.join(testRoot(), `cdn-save-block-page-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const old = process.env["FIGMA_HEADLESS_CLI_HOME"];
  process.env["FIGMA_HEADLESS_CLI_HOME"] = dir;
  try {
    const g = navGuard() as unknown as { acquire: () => Promise<number>; markBlocked: (p?: string) => void };
    const acq = g.acquire;
    const mark = g.markBlocked.bind(g);
    g.acquire = () => Promise.resolve(0);
    const listeners: ((r: unknown) => void)[] = [];
    const resp = {
      status: () => 403,
      headers: () => ({ server: "CloudFront" }),
      request: () => ({ isNavigationRequest: () => true }),
      frame: () => "main",
    };
    const page = {
      mainFrame: () => "main",
      on: (_e: string, f: (r: unknown) => void) => void listeners.push(f),
      off: () => undefined,
      goto: () => {
        for (const f of listeners) f(resp);
        return Promise.resolve(resp);
      },
      title: () => Promise.resolve("ERROR: The request could not be satisfied"),
      content: () => Promise.resolve("<html>cloudfront 403</html>"),
    };
    // (1) the write of the block fails once: no throw out of the handler, the call still fails as a block.
    let fails = 1;
    g.markBlocked = (p?: string) => {
      if (fails-- > 0) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      mark(p);
    };
    const e = await gotoFigma(page as never, "https://www.figma.com/design/ScratchKey00000000000A/x", 1000).then(
      () => undefined,
      (x: unknown) => x as { code?: string; details?: { blockPage?: string } },
    );
    assert.equal(e?.code, "NAVIGATION_FAILED");
    // (2) the block page is saved and named.
    assert.ok(
      e?.details?.blockPage !== undefined && fs.readFileSync(e.details.blockPage, "utf8").includes("cloudfront"),
    );
    g.acquire = acq;
    g.markBlocked = mark;
    await assert.rejects(navGuard().acquire(), { code: "NAVIGATION_FAILED" });
  } finally {
    if (old === undefined) delete process.env["FIGMA_HEADLESS_CLI_HOME"];
    else process.env["FIGMA_HEADLESS_CLI_HOME"] = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
