// What: installs Formula/figma-headless-cli.rb with Homebrew from the npm pack tarball of this tree, runs the commands
// of the formula test block, and removes the install again. It never upgrades or installs the system node:
//   - `brew install` would upgrade an outdated node dependency (seen 2026-12-06: 26.7.0 -> 26.13.1), so it runs with
//     --ignore-dependencies after a check that the Homebrew node is installed and satisfies engines.node;
//   - --ignore-dependencies also drops node from the build PATH, so the TEST COPY of the formula adds the opt bin of
//     the installed node to PATH (the only change against the formula in the repo; the copy is printed);
//   - `brew test` wants to upgrade its test dependencies, so the commands of the test block run here instead;
//   - `brew uninstall` runs with HOMEBREW_NO_AUTOREMOVE=1 (else it removes unrelated leftover dependencies);
//   - before the tap it stops when figma-headless-cli is already installed by Homebrew or when a command of the package
//     is already in <brew prefix>/bin (for example a global npm install): `brew link` would conflict and leave a keg;
//   - the cleanup asks Homebrew whether the formula of the test tap is installed, whatever the exit code of
//     `brew install` was (a link conflict gives exit 1 after the keg is made).
// Usage: node scripts/test-brew.ts   (npm run test:brew). Exit 0: all ok; 1: a check failed; 2: skipped (no Homebrew
// node that satisfies engines.node).
// Needs: Homebrew 7 (a formula must be in a tap), the Homebrew node.
// Side effects: a temporary tap fhctest/run<pid><random> in the Homebrew repository (removed at the end), the install of
// figma-headless-cli in the Homebrew prefix (removed at the end), <os temp>/figma-headless-cli-brew-<random>/ (deleted),
// the lock file <brew prefix>/var/figma-headless-cli-test-brew.lock (one run per Homebrew prefix; deleted at exit).
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FORMULA, setFormula, sha256File } from "./formula.ts";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const NAME = "figma-headless-cli";

export type Run = (cmd: string, args: string[]) => { status: number | null; stdout: string; stderr: string };
export type Check = (name: string, ok: boolean, detail?: string) => void;

/**
 * The reasons not to start: an installed figma-headless-cli of any tap (the cleanup would remove it), or a command of
 * the package in <prefix>/bin (brew link would conflict). Empty: nothing in the way.
 */
export function preflight(run: Run, prefix: string, bins: string[]): string[] {
  const why: string[] = [];
  const listed = run("brew", ["list", "--versions", NAME]);
  if (listed.status === 0 && listed.stdout.trim() !== "") why.push(`Homebrew has ${listed.stdout.trim()} installed`);
  for (const b of bins) {
    const p = path.join(prefix, "bin", b);
    let exists = true;
    try {
      fs.lstatSync(p);
    } catch {
      exists = false;
    }
    if (exists) why.push(`${p} exists (brew link would conflict)`);
  }
  return why;
}

/**
 * Removes the install of the test tap and the tap. Whether the formula is installed comes from Homebrew, not from the
 * exit code of `brew install`: a link conflict gives exit 1 after the keg is made.
 */
export function cleanup(run: Run, tap: string, tapped: boolean, check: Check): void {
  if (!tapped) return;
  const listed = run("brew", ["list", "--versions", `${tap}/${NAME}`]);
  if (listed.status === 0 && listed.stdout.trim() !== "") {
    // No --force: Homebrew then takes the formula lock.
    const un = run("brew", ["uninstall", `${tap}/${NAME}`]);
    check("brew uninstall exit 0", un.status === 0, un.stderr.slice(-2000));
  }
  const ut = run("brew", ["untap", tap]);
  check("brew untap exit 0", ut.status === 0, ut.stderr.slice(-2000));
}

/**
 * One run per Homebrew prefix (two runs share the keg path of the same version). The lock
 * is the file <prefix>/var/figma-headless-cli-test-brew.lock, made atomically with link(2) from a file that holds a
 * unique token: one fixed path per prefix, whatever TMPDIR is. A lock that exists is never taken over (no race between
 * two takers): the result names its holder; remove a lock of a dead run by hand. The release removes the lock only when
 * it still holds this run's token.
 */
export function prefixLock(prefix: string): { release: () => void } | { heldBy: string; path: string } {
  const dir = path.join(prefix, "var");
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, "figma-headless-cli-test-brew.lock");
  const token = `${process.pid} ${crypto.randomBytes(8).toString("hex")}`;
  const tmp = `${lock}.${crypto.randomBytes(8).toString("hex")}`;
  fs.writeFileSync(tmp, token, { flag: "wx" });
  try {
    fs.linkSync(tmp, lock);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    let heldBy = "unknown";
    try {
      heldBy = fs.readFileSync(lock, "utf8");
    } catch {
      // removed in the meantime: still report it as held; the next run can take it
    }
    return { heldBy, path: lock };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return {
    release: () => {
      try {
        if (fs.readFileSync(lock, "utf8") === token) fs.rmSync(lock);
      } catch {
        // already removed
      }
    },
  };
}

