import "./isolate.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { main, parseCli } from "../src/cli.ts";
import { exitCode } from "../src/output.ts";
import { testRoot } from "../src/paths.ts";

const KIT = "https://www.figma.com/design/WorkKitAAAAAAAAAAAAAAA/";

test("parses group + command + url + flags into the request body", () => {
  const p = parseCli(["plugin", "eval", KIT, "--code", "return 1;", "--timeout", "30"]);
  assert.equal(p.op.id, "plugin.eval");
  assert.deepEqual(p.body, { url: KIT, code: "return 1;", timeoutSec: 30 });
});

test("parses screenshot, auth status, dashed command words and positionals", () => {
  assert.equal(parseCli(["screenshot", KIT, "--out", "a.png"]).op.id, "screenshot");
  // The no-op flag --json is removed.
  assert.equal(parseCli(["auth", "status"]).op.id, "auth.status");
  // Dashed command words: set-values, accept-updates. The UI gates are enabled again:
  // each gate command parses to its operation with the plan flag.
  assert.equal(
    parseCli(["variables", "set-values", KIT, "--write", "--expect-file-key", "K0000000000", "--label", "abc"]).op.id,
    "variables.setValues",
  );
  for (const [words, id] of [
    [["library", "accept-updates"], "library.acceptUpdates"],
    [["library", "publish"], "library.publish"],
    [["branch", "merge"], "branch.merge"],
    [["library", "unpublish"], "library.unpublish"],
    [["version", "restore"], "version.restore"],
  ] as const) {
    const p = parseCli([...words, KIT, "--plan", "--expect-file-key", "K0000000000", "--label", "abc"]);
    assert.equal(p.op.id, id, words.join(" "));
    assert.equal(p.body["plan"], true, words.join(" "));
  }
  assert.deepEqual(parseCli(["variables", "get", KIT, "color/bg"]).body, { url: KIT, idOrName: "color/bg" });
  assert.deepEqual(parseCli(["nodes", "get", KIT, "1-2", "3:4"]).body["ids"], ["1-2", "3:4"]);
  assert.deepEqual(parseCli(["screenshot", KIT, "--node", "2165-93", "--scale", "2"]).body, {
    url: KIT,
    nodeId: "2165:93",
    scale: 2,
  });
  assert.deepEqual(
    parseCli(["version", "save", KIT, "--write", "--expect-file-key", "K0000000000", "--label", "abc", "--title", "t"])
      .body,
    {
      url: KIT,
      write: true,
      expectFileKey: "K0000000000",
      label: "abc",
      title: "t",
    },
  );
});

for (const [argv, code] of [
  [["version", "save", KIT], "USAGE"],
  [["variables", "set-values", KIT], "USAGE"],
  [["plugin", "eval", KIT, "--code", "return 1;", "--class", "write"], "USAGE"],
  [["plugin", "eval", KIT, "--code", "return 1;", "--class", "admin"], "USAGE"],
  [["file", "open"], "USAGE"],
  [["plugin", "eval", KIT], "USAGE"],
  [["file", "open", KIT, "--timeout", "0"], "USAGE"],
  [["file", "open", KIT, "--bogus"], "USAGE"],
  [["file", "open", KIT, "extra"], "USAGE"],
  [["file", "open", "file:///etc/passwd"], "URL_REJECTED"],
  [["screenshot", "javascript:alert(1)"], "URL_REJECTED"],
  [["nope"], "USAGE"],
  [[], "USAGE"],
] as const) {
  test(`argv ${JSON.stringify(argv)} -> ${code}`, () => {
    assert.throws(() => parseCli([...argv]), { code });
  });
}

// A fresh tool home: if a browser started, openSession would make its profile folder.
const home = path.join(testRoot(), `cli-test-${process.pid}`);
process.env["FIGMA_HEADLESS_CLI_HOME"] = home;
const profileMade = () => fs.existsSync(path.join(home, "profile"));

test("main rejects a foreign URL before any browser launch", async () => {
  const env = await main(["file", "open", "https://evil.example/design/WorkKitAAAAAAAAAAAAAAA/"]);
  assert.equal(env.ok, false);
  assert.ok(!env.ok && env.error.code === "URL_REJECTED");
  assert.equal(exitCode(env), 1);
  assert.equal(profileMade(), false);
});

test("main rejects class write without --write before any browser launch", async () => {
  const c = await main(["plugin", "eval", KIT, "--code", "return 1;", "--class", "write"]);
  assert.ok(!c.ok && c.error.code === "USAGE");
  assert.equal(profileMade(), false);
});

test("usage error exits 2", async () => {
  const env = await main(["file", "open"]);
  assert.equal(exitCode(env), 2);
});

test("generic form: figma-headless-cli call <op-id> --input <json> gives the same body as over HTTP", () => {
  const p = parseCli(["call", "variables.get", "--input", JSON.stringify({ url: KIT, idOrName: "color/bg" })]);
  assert.equal(p.op.id, "variables.get");
  assert.deepEqual(p.body, { url: KIT, idOrName: "color/bg" });
  assert.throws(() => parseCli(["call", "nope.op", "--input", "{}"]), { code: "USAGE" });
  assert.throws(() => parseCli(["call", "variables.get", "--input", "[1]"]), { code: "USAGE" });
  assert.throws(
    () => parseCli(["call", "variables.get", "--input", JSON.stringify({ url: "https://evil.example/x" })]),
    { code: "URL_REJECTED" },
  );
  assert.throws(() => parseCli(["call", "variables.get", "--input", "{}"]), { code: "USAGE" });
});

// A bad FIGMA_HEADLESS_CLI_HOME made auth login throw past the JSON envelope (exit 1, no stdout).
test("auth login with a home outside the state root gives a USAGE envelope and exit code 2", async () => {
  const prev = process.env["FIGMA_HEADLESS_CLI_HOME"];
  process.env["FIGMA_HEADLESS_CLI_HOME"] = "/not-under-figma-cli-state";
  try {
    const env = await main(["auth", "login"]);
    assert.equal(env.ok, false);
    assert.equal(!env.ok && env.error.code, "USAGE");
    assert.equal(exitCode(env), 2);
  } finally {
    process.env["FIGMA_HEADLESS_CLI_HOME"] = prev;
  }
});
