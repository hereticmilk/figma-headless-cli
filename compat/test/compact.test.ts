// figma_cli_read compact script (src/compact.ts) against a fake `figma` in a vm.
// Test isolation first (own state, test config): also for a direct node --test run.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import { COMPACT_SCRIPT, outline, type CompactNode } from "../src/compact.ts";

type N = Record<string, unknown>;
const black = [{ type: "SOLID", color: { r: 0, g: 0, b: 0 }, opacity: 1, visible: true }];
const text = (id: string, chars: string): N => ({
  id,
  type: "TEXT",
  name: chars,
  visible: true,
  width: 40.123456,
  height: 16,
  characters: chars,
  fills: black,
  fontSize: 18.719999313354492,
  fontName: { family: "Inter", style: "Bold" },
  layoutSizingHorizontal: "HUG",
  layoutSizingVertical: "HUG",
  opacity: 1,
  cornerRadius: undefined,
});
const card = (id: string, title: string): N => ({
  id,
  type: "FRAME",
  name: "Card",
  visible: true,
  width: 314,
  height: 190.44,
  opacity: 1,
  cornerRadius: 12,
  fills: [{ type: "SOLID", color: { r: 1, g: 1, b: 1 }, visible: true }],
  boundVariables: {
    topLeftRadius: { id: "V:1" },
    topRightRadius: { id: "V:1" },
    bottomLeftRadius: { id: "V:1" },
    bottomRightRadius: { id: "V:1" },
  },
  layoutMode: "VERTICAL",
  itemSpacing: 8.000000476837158,
  paddingTop: 16,
  paddingRight: 16,
  paddingBottom: 16,
  paddingLeft: 16,
  primaryAxisAlignItems: "MIN",
  counterAxisAlignItems: "MIN",
  children: [text(`${id}t`, title)],
});
const hiddenNode: N = { id: "9:9", type: "RECTANGLE", name: "hidden", visible: false, width: 1, height: 1 };
const root: N = {
  id: "1:1",
  type: "FRAME",
  name: "Grid",
  visible: true,
  width: 1440,
  height: 900,
  children: [card("2:1", "Card 0"), card("3:1", "Card 1"), hiddenNode],
};

async function run(P: N, top: N = root) {
  const root = top;
  const nodes = new Map<string, N>();
  const index = (n: N) => {
    nodes.set(String(n["id"]), n);
    for (const c of (n["children"] as N[] | undefined) ?? []) index(c);
  };
  index(root);
  const figma = {
    currentPage: root,
    getNodeByIdAsync: (id: string) => Promise.resolve(nodes.get(id) ?? null),
    getStyleByIdAsync: () => Promise.resolve(null),
    variables: {
      getVariableByIdAsync: (id: string) =>
        Promise.resolve(
          id === "V:1"
            ? { id, name: "radius/card", resolvedType: "FLOAT", variableCollectionId: "C:1" }
            : id === "V:2"
              ? { id, name: "font/heading", resolvedType: "FLOAT", variableCollectionId: "C:1" }
              : id === "V:3"
                ? { id, name: "content/label", resolvedType: "STRING", variableCollectionId: "C:1" }
                : id === "V:4"
                  ? { id, name: "font/body", resolvedType: "FLOAT", variableCollectionId: "C:1" }
                  : null,
        ),
      getVariableCollectionByIdAsync: () => Promise.resolve({ name: "Tokens" }),
    },
  };
  const raw: unknown = await vm.runInNewContext(`(async (figma, P) => { ${COMPACT_SCRIPT} })(figma, P)`, {
    figma,
    P,
    JSON,
    Math,
    Map,
    Object,
    Array,
    Promise,
  });
  return JSON.parse(JSON.stringify(raw)) as {
    tree: CompactNode;
    dictionary: { variables: Record<string, { id: string }> };
    stats: { hidden: number; nodes: number };
  };
}

const P = {
  nodeId: "1:1",
  depth: 5,
  detail: "compact",
  includeHidden: false,
  maxNodes: 100,
  maxText: 200,
  dedupe: true,
};

