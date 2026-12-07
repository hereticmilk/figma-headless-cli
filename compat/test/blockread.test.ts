// With blockWorkFiles true, a bridge tool must not read a work file through its own
// fileUrl / fileKey (REST tools such as figma_get_file_data skip figma_navigate).
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { testRoot } from "../../src/paths.ts";

void test("blockWorkFiles: bridge tool targets that name a work file (key, URL, branch) are refused before the call", () => {
  const dir = path.join(testRoot(), `blockread-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const cfg = path.join(dir, "config.json");
  fs.writeFileSync(cfg, JSON.stringify({ workFiles: { WorkFileKeyAAAAAAAAAAA: "Kit" }, blockWorkFiles: true }));
  const ops = new URL("../src/ops.ts", import.meta.url).href;
  const code = `
    const { assertTargetsReadable } = await import(${JSON.stringify(ops)});
    const r = async (args, keys, resolve) => { try { await assertTargetsReadable(args, keys, resolve); return "allowed"; } catch (e) { return e.code; } };
    const other = () => Promise.resolve("OtherFileKeyBBBBBBBBBB");
    const work = () => Promise.resolve("WorkFileKeyAAAAAAAAAAA");
    console.log(JSON.stringify({
      key: await r({ fileKey: "WorkFileKeyAAAAAAAAAAA" }, ["WorkFileKeyAAAAAAAAAAA"], other),
      url: await r({ fileUrl: "https://www.figma.com/design/WorkFileKeyAAAAAAAAAAA/" }, ["WorkFileKeyAAAAAAAAAAA"], other),
      branchUrl: await r({ fileUrl: "https://www.figma.com/design/WorkFileKeyAAAAAAAAAAA/branch/BranchKeyCCCCCCCCCCCC/" }, ["BranchKeyCCCCCCCCCCCC"], other),
      shortBranch: await r({ fileKey: "BranchKeyCCCCCCCCCCCC" }, ["BranchKeyCCCCCCCCCCCC"], work),
      unproved: await r({ fileKey: "BranchKeyCCCCCCCCCCCC" }, ["BranchKeyCCCCCCCCCCCC"], () => Promise.reject(new Error("REST 403"))),
      otherFile: await r({ fileKey: "OtherFileKeyBBBBBBBBBB" }, ["OtherFileKeyBBBBBBBBBB"], other),
    }));`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    env: { ...process.env, FIGMA_HEADLESS_CLI_CONFIG: cfg },
    encoding: "utf8",
  });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "{}"), {
    key: "DENIED_FILE",
    url: "DENIED_FILE",
    branchUrl: "DENIED_FILE",
    shortBranch: "DENIED_FILE",
    unproved: "DENIED_FILE",
    otherFile: "allowed",
  });
});

void test("blockWorkFiles: every file argument of a bridge tool counts (libraryFileKey, libraryFileUrl)", () => {
  const dir = path.join(testRoot(), `blockread2-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const cfg = path.join(dir, "config.json");
  fs.writeFileSync(cfg, JSON.stringify({ workFiles: { WorkFileKeyAAAAAAAAAAA: "Kit" }, blockWorkFiles: true }));
  const ops = new URL("../src/ops.ts", import.meta.url).href;
  const code = `
    const { assertTargetsReadable } = await import(${JSON.stringify(ops)});
    const r = async (args) => { try { await assertTargetsReadable(args, [], () => Promise.resolve("OtherFileKeyBBBBBBBBBB")); return "allowed"; } catch (e) { return e.code; } };
    console.log(JSON.stringify({
      libraryFileKey: await r({ libraryFileKey: "WorkFileKeyAAAAAAAAAAA" }),
      libraryFileUrl: await r({ libraryFileUrl: "https://www.figma.com/design/WorkFileKeyAAAAAAAAAAA/" }),
      inArray: await r({ fileKeys: ["OtherFileKeyBBBBBBBBBB", "WorkFileKeyAAAAAAAAAAA"] }),
      nested: await r({ sources: [{ fileKey: "WorkFileKeyAAAAAAAAAAA" }] }),
      other: await r({ libraryFileKey: "OtherFileKeyBBBBBBBBBB" }),
    }));`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    env: { ...process.env, FIGMA_HEADLESS_CLI_CONFIG: cfg },
    encoding: "utf8",
  });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "{}"), {
    libraryFileKey: "DENIED_FILE",
    libraryFileUrl: "DENIED_FILE",
    inArray: "DENIED_FILE",
    nested: "DENIED_FILE",
    other: "allowed",
  });
});

