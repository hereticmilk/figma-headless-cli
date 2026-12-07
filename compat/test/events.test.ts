// Change events without page events (2026-12-03 probe: documentchange, nodechange, stylechange, selectionchange give 0
// events for the page `figma`): the host diffs a snapshot and posts DOCUMENT_CHANGE / SELECTION_CHANGE / PAGE_CHANGE.
// Test isolation first (own state, test config): also for a direct node --test run.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import { buildHostInstall } from "../src/host.ts";
import { pluginFile } from "../src/upstream.ts";

type Msg = Record<string, unknown>;

function fakeFigma() {
  let nextId = 10;
  const mk = (type: string, name: string, parent: unknown) => ({
    id: `1:${nextId++}`,
    type,
    name,
    parent,
    x: 0,
    y: 0,
    width: 10,
    height: 10,
    visible: true,
    description: "",
    remove() {
      const p = this.parent as { children: unknown[] };
      p.children = p.children.filter((c) => c !== this);
    },
  });
  const page: Record<string, unknown> & { children: unknown[]; selection: unknown[] } = {
    id: "0:1",
    type: "PAGE",
    name: "Page 1",
    selection: [],
    children: [],
    findAll(f: (n: unknown) => boolean) {
      return this.children.filter(f);
    },
  };
  const page2 = { ...page, id: "0:2", name: "Page 2", children: [], selection: [] };
  const figma: Record<string, unknown> = {
    editorType: "figma",
    fileKey: "TESTKEY000000000000000",
    mixed: Symbol("mixed"),
    root: { id: "0:0", type: "DOCUMENT", name: "f", children: [page, page2] },
    currentPage: page,
    variables: {
      getLocalVariablesAsync: () => Promise.resolve([]),
      getLocalVariableCollectionsAsync: () => Promise.resolve([]),
    },
    loadAllPagesAsync: () => Promise.resolve(),
    on: () => undefined,
    getLocalPaintStylesAsync: () => Promise.resolve([]),
    getLocalTextStylesAsync: () => Promise.resolve([]),
    getLocalEffectStylesAsync: () => Promise.resolve([]),
    getLocalGridStylesAsync: () => Promise.resolve([]),
    getNodeByIdAsync: (id: string) =>
      Promise.resolve((page.children as { id: string }[]).find((n) => n.id === id) ?? null),
    createRectangle() {
      const n = mk("RECTANGLE", "Rectangle", page);
      page.children.push(n);
      return n;
    },
    setCurrentPageAsync(p: unknown) {
      figma["currentPage"] = p;
      return Promise.resolve();
    },
    ui: {},
    showUI: () => undefined,
    clientStorage: {},
  };
  return { figma, page };
}

async function load() {
  const f = fakeFigma();
  const ctx = vm.createContext({
    figma: f.figma,
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    setTimeout,
    clearTimeout,
    btoa,
    atob,
  });
  await vm.runInContext(`(async (figma) => {${buildHostInstall(pluginFile("code.js"))}\n})(globalThis.figma)`, ctx);
  const raw = vm.runInContext("globalThis.__figmaCompatHost", ctx) as {
    dispatch(m: Msg, mode: string): Promise<Msg[]>;
    drain(): Msg[];
    changes(): Promise<{ installId: string; msgs: Msg[] }>;
    select(ids: string[]): Promise<Msg[]>;
  };
  // changes() returns the install id with the messages; the tests below read the messages.
  const host = {
    dispatch: (m: Msg, mode: string) => raw.dispatch(m, mode),
    drain: () => raw.drain(),
    select: (ids: string[]) => raw.select(ids),
    changes: async () => (await raw.changes()).msgs,
    changesWithId: () => raw.changes(),
  };
  await host.changes(); // baseline ready, buffer clean
  host.drain();
  return { ...f, host, ctx };
}

