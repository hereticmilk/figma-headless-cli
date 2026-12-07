// Test isolation for every test file, also for a direct `node --test test/<file>.test.ts` run:
// if scripts/test-isolated.ts did not set a test run, set one here before any source module reads the environment.
// Own tool home and journal under <os temp>/figma-headless-cli-test/direct-<pid> (testRoot) (deleted at exit), no daemon, no REST token.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The test config (fake keys) before any source module reads the config.
if (process.env["FIGMA_HEADLESS_CLI_TEST_RUN"] === undefined) {
  process.env["FIGMA_HEADLESS_CLI_CONFIG"] = fileURLToPath(new URL("fixtures/config.json", import.meta.url));
  // The REST mode of the tests, before any source module reads the config.
  process.env["FIGMA_HEADLESS_CLI_REST_MODE"] = "auto";
  // Unattended publish of the tests: off (empty is "not set"), whatever the user's environment has.
  process.env["FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH"] = "";
}
const { testRoot } = await import("../src/paths.ts");

if (process.env["FIGMA_HEADLESS_CLI_TEST_RUN"] === undefined) {
  const run = `direct-${process.pid}`;
  const home = path.join(testRoot(), run);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  process.env["FIGMA_HEADLESS_CLI_TEST_RUN"] = run;
  process.env["FIGMA_HEADLESS_CLI_HOME"] = home;
  process.env["FIGMA_HEADLESS_CLI_JOURNAL"] = path.join(home, "journal");
  process.env["FIGMA_HEADLESS_CLI_NO_DAEMON"] = "1";
  process.env["FIGMA_ACCESS_TOKEN"] = "";
  process.env["FIGMA_HEADLESS_CLI_REST_MODE"] = "auto";
  process.env["FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH"] = "";
  process.env["FIGMA_HEADLESS_CLI_NAV_MIN_MS"] = "0";
  process.env["FIGMA_HEADLESS_CLI_NAV_MAX_10MIN"] = "1000";
  process.env["FIGMA_HEADLESS_CLI_NAV_GLOBAL_MIN_MS"] = "0";
  process.env["FIGMA_HEADLESS_CLI_NAV_GLOBAL_MAX_10MIN"] = "1000";
  process.env["FIGMA_HEADLESS_CLI_BLOCK_COOLDOWN_MIN"] = "60";
  process.env["FIGMA_HEADLESS_CLI_CHANNEL"] = "chrome";
  process.env["FIGMA_HEADLESS_CLI_EGRESS_PROXY"] = "1";
  process.on("exit", () => fs.rmSync(home, { recursive: true, force: true }));
}

// Navigation tests use fake keys: a fake main-key resolver (only read in a test run; src/browser.ts mainKeyResolver)
// says "a main file". The real fail-closed path is tested with explicit resolvers in test/held-read-lifecycle.test.ts.
(globalThis as { __figmaCliMainKey?: (key: string) => Promise<string> }).__figmaCliMainKey = (key) =>
  Promise.resolve(key);
