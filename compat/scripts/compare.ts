// Bridge comparison of part 3 (30 tools, parity/sample30.ts). Three subcommands:
//   fixtures --design <url> --out <dir>    runs DESIGN_SETUP twice through figma-headless-cli (fixture sets A and B) and writes
//                                          <dir>/fixtures.json (ids of A for figma-headless-cli, B for the bridge)
//   ours --out <dir>                       runs the 30 calls through the figma-headless-cli daemon on fixture set A -> ours.jsonl
//   plan --out <dir>                       prints the 30 bridge calls with the ids of set B (the agent runs them through
//                                          the figma-console MCP tools and saves each text result with `record`)
//   record --out <dir> --tool <name> --file <text file>   appends one bridge result to bridge.jsonl (a full result
//                                          {content: [...]} also records its blocks: types, image MIME and data)
//   diff --out <dir>                       compares ours.jsonl and bridge.jsonl -> diff.tsv
// Usage: FIGMA_HEADLESS_CLI_HOME=<cache>/figma-headless-cli/profile-parity node compat/scripts/compare.ts <subcommand> [flags]
// Side effects: fixtures / ours change the test file (write class through the core policy); files in --out.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { assertNavigated } from "../parity/verdicts.ts";
import { assertSameConfig, ensureDaemon, post, rawBody } from "../../src/client.ts";
import { DESIGN_SETUP } from "../parity/suite.ts";
import { SAMPLE30 } from "../parity/sample30.ts";
import { blocksOf, runCallerId, sameResult, shape, textOf, toolErrorAsData } from "../src/compare-lib.ts";

// One caller id for each run: the active file of figma_navigate is per caller, and the
// default id "cli" is shared with every other CLI process, so another command could move this run to another file.
// A given id gets the run suffix too: another command with the same id could move this run.
process.env["FIGMA_HEADLESS_CLI_CALLER"] = runCallerId(
  process.env["FIGMA_HEADLESS_CLI_CALLER"],
  process.pid,
  Date.now(),
);

type Json = Record<string, unknown>;
const [sub, ...rest] = process.argv.slice(2);
const { values: o } = parseArgs({
  args: rest,
  options: { design: { type: "string" }, out: { type: "string" }, tool: { type: "string" }, file: { type: "string" } },
});
if (o.out === undefined) throw new Error("--out <dir> is required");
const out = path.resolve(o.out);
fs.mkdirSync(out, { recursive: true });

function sub$(v: unknown, ids: Json): unknown {
  if (typeof v === "string") {
    const w = /^\$\{([A-Z0-9_]+)\}$/.exec(v);
    if (w) return ids[w[1] as string];
    return v.replace(/\$\{([A-Z0-9_]+)\}/g, (_m, n: string) => String(ids[n]));
  }
  if (Array.isArray(v)) return v.map((x) => sub$(x, ids));
  if (v !== null && typeof v === "object") {
    const r: Json = {};
    for (const [k, x] of Object.entries(v)) r[sub$(k, ids) as string] = sub$(x, ids);
    return r;
  }
  return v;
}