void test("compact: defaults and float noise left out, variables by name with a dictionary, hidden nodes dropped", async () => {
  const r = await run(P);
  const c0 = r.tree.children?.[0] as CompactNode;
  assert.equal(c0["opacity"], undefined);
  assert.deepEqual(c0["layout"], { mode: "VERTICAL", gap: 8, pad: 16 });
  assert.deepEqual(c0["vars"], { radius: "radius/card" });
  assert.deepEqual(r.dictionary.variables["radius/card"], { id: "V:1", type: "FLOAT", collection: "Tokens" });
  const t = c0.children?.[0] as CompactNode;
  assert.equal(t.name, undefined, "text name = characters is left out");
  assert.equal(t["fill"], undefined, "black text fill is the default");
  assert.equal(t["sizeH"], undefined);
  assert.equal(t["font"], "Inter Bold 18.72");
  assert.equal(r.stats.hidden, 1);
});

void test("compact: a repeated sibling becomes 'same as' with its texts (dedupe), off with dedupe false", async () => {
  const r = await run(P);
  assert.deepEqual(r.tree.children?.[1], { id: "3:1", same: "2:1", texts: ["Card 1"] });
  const full = await run({ ...P, dedupe: false });
  assert.equal((full.tree.children?.[1] as CompactNode).type, "FRAME");
});

void test("outline: one short line per node", async () => {
  const r = await run(P);
  const lines = outline(r.tree);
  assert.equal(
    lines[1],
    '  FRAME "Card" #2:1 314x190.44 VERTICAL gap8 pad16 fill=#ffffff radius=12 vars{radius=radius/card}',
  );
  assert.equal(lines[2], '    TEXT #2:1t 40.12x16 "Card 0" font=Inter Bold 18.72');
  assert.equal(lines[3], '  #3:1 = #2:1 texts=["Card 1"]');
});

void test("compact: text FIXED and HUG sizing stay apart at the same size", async () => {
  const fixed = { ...text("5:1", "A"), layoutSizingHorizontal: "FIXED", layoutSizingVertical: "FIXED" };
  const hug = text("5:2", "A");
  const fill = { ...text("5:3", "A"), layoutSizingHorizontal: "FILL" };
  const box = {
    id: "5:0",
    type: "FRAME",
    name: "Box",
    visible: true,
    width: 100,
    height: 50,
    layoutSizingHorizontal: "HUG",
    children: [fixed, hug, fill],
  };
  const r = await run({ ...P, nodeId: "5:0", detail: "full", dedupe: false }, box);
  const [a, b, c] = r.tree.children as CompactNode[];
  assert.equal(a?.["sizeH"], "FIXED");
  assert.equal(a?.["sizeV"], "FIXED");
  assert.equal(b?.["sizeH"], undefined, "HUG is the text default");
  assert.equal(b?.["sizeV"], undefined);
  assert.equal(c?.["sizeH"], "FILL");
  assert.equal(r.tree["sizeH"], "HUG", "a frame keeps HUG; FIXED is the frame default");
});

void test("compact: text field and instance property variable bindings stay, with the dictionary", async () => {
  const head = {
    ...text("6:1", "Title"),
    boundVariables: { fontSize: [{ id: "V:2" }], lineHeight: [{ id: "V:2" }, { id: "V:4" }] },
  };
  const inst = {
    id: "6:2",
    type: "INSTANCE",
    name: "Button",
    visible: true,
    width: 80,
    height: 32,
    getMainComponentAsync: () => Promise.resolve({ name: "Button", parent: null }),
    componentProperties: { "Label#1:2": { type: "TEXT", value: "Submit" } },
    boundVariables: { componentProperties: { "Label#1:2": { id: "V:3" } } },
  };
  const box = { id: "6:0", type: "FRAME", name: "Box", visible: true, width: 100, height: 50, children: [head, inst] };
  for (const detail of ["compact", "full"]) {
    const r = await run({ ...P, nodeId: "6:0", detail, dedupe: false }, box);
    const [h, i] = r.tree.children as CompactNode[];
    assert.deepEqual(h?.["vars"], { fontSize: "font/heading", lineHeight: ["font/heading", "font/body"] }, detail);
    assert.deepEqual(i?.["vars"], { "props.Label": "content/label" }, detail);
    assert.deepEqual(i?.["props"], { Label: "Submit" });
    assert.equal(r.dictionary.variables["font/heading"]?.id, "V:2");
    assert.equal(r.dictionary.variables["font/body"]?.id, "V:4");
    assert.equal(r.dictionary.variables["content/label"]?.id, "V:3");
  }
});

