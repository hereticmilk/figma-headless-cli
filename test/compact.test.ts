// Compact read output: rules U, I, D, R of
// src/compact.ts, the field-level check (lostValues), counterexamples for nulls and dictionary references, the MCP blocks, the HTTP contract.
import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  compact,
  expandCompact,
  fold,
  lostValues,
  normalizeRaw,
  rewrapMcp,
  unwrapMcp,
  type Json,
} from "../src/compact.ts";
import { resultEnvelope } from "../src/output.ts";
import { takeRaw } from "../src/daemon.ts";

const fill = {
  type: "SOLID",
  visible: true,
  opacity: 1,
  blendMode: "NORMAL",
  color: { r: 0.2196, g: 0.5, b: 1, a: 1 },
};
const node = (id: string, extra: Record<string, Json> = {}): Json => ({
  id,
  name: `Rect ${id}`,
  type: "RECTANGLE",
  visible: true,
  locked: false,
  opacity: 1,
  fills: [fill],
  absoluteBoundingBox: { x: 0, y: 0, width: 100, height: 40 },
  style: { fontFamily: "Inter", fontStyle: "Regular", fontSize: 12, lineHeightUnit: "AUTO", letterSpacing: 0 },
  ...extra,
});

test("rule R folds repeated subtrees into dict and expand gives them back exactly", () => {
  const raw: Json = { document: { id: "0:0", type: "DOCUMENT", children: [node("1:2"), node("1:3"), node("1:4")] } };
  const c = compact(raw, false);
  assert.ok(c.dict !== undefined, "the repeated fill is folded");
  assert.deepEqual(lostValues(raw, c, false), []);
  assert.ok(JSON.stringify(c.data).length + JSON.stringify(c.dict).length < JSON.stringify(raw).length);
});

test("rule D drops defaults only on typed objects; other objects keep visible/opacity values", () => {
  const raw: Json = {
    settings: { visible: true, opacity: 1 },
    n: node("1:2"),
    hidden: node("1:3", { visible: false }),
  };
  const n = normalizeRaw(raw, false) as Record<string, Record<string, Json>>;
  assert.deepEqual(n["settings"], { visible: true, opacity: 1 });
  assert.equal("visible" in (n["n"] as object), false);
  assert.equal("locked" in (n["n"] as object), false);
  assert.equal((n["hidden"] as Record<string, Json>)["visible"], false);
  // A paint drops visible true, opacity 1 and its default blendMode NORMAL.
  const paint = ((n["n"] as Record<string, Json[]>)["fills"] as Record<string, Json>[])[0] as Record<string, Json>;
  assert.equal("blendMode" in paint, false);
  assert.equal("visible" in paint, false);
  // A node keeps blendMode NORMAL (its default is PASS_THROUGH); a paint keeps a non-default blendMode.
  const m = normalizeRaw(
    {
      a: { type: "GROUP", blendMode: "NORMAL" },
      b: { type: "SOLID", blendMode: "MULTIPLY" },
      c: { type: "FRAME", blendMode: "PASS_THROUGH", minWidth: null, maxWidth: 10, boundVariables: {} },
    },
    false,
  ) as Record<string, Record<string, Json>>;
  assert.equal(m["a"]?.["blendMode"], "NORMAL");
  assert.equal(m["b"]?.["blendMode"], "MULTIPLY");
  assert.deepEqual(m["c"], { type: "FRAME", maxWidth: 10 });
});

test("rule D keeps visible/locked/opacity on typed objects that are not nodes, paints or effects", () => {
  // figma_cli_read component property objects, variable aliases, document change events, style objects.
  const raw: Json = {
    prop: { type: "BOOLEAN", defaultValue: true, visible: true, locked: false },
    alias: { type: "VARIABLE_ALIAS", id: "VariableID:1:2", visible: true },
    change: { type: "PROPERTY_CHANGE", opacity: 1, rotation: 0, isMask: false },
    style: { type: "PAINT", visible: true, blendMode: "PASS_THROUGH", boundVariables: {} },
    effect: { type: "DROP_SHADOW", visible: true, blendMode: "NORMAL" },
    cell: { type: "TABLE_CELL", visible: true },
    page: { type: "CANVAS", locked: false },
  };
  const n = normalizeRaw(raw, false) as Record<string, Record<string, Json>>;
  assert.deepEqual(n["prop"], { type: "BOOLEAN", defaultValue: true, visible: true, locked: false });
  assert.deepEqual(n["alias"], { type: "VARIABLE_ALIAS", id: "VariableID:1:2", visible: true });
  assert.deepEqual(n["change"], { type: "PROPERTY_CHANGE", opacity: 1, rotation: 0, isMask: false });
  assert.deepEqual(n["style"], { type: "PAINT", visible: true, blendMode: "PASS_THROUGH", boundVariables: {} });
  // An effect and a node type still drop their defaults (Effect.blendMode NORMAL is not the node default: it stays).
  assert.deepEqual(n["effect"], { type: "DROP_SHADOW", blendMode: "NORMAL" });
  assert.deepEqual(n["cell"], { type: "TABLE_CELL" });
  assert.deepEqual(n["page"], { type: "CANVAS" });
});

