// Test isolation first (own state, test config): also for a direct node --test run.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { toolHome } from "../../src/paths.ts";
import { codeConnectCliHash } from "../src/ops.ts";

void test("the CLI hash looks in the sub-project first (as the upstream does)", async () => {
  const repo = path.join(toolHome(), "compat-test", `nested-code-connect-${process.pid}`);
  const sub = path.join(repo, "packages", "ui");
  const pkg = path.join(sub, "node_modules", "@figma", "code-connect");
  // The package shape that the upstream runs (dist/cli.js).
  fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "dist", "cli.js"), "console.log(1)");
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@figma/code-connect", version: "2.1.1" }));
  const h1 = await codeConnectCliHash(repo, "packages/ui");
  assert.notEqual(h1, "none");
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@figma/code-connect", version: "2.1.2" }));
  assert.notEqual(await codeConnectCliHash(repo, "packages/ui"), h1);
});

void test("the CLI hash follows a linked project like the upstream", async () => {
  fs.mkdirSync(path.join(toolHome(), "compat-test"), { recursive: true });
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(toolHome(), "compat-test", "code-connect-link-")));
  const real = path.join(repo, "packages", "frontend", "ui");
  fs.mkdirSync(real, { recursive: true });
  fs.mkdirSync(path.join(repo, "apps"), { recursive: true });
  fs.symlinkSync(real, path.join(repo, "apps", "ui"));
  const pkg = path.join(repo, "packages", "frontend", "node_modules", "@figma", "code-connect");
  fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@figma/code-connect", version: "2.1.1" }));
  fs.writeFileSync(path.join(pkg, "dist", "cli.js"), "console.log(1)");
  const h1 = await codeConnectCliHash(repo, "apps/ui");
  assert.notEqual(h1, "none");
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@figma/code-connect", version: "2.1.2" }));
  assert.notEqual(await codeConnectCliHash(repo, "apps/ui"), h1);
  // The file that the upstream runs (dist/cli.js) is bound too.
  const h2 = await codeConnectCliHash(repo, "apps/ui");
  fs.writeFileSync(path.join(pkg, "dist", "cli.js"), "console.log(2)");
  assert.notEqual(await codeConnectCliHash(repo, "apps/ui"), h2);
  fs.rmSync(repo, { recursive: true, force: true });
});

// on a volume without case sensitivity tokens.css and Tokens.css are one
// file; two exports to them must run one after the other.
void test("a package without dist/cli.js is skipped like the upstream", async () => {
  // after a broken install, ui/node_modules/@figma/code-connect has a package.json
  // and no dist/cli.js; the upstream runs the CLI of the parent folder, so the hash must follow that CLI.
  fs.mkdirSync(path.join(toolHome(), "compat-test"), { recursive: true });
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(toolHome(), "compat-test", "code-connect-broken-")));
  const broken = path.join(repo, "ui", "node_modules", "@figma", "code-connect");
  fs.mkdirSync(broken, { recursive: true });
  fs.writeFileSync(
    path.join(broken, "package.json"),
    JSON.stringify({ name: "@figma/code-connect", version: "2.1.1" }),
  );
  const pkg = path.join(repo, "node_modules", "@figma", "code-connect");
  fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "dist", "cli.js"), "console.log(1)");
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@figma/code-connect", version: "2.1.2" }));
  const h1 = await codeConnectCliHash(repo, "ui");
  assert.match(h1, /^[0-9a-f]{64}$/);
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@figma/code-connect", version: "2.1.3" }));
  assert.notEqual(await codeConnectCliHash(repo, "ui"), h1);
  fs.rmSync(repo, { recursive: true, force: true });
});

void test("the CLI lookup uses the HOME of the upstream child; a lookup error refuses", async () => {
  const { upstreamEnv, upstreamStateDir } = await import("../src/upstream.ts");
  const { codeConnectHome, assertCliHashUsable } = await import("../src/ops.ts");
  const env = upstreamEnv({ env: {}, port: 9301, stateDir: upstreamStateDir() });
  assert.equal(codeConnectHome(), env["HOME"]);
  assert.throws(() => assertCliHashUsable("figma_preview_code_connect", "error:CC_ROOT_TOO_BROAD"), {
    code: "USAGE",
  });
  assertCliHashUsable("figma_preview_code_connect", "none");
  assertCliHashUsable("figma_preview_code_connect", "a".repeat(64));
});