void test("compact: two instance properties with the same name keep their full keys in props and vars", async () => {
  const inst = {
    id: "7:1",
    type: "INSTANCE",
    name: "Dialog",
    visible: true,
    width: 80,
    height: 32,
    getMainComponentAsync: () => Promise.resolve({ name: "Dialog", parent: null }),
    componentProperties: {
      "Label#2:3": { type: "TEXT", value: "Buy" },
      "Label#4:5": { type: "TEXT", value: "Cancel" },
      "Icon#6:7": { type: "BOOLEAN", value: true },
    },
    boundVariables: { componentProperties: { "Label#2:3": { id: "V:3" } } },
  };
  const box = { id: "7:0", type: "FRAME", name: "Box", visible: true, width: 100, height: 50, children: [inst] };
  for (const detail of ["compact", "full"]) {
    const r = await run({ ...P, nodeId: "7:0", detail, dedupe: false }, box);
    const i = r.tree.children?.[0] as CompactNode;
    assert.deepEqual(i["props"], { "Label#2:3": "Buy", "Label#4:5": "Cancel", Icon: true }, detail);
    assert.deepEqual(i["vars"], { "props.Label#2:3": "content/label" }, detail);
  }
});

void test("compact: dedupe keeps a sibling whose instance property 'text' has another binding", async () => {
  const btn = (id: string, v: string) => ({
    id,
    type: "INSTANCE",
    name: "Button",
    visible: true,
    width: 80,
    height: 32,
    getMainComponentAsync: () => Promise.resolve({ name: "Button", parent: null }),
    componentProperties: { "text#1:1": { type: "TEXT", value: "Buy" } },
    boundVariables: { componentProperties: { "text#1:1": { id: v } } },
  });
  const cardOf = (id: string, v: string) => ({
    id,
    type: "FRAME",
    name: "Card",
    visible: true,
    width: 100,
    height: 50,
    children: [btn(`${id}b`, v)],
  });
  const box = {
    id: "8:0",
    type: "FRAME",
    name: "Box",
    visible: true,
    width: 300,
    height: 50,
    children: [cardOf("8:1", "V:3"), cardOf("8:2", "V:4")],
  };
  const r = await run({ ...P, nodeId: "8:0", detail: "compact", dedupe: true }, box);
  const second = r.tree.children?.[1] as CompactNode;
  assert.equal(second["same"], undefined, JSON.stringify(second));
  assert.deepEqual((second.children?.[0] as CompactNode)["vars"], { "props.text": "font/body" });
  // Control: the same binding still dedupes.
  const same = { ...box, children: [cardOf("8:1", "V:3"), cardOf("8:2", "V:3")] };
  const r2 = await run({ ...P, nodeId: "8:0", detail: "compact", dedupe: true }, same);
  assert.equal((r2.tree.children?.[1] as CompactNode)["same"], "8:1");
});

void test("compact: a variant property named id and bindings in componentProperties[name].boundVariables.value stay", async () => {
  const btn = (id: string, v: string) => ({
    id,
    type: "INSTANCE",
    name: "Pay",
    visible: true,
    width: 80,
    height: 32,
    getMainComponentAsync: () => Promise.resolve({ name: "Pay", parent: null }),
    componentProperties: {
      id: { type: "VARIANT", value: "main", boundVariables: { value: { type: "VARIABLE_ALIAS", id: "V:3" } } },
      "Label#1:1": { type: "TEXT", value: "Pay", boundVariables: { value: { type: "VARIABLE_ALIAS", id: v } } },
    },
    boundVariables: { componentProperties: { id: { type: "VARIABLE_ALIAS", id: "V:3" } } },
  });
  const cardOf = (id: string, v: string) => ({
    id,
    type: "FRAME",
    name: "Card",
    visible: true,
    width: 100,
    height: 50,
    children: [btn(`${id}b`, v)],
  });
  const box = {
    id: "9:0",
    type: "FRAME",
    name: "Box",
    visible: true,
    width: 300,
    height: 50,
    children: [cardOf("9:1", "V:2"), cardOf("9:2", "V:4")],
  };
  for (const detail of ["compact", "full"]) {
    const r = await run({ ...P, nodeId: "9:0", detail, dedupe: true }, box);
    const [c1, c2] = r.tree.children as CompactNode[];
    assert.equal(c2?.["same"], undefined, detail);
    assert.deepEqual(
      (c1?.children?.[0] as CompactNode)["vars"],
      { "props.id": "content/label", "props.Label": "font/heading" },
      detail,
    );
    assert.deepEqual(
      (c2?.children?.[0] as CompactNode)["vars"],
      { "props.id": "content/label", "props.Label": "font/body" },
      detail,
    );
    assert.equal(r.dictionary.variables["content/label"]?.id, "V:3");
  }
});