test("a null that means 'not found' stays (figma_get_file_data nodes: {id: null})", () => {
  const raw: Json = { nodes: { "1:2": null, "1:3": node("1:3") }, empty: [], none: {} };
  const c = compact(raw, false);
  const e = expandCompact(c.data, c.dict) as Record<string, Record<string, Json>>;
  assert.equal(e["nodes"]?.["1:2"], null);
  assert.deepEqual(e["empty"], []);
  assert.deepEqual(e["none"], {});
  assert.deepEqual(lostValues(raw, c, false), []);
});

test("a real string that looks like a dictionary reference survives", () => {
  const big = { k: "x".repeat(80) };
  const raw: Json = { a: "§1", b: "§§2", c: [big, big], d: "§" };
  const c = compact(raw, false);
  assert.deepEqual(expandCompact(c.data, c.dict), raw);
  assert.deepEqual(lostValues(raw, c, false), []);
});

test("rule U and I: the MCP result unwraps; _mcp goes; images and resource links keep their place and type", () => {
  const raw: Json = {
    content: [
      { type: "text", text: JSON.stringify({ _mcp: "figma-console-mcp", ok: 1, nodes: [node("1:2"), node("1:3")] }) },
      { type: "resource_link", uri: "ui://x", name: "x" },
      { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
      { type: "text", text: "plain words" },
    ],
    isError: true,
    _meta: { "figma-headless-cli/journal": "j" },
  };
  const c = compact(raw, true);
  const e = expandCompact(c.data, c.dict) as Record<string, Json>;
  assert.equal(e["isError"], true);
  const results = e["results"] as Json[];
  assert.equal((results[0] as Record<string, Json>)["_mcp"], undefined);
  assert.equal((results[1] as Record<string, Json>)["type"], "resource_link");
  assert.equal((results[2] as Record<string, Json>)["type"], "image");
  assert.equal(results[3], "plain words");
  assert.deepEqual(lostValues(raw, c, true), []);
  // rewrap gives the same block types in the same order.
  const back = rewrapMcp(unwrapMcp(raw)) as { content: { type: string }[] };
  assert.deepEqual(
    back.content.map((b) => b.type),
    ["text", "resource_link", "image", "text"],
  );
});

test("the MCP dictionary block holds only entries that a text block uses, not the data of typed blocks", async () => {
  const img = { type: "image", data: "A".repeat(4096), mimeType: "image/png" };
  const shared = { name: "a long shared value that repeats in two text blocks of the result", n: 1 };
  const raw: Json = {
    content: [
      img,
      img,
      { type: "text", text: JSON.stringify({ a: shared }) },
      { type: "text", text: JSON.stringify({ b: shared }) },
    ],
  };
  const c = compact(raw, true);
  assert.deepEqual(lostValues(raw, c, true), []);
  const { compactBridgeResult } = await import("../compat/src/mcp.ts");
  const mcp = compactBridgeResult(c.data, c.dict) as { content: Record<string, Json>[] };
  assert.deepEqual(
    mcp.content.map((b) => b["type"]),
    ["image", "image", "text", "text", "text"],
  );
  assert.deepEqual(mcp.content[0], img);
  const dictText = mcp.content[4]?.["text"] as string;
  assert.equal(dictText.includes("AAAA"), false, "the image data is not in the dictionary block");
  const dict = (JSON.parse(dictText) as { dict: Record<string, Json> }).dict;
  assert.deepEqual(Object.values(dict), [shared]);
  // Only typed blocks repeat: no dictionary block at all.
  const c2 = compact({ content: [img, img] }, true);
  const m2 = compactBridgeResult(c2.data, c2.dict) as { content: Record<string, Json>[] };
  assert.deepEqual(m2.content, [img, img]);
});

test("structuredContent equal to the single text value is folded into sameAsResult and comes back in MCP", async () => {
  const v = { changes: true, lines: ["- a", "+ b"] };
  const raw: Json = { content: [{ type: "text", text: JSON.stringify(v) }], structuredContent: v };
  const c = compact(raw, true);
  assert.equal((c.data as Record<string, Json>)["sameAsResult"], true);
  const { compactBridgeResult } = await import("../compat/src/mcp.ts");
  const mcp = compactBridgeResult(c.data, c.dict) as { structuredContent?: Json; content: { type: string }[] };
  assert.deepEqual(mcp.structuredContent, v);
});

test("MCP block types and order are the same for the raw and the compact form (also a repeated image)", async () => {
  const img = { type: "image", data: "A".repeat(200), mimeType: "image/png" };
  const raw: Json = {
    content: [
      { type: "text", text: JSON.stringify({ a: [node("1:2"), node("1:3")] }) },
      img,
      { type: "resource_link", uri: "ui://view", name: "v" },
      img,
    ],
  };
  const { compactBridgeResult } = await import("../compat/src/mcp.ts");
  const c = compact(raw, true);
  const mcp = compactBridgeResult(c.data, c.dict) as { content: Record<string, unknown>[] };
  const types = mcp.content.map((b) => b["type"]);
  // The raw blocks, then one text block with the dictionary.
  assert.deepEqual(types.slice(0, 4), ["text", "image", "resource_link", "image"]);
  assert.deepEqual(mcp.content[1], img);
  assert.deepEqual(mcp.content[3], img);
  if (c.dict !== undefined) assert.match(String(mcp.content[4]?.["text"]), /^\{"dict":/);
});

test("random JSON: expand(compact(x)) equals normalizeRaw(x) (300 cases)", () => {
  let seed = 7;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed % n);
  const gen = (d: number): Json => {
    const k = rnd(d > 3 ? 4 : 8);
    if (k === 0) return null;
    if (k === 1) return rnd(2) === 0;
    if (k === 2) return rnd(1000) / 7;
    if (k === 3) return ["§1", "§", "§§x", "text", "1:2"][rnd(5)] ?? "";
    if (k === 4 || k === 5) return Array.from({ length: rnd(4) }, () => gen(d + 1));
    const o: Record<string, Json> = {};
    for (let i = 0; i < rnd(5); i++)
      o[["type", "visible", "opacity", "id", "children", "x"][rnd(6)] ?? "x"] = gen(d + 1);
    if (rnd(3) === 0) o["shared"] = { long: "y".repeat(70), n: 1 };
    return o;
  };
  for (let i = 0; i < 300; i++) {
    const x = gen(0);
    for (const bridge of [false, true]) {
      const c = fold(normalizeRaw(x, bridge), 16);
      assert.deepEqual(expandCompact(c.data, c.dict), normalizeRaw(x, bridge), `case ${i}`);
    }
  }
});

test("resultEnvelope: read ops compact by default and raw with raw: true; other classes unchanged", () => {
  const meta = { durationMs: 1, browser: { channel: "chrome" as const, headless: true } };
  const data = { nodes: [node("1:2"), node("1:3")] };
  const c = resultEnvelope({ id: "nodes.get", cls: "read", route: "/nodes/get" }, data, meta, false);
  assert.equal(c.meta.format, "compact");
  const r = resultEnvelope({ id: "nodes.get", cls: "read", route: "/nodes/get" }, data, meta, true);
  assert.equal(r.meta.format, "raw");
  assert.deepEqual(r.data, data);
  const w = resultEnvelope({ id: "nodes.rename", cls: "write", route: "/nodes/rename" }, data, meta, false);
  assert.equal(w.meta.format, undefined);
  assert.deepEqual(w.data, data);
  assert.deepEqual(takeRaw({ raw: true, url: "u" }), { body: { url: "u" }, raw: true });
  assert.deepEqual(takeRaw({ url: "u" }), { body: { url: "u" }, raw: false });
  assert.throws(() => takeRaw({ raw: "yes" }), { code: "USAGE" });
});

test("the contract accepts the raw and the compact envelope of a read op and refuses a mix", async () => {
  const { validateOutput } = await import("./openapi.ts");
  const meta = { durationMs: 1, browser: { channel: "chrome" as const, headless: true } };
  const mcp = { content: [{ type: "text", text: JSON.stringify({ a: [node("1:2"), node("1:3")] }) }] };
  const rawEnv = resultEnvelope(
    { id: "figma_get_file_data", cls: "read", route: "/tools/figma_get_file_data" },
    mcp,
    meta,
    true,
  );
  const cEnv = resultEnvelope(
    { id: "figma_get_file_data", cls: "read", route: "/tools/figma_get_file_data" },
    mcp,
    meta,
    false,
  );
  assert.deepEqual(validateOutput("figma_get_file_data", rawEnv), []);
  assert.deepEqual(validateOutput("figma_get_file_data", cEnv), []);
  // Compact data without meta.format compact: neither form.
  const mixed = { ...cEnv, meta: { ...meta, format: "raw" } };
  assert.notDeepEqual(validateOutput("figma_get_file_data", mixed), []);
  // A core read op.
  const coll = { collections: [] };
  const core = resultEnvelope(
    { id: "variables.collections", cls: "read", route: "/variables/collections" },
    coll,
    meta,
    false,
  );
  assert.deepEqual(validateOutput("variables.collections", core), []);
  assert.deepEqual(
    validateOutput(
      "variables.collections",
      resultEnvelope({ id: "variables.collections", cls: "read", route: "/variables/collections" }, coll, meta, true),
    ),
    [],
  );
});

test("parseCli --raw adds raw: true to read operations and refuses it for others", async () => {
  const { parseCli } = await import("../src/cli.ts");
  const p = parseCli(["variables", "collections", "https://www.figma.com/design/ScratchKeyAAAAAAAAAAAA/", "--raw"]);
  assert.equal(p.body["raw"], true);
  const q = parseCli(["call", "figma_get_status", "--input", "{}", "--raw"]);
  assert.equal(q.body["raw"], true);
  assert.throws(() => parseCli(["session", "stop", "--raw"]), { code: "USAGE" });
});

test("the published core contract spec/openapi.yaml accepts raw: true and both success forms", async () => {
  const fs = await import("node:fs");
  const { parse } = await import("yaml");
  const { Ajv2020 } = await import("ajv/dist/2020.js");
  type J = Record<string, unknown>;
  const core = parse(fs.readFileSync(new URL("../spec/openapi.yaml", import.meta.url), "utf8")) as J;
  const at = (o: unknown, ...ks: string[]): J => ks.reduce<J>((x, k) => x[k] as J, o as J);
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  ajv.addSchema({ $id: "core", components: core["components"] });
  const fix = (x: unknown) =>
    JSON.parse(JSON.stringify(x).replaceAll('"#/components/', '"core#/components/')) as object;
  const post = at(core, "paths", "/nodes/get", "post");
  const req = ajv.compile(fix(at(post, "requestBody", "content", "application/json", "schema")));
  assert.ok(
    req({ url: "https://www.figma.com/design/FileKeyAAAAAAAAAAAAAAA/", ids: ["1:2"], raw: true }),
    JSON.stringify(req.errors),
  );
  const res = ajv.compile(fix(at(post, "responses", "200", "content", "application/json", "schema")));
  const meta = { durationMs: 1, browser: { channel: "chrome" as const, headless: true } };
  const props = { x: 0, y: 0, width: 100, height: 100, cornerRadius: 0, layoutMode: "HORIZONTAL", itemSpacing: 16 };
  const data = {
    nodes: [
      { id: "1:2", name: "a", type: "FRAME", parentId: "0:1", boundVariables: {}, props },
      { id: "1:3", name: "b", type: "FRAME", parentId: "0:1", boundVariables: {}, props },
    ],
    missing: [],
  };
  const c = resultEnvelope({ id: "nodes.get", cls: "read", route: "/nodes/get" }, data, meta, false);
  assert.ok(c.dict !== undefined, "the shared props are folded");
  assert.ok(res(c), JSON.stringify(res.errors));
  assert.ok(
    res(resultEnvelope({ id: "nodes.get", cls: "read", route: "/nodes/get" }, data, meta, true)),
    JSON.stringify(res.errors),
  );
});

test("a user field _mcp deeper than the top of a result stays; MCP core shape is always {data, dict?}", async () => {
  const raw: Json = {
    content: [
      {
        type: "text",
        text: JSON.stringify({ _mcp: "figma-console-mcp", resolvedValuesByMode: { _mcp: 16, Light: 8 } }),
      },
    ],
  };
  const c = compact(raw, true);
  const e = expandCompact(c.data, c.dict) as { result: Record<string, Record<string, Json>> };
  assert.equal(e.result["_mcp"], undefined);
  assert.equal(e.result["resolvedValuesByMode"]?.["_mcp"], 16);
  assert.deepEqual(lostValues(raw, c, true), []);
  const { toCallResult } = await import("../compat/src/mcp.ts");
  const t = {
    id: "file.pages",
    name: "file_pages",
    route: "/file/pages",
    cls: "read",
    bridge: false,
    description: "",
    inputSchema: {},
  };
  const r = toCallResult(t, {
    ok: true,
    command: "file.pages",
    data: { pages: [] },
    meta: { format: "compact" },
  }) as {
    structuredContent: Record<string, unknown>;
  };
  assert.deepEqual(r.structuredContent, { data: { pages: [] } });
});

test("MCP App tools (_meta.ui) get the raw result: the views parse the upstream JSON (Inspector check 2026-12-06)", async () => {
  const { contractTools, daemonArgs } = await import("../compat/src/mcp.ts");
  const tools = contractTools();
  const byName = new Map(tools.map((t) => [t.name, t]));
  // The dashboard view failed with "Cannot read properties of undefined (reading 'replace')" on the compact answer.
  for (const name of [
    "ds_dashboard_refresh",
    "token_browser_refresh",
    "token_browser_export",
    "figma_browse_tokens",
    "figma_audit_design_system",
  ]) {
    const t = byName.get(name);
    assert.ok(t !== undefined, name);
    assert.deepEqual(daemonArgs(t, { fileUrl: "u" }), { fileUrl: "u", raw: true }, name);
  }
  // Other read tools keep the compact default and an explicit raw choice.
  const plain = byName.get("figma_get_file_data");
  assert.ok(plain !== undefined);
  assert.deepEqual(daemonArgs(plain, { a: 1 }), { a: 1 });
  assert.deepEqual(daemonArgs(plain, { raw: true }), { raw: true });
  // A write or gate tool gets no raw field (only read operations accept it).
  const app = tools.filter((t) => (t.meta as { ui?: unknown } | undefined)?.ui !== undefined);
  assert.ok(
    app.every((t) => t.cls === "read"),
    app.map((t) => `${t.name}:${t.cls}`).join(","),
  );
});

// The keys "a" > "b" and "a.b" had the same path $.a.b, so a lost value was hidden.
test("lostValues: a key with a dot does not hide the loss of a nested field", () => {
  const raw = { a: { b: 1 }, "a.b": 2 } as Json;
  assert.notDeepEqual(lostValues(raw, { data: { "a.b": 2 } }, false), []);
  assert.deepEqual(lostValues(raw, { data: raw }, false), []);
});

// Rule D also ran on the "props" of a typed object of a bridge answer, where
// "props" is the map of instance properties (compat/src/compact.ts): a boolean property named "visible" with true was
// dropped, and lostValues did not see it (it normalized the reference the same way). Rule D on "props" is only for core
// nodes.get.
test("a bridge instance property named visible keeps its value; core nodes.get props keep rule D", () => {
  const node = { id: "1:2", type: "INSTANCE", name: "Button", props: { visible: true, opacity: 1 } };
  const bridgeRaw = { content: [{ type: "text", text: JSON.stringify({ nodes: [node] }) }] };
  const b = compact(bridgeRaw, true);
  const expanded = expandCompact(b.data, b.dict) as { result: { nodes: { props: Record<string, unknown> }[] } };
  assert.deepEqual(expanded.result.nodes[0]?.props, { visible: true, opacity: 1 });
  // Explicit expectation, not the normalized reference: the raw props must stay.
  assert.deepEqual(lostValues(bridgeRaw, b, true), []);
  const core = compact({ nodes: { "1:2": node } }, false);
  const ce = expandCompact(core.data, core.dict) as { nodes: Record<string, { props: Record<string, unknown> }> };
  assert.deepEqual(ce.nodes["1:2"]?.props, {});
});

// an instance property named "type" with the value "TEXT" made the props map look like a TEXT node,
// and rule D dropped visible: true again. In a bridge answer rule D does not touch the props map at all.
test("bridge instance props with type TEXT and visible true stay whole", () => {
  const node = { id: "1:2", type: "INSTANCE", name: "Card", props: { type: "TEXT", visible: true, opacity: 1 } };
  const raw = { content: [{ type: "text", text: JSON.stringify({ nodes: [node] }) }] };
  const c = compact(raw, true);
  const e = expandCompact(c.data, c.dict) as { result: { nodes: { props: Record<string, unknown> }[] } };
  assert.deepEqual(e.result.nodes[0]?.props, { type: "TEXT", visible: true, opacity: 1 });
});
