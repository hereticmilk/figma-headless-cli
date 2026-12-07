// Offline tests for the edit plan and the fixture assertions.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { gateChecks, gateFailures } from "../../figdiff/test/support/gate-check.ts";
import { parseRemoteSource } from "../../figdiff/src/sources/ref.ts";
import { compareSnapshots, snapshotOf, type PageDocument } from "../src/figdiff.ts";

const KEY = "FileKeyAAAAAAAAAAAAAAA";
const snap = (frames: { id: string; w: number; r: number }[], n: number) => {
  const d: PageDocument = {
    fileKey: KEY,
    fileName: "f",
    colorProfile: "SRGB",
    document: {
      id: "0:0",
      name: "Document",
      type: "DOCUMENT",
      children: [
        {
          id: "0:1",
          name: "Page 1",
          type: "CANVAS",
          children: frames.map((f) => ({
            id: f.id,
            name: f.id === "1:2" ? "figdiff gate" : "other",
            type: "FRAME",
            cornerRadius: f.r,
            absoluteBoundingBox: { x: 0, y: 0, width: f.w, height: 40 },
            size: { x: f.w, y: 40 },
            children: [],
          })),
        },
      ],
    },
    components: {},
    componentSets: {},
    styles: {},
    schemaVersion: 0,
  };
  return snapshotOf(d, parseRemoteSource(`https://www.figma.com/design/${KEY}/L`), `rev-${n}`);
};
const plan = { from: { width: 120, cornerRadius: 8 }, to: { width: 160, cornerRadius: 12 } };

void test("gate check: the planned edit of the gate frame passes", () => {
  const r = compareSnapshots(snap([{ id: "1:2", w: 120, r: 8 }], 1), snap([{ id: "1:2", w: 160, r: 12 }], 2), "diff");
  assert.deepEqual(gateFailures(r.diff, "1:2", plan), []);
});

void test("gate check: a lost width change fails", () => {
  const r = compareSnapshots(snap([{ id: "1:2", w: 120, r: 8 }], 1), snap([{ id: "1:2", w: 120, r: 12 }], 2), "diff");
  assert.notDeepEqual(gateFailures(r.diff, "1:2", plan), []);
});

void test("gate check: a change of another layer fails", () => {
  const before = snap(
    [
      { id: "1:2", w: 120, r: 8 },
      { id: "1:3", w: 50, r: 0 },
    ],
    1,
  );
  const after = snap(
    [
      { id: "1:2", w: 120, r: 8 },
      { id: "1:3", w: 60, r: 0 },
    ],
    2,
  );
  assert.notDeepEqual(gateFailures(compareSnapshots(before, after, "diff").diff, "1:2", plan), []);
});

void test("gate check: no edit (same revision) passes only with plan null", () => {
  const s = snap([{ id: "1:2", w: 120, r: 8 }], 1);
  const r = compareSnapshots(s, s, "diff");
  assert.deepEqual(gateFailures(r.diff, "1:2", null), []);
  assert.notDeepEqual(gateFailures(r.diff, "1:2", plan), []);
});

// figdiff (the gate accepted a move of the gate frame in addition to the planned edit when the
// move gave no extra property line). The frame must keep its parent and its path.
void test("figdiff: a move of the gate frame to another parent fails the gate", () => {
  const holder = (id: string, kids: unknown[]) => ({
    id,
    name: "Holder",
    type: "FRAME",
    absoluteBoundingBox: { x: 0, y: 0, width: 400, height: 400 },
    size: { x: 400, y: 400 },
    children: kids,
  });
  const gate = (w: number, r: number) => ({
    id: "1:2",
    name: "figdiff gate",
    type: "FRAME",
    cornerRadius: r,
    absoluteBoundingBox: { x: 0, y: 0, width: w, height: 40 },
    size: { x: w, y: 40 },
    children: [],
  });
  const doc = (a: unknown[], b: unknown[], n: number) =>
    snapshotOf(
      {
        fileKey: KEY,
        fileName: "f",
        colorProfile: "SRGB",
        document: {
          id: "0:0",
          name: "Document",
          type: "DOCUMENT",
          children: [{ id: "0:1", name: "Page 1", type: "CANVAS", children: [holder("1:5", a), holder("1:6", b)] }],
        },
        components: {},
        componentSets: {},
        styles: {},
        schemaVersion: 0,
      },
      parseRemoteSource(`https://www.figma.com/design/${KEY}/L`),
      `rev-${n}`,
    );
  const r = compareSnapshots(doc([gate(120, 8)], [], 1), doc([], [gate(160, 12)], 2), "diff");
  assert.notDeepEqual(gateFailures(r.diff, "1:2", plan), [], r.text);
});

