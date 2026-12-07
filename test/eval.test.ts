// Enforced read class. The edit gate is tested in test/editgate.test.ts. The fake mirrors these editor behaviors:
// the page-level `figma` is frozen; documentchange events are batched (async); variables do not emit documentchange.
import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildEvalExpression, readOnlyMembrane, WRITE_NAME_RE, type EvalOutcome } from "../src/eval.ts";

interface FakeState {
  nodes: { id: string; name: string; parent: string | null; removed?: boolean }[];
  values: Record<string, number>;
  undoPoint?: { nodes: string; values: string };
  listeners: ((e: unknown) => void)[];
  log: string[];
}

function makeFigma(state: FakeState) {
  const emit = (type: string, id: string) => {
    const ev = { documentChanges: [{ type, id, origin: "LOCAL" }] };
    setTimeout(() => state.listeners.forEach((l) => l(ev)), 10);
  };
  interface FakeNode {
    id: string;
    name: string;
    readonly parent: FakeNode | null;
    type: string;
    remove(): void;
  }
  const nodeObj = (n: FakeState["nodes"][number]): FakeNode =>
    Object.freeze({
      id: n.id,
      get name() {
        return n.name;
      },
      set name(v: string) {
        n.name = v;
        state.log.push("set name");
        emit("PROPERTY_CHANGE", n.id);
      },
      get parent(): FakeNode | null {
        const p = state.nodes.find((x) => x.id === n.parent);
        return p ? nodeObj(p) : null;
      },
      type: "FRAME",
      remove() {
        n.removed = true;
        state.log.push("remove");
        emit("DELETE", n.id);
      },
    });
  const variable = Object.freeze({
    id: "V:1",
    name: "v1",
    get valuesByMode() {
      return { m1: state.values["V:1"] };
    },
    scopes: [],
    setValueForMode(_m: string, v: number) {
      state.values["V:1"] = v;
      state.log.push("setValueForMode");
    },
  });
  const figma = Object.freeze({
    fileKey: "SCRATCHKEY0001",
    root: Object.freeze({
      type: "DOCUMENT",
      name: "Scratch",
      get children() {
        return state.nodes.filter((n) => !n.removed && n.parent === null).map(nodeObj);
      },
    }),
    getNodeById: (id: string) => {
      const n = state.nodes.find((x) => x.id === id && !x.removed);
      return n ? nodeObj(n) : null;
    },
    variables: Object.freeze({
      getLocalVariableCollectionsAsync: () =>
        Promise.resolve([
          {
            id: "C:1",
            name: "Platform",
            modes: [{ modeId: "m1", name: "Web" }],
            defaultModeId: "m1",
            variableIds: ["V:1"],
          },
        ]),
      getLocalVariablesAsync: () => Promise.resolve([variable]),
    }),
    createFrame: () => {
      state.nodes.push({ id: `N:${state.nodes.length + 1}`, name: "Frame", parent: null });
      state.log.push("createFrame");
      emit("CREATE", "N:new");
    },
    loadAllPagesAsync: () => Promise.resolve(),
    saveVersionHistoryAsync: () => (state.log.push("save"), Promise.resolve({ id: "v1" })),
    on: (_t: string, l: (e: unknown) => void) => void state.listeners.push(l),
    off: (_t: string, l: (e: unknown) => void) => void (state.listeners = state.listeners.filter((x) => x !== l)),
    commitUndo: () =>
      void (state.undoPoint = { nodes: JSON.stringify(state.nodes), values: JSON.stringify(state.values) }),
    triggerUndo: () => {
      if (state.undoPoint) {
        state.nodes = JSON.parse(state.undoPoint.nodes) as FakeState["nodes"];
        state.values = JSON.parse(state.undoPoint.values) as Record<string, number>;
        state.log.push("undo");
      }
    },
  });
  return figma;
}

