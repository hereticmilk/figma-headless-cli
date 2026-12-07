// bindings.audit and bindings.clean. The audit and unbind scripts run here against
// fake Plugin API objects; the kinds and their rules come from @figma/plugin-typings 1.143.0 (see src/bindings.ts).
import "./isolate.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  AUDIT_SCRIPT,
  BINDINGS_OPS,
  cleanPlan,
  DEFAULT_CLEAN_KINDS,
  planHash,
  UNBIND_SCRIPT,
  type CleanItem,
  type Finding,
} from "../src/bindings.ts";
import type { OpCtx } from "../src/ops.ts";
import { testRoot } from "../src/paths.ts";
import type { Tab } from "../src/tabs.ts";
import { digestAnswer } from "./digest-fake.ts";

const TEST_HOME = path.join(testRoot(), `bindings-${process.pid}`);
process.env["FIGMA_HEADLESS_CLI_HOME"] = TEST_HOME;
process.env["FIGMA_HEADLESS_CLI_JOURNAL"] = path.join(TEST_HOME, "journal");
test.after(() => fs.rmSync(TEST_HOME, { recursive: true, force: true }));

type AsyncFn = (figma: unknown, P: unknown) => Promise<unknown>;
const AsyncFunction = (Object.getPrototypeOf(async () => undefined) as { constructor: new (...a: string[]) => AsyncFn })
  .constructor;
const runScript = (body: string, figma: unknown, P: unknown) => new AsyncFunction("figma", "P", body)(figma, P);

const alias = (id: string) => ({ type: "VARIABLE_ALIAS", id });
const solid = (visible: boolean, id?: string) => ({
  type: "SOLID",
  visible,
  color: { r: 0, g: 0, b: 0 },
  ...(id !== undefined ? { boundVariables: { color: alias(id) } } : {}),
});

interface FakeNode {
  id: string;
  name: string;
  type: string;
  visible?: boolean;
  children?: FakeNode[];
  parent?: FakeNode | null;
  boundVariables?: Record<string, unknown>;
  [k: string]: unknown;
}

function tree(): { page: FakeNode; byId: Map<string, FakeNode> } {
  const n = (o: FakeNode): FakeNode => o;
  const page = n({
    id: "0:1",
    name: "P1",
    type: "PAGE",
    children: [
      n({
        id: "1:1",
        name: "A none",
        type: "FRAME",
        layoutMode: "NONE",
        boundVariables: { paddingLeft: alias("V1"), itemSpacing: alias("V1") },
      }),
      n({
        id: "1:2",
        name: "B space-between",
        type: "FRAME",
        layoutMode: "HORIZONTAL",
        primaryAxisAlignItems: "SPACE_BETWEEN",
        layoutWrap: "NO_WRAP",
        counterAxisAlignContent: "AUTO",
        boundVariables: { itemSpacing: alias("V1"), paddingTop: alias("V1"), counterAxisSpacing: alias("V1") },
      }),
      n({ id: "1:3", name: "C fills", type: "RECTANGLE", fills: [solid(false, "V1"), solid(true, "V1")] }),
      n({ id: "1:4", name: "D stroke", type: "RECTANGLE", strokes: [], boundVariables: { strokeWeight: alias("V1") } }),
      n({
        id: "1:5",
        name: "E effect",
        type: "RECTANGLE",
        effects: [{ type: "DROP_SHADOW", visible: false, boundVariables: { radius: alias("V1") } }],
      }),
      n({
        id: "1:6",
        name: "F hidden",
        type: "FRAME",
        visible: false,
        boundVariables: { visible: alias("VB") },
        children: [n({ id: "1:7", name: "G child", type: "RECTANGLE", boundVariables: { opacity: alias("V1") } })],
      }),
      n({ id: "1:8", name: "H missing", type: "RECTANGLE", boundVariables: { cornerRadius: alias("V9") } }),
      n({ id: "1:9", name: "I remote", type: "RECTANGLE", boundVariables: { width: alias("VR") } }),
      n({
        id: "10:1",
        name: "J instance",
        type: "INSTANCE",
        overrides: [{ id: "I10:1;2:3", overriddenFields: ["fills"] }],
        children: [
          n({ id: "I10:1;2:3", name: "J1", type: "RECTANGLE", fills: [solid(false, "V1")] }),
          n({ id: "I10:1;2:4", name: "J2", type: "RECTANGLE", fills: [solid(false, "V1")] }),
        ],
      }),
    ],
  });
  const byId = new Map<string, FakeNode>();
  const link = (x: FakeNode, parent: FakeNode | null) => {
    x.parent = parent;
    byId.set(x.id, x);
    for (const c of x.children ?? []) link(c, x);
  };
  link(page, null);
  return { page, byId };
}

function fakeFigma(t: { page: FakeNode; byId: Map<string, FakeNode> }, log: string[] = []) {
  const vars: Record<string, { name: string; remote: boolean; variableCollectionId: string }> = {
    V1: { name: "space/md", remote: false, variableCollectionId: "C1" },
    VB: { name: "show", remote: false, variableCollectionId: "C1" },
    VR: { name: "old/width", remote: true, variableCollectionId: "C2" },
  };
  const cols: Record<string, { name: string; key: string }> = {
    C1: { name: "Platform", key: "K-PLATFORM" },
    C2: { name: "OldMode", key: "K-OLD" },
  };
  return {
    root: { children: [t.page] },
    getNodeByIdAsync: (id: string) => Promise.resolve(t.byId.get(id) ?? null),
    teamLibrary: {
      getAvailableLibraryVariableCollectionsAsync: () =>
        Promise.resolve([{ key: "K-KIT", name: "Mode", libraryName: "Kit" }]),
    },
    variables: {
      getVariableByIdAsync: (id: string) => Promise.resolve(vars[id] ? { id, ...vars[id] } : null),
      getVariableCollectionByIdAsync: (id: string) => Promise.resolve(cols[id] ? { id, ...cols[id] } : null),
      setBoundVariableForPaint: (p: Record<string, unknown>, _f: string, v: unknown) => {
        log.push(`paint-unbind ${String(v)}`);
        const rest = { ...p };
        delete rest["boundVariables"];
        return rest;
      },
      setBoundVariableForEffect: (e: Record<string, unknown>, f: string, v: unknown) => {
        log.push(`effect-unbind ${f} ${String(v)}`);
        const b = { ...(e["boundVariables"] as Record<string, unknown>) };
        delete b[f];
        return { ...e, boundVariables: b };
      },
    },
  };
}

const P0 = {
  pageName: null,
  rootId: null,
  currentCollections: ["Platform"],
  kinds: null,
  limit: 5000,
  budgetMs: 60_000,
  libraryTimeoutMs: 1000,
};