void test("compact: an instance property named constructor keeps its binding", async () => {
  const btn = (id: string, v: string) => ({
    id,
    type: "INSTANCE",
    name: "B",
    visible: true,
    width: 80,
    height: 32,
    getMainComponentAsync: () => Promise.resolve({ name: "B", parent: null }),
    componentProperties: {
      "constructor#1:1": { type: "TEXT", value: "Buy", boundVariables: { value: { type: "VARIABLE_ALIAS", id: v } } },
    },
  });
  const cardOf = (id: string, v: string) => ({
    id,
    type: "FRAME",
    name: "Card",
    visible: true,
    width: 100,
    height: 50,
    children: [btn(`${id}b`, v)],
  });
  const box = {
    id: "10:0",
    type: "FRAME",
    name: "Box",
    visible: true,
    width: 300,
    height: 50,
    children: [cardOf("10:1", "V:2"), cardOf("10:2", "V:4")],
  };
  const r = await run({ ...P, nodeId: "10:0", detail: "compact", dedupe: true }, box);
  const [c1, c2] = r.tree.children as CompactNode[];
  assert.equal(c2?.["same"], undefined);
  assert.deepEqual((c1?.children?.[0] as CompactNode)["vars"], { "props.constructor": "font/heading" });
  assert.deepEqual((c1?.children?.[0] as CompactNode)["props"], { constructor: "Buy" });
});

void test("compact: mixed text bindings keep their ranges, so dedupe keeps frames with other ranges", async () => {
  const seg = (start: number, end: number, id: string) => ({
    start,
    end,
    characters: "",
    boundVariables: { fontSize: { type: "VARIABLE_ALIAS", id } },
  });
  const t = (id: string, cut: number) => ({
    ...text(id, "Buy now"),
    boundVariables: {
      fontSize: [
        { type: "VARIABLE_ALIAS", id: "V:2" },
        { type: "VARIABLE_ALIAS", id: "V:4" },
      ],
    },
    getStyledTextSegments: () => [seg(0, cut, "V:2"), seg(cut, 7, "V:4")],
  });
  const cardOf = (id: string, cut: number) => ({
    id,
    type: "FRAME",
    name: "Card",
    visible: true,
    width: 100,
    height: 50,
    children: [t(`${id}t`, cut)],
  });
  const box = {
    id: "11:0",
    type: "FRAME",
    name: "Box",
    visible: true,
    width: 300,
    height: 50,
    children: [cardOf("11:1", 3), cardOf("11:2", 4)],
  };
  const r = await run({ ...P, nodeId: "11:0", detail: "compact", dedupe: true }, box);
  const [c1, c2] = r.tree.children as CompactNode[];
  assert.equal(c2?.["same"], undefined, JSON.stringify(c2));
  assert.deepEqual((c1?.children?.[0] as CompactNode)["vars"], {
    "fontSize[0-3]": "font/heading",
    "fontSize[3-7]": "font/body",
  });
  assert.deepEqual((c2?.children?.[0] as CompactNode)["vars"], {
    "fontSize[0-4]": "font/heading",
    "fontSize[4-7]": "font/body",
  });
});