function fresh(): FakeState {
  return {
    nodes: [
      { id: "1:1", name: "Page frame", parent: null },
      { id: "1:2", name: "Child", parent: "1:1" },
    ],
    values: { "V:1": 4 },
    listeners: [],
    log: [],
  };
}

async function run(
  code: string,
  cls: "read" | "write",
  state: FakeState,
  extra: Partial<Parameters<typeof buildEvalExpression>[1]> = {},
): Promise<EvalOutcome> {
  const g = globalThis as { figma?: unknown; location?: unknown; __figmaCliPagesLoaded?: unknown };
  g.figma = makeFigma(state);
  g.location = { origin: "https://www.figma.com" };
  try {
    return (await (0, eval)(
      buildEvalExpression(code, {
        cls,
        maxBytes: 100_000,
        denyKeys: ["WorkKitAAAAAAAAAAAAAAA"],
        ...extra,
      }),
    )) as EvalOutcome; // gitleaks:allow (public file key)
  } finally {
    delete g.figma;
    delete g.location;
    delete g.__figmaCliPagesLoaded;
  }
}

test("membrane on a frozen object wraps nested values (shadow target, no Proxy invariant error)", () => {
  const state = fresh();
  const ro = readOnlyMembrane(makeFigma(state), WRITE_NAME_RE) as ReturnType<typeof makeFigma>;
  const child = ro.getNodeById("1:2");
  assert.ok(child);
  assert.throws(() => child.remove(), /WRITE_REJECTED/);
  assert.equal(ro.root.name, "Scratch");
  assert.deepEqual(state.log, []);
});

// Honest read scripts that the original keyword filter rejected.
// Expected results from the fixture (fresh(): page frame 1:1 "Page frame" with child 1:2) (a
// permitted read must also return the right data, not any data).
for (const [why, code, expected] of [
  ["node.parent", "const n = figma.getNodeById('1:2'); return n.parent.name;", "Page frame"],
  [
    "own keys top and self",
    "const top = 1; const o = { top, self: 2, parent: 3 }; return o;",
    { top: 1, self: 2, parent: 3 },
  ],
  [
    "assignment to own result object",
    "const out = {}; out.names = figma.root.children.map((c) => c.name); out.count = 1; out.count += 1; return out;",
    { names: ["Page frame"], count: 2 },
  ],
  ["globalThis read", "return typeof globalThis.figma;", "object"],
] as const) {
  test(`read class permits: ${why}`, async () => {
    const state = fresh();
    const r = await run(code, "read", state);
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual(r.result, expected);
    assert.deepEqual(state.log, []);
  });
}

// Restored from the spike tests: the read class refuses a version save through `figma`.
test("read class refuses saveVersionHistoryAsync through figma (WRITE_REJECTED, no save)", async () => {
  const state = fresh();
  const r = await run("await figma.saveVersionHistoryAsync('x'); return 1;", "read", state);
  assert.match(r.error ?? "", /WRITE_REJECTED/);
  assert.ok(!state.log.includes("save"));
});

for (const [why, code, logWord] of [
  ["node.remove()", "figma.getNodeById('1:2').remove(); return 1;", "remove"],
  ["assignment to a node field", "const n = figma.getNodeById('1:2'); n.name = 'x'; return 1;", "set name"],
  [
    "setValueForMode",
    "const [v] = await figma.variables.getLocalVariablesAsync(); v.setValueForMode('m1', 9); return 1;",
    "setValueForMode",
  ],
  ["figma.createFrame()", "figma.createFrame(); return 1;", "createFrame"],
] as const) {
  test(`read class rejects ${why} before it acts`, async () => {
    const state = fresh();
    const before = JSON.stringify([state.nodes, state.values]);
    const r = await run(code, "read", state);
    assert.match(r.error ?? "", /WRITE_REJECTED/);
    assert.ok(!state.log.includes(logWord), `the fake saw ${logWord}`);
    assert.equal(JSON.stringify([state.nodes, state.values]), before);
  });
}