interface AuditOut {
  findings: Finding[];
  counts: Record<string, number>;
  bindings: number;
  nodes: number;
  truncated: boolean;
  timedOut: boolean;
  notes: string[];
}

const find = (a: AuditOut, nodeId: string, field: string, index?: number) =>
  a.findings.find((f) => f.nodeId === nodeId && f.field === field && (index === undefined || f.index === index));

test("audit: each kind of the spec, with location", async () => {
  const a = (await runScript(AUDIT_SCRIPT, fakeFigma(tree()), P0)) as AuditOut;
  // Layout fields that the layout mode does not use (plugin-api.d.ts:7888, 8245, 8298).
  assert.deepEqual(find(a, "1:1", "paddingLeft")?.kinds, ["inactive-layout"]);
  assert.deepEqual(find(a, "1:1", "itemSpacing")?.kinds, ["inactive-layout"]);
  assert.deepEqual(find(a, "1:2", "itemSpacing")?.kinds, ["inactive-layout"]); // SPACE_BETWEEN: gap "Auto"
  assert.deepEqual(find(a, "1:2", "counterAxisSpacing")?.kinds, ["inactive-layout"]); // NO_WRAP
  assert.equal(find(a, "1:2", "paddingTop"), undefined); // active padding: not a finding
  // Paints and effects.
  assert.deepEqual(find(a, "1:3", "fills", 0)?.kinds, ["invisible-paint"]);
  assert.equal(find(a, "1:3", "fills", 1), undefined);
  assert.equal(find(a, "1:3", "fills", 0)?.paintType, "SOLID");
  assert.deepEqual(find(a, "1:4", "strokeWeight")?.kinds, ["no-visible-stroke"]);
  assert.deepEqual(find(a, "1:5", "effects", 0)?.kinds, ["invisible-effect"]);
  assert.equal(find(a, "1:5", "effects", 0)?.sub, "radius");
  // Hidden layers: the child of a hidden frame; the visible binding of the hidden frame itself is not dead.
  assert.deepEqual(find(a, "1:7", "opacity")?.kinds, ["hidden-layer"]);
  assert.equal(find(a, "1:6", "visible"), undefined);
  // Variables: missing, remote of a library that the file does not enable, old collection.
  assert.deepEqual(find(a, "1:8", "cornerRadius")?.kinds, ["missing-variable"]);
  assert.deepEqual(find(a, "1:9", "width")?.kinds, ["remote-not-enabled", "old-collection"]);
  assert.equal(find(a, "1:9", "width")?.collection, "OldMode");
  // Location inside an instance: direct override, inherited.
  assert.equal(find(a, "I10:1;2:3", "fills")?.location, "in-instance-override");
  assert.equal(find(a, "I10:1;2:4", "fills")?.location, "in-instance");
  assert.equal(find(a, "1:3", "fills", 0)?.location, "own");
  assert.equal(a.counts["invisible-paint"], 3);
  assert.equal(a.truncated, false);
  assert.equal(a.timedOut, false);
});

test("audit: kinds filter, limit and scope", async () => {
  const t = tree();
  const a = (await runScript(AUDIT_SCRIPT, fakeFigma(t), { ...P0, kinds: ["missing-variable"] })) as AuditOut;
  assert.deepEqual(
    a.findings.map((f) => f.nodeId),
    ["1:8"],
  );
  const b = (await runScript(AUDIT_SCRIPT, fakeFigma(t), { ...P0, limit: 2 })) as AuditOut;
  assert.equal(b.findings.length, 2);
  assert.equal(b.truncated, true);
  const c = (await runScript(AUDIT_SCRIPT, fakeFigma(t), { ...P0, rootId: "1:6" })) as AuditOut;
  assert.deepEqual(
    c.findings.map((f) => `${f.nodeId} ${f.field}`),
    ["1:7 opacity"],
  );
  await assert.rejects(runScript(AUDIT_SCRIPT, fakeFigma(t), { ...P0, pageName: "Nope" }), /NOT_FOUND/);
  // Without currentCollections there is no old-collection kind.
  const d = (await runScript(AUDIT_SCRIPT, fakeFigma(t), { ...P0, currentCollections: null })) as AuditOut;
  assert.deepEqual(find(d, "1:9", "width")?.kinds, ["remote-not-enabled"]);
});

test("audit --root inside an instance or a hidden frame keeps the location and the hidden state", async () => {
  const t = tree();
  const a = (await runScript(AUDIT_SCRIPT, fakeFigma(t), { ...P0, rootId: "I10:1;2:3" })) as AuditOut;
  assert.equal(find(a, "I10:1;2:3", "fills")?.location, "in-instance-override");
  const b = (await runScript(AUDIT_SCRIPT, fakeFigma(t), { ...P0, rootId: "I10:1;2:4" })) as AuditOut;
  assert.equal(find(b, "I10:1;2:4", "fills")?.location, "in-instance");
  assert.equal(cleanPlan(b.findings, DEFAULT_CLEAN_KINDS).items.length, 0);
  const c = (await runScript(AUDIT_SCRIPT, fakeFigma(t), { ...P0, rootId: "1:7" })) as AuditOut;
  assert.deepEqual(find(c, "1:7", "opacity")?.kinds, ["hidden-layer"]);
});

test("audit: no library list -> remote-not-enabled is not guessed, a note says so", async () => {
  const f = fakeFigma(tree());
  f.teamLibrary.getAvailableLibraryVariableCollectionsAsync = () => Promise.reject(new Error("no access"));
  const a = (await runScript(AUDIT_SCRIPT, f, { ...P0, currentCollections: null })) as AuditOut;
  assert.equal(find(a, "1:9", "width"), undefined);
  assert.match(a.notes.join(" "), /remote-not-enabled not checked/);
});