void test("compact: one variable on a part of the text keeps its range", async () => {
  const t = (id: string, cut: number) => ({
    ...text(id, "Buy now"),
    boundVariables: { fontSize: [{ type: "VARIABLE_ALIAS", id: "V:2" }] },
    getStyledTextSegments: () =>
      cut === 7
        ? [{ start: 0, end: 7, characters: "", boundVariables: { fontSize: { type: "VARIABLE_ALIAS", id: "V:2" } } }]
        : [
            { start: 0, end: cut, characters: "", boundVariables: { fontSize: { type: "VARIABLE_ALIAS", id: "V:2" } } },
            { start: cut, end: 7, characters: "", boundVariables: {} },
          ],
  });
  const cardOf = (id: string, cut: number) => ({
    id,
    type: "FRAME",
    name: "Card",
    visible: true,
    width: 100,
    height: 50,
    children: [t(`${id}t`, cut)],
  });
  const box = {
    id: "12:0",
    type: "FRAME",
    name: "Box",
    visible: true,
    width: 300,
    height: 50,
    children: [cardOf("12:1", 3), cardOf("12:2", 4), cardOf("12:3", 7)],
  };
  const r = await run({ ...P, nodeId: "12:0", detail: "compact", dedupe: true }, box);
  const kids = r.tree.children as CompactNode[];
  assert.deepEqual(
    kids.map((k) => k["same"]),
    [undefined, undefined, undefined],
  );
  assert.deepEqual((kids[0]?.children?.[0] as CompactNode)["vars"], { "fontSize[0-3]": "font/heading" });
  assert.deepEqual((kids[2]?.children?.[0] as CompactNode)["vars"], { fontSize: "font/heading" });
});

void test("compact: a fill color bound on a part of the text keeps its range", async () => {
  const fill = (id?: string) => [
    {
      type: "SOLID",
      color: { r: 0, g: 0, b: 0 },
      visible: true,
      ...(id ? { boundVariables: { color: { type: "VARIABLE_ALIAS", id } } } : {}),
    },
  ];
  const t = (id: string, from: number, to: number) => ({
    ...text(id, "Buy now"),
    fills: Symbol("mixed"),
    boundVariables: { textRangeFills: [{ type: "VARIABLE_ALIAS", id: "V:2" }] },
    getStyledTextSegments: () => {
      const segs = [];
      if (from > 0) segs.push({ start: 0, end: from, characters: "", fills: fill() });
      segs.push({ start: from, end: to, characters: "", fills: fill("V:2") });
      if (to < 7) segs.push({ start: to, end: 7, characters: "", fills: fill() });
      return segs;
    },
  });
  const cardOf = (id: string, a: number, b: number) => ({
    id,
    type: "FRAME",
    name: "Card",
    visible: true,
    width: 100,
    height: 50,
    children: [t(`${id}t`, a, b)],
  });
  const box = {
    id: "13:0",
    type: "FRAME",
    name: "Box",
    visible: true,
    width: 300,
    height: 50,
    children: [cardOf("13:1", 0, 3), cardOf("13:2", 4, 7)],
  };
  const r = await run({ ...P, nodeId: "13:0", detail: "compact", dedupe: true }, box);
  const [c1, c2] = r.tree.children as CompactNode[];
  assert.equal(c2?.["same"], undefined);
  assert.deepEqual((c1?.children?.[0] as CompactNode)["vars"], { "text[0-3].fills[0]": "font/heading" });
  assert.deepEqual((c2?.children?.[0] as CompactNode)["vars"], { "text[4-7].fills[0]": "font/heading" });
});

