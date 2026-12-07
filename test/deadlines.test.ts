// One deadline per operation: gate polls, the REST
// reader and the navigation guard.
import "./isolate.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { assertPollTime, fetchJsonWith, pollUntil } from "../src/gate-check.ts";
import { outsidePoll, pollDeadline } from "../src/deadline.ts";
import { NavGuard, withPortLock, type NavGuardLimits } from "../src/navguard.ts";
import { safeClick } from "../src/commands.ts";
import net from "node:net";
import type { Locator } from "playwright-core";
import { testRoot } from "../src/paths.ts";

test("pollUntil: a read that starts after the poll deadline does not run; the poll ends with the last value", async () => {
  let t = 0;
  const clock = { now: () => t, sleep: (ms: number) => ((t += ms), Promise.resolve()) };
  let second = 0;
  const v = await pollUntil(
    async () => {
      t += 121_000; // the first read of a pass takes longer than the poll budget
      assertPollTime("the variables read"); // the next read of the same pass must not start
      second++;
      return await Promise.resolve("x");
    },
    () => false,
    { timeoutMs: 120_000, intervalMs: 5_000, ...clock },
    (e) => `read failed: ${e instanceof Error ? e.message : String(e)}`,
  );
  assert.equal(second, 0);
  assert.equal(v.ok, false);
  assert.equal(v.tries, 1);
  assert.match(v.value, /poll deadline/);
});

test("pollUntil: never sleeps past the deadline", async () => {
  let t = 0;
  const waits: number[] = [];
  const v = await pollUntil(
    () => Promise.resolve(0),
    (x) => x === 1,
    {
      timeoutMs: 12_000,
      intervalMs: 10_000,
      now: () => t,
      sleep: (ms) => (waits.push(ms), (t += ms), Promise.resolve()),
    },
  );
  assert.equal(v.ok, false);
  assert.deepEqual(waits, [10_000, 2_000]);
});

test("assertPollTime outside a poll does nothing", () => {
  assert.doesNotThrow(() => assertPollTime("x"));
});

test("fetchJsonWith: one deadline of 60 s for all tries; 429 waits that pass it fail at once", async () => {
  let t = 0;
  const waits: number[] = [];
  const fake = (() =>
    Promise.resolve(new Response("", { status: 429, headers: { "retry-after": "40" } }))) as unknown as typeof fetch;
  await assert.rejects(
    fetchJsonWith("https://api.figma.com/v1/x", "t", {
      fetch: fake,
      now: () => t,
      sleep: (ms) => (waits.push(ms), (t += ms), Promise.resolve()),
    }),
    /REST 429/,
  );
  // 40 s fits into 60 s; a second 40 s wait would end at 80 s: no second wait.
  assert.deepEqual(waits, [40_000]);
});

test("fetchJsonWith: no request after the poll deadline", async () => {
  let t = 0;
  let calls = 0;
  const fake = (() => {
    calls++;
    return Promise.resolve(new Response("{}", { status: 200 }));
  }) as unknown as typeof fetch;
  const v = await pollUntil(
    async () => {
      t += 130_000;
      return await fetchJsonWith("https://api.figma.com/v1/x", "t", { fetch: fake });
    },
    () => true,
    { timeoutMs: 120_000, intervalMs: 5_000, now: () => t, sleep: () => Promise.resolve() },
    () => "late",
  );
  assert.equal(calls, 0);
  assert.equal(v.value, "late");
});