test("clean plan: default kinds, only own nodes and cleanable fields, stable hash", async () => {
  const a = (await runScript(AUDIT_SCRIPT, fakeFigma(tree()), P0)) as AuditOut;
  const plan = cleanPlan(a.findings, DEFAULT_CLEAN_KINDS);
  const keys = plan.items.map((i) => `${i.nodeId} ${i.field}${i.index !== undefined ? `[${i.index}]` : ""}`);
  assert.deepEqual(keys, [
    "1:1 itemSpacing",
    "1:1 paddingLeft",
    "1:2 counterAxisSpacing",
    "1:2 itemSpacing",
    "1:3 fills[0]",
    "1:4 strokeWeight",
    "1:5 effects[0]",
    "1:8 cornerRadius",
  ]);
  // Not in the plan: hidden layer (kind not default), remote (kind not default), inside instances.
  assert.equal(plan.skipped["kind not selected"], 2);
  assert.equal(plan.skipped["in-instance-override: change it in the main component"], 1);
  assert.equal(plan.skipped["in-instance: change it in the main component"], 1);
  const h = planHash(plan.items);
  assert.equal(planHash(cleanPlan([...a.findings].reverse(), DEFAULT_CLEAN_KINDS).items), h);
  const changed = plan.items.map((i, k) => (k === 0 ? { ...i, variableId: "V2" } : i));
  assert.notEqual(planHash(changed), h);
  // A gradient paint is not cleaned.
  const g: Finding = {
    ...a.findings[0]!,
    field: "fills",
    index: 0,
    paintType: "GRADIENT_LINEAR",
    kinds: ["invisible-paint"],
  };
  assert.equal(cleanPlan([g], DEFAULT_CLEAN_KINDS).items.length, 0);
});

test("unbind script: only items whose current variable is the planned one", async () => {
  const t = tree();
  const log: string[] = [];
  const f = fakeFigma(t, log);
  const set: string[] = [];
  for (const n of t.byId.values())
    n["setBoundVariable"] = (field: string, v: unknown) => {
      set.push(`${n.id} ${field} ${String(v)}`);
      const b = { ...(n.boundVariables ?? {}) };
      delete b[field];
      n.boundVariables = b;
    };
  const items: CleanItem[] = [
    { nodeId: "1:1", field: "paddingLeft", variableId: "V1", kinds: ["inactive-layout"] },
    { nodeId: "1:8", field: "cornerRadius", variableId: "V2", kinds: ["missing-variable"] }, // bound to V9 now
    { nodeId: "1:3", field: "fills", index: 0, variableId: "V1", kinds: ["invisible-paint"] },
    { nodeId: "1:5", field: "effects", index: 0, sub: "radius", variableId: "V1", kinds: ["invisible-effect"] },
    { nodeId: "1:4", field: "width", variableId: "V1", kinds: ["inactive-layout"] }, // not bound: already
    { nodeId: "9:9", field: "width", variableId: "V1", kinds: ["inactive-layout"] }, // no node
    { nodeId: "1:3", field: "fills", index: 1, variableId: "V2", kinds: ["invisible-paint"] }, // paint bound to V1 now
  ];
  const r = (await runScript(UNBIND_SCRIPT, f, { items })) as {
    unbound: number;
    already: number;
    failed: number;
    problems: { index: number; reason: string }[];
  };
  assert.equal(r.unbound, 3);
  assert.equal(r.already, 1);
  assert.equal(r.failed, 3);
  assert.deepEqual(
    r.problems.map((p) => p.index),
    [1, 5, 6],
  );
  assert.match(r.problems[2]?.reason ?? "", /another variable/);
  assert.match(r.problems[0]?.reason ?? "", /another variable/);
  assert.deepEqual(set, ["1:1 paddingLeft null"]);
  assert.deepEqual(log, ["paint-unbind null", "effect-unbind radius null"]);
  const c = t.byId.get("1:3")?.["fills"] as { boundVariables?: unknown }[];
  assert.equal(c[0]?.boundVariables, undefined);
  assert.notEqual(c[1]?.boundVariables, undefined);
});

test("unbind script: an item whose kind no longer holds is not unbound (fills swapped after the plan)", async () => {
  const t = tree();
  const c = t.byId.get("1:3")!;
  c["fills"] = [solid(true, "V1"), solid(false, "V1")]; // the editor swapped the two paints
  const a = t.byId.get("1:1")!;
  a["layoutMode"] = "VERTICAL"; // padding active now
  const set: string[] = [];
  a["setBoundVariable"] = (field: string) => void set.push(field);
  const items: CleanItem[] = [
    { nodeId: "1:3", field: "fills", index: 0, variableId: "V1", kinds: ["invisible-paint"] },
    { nodeId: "1:1", field: "paddingLeft", variableId: "V1", kinds: ["inactive-layout"] },
  ];
  const r = (await runScript(UNBIND_SCRIPT, fakeFigma(t), { items })) as {
    unbound: number;
    failed: number;
    problems: { reason: string }[];
  };
  assert.equal(r.unbound, 0);
  assert.equal(r.failed, 2);
  assert.ok(r.problems.every((p) => /changed since the plan/.test(p.reason)));
  assert.deepEqual(set, []);
  assert.notEqual((c["fills"] as { boundVariables?: unknown }[])[0]?.boundVariables, undefined);
});

test("instance root, gradient stops, unknown collection, clean kinds", async () => {
  const t = tree();
  // An instance node itself (not overridden) inherits its fills from the main component.
  const j = t.byId.get("10:1")!;
  j["fills"] = [solid(false, "V1")];
  const a = (await runScript(AUDIT_SCRIPT, fakeFigma(t), { ...P0, rootId: "10:1" })) as AuditOut;
  assert.equal(find(a, "10:1", "fills")?.location, "in-instance");
  j["overrides"] = [{ id: "10:1", overriddenFields: ["fills"] }];
  const a2 = (await runScript(AUDIT_SCRIPT, fakeFigma(t), { ...P0, rootId: "10:1" })) as AuditOut;
  assert.equal(find(a2, "10:1", "fills")?.location, "in-instance-override");
  // Gradient stops of a hidden gradient paint.
  const c = t.byId.get("1:3")!;
  c["fills"] = [
    {
      type: "GRADIENT_LINEAR",
      visible: false,
      gradientStops: [
        { position: 0, color: { r: 0, g: 0, b: 0, a: 1 }, boundVariables: { color: alias("V1") } },
        { position: 1, color: { r: 1, g: 1, b: 1, a: 1 } },
      ],
    },
  ];
  const b = (await runScript(AUDIT_SCRIPT, fakeFigma(t), { ...P0, rootId: "1:3" })) as AuditOut;
  const g = find(b, "1:3", "fills", 0);
  assert.deepEqual(g?.kinds, ["invisible-paint"]);
  assert.equal(g?.sub, "gradientStops[0]");
  assert.equal(cleanPlan(b.findings, DEFAULT_CLEAN_KINDS).items.length, 0);
  // A collection that can not be read: no old-collection kind, a note says so.
  const f = fakeFigma(t);
  f.variables.getVariableCollectionByIdAsync = () => Promise.reject(new Error("no access"));
  const d = (await runScript(AUDIT_SCRIPT, f, { ...P0, rootId: "1:9" })) as AuditOut;
  assert.equal(find(d, "1:9", "width"), undefined);
  assert.match(d.notes.join(" "), /collection/);
  // clean refuses the variable-level kinds (a property of the variable, not checked again before the unbind).
  const calls: string[] = [];
  await assert.rejects(clean.run(fakeCtx(a, calls), { url: URL0, pageName: "P1", kinds: ["old-collection"] }), {
    code: "USAGE",
  });
  assert.deepEqual(calls, []);
});

