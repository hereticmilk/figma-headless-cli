// Runs the compat unit tests with an own tool home and journal in the temp folder (testRoot), so that no test writes
// the owner's state or the shared cache: the merge check sandbox can write only the worktree and the temp folders.
// Usage: node compat/scripts/test-isolated.ts   (npm run test:compat; npm test runs it after the core tests)
// Side effects: creates and deletes <os temp>/figma-headless-cli-test/compat-<pid>-<time>/.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { testRoot } from "../../src/paths.ts";

const run = `compat-${process.pid}-${Date.now()}`;
const home = path.join(testRoot(), run);
fs.mkdirSync(home, { recursive: true, mode: 0o700 });
const env = {
  ...process.env,
  FIGMA_HEADLESS_CLI_NO_DAEMON: "1",
  FIGMA_HEADLESS_CLI_CONFIG: fileURLToPath(new URL("../../test/fixtures/config.json", import.meta.url)),
  FIGMA_HEADLESS_CLI_TEST_RUN: run,
  FIGMA_HEADLESS_CLI_HOME: home,
  FIGMA_HEADLESS_CLI_JOURNAL: path.join(home, "journal"),
  // Use no REST token and the default REST mode so the user's environment does not change test results.
  FIGMA_ACCESS_TOKEN: "",
  FIGMA_HEADLESS_CLI_REST_MODE: "auto",
  // Unattended publish off (empty is "not set"), whatever the user's environment has.
  FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH: "",
};
const r = spawnSync(process.execPath, ["--test", "--test-reporter=spec", "compat/test/**/*.test.ts"], {
  stdio: "inherit",
  env,
});
fs.rmSync(home, { recursive: true, force: true });
process.exit(r.status ?? 1);
