// Capture the raw output of the core read operations on one design file. Write <dir>/<nn>-<op>.json with
// { tool, route, env } for each read. Write <dir>/_manifest.json after all reads so an interrupted run fails the check.
// Usage: FIGMA_HEADLESS_CLI_HOME=<state root>/profile-parity node compat/scripts/compact-capture-core.ts --url <design url> --save <new dir>
// Side effects: starts the daemon on demand (page loads under the rate guard); version.list opens the version panel
// and closes the tab (one more load at the next call); writes files in <dir>. Read class only.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { assertSameConfig, ensureDaemon, post } from "../../src/client.ts";
import { runCallerId } from "../src/compare-lib.ts";

// One caller id for each run.
process.env["FIGMA_HEADLESS_CLI_CALLER"] = runCallerId(
  process.env["FIGMA_HEADLESS_CLI_CALLER"] ?? "compact-capture",
  process.pid,
  Date.now(),
);

type Json = Record<string, unknown>;
const { values: o } = parseArgs({ options: { url: { type: "string" }, save: { type: "string" } } });
if (o.url === undefined || o.save === undefined) throw new Error("--url and --save are required");
const url = o.url;
const dir = path.resolve(o.save);
// A new folder, made atomically (two runs could both pass an empty check of
// one folder and overwrite each other's files); each file is created with the flag wx.
fs.mkdirSync(path.dirname(dir), { recursive: true });
try {
  fs.mkdirSync(dir);
} catch {
  throw new Error(`--save ${dir} exists: give a new folder for each run`);
}
let captures = 0;
const info = await ensureDaemon();
assertSameConfig(info, "/file/info");
const save = async (op: string, route: string, body: Json): Promise<Json> => {
  const t0 = Date.now();
  const env = (await post(info, route, { ...body, raw: true }, 15 * 60 * 1000)) as unknown as Json;
  const n = String(fs.readdirSync(dir).length).padStart(3, "0");
  fs.writeFileSync(path.join(dir, `${n}-${op}.json`), JSON.stringify({ tool: op, route, env }), { flag: "wx" });
  captures++;
  console.log(
    `${String(Date.now() - t0).padStart(6)} ms ${op} ${env["ok"] === true ? "ok" : JSON.stringify(env["error"]).slice(0, 120)}`,
  );
  return env;
};
const data = (e: Json): Json => (e["data"] as Json | undefined) ?? {};
await save("file.info", "/file/info", { url });
await save("file.pages", "/file/pages", { url });
const cols = data(await save("variables.collections", "/variables/collections", { url }));
await save("variables.list", "/variables/list", { url, limit: 200 });
const firstCol = ((cols["collections"] ?? []) as Json[])[0];
const vlist = data(
  await save("variables.list.collection", "/variables/list", { url, collection: firstCol?.["name"] ?? "", limit: 50 }),
);
const v0 = ((vlist["variables"] ?? []) as Json[])[0];
if (v0 !== undefined) await save("variables.get", "/variables/get", { url, idOrName: v0["id"] });
const tree = data(await save("nodes.tree", "/nodes/tree", { url, depth: 3 }));
await save("nodes.find", "/nodes/find", { url, type: "FRAME", limit: 50 });
const comps = data(await save("components.list", "/components/list", { url }));
const c0 = ((comps["components"] ?? []) as Json[])[0];
if (c0 !== undefined) await save("components.get", "/components/get", { url, id: c0["id"] });
const ids: string[] = [];
const walk = (n: Json | undefined): void => {
  if (n === undefined || ids.length >= 20) return;
  if (typeof n["id"] === "string") ids.push(n["id"]);
  for (const c of (n["children"] ?? []) as Json[]) walk(c);
};
walk(tree["root"] as Json | undefined);
await save("nodes.get", "/nodes/get", { url, ids: ids.slice(1, 20) });
await save("bindings.audit", "/bindings/audit", { url });
await save("library.status", "/library/status", { url });
await save("branch.list", "/branch/list", { url });
await save("snapshot.save", "/snapshot/save", { url });
await save("version.list", "/version/list", { url, limit: 20 });
// Own tools and the other core reads (no new page load: the tab stays open).
await save("file.open", "/file/open", { url });
await save("screenshot", "/screenshot", { url });
const snap = data(await save("snapshot.save.page", "/snapshot/save", { url }));
await save("figma_navigate", "/tools/figma_navigate", { url });
await save("figma_cli_read", "/tools/figma_cli_read", { url, depth: 3 });
await save("figma_cli_read.outline", "/tools/figma_cli_read", { url, depth: 3, format: "outline" });
await save("figma_cli_resources", "/tools/figma_cli_resources", { action: "list" });
if (typeof snap["snapshotId"] === "string") {
  await save("figma_cli_diff", "/tools/figma_cli_diff", { before: snap["snapshotId"] });
  await save("figma_cli_changelog", "/tools/figma_cli_changelog", { before: snap["snapshotId"] });
}
fs.writeFileSync(path.join(dir, "_manifest.json"), JSON.stringify({ complete: true, captures }), { flag: "wx" });
console.log(`WROTE ${dir}`);