test("the unbind writes the fills read after its last await (edits during the wait survive)", async () => {
  const t = tree();
  const n = t.byId.get("1:8")!;
  n["fills"] = [solid(true, "V9"), solid(true, "V1")]; // V9 is missing
  const f = fakeFigma(t);
  const get = f.variables.getVariableByIdAsync;
  f.variables.getVariableByIdAsync = async (id: string) => {
    const r = await get(id);
    // Another editor changes the neighbour paint during the wait.
    n["fills"] = [solid(true, "V9"), solid(false, "V1")];
    return r;
  };
  const r = (await runScript(UNBIND_SCRIPT, f, {
    items: [{ nodeId: "1:8", field: "fills", index: 0, variableId: "V9", kinds: ["missing-variable"] }],
  })) as { unbound: number };
  assert.equal(r.unbound, 1);
  const fills = n["fills"] as { visible?: boolean; boundVariables?: unknown }[];
  assert.equal(fills[0]?.boundVariables, undefined);
  assert.equal(fills[1]?.visible, false); // the edit of the other editor stays
});

test("the unbind skips a node that left the scope; the budget is at most 100 s", async () => {
  const t = tree();
  const set: string[] = [];
  const n = t.byId.get("1:1")!;
  n["setBoundVariable"] = (field: string) => void set.push(field);
  const item: CleanItem = { nodeId: "1:1", field: "paddingLeft", variableId: "V1", kinds: ["inactive-layout"] };
  // Scope: the subtree 1:6; node 1:1 is not in it.
  const r = (await runScript(UNBIND_SCRIPT, fakeFigma(t), { items: [item], scope: { rootId: "1:6" } })) as {
    unbound: number;
    problems: { reason: string }[];
  };
  assert.equal(r.unbound, 0);
  assert.match(r.problems[0]?.reason ?? "", /outside the scope/);
  const r2 = (await runScript(UNBIND_SCRIPT, fakeFigma(t), { items: [item], scope: { pageName: "Other" } })) as {
    unbound: number;
  };
  assert.equal(r2.unbound, 0);
  const r3 = (await runScript(UNBIND_SCRIPT, fakeFigma(t), { items: [item], scope: { pageName: "P1" } })) as {
    unbound: number;
  };
  assert.equal(r3.unbound, 1);
  assert.deepEqual(set, ["paddingLeft"]);
  const a = (await runScript(AUDIT_SCRIPT, fakeFigma(tree()), P0)) as AuditOut;
  const audit = BINDINGS_OPS.find((o) => o.id === "bindings.audit")!;
  await assert.rejects(audit.run(fakeCtx(a, []), { url: URL0, pageName: "P1", budgetSec: 101 }), { code: "USAGE" });
});

// ---------- the clean operation: dry run and plan hash ----------

const SCRATCH = "ScratchFileEEEEEEEEEEE"; // gitleaks:allow (scratch file key)
const URL0 = `https://www.figma.com/design/${SCRATCH}/scratch`;

function fakeCtx(audit: AuditOut, calls: string[], tabKey = SCRATCH): OpCtx {
  const page = {
    url: () => URL0,
    evaluate: (expr: string | (() => unknown)) => {
      if (typeof expr !== "string") return Promise.resolve(true);
      const d = digestAnswer(expr, SCRATCH);
      if (d !== undefined) return Promise.resolve(d);
      if (expr.includes("ORIGIN_REJECTED")) {
        if (expr.includes("const LAYOUT_PAD")) {
          calls.push("audit");
          return Promise.resolve({ fileKey: SCRATCH, evalMs: 1, result: audit });
        }
        if (expr.includes("saveVersionHistoryAsync")) {
          calls.push("saveVersion");
          return Promise.resolve({ fileKey: SCRATCH, evalMs: 1, result: "v1" });
        }
        if (expr.includes("let unbound = 0")) {
          calls.push("unbind");
          return Promise.resolve({
            fileKey: SCRATCH,
            evalMs: 1,
            result: { unbound: 1, already: 0, failed: 0, problems: [] },
          });
        }
        return Promise.resolve({ fileKey: SCRATCH, evalMs: 1, result: null });
      }
      if (expr.includes("fileKey")) return Promise.resolve(SCRATCH);
      return Promise.resolve(true);
    },
    getByRole: () => ({ count: () => Promise.resolve(0), first: () => ({ count: () => Promise.resolve(0) }) }),
    waitForTimeout: () => Promise.resolve(),
  };
  const tab = {
    key: tabKey,
    page,
    info: { fileName: "example scratch (bot)" },
    frames: { multiplayer: 0 },
  } as unknown as Tab;
  return {
    tabs: {
      run: async (_u: string, _t: number, fn: (t: Tab) => Promise<unknown>) => ({
        value: await fn(tab),
        warm: true,
        queuedMs: 0,
      }),
    },
  } as unknown as OpCtx;
}

const clean = BINDINGS_OPS.find((o) => o.id === "bindings.clean")!;

test("clean: the dry run writes nothing and returns the plan hash; a write needs the same hash", async () => {
  const a = (await runScript(AUDIT_SCRIPT, fakeFigma(tree()), P0)) as AuditOut;
  const calls: string[] = [];
  const dry = (await clean.run(fakeCtx(a, calls), { url: URL0, pageName: "P1" })).data as {
    dryRun: boolean;
    planHash: string;
    items: CleanItem[];
  };
  assert.equal(dry.dryRun, true);
  assert.equal(dry.items.length, 8);
  assert.deepEqual(calls, ["audit"]);
  const w = { url: URL0, pageName: "P1", write: true, expectFileKey: SCRATCH, label: "clean test" };
  // No hash: refused before any write.
  calls.length = 0;
  await assert.rejects(clean.run(fakeCtx(a, calls), w), { code: "USAGE" });
  assert.ok(!calls.includes("unbind") && !calls.includes("saveVersion"));
  // Another hash (the file changed after the dry run): refused, no version, no write.
  calls.length = 0;
  await assert.rejects(clean.run(fakeCtx(a, calls), { ...w, planHash: "0000000000000000" }), {
    code: "CONFIRM_INVALID",
  });
  assert.deepEqual(calls, ["audit"]);
  // The same hash: a version first, then the unbind script.
  calls.length = 0;
  const r = (await clean.run(fakeCtx(a, calls), { ...w, planHash: dry.planHash })).data as { unbound: number };
  assert.deepEqual(calls, ["audit", "saveVersion", "unbind"]);
  assert.equal(r.unbound, 1);
  // A write without a scope is refused before the scan.
  calls.length = 0;
  await assert.rejects(
    clean.run(fakeCtx(a, calls), {
      url: URL0,
      write: true,
      expectFileKey: SCRATCH,
      label: "clean test",
      planHash: dry.planHash,
    }),
    {
      code: "USAGE",
    },
  );
  assert.deepEqual(calls, []);
});

