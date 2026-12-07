// Agent tasks on raw and compact data. The data: live raw answers of
// the daemon on the test file (test/fixtures/compact-agent.json). Each task is solved twice with the same solver: once
// from the raw answer as a client gets it (bridge: the JSON text in content[0].text), once from the compact answer as a
// client gets it (data and dict; a "§<n>" string is read from dict, an absent key of rule D has its default). The
// expected answers are golden values read from the raw captures by hand (task Log), not output of the new code.
import "./isolate.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { DEFAULTS, isTyped, type Json } from "../src/compact.ts";
import { resultEnvelope } from "../src/output.ts";

type Obj = Record<string, Json>;
const fx = JSON.parse(fs.readFileSync(new URL("fixtures/compact-agent.json", import.meta.url), "utf8")) as {
  data: Record<string, Json>;
};
const meta = { durationMs: 0, browser: { channel: "chrome" as const, headless: true } };

/** How a client reads one answer: raw, or compact with its dictionary. */
interface View {
  root(op: string): Json;
  /** A value at a place: dictionary references resolved. */
  at(v: Json | undefined): Json | undefined;
  /** A key of a typed object: the rule D default when the compact answer leaves it out. */
  key(o: Obj, k: string): Json | undefined;
}

const rawView: View = {
  root(op) {
    const d = fx.data[op] as Obj;
    // A bridge tool: the client parses the JSON text of the MCP result.
    const c = d["content"];
    return Array.isArray(c) ? (JSON.parse((c[0] as Obj)["text"] as string) as Json) : d;
  },
  at: (v) => v,
  key: (o, k) => o[k],
};

function compactView(): View {
  const envs = new Map<string, { data: Json; dict: Record<string, Json> }>();
  for (const op of Object.keys(fx.data)) {
    const route = op.startsWith("figma_") ? `/tools/${op}` : `/${op.replace(".", "/")}`;
    const e = resultEnvelope({ id: op, cls: "read", route }, fx.data[op], meta, false);
    envs.set(op, { data: e.data as Json, dict: (e.dict ?? {}) as Record<string, Json> });
  }
  let dict: Record<string, Json> = {};
  const at = (v: Json | undefined): Json | undefined => {
    let x = v;
    while (typeof x === "string" && /^§[0-9]+$/.test(x)) x = dict[x];
    if (typeof x === "string" && x.startsWith("§§")) return x.slice(1);
    return x;
  };
  return {
    root(op) {
      const e = envs.get(op);
      if (e === undefined) throw new Error(op);
      dict = e.dict;
      const d = at(e.data) as Obj;
      return op.startsWith("figma_") ? (at(d["result"]) as Json) : d;
    },
    at,
    key: (o, k) => (k in o ? at(o[k]) : isTyped(o) && k in DEFAULTS ? DEFAULTS[k] : undefined),
  };
}

const list = (v: View, x: Json | undefined): Obj[] =>
  ((v.at(x) as Json[] | undefined) ?? []).map((y) => v.at(y) as Obj);

// The five tasks.
function findNode(v: View, name: string, type: string): Json | undefined {
  const r = v.root("nodes.find") as Obj;
  return list(v, r["nodes"]).find((n) => v.at(n["name"]) === name && v.at(n["type"]) === type)?.["id"];
}
function valueInMode(v: View, variable: string, mode: string): Json | undefined {
  const vars = list(v, (v.root("variables.list") as Obj)["variables"]);
  const x = vars.find((y) => v.at(y["name"]) === variable);
  if (x === undefined) return undefined;
  const col = list(v, (v.root("variables.collections") as Obj)["collections"]).find(
    (c) => v.at(c["id"]) === v.at(x["collectionId"]),
  );
  const m = list(v, col?.["modes"]).find((y) => v.at(y["name"]) === mode);
  return v.at((v.at(x["valuesByMode"]) as Obj)[v.at(m?.["modeId"]) as string]);
}
function textOf(v: View): Json {
  const comp = v.at((v.root("figma_get_component_for_development_deep") as Obj)["component"]) as Obj;
  const t = list(v, comp["children"]).find((c) => v.at(c["type"]) === "TEXT") as Obj;
  return [v.at(t["characters"]), v.at(t["fontFamily"]), v.at(t["fontStyle"]), v.at(t["fontSize"])] as Json;
}
function layoutOf(v: View, name: string): Json {
  const n = list(v, (v.root("nodes.get") as Obj)["nodes"]).find((x) => v.at(x["name"]) === name) as Obj;
  const p = v.at(n["props"]) as Obj;
  return [v.at(p["layoutMode"]), v.at(p["itemSpacing"]), v.key(p, "visible") ?? true] as Json;
}
function boundOf(v: View): Json {
  const nodes = list(v, (v.root("nodes.get") as Obj)["nodes"]);
  return nodes
    .map((n) => [v.at(n["name"]), v.key(n, "boundVariables")] as const)
    .filter(([, b]) => b !== undefined && Object.keys(v.at(b) as Obj).length > 0)
    .map(([name, b]) => [name, v.at(b)]) as Json;
}

const TASKS: [string, (v: View) => Json | undefined, Json][] = [
  ["find the FRAME named Content Row", (v) => findNode(v, "Content Row", "FRAME"), "33:15"],
  ["value of parity/space-renamed in mode Night", (v) => valueInMode(v, "parity/space-renamed", "Night"), 16],
  ["text and its style in ParityButton", textOf, ["Label", "Inter", "Regular", 12]],
  ["layout of Content Row", (v) => layoutOf(v, "Content Row"), ["HORIZONTAL", 16, true]],
  [
    "bound variables of the nodes",
    boundOf,
    [["Page — 1440", { paddingTop: "VariableID:21:21", paddingBottom: "VariableID:21:21" }]],
  ],
];

for (const [name, solve, want] of TASKS)
  test(`agent task "${name}": the same answer from raw and from compact data`, () => {
    const fromRaw = solve(rawView);
    const fromCompact = solve(compactView());
    assert.deepEqual(fromRaw, want, "raw");
    assert.deepEqual(fromCompact, want, "compact");
  });

test("the compact data of the fixture is smaller and loses no value", async () => {
  const { lostValues } = await import("../src/compact.ts");
  for (const op of Object.keys(fx.data)) {
    const bridge = op.startsWith("figma_");
    const e = resultEnvelope(
      { id: op, cls: "read", route: bridge ? `/tools/${op}` : `/${op}` },
      fx.data[op],
      meta,
      false,
    );
    const c = { data: e.data as Json, ...(e.dict !== undefined ? { dict: e.dict as Record<string, Json> } : {}) };
    assert.deepEqual(lostValues(fx.data[op] as Json, c, bridge), [], op);
    const size = JSON.stringify(c.data).length + (c.dict !== undefined ? JSON.stringify(c.dict).length : 0);
    assert.ok(size <= JSON.stringify(fx.data[op]).length, op);
  }
});
