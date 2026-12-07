// What: checks the npm package as a user gets it. npm pack (prepack builds dist/), the file list of the tarball, an
// optional check that no value of a private config is in the tarball, then npm i -g --prefix <temp> of the tarball and
// these calls of the installed commands, each with its own temp config and state root (no Figma navigation):
//   1. figma-headless-cli help: exit 0, lists the core and the compat operations (figma_export_tokens);
//   2. auth status with FIGMA_HEADLESS_CLI_NO_DAEMON=1: exit 1 and the error DAEMON_UNAVAILABLE (the CLI runs);
//   3. a missing config file: exit 1 and CONFIG_INVALID;
//   4. figma-headless-cli serve (installed Google Chrome, headless, empty profile), session status: running true,
//      the daemon file has the config hash; the daemon stops cleanly if the config becomes invalid;
//   5. figma-headless-cli-mcp (FIGMA_TOOLSETS=all): initialize and tools/list over stdio: server name
//      figma-headless-cli, at least 160 tools, figma_export_tokens and figma_navigate listed.
// Usage: node scripts/test-pack.ts [--private-config <config.json>]   (npm run test:pack)
//   --private-config: every work-file key, scratch key, released key, test folder id, name and URL, drafts project id,
//   file and branch name of that config must not occur in any file of the tarball.
// Needs: network for npm i (uses a temporary npm cache), Google Chrome for step 4.
// Side effects: writes and deletes <os temp>/figma-headless-cli-pack-<random>/; writes dist/ (prepack).
import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "figma-headless-cli-pack-"));
const npmEnv = { ...process.env, npm_config_cache: path.join(tmp, "npm-cache") };
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : `: ${detail}`}`);
  if (!ok) failed++;
}
function run(cmd: string, args: string[], env: NodeJS.ProcessEnv = process.env, cwd = tmp): SpawnSyncReturns<string> {
  return spawnSync(cmd, args, { cwd, env, encoding: "utf8", timeout: 300_000 });
}

try {
  // ---- pack ----
  // Build first, also when npm scripts are off (npm_config_ignore_scripts skips prepack).
  const build = run(process.execPath, [path.join(root, "scripts", "build.ts")], process.env, root);
  check("build exit 0", build.status === 0, build.stderr.slice(-2000));
  const pack = run("npm", ["pack", "--json", "--pack-destination", tmp], npmEnv, root);
  check("npm pack exit 0", pack.status === 0, pack.stderr.slice(-2000));
  const info = (
    JSON.parse(pack.stdout.slice(pack.stdout.indexOf("["))) as { filename: string; files: { path: string }[] }[]
  )[0];
  if (info === undefined) throw new Error("npm pack gave no JSON");
  const tarball = path.join(tmp, info.filename);
  const files = info.files.map((f) => f.path);
  const allowed = /^(package\.json|README\.md|CHANGELOG\.md|LICENSE|NOTICE|bin\/[^/]+|dist\/.+)$/;
  const docs = [
    "llms.txt",
    "docs/clients.md",
    "docs/operations.md",
    "docs/configuration.md",
    "docs/NO-TOKEN.md",
    "docs/COMPACT.md",
    "docs/comparison.md",
    "spec/openapi.yaml",
  ];
  const extra = files.filter((f) => !allowed.test(f) && !docs.includes(f));
  for (const name of docs) check(`tarball includes ${name}`, files.includes(name));
  check("tarball contains only the allowed package files", extra.length === 0, extra.join(", "));
  check("tarball has no TypeScript source", !files.some((f) => f.endsWith(".ts")));
  check("tarball has LICENSE and NOTICE", files.includes("LICENSE") && files.includes("NOTICE"));
  // The list of API changes.
  check("tarball has CHANGELOG.md", files.includes("CHANGELOG.md"));
  // No command uses the figdiff merge engine.
  check("tarball has no figdiff merge engine", !files.some((f) => /dist\/figdiff\/src\/inspect\/merge/.test(f)));
  check("the absorbed engine uses the project license", !files.includes("dist/figdiff/LICENSE"));
  check("tarball has the full HTTP API contract", files.includes("dist/compat/spec/openapi.full.yaml"));
  check(
    "tarball has dist/src/cli.js and dist/compat/src/mcp.js",
    files.includes("dist/src/cli.js") && files.includes("dist/compat/src/mcp.js"),
  );

  const unpacked = path.join(tmp, "unpacked");
  fs.mkdirSync(unpacked);
  check("tar -x", run("tar", ["-xzf", tarball, "-C", unpacked]).status === 0);
  const packed = path.join(unpacked, "package");
  const metadata = JSON.parse(fs.readFileSync(path.join(packed, "package.json"), "utf8")) as { license?: string };
  const expectedLicense = fs.readFileSync(path.join(root, "LICENSE"), "utf8");
  check(
    "tarball declares Apache-2.0 and includes the project license",
    metadata.license === "Apache-2.0" &&
      expectedLicense.includes("END OF TERMS AND CONDITIONS") &&
      fs.readFileSync(path.join(packed, "LICENSE"), "utf8") === expectedLicense,
  );
  const notices = fs.readFileSync(path.join(packed, "NOTICE"), "utf8");
  const bridgeLicense = fs.readFileSync(path.join(root, "compat", "upstream", "LICENSE-figma-console-mcp.txt"), "utf8");
  const playwrightDir = path.join(root, "node_modules", "playwright-core");
  const playwrightNotice = fs.readFileSync(path.join(playwrightDir, "NOTICE"), "utf8").trim();
  const playwrightCredits = fs
    .readFileSync(path.join(playwrightDir, "LICENSE"), "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("Portions Copyright"));
  check(
    "NOTICE preserves the full MIT license and all Playwright credits",
    notices.includes(bridgeLicense.trim()) &&
      notices.includes(playwrightNotice) &&
      playwrightCredits.length > 0 &&
      playwrightCredits.every((credit) => notices.includes(credit)),
  );
  const pi = process.argv.indexOf("--private-config");
  if (pi >= 0) {
    const cfg = JSON.parse(fs.readFileSync(process.argv[pi + 1] ?? "", "utf8")) as Record<string, unknown>;
    const values = new Set<string>();
    const add = (v: unknown): void => {
      if (typeof v === "string" && v.length >= 6) values.add(v);
      else if (Array.isArray(v)) v.forEach(add);
      else if (v !== null && typeof v === "object")
        for (const [k, x] of Object.entries(v)) {
          add(k);
          add(x);
        }
    };
    for (const k of [
      "workFiles",
      "scratchKeys",
      "releasedKeys",
      "testFolder",
      "draftsProjectId",
      "draftsFileNames",
      "branchNames",
    ])
      add(cfg[k]);
    if (typeof cfg["versionSuffix"] === "string") values.add(cfg["versionSuffix"].trim());
    const hits: string[] = [];
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) {
          if (path.relative(unpacked, p) !== path.join("package", "dist", "compat", "upstream")) walk(p);
        } else {
          const relative = path.relative(unpacked, p);
          let content = fs.readFileSync(p, "utf8");
          if (relative === path.join("package", "dist", "compat", "spec", "openapi.full.yaml")) {
            // This one sentence is also copied verbatim from figma_append_to_slot in the upstream tool list.
            content = content.replace("Widgets, stickies, and raw ComponentNodes cannot be appended to slots.", "");
          }
          for (const v of values) if (content.includes(v)) hits.push(`${relative}: ${v.slice(0, 12)}…`);
        }
      }
    };
    // dist/compat/upstream/ is the verbatim tool list of figma-console-mcp (third-party descriptions of Figma tools).
    walk(unpacked);
    check(
      `no value of the private config (${values.size} values) in the tarball`,
      hits.length === 0,
      hits.slice(0, 10).join("; "),
    );
  }

  // ---- install ----
  const prefix = path.join(tmp, "prefix");
  const inst = run("npm", ["i", "-g", "--prefix", prefix, "--no-audit", "--no-fund", tarball], npmEnv);
  check("npm i -g --prefix <temp> <tarball> exit 0", inst.status === 0, inst.stderr.slice(-2000));
  const cli = path.join(prefix, "bin", "figma-headless-cli");
  const mcp = path.join(prefix, "bin", "figma-headless-cli-mcp");
  check("both commands installed", fs.existsSync(cli) && fs.existsSync(mcp));

  const userHome = path.join(tmp, "home");
  fs.mkdirSync(userHome);
  const cfgFile = path.join(tmp, "config.json");
  fs.writeFileSync(cfgFile, JSON.stringify({ home: "state", outputRoots: ["out"] }));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"],
    HOME: userHome,
    FIGMA_HEADLESS_CLI_CONFIG: cfgFile,
    FIGMA_ACCESS_TOKEN: "",
  };

  // 1. help
  const help = run(cli, ["help"], env);
  check("help exit 0", help.status === 0, help.stderr.slice(-1500));
  check(
    "help lists core and compat operations",
    /auth\.status/.test(help.stdout) && /figma_export_tokens/.test(help.stdout),
  );

  // 2. auth status without a daemon
  const st = run(cli, ["auth", "status"], { ...env, FIGMA_HEADLESS_CLI_NO_DAEMON: "1" });
  const stJson = JSON.parse(st.stdout || "{}") as { ok?: boolean; error?: { code?: string } };
  check(
    "auth status (no daemon) exit 1 with DAEMON_UNAVAILABLE",
    st.status === 1 && stJson.error?.code === "DAEMON_UNAVAILABLE",
    st.stdout + st.stderr,
  );

  // 3. config error
  const ce = run(cli, ["auth", "status"], { ...env, FIGMA_HEADLESS_CLI_CONFIG: path.join(tmp, "missing.json") });
  check(
    "missing config: exit 1 with CONFIG_INVALID",
    ce.status === 1 && /CONFIG_INVALID/.test(ce.stdout),
    ce.stdout + ce.stderr,
  );

  // 4. daemon start from the installed package (no navigation)
  const state = path.join(tmp, "state");
  const daemon = spawn(cli, ["serve", "--idle", "60"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  daemon.stdout.on("data", (c: Buffer) => (log += c.toString()));
  daemon.stderr.on("data", (c: Buffer) => (log += c.toString()));
  const t0 = Date.now();
  while (Date.now() - t0 < 60_000 && !fs.existsSync(path.join(state, "daemon.json")))
    await new Promise((r) => setTimeout(r, 300));
  const ss = run(cli, ["session", "status"], env);
  const ssJson = JSON.parse(ss.stdout || "{}") as { ok?: boolean; data?: { running?: boolean } };
  check(
    "daemon from the package: session status running",
    ss.status === 0 && ssJson.data?.running === true,
    ss.stdout + log.slice(-1500),
  );
  const df = fs.existsSync(path.join(state, "daemon.json"))
    ? (JSON.parse(fs.readFileSync(path.join(state, "daemon.json"), "utf8")) as { configHash?: string })
    : {};
  check("daemon file has the config hash", typeof df.configHash === "string" && df.configHash.length === 16);
  // The daemon must close its own browser after an invalid config even when the CLI can no longer find its home.
  const exitOnInvalidConfig = new Promise<boolean>((resolve) => {
    const timeout = setTimeout(() => {
      daemon.kill("SIGKILL");
      resolve(false);
    }, 20_000);
    daemon.once("exit", (code) => {
      clearTimeout(timeout);
      resolve(code === 0);
    });
  });
  fs.writeFileSync(cfgFile, "{");
  const stopped = await exitOnInvalidConfig;
  check("daemon stops after its config becomes invalid", stopped, log.slice(-1500));
  check("invalid config shutdown removes the daemon file", !fs.existsSync(path.join(state, "daemon.json")));
  fs.writeFileSync(cfgFile, JSON.stringify({ home: "state", outputRoots: ["out"] }));

  // 5. MCP server: initialize and tools/list
  // All tool sets: the default set "core" of figma-console-mcp does not hold figma_export_tokens.
  const server = spawn(mcp, [], { env: { ...env, FIGMA_TOOLSETS: "all" }, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  server.stdout.on("data", (c: Buffer) => (out += c.toString()));
  const send = (m: unknown): void => void server.stdin.write(`${JSON.stringify(m)}\n`);
  send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-pack", version: "1" } },
  });
  const waitFor = async (id: number): Promise<Record<string, unknown> | undefined> => {
    const t = Date.now();
    while (Date.now() - t < 30_000) {
      for (const line of out.split("\n")) {
        if (line.trim() === "") continue;
        try {
          const m = JSON.parse(line) as Record<string, unknown>;
          if (m["id"] === id) return m;
        } catch {
          // partial line
        }
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    return undefined;
  };
  const init = await waitFor(1);
  const serverName = (
    (init?.["result"] as Record<string, unknown> | undefined)?.["serverInfo"] as { name?: string } | undefined
  )?.name;
  check("MCP initialize: server name figma-headless-cli", serverName === "figma-headless-cli", JSON.stringify(init));
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  const list = await waitFor(2);
  const names = (
    ((list?.["result"] as Record<string, unknown> | undefined)?.["tools"] as { name: string }[] | undefined) ?? []
  ).map((t) => t.name);
  check(
    `MCP tools/list has figma_export_tokens and figma_navigate (${names.length} tools)`,
    names.includes("figma_export_tokens") && names.includes("figma_navigate") && names.length >= 160,
  );
  server.kill();
} catch (e) {
  check("no exception", false, e instanceof Error ? (e.stack ?? e.message) : String(e));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(failed === 0 ? "test:pack PASS" : `test:pack FAIL (${failed})`);
process.exit(failed === 0 ? 0 : 1);