// Writes through the raw global `figma` are stopped by the edit gate (frames held, dropped, tab reloaded):
// test/editgate.test.ts and the live run in the scratch file (task Log). The fake has no WebSocket.

test("write class: needs the expected file key and refuses a denied key, in the page", async () => {
  const ok = await run("figma.createFrame(); return 1;", "write", fresh(), { expectFileKey: "SCRATCHKEY0001" });
  assert.equal(ok.result, 1);
  await assert.rejects(run("return 1;", "write", fresh(), { expectFileKey: "OTHERKEY00001" }), /EXPECT_FILE_KEY/);
  await assert.rejects(
    run("return 1;", "write", fresh(), { expectFileKey: "SCRATCHKEY0001", denyKeys: ["SCRATCHKEY0001"] }),
    /DENIED_FILE/,
  );
});

test("eval refuses a realm that is not https://www.figma.com", async () => {
  const g = globalThis as { figma?: unknown; location?: unknown };
  g.figma = makeFigma(fresh());
  g.location = { origin: "https://ads.example" };
  try {
    await assert.rejects(
      (0, eval)(buildEvalExpression("return 1;", { cls: "read", maxBytes: 10, denyKeys: [] })) as Promise<unknown>,
      /ORIGIN_REJECTED/,
    );
  } finally {
    delete g.figma;
    delete g.location;
  }
});

test("result size limit", async () => {
  const r = await run("return 'x'.repeat(200000);", "read", fresh());
  assert.match(r.error ?? "", /RESULT_TOO_LARGE/);
});

// No throw after the user code. A result that does not serialize is a script error (out.error),
// so it can never be mapped to DENIED_FILE or other pre-check codes.
test("a result that does not serialize gives out.error, not a thrown error", async () => {
  const out = await run('return { toJSON() { throw new Error("DENIED_FILE: fake"); } };', "write", fresh(), {
    expectFileKey: "SCRATCHKEY0001",
  });
  assert.equal(out.error, "RESULT_NOT_SERIALIZABLE");
  // A thrown value whose message getter throws must not escape either.
  const out2 = await run(
    'return { toJSON() { throw { get message() { throw new Error("DENIED_FILE: fake"); } }; } };',
    "write",
    fresh(),
    { expectFileKey: "SCRATCHKEY0001" },
  );
  assert.equal(out2.error, "RESULT_NOT_SERIALIZABLE");
  const out3 = await run('throw { get message() { throw new Error("DENIED_FILE: fake"); } };', "write", fresh(), {
    expectFileKey: "SCRATCHKEY0001",
  });
  assert.equal(out3.error, "SCRIPT_THREW_UNREADABLE_VALUE");
});

// the write class must not run destructive deletes without a gate.
test("write membrane: destructive remove() refused, normal changes and single node deletes pass", async () => {
  const { types } = await import("node:util");
  const log: string[] = [];
  const mk = (o: Record<string, unknown>) => ({ ...o, remove: () => void log.push(`remove ${String(o["id"])}`) });
  const frame: Record<string, unknown> = mk({
    id: "F",
    type: "FRAME",
    name: "a",
    findOne: () => null,
    fills: [{ type: "SOLID", opacity: 1 }],
  });
  const root = {
    collection: mk({ id: "C", variableIds: ["V"] }),
    variable: mk({ id: "V", resolvedType: "FLOAT" }),
    page: mk({ id: "P", type: "PAGE" }),
    component: mk({ id: "K", type: "COMPONENT", findOne: () => null }),
    holder: mk({
      id: "H",
      type: "FRAME",
      findOne: (f: (n: { type: string }) => boolean) => (f({ type: "COMPONENT" }) ? {} : null),
    }),
    style: mk({ id: "S", type: "PAINT" }),
    frame,
  };
  const api = readOnlyMembrane(root, WRITE_NAME_RE, "write") as typeof root & {
    frame: { remove(): void; name: string; fills: unknown[] };
  };
  for (const k of ["collection", "variable", "page", "component", "holder", "style"] as const)
    assert.throws(() => (api[k] as { remove(): void }).remove(), /DESTRUCTIVE_REJECTED/, k);
  api.frame.name = "b";
  assert.equal(frame["name"], "b");
  api.frame.fills = [...api.frame.fills.map((p) => ({ ...(p as object), opacity: 0.5 }))];
  const fills = frame["fills"] as unknown[];
  assert.equal(types.isProxy(fills), false);
  assert.equal(types.isProxy(fills[0]), false);
  assert.deepEqual(fills, [{ type: "SOLID", opacity: 0.5 }]);
  api.frame.remove();
  assert.deepEqual(log, ["remove F"]);
});