test("clean and audit: an empty page name or root is refused before the scan", async () => {
  const a = (await runScript(AUDIT_SCRIPT, fakeFigma(tree()), P0)) as AuditOut;
  const audit = BINDINGS_OPS.find((o) => o.id === "bindings.audit")!;
  for (const scope of [{ pageName: "" }, { rootId: "" }, { pageName: "  " }]) {
    const calls: string[] = [];
    await assert.rejects(clean.run(fakeCtx(a, calls), { url: URL0, ...scope }), { code: "USAGE" });
    await assert.rejects(
      clean.run(fakeCtx(a, calls), {
        url: URL0,
        ...scope,
        write: true,
        expectFileKey: SCRATCH,
        label: "clean test",
        planHash: "x",
      }),
      { code: "USAGE" },
    );
    await assert.rejects(audit.run(fakeCtx(a, calls), { url: URL0, ...scope }), { code: "USAGE" });
    assert.deepEqual(calls, []);
  }
});

test("clean: a partial scan (time budget) writes nothing", async () => {
  const a = (await runScript(AUDIT_SCRIPT, fakeFigma(tree()), P0)) as AuditOut;
  const calls: string[] = [];
  await assert.rejects(clean.run(fakeCtx({ ...a, timedOut: true }, calls), { url: URL0, pageName: "P1" }), {
    code: "USAGE",
  });
  assert.deepEqual(calls, ["audit"]);
});

test("CLI: bindings flags", async () => {
  const { parseCli } = await import("../src/cli.ts");
  const p = parseCli([
    "bindings",
    "clean",
    URL0,
    "--kinds",
    "missing-variable,inactive-layout",
    "--current-collections",
    "Platform,Mode",
    "--plan-hash",
    "abc",
    "--page-name",
    "P1",
    "--budget",
    "30",
  ]);
  assert.equal(p.body["budgetSec"], 30);
  assert.equal(p.op.id, "bindings.clean");
  assert.deepEqual(p.body["kinds"], ["missing-variable", "inactive-layout"]);
  assert.deepEqual(p.body["currentCollections"], ["Platform", "Mode"]);
  assert.equal(p.body["planHash"], "abc");
  assert.equal(parseCli(["bindings", "audit", URL0]).op.id, "bindings.audit");
});

test("audit and clean answers validate against spec/openapi.yaml", async () => {
  const { validateOutput } = await import("./openapi.ts");
  const { okEnvelope } = await import("../src/output.ts");
  const a = (await runScript(AUDIT_SCRIPT, fakeFigma(tree()), P0)) as AuditOut;
  const env = (id: string, data: unknown) =>
    okEnvelope(id, data, { durationMs: 1, browser: { channel: "chrome", headless: true } } as never);
  assert.deepEqual(validateOutput("bindings.audit", env("bindings.audit", { ...a, pages: ["P1"] })), []);
  const calls: string[] = [];
  const dry = (await clean.run(fakeCtx(a, calls), { url: URL0, pageName: "P1" })).data;
  assert.deepEqual(validateOutput("bindings.clean", env("bindings.clean", dry)), []);
  const hash = (dry as { planHash: string }).planHash;
  const done = (
    await clean.run(fakeCtx(a, calls), {
      url: URL0,
      pageName: "P1",
      write: true,
      expectFileKey: SCRATCH,
      label: "clean test",
      planHash: hash,
    })
  ).data;
  assert.deepEqual(validateOutput("bindings.clean", env("bindings.clean", done)), []);
});

// workfiles: a text node with mixed fills keeps its range bindings in
// boundVariables.textRangeFills; the visibility of a range paint is only in getStyledTextSegments(["fills"]).
test("workfiles audit reports a hidden fill of a text range as invisible-paint", async () => {
  const mixed = Symbol("mixed");
  const text: FakeNode = {
    id: "5:1",
    name: "Label",
    type: "TEXT",
    fills: mixed,
    boundVariables: { textRangeFills: [alias("V1")] },
    getStyledTextSegments: (fields: string[]) => {
      assert.deepEqual(fields, ["fills"]);
      return [
        { characters: "Hid", start: 0, end: 3, fills: [solid(false, "V1")] },
        { characters: "de", start: 3, end: 5, fills: [solid(true, "V1")] },
      ];
    },
  };
  const page: FakeNode = { id: "0:9", name: "PT", type: "PAGE", children: [text] };
  text.parent = page;
  const t = {
    page,
    byId: new Map([
      ["5:1", text],
      ["0:9", page],
    ]),
  };
  const a = (await runScript(AUDIT_SCRIPT, fakeFigma(t), { ...P0, pageName: "PT" })) as AuditOut;
  const hits = a.findings.filter((f) => f.nodeId === "5:1" && f.field === "textRangeFills");
  assert.equal(hits.length, 1, JSON.stringify(a.findings));
  assert.deepEqual(hits[0]?.kinds, ["invisible-paint"]);
  assert.equal(hits[0]?.index, 0);
  // bindings clean does not change text range fills: the plan skips them with a reason.
  assert.equal(cleanPlan(hits, DEFAULT_CLEAN_KINDS).items.length, 0);
});

// Workfiles the scope check ran before the await of the
// kind check; a node that another editor moved out of the scope during that await was unbound. The scope is checked
// again after the last await, in each branch of the write.
test("a node moved out of the scope during the kind check is not unbound", async () => {
  for (const [field, extra] of [
    ["fills", { index: 0 }],
    ["paddingLeft", {}],
  ] as const) {
    const t = tree();
    const n = t.byId.get("1:8")!;
    n["fills"] = [solid(true, "V9")]; // V9 is missing
    n["boundVariables"] = { ...(n["boundVariables"] as object), paddingLeft: alias("V9") };
    const set: string[] = [];
    n["setBoundVariable"] = (f: string) => void set.push(f);
    const other: FakeNode = { id: "0:7", name: "Ready", type: "PAGE", children: [] };
    const f = fakeFigma(t);
    const get = f.variables.getVariableByIdAsync;
    f.variables.getVariableByIdAsync = async (id: string) => {
      const r = await get(id);
      n.parent = other; // another editor moves the node to page Ready during the wait
      return r;
    };
    const r = (await runScript(UNBIND_SCRIPT, f, {
      items: [{ nodeId: "1:8", field, variableId: "V9", kinds: ["missing-variable"], ...extra }],
      scope: { pageName: "P1" },
    })) as { unbound: number; problems: { reason: string }[] };
    assert.equal(r.unbound, 0, field);
    assert.match(r.problems[0]?.reason ?? "", /outside the scope/, field);
    assert.deepEqual(set, [], field);
    assert.equal((n["fills"] as { boundVariables?: unknown }[])[0]?.boundVariables !== undefined, true, field);
  }
});

