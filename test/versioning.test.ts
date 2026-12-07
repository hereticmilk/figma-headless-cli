import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureBatchVersion, versionThenConfirm, versionTitle, type BatchState } from "../src/versioning.ts";

const saver = (ids: (string | null | Error)[]) => {
  const titles: string[] = [];
  return {
    titles,
    save: (title: string) => {
      titles.push(title);
      const v = ids.shift();
      return v instanceof Error ? Promise.reject(v) : Promise.resolve(v ?? null);
    },
  };
};

test("two writes in one batch -> one version; a new label -> a new version", async () => {
  const st: BatchState = {};
  const s = saver(["v1", "v2", "v3"]);
  let n = 0;
  const tag = () => `t${++n}`;
  const a = "Before write: task A #t1 (bot)";
  assert.deepEqual(await ensureBatchVersion(st, "task A", s.save, tag), { versionId: "v1", saved: true, title: a });
  assert.deepEqual(await ensureBatchVersion(st, "task A", s.save, tag), { versionId: "v1", saved: false, title: a });
  assert.deepEqual(await ensureBatchVersion(st, "task B", s.save, tag), {
    versionId: "v2",
    saved: true,
    title: "Before write: task B #t2 (bot)",
  });
  // The label of an earlier batch again gets another title (the panel and REST find one version).
  await ensureBatchVersion(st, "task A", s.save, tag);
  assert.deepEqual(s.titles, [a, "Before write: task B #t2 (bot)", "Before write: task A #t3 (bot)"]);
});

test("the default tag makes each saved title unique", async () => {
  const s = saver(["v1", "v2"]);
  await ensureBatchVersion({}, "same", s.save);
  await ensureBatchVersion({}, "same", s.save);
  assert.match(s.titles[0] ?? "", /^Before write: same #[0-9a-f]{6} \(bot\)$/);
  assert.notEqual(s.titles[0], s.titles[1]);
  const g: string[] = [];
  for (let i = 0; i < 2; i++)
    await versionThenConfirm(
      (t) => (g.push(t), Promise.resolve("g")),
      "branch.merge",
      "m",
      () => Promise.resolve(0),
    );
  assert.match(g[0] ?? "", /^Before branch.merge: m #[0-9a-f]{6} \(bot\)$/);
  assert.notEqual(g[0], g[1]);
});

test("a failed save (error or no id) -> VERSION_FAILED and no batch", async () => {
  const st: BatchState = {};
  await assert.rejects(ensureBatchVersion(st, "x", saver([new Error("boom")]).save), { code: "VERSION_FAILED" });
  await assert.rejects(ensureBatchVersion(st, "x", saver([null]).save), { code: "VERSION_FAILED" });
  assert.equal(st.batchLabel, undefined);
});

test("gate confirm: the version comes before the click; no click when the save fails", async () => {
  const order: string[] = [];
  const ok = await versionThenConfirm(
    (t) => (order.push(`save ${t}`), Promise.resolve("g1")),
    "branch.merge",
    "merge X",
    () => (order.push("click"), Promise.resolve(true)),
    () => "abc123",
  );
  assert.deepEqual(order, ["save Before branch.merge: merge X #abc123 (bot)", "click"]);
  assert.equal(ok.versionId, "g1");
  assert.equal(ok.title, "Before branch.merge: merge X #abc123 (bot)");
  let clicked = false;
  await assert.rejects(
    versionThenConfirm(
      () => Promise.resolve(null),
      "version.restore",
      "r",
      () => ((clicked = true), Promise.resolve(1)),
    ),
    { code: "VERSION_FAILED" },
  );
  assert.equal(clicked, false);
});

test("version title length", () => {
  assert.ok(versionTitle("write", "x".repeat(300)).length <= 100);
  assert.ok(versionTitle("write", "x".repeat(300)).endsWith(" (bot)"));
});

// spike: journal.versionId is the version of the current batch (file and
// label), not the version before the first write of the session (a new label saves a new version, test above).
test("the contract describes journal.versionId as the version of the current batch", async () => {
  const { doc } = await import("./openapi.ts");
  const schemas = (
    doc as unknown as {
      components: { schemas: Record<string, { properties?: Record<string, { description?: string }> }> };
    }
  ).components.schemas;
  const text = schemas["JournalRef"]?.properties?.["versionId"]?.description ?? "";
  assert.match(text, /batch/);
  assert.doesNotMatch(text, /first write to this file in this daemon session/);
});

// Spike JournalRef is also in GateDone; a gate confirm saves
// its own version before each confirm, so the description must name both cases.
test("journal.versionId names the batch version of a write and the version before a gate confirm", async () => {
  const { doc } = await import("./openapi.ts");
  const schemas = (
    doc as unknown as {
      components: { schemas: Record<string, { properties?: Record<string, { description?: string }> }> };
    }
  ).components.schemas;
  const text = schemas["JournalRef"]?.properties?.["versionId"]?.description ?? "";
  assert.match(text, /gate confirm/);
  assert.match(text, /batch/);
});

test("a cut title has no space before the tag; spaces of the label are single", () => {
  const label = "Update component tokens for the new mobile navigation UI icons and menu";
  const t = versionTitle("write", label, " (bot)", "abc123");
  assert.ok(t.length <= 100, String(t.length));
  assert.doesNotMatch(t, /\s{2}/);
  assert.match(t, /\S #abc123 \(bot\)$/);
  for (let n = 60; n < 100; n++) {
    const x = versionTitle("write", `${"a ".repeat(n)}`, " (bot)", "abc123");
    assert.doesNotMatch(x, /\s{2}/, x);
  }
  assert.equal(versionTitle("write", "a  b\tc", " (bot)", "t"), "Before write: a b c #t (bot)");
});