void test("the host sends SELECTION_CHANGE and PAGE_CHANGE after each command, without a compare", async () => {
  const h = await load();
  for (const id of ["r1", "r2"]) {
    // The same page and the same empty selection twice: each command end sends both.
    const out = await h.host.dispatch(
      { type: "EXECUTE_CODE", requestId: id, code: "return 1;", timeout: 1000 },
      "read",
    );
    const types = out.map((m) => m["type"]);
    assert.ok(types.includes("SELECTION_CHANGE"), `${id}: ${JSON.stringify(types)}`);
    assert.ok(types.includes("PAGE_CHANGE"), `${id}: ${JSON.stringify(types)}`);
  }
  // A page switch with two empty selections sends the new page.
  const sw = await h.host.dispatch(
    {
      type: "EXECUTE_CODE",
      requestId: "s1",
      code: "await figma.setCurrentPageAsync(figma.root.children[1]); return 1;",
      timeout: 1000,
    },
    "write",
  );
  const pc = sw.filter((m) => m["type"] === "PAGE_CHANGE").pop();
  assert.equal((pc?.["data"] as { pageId?: string } | undefined)?.pageId, "0:2");
});

void test("changes() returns the install id of the host; another install has another id", async () => {
  const h1 = await load();
  const h2 = await load();
  const a = await h1.host.changesWithId();
  const b = await h1.host.changesWithId();
  const c = await h2.host.changesWithId();
  assert.equal(typeof a.installId, "string");
  assert.equal(a.installId, b.installId);
  assert.notEqual(a.installId, c.installId);
});

void test("events: a write command that creates a node posts DOCUMENT_CHANGE with the node id", async () => {
  const h = await load();
  const out = await h.host.dispatch(
    { type: "EXECUTE_CODE", requestId: "w1", code: "return figma.createRectangle().id;", timeout: 1000 },
    "write",
  );
  const dc = out.find((m) => m["type"] === "DOCUMENT_CHANGE");
  assert.ok(dc, JSON.stringify(out.map((m) => m["type"])));
  const data = dc["data"] as { hasNodeChanges: boolean; changedNodeIds: string[]; changeCount: number };
  assert.equal(data.hasNodeChanges, true);
  assert.equal(data.changedNodeIds.length, 1);
});

void test("events: changes() finds a change made outside any command (another client), also a description (METADATA_CHANGE)", async () => {
  const h = await load();
  const n = (h.figma["createRectangle"] as () => { name: string; description: string })();
  await h.host.changes();
  n.name = "renamed";
  n.description = "new text";
  const out = await h.host.changes();
  assert.ok(out.some((m) => m["type"] === "DOCUMENT_CHANGE"));
  const meta = out.find((m) => m["type"] === "METADATA_CHANGE");
  assert.ok(meta);
  assert.equal(((meta["data"] as { changes: Msg[] }).changes[0] ?? {})["new_value"], "new text");
  const again = await h.host.changes();
  assert.ok(
    !again.some((m) => m["type"] === "DOCUMENT_CHANGE" || m["type"] === "METADATA_CHANGE"),
    "no change, no event",
  );
});

void test("events: select(ids) sets the selection and posts SELECTION_CHANGE with the code.js snapshot shape", async () => {
  const h = await load();
  const n = (h.figma["createRectangle"] as () => { id: string })();
  const out = await h.host.select([n.id]);
  const sc = out.find((m) => m["type"] === "SELECTION_CHANGE");
  assert.ok(sc);
  const d = sc["data"] as { count: number; nodes: { id: string }[]; page: string };
  assert.equal(d.count, 1);
  assert.equal(d.nodes[0]?.id, n.id);
  assert.equal(d.page, "Page 1");
});

void test("events: a page switch in a command posts PAGE_CHANGE", async () => {
  const h = await load();
  const out = await h.host.dispatch(
    {
      type: "EXECUTE_CODE",
      requestId: "w2",
      code: "await figma.setCurrentPageAsync(figma.root.children[1]); return 1;",
      timeout: 1000,
    },
    "write",
  );
  const pc = out.find((m) => m["type"] === "PAGE_CHANGE");
  assert.ok(pc);
  assert.equal((pc["data"] as { pageId: string }).pageId, "0:2");
});

