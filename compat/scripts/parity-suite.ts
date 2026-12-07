// Runs the parity suite (compat/parity/suite.ts) through the daemon HTTP API (the same path as any client) and writes
// one JSON line per call and a TSV.
// Usage: FIGMA_HEADLESS_CLI_HOME=<cache>/figma-headless-cli/profile-parity node compat/scripts/parity-suite.ts \
//          --design <url> --board <url> --slides <url> --out <dir> [--files d,b,s,-] [--save <dir>]
//   --save <dir>: also writes the full raw envelope of each read-class call as <dir>/<nn>-<tool>.json (input for
//   compat/scripts/compact-check.ts). An error envelope and a read that did
//   not run are written too, and <dir>/_manifest.json { complete, captures } is written at the end: an interrupted run
//   has no manifest, so compact-check.ts refuses it.
// Side effects: starts the daemon on demand; changes the three test files (fixtures, writes of the write tools: test
//   project only, core policy); writes files in <tool home>/compat/parity-out/; gate tools run the plan step only.
import { runCallerId, toolErrorAsData } from "../src/compare-lib.ts";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { assertSameConfig, ensureDaemon, post, rawBody } from "../../src/client.ts";
import { toolHome } from "../../src/paths.ts";
import { parseFigmaFileUrl } from "../../src/url.ts";
import { classOf, pinnedTools } from "../src/classes.ts";
import { CASES, DESIGN_SETUP } from "../parity/suite.ts";
import { NOTES } from "../parity/verdicts.ts";
import { assertRestTool } from "../src/ops.ts";
import { batchFailure } from "../parity/verdicts.ts";

/** A value as text: strings as they are, other values as JSON. */
const asText = (v: unknown): string =>
  typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v);

// One caller id for each run: the active file of figma_navigate is per caller, and the default
// id "cli" is shared with every other CLI process, so a CLI command for another file between the navigate and a write
// of the suite moved that write to the other file. A given id gets the run suffix too (as compat/scripts/compare.ts).
process.env["FIGMA_HEADLESS_CLI_CALLER"] = runCallerId(
  process.env["FIGMA_HEADLESS_CLI_CALLER"] ?? "parity-suite",
  process.pid,
  Date.now(),
);

type Json = Record<string, unknown>;
const here = path.dirname(fileURLToPath(import.meta.url));
const { values: o } = parseArgs({
  options: {
    design: { type: "string" },
    board: { type: "string" },
    slides: { type: "string" },
    out: { type: "string" },
    files: { type: "string", default: "-,d,b,s" },
    only: { type: "string" },
    save: { type: "string" },
  },
});
if (o.out === undefined) throw new Error("--out <dir> is required");
const outDir = path.resolve(o.out);
fs.mkdirSync(outDir, { recursive: true });
const files = new Set((o.files ?? "").split(","));
const runOut = path.join(toolHome(), "compat", "parity-out", String(Date.now()));
fs.mkdirSync(runOut, { recursive: true });

const keyOf = (u: string | undefined): string | undefined => {
  if (u === undefined) return undefined;
  const p = parseFigmaFileUrl(u);
  return p.branchKey ?? p.fileKey;
};
const vars: Json = {
  DESIGN_URL: o.design,
  DESIGN_KEY: keyOf(o.design),
  BOARD_URL: o.board,
  SLIDES_URL: o.slides,
  OUT: runOut,
  FIXTURE_APP: path.join(here, "..", "parity", "fixtures", "app"),
  ICON_SVG: fs.readFileSync(path.join(here, "..", "parity", "fixtures", "icon.svg"), "utf8").trim(),
  DESIGN_SETUP,
};

