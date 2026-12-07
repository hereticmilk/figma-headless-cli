// Size of read outputs for the same node: the bridge-compatible tree reads (full output) against figma_cli_read at each
// detail level and format. Tokens are an ESTIMATE: bytes / 4 (no tokenizer here; the ratio between rows is the point).
// Usage: FIGMA_HEADLESS_CLI_HOME=(state folder) node compat/scripts/compact-measure.ts (file url) (node id) (label) (out.tsv)
// Side effects: read calls only (the file must be open in the daemon; figma_navigate pins it).
import fs from "node:fs";
import { assertSameConfig, ensureDaemon, post, rawBody } from "../../src/client.ts";

const [url, nodeId, label, out] = process.argv.slice(2);
if (url === undefined || nodeId === undefined || label === undefined || out === undefined)
  throw new Error("usage: compact-measure.ts <url> <node id> <label> <out.tsv>");
const info = await ensureDaemon();
assertSameConfig(info, "/tools/figma_navigate");
type Json = Record<string, unknown>;
const text = (env: Json): string => {
  if (env["ok"] !== true) return `ERROR ${JSON.stringify(env["error"])}`;
  const d = env["data"] as Json;
  // A tool error is an error too, not a size.
  if (d["isError"] === true) return `ERROR ${JSON.stringify(d["content"]).slice(0, 300)}`;
  const c = d["content"];
  return Array.isArray(c)
    ? (c as Json[]).map((b) => (typeof b["text"] === "string" ? b["text"] : "")).join("\n")
    : JSON.stringify(d);
};
const calls: [string, string, Json][] = [
  // Depth limits of the bridge tools: figma_get_file_for_plugin <= 5, figma_get_file_data <= 3 (input validation).
  [
    "bridge figma_get_file_for_plugin depth 5",
    "/tools/figma_get_file_for_plugin",
    { fileUrl: url, nodeIds: [nodeId], depth: 5 },
  ],
  [
    "bridge figma_get_file_data full depth 3",
    "/tools/figma_get_file_data",
    { fileUrl: url, nodeIds: [nodeId], depth: 3, verbosity: "full" },
  ],
  [
    "bridge figma_get_file_data standard depth 3",
    "/tools/figma_get_file_data",
    { fileUrl: url, nodeIds: [nodeId], depth: 3, verbosity: "standard" },
  ],
  [
    "bridge figma_get_file_data summary depth 3",
    "/tools/figma_get_file_data",
    { fileUrl: url, nodeIds: [nodeId], depth: 3, verbosity: "summary" },
  ],
  ["figma_cli_read full json depth 5", "/tools/figma_cli_read", { url, nodeId, depth: 5, detail: "full" }],
  ["figma_cli_read compact json depth 5", "/tools/figma_cli_read", { url, nodeId, depth: 5, detail: "compact" }],
  [
    "figma_cli_read compact outline depth 5",
    "/tools/figma_cli_read",
    { url, nodeId, depth: 5, detail: "compact", format: "outline" },
  ],
  [
    "figma_cli_read minimal outline depth 5",
    "/tools/figma_cli_read",
    { url, nodeId, depth: 5, detail: "minimal", format: "outline" },
  ],
  [
    "figma_cli_read compact outline depth 3",
    "/tools/figma_cli_read",
    { url, nodeId, depth: 3, detail: "compact", format: "outline" },
  ],
  [
    "figma_cli_read inspect (figdiff, whole subtree)",
    "/tools/figma_cli_read",
    { url, nodeId, detail: "inspect", format: "outline" },
  ],
];
const rows: string[] = [];
// The share_of_first column uses the first read. A failed first read leaves every share empty.
let base = 0;
let first = true;
for (const [name, route, body] of calls) {
  const t0 = Date.now();
  const s = text((await post(info, route, rawBody(route, body), 600_000)) as unknown as Json);
  const bytes = Buffer.byteLength(s);
  const failed = s.startsWith("ERROR");
  if (first && !failed) base = bytes;
  first = false;
  rows.push(
    [
      label,
      name,
      bytes,
      Math.round(bytes / 4),
      failed || base === 0 ? "" : `${Math.round((bytes / base) * 1000) / 10}%`,
      Date.now() - t0,
      s.startsWith("ERROR") ? s.slice(0, 160) : "",
    ].join("\t"),
  );
  console.log(rows[rows.length - 1]);
  fs.writeFileSync(`${out}.${label}.${name.replace(/[^a-z0-9]+/gi, "_")}.txt`, s);
}
if (!fs.existsSync(out))
  fs.writeFileSync(out, "label\tread\tbytes\ttokens_est_bytes_div_4\tshare_of_first\tms\terror\n");
fs.appendFileSync(out, `${rows.join("\n")}\n`);