void test("events: a change of one property that the old snapshot did not have (corner radius) posts DOCUMENT_CHANGE", async () => {
  const h = await load();
  const n = (h.figma["createRectangle"] as () => { id: string; cornerRadius: number })();
  n.cornerRadius = 0;
  await h.host.changes();
  n.cornerRadius = 8;
  const out = await h.host.changes();
  const dc = out.find((m) => m["type"] === "DOCUMENT_CHANGE");
  assert.ok(dc, JSON.stringify(out.map((m) => m["type"])));
  assert.deepEqual([...(dc["data"] as { changedNodeIds: string[] }).changedNodeIds], [n.id]);
});

void test("events: a colour change of a local paint style (no rename) posts DOCUMENT_CHANGE", async () => {
  const h = await load();
  const style = { id: "S:1", name: "Brand", description: "", paints: [{ type: "SOLID", color: { r: 1, g: 0, b: 0 } }] };
  h.figma["getLocalPaintStylesAsync"] = () => Promise.resolve([style]);
  await h.host.changes();
  h.host.drain();
  style.paints = [{ type: "SOLID", color: { r: 0, g: 0, b: 1 } }];
  const out = await h.host.changes();
  assert.ok(
    out.some((m) => m["type"] === "DOCUMENT_CHANGE"),
    JSON.stringify(out.map((m) => m["type"])),
  );
});

void test("write commands run in the core write membrane: a page remove is refused; a confirmed gate may remove it", async () => {
  const h = await load();
  const root = h.figma["root"] as { children: Record<string, unknown>[] };
  const page2 = root.children[1] as Record<string, unknown>;
  page2["remove"] = () => {
    root.children = root.children.filter((p) => p !== page2);
  };
  const code = "figma.root.children[1].remove(); return 1;";
  const out = await h.host.dispatch({ type: "EXECUTE_CODE", requestId: "d1", code, timeout: 1000 }, "write");
  assert.equal(root.children.length, 2, "the page is still there");
  assert.match(JSON.stringify(out), /DESTRUCTIVE|WRITE_REJECTED|refused/i);
  await h.host.dispatch({ type: "EXECUTE_CODE", requestId: "d2", code, timeout: 1000 }, "gate");
  assert.equal(root.children.length, 1, "a confirmed gate removes it");
});

void test("events: an annotation text change alone posts DOCUMENT_CHANGE with the node id", async () => {
  const h = await load();
  const n = (h.figma["createRectangle"] as () => { id: string; annotations: unknown[] })();
  n.annotations = [{ label: "old" }];
  await h.host.changes();
  n.annotations = [{ label: "new" }];
  const out = await h.host.changes();
  const dc = out.find((m) => m["type"] === "DOCUMENT_CHANGE");
  assert.ok(dc, JSON.stringify(out.map((m) => m["type"])));
  assert.deepEqual([...(dc["data"] as { changedNodeIds: string[] }).changedNodeIds], [n.id]);
});

void test("events: an annotation change posts METADATA_CHANGE with field annotations and the new value", async () => {
  const h = await load();
  const n = (h.figma["createRectangle"] as () => { id: string; annotations: unknown[] })();
  n.annotations = [{ label: "old" }];
  await h.host.changes();
  n.annotations = [{ label: "new" }];
  const out = await h.host.changes();
  const meta = out.find((m) => m["type"] === "METADATA_CHANGE");
  assert.ok(meta, JSON.stringify(out.map((m) => m["type"])));
  const c = (meta["data"] as { changes: Msg[] }).changes[0] ?? {};
  assert.equal(c["node_id"], n.id);
  assert.equal(c["field"], "annotations");
  assert.equal(
    JSON.stringify(c["new_value"]),
    JSON.stringify([{ label: "new", labelMarkdown: null, categoryId: null, properties: [] }]),
  );
});