/** Replaces ${NAME}; a whole-string placeholder keeps the type. Collects the names that have no value. */
export function substitute(v: unknown, env: Json, missing: Set<string>): unknown {
  if (typeof v === "string") {
    const whole = /^\$\{([A-Z0-9_]+)\}$/.exec(v);
    if (whole) {
      const val = env[whole[1] as string];
      if (val === undefined) missing.add(whole[1] as string);
      return val;
    }
    return v.replace(/\$\{([A-Z0-9_]+)\}/g, (_m, n: string) => {
      const val = env[n];
      if (val === undefined) {
        missing.add(n);
        return "";
      }
      return asText(val);
    });
  }
  if (Array.isArray(v)) return v.map((x) => substitute(x, env, missing));
  if (v !== null && typeof v === "object") {
    const r: Json = {};
    for (const [k, x] of Object.entries(v)) r[substitute(k, env, missing) as string] = substitute(x, env, missing);
    return r;
  }
  return v;
}

function textJson(data: Json): unknown {
  const c = data["content"];
  if (!Array.isArray(c)) return data;
  const t = (c as Json[]).find((b) => b["type"] === "text")?.["text"];
  if (typeof t !== "string") return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
}

function pick(v: unknown, dotted: string): unknown {
  let cur = v;
  for (const p of dotted.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Json)[p];
  }
  return cur;
}

const cls = new Map(pinnedTools().tools.map((t) => [t.name, classOf(t)]));
const info = await ensureDaemon();
assertSameConfig(info, "/tools/figma_navigate");
// The REST source of the daemon: a NEEDS_TOKEN is a contract refusal only for a daemon without a token by choice.
const daemonStatus = (await post(info, "/session/status", {}, 30_000)) as unknown as Json;
const daemonRestSource = (daemonStatus["data"] as Json | undefined)?.["restSource"];
// The capture folder belongs to this run: _run.json is made with flag "wx" before any report file (--out and --save
// can be one folder), so a second run on the same folder stops before it can overwrite a capture.
if (o.save !== undefined) {
  fs.mkdirSync(o.save, { recursive: true });
  try {
    fs.writeFileSync(
      path.join(o.save, "_run.json"),
      JSON.stringify({ caller: process.env["FIGMA_HEADLESS_CLI_CALLER"] }),
      {
        flag: "wx",
      },
    );
  } catch {
    throw new Error(`--save ${o.save} is used by another run (_run.json exists): give an empty or a new folder`);
  }
  if (fs.readdirSync(o.save).length > 1) {
    fs.rmSync(path.join(o.save, "_run.json"));
    throw new Error(`--save ${o.save} is not empty: give an empty or a new folder`);
  }
}
const jsonl = path.join(outDir, "parity-run.jsonl");
const tsv = path.join(outDir, "parity-run.tsv");
fs.writeFileSync(jsonl, "");
const rows: string[] = ["tool\tfile\tclass\tstatus\tcode\tms\tpreview"];
// --only a,b: these tools plus what they need (figma_navigate and the fixture script).
const only = o.only !== undefined ? new Set([...o.only.split(","), "figma_navigate", "figma_execute"]) : undefined;
// Skip later cases when figma_navigate fails because they would go to the previously active file.
const navFailed = new Set<string>();
/**
 * The read tool of a case: the tool itself, or for figma_call its inner tool (the daemon uses the class of the inner
 * tool). Undefined: not a read.
 */
const readTool = (c: (typeof CASES)[number]): string | undefined => {
  const inner = c.tool === "figma_call" ? (c.args as Json | undefined)?.["tool"] : c.tool;
  return typeof inner === "string" && cls.get(inner) === "read" ? inner : undefined;
};
const selected = (c: (typeof CASES)[number]): boolean => files.has(c.file) && (only === undefined || only.has(c.tool));
/** The read cases of this run: each one must give a capture, else the manifest says complete: false. */
/**
 * A case as text: its index in CASES, file, outer tool and read tool. The index distinguishes multiple reads of one tool.
 */
const caseId = (c: (typeof CASES)[number]): string => `${CASES.indexOf(c)}:${c.file}:${c.tool}:${readTool(c) ?? ""}`;
/**
 * The manifest lists skipped reads (compat/parity/verdicts.ts). They have no capture because their NEEDS_TOKEN errors
 * would fail the compact check.
 */
