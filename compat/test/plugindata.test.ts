// Test isolation first (own state, test config): also for a direct node --test run.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import { readOnlyMembrane, WRITE_NAME_RE } from "../../src/eval.ts";
import { pluginDataMembrane, PLUGIN_DATA_NS } from "../src/plugindata.ts";

/** Fake nodes as in the page: private plugin data throws without a plugin id; shared plugin data works. */
function fakeFigma() {
  const shared = new Map<string, string>();
  const seenArgs: unknown[] = [];
  class Node {
    id: string;
    constructor(id: string) {
      this.id = id;
    }
    getPluginData(): string {
      throw new Error("in getPluginData: Cannot get private plugin data in a plugin without an ID.");
    }
    setPluginData(): void {
      throw new Error("in setPluginData: Cannot set private plugin data in a plugin without an ID.");
    }
    getPluginDataKeys(): string[] {
      throw new Error("in getPluginDataKeys: Cannot get private plugin data in a plugin without an ID.");
    }
    getSharedPluginData(ns: string, k: string): string {
      return shared.get(`${this.id}/${ns}/${k}`) ?? "";
    }
    setSharedPluginData(ns: string, k: string, v: string): void {
      shared.set(`${this.id}/${ns}/${k}`, v);
    }
    getSharedPluginDataKeys(ns: string): string[] {
      return [...shared.keys()].filter((x) => x.startsWith(`${this.id}/${ns}/`)).map((x) => x.split("/")[2] as string);
    }
  }
  const a = new Node("1:1");
  const b = new Node("1:2");
  const figma = {
    root: { children: [a, b] },
    getNodeById: (id: string) => [a, b].find((n) => n.id === id) ?? null,
    combineAsVariants(nodes: unknown[]) {
      seenArgs.push(...nodes);
      return nodes.every((n) => n === a || n === b);
    },
    bytes: () => new Uint8Array([1, 2]),
  };
  return { figma, shared, seenArgs, a, b };
}

void test("plugin data: setPluginData/getPluginData/getPluginDataKeys work through shared plugin data (write mode)", () => {
  const f = fakeFigma();
  const F = pluginDataMembrane(f.figma, PLUGIN_DATA_NS) as typeof f.figma;
  const node = F.root.children[0] as unknown as {
    setPluginData(k: string, v: string): void;
    getPluginData(k: string): string;
    getPluginDataKeys(): string[];
  };
  node.setPluginData("k", "v");
  assert.equal(node.getPluginData("k"), "v");
  assert.deepEqual(node.getPluginDataKeys(), ["k"]);
  assert.equal(f.shared.get(`1:1/${PLUGIN_DATA_NS}/k`), "v");
});

void test("plugin data: wrapped nodes go back to the API unwrapped (arrays too); identity is kept", () => {
  const f = fakeFigma();
  const F = pluginDataMembrane(f.figma, PLUGIN_DATA_NS) as typeof f.figma;
  const kids = F.root.children;
  assert.equal(F.combineAsVariants([kids[0], kids[1]]), true);
  assert.equal(f.seenArgs[0], f.a);
  assert.equal(F.root.children[0], F.root.children[0]);
  assert.equal(F.getNodeById("1:2"), kids[1]);
  assert.ok(F.bytes() instanceof Uint8Array);
});

void test("plugin data over the core read membrane: get works, set is rejected (read class)", () => {
  const f = fakeFigma();
  const F = pluginDataMembrane(readOnlyMembrane(f.figma, WRITE_NAME_RE), PLUGIN_DATA_NS) as typeof f.figma;
  const node = F.root.children[0] as unknown as {
    setPluginData(k: string, v: string): void;
    getPluginData(k: string): string;
  };
  assert.equal(node.getPluginData("k"), "");
  assert.throws(() => node.setPluginData("k", "v"), /WRITE_REJECTED/);
  assert.equal(f.shared.size, 0);
});

void test("plugin data membrane runs in a page realm (no outside names)", () => {
  const f = fakeFigma();
  const ctx = vm.createContext({ figma: f.figma });
  const F = vm.runInContext(
    `(${pluginDataMembrane.toString()})(figma, ${JSON.stringify(PLUGIN_DATA_NS)})`,
    ctx,
  ) as typeof f.figma;
  (F.root.children[1] as unknown as { setPluginData(k: string, v: string): void }).setPluginData("x", "y");
  assert.equal(f.shared.get(`1:2/${PLUGIN_DATA_NS}/x`), "y");
});

void test("plugin data: findAllWithCriteria({ pluginData: { keys } }) searches shared plugin data of the namespace (write and read mode)", () => {
  const seen: unknown[] = [];
  const hit = { id: "5:1" };
  const node = {
    id: "5:0",
    findAllWithCriteria(c: Record<string, unknown>) {
      seen.push(c);
      const sp = c["sharedPluginData"] as { namespace: string; keys: string[] } | undefined;
      return sp?.namespace === PLUGIN_DATA_NS && sp.keys.includes("svgImport") ? [hit] : [];
    },
  };
  for (const root of [node, readOnlyMembrane(node, WRITE_NAME_RE)]) {
    seen.length = 0;
    const F = pluginDataMembrane(root, PLUGIN_DATA_NS) as typeof node;
    const r = F.findAllWithCriteria({ pluginData: { keys: ["svgImport"] }, types: ["FRAME"] });
    assert.equal(r.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(seen[0])), {
      types: ["FRAME"],
      sharedPluginData: { namespace: PLUGIN_DATA_NS, keys: ["svgImport"] },
    });
    // Other criteria pass unchanged.
    F.findAllWithCriteria({ types: ["TEXT"] });
    assert.deepEqual(JSON.parse(JSON.stringify(seen[1])), { types: ["TEXT"] });
  }
});

void test("plugin data: array methods (map) keep the mapping for the nodes they pass, also over the read membrane", () => {
  const shared = new Map<string, string>([[`${PLUGIN_DATA_NS}/svgImport`, '{"runId":"r1"}']]);
  const hit = {
    id: "5:1",
    getPluginData: () => {
      throw new Error("in getPluginData: Cannot get private plugin data in a plugin without an ID.");
    },
    getSharedPluginData: (ns: string, k: string) => shared.get(`${ns}/${k}`) ?? "",
  };
  const node = { id: "5:0", findAllWithCriteria: () => [hit] };
  for (const root of [node, readOnlyMembrane(node, WRITE_NAME_RE)]) {
    const F = pluginDataMembrane(root, PLUGIN_DATA_NS) as {
      findAllWithCriteria(c: unknown): { getPluginData(k: string): string }[];
    };
    const hits = F.findAllWithCriteria({ pluginData: { keys: ["svgImport"] } });
    assert.deepEqual(
      JSON.parse(JSON.stringify(hits.map((n) => n.getPluginData("svgImport")))), // a wrapped array: proxy with an empty shadow target
      ['{"runId":"r1"}'],
    );
  }
});

void test("plugin data: a node from an array method (selection.find) is the same proxy and goes back unwrapped", () => {
  const f = fakeFigma();
  const F = pluginDataMembrane(f.figma, PLUGIN_DATA_NS) as typeof f.figma;
  const kids = F.root.children;
  const found = kids.find((n) => (n as { id: string }).id === "1:2");
  assert.equal(found, kids[1], "no proxy of a proxy");
  const mapped = kids.map((n) => n);
  assert.equal(mapped[0], kids[0]);
  f.seenArgs.length = 0;
  assert.equal(F.combineAsVariants([found, mapped[0]]), true);
  assert.equal(f.seenArgs[0], f.b, "the API gets the real node");
  assert.equal(f.seenArgs[1], f.a);
});
