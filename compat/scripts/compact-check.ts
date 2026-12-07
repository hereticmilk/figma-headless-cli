// What: the field-level check and the size measure of the compact output. For each captured raw envelope (<dir>/*.json = { tool, route, env } from compat/scripts/
// parity-suite.ts --save or compat/scripts/compact-capture-core.ts), it builds the compact form with the code of the
// daemon (src/output.ts resultEnvelope) and checks that every leaf of the raw data (after the noise rules) is in the
// expanded compact data with the same value (src/compact.ts lostValues). Writes <out>.tsv: command, raw bytes, compact
// bytes (data + dict), share, leaves, lost, error; and <out>-lost.json with the lost paths. An error envelope or a tool
// Error (isError) is not a checked command: it is a row with its error.
// Each folder needs <dir>/_manifest.json { complete: true, captures: <count> } (written at the end by parity-suite.ts
// --save and compact-capture-core.ts): a folder without it, or with another count, is an error (an interrupted run).
// The manifest of parity-suite.ts also lists its cases (index:file:outer tool:read tool); each capture names its case.
// Exit 1 when a value is lost, when a capture is an error, when a folder is incomplete, or when no command was checked.
// Usage: node compat/scripts/compact-check.ts <out without extension> <dir> [<dir> ...]
// Side effects: writes the two output files.
import fs from "node:fs";
import path from "node:path";
import { leaves, lostValues, normalizeRaw, type Json } from "../../src/compact.ts";
import { resultEnvelope } from "../../src/output.ts";

const [out, ...dirs] = process.argv.slice(2);
if (out === undefined || dirs.length === 0) throw new Error("usage: compact-check.ts <out> <dir> [<dir> ...]");
const rows = ["command\tfile\traw_bytes\tcompact_bytes\tshare_pct\tleaves\tlost\terror"];
const lost: Record<string, string[]> = {};
const errors: string[] = [];
let bad = 0;
let checked = 0;

/** The error of a capture, or undefined for a successful answer: an error envelope, no data, or a tool error. */
function captureError(env: { ok?: boolean; data?: Json; error?: Json }): string | undefined {
  if (env.ok !== true) {
    const e = (env.error ?? {}) as { code?: unknown; message?: unknown };
    const text = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v ?? ""));
    return `${text(e.code ?? "error")}: ${text(e.message).slice(0, 160)}`.replace(/[\t\n]/g, " ");
  }
  if (env.data === undefined) return "ok envelope without data";
  const d = env.data as { isError?: unknown; result?: { isError?: unknown } } | null;
  if (d !== null && typeof d === "object" && (d.isError === true || d.result?.isError === true)) return "isError";
  return undefined;
}
for (const d of dirs) {
  const files = fs
    .readdirSync(d)
    .filter((x) => x.endsWith(".json") && !x.startsWith("_"))
    .sort();
  const mf = path.join(d, "_manifest.json");
  const manifest = fs.existsSync(mf)
    ? (JSON.parse(fs.readFileSync(mf, "utf8")) as { complete?: unknown; captures?: unknown })
    : undefined;
  if (manifest === undefined) errors.push(`${path.basename(d)}: no _manifest.json (the capture run did not end)`);
  else if (manifest.complete !== true || manifest.captures !== files.length)
    errors.push(
      `${path.basename(d)}: _manifest.json names ${JSON.stringify(manifest.captures)} captures, the folder has ${files.length}`,
    );
  // parity-suite.ts lists its cases (index:file:outer tool:read tool, in order): each capture must be its case.
  const cases = (manifest as { cases?: unknown } | undefined)?.cases;
  if (Array.isArray(cases)) {
    const got = files.map((f) => {
      const r = JSON.parse(fs.readFileSync(path.join(d, f), "utf8")) as { case?: unknown };
      return typeof r.case === "string" ? r.case : "?";
    });
    if (got.join("\n") !== cases.join("\n"))
      errors.push(`${path.basename(d)}: the captures are not the cases of _manifest.json (${got.join(", ")})`);
  }
  for (const f of files) {
    const rec = JSON.parse(fs.readFileSync(path.join(d, f), "utf8")) as { tool: string; route: string; env: Json };
    const env = rec.env as { ok?: boolean; data?: Json; error?: Json; meta?: Record<string, unknown> };
    const err = captureError(env);
    if (err !== undefined) {
      errors.push(`${path.basename(d)}/${f}: ${rec.tool}: ${err}`);
      rows.push([rec.tool, `${path.basename(d)}/${f}`, "", "", "", "", "", err].join("\t"));
      continue;
    }
    if (env.data === undefined) continue; // unreachable: captureError gives an error for an ok envelope without data
    const meta = { durationMs: 0, browser: { channel: "chrome" as const, headless: true } };
    const c = resultEnvelope({ id: rec.tool, cls: "read", route: rec.route }, env.data, meta, false);
    const bridge = rec.route.startsWith("/tools/");
    const l = lostValues(
      env.data,
      { data: c.data as Json, ...(c.dict !== undefined ? { dict: c.dict as Record<string, Json> } : {}) },
      bridge,
    );
    const rawBytes = Buffer.byteLength(JSON.stringify(env.data));
    const cBytes =
      Buffer.byteLength(JSON.stringify(c.data)) +
      (c.dict !== undefined ? Buffer.byteLength(JSON.stringify(c.dict)) : 0);
    const n = leaves(normalizeRaw(env.data, bridge)).length;
    rows.push(
      [
        rec.tool,
        `${path.basename(d)}/${f}`,
        rawBytes,
        cBytes,
        ((100 * cBytes) / rawBytes).toFixed(1),
        n,
        l.length,
        "",
      ].join("\t"),
    );
    checked++;
    if (l.length > 0) {
      bad++;
      lost[`${path.basename(d)}/${f}`] = l.slice(0, 50);
    }
  }
}
fs.writeFileSync(`${out}.tsv`, `${rows.join("\n")}\n`);
fs.writeFileSync(`${out}-lost.json`, JSON.stringify(lost, null, 2));
for (const e of errors) console.log(`ERROR ${e}`);
console.log(
  `${checked} commands checked, ${bad} with lost values, ${errors.length} errors${checked === 0 ? " (nothing checked)" : ""}. WROTE ${out}.tsv`,
);
process.exit(bad > 0 || errors.length > 0 || checked === 0 ? 1 : 0);