const agreedSkip = (c: (typeof CASES)[number]): boolean => {
  const t = readTool(c);
  return t !== undefined && NOTES[t]?.verdict === "skipped";
};
/**
 * An agreed environment limit (verdict "environment"): only a tool error of that tool, never an envelope error
 * such as BUSY.
 */
const environmentLimit = (c: (typeof CASES)[number], env: Json): boolean => {
  const t = readTool(c);
  const d = env["data"] as Json | undefined;
  // Only the tool error that the note names ("not found"). A REST 429 remains an error.
  return (
    t !== undefined &&
    NOTES[t]?.verdict === "environment" &&
    env["ok"] === true &&
    d?.["isError"] === true &&
    /not found/i.test(JSON.stringify(d))
  );
};
/** NEEDS_TOKEN that the contract gives for this tool and these arguments. */
const contractRefusal = (tool: string, args: Json): boolean => {
  // Only a daemon without a token by choice (restSource page); "none" is a missing token.
  if (daemonRestSource !== "page") return false;
  try {
    assertRestTool(tool, "page", args);
    return false;
  } catch (e) {
    return (e as { code?: unknown }).code === "NEEDS_TOKEN";
  }
};
/**
 * Cases whose answer the contract refuses (NEEDS_TOKEN), and the cases that only miss the values of such a case: not captured, listed.
 */
