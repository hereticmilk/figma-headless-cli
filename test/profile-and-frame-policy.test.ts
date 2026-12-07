import "./isolate.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { CliFailure } from "../src/errors.ts";
import { errorEnvelope } from "../src/output.ts";
import { checkProfileInRoot, testRoot } from "../src/paths.ts";

// The error envelope redacts URL queries, including in its details.
test("error JSON has no URL query, also in details", () => {
  const env = errorEnvelope(
    "plugin.eval",
    new CliFailure("SCRIPT_ERROR", "failed at https://example.test/a?token=DEMO_123", {
      where: "https://example.test/b?token=DEMO_123",
      list: ["https://x.test/?k=DEMO_123"],
    }),
  );
  assert.doesNotMatch(JSON.stringify(env), /DEMO_123/);
});

// A link below the state root that points out of it puts the profile elsewhere: reject. (The state root itself
// is the choice of the user config; a link there is resolved first.)
test("profile check rejects a profile folder that is a link out of the state root", () => {
  const fakeRoot = path.join(testRoot(), `fake-root-${process.pid}`);
  fs.mkdirSync(fakeRoot, { recursive: true });
  const link = path.join(fakeRoot, "second");
  fs.symlinkSync(fileURLToPath(new URL("../node_modules", import.meta.url)), link);
  try {
    assert.throws(() => checkProfileInRoot(path.join(link, "profile"), fakeRoot), { code: "USAGE" });
    fs.unlinkSync(link);
    fs.mkdirSync(link);
    assert.equal(checkProfileInRoot(path.join(link, "profile"), fakeRoot), path.join(link, "profile"));
  } finally {
    fs.rmSync(fakeRoot, { recursive: true, force: true });
  }
});

// Request.frame() can throw (types.d.ts:22657); the host rule must still apply.
test("isMainFrame treats a request without a frame as main frame", async () => {
  const { isMainFrame } = await import("../src/browser.ts");
  assert.equal(
    isMainFrame({
      frame: () => {
        throw new Error("no frame");
      },
    }),
    true,
  );
  assert.equal(isMainFrame({ frame: () => ({ parentFrame: () => null }) }), true);
  assert.equal(isMainFrame({ frame: () => ({ parentFrame: () => ({}) }) }), false);
});
