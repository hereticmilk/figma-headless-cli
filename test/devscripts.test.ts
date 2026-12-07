// Tests of the dev scripts of scripts/. Fake commands only: no Homebrew, no network.
import "./isolate.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { testRoot } from "../src/paths.ts";
import { cleanup, preflight, prefixLock, type Run } from "../scripts/test-brew.ts";

/** A fake brew: install makes the keg and fails as a link conflict; untap refuses while the keg exists. */
function fakeBrew(state: { keg: boolean; installedElsewhere?: string }): { run: Run; log: string[] } {
  const log: string[] = [];
  const run: Run = (_cmd, args) => {
    log.push(args.join(" "));
    const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
    const fail = (stderr = "") => ({ status: 1, stdout: "", stderr });
    if (args[0] === "list") {
      if (args[2] === "figma-headless-cli")
        return state.installedElsewhere !== undefined ? ok(state.installedElsewhere) : fail();
      return state.keg ? ok("figma-headless-cli 0.1.0") : fail();
    }
    if (args[0] === "uninstall") {
      state.keg = false;
      return ok();
    }
    if (args[0] === "untap") return state.keg ? fail("Refusing to untap: it contains installed formulae") : ok();
    return ok();
  };
  return { run, log };
}

// Brew install made the keg and then failed on a link conflict (exit 1). The cleanup ran
// `brew uninstall` only after exit 0, so the keg stayed and `brew untap` refused.
test("test:brew removes a keg that a failed install left, then the tap", () => {
  const state = { keg: true };
  const { run, log } = fakeBrew(state);
  const checks: [string, boolean][] = [];
  cleanup(run, "fhctest/run1", true, (name, ok) => checks.push([name, ok]));
  assert.equal(state.keg, false);
  assert.deepEqual(checks, [
    ["brew uninstall exit 0", true],
    ["brew untap exit 0", true],
  ]);
  assert.deepEqual(log, [
    "list --versions fhctest/run1/figma-headless-cli",
    "uninstall fhctest/run1/figma-headless-cli",
    "untap fhctest/run1",
  ]);

  // No keg: only the untap. No tap: nothing.
  const none = fakeBrew({ keg: false });
  cleanup(none.run, "fhctest/run2", true, () => undefined);
  assert.deepEqual(none.log, ["list --versions fhctest/run2/figma-headless-cli", "untap fhctest/run2"]);
  const untapped = fakeBrew({ keg: false });
  cleanup(untapped.run, "fhctest/run3", false, () => undefined);
  assert.deepEqual(untapped.log, []);
});

test("test:brew does not start when a command of the package or an install is in the way", () => {
  const prefix = fs.mkdtempSync(path.join(testRoot(), "brew-prefix-"));
  try {
    fs.mkdirSync(path.join(prefix, "bin"));
    const bins = ["figma-headless-cli", "figma-headless-cli-mcp"];
    assert.deepEqual(preflight(fakeBrew({ keg: false }).run, prefix, bins), []);
    // A global npm install in the Homebrew prefix: a link (also a broken one) is in the way.
    fs.symlinkSync(path.join(prefix, "missing"), path.join(prefix, "bin", "figma-headless-cli-mcp"));
    assert.deepEqual(preflight(fakeBrew({ keg: false }).run, prefix, bins), [
      `${path.join(prefix, "bin", "figma-headless-cli-mcp")} exists (brew link would conflict)`,
    ]);
    // An install of another tap: the cleanup would remove it.
    fs.rmSync(path.join(prefix, "bin", "figma-headless-cli-mcp"));
    assert.deepEqual(
      preflight(fakeBrew({ keg: false, installedElsewhere: "figma-headless-cli 0.0.9" }).run, prefix, bins),
      ["Homebrew has figma-headless-cli 0.0.9 installed"],
    );
  } finally {
    fs.rmSync(prefix, { recursive: true, force: true });
  }
});

// Two runs on one Homebrew prefix shared the keg
// path, and `uninstall --force` skipped the formula lock of Homebrew.
test("one test:brew run per Homebrew prefix; an existing lock is never taken over", () => {
  const a = fs.mkdtempSync(path.join(testRoot(), "brew-prefix-a-"));
  const b = fs.mkdtempSync(path.join(testRoot(), "brew-prefix-b-"));
  try {
    const first = prefixLock(a);
    assert.ok("release" in first);
    const second = prefixLock(a);
    assert.ok("heldBy" in second);
    assert.match(second.heldBy, new RegExp(`^${process.pid} [0-9a-f]{16}$`));
    assert.equal(second.path, path.join(a, "var", "figma-headless-cli-test-brew.lock"));
    assert.ok("release" in prefixLock(b), "another prefix has its own lock");
    // A lock of a dead run stays until a person removes it (a take-over would race with another taker).
    first.release();
    fs.writeFileSync(path.join(a, "var", "figma-headless-cli-test-brew.lock"), "2147483646 dead");
    assert.ok("heldBy" in prefixLock(a));
    // The release of a run removes only its own lock.
    first.release();
    assert.ok(fs.existsSync(path.join(a, "var", "figma-headless-cli-test-brew.lock")));
    fs.rmSync(path.join(a, "var", "figma-headless-cli-test-brew.lock"));
    const third = prefixLock(a);
    assert.ok("release" in third);
    third.release();
    assert.deepEqual(fs.readdirSync(path.join(a, "var")), []);
  } finally {
    fs.rmSync(a, { recursive: true, force: true });
    fs.rmSync(b, { recursive: true, force: true });
  }
});
