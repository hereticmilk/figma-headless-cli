import "./isolate.ts";
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { main } from "../src/cli.ts";
import { assertClickAllowed } from "../src/guards.ts";
import { stateRoot, toolHome } from "../src/paths.ts";
import { frameAllowed, navigationAllowed } from "../src/browser.ts";

// a click that sends a message to people or changes the file must be rejected.
for (const name of [
  "Request review",
  "Approve",
  "Send",
  "Submit",
  "Create branch…",
  "Add to sidebar",
  "Rename branch",
  "Save",
  "Move to project",
  "Remove",
]) {
  test(`click guard rejects "${name}"`, () => {
    assert.throws(() => assertClickAllowed(name), { code: "CLICK_REJECTED" });
  });
}

// a second tool home (with a profile) must be inside the state root of the config.
test("FIGMA_HEADLESS_CLI_HOME outside the state root is rejected", () => {
  const old = process.env["FIGMA_HEADLESS_CLI_HOME"];
  try {
    process.env["FIGMA_HEADLESS_CLI_HOME"] = path.join(process.cwd(), "local-state");
    assert.throws(() => toolHome(), { code: "USAGE" });
    process.env["FIGMA_HEADLESS_CLI_HOME"] = path.join(stateRoot(), "..", "..", "x");
    assert.throws(() => toolHome(), { code: "USAGE" });
    process.env["FIGMA_HEADLESS_CLI_HOME"] = path.join(stateRoot(), "test-home");
    assert.equal(toolHome(), path.join(stateRoot(), "test-home"));
  } finally {
    if (old === undefined) delete process.env["FIGMA_HEADLESS_CLI_HOME"];
    else process.env["FIGMA_HEADLESS_CLI_HOME"] = old;
  }
});

// top-level navigations and eval frames only on https://www.figma.com.
test("navigation and frame predicates", () => {
  assert.equal(navigationAllowed("https://www.figma.com/design/abcdefghij/x"), true);
  assert.equal(navigationAllowed("https://evil.example/"), false);
  assert.equal(navigationAllowed("https://accounts.google.com/o/oauth2"), false);
  assert.equal(navigationAllowed("http://www.figma.com/"), false);
  assert.equal(navigationAllowed("about:blank"), true);
  assert.equal(frameAllowed("https://www.figma.com/plugin-iframe"), true);
  assert.equal(frameAllowed("https://ads.example/x"), false);
  assert.equal(frameAllowed("about:blank"), false);
  assert.equal(frameAllowed("data:text/html,x"), false);
});

// a usage error must not echo the URL (it can hold a secret in the query).
test("usage error does not echo the URL", async () => {
  const env = await main([
    "screenshot",
    "https://www.figma.com/design/abcdefghij/x?token=SYNTHETIC_SECRET",
    "--timeout",
    "x",
  ]);
  assert.equal(env.ok, false);
  assert.doesNotMatch(JSON.stringify(env), /SYNTHETIC_SECRET/);
  assert.equal(env.command, "screenshot");
  const unknown = await main(["https://www.figma.com/design/abcdefghij/x?token=SYNTHETIC_SECRET"]);
  assert.doesNotMatch(JSON.stringify(unknown), /SYNTHETIC_SECRET/);
});
