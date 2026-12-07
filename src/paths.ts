// Folders of figma-headless-cli. The state root is the "home" of the user config (src/config.ts; default
// ~/.figma-headless-cli). The profile folder holds the user's Figma session: it is a secret. Never print, copy or
// commit it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "./config.ts";
import { CliFailure } from "./errors.ts";

/** State root of the config (profiles, daemon file, guards, shots). */
export function stateRoot(): string {
  return config().home;
}

/**
 * Root of the folders of test runs: FIGMA_HEADLESS_CLI_TEST_ROOT, else <os temp>/figma-headless-cli-test. A merge
 * check sandbox can write the temp folders.
 */
export function testRoot(): string {
  return path.resolve(process.env["FIGMA_HEADLESS_CLI_TEST_ROOT"] ?? path.join(os.tmpdir(), "figma-headless-cli-test"));
}

function inside(p: string, root: string): boolean {
  const rel = path.relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * File of the global navigation guard: one for all profiles and all configs of this user (one IP).
 * It is in the default state root ~/.figma-headless-cli, whatever "home" the config gives. A test run keeps it in its
 * own tool home.
 */
export function globalGuardFile(): string {
  if (process.env["FIGMA_HEADLESS_CLI_TEST_RUN"] !== undefined) return path.join(toolHome(), "nav-guard-global.json");
  return path.join(process.env["HOME"] ?? os.homedir(), ".figma-headless-cli", "nav-guard-global.json");
}

/** Tool home: FIGMA_HEADLESS_CLI_HOME (a folder inside the state root, for a second profile), else the state root. */
export function toolHome(): string {
  const root = stateRoot();
  const raw = process.env["FIGMA_HEADLESS_CLI_HOME"];
  if (raw === undefined) return root;
  // The profile holds the user's session: the folder must be inside the state root. A test run
  // (FIGMA_HEADLESS_CLI_TEST_RUN) may use a folder under testRoot() (no session data there).
  const home = path.resolve(raw);
  if (process.env["FIGMA_HEADLESS_CLI_TEST_RUN"] !== undefined && home.startsWith(testRoot() + path.sep)) return home;
  if (!inside(home, root)) throw new CliFailure("USAGE", `FIGMA_HEADLESS_CLI_HOME must be a folder inside ${root}.`);
  return home;
}

/** Real path of p: the real path of its deepest existing ancestor plus the rest (symbolic links resolved). */
export function realPathLoose(p: string): string {
  let cur = path.resolve(p);
  const rest: string[] = [];
  while (!fs.existsSync(cur)) {
    rest.unshift(path.basename(cur));
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return path.join(fs.realpathSync(cur), ...rest);
}

/**
 * Returns p if its real path is inside the real path of root. A symbolic link below root that points elsewhere is
 * rejected.
 */
export function checkProfileInRoot(p: string, root: string): string {
  const r = realPathLoose(root);
  if (!realPathLoose(p).startsWith(r + path.sep)) {
    throw new CliFailure("USAGE", `The profile folder resolves to a place outside ${r} (symbolic link?).`);
  }
  return p;
}

/** Profile folder: <tool home>/profile, checked by checkProfileInRoot (inside the state root, or the test root). */
export function profileDir(): string {
  const home = toolHome();
  const root =
    process.env["FIGMA_HEADLESS_CLI_TEST_RUN"] !== undefined && inside(home, testRoot()) ? testRoot() : stateRoot();
  return checkProfileInRoot(path.join(home, "profile"), root);
}

export function shotsDir(): string {
  return path.join(toolHome(), "shots");
}

/**
 * A test run (FIGMA_HEADLESS_CLI_TEST_RUN, set by scripts/test-isolated.ts and test/isolate.ts) writes state only under
 * testRoot(): the user's state (profile, guards, gates, daemon file, journal, block pages) is never touched. Throws
 * INTERNAL for any other path.
 */
export function assertTestSandbox(target: string): void {
  if (process.env["FIGMA_HEADLESS_CLI_TEST_RUN"] === undefined) return;
  if (!inside(path.resolve(target), testRoot()))
    throw new CliFailure("INTERNAL", `A test run writes only under ${testRoot()}: ${target}.`);
}