void test("events: a reorder of two layers posts DOCUMENT_CHANGE for their parent", async () => {
  const h = await load();
  const mk = h.figma["createRectangle"] as () => { id: string };
  const a = mk();
  const b = mk();
  await h.host.changes();
  const page = h.page as unknown as { children: unknown[]; id: string };
  page.children = [...page.children].reverse();
  const out = await h.host.changes();
  const dc = out.find((m) => m["type"] === "DOCUMENT_CHANGE");
  assert.ok(dc, JSON.stringify(out.map((m) => m["type"])));
  assert.ok([...(dc["data"] as { changedNodeIds: string[] }).changedNodeIds].includes(page.id));
  assert.ok(a.id !== b.id);
});

void test("events: a description-only change posts DOCUMENT_CHANGE and METADATA_CHANGE", async () => {
  const h = await load();
  const n = (h.figma["createRectangle"] as () => { id: string; description: string; descriptionMarkdown?: string })();
  n.description = "Old";
  n.descriptionMarkdown = "Old";
  await h.host.changes();
  n.description = "New";
  const out = await h.host.changes();
  const dc = out.find((m) => m["type"] === "DOCUMENT_CHANGE");
  assert.ok(dc, JSON.stringify(out.map((m) => m["type"])));
  assert.equal(JSON.stringify((dc["data"] as { changedNodeIds: string[] }).changedNodeIds), JSON.stringify([n.id]));
  const meta = out.find((m) => m["type"] === "METADATA_CHANGE");
  assert.equal(
    JSON.stringify((meta?.["data"] as { changes: Msg[] }).changes.map((c) => [c["field"], c["new_value"]])),
    JSON.stringify([["description", "New"]]),
  );
  // Markdown only (code.js:7806-7824: field "description", the new Markdown value).
  n.descriptionMarkdown = "**New**";
  const out2 = await h.host.changes();
  assert.ok(
    out2.some((m) => m["type"] === "DOCUMENT_CHANGE"),
    JSON.stringify(out2.map((m) => m["type"])),
  );
  const meta2 = out2.find((m) => m["type"] === "METADATA_CHANGE");
  assert.equal(
    JSON.stringify((meta2?.["data"] as { changes: Msg[] }).changes.map((c) => [c["field"], c["new_value"]])),
    JSON.stringify([["description", "**New**"]]),
  );
});

void test("events: select(ids) on two pages fails with USAGE and keeps the page and the selection", async () => {
  const h = await load();
  const a = (h.figma["createRectangle"] as () => { id: string; parent: unknown })();
  const root = h.figma["root"] as { children: { children: unknown[] }[] };
  const page2 = root.children[1] as { children: unknown[] };
  const b = { ...a, id: "2:2", parent: page2 };
  page2.children.push(b);
  h.figma["getNodeByIdAsync"] = (id: string) => Promise.resolve(id === a.id ? a : id === b.id ? b : null);
  await h.host.select([a.id]);
  await assert.rejects(h.host.select([a.id, b.id]), /^Error: USAGE: .*more than one page/);
  assert.equal(h.figma["currentPage"], h.page);
  assert.equal(JSON.stringify((h.page.selection as { id: string }[]).map((n) => n.id)), JSON.stringify([a.id]));
  // Order does not matter: the first node on page 2 also fails before the page switch.
  await assert.rejects(h.host.select([b.id, a.id]), /USAGE/);
  assert.equal(h.figma["currentPage"], h.page);
});

void test("events: select(ids) of a page node fails with USAGE before the page switch", async () => {
  const h = await load();
  const root = h.figma["root"] as { children: unknown[] };
  const page2 = root.children[1] as { id: string };
  h.figma["getNodeByIdAsync"] = (id: string) => Promise.resolve(id === page2.id ? page2 : null);
  await assert.rejects(h.host.select([page2.id]), /^Error: USAGE: node 0:2 is a PAGE/);
  assert.equal(h.figma["currentPage"], h.page);
});