// "exactly 2 edits" accepted a third edit, a type change of the gate frame.
void test("gate check: a type change of the gate frame fails", () => {
  const r = compareSnapshots(snap([{ id: "1:2", w: 120, r: 8 }], 1), snap([{ id: "1:2", w: 160, r: 12 }], 2), "diff");
  const l = r.diff.scopes[0]!.layers[0]!;
  const retyped = {
    ...r.diff,
    scopes: [{ ...r.diff.scopes[0]!, layers: [{ ...l, before: { ...l.before!, type: "COMPONENT" } }] }],
  };
  assert.notDeepEqual(gateFailures(retyped, "1:2", plan), []);
});

void test("gate check: the planned edit plus an edit of a neighbour on the same page fails on the page check", () => {
  const before = snap(
    [
      { id: "1:2", w: 120, r: 8 },
      { id: "1:3", w: 80, r: 0 },
    ],
    1,
  );
  const after = snap(
    [
      { id: "1:2", w: 160, r: 12 },
      { id: "1:3", w: 90, r: 0 },
    ],
    2,
  );
  const scoped = compareSnapshots(before, after, "diff", ["1:2"]).diff;
  assert.deepEqual(gateFailures(scoped, "1:2", plan), [], "the scoped diff alone does not see the neighbour");
  const page = compareSnapshots(before, after, "diff", ["0:1"]).diff;
  const f = gateChecks(scoped, page, "1:2", plan);
  assert.ok(f.length > 0 && f.every((x) => x.startsWith("page: ")), JSON.stringify(f));
  // Control: only the planned edit passes both checks.
  const clean = snap(
    [
      { id: "1:2", w: 160, r: 12 },
      { id: "1:3", w: 80, r: 0 },
    ],
    3,
  );
  assert.deepEqual(
    gateChecks(
      compareSnapshots(before, clean, "diff", ["1:2"]).diff,
      compareSnapshots(before, clean, "diff", ["0:1"]).diff,
      "1:2",
      plan,
    ),
    [],
  );
});

// The diff has no line for a move of a layer (x, y), so a shift of a
// neighbour, or of the gate frame itself, next to the planned edit passed the gate. The gate also compares the positions
// of all layers in the page documents that the diff read (the gate frame is a top-level frame of its page).
void test("a move of a neighbour or of the gate frame on the page fails the gate", () => {
  const doc = (moves: Record<string, number>) => ({
    document: {
      id: "0:0",
      type: "DOCUMENT",
      children: [
        {
          id: "0:1",
          type: "CANVAS",
          children: [
            {
              id: "1:2",
              type: "FRAME",
              absoluteBoundingBox: { x: moves["1:2"] ?? 0, y: 0, width: 160, height: 40 },
              children: [],
            },
            {
              id: "63:25",
              type: "RECTANGLE",
              absoluteBoundingBox: { x: moves["63:25"] ?? 77, y: 0, width: 10, height: 10 },
            },
          ],
        },
      ],
    },
  });
  const r = compareSnapshots(snap([{ id: "1:2", w: 120, r: 8 }], 1), snap([{ id: "1:2", w: 160, r: 12 }], 2), "diff");
  const ok = gateChecks(r.diff, r.diff, "1:2", plan, [doc({}), doc({})]);
  assert.deepEqual(ok, []);
  for (const m of [{ "63:25": 377 }, { "1:2": 300 }] as Record<string, number>[]) {
    const f = gateChecks(r.diff, r.diff, "1:2", plan, [doc({}), doc(m)]);
    assert.ok(
      f.some((x) => /moved/.test(x)),
      JSON.stringify(f),
    );
  }
});