test("NavGuard: one deadline per acquire(), queue time included", async () => {
  const dir = path.join(testRoot(), `navguard-deadline-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const L: NavGuardLimits = {
    minIntervalMs: 100_000,
    windowMs: 600_000,
    maxInWindow: 100,
    cooldownMs: 3_600_000,
    maxWaitMs: 120_000,
  };
  let now = 1_000_000;
  const sleep = (ms: number) => ((now += ms), Promise.resolve());
  try {
    const g = new NavGuard(
      path.join(dir, "nav-guard.json"),
      () => L,
      () => now,
      sleep,
    );
    // Three callers at the same time: the third waits 100 s in the queue and then 100 s for its slot (200 s > 120 s).
    const r = await Promise.allSettled([g.acquire(), g.acquire(), g.acquire()]);
    assert.equal(r[0].status, "fulfilled");
    assert.equal(r[1].status, "fulfilled");
    assert.equal(r[2].status, "rejected");
    const third = r[2];
    assert.ok(third.status === "rejected" && (third.reason as { code?: unknown }).code === "BUSY");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pollUntil: no new pass after the last sleep reached the deadline", async () => {
  let t = 0;
  let passes = 0;
  const v = await pollUntil(
    () => (passes++, Promise.resolve(0)),
    () => false,
    // A real timer fires a little after its time: here 1 ms late.
    { timeoutMs: 10_000, intervalMs: 10_000, now: () => t, sleep: (ms) => ((t += ms + 1), Promise.resolve()) },
  );
  assert.equal(passes, 1);
  assert.equal(v.ok, false);
});

test("fetchJsonWith: a 429 wait that does not fit into the poll time left fails at once", async () => {
  let t = 0;
  const waits: number[] = [];
  const fake = (() =>
    Promise.resolve(new Response("", { status: 429, headers: { "retry-after": "30" } }))) as unknown as typeof fetch;
  const v = await pollUntil(
    async () => {
      t = 118_000;
      return await fetchJsonWith("https://api.figma.com/v1/x", "t", {
        fetch: fake,
        now: () => t,
        sleep: (ms) => (waits.push(ms), (t += ms), Promise.resolve()),
      });
    },
    () => true,
    { timeoutMs: 120_000, intervalMs: 5_000, now: () => t, sleep: () => Promise.resolve() },
    (e) => (e instanceof Error ? e.message : String(e)),
  );
  assert.deepEqual(waits, []);
  assert.match(String(v.value), /REST 429/);
});

test("NavGuard: a free slot after the deadline (lock wait of another process) is BUSY", async () => {
  const dir = path.join(testRoot(), `navguard-late-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const L: NavGuardLimits = {
    minIntervalMs: 0,
    windowMs: 600_000,
    maxInWindow: 100,
    cooldownMs: 0,
    maxWaitMs: 120_000,
  };
  let now = 1_000_000;
  try {
    const g = new NavGuard(
      path.join(dir, "nav-guard.json"),
      () => L,
      () => now,
      () => Promise.resolve(),
    );
    // The call starts, then its turn comes 123 s later (for example the lock of another process).
    const p = g.acquire();
    now += 123_000;
    await assert.rejects(p, { code: "BUSY" });
    assert.equal(g.read().times.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("safeClick inside a poll: no click after the deadline", async () => {
  let t = 0;
  let clicks = 0;
  const loc = {
    evaluate: () => {
      t += 80; // the name read passes the deadline
      return Promise.resolve("Merge");
    },
    click: () => (clicks++, Promise.resolve()),
  } as unknown as Locator;
  const v = await pollUntil(
    async () => {
      t = 119_950;
      await safeClick(loc, "Merge", ["Merge"]);
      return "clicked";
    },
    () => true,
    { timeoutMs: 120_000, intervalMs: 5_000, now: () => t, sleep: () => Promise.resolve() },
    (e) => (e instanceof Error ? e.message : String(e)),
  );
  assert.equal(clicks, 0);
  assert.match(v.value, /poll deadline/);
});

test("withPortLock: an expired caller gets BUSY at once, not after the lock wait", async () => {
  const port = 47_000 + (process.pid % 2000);
  const holder = net.createServer();
  await new Promise<void>((r) => holder.listen({ port, host: "127.0.0.1", exclusive: true }, r));
  let sleeps = 0;
  try {
    await assert.rejects(
      withPortLock(
        () => 1,
        () => (sleeps++, Promise.resolve()),
        port,
        undefined,
        () => sleeps >= 2,
      ),
      { code: "BUSY" },
    );
    assert.equal(sleeps, 2);
  } finally {
    await new Promise<void>((r) => holder.close(() => r()));
  }
});

test("NavGuard inside a poll: a slot wait longer than the poll time left is BUSY, no slot written", async () => {
  const dir = path.join(testRoot(), `navguard-poll-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const L: NavGuardLimits = {
    minIntervalMs: 20_000,
    windowMs: 600_000,
    maxInWindow: 100,
    cooldownMs: 0,
    maxWaitMs: 120_000,
  };
  let t = 0;
  try {
    const g = new NavGuard(
      path.join(dir, "nav-guard.json"),
      () => L,
      () => 1_000_000 + t,
      (ms) => ((t += ms), Promise.resolve()),
    );
    t = 119_000;
    await g.acquire(); // another file of the profile took a slot just now, at 119 s
    t = 0;
    const v = await pollUntil(
      async () => {
        t = 119_000; // 1 s left in the poll, the next slot is in 20 s
        await g.acquire();
        return "loaded";
      },
      () => true,
      { timeoutMs: 120_000, intervalMs: 5_000, now: () => t, sleep: () => Promise.resolve() },
      (e) => `failed: ${(e as { code?: string }).code ?? String(e)}`,
    );
    assert.equal(v.value, "failed: BUSY");
    assert.equal(g.read().times.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("safeClick: a started click keeps its 5 s timeout also near the poll deadline", async () => {
  let t = 0;
  const timeouts: number[] = [];
  const loc = {
    evaluate: () => Promise.resolve("Merge"),
    click: (o: { timeout: number }) => (timeouts.push(o.timeout), Promise.resolve()),
  } as unknown as Locator;
  await pollUntil(
    async () => {
      t = 119_900;
      await safeClick(loc, "Merge", ["Merge"]);
      return 1;
    },
    () => true,
    { timeoutMs: 120_000, intervalMs: 5_000, now: () => t, sleep: () => Promise.resolve() },
  );
  assert.deepEqual(timeouts, [5000]);
});

test("outsidePoll: a recovery read runs without the poll deadline (the restore reopen)", async () => {
  let t = 0;
  let recovered = "";
  await pollUntil(
    async () => {
      t = 121_000;
      recovered = await outsidePoll(() => {
        assertPollTime("the recovery read");
        return Promise.resolve("ok");
      });
      return recovered;
    },
    () => true,
    { timeoutMs: 120_000, intervalMs: 5_000, now: () => t, sleep: () => Promise.resolve() },
  );
  assert.equal(recovered, "ok");
});

test("NavGuard: a request whose poll deadline passes while it waits in the local queue gets BUSY at once", async () => {
  const dir = path.join(testRoot(), `navguard-queue-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const L: NavGuardLimits = {
    minIntervalMs: 400,
    windowMs: 600_000,
    maxInWindow: 100,
    cooldownMs: 0,
    maxWaitMs: 120_000,
  };
  try {
    const g = new NavGuard(path.join(dir, "nav-guard.json"), () => L);
    await g.acquire(); // slot now
    const second = g.acquire(); // waits about 400 ms in run()
    const t0 = Date.now();
    const end = t0 + 50;
    const third = pollDeadline.run({ left: () => end - Date.now() }, () => g.acquire());
    await assert.rejects(third, { code: "BUSY" });
    assert.ok(Date.now() - t0 < 300, `BUSY after ${Date.now() - t0} ms`);
    await second;
    assert.equal(g.read().times.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("gateIo.reopenRead (the restore recovery) runs after the poll deadline", async () => {
  const { gateIo } = await import("../src/ui-ops.ts");
  const ctx = {
    tabs: {
      run: async (_u: string, _t: number, fn: (t: unknown) => Promise<unknown>) => {
        assertPollTime("the reopen"); // the tab open checks the deadline (gotoFigma, evalInTab)
        return { value: await fn({}) };
      },
    },
  };
  const end = Date.now() - 1; // the poll is over
  const v = await pollDeadline.run({ left: () => end - Date.now() }, () =>
    gateIo.reopenRead(ctx as never, "https://www.figma.com/design/ExampleFileKeyAAAAAAAA/", () =>
      Promise.resolve("vars-ok"),
    ),
  );
  assert.equal(v, "vars-ok");
});