// callbacks of host methods (findChildren, findAll) get wrapped objects.
test("membrane wraps the arguments of callbacks of host methods (read and write)", () => {
  const log: string[] = [];
  const page = { id: "P", type: "PAGE", name: "old", remove: () => void log.push("remove page") };
  const root = {
    findChildren: (f: (n: unknown) => boolean) => [page].filter((p) => f(p)),
  };
  const w = readOnlyMembrane(root, WRITE_NAME_RE, "write") as typeof root;
  assert.throws(() => w.findChildren((p) => ((p as { remove(): void }).remove(), true)), /DESTRUCTIVE_REJECTED/);
  const r = readOnlyMembrane(root, WRITE_NAME_RE, "read") as typeof root;
  assert.throws(() => r.findChildren((p) => (((p as { name: string }).name = "x"), true)), /WRITE_REJECTED/);
  assert.deepEqual(log, []);
  assert.equal(page.name, "old");
  // A callback result still works as a filter.
  assert.equal(r.findChildren((p) => (p as { id: string }).id === "P").length, 1);
});

// a saved remove method is checked at the call, not when it was read.
test("write membrane checks remove() at each call (a component moved in after the method was read)", () => {
  const log: string[] = [];
  const children: { type: string }[] = [];
  const frame = {
    id: "F",
    type: "FRAME",
    findOne: (f: (n: { type: string }) => boolean) => children.find((c) => f(c)) ?? null,
    remove: () => void log.push("remove F"),
  };
  const api = readOnlyMembrane({ frame }, WRITE_NAME_RE, "write") as { frame: { remove: (this: void) => void } };
  const saved = api.frame.remove;
  children.push({ type: "COMPONENT" });
  assert.throws(() => saved(), /DESTRUCTIVE_REJECTED/);
  children.length = 0;
  saved();
  assert.deepEqual(log, ["remove F"]);
});

// Remove() of a page through a descriptor, the prototype, or call() with another this.
test("write membrane: remove() reached through a descriptor, the prototype or call() is checked too", () => {
  const log: string[] = [];
  class PageNode {
    type = "PAGE";
    id = "P";
    remove() {
      log.push(`remove ${this.id}`);
    }
  }
  const page = new PageNode();
  const own = { type: "PAGE", id: "Q", remove: () => void log.push("remove Q") };
  const frame = new (class {
    type = "FRAME";
    id = "F";
    findOne() {
      return null;
    }
    remove() {
      log.push(`remove ${this.id}`);
    }
  })();
  const api = readOnlyMembrane({ page, own, frame }, WRITE_NAME_RE, "write") as {
    page: PageNode;
    own: { remove: () => void };
    frame: { remove: () => void };
  };
  const d = Object.getOwnPropertyDescriptor(api.own, "remove");
  assert.throws(() => (d?.value as () => void)(), /DESTRUCTIVE_REJECTED/, "descriptor");
  const proto = Object.getPrototypeOf(api.page) as { remove: (this: unknown) => void };
  assert.throws(() => proto.remove.call(api.page), /DESTRUCTIVE_REJECTED/, "prototype + call");
  const frameRemove = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(api.frame), "remove")?.value as (
    this: unknown,
  ) => void;
  assert.throws(() => frameRemove.call(api.page), /DESTRUCTIVE_REJECTED/, "frame remove called on a page");
  api.frame.remove();
  assert.deepEqual(log, ["remove F"]);
});