void test("blockWorkFiles: a file that a navigation attached (proved) is readable without a new REST proof", () => {
  const dir = path.join(testRoot(), `blockread3-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const cfg = path.join(dir, "config.json");
  fs.writeFileSync(cfg, JSON.stringify({ workFiles: { WorkFileKeyAAAAAAAAAAA: "Kit" }, blockWorkFiles: true }));
  const ops = new URL("../src/ops.ts", import.meta.url).href;
  const code = `
    const { assertTargetsReadable, runBridgeTool } = await import(${JSON.stringify(ops)});
    const { assertRestLocationWorks } = await import(${JSON.stringify(new URL("../../src/drafts.ts", import.meta.url).href)});
    const noRest = () => Promise.reject(new Error("no FIGMA_ACCESS_TOKEN"));
    const r = async (args, keys, bridges) => { try { await assertTargetsReadable(args, keys, noRest, bridges); return "allowed"; } catch (e) { return e.code; } };
    console.log(JSON.stringify({

      explicitBranch: await r({
        fileUrl: "https://www.figma.com/design/OtherFileKeyBBBBBBBBBB/branch/BranchKeyCCCCCCCCCCCC/",
      }, ["BranchKeyCCCCCCCCCCCC"], []),
      explicitBranchProved: await assertTargetsReadable({
        fileUrl: "https://www.figma.com/design/OtherFileKeyBBBBBBBBBB/branch/BranchKeyCCCCCCCCCCCC/",
      }, ["BranchKeyCCCCCCCCCCCC"], (k) => Promise.resolve(k === "BranchKeyCCCCCCCCCCCC" ? "OtherFileKeyBBBBBBBBBB" : k), []).then(() => "allowed", (e) => e.code),
      attachedBranch: await r({}, ["BranchKeyCCCCCCCCCCCC"], [{ key: "BranchKeyCCCCCCCCCCCC", hostPage: { isClosed: () => false } }]),
      pendingAttachment: await r({}, ["BranchKeyCCCCCCCCCCCC"], [{ key: "BranchKeyCCCCCCCCCCCC" }]),
      closedAttachment: await r({}, ["BranchKeyCCCCCCCCCCCC"], [{ key: "BranchKeyCCCCCCCCCCCC", hostPage: { isClosed: () => true } }]),
      notAttached: await r({}, ["BranchKeyCCCCCCCCCCCC"], []),
      hiddenLibrary: await runBridgeTool({ get context() { throw new Error("runtime reached") } },
        "figma_get_library_component_by_key", { componentKey: "ComponentKeyAAAAAAAAA" })
        .then(() => "allowed", (error) => error.code ?? String(error)),
      protectedProbe: await assertRestLocationWorks(
        () => Promise.reject(new Error("a blocked API probe was attempted")), "test", ["WorkFileKeyAAAAAAAAAAA"]
      ).then(() => "allowed", (error) => error.message),
      attachedWork: await r({}, ["WorkFileKeyAAAAAAAAAAA"], [{ key: "WorkFileKeyAAAAAAAAAAA", hostPage: { isClosed: () => false } }]),
    }));`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    env: { ...process.env, FIGMA_HEADLESS_CLI_CONFIG: cfg },
    encoding: "utf8",
  });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 0, r.stderr);
  const result = JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "{}") as Record<string, unknown>;
  assert.match(String(result["protectedProbe"]), /no permitted file/);
  delete result["protectedProbe"];
  assert.deepEqual(result, {
    hiddenLibrary: "DENIED_FILE",
    // A branch URL is a claim; without a REST proof it is refused.
    explicitBranch: "DENIED_FILE",
    explicitBranchProved: "allowed",
    attachedBranch: "allowed",
    pendingAttachment: "DENIED_FILE",
    closedAttachment: "DENIED_FILE",
    notAttached: "DENIED_FILE",
    attachedWork: "DENIED_FILE",
  });
});
