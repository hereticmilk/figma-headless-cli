import "./isolate.ts";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { scanPublicSource } from "../scripts/check-public.ts";
import { testRoot } from "../src/paths.ts";

test("the public source check reports identifiers in hidden files, fixtures and file names", (t) => {
  const root = fs.mkdtempSync(path.join(testRoot(), "public-source-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "fixtures"));
  fs.mkdirSync(path.join(root, ".context"));
  fs.mkdirSync(path.join(root, "node_modules"));
  fs.writeFileSync(path.join(root, "node_modules", "dependency"), "private" + "@outside.invalid");
  fs.writeFileSync(path.join(root, "fixtures", "clean.json"), '{"fileKey":"AAAAAAAAAAAAAAAAAAAAAA"}');
  fs.writeFileSync(path.join(root, ".env"), "FIGMA_ACCESS_TOKEN=figd_" + "QxyzGH78".repeat(5));
  fs.writeFileSync(path.join(root, ".hidden"), "private" + "@outside.invalid");
  fs.writeFileSync(
    path.join(root, "fixtures", "capture.json"),
    JSON.stringify({
      url: "https://www.figma.com/design/" + "qZ8Wv2M" + "t4Dk7Rx9Bn5LcHs",
      folderId: "6543" + "2109",
      thumbnail: "https://example.com/image?" + "X-Amz-" + "Signature=sample",
      home: ["", "Users", "fixture", "profile"].join("/"),
      components: { "1:2": { key: "0123456789abcdef" + "abcdef0123456789" + "deadbeef" } },
    }),
  );
  fs.writeFileSync(path.join(root, "fixture.txt"), ["Example Group", "D-" + "999", "." + "context/notes"].join("\n"));
  fs.writeFileSync(path.join(root, "finding.txt"), "P" + "17" + "-2");
  fs.writeFileSync(path.join(root, "finding-hash.txt"), "P" + "17" + " #2");
  fs.writeFileSync(path.join(root, "finding-item.txt"), "P" + "17" + " item 2");
  fs.writeFileSync(path.join(root, "risk-finding.txt"), "red-" + "team R" + "2-5");
  fs.writeFileSync(path.join(root, "round-finding.txt"), "R" + "4-C2");
  fs.writeFileSync(path.join(root, "wrapped-finding.txt"), "// review P" + "01\n// item 3");
  fs.writeFileSync(path.join(root, "group-finding.txt"), "full-branch " + "review A" + "3-3");
  fs.writeFileSync(path.join(root, "alternate-finding.txt"), "review D" + "4-2");
  fs.writeFileSync(path.join(root, "history.txt"), "integrated " + "review B4");
  fs.writeFileSync(path.join(root, "bridge-history.txt"), "bridge " + "design P6");
  fs.writeFileSync(path.join(root, "run-history.txt"), "run-" + "final3");
  fs.writeFileSync(
    path.join(root, "review-note.txt"),
    "full " + "review " + "round " + "2 of the integrated branch, C1",
  );
  fs.writeFileSync(path.join(root, "round-shorthand.txt"), "r" + "3 A2");
  fs.writeFileSync(path.join(root, "task-review.txt"), "full " + "review " + "P19");
  fs.writeFileSync(path.join(root, "section.txt"), "Widget Examples (Иван собирает примеры)");
  fs.writeFileSync(path.join(root, "uncategorized.txt"), "7654" + "32101");
  const assetKey = "abcdef0123456789" + "0123456789abcdef" + "b16b00b5";
  fs.writeFileSync(path.join(root, "fixtures", "alias.json"), JSON.stringify({ id: `VariableID:${assetKey}/1:2` }));
  fs.writeFileSync(path.join(root, "fixtures", "token.json"), JSON.stringify({ variableId: assetKey }));
  const message = "msg_" + "0123456789ab";
  fs.writeFileSync(path.join(root, message), "");

  assert.deepEqual(
    scanPublicSource(root, ["Example Group", "Иван"]).sort(),
    [
      ".context (name): internal path",
      ".hidden: email address",
      ".env: Figma access token",
      "fixture.txt: internal path",
      "fixture.txt: internal reference",
      "fixture.txt: private name",
      "finding.txt: internal reference",
      "finding-hash.txt: internal reference",
      "finding-item.txt: internal reference",
      "risk-finding.txt: internal reference",
      "round-finding.txt: internal reference",
      "wrapped-finding.txt: internal reference",
      "group-finding.txt: internal reference",
      "alternate-finding.txt: internal reference",
      "review-note.txt: internal reference",
      "round-shorthand.txt: internal reference",
      "task-review.txt: internal reference",
      "bridge-history.txt: internal reference",
      "history.txt: internal reference",
      "run-history.txt: internal reference",
      "fixtures/alias.json: Figma asset key",
      "fixtures/capture.json: Figma asset key",
      "fixtures/token.json: Figma asset key",
      "fixtures/capture.json: Figma file key",
      "fixtures/capture.json: Figma numeric ID",
      "fixtures/capture.json: home directory",
      "fixtures/capture.json: signed URL",
      "section.txt: private name",
      "uncategorized.txt: Figma numeric ID",
      `${message} (name): internal reference`,
    ].sort(),
  );
});

test("the public source check uses supplied exact terms and prefixes", (t) => {
  const root = fs.mkdtempSync(path.join(testRoot(), "public-private-terms-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "task.md"), "sample-project-audit");
  fs.writeFileSync(path.join(root, "retired_tool_run.log"), "");
  fs.writeFileSync(path.join(root, "numeric.md"), "Sample team ID " + "643" + "2651");
  fs.writeFileSync(path.join(root, "control.md"), "sample-project-auditlog and currentretired_tool_run");
  assert.deepEqual(scanPublicSource(root), []);
  assert.deepEqual(scanPublicSource(root, ["sample-project-audit", "retired_tool_*", "643" + "2651"]).sort(), [
    "numeric.md: private name",
    "retired_tool_run.log (name): private name",
    "task.md: private name",
  ]);
});

test("the public source check finds unquoted numeric IDs and ID query parameters", (t) => {
  const root = fs.mkdtempSync(path.join(testRoot(), "public-numeric-ids-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "prose.md"), "The project uses " + "6247" + "0826");
  fs.writeFileSync(path.join(root, "config.ts"), "let id = " + "64583" + "12673" + ";");
  fs.writeFileSync(path.join(root, "project.md"), "https://www.figma.com/files/drafts?project-id=" + "374" + "2861");
  fs.writeFileSync(path.join(root, "folder.md"), "https://www.figma.com/files?view=grid&folder-id=" + "578" + "3621");
  fs.writeFileSync(path.join(root, "decimal.txt"), "The value is 1.2345678901.");
  fs.writeFileSync(path.join(root, "explicit.md"), "https://www.figma.com/files/drafts?project-id=" + "2147483648");
  fs.writeFileSync(path.join(root, "control.md"), "One sample is 11223344. One constant is 2147483648.");
  assert.deepEqual(scanPublicSource(root).sort(), [
    "config.ts: Figma numeric ID",
    "explicit.md: Figma numeric ID",
    "folder.md: Figma numeric ID",
    "project.md: Figma numeric ID",
    "prose.md: Figma numeric ID",
  ]);
});

test("the public source check permits only the approved package attribution", (t) => {
  const root = fs.mkdtempSync(path.join(testRoot(), "public-attribution-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const firstName = "Ar" + "tur";
  const author = firstName + " Tret\u00fchin";
  const copyright = `Copyright (c) 2026 ${author}`;
  fs.mkdirSync(path.join(root, "Formula"));
  fs.writeFileSync(path.join(root, "NOTICE"), `Test package\n${copyright}\n`);
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ author, license: "Apache-2.0" }, null, 2));
  fs.writeFileSync(path.join(root, "Formula", "figma-headless-cli.rb"), `# ${copyright}\n`);
  assert.deepEqual(scanPublicSource(root, [firstName]), []);

  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ author }, null, 2));
  assert.deepEqual(scanPublicSource(root, [firstName]), []);

  fs.writeFileSync(path.join(root, "README.md"), copyright);
  fs.appendFileSync(path.join(root, "NOTICE"), `Other holder ${firstName} Sample\n`);
  assert.deepEqual(scanPublicSource(root, [firstName]).sort(), ["NOTICE: private name", "README.md: private name"]);
});

test("the public source check checks short and long keys in key fields and Figma links", (t) => {
  const root = fs.mkdtempSync(path.join(testRoot(), "public-key-length-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const shorter = "qZ8Wv2Mt4D" + "k7Rx9Bn5LcH";
  const longest = "w4Qex9kAn3Bp8NrV".repeat(4);
  fs.writeFileSync(path.join(root, "file.json"), JSON.stringify({ fileKey: shorter }));
  fs.writeFileSync(path.join(root, "branch.json"), JSON.stringify({ branchOfFileKey: longest }));
  fs.writeFileSync(path.join(root, "file.md"), `https://www.figma.com/design/${shorter}/Sample`);
  fs.writeFileSync(path.join(root, "site.md"), `https://www.figma.com/site/${longest}/Sample`);
  fs.writeFileSync(path.join(root, "rest.md"), "https://api.figma.com/v1/files/" + "az9QuL5D8F");
  fs.writeFileSync(path.join(root, "example.md"), "https://www.figma.com/design/" + "TESTFILE01");
  assert.deepEqual(scanPublicSource(root).sort(), [
    "branch.json: Figma file key",
    "file.json: Figma file key",
    "file.md: Figma file key",
    "rest.md: Figma file key",
    "site.md: Figma file key",
  ]);
});

test("the public source check finds identifiers in escaped JSON keys and strings", (t) => {
  const root = fs.mkdtempSync(path.join(testRoot(), "public-json-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const keyTerm = "Пример поля";
  const valueTerm = "Пример строки";
  const escapeCyrillic = (value: string): string =>
    value.replace(/[А-Яа-я]/g, (letter) => `\\u${letter.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const plain = JSON.stringify({ name: valueTerm });
  const escaped = escapeCyrillic(plain);
  fs.writeFileSync(path.join(root, "escaped-key.json"), escapeCyrillic(JSON.stringify({ [keyTerm]: "sample" })));
  fs.writeFileSync(path.join(root, "escaped-value.json"), escaped);
  fs.writeFileSync(path.join(root, "plain.json"), plain);
  fs.writeFileSync(path.join(root, "literal.json"), JSON.stringify(escaped));
  fs.writeFileSync(path.join(root, "file.json"), '{"fileKey":"\\u0071' + 'Z8Wv2Mt4Dk7Rx9Bn5LcH"}');
  fs.writeFileSync(path.join(root, "windows.json"), JSON.stringify(["C:", "Users", "sample"].join("\\")));
  assert.deepEqual(JSON.parse(escaped), JSON.parse(plain));
  assert.deepEqual(scanPublicSource(root, [keyTerm, valueTerm]).sort(), [
    "escaped-key.json: private name",
    "escaped-value.json: private name",
    "file.json: Figma file key",
    "plain.json: private name",
    "windows.json: home directory",
  ]);
});

test("the public source check finds restricted names in encoded URL paths", (t) => {
  const root = fs.mkdtempSync(path.join(testRoot(), "public-url-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const privateTerm = "Пример строки";
  const link = `https://www.figma.com/design/AAAAAAAAAAAAAAAAAAAAAA/${encodeURIComponent(privateTerm)}`;
  fs.writeFileSync(path.join(root, "file.json"), JSON.stringify({ link }));
  fs.writeFileSync(path.join(root, "example.md"), `[Sample](${link})`);
  fs.writeFileSync(path.join(root, "control.md"), privateTerm);
  assert.deepEqual(scanPublicSource(root, [privateTerm]).sort(), [
    "control.md: private name",
    "example.md: private name",
    "file.json: private name",
  ]);
});

test("the public source check rejects review labels and task identifiers", (t) => {
  const root = fs.mkdtempSync(path.join(testRoot(), "public-history-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cases = [
    ["of.txt", "OF" + "999"],
    ["lowercase-of.txt", "test." + "of" + "3"],
    ["lowercase-decision.txt", "d-" + "999"],
    ["record-tag.txt", "P" + "5 fail-stop: a hung page"],
    ["plan-item.txt", "P" + "5 item 4"],
    ["group-item.txt", "cc-" + "g7-91 item 2"],
    ["bare-review.txt", "published lists: review " + "3 test"],
    ["round-suffix.txt", "R" + "4b-9: review note"],
    ["probe-record.txt", "// Log, probe-" + "api"],
    ["bare-temp-prefix.txt", "h-" + "cc-"],
    ["gate-label.txt", "gate " + "G" + "1: a captured snapshot comparison"],
    ["counterexample.txt", "restore with a variable digest (X" + "4)"],
    ["n" + "9.test.ts", ""],
    ["p" + "5.test.ts", ""],
    ["block-comment.txt", "/** Context\n * P" + "2: the old state\n */"],
    ["temporary-prefix.txt", "notoken-" + "h8cc79-"],
    ["journal-prefix.txt", "journal-" + "p99" + "c99"],
    ["process-folder.txt", "a" + "3-${process.pid}"],
    ["after-code.txt", "const value = 1;\n// P" + "2: the old state"],
    ["plan-list.txt", "// " + "P6, " + "P3,\n// P4, " + "P1"],
    ["review-temp.txt", "rt" + "6-link-"],
    ["plan-constant.txt", "N" + "7_TOOLS"],
    ["plan-note.txt", "Core N" + "9"],
    ["orphan-title.txt", 'test("' + "ug" + ' accept of a variable update")'],
    ["claim.txt", "claim " + "C11"],
    ["plan-action.txt", "P" + "2 change read"],
    ["coord.txt", "ctx_" + "0123456789ab"],
    ["run.txt", "run_" + "0123456789ab"],
    ["decision.txt", "Owner " + "decision 2000-01-01"],
    ["round.txt", "step 4 review " + "round " + "2, finding " + "1"],
    ["rounds.txt", "red-" + "team rounds " + "2 and 3"],
    ["bare-round.txt", "round " + "2, finding " + "1"],
    ["checkpoint.txt", "checkpoint " + "2"],
    ["plan.txt", "plan " + "review " + "3 item 2"],
    ["finding-number.txt", "finding " + "3"],
    ["owner-exception.txt", "owner " + "exception: opens a dialog"],
    ["implementation-stage.txt", "Stage " + "2: the script refuses a write"],
    ["stage-comment.txt", "// " + "Stage " + "2 policy: deny list"],
    ["private-rule.txt", "// Destructive action (rule " + "13)"],
    ["coordinator.txt", "coordinator " + "decision 2000-01-01"],
    ["wrapped.txt", "// closing\n// check round " + "4"],
    ["closing.txt", "P5 closing " + "check round " + "15"],
    ["shorthand.txt", "P" + "2: the old state"],
    ["test-name.txt", "integrate " + "B" + "1: a call"],
    ["record.txt", "closing-" + "check record"],
    ["recheck.txt", "Closing " + "re-check the color comparison"],
    ["tracker.txt", "tp-" + "123456-demo"],
    ["review.txt", "full " + "review"],
    ["red" + "team6.test.ts", ""],
    ["design-p" + "2.test.ts", ""],
    [
      "user-doc.md",
      "Use the branch review dialog to check changes. Retry for up to two rounds. Rule 1(a) controls CSS output.",
    ],
  ] as const;
  for (const [file, text] of cases) fs.writeFileSync(path.join(root, file), text);
  fs.writeFileSync(path.join(root, "lock.json"), '{"integrity":"sha512-abc+X5/def=="}');
  assert.deepEqual(
    scanPublicSource(root).sort(),
    cases
      .slice(0, -1)
      .map(([file, text]) => `${file}${text === "" ? " (name)" : ""}: internal reference`)
      .sort(),
  );
});

test("the release check requires a term list outside a fresh source export", (t) => {
  const workspace = fs.mkdtempSync(path.join(testRoot(), "public-export-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const scripts = path.join(workspace, "package", "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  const script = path.join(scripts, "check-public.ts");
  fs.copyFileSync(new URL("../scripts/check-public.ts", import.meta.url), script);
  const env = { ...process.env };
  delete env["FIGMA_PUBLIC_TERMS_FILE"];

  const missing = spawnSync(process.execPath, [script], { env, encoding: "utf8" });
  assert.equal(missing.status, 1, missing.stdout);
  assert.match(missing.stderr, /FIGMA_PUBLIC_TERMS_FILE to the path of a JSON file/);

  const termsPath = path.join(workspace, "private-terms.json");
  fs.writeFileSync(termsPath, JSON.stringify(["Example Group"]));
  const supplied = { ...env, FIGMA_PUBLIC_TERMS_FILE: termsPath };
  assert.equal(spawnSync(process.execPath, [script], { env: supplied, encoding: "utf8" }).status, 0);
  const generated = path.join(workspace, "package", "dist");
  fs.mkdirSync(generated);
  const inside = path.join(generated, "terms.json");
  fs.copyFileSync(termsPath, inside);
  const linked = path.join(workspace, "linked-terms.json");
  fs.symlinkSync(inside, linked);
  const candidates = [inside, linked];
  const caseAlias = path.join(workspace, "PACKAGE", "dist", "terms.json");
  if (fs.existsSync(caseAlias)) candidates.push(caseAlias);
  for (const candidate of candidates) {
    const insideResult = spawnSync(process.execPath, [script], {
      env: { ...supplied, FIGMA_PUBLIC_TERMS_FILE: candidate },
      encoding: "utf8",
    });
    assert.equal(insideResult.status, 1);
    assert.match(insideResult.stderr, /must be outside the source export/);
  }

  fs.writeFileSync(path.join(workspace, "package", "notes.md"), "Example Group");
  fs.writeFileSync(path.join(workspace, "package", "release_Example Group_notes"), "release_Example Group_notes");
  const hit = spawnSync(process.execPath, [script], { env: supplied, encoding: "utf8" });
  assert.equal(hit.status, 1);
  assert.match(hit.stderr, /notes\.md: private name/);
  assert.match(hit.stderr, /release_Example Group_notes \(name\): private name/);
  assert.match(hit.stderr, /^release_Example Group_notes: private name$/m);

  fs.writeFileSync(termsPath, JSON.stringify([" Example Group "]));
  const padded = spawnSync(process.execPath, [script], { env: supplied, encoding: "utf8" });
  assert.equal(padded.status, 1);
  assert.match(padded.stderr, /without surrounding whitespace/);

  fs.writeFileSync(termsPath, "[]");
  const empty = spawnSync(process.execPath, [script], { env: supplied, encoding: "utf8" });
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /nonempty array/);
});

test("the public source check skips only an approved image with its exact bytes", (t) => {
  const root = fs.mkdtempSync(path.join(testRoot(), "public-source-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "docs"));
  const bytes = Buffer.from("PNG OF" + "12 image bytes", "latin1");
  fs.writeFileSync(path.join(root, "docs", "image.png"), bytes);
  const hash = crypto.createHash("sha256").update(bytes).digest("hex");
  assert.deepEqual(scanPublicSource(root, [], new Map([["docs/image.png", hash]])), []);
  // Changed bytes: the file is checked again.
  fs.writeFileSync(path.join(root, "docs", "image.png"), Buffer.concat([bytes, Buffer.from(" ")]));
  assert.deepEqual(scanPublicSource(root, [], new Map([["docs/image.png", hash]])), [
    "docs/image.png: internal reference",
  ]);
  // Another path with the same bytes is not approved.
  fs.writeFileSync(path.join(root, "other.png"), bytes);
  assert.ok(scanPublicSource(root, [], new Map([["docs/image.png", hash]])).includes("other.png: internal reference"));
});