const refused: string[] = [];
const refusedVars = new Set<string>();
const expectedCases = CASES.filter((c) => selected(c) && readTool(c) !== undefined && !agreedSkip(c)).map(caseId);
const skippedReads = [...new Set(CASES.filter((c) => selected(c) && agreedSkip(c)).map((c) => readTool(c) ?? ""))];
const expected = expectedCases.length;
const capturedCases: string[] = [];
/** Writes one capture of a read call (--save): also an error envelope or a call that did not run. */
let captures = 0;
const saveCapture = (c: (typeof CASES)[number], env: Json, args: Json = {}): void => {
  const tool = readTool(c);
  if (o.save === undefined || tool === undefined || agreedSkip(c)) return;
  const code = (env["error"] as Json | undefined)?.["code"];
  if (environmentLimit(c, env)) {
    refused.push(caseId(c));
    if (!skippedReads.includes(tool)) skippedReads.push(tool);
    return;
  }
  if (env["ok"] !== true && code === "NEEDS_TOKEN" && (env["dependent"] === true || contractRefusal(tool, args))) {
    refused.push(caseId(c));
    for (const v of Object.keys((c as { capture?: Record<string, string> }).capture ?? {})) refusedVars.add(v);
    if (!skippedReads.includes(tool)) skippedReads.push(tool);
    return;
  }
  fs.mkdirSync(o.save, { recursive: true });
  const n = String(captures).padStart(3, "0");
  fs.writeFileSync(
    path.join(o.save, `${n}-${tool}.json`),
    JSON.stringify({ tool, route: `/tools/${tool}`, file: c.file, via: c.tool, case: caseId(c), env }),
    { flag: "wx" },
  );
  captures++;
  capturedCases.push(caseId(c));
};
for (const c of CASES) {
  if (!selected(c)) continue;
  if (navFailed.has(c.file)) {
    const skipped = {
      tool: c.tool,
      file: c.file,
      status: "not_run",
      code: "figma_navigate of this file failed",
      ms: 0,
    };
    fs.appendFileSync(jsonl, `${JSON.stringify(skipped)}\n`);
    rows.push([c.tool, c.file, cls.get(c.tool) ?? "", "not_run", skipped.code, 0, ""].join("\t"));
    saveCapture(c, { ok: false, error: { code: "NOT_RUN", message: skipped.code } });
    continue;
  }
  const missing = new Set<string>();
  const args = substitute(c.args, vars, missing) as Json;
  const fileVar = { d: "DESIGN_URL", b: "BOARD_URL", s: "SLIDES_URL", "-": "" }[c.file];
  if (fileVar !== "" && vars[fileVar] === undefined) missing.add(fileVar);
  let line: Json;
  if (missing.size > 0) {
    line = { tool: c.tool, file: c.file, status: "not_run", code: `needs ${[...missing].join(",")}`, ms: 0 };
    // Only values of a case that the contract refused: a refusal too (not captured).
    if ([...missing].every((v) => refusedVars.has(v)))
      saveCapture(c, { ok: false, dependent: true, error: { code: "NEEDS_TOKEN", message: String(line["code"]) } });
    else saveCapture(c, { ok: false, error: { code: "NOT_RUN", message: String(line["code"]) } });
  } else {
    const t0 = Date.now();
    let env: Json;
    try {
      env = (await post(
        info,
        `/tools/${c.tool}`,
        rawBody(`/tools/${c.tool}`, args),
        15 * 60 * 1000,
      )) as unknown as Json;
    } catch (e) {
      env = { ok: false, error: { code: "CLIENT", message: e instanceof Error ? e.message : String(e) } };
    }
    const ms = Date.now() - t0;
    // A tool error (TOOL_ERROR) counts as the tool result with isError, as before.
    env = toolErrorAsData(env);
    saveCapture(c, env, args);
    if (env["ok"] === true) {
      const data = env["data"] as Json;
      const result = (data["result"] as Json | undefined) ?? data; // gate confirm wraps the tool result
      const isErr = result["isError"] === true;
      const parsed = textJson(result);
      for (const [name, p] of Object.entries(c.capture ?? {})) {
        if (name === "*") {
          const obj = pick(parsed, p);
          if (obj !== null && typeof obj === "object") Object.assign(vars, obj);
        } else {
          const val = pick(parsed, p);
          if (val !== undefined) vars[name] = val;
        }
      }
      const images = Array.isArray(result["content"])
        ? (result["content"] as Json[]).filter((b) => b["type"] === "image").length
        : 0;
      const batch = batchFailure(parsed);
      line = {
        tool: c.tool,
        file: c.file,
        status: isErr || batch === "all" ? "tool_error" : data["step"] === "plan" ? "ok_plan" : "ok",
        code: isErr
          ? "isError"
          : batch === "all"
            ? "batch: all items failed"
            : batch === "some"
              ? "batch: some items failed"
              : "",
        ms,
        images,
        preview: JSON.stringify(parsed ?? data).slice(0, 600),
      };
    } else {
      const err = env["error"] as Json | undefined;
      line = {
        tool: c.tool,
        file: c.file,
        status: "policy_or_daemon_error",
        code: asText(err?.["code"] ?? "?"),
        ms,
        preview: asText(err?.["message"]).slice(0, 600),
      };
    }
  }
  if (c.tool === "figma_navigate" && line["status"] !== "ok") navFailed.add(c.file);
  line["class"] = c.tool === "figma_call" ? "by-inner" : (cls.get(c.tool) ?? "?");
  fs.appendFileSync(jsonl, `${JSON.stringify(line)}\n`);
  rows.push(
    [
      line["tool"],
      line["file"],
      line["class"],
      line["status"],
      line["code"],
      line["ms"],
      asText(line["preview"])
        .replace(/[\t\n]/g, " ")
        .slice(0, 200),
    ].join("\t"),
  );
  console.log(
    `${String(line["status"]).padEnd(22)} ${String(line["ms"]).padStart(6)} ms  ${c.tool}  ${asText(line["code"])}`,
  );
}
fs.writeFileSync(tsv, `${rows.join("\n")}\n`);
if (o.save !== undefined) {
  fs.mkdirSync(o.save, { recursive: true });
  fs.writeFileSync(
    path.join(o.save, "_manifest.json"),
    JSON.stringify({
      complete:
        captures === expected - refused.length &&
        capturedCases.join() === expectedCases.filter((x) => !refused.includes(x)).join(),
      captures,
      expected: expected - refused.length,
      cases: expectedCases.filter((x) => !refused.includes(x)),
      skipped: skippedReads,
    }),
    { flag: "wx" },
  );
}
console.log(`WROTE ${jsonl} and ${tsv}`);
