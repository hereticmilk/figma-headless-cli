// Speed of 20 calls through the daemon (daemon up, file open): each call runs N times; prints median and p90 in ms.
// Usage: FIGMA_HEADLESS_CLI_HOME=<cache>/figma-headless-cli/profile-parity node compat/scripts/speed.ts --design <url> --out <file.tsv> [--n 5]
// Side effects: starts the daemon on demand; the 20 calls are read class, except figma_set_fills / figma_rename_node
//   (write class, test file only: one journal line each).
import fs from "node:fs";
import { parseArgs } from "node:util";
import { assertNavigated } from "../parity/verdicts.ts";
import { assertSameConfig, ensureDaemon, post, rawBody } from "../../src/client.ts";

const { values: o } = parseArgs({
  options: { design: { type: "string" }, out: { type: "string" }, n: { type: "string", default: "5" } },
});
if (o.design === undefined || o.out === undefined) throw new Error("--design <url> --out <file.tsv>");
const url = o.design;
const n = Number(o.n);
const info = await ensureDaemon();
assertSameConfig(info, "/tools/figma_navigate");
const call = async (route: string, body: Record<string, unknown>): Promise<Record<string, unknown>> =>
  (await post(info, route, rawBody(route, body), 600_000)) as unknown as Record<string, unknown>;

assertNavigated(await call("/tools/figma_navigate", { url }), url);
const setup = (await call("/tools/figma_execute", {
  code: 'const f = figma.createFrame(); f.name = "speed frame"; figma.currentPage.appendChild(f); return { id: f.id };',
})) as { data?: { content?: { text?: string }[] } };
const frame = (JSON.parse(setup.data?.content?.[0]?.text ?? "{}") as { result?: { id?: string } }).result?.id ?? "0:1";

const CALLS: [string, string, Record<string, unknown>][] = [
  ["figma_get_status", "/tools/figma_get_status", {}],
  ["figma_list_open_files", "/tools/figma_list_open_files", {}],
  ["figma_get_selection", "/tools/figma_get_selection", {}],
  ["figma_get_variables summary", "/tools/figma_get_variables", { format: "summary" }],
  ["figma_get_variables full", "/tools/figma_get_variables", {}],
  ["figma_get_text_styles", "/tools/figma_get_text_styles", {}],
  ["figma_get_design_system_summary", "/tools/figma_get_design_system_summary", {}],
  ["figma_search_components", "/tools/figma_search_components", { query: "Parity" }],
  ["figma_capture_screenshot", "/tools/figma_capture_screenshot", { nodeId: frame, scale: 0.5 }],
  ["figma_lint_design", "/tools/figma_lint_design", { nodeId: frame }],
  ["figma_get_annotations", "/tools/figma_get_annotations", { nodeId: frame }],
  ["figma_get_console_logs", "/tools/figma_get_console_logs", { count: 5 }],
  ["figma_execute read", "/tools/figma_execute", { code: "return figma.root.children.length" }],
  ["figma_set_fills", "/tools/figma_set_fills", { nodeId: frame, fills: [{ type: "SOLID", color: "#1463FF" }] }],
  ["figma_rename_node", "/tools/figma_rename_node", { nodeId: frame, newName: "speed frame" }],
  ["file.info", "/file/info", { url }],
  ["variables.collections", "/variables/collections", { url }],
  ["variables.list", "/variables/list", { url, limit: 100 }],
  ["nodes.find", "/nodes/find", { url, name: "speed", limit: 10 }],
  ["components.list", "/components/list", { url, limit: 50 }],
];
const rows = ["call\troute\truns\tmedian_ms\tp90_ms\tok"];
for (const [name, route, body] of CALLS) {
  const ms: number[] = [];
  let ok = true;
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    const r = await call(route, body);
    ms.push(performance.now() - t0);
    const data = r["data"] as Record<string, unknown> | undefined;
    if (r["ok"] !== true || data?.["isError"] === true) ok = false;
  }
  ms.sort((a, b) => a - b);
  const q = (p: number): number => Math.round(ms[Math.min(ms.length - 1, Math.floor(p * ms.length))] ?? 0);
  rows.push([name, route, n, q(0.5), q(0.9), ok].join("\t"));
  console.log(rows[rows.length - 1]);
}
fs.writeFileSync(o.out, `${rows.join("\n")}\n`);