// Workfiles with the segments, the audit lost the gradient
// stops of a range paint and the aliases of boundVariables.textRangeFills that no segment paint showed.
test("workfiles range fills keep gradient stops and aliases that the segments do not show", async () => {
  const text: FakeNode = {
    id: "5:2",
    name: "Label",
    type: "TEXT",
    fills: Symbol("mixed"),
    boundVariables: { textRangeFills: [alias("VR"), alias("V1")] },
    getStyledTextSegments: () => [
      {
        characters: "ab",
        start: 0,
        end: 2,
        fills: [
          {
            type: "GRADIENT_LINEAR",
            visible: false,
            gradientStops: [{ position: 0, color: { r: 0, g: 0, b: 0, a: 1 }, boundVariables: { color: alias("VR") } }],
          },
        ],
      },
    ],
  };
  const page: FakeNode = { id: "0:9", name: "PT", type: "PAGE", children: [text] };
  text.parent = page;
  const t = {
    page,
    byId: new Map([
      ["5:2", text],
      ["0:9", page],
    ]),
  };
  const a = (await runScript(AUDIT_SCRIPT, fakeFigma(t), { ...P0, pageName: "PT" })) as AuditOut;
  const hits = a.findings.filter((f) => f.nodeId === "5:2" && f.field === "textRangeFills");
  const vr = hits.find((f) => f.variableId === "VR");
  assert.ok(vr, JSON.stringify(a.findings));
  assert.ok(vr.kinds.includes("invisible-paint") && vr.kinds.includes("old-collection"), JSON.stringify(vr));
  // V1 (an alias that no segment paint shows) is still counted as a binding.
  assert.ok(a.bindings >= 2, String(a.bindings));
});

// Scope checks for the binding plan.

test("a page name that names two pages is refused; the write scope is the page id", async () => {
  const t = tree();
  const page2: FakeNode = {
    id: "0:2",
    name: "P1",
    type: "PAGE",
    children: [],
  };
  const r2: FakeNode = { id: "2:1", name: "other", type: "RECTANGLE", fills: [solid(false, "V1")], parent: page2 };
  page2.children = [r2];
  t.byId.set("0:2", page2);
  t.byId.set("2:1", r2);
  const f = fakeFigma(t);
  f.root = { children: [t.page, page2] };
  await assert.rejects(runScript(AUDIT_SCRIPT, f, { ...P0, pageName: "P1" }), /USAGE: 2 pages/);
  // One page: the audit gives its id; the unbind refuses a node of another page with the same name.
  const a = (await runScript(AUDIT_SCRIPT, fakeFigma(tree()), { ...P0, pageName: "P1" })) as AuditOut & {
    pageIds: string[];
  };
  assert.deepEqual(a.pageIds, ["0:1"]);
  const item: CleanItem = { nodeId: "2:1", field: "fills", index: 0, variableId: "V1", kinds: ["invisible-paint"] };
  const r = (await runScript(UNBIND_SCRIPT, f, {
    items: [item],
    scope: { pageName: "P1", rootId: null, pageId: "0:1" },
  })) as {
    unbound: number;
    problems: { reason: string }[];
  };
  assert.equal(r.unbound, 0);
  assert.match(r.problems[0]?.reason ?? "", /outside the scope/);
  // The op gives the page id of the scan to the unbind.
  const calls: string[] = [];
  const ctx = fakeCtx(a, calls);
  const codes: string[] = [];
  const page = (
    ctx as unknown as { tabs: { run: (u: string, t: number, fn: (t: Tab) => Promise<unknown>) => Promise<unknown> } }
  ).tabs;
  const run0 = page.run;
  page.run = (u, tt, fn) =>
    run0(u, tt, (tab) => {
      const ev = tab.page.evaluate.bind(tab.page);
      (tab.page as unknown as { evaluate: (e: unknown) => unknown }).evaluate = (e: unknown) => {
        if (typeof e === "string") codes.push(e);
        return ev(e as string);
      };
      return fn(tab);
    });
  const dry = (await clean.run(ctx, { url: URL0, pageName: "P1" })).data as { planHash: string };
  await clean.run(ctx, {
    url: URL0,
    pageName: "P1",
    write: true,
    expectFileKey: SCRATCH,
    label: "clean test",
    planHash: dry.planHash,
  });
  const unbind = codes.find((c) => c.includes("let unbound = 0")) ?? "";
  assert.match(unbind, /"pageId":"0:1"/);
});

test("page name and root together are refused before the scan", async () => {
  const a = (await runScript(AUDIT_SCRIPT, fakeFigma(tree()), P0)) as AuditOut;
  const audit = BINDINGS_OPS.find((o) => o.id === "bindings.audit")!;
  const calls: string[] = [];
  await assert.rejects(audit.run(fakeCtx(a, calls), { url: URL0, pageName: "P1", rootId: "1:1" }), {
    code: "USAGE",
  });
  await assert.rejects(clean.run(fakeCtx(a, calls), { url: URL0, pageName: "P1", rootId: "1:1" }), { code: "USAGE" });
  assert.deepEqual(calls, []);
});

test("a planned missing variable that is found again and a paint that became visible: no unbind", async () => {
  const t = tree();
  const n = t.byId.get("1:8")!;
  n["fills"] = [solid(false, "V9")]; // V9 is missing, the paint is hidden
  const f = fakeFigma(t);
  f.variables.getVariableByIdAsync = (id: string) => {
    // During the lookup: the variable is available again and another editor shows the paint.
    n["fills"] = [solid(true, "V9")];
    return Promise.resolve({ id, name: "back", remote: false, variableCollectionId: "C1" });
  };
  const r = (await runScript(UNBIND_SCRIPT, f, {
    items: [
      { nodeId: "1:8", field: "fills", index: 0, variableId: "V9", kinds: ["missing-variable", "invisible-paint"] },
    ],
  })) as { unbound: number; failed: number; problems: { reason: string }[] };
  assert.equal(r.unbound, 0);
  assert.equal(r.failed, 1);
  assert.match(r.problems[0]?.reason ?? "", /changed since the plan/);
  assert.notEqual((n["fills"] as { boundVariables?: unknown }[])[0]?.boundVariables, undefined);
});

