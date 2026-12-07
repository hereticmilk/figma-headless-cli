// Docs and contract tests for the public documentation. Each test compares a
// statement of the docs or of the contract with the code. No daemon, no browser.
import "./isolate.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { doc } from "./openapi.ts";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), "utf8");

// After BUSY (or another error) of `version save --snapshot`, the docs told the reader to take the
// snapshot with `snapshot save`. That snapshot holds the current state, not the state of the saved version, so a later
// diff against it hides an edit that came between the two.
test("the docs do not offer snapshot save as the snapshot of an already saved version", () => {
  for (const rel of ["docs/operations.md", "docs/START.md"]) {
    const text = read(rel);
    assert.doesNotMatch(text, /[Dd]o not save the version again/, rel);
    assert.match(text, /current state/, rel);
    assert.match(text, /`version save --snapshot` again with a new, unique `--title`/, rel);
  }
});

// Rule D said that an absent key means its default value. nodes.get does not read `locked` or `rotation`,
// so a client added `locked: false` and `rotation: 0` for a locked frame with a rotation of 25 degrees.
test("rule D names the props that nodes.get reads, and an unread key is unknown", () => {
  const ops = read("src/ops.ts");
  const m = /nodesGet:[\s\S]*?for \(const k of \[([^\]]+)\]\)/.exec(ops);
  assert.ok(m, "the props list of S.nodesGet in src/ops.ts");
  const keys = (m[1] ?? "").split(",").map((k) => k.trim().replace(/"/g, ""));
  const compact = read("docs/COMPACT.md");
  const ruleD = compact.split("\n").find((l) => l.startsWith("| D "));
  assert.ok(ruleD !== undefined, "rule D row");
  assert.match(ruleD, /does not return/);
  const listed = /`nodes\.get` reads only ([^.]+)\./.exec(compact);
  assert.ok(listed, "COMPACT.md lists the props of nodes.get");
  assert.deepEqual(
    [...(listed[1] ?? "").matchAll(/`([A-Za-z]+)`/g)].map((x) => x[1]),
    keys,
    "the list in COMPACT.md is the list in src/ops.ts",
  );
  for (const k of ["locked", "rotation"]) assert.ok(!keys.includes(k), k);
  // nodes.get reads a key only when the node has it (`k in n`), so a PAGE gives no visible key.
  assert.match(ops, /nodesGet:[\s\S]*?\]\) \{ if \(k in n /);
  assert.match(compact, /only for a node type that has the property/);
});

// The example `screenshot --out ./button.png` wrote the PNG relative to the folder of the daemon, because
// the CLI sends the path as it is and the daemon resolves it (src/commands.ts resolveShotPath).
test("each --out of a shell example is an absolute path", () => {
  const files = [
    "README.md",
    "llms.txt",
    ...fs
      .readdirSync(path.join(root, "docs"))
      .filter((f) => f.endsWith(".md") && f !== "REFERENCE.md")
      .map((f) => `docs/${f}`),
  ];
  let seen = 0;
  for (const rel of files)
    for (const block of read(rel).matchAll(/```(?:sh|bash)\n([\s\S]*?)```/g))
      for (const o of (block[1] ?? "").matchAll(/--out[ =](\S+)/g)) {
        seen++;
        assert.match(o[1] ?? "", /^"?(\/|\$PWD\/|"\$PWD\/)/, `${rel}: --out ${o[1]}`);
      }
  assert.ok(seen > 0, "at least one --out example");
  assert.match(read("docs/clients.md"), /relative path[^.]*folder of the daemon/);
});

// The contract said "Needs FIGMA_ACCESS_TOKEN" for operations that run without a token (docs/NO-TOKEN.md),
// so a client that follows the contract skipped them or asked the user for a token.
test("the contract states the token need of each core gate as the code does", () => {
  const describe = (id: string): string => {
    for (const item of Object.values(doc["paths"] as Record<string, { post?: Record<string, unknown> }>))
      if (item.post?.["operationId"] === id) {
        const d = item.post["description"];
        return typeof d === "string" ? d : "";
      }
    throw new Error(`no operation ${id}`);
  };
  for (const id of ["version.restore", "branch.merge", "library.publish", "library.unpublish"]) {
    const d = describe(id);
    assert.doesNotMatch(d, /Needs FIGMA_ACCESS_TOKEN/, id);
    assert.match(d, /[Ww]ithout a token/, id);
  }
  assert.match(describe("library.acceptUpdates"), /restMode no-token also with a token, the plan gives NEEDS_TOKEN/);
  // the identity guard of a restore without a token runs only for a journaled version.
  assert.match(describe("version.restore"), /With no such version id, or more than one, there is no identity guard/);
  assert.match(describe("version.restore"), /exactly one version id with this exact title for the target file/);
  // The code verifies format 2 and 3 digests (src/version-vars.ts journaledByTitle).
  assert.doesNotMatch(describe("version.restore"), /in the current digest format/);
  assert.match(describe("version.restore"), /in digest format 3 or in format 2 of earlier builds/);
  assert.match(describe("version.restore"), /same-name collections, variables or styles/);
  assert.match(describe("version.restore"), /verified only when that journal line also has a document digest/);
});