void test("compact: a second bound fill of a text range keeps its index and range", async () => {
  const paint = (id: string) => ({
    type: "SOLID",
    color: { r: 0, g: 0, b: 0 },
    visible: true,
    boundVariables: { color: { type: "VARIABLE_ALIAS", id } },
  });
  const plain = { type: "SOLID", color: { r: 0, g: 0, b: 0 }, visible: true };
  const t = (id: string, from: number, to: number) => ({
    ...text(id, "Buy now"),
    fills: Symbol("mixed"),
    boundVariables: {
      textRangeFills: [
        { type: "VARIABLE_ALIAS", id: "V:2" },
        { type: "VARIABLE_ALIAS", id: "V:4" },
      ],
    },
    getStyledTextSegments: () => {
      const segs = [];
      if (from > 0) segs.push({ start: 0, end: from, characters: "", fills: [paint("V:2"), plain] });
      segs.push({ start: from, end: to, characters: "", fills: [paint("V:2"), paint("V:4")] });
      if (to < 7) segs.push({ start: to, end: 7, characters: "", fills: [paint("V:2"), plain] });
      return segs;
    },
  });
  const cardOf = (id: string, a: number, b: number) => ({
    id,
    type: "FRAME",
    name: "Card",
    visible: true,
    width: 100,
    height: 50,
    children: [t(`${id}t`, a, b)],
  });
  const box = {
    id: "14:0",
    type: "FRAME",
    name: "Box",
    visible: true,
    width: 300,
    height: 50,
    children: [cardOf("14:1", 0, 3), cardOf("14:2", 4, 7)],
  };
  const r = await run({ ...P, nodeId: "14:0", detail: "compact", dedupe: true }, box);
  const [c1, c2] = r.tree.children as CompactNode[];
  assert.equal(c2?.["same"], undefined);
  assert.deepEqual((c1?.children?.[0] as CompactNode)["vars"], {
    "text[0-3].fills[0]": "font/heading",
    "text[0-3].fills[1]": "font/body",
    "text[3-7].fills[0]": "font/heading",
  });
});

void test("a variable on a gradient stop of a node fill is in vars, and two frames with other images are not the same", async () => {
  const grad = (id?: string) => [
    {
      type: "GRADIENT_LINEAR",
      visible: true,
      gradientStops: [
        {
          position: 0,
          color: { r: 1, g: 0, b: 0, a: 1 },
          ...(id ? { boundVariables: { color: { type: "VARIABLE_ALIAS", id } } } : {}),
        },
        { position: 1, color: { r: 0, g: 0, b: 1, a: 1 } },
      ],
    },
  ];
  const rect = (id: string, fills: unknown) => ({
    id,
    type: "RECTANGLE",
    name: "R",
    visible: true,
    width: 10,
    height: 10,
    fills,
  });
  const frame = (id: string, fills: unknown) => ({
    id,
    type: "FRAME",
    name: "F",
    visible: true,
    width: 20,
    height: 20,
    children: [rect(`${id}r`, fills)],
  });
  const img = (hash: string) => [{ type: "IMAGE", scaleMode: "FILL", imageHash: hash, visible: true }];
  const box = {
    id: "15:0",
    type: "FRAME",
    name: "Box",
    visible: true,
    width: 300,
    height: 50,
    children: [frame("15:1", grad("V:2")), frame("15:2", grad()), frame("15:3", img("aaa")), frame("15:4", img("bbb"))],
  };
  const r = await run({ ...P, nodeId: "15:0", detail: "compact", dedupe: true }, box);
  const kids = r.tree.children as CompactNode[];
  assert.deepEqual((kids[0]?.children?.[0] as CompactNode)["vars"], { "fills[0].gradientStops[0]": "font/heading" });
  assert.equal(r.dictionary.variables["font/heading"]?.id, "V:2");
  assert.equal(kids[1]?.["same"], undefined, "a gradient without the binding is not the same");
  assert.equal(kids[3]?.["same"], undefined, "another image hash is not the same");
});

