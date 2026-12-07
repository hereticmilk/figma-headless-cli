import "./isolate.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { errorEnvelope } from "../src/output.ts";
import { profileDir, testRoot } from "../src/paths.ts";
import { foreignNavigationFailure } from "../src/browser.ts";

// A main-frame navigation to a foreign host (also after a redirect) becomes NAVIGATION_FAILED without the query.
test("foreign navigation failure names the host only", () => {
  const f = foreignNavigationFailure("https://evil.example/path?token=SYNTHETIC_SECRET");
  assert.equal(f.code, "NAVIGATION_FAILED");
  assert.match(f.message, /evil\.example/);
  assert.doesNotMatch(JSON.stringify({ m: f.message, d: f.details }), /SYNTHETIC_SECRET/);
});

// A symbolic link must not move the profile out of the cache.
test("profileDir rejects a state folder that is a link to a place outside the cache", () => {
  const link = path.join(testRoot(), `link-test-${process.pid}`);
  const outside = fileURLToPath(new URL("../node_modules", import.meta.url)); // exists, not in the cache
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(outside, link);
  const old = process.env["FIGMA_HEADLESS_CLI_HOME"];
  try {
    process.env["FIGMA_HEADLESS_CLI_HOME"] = link;
    assert.throws(() => profileDir(), { code: "USAGE" });
  } finally {
    fs.unlinkSync(link);
    if (old === undefined) delete process.env["FIGMA_HEADLESS_CLI_HOME"];
    else process.env["FIGMA_HEADLESS_CLI_HOME"] = old;
  }
});

// Error messages never carry the query of a URL.
test("error envelope strips URL queries from the message", () => {
  const env = errorEnvelope(
    "file.open",
    new Error(
      "page.goto: net::ERR_INTERNET_DISCONNECTED at https://www.figma.com/design/abcdefghij/x?token=SYNTHETIC_SECRET#frag",
    ),
  );
  assert.doesNotMatch(JSON.stringify(env), /SYNTHETIC_SECRET|frag/);
  assert.match(env.error.message, /https:\/\/www\.figma\.com\/design\/abcdefghij\/x/);
});
