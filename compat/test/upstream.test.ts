// Test isolation first (own state, test config): also for a direct node --test run.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { toolHome } from "../../src/paths.ts";
import {
  assertSafePort,
  findAdvertisedPort,
  pluginFile,
  UPSTREAM_CAPABILITIES,
  upstreamEnv,
  upstreamVersion,
} from "../src/upstream.ts";

function scratch(name: string): string {
  const d = path.join(toolHome(), "compat-test", `${name}-${process.pid}-${Date.now()}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

void test("assertSafePort: no port of p..p+9 may be in 9223-9232 (the owner's bridge plugin scan range)", () => {
  for (const p of [9214, 9220, 9223, 9228, 9232])
    assert.throws(() => assertSafePort(p), /overlaps 9223-9232/, String(p));
  for (const p of [9213, 9233, 9461]) assert.equal(assertSafePort(p), p);
  for (const p of [80, 1023, 65530, 9461.5, Number.NaN]) assert.throws(() => assertSafePort(p), /not a usable port/);
});

void test("upstreamEnv: own HOME and TMPDIR, safe port, 127.0.0.1, only the pass list of variables", () => {
  const dir = scratch("env");
  const env = upstreamEnv({
    env: {
      PATH: "/bin",
      FIGMA_ACCESS_TOKEN: "t",
      FIGMA_MCP_HTTP_PORT: "8080",
      HOME: "/example",
      TMPDIR: "/var/x",
      SECRET_X: "s",
      FIGMA_WS_PORT: "9223",
      FIGMA_HTML_IMPORT_FILE_ROOTS: "/example/html",
    },
    port: 9461,
    stateDir: dir,
    toolsets: "all",
  });
  assert.equal(env["HOME"], path.join(dir, "home"));
  assert.equal(env["TMPDIR"], path.join(dir, "tmp"));
  // Windows: os.tmpdir() reads TEMP, then TMP (Node.js lib/os.js tmpdir), not TMPDIR.
  assert.equal(env["TEMP"], path.join(dir, "tmp"));
  assert.equal(env["TMP"], path.join(dir, "tmp"));
  // Windows: os.homedir() reads USERPROFILE, and the MCP stdio transport adds it from the parent environment
  // (@modelcontextprotocol/client dist/stdio.mjs getDefaultEnvironment). The child needs its own home because the
  // upstream copies its plugin files into <homedir>/.figma-console-mcp.
  assert.equal(env["USERPROFILE"], path.join(dir, "home"));
  assert.equal(env["FIGMA_WS_PORT"], "9461");
  assert.equal(env["FIGMA_WS_HOST"], "127.0.0.1");
  assert.equal(env["FIGMA_TOOLSETS"], "all");
  assert.equal(env["PATH"], "/bin");
  // The token of the environment is not passed by itself: the REST mode decides (;
  // rest-emulator.test.ts covers rest: { token } and the no-token emulator).
  assert.equal(env["FIGMA_ACCESS_TOKEN"], undefined);
  assert.equal(
    upstreamEnv({ env: { FIGMA_ACCESS_TOKEN: "t" }, port: 9461, stateDir: dir, rest: { token: "t" } })[
      "FIGMA_ACCESS_TOKEN"
    ],
    "t",
  );
  assert.equal(env["FIGMA_MCP_HTTP_PORT"], undefined);
  assert.equal(env["SECRET_X"], undefined);
  assert.equal(env["FIGMA_HTML_IMPORT_FILE_ROOTS"], "/example/html");
  assert.ok(fs.statSync(path.join(dir, "home")).isDirectory());
  assert.throws(() => upstreamEnv({ env: {}, port: 9223, stateDir: dir }), /overlaps/);
});

void test("findAdvertisedPort: the port file of our child pid only", () => {
  const dir = scratch("ports");
  fs.writeFileSync(path.join(dir, "figma-console-mcp-9223.json"), JSON.stringify({ pid: 111, port: 9223 }));
  fs.writeFileSync(path.join(dir, "figma-console-mcp-9462.json"), JSON.stringify({ pid: 222, port: 9462 }));
  fs.writeFileSync(path.join(dir, "figma-console-mcp-9463.json"), "{broken");
  assert.equal(findAdvertisedPort(dir, 222), 9462);
  assert.equal(findAdvertisedPort(dir, 333), undefined);
  assert.equal(findAdvertisedPort(path.join(dir, "missing"), 222), undefined);
});

void test("the installed upstream is the pinned 2.5.1 with the reviewed plugin files (sha256)", () => {
  assert.equal(upstreamVersion(), "2.5.1");
  const sha = (n: "code.js" | "ui.html" | "manifest.json") =>
    crypto.createHash("sha256").update(pluginFile(n)).digest("hex");
  assert.equal(sha("code.js"), "0dd28d0b98deb7edbd77ae3f7f688fb929d0d6ecd12ee16c4657e6bb10497fd2");
  assert.equal(sha("ui.html"), "b2bc7abc4a7a0688c24467123a98b44ca1235b65cedda79a3d0aee6f73bf08ee");
  assert.equal(sha("manifest.json"), "7322aa3374c495bb3f2276c418d045d63748a2d4f45cae69b790625dbcc88842");
});

void test("the figma-headless-cli client declares form elicitation, so the upstream asks before destructive steps", async () => {
  const { supportsForm } = (await import("figma-console-mcp/dist/core/confirm.js")) as {
    supportsForm: (c: unknown) => boolean;
  };
  assert.equal(supportsForm(UPSTREAM_CAPABILITIES), true);
  assert.equal(supportsForm({}), false, "without the declaration the upstream ran the steps at once");
});
