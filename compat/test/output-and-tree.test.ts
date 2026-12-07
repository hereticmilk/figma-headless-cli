// Test isolation first (own state, test config): also for a direct node --test run.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { toolHome } from "../../src/paths.ts";
import { COMPACT_SCRIPT, outline } from "../src/compact.ts";
import { assertOutputPaths, renderRead } from "../src/ops.ts";

void test("an existing non-empty folder as outputPath of an overwrite tool needs overwrite: true", () => {
  const dir = path.join(toolHome(), "compat-test", `output-and-tree-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "tokens.css"), ":root{}");
  assert.throws(
    () => assertOutputPaths("figma_export_tokens", { outputPath: dir, format: "css-vars" }, dir),
    /overwrite: true/,
  );
  assertOutputPaths("figma_export_tokens", { outputPath: dir, overwrite: true, format: "css-vars" }, dir);
  const empty = path.join(dir, "empty");
  fs.mkdirSync(empty, { recursive: true });
  assertOutputPaths("figma_export_tokens", { outputPath: empty, format: "css-vars" }, dir);
});

void test("two styles with one name get two dictionary keys (each key names one id)", async () => {
  const mk = (id: string, sid: string) => ({
    id,
    type: "RECTANGLE",
    name: id,
    visible: true,
    width: 1,
    height: 1,
    fillStyleId: sid,
  });
  const root = {
    id: "1:1",
    type: "FRAME",
    name: "r",
    visible: true,
    width: 1,
    height: 1,
    children: [mk("2:1", "S:1"), mk("2:2", "S:2")],
  };
  const figma = {
    getNodeByIdAsync: () => Promise.resolve(root),
    getStyleByIdAsync: (id: string) => Promise.resolve({ id, name: "Surface/Primary", type: "PAINT" }),
    variables: {
      getVariableByIdAsync: () => Promise.resolve(null),
      getVariableCollectionByIdAsync: () => Promise.resolve(null),
    },
  };
  const P = {
    nodeId: "1:1",
    depth: 2,
    detail: "compact",
    includeHidden: false,
    maxNodes: 10,
    maxText: 10,
    dedupe: false,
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
  const r = JSON.parse(JSON.stringify(raw)) as {
    tree: { children: { fill: string[] }[] };
    dictionary: { styles: Record<string, { id: string }> };
  };
  const names = r.tree.children.map((c) => (c.fill[0] ?? "").replace(/^style\((.*)\)$/, "$1"));
  assert.notEqual(names[0], names[1]);
  assert.equal(r.dictionary.styles[names[0] ?? ""]?.id, "S:1");
  assert.equal(r.dictionary.styles[names[1] ?? ""]?.id, "S:2");
});

void test("outline of a hidden root (tree null) does not throw", () => {
  assert.match(renderRead({ tree: null, dictionary: {}, stats: { hidden: 1 } }, "outline"), /no visible node/);
  assert.equal(outline({ id: "1", type: "FRAME", name: "x" }).length, 1);
});