void test("events: a Markdown-only edit of a style description is a style change", async () => {
  const h = await load();
  const style = {
    id: "S:1",
    name: "Caption",
    description: "Use for captions",
    descriptionMarkdown: "Use for captions",
  };
  h.figma["getLocalTextStylesAsync"] = () => Promise.resolve([style]);
  await h.host.changes();
  style.descriptionMarkdown = "Use for **captions**";
  const out = await h.host.changes();
  const dc = out.find((m) => m["type"] === "DOCUMENT_CHANGE");
  assert.ok(dc, JSON.stringify(out.map((m) => m["type"])));
  assert.equal((dc["data"] as { hasStyleChanges: boolean }).hasStyleChanges, true);
});

void test("events: a node moved to another page during the page switch fails USAGE before the selection", async () => {
  const h = await load();
  const root = h.figma["root"] as { children: { id: string; children: unknown[] }[] };
  const page2 = root.children[1] as { id: string; children: unknown[]; selection?: unknown[] };
  const page3 = { id: "0:3", type: "PAGE", name: "Page 3", children: [], selection: [] };
  const a = { id: "2:1", type: "RECTANGLE", name: "a", parent: page2 as unknown };
  const b = { id: "2:2", type: "RECTANGLE", name: "b", parent: page2 as unknown };
  h.figma["getNodeByIdAsync"] = (id: string) => Promise.resolve(id === a.id ? a : id === b.id ? b : null);
  h.figma["setCurrentPageAsync"] = (p: unknown) => {
    h.figma["currentPage"] = p;
    b.parent = page3; // another editor moves b while the page switches
    return Promise.resolve();
  };
  await assert.rejects(h.host.select([a.id, b.id]), /^Error: USAGE: a node moved to another page/);
  // The page changed: its state is posted for the readers of the selection.
  assert.ok(h.host.drain().some((m) => m["type"] === "PAGE_CHANGE"));
  assert.equal(JSON.stringify(page2.selection ?? []), "[]");
});

void test("a change after the first 50 selected nodes reaches the UI without changing the upstream payload", async () => {
  const h = await load();
  const { BridgeRuntime } = await import("../src/runtime.ts");
  const runtime = new BridgeRuntime(
    { tabs: {}, context: {} } as never,
    { client: {}, pid: 1, close: () => Promise.resolve() } as never,
    9462,
  );
  const sent: Msg[] = [];
  const b = {
    key: "TESTKEY000000000000000",
    ui: { isClosed: () => false, evaluate: (_fn: unknown, m: Msg) => (sent.push(m), Promise.resolve()) },
  };
  const makeNode = h.figma["createRectangle"] as () => unknown;
  const selection = Array.from({ length: 51 }, () => makeNode());
  let readable = false;
  Object.defineProperty(selection[0], "name", {
    get() {
      if (!readable) throw new Error("The selected cell's properties are unavailable.");
      return "Cell";
    },
  });
  h.page.selection = selection;
  await runtime.toUi(b as never, await h.host.changes());
  readable = true;
  await runtime.toUi(b as never, await h.host.changes());
  assert.equal(
    sent.filter((m) => m["type"] === "SELECTION_CHANGE").length,
    1,
    "same IDs when the cell becomes readable",
  );
  h.page.selection = [...selection.slice(0, 50), makeNode()];
  await runtime.toUi(b as never, await h.host.changes());
  const messages = sent.filter((m) => m["type"] === "SELECTION_CHANGE");
  assert.equal(messages.length, 2);
  for (const [index, message] of messages.entries()) {
    const data = message["data"] as { nodes: unknown[]; count: number };
    assert.equal(data.nodes.length, index === 0 ? 49 : 50);
    assert.equal(data.count, 51);
    assert.deepEqual(Object.keys(message).sort(), ["data", "type"]);
  }
});