const fixturesFile = path.join(out, "fixtures.json");
if (sub === "fixtures") {
  if (o.design === undefined) throw new Error("--design <url>");
  const info = await ensureDaemon();
  assertSameConfig(info, "/tools/figma_navigate");
  assertNavigated(
    await post(info, "/tools/figma_navigate", rawBody("/tools/figma_navigate", { url: o.design }), 120_000),
    o.design,
  );
  const sets: Json = { DESIGN_URL: o.design };
  for (const name of ["A", "B"]) {
    const r = (await post(
      info,
      "/tools/figma_execute",
      { code: DESIGN_SETUP, timeout: 30000 },
      120_000,
    )) as unknown as Json;
    const t = textOf((r["data"] as Json) ?? {}) as Json;
    sets[name] = t["result"];
  }
  fs.writeFileSync(fixturesFile, JSON.stringify(sets, null, 2));
  console.log(`WROTE ${fixturesFile}`);
} else if (sub === "ours" || sub === "plan") {
  const fx = JSON.parse(fs.readFileSync(fixturesFile, "utf8")) as Json;
  const ids = { ...((fx[sub === "ours" ? "A" : "B"] as Json) ?? {}), DESIGN_URL: fx["DESIGN_URL"] };
  if (sub === "plan") {
    for (const c of SAMPLE30) console.log(`${c.tool}\t${JSON.stringify(sub$(c.args, ids))}`);
  } else {
    const info = await ensureDaemon();
    assertSameConfig(info, "/tools/figma_navigate");
    // The fixtures belong to DESIGN_URL: open it first and stop if it did not open.
    const designUrl = String(fx["DESIGN_URL"]);
    assertNavigated(
      await post(info, "/tools/figma_navigate", rawBody("/tools/figma_navigate", { url: designUrl }), 120_000),
      designUrl,
    );
    const f = path.join(out, "ours.jsonl");
    fs.writeFileSync(f, "");
    for (const c of SAMPLE30) {
      const t0 = Date.now();
      // A tool error (TOOL_ERROR) is compared as the tool result with isError, as before.
      const env = toolErrorAsData(
        (await post(
          info,
          `/tools/${c.tool}`,
          rawBody(`/tools/${c.tool}`, sub$(c.args, ids) as Record<string, unknown>),
          600_000,
        )) as unknown as Json,
      );
      const data = (env["data"] as Json | undefined) ?? {};
      fs.appendFileSync(
        f,
        `${JSON.stringify({ tool: c.tool, ms: Date.now() - t0, ok: env["ok"] === true, isError: data["isError"] === true, text: textOf(data), blocks: blocksOf(data), error: env["error"] ?? null })}\n`,
      );
      console.log(c.tool, Date.now() - t0, "ms");
    }
  }
} else if (sub === "record") {
  if (o.tool === undefined || o.file === undefined) throw new Error("--tool <name> --file <text file>");
  const raw = fs.readFileSync(o.file, "utf8");
  let text: unknown = raw;
  try {
    text = JSON.parse(raw);
  } catch {
    // plain text result
  }
  // A full tool result ({ content: [...] }) keeps its blocks; a plain text result has none.
  const full = text !== null && typeof text === "object" && Array.isArray((text as Json)["content"]);
  const blocks = full ? blocksOf(text as Json) : undefined;
  // A full result says isError itself (an error text without an "error" key
  // was recorded as isError false); a plain text result: an object with an "error" key.
  const fullError = full && (text as Json)["isError"] === true;
  if (full) text = textOf(text as Json);
  // Also a full result without the flag whose JSON text has an "error" key (figma-console-mcp
  // 2.5.1 gives COMPONENT_SET_NOT_RENDERABLE so).
  const isError = fullError || (text !== null && typeof text === "object" && "error" in (text as Json));
  fs.appendFileSync(
    path.join(out, "bridge.jsonl"),
    `${JSON.stringify({ tool: o.tool, ok: true, isError, text, ...(blocks !== undefined ? { blocks } : {}) })}\n`,
  );
} else if (sub === "diff") {
  const read = (n: string): Map<string, Json> =>
    new Map(
      fs
        .readFileSync(path.join(out, n), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Json)
        .map((j) => [String(j["tool"]), j]),
    );
  const ours = read("ours.jsonl");
  const bridge = read("bridge.jsonl");
  const rows = ["tool\tours\tbridge\tsame_status\tsame_shape\tshape_diff"];
  for (const c of SAMPLE30) {
    const a = ours.get(c.tool);
    const b = bridge.get(c.tool);
    const st = (j: Json | undefined) =>
      j === undefined ? "missing" : j["ok"] !== true ? "error" : j["isError"] === true ? "tool_error" : "ok";
    const same = sameResult(a, b);
    const diffKeys = (() => {
      const ka = new Set(Object.keys((shape(a?.["text"]) as Json) ?? {}));
      const kb = new Set(Object.keys((shape(b?.["text"]) as Json) ?? {}));
      const only = (x: Set<string>, y: Set<string>) => [...x].filter((k) => !y.has(k));
      const blocks = `blocks ours:${JSON.stringify(a?.["blocks"] ?? null)} bridge:${JSON.stringify(b?.["blocks"] ?? null)}`;
      return `ours-only:${only(ka, kb).join(",")} bridge-only:${only(kb, ka).join(",")} ${blocks}`;
    })();
    rows.push([c.tool, st(a), st(b), st(a) === st(b), same, same ? "" : diffKeys].join("\t"));
  }
  fs.writeFileSync(path.join(out, "diff.tsv"), `${rows.join("\n")}\n`);
  console.log(rows.join("\n"));
} else {
  throw new Error("subcommand: fixtures | ours | plan | record | diff");
}
