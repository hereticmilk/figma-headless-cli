// Test isolation first (own state, test config): also for a direct node --test run.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { format } from "prettier";
import { OP_META } from "../../src/optable.ts";
import { buildReference } from "../src/reference.ts";
import { gitIgnore } from "./gitcheck.ts";
import { testRoot } from "../../src/paths.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

void test("generation of docs/REFERENCE.md runs, and its output is the reference of the contract", async () => {
  // docs/REFERENCE.md is build output.
  const file = path.join(here, "..", "..", "docs", "REFERENCE.md");
  const r = spawnSync(process.execPath, [path.join(here, "..", "scripts", "gen-docs.ts")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const want = await format(buildReference(), { parser: "markdown", printWidth: 120 });
  assert.ok(fs.readFileSync(file, "utf8") === want, "gen-docs.ts output differs from buildReference()");
});

const reference = path.join(here, "..", "..", "docs", "REFERENCE.md");
void test(
  "git ignores docs/REFERENCE.md (build output; repo check)",
  { skip: gitIgnore(reference) === "no-repo" ? "no git work tree (source archive)" : false },
  () => {
    assert.equal(gitIgnore(reference), "ignored", "REFERENCE.md must be ignored");
  },
);

void test("gitIgnore: Git failures are errors in a work tree", (t) => {
  const checkout = fs.mkdtempSync(path.join(testRoot(), "git-metadata-"));
  t.after(() => fs.rmSync(checkout, { recursive: true, force: true }));
  fs.mkdirSync(path.join(checkout, ".git"));
  assert.throws(() => gitIgnore(path.join(checkout, "output"), { PATH: "/nonexistent" }, checkout), /git can not run/);

  if (gitIgnore(reference) === "no-repo") return;
  assert.throws(() => gitIgnore(reference, { GIT_DIR: path.join(here, "no-such-git-dir") }), /not a git repository/);
  // Dubious ownership; an allowed safe.directory of the owner's config is reset for this child only.
  const dubious = {
    GIT_TEST_ASSUME_DIFFERENT_OWNER: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "safe.directory",
    GIT_CONFIG_VALUE_0: "",
  };
  assert.throws(() => gitIgnore(reference, dubious), /dubious/);
  assert.throws(() => gitIgnore("/etc/hosts"), /check-ignore failed/);
});

void test("gitIgnore follows a linked package to its Git metadata", (t) => {
  const root = fs.mkdtempSync(path.join(testRoot(), "git-linked-package-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const checkout = path.join(root, "checkout");
  const pkg = path.join(checkout, "package");
  const linked = path.join(root, "linked");
  fs.mkdirSync(pkg, { recursive: true });
  fs.mkdirSync(path.join(checkout, ".git"));
  fs.symlinkSync(pkg, linked, "junction");
  assert.throws(() => gitIgnore(path.join(linked, "output"), { PATH: "/nonexistent" }, linked), /git can not run/);
});

void test("gitIgnore: the archive result does not depend on the caller's locale", () => {
  const arch = path.join(testRoot(), `archive-l10n-${process.pid}`);
  fs.mkdirSync(arch, { recursive: true });
  fs.writeFileSync(path.join(arch, "package.json"), "{}");
  const lc = process.env["LC_ALL"];
  try {
    process.env["LC_ALL"] = "fr_FR.UTF-8";
    assert.equal(gitIgnore(path.join(arch, "x.md"), {}, arch), "no-repo");
  } finally {
    if (lc === undefined) delete process.env["LC_ALL"];
    else process.env["LC_ALL"] = lc;
    fs.rmSync(arch, { recursive: true, force: true });
  }
});

void test("gitIgnore: inherited GIT_* variables of the test process do not change the answer", () => {
  if (gitIgnore(reference) === "no-repo") return;
  const saved = { ...process.env };
  try {
    process.env["GIT_DIR"] = path.join(here, "no-such-git-dir");
    process.env["GIT_CONFIG_PARAMETERS"] = "'safe.directory'='*'";
    assert.equal(gitIgnore(reference), "ignored");
  } finally {
    for (const k of ["GIT_DIR", "GIT_CONFIG_PARAMETERS"])
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
  }
});

void test("gitIgnore: no-repo in a source archive (no git metadata), ignored in the repo", () => {
  const arch = path.join(testRoot(), `archive-${process.pid}`);
  fs.mkdirSync(path.join(arch, "docs"), { recursive: true });
  fs.writeFileSync(path.join(arch, "package.json"), "{}");
  try {
    assert.equal(gitIgnore(path.join(arch, "docs", "REFERENCE.md"), {}, arch), "no-repo");
    assert.equal(gitIgnore(path.join(arch, "docs", "REFERENCE.md"), { PATH: "/nonexistent" }, arch), "no-repo");
  } finally {
    fs.rmSync(arch, { recursive: true, force: true });
  }
  if (gitIgnore(reference) === "no-repo") return; // this run is in a source archive itself
  assert.equal(gitIgnore(reference), "ignored");
  assert.equal(gitIgnore(path.join(here, "docs.test.ts")), "not-ignored");
  // A file in a folder that does not exist yet (output before npm run gen) is still checked.
  assert.equal(gitIgnore(path.join(here, "..", "spec", "no-such-dir", "x.yaml")), "not-ignored");
});

void test("the reference lists every operation of the contract once (core + 160 bridge + 1 own)", () => {
  const ref = buildReference();
  assert.match(ref, /Operations: \d+ \(core \d+, bridge-compatible 160, figma-headless-cli own 5/);
  // The list includes each of the five UI gates once.
  for (const n of [
    "figma_get_variables",
    "variables.list",
    "figma_post_comment",
    "version.save",
    "branch.merge",
    "library.publish",
    "version.restore",
  ])
    assert.equal(ref.split(`\n## ${n}\n`).length, 2, n);
  // A disabled operation has no route: the reference does not list it.
  for (const o of OP_META.filter((x) => !x.implemented)) assert.equal(ref.split(`\n## ${o.id}\n`).length, 1, o.id);
});