// The test runner passed the user's FIGMA_HEADLESS_CLI_REST_MODE to the tests; with "token", a test that
// expects the default mode "auto" failed.
test("the tests run with restMode auto, whatever the user's environment has", async () => {
  assert.equal(process.env["FIGMA_HEADLESS_CLI_REST_MODE"], "auto");
  const { config } = await import("../src/config.ts");
  assert.equal(config().restMode, "auto");
});

// CHANGELOG.md said "protocol: 2" while the daemon has protocol 3, so an
// integration that sent the header with 2 got CONFIG_MISMATCH.
test("CHANGELOG and clients.md name the protocol of the daemon", async () => {
  const { DAEMON_PROTOCOL } = await import("../src/daemon-file.ts");
  const log = read("CHANGELOG.md");
  const line = log.split("\n").find((l) => l.includes("The daemon file has `protocol:"));
  assert.ok(line !== undefined, "the CHANGELOG line of the daemon protocol");
  assert.match(line, new RegExp(`\`protocol: ${DAEMON_PROTOCOL}\``));
  assert.match(read("docs/clients.md"), new RegExp(`protocol of the daemon \\(now \`${DAEMON_PROTOCOL}\`\\)`));
});

// NO-TOKEN.md listed the audit tools and figma_generate_component_doc under
// "What works without a token", but the daemon refuses them before the call (NEEDS_TOKEN, compat/src/ops.ts).
test("each bridge tool that needs a token is in the NEEDS_TOKEN table of NO-TOKEN.md, not in the works table", () => {
  const doc = read("docs/NO-TOKEN.md");
  const works = doc.slice(doc.indexOf("## What works without a token"), doc.indexOf("## What needs a token"));
  const needs = doc.slice(doc.indexOf("## What needs a token"), doc.indexOf("## Limits"));
  for (const t of [
    "figma_audit_design_system",
    "figma_audit_design_system_report",
    "ds_dashboard_refresh",
    "figma_generate_component_doc",
  ]) {
    assert.doesNotMatch(works, new RegExp(`\`${t}\``), t);
    assert.match(needs, new RegExp(`\`${t}\``), t);
  }
});

// Every tool of REST_ONLY_TOOLS (refused before the call without a token) is in the NEEDS_TOKEN table.
test("every REST_ONLY_TOOLS entry is in the NEEDS_TOKEN table of NO-TOKEN.md", async () => {
  const { REST_ONLY_TOOLS } = await import("../compat/src/ops.ts");
  const doc = read("docs/NO-TOKEN.md");
  const needs = doc.slice(doc.indexOf("## What needs a token"), doc.indexOf("## Limits"));
  const works = doc.slice(doc.indexOf("## What works without a token"), doc.indexOf("## What needs a token"));
  for (const t of Object.keys(REST_ONLY_TOOLS)) {
    assert.match(needs, new RegExp(`\`${t}\``), t);
    assert.doesNotMatch(works, new RegExp(`\`${t}\``), t);
  }
});

// START.md said "use a main file" without a token while work files are blocked; the core refuses
// every key that is not a scratch key (src/policy.ts assertNotWorkBranch).
test("START.md names scratchKeys as the only files without a token while work files are blocked", () => {
  const start = read("docs/START.md");
  assert.doesNotMatch(start, /use a main file/);
  assert.match(start, /only a file of `scratchKeys`/);
});

// The guides said that the digest of version save --snapshot covers
// the local variables, but EXPORT_DIGEST (journaled formula) has no override values of extended collections, so such a
// change between the version and the snapshot gives no BUSY. Both guides state this limit.
test("both guides state that the snapshot digest does not cover overrides of extended collections", () => {
  for (const rel of ["docs/START.md", "docs/operations.md"])
    assert.match(read(rel), /override values of extended variable collections/, rel);
});

// CHANGELOG said "each version that the tool saves has a unique
// title", but `version save --title` saves the given title as it is. The client guide said that `call` ignores other
// options, but it refuses them (src/cli.ts).
test("the docs state the title rule of version save and the options of call", () => {
  const log = read("CHANGELOG.md");
  assert.doesNotMatch(log, /Each version that the tool saves has a unique title/);
  assert.match(read("docs/operations.md"), /give a new `--title` for each run/);
  const clients = read("docs/clients.md");
  assert.doesNotMatch(clients, /The `call` form ignores the other options/);
  assert.match(clients, /The `call` form refuses other options/);
});

// CHANGELOG said that the action does not run after the client left, but a gate confirm
// checks the client only before its version save (src/versioning.ts saveOrFail) and then clicks.
test("CHANGELOG states that a gate click after the saved backup version still runs when the client left", () => {
  const text = read("CHANGELOG.md");
  assert.doesNotMatch(
    text,
    /closed its connection \(for example the CLI timed out\): `VERSION_FAILED`, the action does not run\./,
  );
  assert.match(
    text,
    /a gate confirm whose client leaves after its backup version was saved still checks the plan again and clicks/,
  );
  assert.match(text, /A write script does not start after the client left either \(`BUSY`\)/);
});
