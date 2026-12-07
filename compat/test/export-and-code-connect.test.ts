// Test isolation first (own state, test config): also for a direct node --test run.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { toolHome } from "../../src/paths.ts";
import { assertOutputPaths, codeConnectCliHash } from "../src/ops.ts";

void test("figma_export_tokens needs an explicit format and refuses configPath", () => {
  const out = path.join(toolHome(), "compat-test", `token-output-${process.pid}`, "t.css");
  assert.throws(() => assertOutputPaths("figma_export_tokens", { outputPath: out }, toolHome()), /format/);
  assert.throws(
    () =>
      assertOutputPaths(
        "figma_export_tokens",
        { outputPath: out, format: "css-vars", configPath: "/x/tokens.config.json" },
        toolHome(),
      ),
    /configPath/,
  );
  assertOutputPaths("figma_export_tokens", { outputPath: out, format: "css-vars" }, toolHome());
});

void test("the Code Connect plan binds the installed CLI (hash of package.json and bin); a change gives another hash", async () => {
  const repo = path.join(toolHome(), "compat-test", `code-connect-project-${process.pid}`);
  const pkg = path.join(repo, "node_modules", "@figma", "code-connect");
  // The package shape that the upstream runs (cli-locate.js: package.json name and semver version, dist/cli.js; final
  // the hash uses the lookup of the upstream). The bin is the file it runs.
  fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
  fs.writeFileSync(
    path.join(pkg, "package.json"),
    JSON.stringify({ name: "@figma/code-connect", version: "1.0.0", bin: { figma: "dist/cli.js" } }),
  );
  fs.writeFileSync(path.join(pkg, "dist", "cli.js"), "console.log(1)");
  const h1 = await codeConnectCliHash(repo);
  // Same size and time as before (the cliId of the upstream would not change): the bytes alone change the hash.
  const st = fs.statSync(path.join(pkg, "dist", "cli.js"));
  fs.writeFileSync(path.join(pkg, "dist", "cli.js"), "console.log(2)");
  fs.utimesSync(path.join(pkg, "dist", "cli.js"), st.atime, st.mtime);
  const h2 = await codeConnectCliHash(repo);
  assert.notEqual(h1, h2);
  assert.match(h1, /^[0-9a-f]{64}$/);
  assert.equal(await codeConnectCliHash(path.join(repo, "missing-subdir-without-cli", "..", "..")), "none");
});
