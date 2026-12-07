// What: compares the token and no-token captures of compat/scripts/notoken-live.ts. For each saved tool envelope, the JSON of the tool result is flattened to leaves (path = value)
// and the two sides are compared. Writes <out>.tsv (per tool: leaves token, leaves no-token, equal, only token, only
// no-token, different, missing) and <out>.json (the differing paths, at most 200 per tool). The tools are the union of
// the two folders: a result that only one mode has is a row "missing in token" or "missing in no-token", and the exit
// Code is 1 (an incomplete run must not look complete). Each folder needs the _manifest.json of a
// complete notoken-live.ts run that names exactly its result files, else exit 1.
// Usage: node compat/scripts/notoken-compare.ts <token dir> <no-token dir> <out without extension>
// Side effects: writes the two output files; never replaces an existing file (give a new <out> for each compare).
import fs from "node:fs";
import path from "node:path";
import { leaves, unwrapMcp, type Json } from "../../src/compact.ts";
import { REST_ONLY_TOOLS } from "../src/ops.ts";

const [a, b, out] = process.argv.slice(2);
if (a === undefined || b === undefined || out === undefined)
  throw new Error("usage: notoken-compare.ts <token> <no-token> <out>");
const load = (d: string, f: string): Json | undefined => {
  const p = path.join(d, f);
  if (!fs.existsSync(p)) return undefined;
  const env = JSON.parse(fs.readFileSync(p, "utf8")) as { ok: boolean; data?: Json; error?: Json };
  // An error envelope is no data: the row fails.
  if (!env.ok) return { __error: env.error ?? null };
  const data = env.data as { [k: string]: Json };
  return Array.isArray(data["content"]) ? unwrapMcp(data) : data;
};
// Each side needs the manifest of a complete run that names exactly its result files. This excludes files from earlier runs.
const results = (d: string): string[] => fs.readdirSync(d).filter((x) => x.endsWith(".json") && !x.startsWith("_"));
const fileKeys: unknown[] = [];
for (const [d, want] of [
  [a, "token"],
  [b, "page"],
] as const) {
  let m: { complete?: unknown; results?: unknown; source?: unknown; fileKey?: unknown };
  try {
    m = JSON.parse(fs.readFileSync(path.join(d, "_manifest.json"), "utf8")) as typeof m;
  } catch {
    console.log(`${d}: no _manifest.json of a complete notoken-live.ts run.`);
    process.exit(1);
  }
  const named = Array.isArray(m.results) ? m.results.map((x) => `${String(x)}.json`).sort() : [];
  const files = results(d).sort();
  if (m.complete !== true || JSON.stringify(named) !== JSON.stringify(files)) {
    console.log(`${d}: _manifest.json is not complete or does not name exactly the result files.`);
    process.exit(1);
  }
  // The REST source of the daemon of that run.
  if (m.source !== want) {
    console.log(`${d}: the run has the REST source ${String(m.source)}, the compare needs ${want} for this side.`);
    process.exit(1);
  }
  fileKeys.push(m.fileKey);
}
// Both runs read one file.
if (typeof fileKeys[0] !== "string" || fileKeys[0] !== fileKeys[1]) {
  console.log(`The runs are not of one file (${String(fileKeys[0])}, ${String(fileKeys[1])}).`);
  process.exit(1);
}
// The report is not inside an input folder, by real paths (a link
// such as /tmp -> /private/tmp hid it), and it never replaces a file (wx): a new path for each compare.
const real = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
for (const d of [a, b]) {
  const rel = path.relative(real(d), real(path.dirname(out)));
  if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
    console.log(`The report path ${out} is inside an input folder (${d}): give a path outside both run folders.`);
    process.exit(1);
  }
}
const rows = ["tool\tleaves_token\tleaves_notoken\tequal\tonly_token\tonly_notoken\tdifferent\tmissing"];
const detail: Record<string, unknown> = {};
let missing = 0;
for (const f of [...new Set([...results(a), ...results(b)])].sort()) {
  const ta = load(a, f);
  const tb = load(b, f);
  const isErr = (v: Json | undefined): boolean =>
    v !== undefined && v !== null && typeof v === "object" && !Array.isArray(v) && "__error" in v;
  const errA = isErr(ta);
  const errB = isErr(tb);
  // NEEDS_TOKEN only on the no-token side, data on the token side: the contract.
  const code = (v: Json | undefined): unknown =>
    isErr(v) ? ((v as { __error?: { code?: unknown } | null }).__error ?? {})?.code : undefined;
  // Only a tool that always needs a token (REST_ONLY_TOOLS): a NEEDS_TOKEN of another read
  // is a failure.
  const base = f.replace(/\.json$/, "").split(".")[0] ?? "";
  if (!errA && errB && code(tb) === "NEEDS_TOKEN" && REST_ONLY_TOOLS[base] !== undefined) {
    rows.push([f.replace(/\.json$/, ""), "", "", "", "", "", "", "refused without a token (contract)"].join("\t"));
    continue;
  }
  if (errA || errB) {
    missing++;
    rows.push(
      [
        f.replace(/\.json$/, ""),
        "",
        "",
        "",
        "",
        "",
        "",
        `error in ${errA ? (errB ? "both" : "token") : "no-token"}`,
      ].join("\t"),
    );
    continue;
  }
  if (ta === undefined || tb === undefined) {
    missing++;
    rows.push(
      [f.replace(/\.json$/, ""), "", "", "", "", "", "", `missing in ${ta === undefined ? "token" : "no-token"}`].join(
        "\t",
      ),
    );
    continue;
  }
  const la = new Map(leaves(ta).map(([p, v]) => [p, JSON.stringify(v)]));
  const lb = new Map(leaves(tb).map(([p, v]) => [p, JSON.stringify(v)]));
  const onlyA: string[] = [];
  const onlyB: string[] = [];
  const diff: string[] = [];
  let eq = 0;
  for (const [p, v] of la) {
    if (!lb.has(p)) onlyA.push(`${p} = ${v.slice(0, 120)}`);
    else if (lb.get(p) === v) eq++;
    else diff.push(`${p}: token ${v.slice(0, 120)} | no-token ${String(lb.get(p)).slice(0, 120)}`);
  }
  for (const [p, v] of lb) if (!la.has(p)) onlyB.push(`${p} = ${v.slice(0, 120)}`);
  const name = f.replace(/\.json$/, "");
  rows.push([name, la.size, lb.size, eq, onlyA.length, onlyB.length, diff.length, ""].join("\t"));
  detail[name] = { onlyToken: onlyA.slice(0, 200), onlyNoToken: onlyB.slice(0, 200), different: diff.slice(0, 200) };
}
fs.writeFileSync(`${out}.tsv`, `${rows.join("\n")}\n`, { flag: "wx" });
fs.writeFileSync(`${out}.json`, JSON.stringify(detail, null, 2), { flag: "wx" });
console.log(rows.join("\n"));
if (missing > 0) console.log(`${missing} results are missing or failed in one mode: the runs are not complete.`);
process.exit(missing > 0 ? 1 : 0);
