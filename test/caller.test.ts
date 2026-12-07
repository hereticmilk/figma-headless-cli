import "./isolate.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { sanitizeCaller, withCaller } from "../src/caller.ts";
import { testRoot } from "../src/paths.ts";
import { appendJournal } from "../src/policy.ts";
import { KeyedQueue } from "../src/tabs.ts";

test("caller names: only safe names pass", () => {
  assert.equal(sanitizeCaller("codex-worker:1"), "codex-worker:1");
  assert.equal(sanitizeCaller(["agent@x"]), "agent@x");
  assert.equal(sanitizeCaller("a b"), "unknown");
  assert.equal(sanitizeCaller("x".repeat(65)), "unknown");
  assert.equal(sanitizeCaller(undefined), "unknown");
});

test("journal line carries the caller of the request", () => {
  const dir = path.join(testRoot(), `caller-test-${process.pid}`);
  try {
    const f = withCaller("codex-worker", () =>
      appendJournal(
        {
          time: "2026-12-03T12:00:00.000Z",
          fileKey: "K",
          fileName: "n",
          command: "c",
          label: "l",
          result: "ok",
          durationMs: 1,
        },
        dir,
      ),
    );
    assert.equal((JSON.parse(fs.readFileSync(f, "utf8")) as { caller: string }).caller, "codex-worker");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("queue: one file in order, other files in parallel, queued count visible", async () => {
  const q = new KeyedQueue();
  const log: string[] = [];
  const slow = (tag: string, ms: number) => () => new Promise<void>((r) => setTimeout(() => (log.push(tag), r()), ms));
  const a1 = q.run("A", slow("a1", 50));
  const a2 = q.run("A", slow("a2", 10));
  const b1 = q.run("B", slow("b1", 20));
  assert.equal(q.queued("A"), 2);
  await Promise.all([a1, a2, b1]);
  assert.deepEqual(log, ["b1", "a1", "a2"]);
  assert.equal(q.queued("A"), 0);
});

test("spawn lock: one client at a time; a stale lock is taken over", async () => {
  const { acquireSpawnLock } = await import("../src/client.ts");
  const f = path.join(testRoot(), `spawn-test-${process.pid}.lock`);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  try {
    assert.equal(acquireSpawnLock(f), true);
    assert.equal(acquireSpawnLock(f), false);
    assert.equal(acquireSpawnLock(f, Date.now() + 121_000), true);
  } finally {
    fs.rmSync(f, { force: true });
  }
});