test("the plan hash binds the page id (a node moved to another page that got the name)", async () => {
  const a = (await runScript(AUDIT_SCRIPT, fakeFigma(tree()), { ...P0, pageName: "P1" })) as AuditOut & {
    pageIds: string[];
  };
  const calls: string[] = [];
  const dry = (await clean.run(fakeCtx(a, calls), { url: URL0, pageName: "P1" })).data as { planHash: string };
  // The same items on another page with the same name now (the first page was renamed): another hash, no write.
  const moved = { ...a, pageIds: ["0:2"] };
  calls.length = 0;
  await assert.rejects(
    clean.run(fakeCtx(moved, calls), {
      url: URL0,
      pageName: "P1",
      write: true,
      expectFileKey: SCRATCH,
      label: "clean test",
      planHash: dry.planHash,
    }),
    { code: "CONFIRM_INVALID" },
  );
  assert.deepEqual(calls, ["audit"]);
});

test("clean plan: a solid paint in a paint list with a PATTERN paint is skipped with a reason", async () => {
  const pattern = { type: "PATTERN", visible: true, sourceNodeId: "9:9" };
  const node: FakeNode = {
    id: "5:1",
    name: "patterned",
    type: "RECTANGLE",
    visible: true,
    fills: [solid(false, "V:p"), pattern],
    strokes: [solid(false, "V:q")],
    children: [],
  };
  const page: FakeNode = { id: "0:9", name: "P9", type: "PAGE", children: [node] };
  node.parent = page;
  const byId = new Map<string, FakeNode>([
    [node.id, node],
    [page.id, page],
  ]);
  const a = (await runScript(AUDIT_SCRIPT, fakeFigma({ page, byId }, []), { ...P0, rootId: "0:9" })) as {
    findings: Finding[];
  };
  const fill = a.findings.find((f) => f.field === "fills");
  const stroke = a.findings.find((f) => f.field === "strokes");
  assert.ok(fill && stroke, JSON.stringify(a.findings));
  assert.equal(fill.paintListHasPattern, true);
  assert.equal(stroke.paintListHasPattern, undefined);
  const plan = cleanPlan(a.findings, DEFAULT_CLEAN_KINDS);
  assert.deepEqual(
    plan.items.map((i) => i.field),
    ["strokes"],
  );
  assert.equal(plan.skipped["the paint list holds a PATTERN paint (the unbind would set the whole list)"], 1);
});

test("the audit findings stay as before (the second place of instance property bindings is for the compact read)", async () => {
  const inst = {
    id: "8:1",
    name: "inst",
    type: "INSTANCE",
    visible: true,
    componentProperties: { "Label#1:2": { type: "TEXT", value: "x", boundVariables: { value: alias("V1") } } },
    boundVariables: {},
    children: [],
  } as FakeNode;
  const page: FakeNode = { id: "0:8", name: "P8", type: "PAGE", children: [inst] };
  inst.parent = page;
  const byId = new Map<string, FakeNode>([
    [inst.id, inst],
    [page.id, page],
  ]);
  const a = (await runScript(AUDIT_SCRIPT, fakeFigma({ page, byId }, []), { ...P0, rootId: "0:8" })) as {
    findings: Finding[];
  };
  assert.deepEqual(a.findings, []);
});

// The audit gave paintListHasPattern, which the contract did not have, so a
// strict client refused the whole audit answer.
test("an audit finding with paintListHasPattern validates against spec/openapi.yaml", async () => {
  const { validateOutput } = await import("./openapi.ts");
  const { okEnvelope } = await import("../src/output.ts");
  const pattern = { type: "PATTERN", visible: true, sourceNodeId: "9:9" };
  const node: FakeNode = {
    id: "5:1",
    name: "patterned",
    type: "RECTANGLE",
    visible: true,
    fills: [solid(false, "V:p"), pattern],
    children: [],
  };
  const page: FakeNode = { id: "0:9", name: "P9", type: "PAGE", children: [node] };
  node.parent = page;
  const byId = new Map<string, FakeNode>([
    [node.id, node],
    [page.id, page],
  ]);
  const a = (await runScript(AUDIT_SCRIPT, fakeFigma({ page, byId }, []), { ...P0, rootId: "0:9" })) as AuditOut;
  assert.ok(a.findings.some((f) => f.paintListHasPattern === true));
  const env = okEnvelope("bindings.audit", { ...a, pages: ["P9"] }, {
    durationMs: 1,
    browser: { channel: "chrome", headless: true },
  } as never);
  assert.deepEqual(validateOutput("bindings.audit", env), []);
});

// The plan hash had the page id and the items but not the file, so a
// dry-run hash of a branch let bindings clean --write unbind the same ids in the main file. The hash binds the file key
// of the tab.
test("the clean plan hash binds the file of the dry-run", async () => {
  const items: CleanItem[] = [
    { nodeId: "5:1", field: "fills", index: 0, variableId: "V:p", kinds: ["invisible-paint"] },
  ];
  assert.notEqual(planHash(items, "0:1", "BranchKey0000000000001"), planHash(items, "0:1", "MainKey00000000000001"));
  const a = (await runScript(AUDIT_SCRIPT, fakeFigma(tree()), P0)) as AuditOut;
  const calls: string[] = [];
  const dry = (await clean.run(fakeCtx(a, calls), { url: URL0, pageName: "P1" })).data as {
    planHash: string;
    items: CleanItem[];
  };
  const { cleanPlan: plan } = await import("../src/bindings.ts");
  assert.notEqual(
    dry.planHash,
    planHash(
      plan(a.findings, DEFAULT_CLEAN_KINDS).items,
      (a as AuditOut & { pageIds: (string | null)[] }).pageIds[0] ?? null,
    ),
  );
});

// The tab key comes from the requested URL; after a redirect the page can show another file,
// which withWrite then checks. The hash binds the file key that the page shows (figma.fileKey).
test("the plan hash binds the file key of the page, not of the requested URL", async () => {
  const a = (await runScript(AUDIT_SCRIPT, fakeFigma(tree()), P0)) as AuditOut;
  const calls: string[] = [];
  const viaScratch = (await clean.run(fakeCtx(a, calls), { url: URL0, pageName: "P1" })).data as { planHash: string };
  // The tab was keyed by another URL, the page shows the scratch file: the same hash as for the scratch file.
  const viaOther = (await clean.run(fakeCtx(a, calls, "RequestedKey0000000001"), { url: URL0, pageName: "P1" }))
    .data as { planHash: string };
  assert.equal(viaOther.planHash, viaScratch.planHash);
});

