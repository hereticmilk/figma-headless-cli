// Builds the parity table (one row per bridge tool, 160 rows) from parity-suite runs and parity/verdicts.ts.
// Usage: node compat/scripts/parity-table.ts --out <file.tsv> <run1.jsonl> [<run2.jsonl> ...]
//   A later run file wins for a tool. figma_execute: its first line (the fixture script) counts.
// Side effects: writes the TSV.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { classOf, pinnedTools } from "../src/classes.ts";
import { verdictOf } from "../parity/verdicts.ts";

type Json = Record<string, unknown>;
const { values: o, positionals } = parseArgs({ options: { out: { type: "string" } }, allowPositionals: true });
if (o.out === undefined || positionals.length === 0) throw new Error("--out <file.tsv> <run.jsonl>...");

const last = new Map<string, Json & { evidence: string }>();
for (const f of positionals) {
  for (const l of fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean)) {
    const j = JSON.parse(l) as Json;
    const tool = String(j["tool"]);
    if (
      tool === "figma_execute" &&
      last.has(tool) &&
      last.get(tool)?.evidence.startsWith(path.basename(path.dirname(f)))
    )
      continue;
    last.set(tool, { ...j, evidence: `${path.basename(path.dirname(f))}/${path.basename(f)}` });
  }
}

const clean = (s: unknown): string =>
  (typeof s === "string" ? s : s === undefined || s === null ? "" : JSON.stringify(s))
    .replace(/[\t\n\r]+/g, " ")
    .slice(0, 400);

const rows = ["tool\tclass\tresult\tdifference_or_reason\tremoves_the_block\trun_status\tms\tevidence"];
const counts: Record<string, number> = {};
for (const t of pinnedTools().tools) {
  const r = last.get(t.name);
  const status = r?.["status"] as string | undefined;
  const { v, text, remove } = verdictOf(status, t.name);
  counts[v] = (counts[v] ?? 0) + 1;
  rows.push(
    [
      t.name,
      classOf(t),
      v,
      clean(text || (v === "does_not_work" ? r?.["preview"] : "")),
      clean(remove),
      status ?? "not_run",
      clean(r?.["ms"]),
      r?.evidence ?? "",
    ].join("\t"),
  );
}
fs.writeFileSync(o.out, `${rows.join("\n")}\n`);
console.log(JSON.stringify(counts));
