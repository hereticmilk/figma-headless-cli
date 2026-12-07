// What: runs the unit tests (node --test) with an own tool home and journal for this run, so that no test writes the
// owner's state (a test wrote 6 lines to the owner's journal).
// Usage: node scripts/test-isolated.ts [--browser] [extra node --test args]   (npm test, npm run test:browser)
// Side effects: creates and deletes <os temp>/figma-headless-cli-test/run-<pid>/ (testRoot). Reads the owner's journal files (size
// and new lines only). Exit 1 if a test failed, or if a new line of the owner's journal carries this run id.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "../src/config.ts";
import { testRoot } from "../src/paths.ts";

const run = `run-${process.pid}-${Date.now()}`;
const home = path.join(testRoot(), run);
// The user's journal (from the user's config, read before the test environment is set).
const realJournal = config().journalDir;
/** Test config: fake keys and names (test/fixtures/config.json); the user's config never applies to a test. */
export const TEST_CONFIG = fileURLToPath(new URL("../test/fixtures/config.json", import.meta.url));
// Sizes of the owner's journal files before the run; after it, every file that grew or is new is read (a run that
// passes midnight UTC writes the next day's file).
const sizes0 = new Map<string, number>();
for (const f of fs.existsSync(realJournal) ? fs.readdirSync(realJournal) : [])
  if (f.endsWith(".jsonl")) sizes0.set(f, fs.statSync(path.join(realJournal, f)).size);
fs.mkdirSync(home, { recursive: true, mode: 0o700 });

const env = {
  ...process.env,
  FIGMA_HEADLESS_CLI_NO_DAEMON: "1",
  FIGMA_HEADLESS_CLI_CONFIG: TEST_CONFIG,
  FIGMA_HEADLESS_CLI_TEST_RUN: run,
  FIGMA_HEADLESS_CLI_HOME: home,
  FIGMA_HEADLESS_CLI_JOURNAL: path.join(home, "journal"),
  // No REST call to Figma from unit tests (the location proof would use the owner's token).
  FIGMA_ACCESS_TOKEN: "",
  // Use the default REST mode regardless of the user's FIGMA_HEADLESS_CLI_REST_MODE.
  // A test of another mode gives the mode explicitly.
  FIGMA_HEADLESS_CLI_REST_MODE: "auto",
  // Unattended publish off (empty is "not set"), whatever the user's environment has.
  FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH: "",
  // Explicit guard limits: the owner's environment must not change test results. Tests that
  // check the defaults delete these.
  FIGMA_HEADLESS_CLI_NAV_MIN_MS: "0",
  FIGMA_HEADLESS_CLI_NAV_MAX_10MIN: "1000",
  FIGMA_HEADLESS_CLI_NAV_GLOBAL_MIN_MS: "0",
  FIGMA_HEADLESS_CLI_NAV_GLOBAL_MAX_10MIN: "1000",
  FIGMA_HEADLESS_CLI_BLOCK_COOLDOWN_MIN: "60",
  // The browser of the Chrome tests and the egress proxy must not follow the owner's environment.
  FIGMA_HEADLESS_CLI_CHANNEL: "chrome",
  FIGMA_HEADLESS_CLI_EGRESS_PROXY: "1",
};
const r = spawnSync(
  process.execPath,
  // Default: the unit tests (test/*.test.ts). `--browser`: the browser tests (test/browser/*.test.ts, need Chrome).
  [
    "--test",
    "--test-reporter=spec",
    ...process.argv.slice(2).filter((a) => a !== "--browser"),
    process.argv.includes("--browser") ? "test/browser/*.test.ts" : "test/*.test.ts",
  ],
  { stdio: "inherit", env },
);

let leaked = 0;
for (const f of fs.existsSync(realJournal) ? fs.readdirSync(realJournal) : []) {
  if (!f.endsWith(".jsonl")) continue;
  const file = path.join(realJournal, f);
  const from = sizes0.get(f) ?? 0;
  const size = fs.statSync(file).size;
  if (size <= from) continue;
  const fd = fs.openSync(file, "r");
  const buf = Buffer.alloc(size - from);
  fs.readSync(fd, buf, 0, buf.length, from);
  fs.closeSync(fd);
  leaked += buf
    .toString("utf8")
    .split("\n")
    .filter((l) => l.includes(run)).length;
}
fs.rmSync(home, { recursive: true, force: true });
if (leaked > 0) {
  console.error(`FAIL: ${leaked} line(s) of this test run reached the owner's journal ${realJournal}.`);
  process.exit(1);
}
console.log(`real journal check: 0 lines of test run ${run} in ${realJournal} (all files that changed during the run)`);
process.exit(r.status ?? 1);
