// Figma file keys and the user:pw URL in this file are test data, not secrets (a file key is a public link id); lines are marked gitleaks:allow.
import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseFigmaFileUrl, parseFigmaUrl, stripQuery } from "../src/url.ts";

test("accepts the kit URL and parses key and editor type", () => {
  const u = parseFigmaUrl("https://www.figma.com/design/WorkKitAAAAAAAAAAAAAAA/");
  assert.equal(u.fileKey, "WorkKitAAAAAAAAAAAAAAA"); // gitleaks:allow
  assert.equal(u.editorType, "design");
  assert.equal(u.branchKey, undefined);
});

test("parses a branch URL and a node id", () => {
  const u = parseFigmaUrl(
    "https://www.figma.com/design/WorkFileBBBBBBBBBBBBBB/branch/WorkFileBranchCCCCCCCC/Test-file-B?node-id=2165-93",
  );
  assert.equal(u.fileKey, "WorkFileBBBBBBBBBBBBBB"); // gitleaks:allow
  assert.equal(u.branchKey, "WorkFileBranchCCCCCCCC"); // gitleaks:allow
  assert.equal(u.nodeId, "2165:93");
});

for (const bad of [
  "http://www.figma.com/design/WorkKitAAAAAAAAAAAAAAA/",
  "https://figma.com/design/WorkKitAAAAAAAAAAAAAAA/",
  "https://www.figma.com.evil.example/design/WorkKitAAAAAAAAAAAAAAA/",
  "https://evil.example/https://www.figma.com/",
  `https://user:pw${"@"}www.figma.com/design/WorkKitAAAAAAAAAAAAAAA/`, // gitleaks:allow
  "https://www.figma.com:8443/design/WorkKitAAAAAAAAAAAAAAA/",
  "file:///etc/passwd",
  "javascript:alert(1)",
  "data:text/html,hi",
  "not a url",
]) {
  test(`rejects ${bad}`, () => {
    assert.throws(() => parseFigmaUrl(bad), { code: "URL_REJECTED" });
  });
}

test("parseFigmaFileUrl rejects a figma.com URL without a file", () => {
  assert.throws(() => parseFigmaFileUrl("https://www.figma.com/files/recent"), { code: "URL_REJECTED" });
});

test("stripQuery drops query and hash", () => {
  assert.equal(
    stripQuery("https://www.figma.com/design/abcdefghij/x?node-id=1-2&t=secret#h"),
    "https://www.figma.com/design/abcdefghij/x",
  );
});
