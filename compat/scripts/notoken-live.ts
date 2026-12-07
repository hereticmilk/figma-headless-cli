// What: live check of the bridge read tools that call the REST API. This script calls each tool through the daemon HTTP API and saves each envelope as <out>/<name>.json. Run it once with
// FIGMA_HEADLESS_CLI_REST_MODE=no-token and once with a token (auto), then compare the two folders
// (compat/scripts/notoken-compare.ts). Read class only.
// Usage: FIGMA_HEADLESS_CLI_HOME=<state root>/profile-parity FIGMA_HEADLESS_CLI_REST_MODE=no-token \
//          node compat/scripts/notoken-live.ts --url <design file URL> --out <new dir> [--raw]
// Side effects: starts the daemon on demand (one page load for the file); writes files in <dir>; image tools write
// images into <tool home>/images (no token) or get Figma image URLs (token).
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { assertSameConfig, ensureDaemon, post } from "../../src/client.ts";
import { runCallerId } from "../src/compare-lib.ts";
import { parseFigmaFileUrl } from "../../src/url.ts";

// One caller id for each run: the active file of
// figma_navigate is per caller, and "cli" is shared with every other CLI process.
process.env["FIGMA_HEADLESS_CLI_CALLER"] = runCallerId(
  process.env["FIGMA_HEADLESS_CLI_CALLER"] ?? "notoken-live",
  process.pid,
  Date.now(),
);

type Json = Record<string, unknown>;
const { values: o } = parseArgs({
  options: { url: { type: "string" }, out: { type: "string" }, raw: { type: "boolean", default: true } },
});
if (o.url === undefined || o.out === undefined) throw new Error("--url and --out are required");
const out = path.resolve(o.out);
// A new folder for each run (results of an earlier run in the same folder
// looked like results of a run that stopped early). The run writes _manifest.json at its end.
fs.mkdirSync(path.dirname(out), { recursive: true });
try {
  fs.mkdirSync(out);
} catch {
  throw new Error(`--out ${out} exists: give a new folder for each run`);
}
const written: string[] = [];
// The file of this run (the compare needs one file on both sides).
const runFile = parseFigmaFileUrl(o.url);
const runFileKey = runFile.branchKey ?? runFile.fileKey;
const info = await ensureDaemon();
assertSameConfig(info, "/tools/figma_navigate");

async function call(name: string, route: string, body: Json): Promise<Json> {
  const t0 = Date.now();
  const env = (await post(
    info,
    route,
    o.raw === true ? { ...body, raw: true } : body,
    15 * 60 * 1000,
  )) as unknown as Json;
  fs.writeFileSync(path.join(out, `${name}.json`), JSON.stringify(env, null, 2), { flag: "wx" });
  written.push(name);
  const data = env["data"] as Json | undefined;
  const err =
    env["ok"] !== true ? JSON.stringify(env["error"]).slice(0, 160) : data?.["isError"] === true ? "isError" : "";
  console.log(
    `${String(Date.now() - t0).padStart(6)} ms  ${name.padEnd(36)} ${env["ok"] === true ? "ok" : "ERR"} ${err}`,
  );
  return env;
}

function textJson(env: Json): unknown {
  const d = env["data"] as Json | undefined;
  const c = d?.["content"];
  if (!Array.isArray(c)) return d;
  const t = (c as Json[]).find((b) => b["type"] === "text")?.["text"];
  try {
    return typeof t === "string" ? JSON.parse(t) : undefined;
  } catch {
    return t;
  }
}

// The REST source of the daemon goes into the manifest: the compare needs token on one side and page on the other.
const status = (await post(info, "/session/status", {}, 30_000)) as unknown as Json;
const rs = (status["data"] as Json | undefined)?.["restSource"];
// A daemon without restSource (an older build) or with "none": stop before the file.
if (rs !== "token" && rs !== "page")
  throw new Error(`the daemon gives no REST source token or page (${JSON.stringify(rs)}): stop it and run again`);
const source = rs;
const nav = await call("figma_navigate", "/tools/figma_navigate", { url: o.url });
// A run whose navigate failed is not a run of this file: no manifest.
if (nav["ok"] !== true) throw new Error("figma_navigate failed: the run stops without a manifest");
const comps = await call("components.list", "/components/list", { url: o.url });
const list = ((comps["data"] as Json | undefined)?.["components"] ?? []) as Json[];
const comp = list.find((c) => c["type"] === "COMPONENT") ?? list[0];
const nodeId = typeof comp?.["id"] === "string" ? comp["id"] : undefined;
const compKey = typeof comp?.["key"] === "string" ? comp["key"] : undefined;
fs.writeFileSync(path.join(out, "_picked.json"), JSON.stringify({ nodeId, compKey }, null, 2));

await call("figma_get_file_data.d1.summary", "/tools/figma_get_file_data", { depth: 1, verbosity: "summary" });
await call("figma_get_file_data.d2.standard", "/tools/figma_get_file_data", { depth: 2, verbosity: "standard" });
if (nodeId !== undefined) {
  await call("figma_get_file_data.nodes.full", "/tools/figma_get_file_data", {
    nodeIds: [nodeId],
    depth: 2,
    verbosity: "full",
  });
  await call("figma_get_component.metadata", "/tools/figma_get_component", { nodeId });
  await call("figma_get_component.reconstruction", "/tools/figma_get_component", { nodeId, format: "reconstruction" });
  await call("figma_get_component_for_development", "/tools/figma_get_component_for_development", { nodeId });
  await call("figma_get_component_image", "/tools/figma_get_component_image", { nodeId, scale: 1, format: "png" });
}
await call("figma_get_file_for_plugin.d2", "/tools/figma_get_file_for_plugin", { depth: 2 });
await call("figma_get_styles", "/tools/figma_get_styles", { verbosity: "standard" });
await call("figma_get_variables.summary", "/tools/figma_get_variables", { format: "summary" });
if (compKey !== undefined)
  await call("figma_get_library_component_by_key", "/tools/figma_get_library_component_by_key", {
    componentKey: compKey,
  });
await call("figma_get_comments", "/tools/figma_get_comments", {});
await call("figma_get_file_versions", "/tools/figma_get_file_versions", {});
const fd = textJson(JSON.parse(fs.readFileSync(path.join(out, "figma_get_file_data.d1.summary.json"), "utf8")) as Json);
fs.writeFileSync(
  path.join(out, "_manifest.json"),
  JSON.stringify({ complete: true, results: written, source, fileKey: runFileKey }),
  {
    flag: "wx",
  },
);
console.log(`file_data name=${JSON.stringify((fd as Json | undefined)?.["name"])} WROTE ${out}`);