void test("grid fields, a styled fill binding and other texts in one structure", async () => {
  const grids = (sub: string) => [
    { pattern: "COLUMNS", count: 4, gutterSize: 8, boundVariables: { [sub]: { type: "VARIABLE_ALIAS", id: "V:1" } } },
  ];
  const fr = (id: string, sub: string) => ({
    id,
    type: "FRAME",
    name: "G",
    visible: true,
    width: 10,
    height: 10,
    layoutGrids: grids(sub),
    children: [{ id: `${id}c`, type: "RECTANGLE", name: "r", visible: true, width: 1, height: 1 }],
  });
  const styled = {
    id: "16:9",
    type: "RECTANGLE",
    name: "S",
    visible: true,
    width: 1,
    height: 1,
    fillStyleId: "S:1",
    fills: [
      {
        type: "SOLID",
        color: { r: 0, g: 0, b: 0 },
        visible: true,
        boundVariables: { color: { type: "VARIABLE_ALIAS", id: "V:2" } },
      },
    ],
  };
  const seg = (chars: string) => [{ start: 0, end: chars.length, characters: chars, boundVariables: {}, fills: [] }];
  const card = (id: string, chars: string) => ({
    id,
    type: "FRAME",
    name: "Card",
    visible: true,
    width: 10,
    height: 10,
    children: [{ ...text(`${id}t`, chars), getStyledTextSegments: () => seg(chars) }],
  });
  const box = {
    id: "16:0",
    type: "FRAME",
    name: "Box",
    visible: true,
    width: 300,
    height: 50,
    children: [fr("16:1", "count"), fr("16:2", "gutterSize"), styled, card("16:3", "Card 0"), card("16:4", "Card 10")],
  };
  const r = await run({ ...P, nodeId: "16:0", detail: "compact", dedupe: true }, box);
  const kids = r.tree.children as CompactNode[];
  assert.deepEqual(kids[0]?.["vars"], { "layoutGrids[0].count": "radius/card" });
  assert.equal(kids[1]?.["same"], undefined, "another grid field is not the same");
  assert.deepEqual(kids[2]?.["vars"], { "fills[0].color": "font/heading" });
  assert.equal(kids[4]?.["same"], "16:3", "other texts in one structure are the same (texts listed apart)");
});

void test("style ranges of one text, effects that differ and shader properties", async () => {
  const red = [{ type: "SOLID", color: { r: 1, g: 0, b: 0 }, visible: true }];
  const blk = [{ type: "SOLID", color: { r: 0, g: 0, b: 0 }, visible: true }];
  const t = (id: string, cut: number) => ({
    ...text(id, "12 345 USD"),
    fills: Symbol("mixed"),
    getStyledTextSegments: () => [
      { start: 0, end: cut, characters: "", boundVariables: {}, fills: red },
      { start: cut, end: 10, characters: "", boundVariables: {}, fills: blk },
    ],
  });
  const card = (id: string, child: unknown) => ({
    id,
    type: "FRAME",
    name: "C",
    visible: true,
    width: 10,
    height: 10,
    children: [child],
  });
  const shadow = (x: number, y: number) => [
    {
      type: "DROP_SHADOW",
      visible: true,
      radius: 1,
      offset: { x, y },
      spread: 4,
      color: { r: 0, g: 0, b: 0, a: 0.25 },
    },
  ];
  const rect = (id: string, extra: Record<string, unknown>) => ({
    id,
    type: "RECTANGLE",
    name: "r",
    visible: true,
    width: 1,
    height: 1,
    ...extra,
  });
  const shader = [{ type: "SHADER", visible: true, properties: { accent: { type: "VARIABLE_ALIAS", id: "V:2" } } }];
  const box = {
    id: "17:0",
    type: "FRAME",
    name: "Box",
    visible: true,
    width: 300,
    height: 50,
    children: [
      card("17:1", t("17:1t", 2)),
      card("17:2", t("17:2t", 6)),
      card("17:3", rect("17:3r", { effects: shadow(28, 6) })),
      card("17:4", rect("17:4r", { effects: shadow(1, 20) })),
      card("17:5", rect("17:5r", { fills: shader })),
    ],
  };
  const r = await run({ ...P, nodeId: "17:0", detail: "compact", dedupe: true }, box);
  const kids = r.tree.children as CompactNode[];
  assert.equal(kids[1]?.["same"], undefined, "another style range of the same text is not the same");
  assert.equal(kids[3]?.["same"], undefined, "other shadow values are not the same");
  assert.deepEqual((kids[4]?.children?.[0] as CompactNode)["vars"], { "fills[0].properties.accent": "font/heading" });
});