// In a write script, globalThis.figma is the membrane too, and the raw
// global comes back after the script (also after an error).
test("write class: globalThis.figma is the membrane during the script and is restored after it", async () => {
  const state = fresh();
  const g = globalThis as { figma?: unknown };
  for (const code of [
    "return { same: globalThis.figma === figma };",
    "if (globalThis.figma === figma) throw new Error('boom'); return null;",
  ]) {
    const out = await (async () => {
      const r = await run(code, "write", state, { expectFileKey: "SCRATCHKEY0001" });
      return r;
    })();
    if (code.startsWith("return")) assert.deepEqual(out.result, { same: true });
    else assert.equal(out.error, "boom");
  }
  // Read class: the global is not touched.
  const r = await run("return { same: globalThis.figma === figma };", "read", state);
  assert.deepEqual(r.result, { same: false });
  // Restore: run() deletes the global after each call; check the restore inside one call with a raw marker.
  const raw = makeFigma(state);
  g.figma = raw;
  (globalThis as { location?: unknown }).location = { origin: "https://www.figma.com" };
  try {
    await (0, eval)(
      buildEvalExpression("return 1;", {
        cls: "write",
        maxBytes: 1000,
        denyKeys: [],
        expectFileKey: "SCRATCHKEY0001",
      }),
    );
    assert.equal(g.figma, raw);
  } finally {
    delete g.figma;
    delete (globalThis as { location?: unknown }).location;
    delete (globalThis as { __figmaCliPagesLoaded?: unknown }).__figmaCliPagesLoaded;
  }
});

// A script may declare its own self, window or globalThis.
test("a script can declare its own self, window and globalThis (read and write)", async () => {
  for (const cls of ["read", "write"] as const) {
    const out = await run(
      'const self = { name: "local" }; const window = 1; let globalThis = 2; return self.name + window + globalThis;',
      cls,
      fresh(),
      cls === "write" ? { expectFileKey: "SCRATCHKEY0001" } : {},
    );
    assert.equal(out.error, undefined, String(out.error));
    assert.equal(out.result, "local12");
  }
});

// Keep this test last in the file: it leaves a non-configurable global figma getter.
// Figma can expose `window.figma` as a non-configurable getter.
// Write scripts must still see the membrane as globalThis.figma, window.figma and self.figma.
test("write class: the membrane also through a non-configurable figma getter", async () => {
  const state = fresh();
  const raw = makeFigma(state);
  const sandbox = globalThis as { figma?: unknown; location?: unknown; __figmaCliPagesLoaded?: unknown };
  const had = Object.getOwnPropertyDescriptor(globalThis, "figma");
  // node --test runs each file in its own process: a non-configurable global here only affects this file.
  Object.defineProperty(globalThis, "figma", { get: () => raw, configurable: false, enumerable: true });
  sandbox.location = { origin: "https://www.figma.com" };
  try {
    const out = (await (0, eval)(
      buildEvalExpression(
        "return { g: globalThis.figma === figma, w: (typeof window === 'undefined' ? globalThis : window).figma === figma, s: (typeof self === 'undefined' ? globalThis : self).figma === figma, t: typeof globalThis.setTimeout, p: typeof globalThis.Promise.resolve };",
        { cls: "write", maxBytes: 10_000, denyKeys: [], expectFileKey: "SCRATCHKEY0001" },
      ),
    )) as EvalOutcome;
    assert.deepEqual(out.result, { g: true, w: true, s: true, t: "function", p: "function" });
    assert.equal(sandbox.figma, raw);
  } finally {
    delete sandbox.location;
    delete sandbox.__figmaCliPagesLoaded;
    assert.equal(had, undefined);
  }
});