// The tab can move to another file during the audit (a redirect); the hash then gave the
// audit of one file the key of the other. The file key is read before and after the audit; a change refuses.
test("a file key that changes during the audit refuses the plan", async () => {
  const a = (await runScript(AUDIT_SCRIPT, fakeFigma(tree()), P0)) as AuditOut;
  const ctx = fakeCtx(a, []);
  const tab = (
    await (ctx.tabs.run as (u: string, t: number, f: (t: Tab) => Promise<Tab>) => Promise<{ value: Tab }>)(
      URL0,
      1,
      (t) => Promise.resolve(t),
    )
  ).value;
  const page = tab.page as unknown as { evaluate: (e: unknown) => Promise<unknown> };
  const ev = page.evaluate;
  let keyReads = 0;
  page.evaluate = (e) =>
    typeof e === "string" && e.includes("figma.fileKey") && !e.includes("ORIGIN_REJECTED")
      ? Promise.resolve(++keyReads === 1 ? "BranchKey0000000000001" : SCRATCH)
      : ev(e);
  await assert.rejects(clean.run(ctx, { url: URL0, pageName: "P1" }), { code: "CONFIRM_INVALID" });
});

// The page could move to the main file after the second key read; withWrite then checked the
// main file and the branch plan was written there. The key of the scan must be the expected file key of the write
// before any version save; withWrite and the in-page check of the write script hold the same key after it.
test("a write needs the scanned file key to be the expected file key", async () => {
  const a = (await runScript(AUDIT_SCRIPT, fakeFigma(tree()), P0)) as AuditOut;
  const calls: string[] = [];
  const ctx = fakeCtx(a, calls);
  const tab = (
    await (ctx.tabs.run as (u: string, t: number, f: (t: Tab) => Promise<Tab>) => Promise<{ value: Tab }>)(
      URL0,
      1,
      (t) => Promise.resolve(t),
    )
  ).value;
  const page = tab.page as unknown as { evaluate: (e: unknown) => Promise<unknown> };
  const ev = page.evaluate;
  page.evaluate = (e) =>
    typeof e === "string" && e.includes("figma.fileKey") && !e.includes("ORIGIN_REJECTED")
      ? Promise.resolve("BranchKey0000000000001")
      : ev(e);
  const dry = (await clean.run(ctx, { url: URL0, pageName: "P1" })).data as { planHash: string };
  await assert.rejects(
    clean.run(ctx, {
      url: URL0,
      pageName: "P1",
      write: true,
      expectFileKey: SCRATCH,
      label: "clean test",
      planHash: dry.planHash,
    }),
    { code: "CONFIRM_INVALID" },
  );
  assert.ok(!calls.includes("saveVersion"), calls.join(","));
});

// With --root the hash had no scope (the page id only for --page-name),
// so a plan of root 0:1 was accepted for root 0:2 after the layers moved there. The hash binds the root id too.
test("the clean plan hash of --root binds the root", async () => {
  const a = (await runScript(AUDIT_SCRIPT, fakeFigma(tree()), P0)) as AuditOut;
  const run = async (rootId: string) =>
    ((await clean.run(fakeCtx(a, []), { url: URL0, rootId })).data as { planHash: string }).planHash;
  assert.notEqual(await run("0:1"), await run("0:2"));
});

// Two hidden fills bound to one variable; after the first unbind
// another editor swapped them, so the second item found the cleaned paint and counted "already" while a binding stayed.
// After the items, a planned binding that is still there and not counted as failed is a failure.
test("a binding left by a swap of the paints during the clean is a failure, not already", async () => {
  const node: FakeNode = {
    id: "5:1",
    name: "two",
    type: "RECTANGLE",
    visible: true,
    fills: [
      { ...solid(false, "V:p"), opacity: 0.5 },
      { ...solid(false, "V:p"), opacity: 0.7 },
    ],
    children: [],
  };
  let writes = 0;
  let fills = node.fills as unknown[];
  Object.defineProperty(node, "fills", {
    get: () => fills,
    // After the first write, another editor swaps the two paints.
    set: (v: unknown[]) => {
      fills = ++writes === 1 ? [v[1], v[0]] : v;
    },
  });
  const page: FakeNode = { id: "0:9", name: "P9", type: "PAGE", children: [node] };
  node.parent = page;
  const byId = new Map<string, FakeNode>([
    [node.id, node],
    [page.id, page],
  ]);
  const items: CleanItem[] = [
    { nodeId: "5:1", field: "fills", index: 0, variableId: "V:p", kinds: ["invisible-paint"] },
    { nodeId: "5:1", field: "fills", index: 1, variableId: "V:p", kinds: ["invisible-paint"] },
  ];
  const r = (await runScript(UNBIND_SCRIPT, fakeFigma({ page, byId }, []), { items })) as {
    unbound: number;
    already: number;
    failed: number;
  };
  const left = (fills as { boundVariables?: unknown }[]).filter((p) => p.boundVariables !== undefined).length;
  assert.equal(left, 1, "the swap left one binding");
  assert.equal(r.failed, 1, JSON.stringify(r));
  assert.equal(r.already, 0, JSON.stringify(r));
});

// Three hidden fills [V1, V1, V2]; after the first write the first two swap and the third goes.
// No list item without its binding counts as already.
test("a list item without its binding is a failure, never already", async () => {
  const node: FakeNode = {
    id: "5:2",
    name: "three",
    type: "RECTANGLE",
    visible: true,
    fills: [solid(false, "V1"), { ...solid(false, "V1"), opacity: 0.5 }, solid(false, "V2")],
    children: [],
  };
  let writes = 0;
  let fills = node.fills as unknown[];
  Object.defineProperty(node, "fills", {
    get: () => fills,
    set: (v: unknown[]) => {
      fills = ++writes === 1 ? [v[1], v[0]] : v;
    },
  });
  const page: FakeNode = { id: "0:9", name: "P9", type: "PAGE", children: [node] };
  node.parent = page;
  const byId = new Map<string, FakeNode>([
    [node.id, node],
    [page.id, page],
  ]);
  const items: CleanItem[] = [
    { nodeId: "5:2", field: "fills", index: 0, variableId: "V1", kinds: ["invisible-paint"] },
    { nodeId: "5:2", field: "fills", index: 1, variableId: "V1", kinds: ["invisible-paint"] },
    { nodeId: "5:2", field: "fills", index: 2, variableId: "V2", kinds: ["invisible-paint"] },
  ];
  const r = (await runScript(UNBIND_SCRIPT, fakeFigma({ page, byId }, []), { items })) as {
    already: number;
    failed: number;
  };
  assert.equal(r.already, 0, JSON.stringify(r));
  assert.equal(r.failed, 2, JSON.stringify(r));
});
