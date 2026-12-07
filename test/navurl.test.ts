// Bare navigation URLs: every Figma file navigation goes to
// /<editor>/<key>/ (+ branch/<branch>/), with only version-id and node-id in the query. Evidence (inferred): all 5
// CloudFront blocks in nav-log.jsonl (70 navigations) were on a path with the file-name slug; 65 of 65 bare paths got
// 200. Keys in this file are test data, not secrets. // gitleaks:allow
import "./isolate.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { testRoot } from "../src/paths.ts";
import { navigationUrl, parseFigmaUrl } from "../src/url.ts";

const K = "ScratchKey00000000000A"; // gitleaks:allow
const B = "BranchKey000000000000B"; // gitleaks:allow

test("navigationUrl: file URLs lose the name slug and other query parts", () => {
  assert.equal(
    navigationUrl(`https://www.figma.com/design/${K}/figma-headless-cli-test--bot-`),
    `https://www.figma.com/design/${K}/`,
  );
  assert.equal(navigationUrl(`https://www.figma.com/design/${K}`), `https://www.figma.com/design/${K}/`);
  assert.equal(
    navigationUrl(`https://www.figma.com/design/${K}/Name?t=abc&version-id=77&node-id=1-2&m=dev#x`),
    `https://www.figma.com/design/${K}/?version-id=77&node-id=1-2`,
  );
  assert.equal(
    navigationUrl(`https://www.figma.com/design/${K}/branch/${B}/Name?version-id=5`),
    `https://www.figma.com/design/${K}/branch/${B}/?version-id=5`,
  );
  assert.equal(navigationUrl(`https://www.figma.com/board/${K}/Board`), `https://www.figma.com/board/${K}/`);
  assert.equal(navigationUrl(`https://www.figma.com/file/${K}/Old-name`), `https://www.figma.com/file/${K}/`);
});

test("navigationUrl: URLs that name no file stay as they are", () => {
  for (const u of [
    "https://www.figma.com/login",
    "https://www.figma.com/files/recent",
    "https://www.figma.com/files/1000000000000000001/folder/111222333",
  ])
    assert.equal(navigationUrl(u), u);
});

test("gotoFigma navigates to the bare URL (no slug reaches page.goto)", async () => {
  const home = path.join(testRoot(), `navurl-${process.pid}`);
  const old = {
    h: process.env["FIGMA_HEADLESS_CLI_HOME"],
    m: process.env["FIGMA_HEADLESS_CLI_NAV_MIN_MS"],
    g: process.env["FIGMA_HEADLESS_CLI_NAV_GLOBAL_MIN_MS"],
  };
  process.env["FIGMA_HEADLESS_CLI_HOME"] = home;
  process.env["FIGMA_HEADLESS_CLI_NAV_MIN_MS"] = "0";
  process.env["FIGMA_HEADLESS_CLI_NAV_GLOBAL_MIN_MS"] = "0";
  test.after(() => {
    for (const [k, v] of [
      ["FIGMA_HEADLESS_CLI_HOME", old.h],
      ["FIGMA_HEADLESS_CLI_NAV_MIN_MS", old.m],
      ["FIGMA_HEADLESS_CLI_NAV_GLOBAL_MIN_MS", old.g],
    ] as const)
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const { gotoFigma } = await import("../src/browser.ts");
  const seen: string[] = [];
  const page = {
    goto: (u: string) => (seen.push(u), Promise.resolve(null)),
    title: () => Promise.resolve("x – Figma"),
    content: () => Promise.resolve(""),
  };
  await gotoFigma(page as never, `https://www.figma.com/design/${K}/example-test-file?t=1`, 1000);
  assert.deepEqual(seen, [`https://www.figma.com/design/${K}/`]);
});

test("every navigation of the source goes through gotoFigma (one place applies navigationUrl)", () => {
  const hits: string[] = [];
  for (const dir of ["src", "compat/src"]) {
    const abs = path.join(import.meta.dirname, "..", dir);
    for (const f of fs.readdirSync(abs).filter((n) => n.endsWith(".ts"))) {
      fs.readFileSync(path.join(abs, f), "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (/\.goto\(|\.reload\(/.test(line) && !/^\s*(\/\/|\*)/.test(line)) hits.push(`${dir}/${f}:${i + 1}`);
        });
    }
  }
  // The only page.goto is the one inside gotoFigma.
  assert.deepEqual(
    hits.map((h) => h.replace(/:\d+$/, "")),
    ["src/browser.ts"],
    hits.join(" "),
  );
});

// One file identity. ?branch-id= names the branch, as the path form does (the
// upstream figma-console-mcp 2.5.1 reads both: dist/core/figma-api.js extractFigmaUrlInfo).
test("?branch-id= is the branch; navigation uses the path form; two branches are refused", () => {
  const u = parseFigmaUrl("https://www.figma.com/design/MAINKEY001/Kit?branch-id=BRANCHKEY1&node-id=1-2");
  assert.equal(u.fileKey, "MAINKEY001");
  assert.equal(u.branchKey, "BRANCHKEY1");
  assert.equal(
    navigationUrl("https://www.figma.com/design/MAINKEY001/Kit?branch-id=BRANCHKEY1&node-id=1-2"),
    "https://www.figma.com/design/MAINKEY001/branch/BRANCHKEY1/?node-id=1-2",
  );
  assert.equal(
    parseFigmaUrl("https://www.figma.com/design/MAINKEY001/branch/BRANCHKEY1/Kit?branch-id=BRANCHKEY1").branchKey,
    "BRANCHKEY1",
  );
  assert.throws(
    () => parseFigmaUrl("https://www.figma.com/design/MAINKEY001/branch/BRANCHKEY1/Kit?branch-id=OTHERKEY01"),
    { code: "URL_REJECTED" },
  );
  // An empty branch-id names no branch; a file named "branch" is a name slug.
  assert.equal(parseFigmaUrl("https://www.figma.com/design/MAINKEY001/x?branch-id=").branchKey, undefined);
  assert.equal(
    parseFigmaUrl("https://www.figma.com/design/MAINKEY001/branch?branch-id=BRANCHKEY1").branchKey,
    "BRANCHKEY1",
  );
  // A space before the URL: the same identity (new URL trims it).
  assert.equal(
    parseFigmaUrl(" https://www.figma.com/design/MAINKEY001/Kit?branch-id=BRANCHKEY1").branchKey,
    "BRANCHKEY1",
  );
});