if (import.meta.main) {
  // A new tap for each run (a fixed tap name could overwrite a formula of an existing tap).
  const TAP = `fhctest/run${process.pid}${crypto.randomBytes(3).toString("hex")}`;
  const env = {
    ...process.env,
    HOMEBREW_NO_AUTO_UPDATE: "1",
    HOMEBREW_NO_INSTALL_UPGRADE: "1",
    HOMEBREW_NO_INSTALL_CLEANUP: "1",
    HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK: "1",
    HOMEBREW_NO_AUTOREMOVE: "1",
    HOMEBREW_NO_ANALYTICS: "1",
    HOMEBREW_NO_ENV_HINTS: "1",
  };
  let failed = 0;
  function check(name: string, ok: boolean, detail = ""): void {
    console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : `: ${detail}`}`);
    if (!ok) failed++;
  }
  function run(cmd: string, args: string[], extra: NodeJS.ProcessEnv = {}): SpawnSyncReturns<string> {
    return spawnSync(cmd, args, { cwd: root, env: { ...env, ...extra }, encoding: "utf8", timeout: 600_000 });
  }
  const nodeVersion = (): string => run("brew", ["list", "--versions", "node"]).stdout.trim();

  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
    name: string;
    version: string;
    engines: { node: string };
  };
  const before = nodeVersion();
  const need = Number(/>=\s*(\d+)/.exec(pkg.engines.node)?.[1] ?? "0");
  const have = Number(/^node (\d+)\./.exec(before)?.[1] ?? "0");
  if (before === "" || have < need) {
    console.log(
      `SKIP: Homebrew node "${before || "not installed"}" does not satisfy engines.node ${pkg.engines.node}.`,
    );
    process.exit(2);
  }
  const pkgBins = Object.keys(
    (JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { bin: Record<string, string> }).bin,
  );
  const brewPrefix = run("brew", ["--prefix"]).stdout.trim();
  const lock = prefixLock(brewPrefix);
  if (!("release" in lock)) {
    console.log(
      `FAIL: nothing written. Another test:brew run holds ${lock.path} (pid and token: ${lock.heldBy}). Remove the file only when that process is dead and no brew process runs (a stopped run can leave a brew install that still runs).`,
    );
    process.exit(1);
  }
  process.on("exit", lock.release);
  const blocked = preflight(run, brewPrefix, pkgBins);
  if (blocked.length > 0) {
    console.log(`FAIL: nothing written. Remove these first: ${blocked.join("; ")}.`);
    process.exit(1);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "figma-headless-cli-brew-"));
  let tapped = false;
  try {
    const build = run(process.execPath, [path.join(root, "scripts", "build.ts")]);
    check("build exit 0", build.status === 0, build.stderr.slice(-2000));
    const pack = run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", tmp], {
      npm_config_cache: path.join(tmp, "npm-cache"),
    });
    check("npm pack exit 0", pack.status === 0, pack.stderr.slice(-2000));
    const info = (JSON.parse(pack.stdout.slice(pack.stdout.indexOf("["))) as { filename: string }[])[0];
    if (info === undefined) throw new Error("npm pack gave no JSON");
    const tarball = path.join(tmp, info.filename);
    let copy = setFormula(fs.readFileSync(FORMULA, "utf8"), `file://${tarball}`, sha256File(tarball));
    copy = copy.replace(
      "  def install\n",
      '  def install\n    # TEST COPY ONLY (scripts/test-brew.ts): --ignore-dependencies drops node from PATH.\n    ENV.prepend_path "PATH", Formula["node"].opt_bin\n',
    );
    console.log(`test copy of the formula:\n${copy}`);
    const repo = run("brew", ["--repository", TAP]).stdout.trim();
    if (repo === "" || fs.existsSync(repo))
      throw new Error(`the tap folder ${repo} exists or is unknown: nothing written`);
    const tapNew = run("brew", ["tap-new", "--no-git", TAP]);
    check("brew tap-new exit 0", tapNew.status === 0, tapNew.stderr.slice(-2000));
    if (tapNew.status !== 0) throw new Error("brew tap-new failed: nothing written");
    tapped = true;
    fs.mkdirSync(path.join(repo, "Formula"), { recursive: true });
    fs.writeFileSync(path.join(repo, "Formula", "figma-headless-cli.rb"), copy);
    const inst = run("brew", ["install", "--ignore-dependencies", `${TAP}/figma-headless-cli`]);
    check("brew install exit 0", inst.status === 0, (inst.stdout + inst.stderr).slice(-3000));
    const prefix = run("brew", ["--prefix"]).stdout.trim();
    const bin = path.join(prefix, "bin", "figma-headless-cli");
    // The commands of the formula test block.
    const help = run(bin, ["help"]);
    check("installed help lists auth.status", help.status === 0 && help.stdout.includes("auth.status"), help.stderr);
    const home = fs.mkdtempSync(path.join(tmp, "home-"));
    const st = run(bin, ["auth", "status"], { HOME: home, FIGMA_HEADLESS_CLI_NO_DAEMON: "1" });
    check(
      "installed auth status: exit 1 and DAEMON_UNAVAILABLE",
      st.status === 1 && st.stdout.includes("DAEMON_UNAVAILABLE"),
      `exit ${String(st.status)} ${st.stdout.slice(0, 500)}`,
    );
  } finally {
    cleanup(run, TAP, tapped, check);
    check("Homebrew node not changed", nodeVersion() === before, `${before} -> ${nodeVersion()}`);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  process.exitCode = failed > 0 ? 1 : 0;
}
