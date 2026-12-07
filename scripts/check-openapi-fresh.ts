// Checks that spec/openapi.yaml is the current emit of spec/main.tsp (no warnings, same bytes).
// Usage: node scripts/check-openapi-fresh.ts (npm run spec:check; npm test runs it first).
// Side effects: writes a fresh emit to a new folder <os temp>/figma-headless-cli-test/tsp-check-XXXXXX/ (testRoot; git-ignored .cache) and deletes it
//   at the end (one folder per run: parallel runs in other worktrees do not mix). Exit 1 on a difference or a warning.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { testRoot } from "../src/paths.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// In the test folder of the cache, not in the owner's tool home.
const testHome = testRoot();
fs.mkdirSync(testHome, { recursive: true });
const out = fs.mkdtempSync(path.join(testHome, "tsp-check-"));
let code = 0;
try {
  const log = execFileSync(
    path.join(root, "node_modules/.bin/tsp"),
    ["compile", "spec", "--warn-as-error", "--option", `@typespec/openapi3.emitter-output-dir=${out}`],
    { cwd: root, encoding: "utf8" },
  );
  const fresh = fs.readFileSync(path.join(out, "openapi.yaml"), "utf8");
  const committed = fs.readFileSync(path.join(root, "spec/openapi.yaml"), "utf8");
  if (/warning/i.test(log)) {
    console.error(log);
    code = 1;
  } else if (fresh !== committed) {
    console.error("spec/openapi.yaml is not the current emit of spec/main.tsp. Run: npm run spec");
    code = 1;
  } else {
    console.log("spec/openapi.yaml is current (TypeSpec compile: 0 warnings).");
  }
} finally {
  fs.rmSync(out, { recursive: true, force: true });
}
process.exit(code);