void test("other font styles with the same ranges are not the same; a shader effect binding is in vars", async () => {
  const blk = [{ type: "SOLID", color: { r: 0, g: 0, b: 0 }, visible: true }];
  // Fields like the Plugin API: only the requested fields, and an unknown field name throws.
  const KNOWN = new Set([
    "fontName",
    "fontSize",
    "fontWeight",
    "fills",
    "boundVariables",
    "textDecoration",
    "textCase",
  ]);
  const t = (id: string, style: string) => ({
    ...text(id, "12 345 USD"),
    fontName: Symbol("mixed"),
    getStyledTextSegments: (fields: string[]) => {
      for (const f of fields) if (!KNOWN.has(f)) throw new Error(`unknown field ${f}`);
      const seg = (start: number, end: number, s: string) => {
        const all: Record<string, unknown> = {
          start,
          end,
          characters: "",
          fontName: { family: "Inter", style: s },
          fontSize: 14,
          fontWeight: s === "Bold" ? 700 : 400,
          fills: blk,
          boundVariables: {},
          textDecoration: "NONE",
          textCase: "ORIGINAL",
        };
        return Object.fromEntries(
          Object.entries(all).filter(([k]) => ["start", "end", "characters", ...fields].includes(k)),
        );
      };
      return [seg(0, 6, style), seg(6, 10, "Regular")];
    },
  });
  const card = (id: string, child: unknown) => ({
    id,
    type: "FRAME",
    name: "C",
    visible: true,
    width: 10,
    height: 10,
    children: [child],
  });
  const fx = [{ type: "SHADER", visible: true, properties: { p1: { type: "VARIABLE_ALIAS", id: "V:2" } } }];
  const box = {
    id: "18:0",
    type: "FRAME",
    name: "Box",
    visible: true,
    width: 300,
    height: 50,
    children: [
      card("18:1", t("18:1t", "Bold")),
      card("18:2", t("18:2t", "Italic")),
      card("18:3", { id: "18:3r", type: "RECTANGLE", name: "r", visible: true, width: 1, height: 1, effects: fx }),
    ],
  };
  const r = await run({ ...P, nodeId: "18:0", detail: "compact", dedupe: true }, box);
  const kids = r.tree.children as CompactNode[];
  assert.equal(kids[1]?.["same"], undefined, "Bold and Italic on the same range are not the same");
  assert.deepEqual((kids[2]?.children?.[0] as CompactNode)["vars"], { "effects[0].properties.p1": "font/heading" });
});

void test("the dedupe key reads every field of StyledTextSegment in the Plugin API typings", async () => {
  const fs = await import("node:fs");
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const dts = fs.readFileSync(req.resolve("@figma/plugin-typings/plugin-api.d.ts"), "utf8");
  const body = dts.slice(dts.indexOf("interface StyledTextSegment {"));
  const block = body.slice(0, body.indexOf("\n}\n"));
  const typed = [...block.matchAll(/^ {2}([a-zA-Z]+)\??:/gm)]
    .map((m) => m[1] as string)
    .filter((k) => !["characters", "start", "end"].includes(k))
    .sort();
  const m = /const SEGMENT_FIELDS = (\[[^\]]*\])/.exec(COMPACT_SCRIPT);
  assert.ok(m, "SEGMENT_FIELDS in the compact script");
  const listed = (JSON.parse(m[1] as string) as string[]).sort();
  assert.deepEqual(listed, typed);
});

// A shader property can hold the variable alias deeper (a
// point color, a gradient stop color: plugin-api.d.ts ShaderProperty value forms); the compact read saw only a property
// that is the alias itself.
void test("nested shader property bindings are in vars with their path", async () => {
  const shader = [
    {
      type: "SHADER",
      visible: true,
      properties: {
        point: { x: 0, y: 0, color: { type: "VARIABLE_ALIAS", id: "V:2" } },
        ramp: { stops: [{ position: 0, color: { type: "VARIABLE_ALIAS", id: "V:2" } }] },
      },
    },
  ];
  const box = {
    id: "18:0",
    type: "FRAME",
    name: "Box",
    visible: true,
    width: 10,
    height: 10,
    children: [{ id: "18:1", type: "RECTANGLE", name: "r", visible: true, width: 1, height: 1, fills: shader }],
  };
  const r = await run({ ...P, nodeId: "18:0", detail: "compact", dedupe: true }, box);
  const kid = (r.tree.children as CompactNode[])[0] as CompactNode;
  assert.deepEqual(kid["vars"], {
    "fills[0].properties.point.color": "font/heading",
    "fills[0].properties.ramp.stops[0].color": "font/heading",
  });
});
