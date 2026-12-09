// The wait for the end of a library publish after the click (live 2026-12-08): Figma assembles the publish in the
// dialog, then counts the assets with a toast "Publishing library <n> / <m>". The tab must stay open until the end: the
// old confirm closed the tab while the kit dialog still showed "Assembling", and no asset of the Design Kit was published.
import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import { callTimeoutMs, toolCallTimeoutMs } from "../src/client.ts";
import { PUBLISH_WAIT_MS } from "../src/deadline.ts";
import { waitPublishEnd, type PublishSample, type PublishWaitTiming } from "../src/ui-ops.ts";

const DIALOG: PublishSample = { dialog: true, dialogBusy: false };
const BUSY: PublishSample = { dialog: true, dialogBusy: true };
const IDLE: PublishSample = { dialog: false, dialogBusy: false };
const toast = (n: number, m: number): PublishSample => ({
  dialog: false,
  dialogBusy: false,
  progress: `Publishing library ${n} / ${m}`,
});

/** A fake clock: sleep advances it. The samples come from the list; the last one repeats. */
function run(samples: (PublishSample | Error)[], over: Partial<PublishWaitTiming> = {}) {
  let t = 0;
  let i = 0;
  const timing: PublishWaitTiming = {
    limitMs: 4 * 60 * 60_000,
    stallMs: 15 * 60_000,
    startMs: 60_000,
    intervalMs: 5_000,
    idleReads: 3,
    now: () => t,
    sleep: (ms) => ((t += ms), Promise.resolve()),
    ...over,
  };
  const notes: string[] = [];
  const reads = { n: 0 };
  const p = waitPublishEnd(
    () => {
      reads.n++;
      const s = samples[Math.min(i++, samples.length - 1)]!;
      return s instanceof Error ? Promise.reject(s) : Promise.resolve(s);
    },
    timing,
    notes,
  );
  return { p, notes, reads };
}

test("publish wait: assembling, then the counter, then idle: finished only after the last asset", async () => {
  // Live order: dialog open (click not yet seen), dialog busy ("Assembling"), toast counter, nothing.
  const seq = [DIALOG, ...Array<PublishSample>(60).fill(BUSY), toast(1, 4921), toast(336, 4921), toast(4921, 4921)];
  const r = run([...seq, IDLE, IDLE, IDLE]);
  const out = await r.p;
  assert.equal(out.end, "finished");
  // All samples were read: the wait did not end during the 5 minutes of "Assembling" or during the counter.
  assert.equal(r.reads.n, seq.length + 3);
  assert.ok(out.ms >= 60 * 5_000, `ms ${out.ms}`);
  const text = r.notes.join(" | ");
  assert.match(text, /dialog busy/);
  assert.match(text, /Publishing library 336 \/ 4921/);
  assert.match(text, /idle/);
});

test("publish wait: idle reads must follow each other; a read that throws is not idle", async () => {
  const r = run([BUSY, IDLE, IDLE, new Error("page busy"), IDLE, IDLE, IDLE]);
  const out = await r.p;
  assert.equal(out.end, "finished");
  assert.equal(r.reads.n, 7);
  assert.match(r.notes.join(" | "), /not readable \(.*page busy\)/);
});

test("publish wait: a small publish that ended before the first read is finished", async () => {
  const r = run([IDLE]);
  assert.equal((await r.p).end, "finished");
  assert.equal(r.reads.n, 3);
});

test("publish wait: a counter that does not move for the stall time ends as stalled", async () => {
  const r = run([BUSY, toast(10, 100)], { stallMs: 60_000 });
  const out = await r.p;
  assert.equal(out.end, "stalled");
  assert.ok(out.ms >= 60_000 && out.ms < 80_000, `ms ${out.ms}`);
  assert.equal(out.last, 'toast "Publishing library 10 / 100"');
});

test("publish wait: a long assembling step has no stall limit, only the total limit", async () => {
  const r = run([BUSY], { stallMs: 60_000, limitMs: 30 * 60_000 });
  const out = await r.p;
  assert.equal(out.end, "timeout");
  assert.ok(out.ms >= 30 * 60_000, `ms ${out.ms}`);
});

test("publish wait: a dialog that stays open and not busy after the click ends as not started", async () => {
  const r = run([DIALOG]);
  const out = await r.p;
  assert.equal(out.end, "not started");
  assert.ok(out.ms >= 60_000 && out.ms < 70_000, `ms ${out.ms}`);
});

test("publish wait: an open, not busy dialog after work started is not 'not started'", async () => {
  const r = run([BUSY, DIALOG], { limitMs: 10 * 60_000 });
  assert.equal((await r.p).end, "timeout");
});

test("client time limit: a library.publish confirm waits also for the publish; other calls keep the base", () => {
  assert.equal(callTimeoutMs("/library/publish", { confirm: "ABC", url: "u" }, 1000), 1000 + PUBLISH_WAIT_MS);
  assert.equal(callTimeoutMs("/library/publish", { plan: true, url: "u" }, 1000), 1000);
  assert.equal(callTimeoutMs("/library/unpublish", { confirm: "ABC" }, 1000), 1000);
  assert.equal(callTimeoutMs("/library/publish", null, 1000), 1000);
  // The client limit is longer than the publish wait of the daemon.
  assert.ok(PUBLISH_WAIT_MS >= 60 * 60_000);
});

test("publish wait: a read that does not answer ends after its own limit; the total limit still holds", async () => {
  // A hung page: the read never answers. Each read has a limit, so the wait reaches its total limit.
  let t = 0;
  const notes: string[] = [];
  const out = await waitPublishEnd(
    () => new Promise<PublishSample>(() => undefined),
    {
      limitMs: 60_000,
      stallMs: 15 * 60_000,
      startMs: 60_000,
      intervalMs: 5_000,
      idleReads: 3,
      readMs: 10,
      now: () => t,
      sleep: (ms) => ((t += ms), Promise.resolve()),
    },
    notes,
  );
  assert.equal(out.end, "timeout");
  assert.match(notes.join(" | "), /not readable/);
});

test("publish wait: a closed tab ends the wait at once", async () => {
  const r = run([BUSY], { closed: () => true });
  const out = await r.p;
  assert.equal(out.end, "tab closed");
  assert.equal(r.reads.n, 0);
});

// The MCP client script waited 900 s; a publish of 9840 components answered after 980 s.
test("MCP tool time limit: library_publish confirm gets the publish wait; the MCP client script uses it", () => {
  assert.equal(toolCallTimeoutMs("library_publish", { confirm: "ABC" }, 900_000), 900_000 + PUBLISH_WAIT_MS);
  assert.equal(toolCallTimeoutMs("library_publish", { plan: true }, 900_000), 900_000);
  assert.equal(toolCallTimeoutMs("figma_navigate", { confirm: "ABC" }, 900_000), 900_000);
  const script = fs.readFileSync(new URL("../compat/scripts/mcp-call.ts", import.meta.url), "utf8");
  assert.match(script, /timeout: toolCallTimeoutMs\(s\.tool, s\.args \?\? \{\}, 900_000\)/);
});
