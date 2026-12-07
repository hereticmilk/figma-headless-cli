// Git ignore check for the build output tests. A source archive has no .git: there the ignore rule is
// not a property of the files, so the tests skip only that check and keep the check of the generated content.
// Check for Git metadata first. When a parent repository exists, Git must track the package.json of this package.
// Usage: import { gitIgnore } from "./gitcheck.ts"; gitIgnore(file[, extraEnv, pkg]) -> "ignored" | "not-ignored" | "no-repo".
// Side effects: none (runs git read-only).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** True when `dir` or a folder above it holds a .git entry (a work tree or a worktree link). */
function hasGitMeta(dir: string): boolean {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, ".git"))) return true;
    if (path.dirname(d) === d) return false;
  }
}

/**
 * The environment of the git child: the inherited GIT_* variables (GIT_DIR, GIT_WORK_TREE, GIT_CONFIG_PARAMETERS, ...)
 * are removed, so git finds the repo of the package folder itself. The explicit environment adds overrides.
 */
function gitEnv(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) e[k] = v;
  // LC_ALL=C: the messages that the check reads are the English ones.
  return { ...e, LC_ALL: "C", LANGUAGE: "C", ...extra };
}

export function gitIgnore(
  file: string,
  extra: NodeJS.ProcessEnv = {},
  pkg: string = PKG,
): "ignored" | "not-ignored" | "no-repo" {
  const env = gitEnv(extra);
  const plain = env["GIT_DIR"] === undefined && env["GIT_WORK_TREE"] === undefined;
  if (plain && fs.statSync(pkg, { throwIfNoEntry: false })?.isDirectory()) {
    const canonical = fs.realpathSync.native(pkg);
    if (fs.statSync(canonical, { throwIfNoEntry: false })?.isDirectory() && !hasGitMeta(canonical)) return "no-repo";
  }
  const tracked = spawnSync("git", ["ls-files", "--error-unmatch", "package.json"], {
    cwd: pkg,
    env,
    encoding: "utf8",
  });
  // A git that cannot run, cannot read the repository, or has a wrong GIT_DIR is an error of the check.
  if (tracked.error !== undefined) throw new Error(`git can not run: ${tracked.error.message}`);
  if (tracked.status === 1) return "no-repo"; // package.json not tracked: an archive inside another repo
  if (tracked.status !== 0)
    throw new Error(`git ls-files failed (${String(tracked.status)}): ${tracked.stderr.trim()}`);
  const ig = spawnSync("git", ["check-ignore", "-q", path.relative(pkg, file)], { cwd: pkg, env, encoding: "utf8" });
  if (ig.error !== undefined) throw new Error(`git can not run: ${ig.error.message}`);
  if (ig.status === 0) return "ignored";
  if (ig.status === 1) return "not-ignored";
  throw new Error(`git check-ignore failed (${String(ig.status)}): ${ig.stderr.trim()}`);
}
