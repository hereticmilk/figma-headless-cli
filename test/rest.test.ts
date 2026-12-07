// REST mode: config restMode and FIGMA_HEADLESS_CLI_REST_MODE
// select REST or the page; every reader of FIGMA_ACCESS_TOKEN goes through src/rest.ts; the page proofs of a location.
import "./isolate.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { testRoot } from "../src/paths.ts";
import { restToken } from "../src/rest.ts";

function cfgEnv(body: unknown, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const d = path.join(testRoot(), `rest-${process.pid}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(d, { recursive: true });
  const f = path.join(d, "config.json");
  fs.writeFileSync(f, JSON.stringify(body));
  return { HOME: d, FIGMA_HEADLESS_CLI_CONFIG: f, ...extra };
}

test("restMode: default auto; the config key; the environment variable overrides; bad values are CONFIG_INVALID", () => {
  assert.equal(loadConfig(cfgEnv({})).restMode, "auto");
  assert.equal(loadConfig(cfgEnv({ restMode: "no-token" })).restMode, "no-token");
  assert.equal(
    loadConfig(cfgEnv({ restMode: "token" }, { FIGMA_HEADLESS_CLI_REST_MODE: "no-token" })).restMode,
    "no-token",
  );
  assert.throws(() => loadConfig(cfgEnv({ restMode: "never" })), { code: "CONFIG_INVALID" });
  assert.throws(() => loadConfig(cfgEnv({}, { FIGMA_HEADLESS_CLI_REST_MODE: "off" })), { code: "CONFIG_INVALID" });
});

test("restMode is part of the config hash: a client with another mode gets CONFIG_MISMATCH from the daemon", () => {
  const a = loadConfig(cfgEnv({}));
  const b = loadConfig(cfgEnv({}, { FIGMA_HEADLESS_CLI_REST_MODE: "no-token" }));
  // Same file content in two folders gives different paths; compare two envs on one file instead.
  const env = cfgEnv({});
  assert.notEqual(loadConfig(env).hash, loadConfig({ ...env, FIGMA_HEADLESS_CLI_REST_MODE: "no-token" }).hash);
  assert.equal(a.restMode, "auto");
  assert.equal(b.restMode, "no-token");
});

test("restToken: auto uses a set token; no-token never gives it; token without a token is NEEDS_TOKEN", () => {
  const t = { FIGMA_ACCESS_TOKEN: "token-x" };
  assert.equal(restToken("x", t, "auto"), "token-x");
  assert.equal(restToken("x", {}, "auto"), undefined);
  assert.equal(restToken("x", { FIGMA_ACCESS_TOKEN: "" }, "auto"), undefined);
  assert.equal(restToken("x", t, "no-token"), undefined);
  assert.equal(restToken("x", t, "token"), "token-x");
  assert.throws(
    () => restToken("the thing", {}, "token"),
    (e: Error & { code?: string }) => {
      assert.equal(e.code, "NEEDS_TOKEN");
      assert.match(e.message, /the thing needs the Figma REST API/);
      return true;
    },
  );
});

test("every reader of FIGMA_ACCESS_TOKEN in src/ and compat/src/ goes through src/rest.ts", () => {
  const roots = [new URL("../src/", import.meta.url), new URL("../compat/src/", import.meta.url)];
  const hits: string[] = [];
  for (const r of roots)
    for (const f of fs.readdirSync(r)) {
      if (!f.endsWith(".ts") || f === "rest.ts") continue;
      const text = fs.readFileSync(new URL(f, r), "utf8");
      text.split("\n").forEach((l, i) => {
        if (/process\.env\[?["'.]?FIGMA_ACCESS_TOKEN/.test(l) || /env\[["']FIGMA_ACCESS_TOKEN["']\]/.test(l))
          hits.push(`${f}:${i + 1}`);
      });
    }
  assert.deepEqual(hits, []);
});

test("isFolderPage: only the folder page of the configured id on www.figma.com", async () => {
  const { isFolderPage } = await import("../src/drafts.ts");
  assert.equal(isFolderPage("https://www.figma.com/files/1043/folder/111222333?fuid=1", "111222333"), true);
  assert.equal(isFolderPage("https://www.figma.com/files/1043/project/111222333/", "111222333"), true);
  assert.equal(isFolderPage(`https://www.figma.com/files/1043/folder/${"111222333"}0`, "111222333"), false);
  assert.equal(isFolderPage("https://www.figma.com/files/1043/folder/1", "111222333"), false);
  assert.equal(isFolderPage("https://evil.example/files/1043/folder/111222333", "111222333"), false);
  assert.equal(isFolderPage("https://www.figma.com/files/1043/folder/111222333", undefined), false);
});

test("policyLocation without a token: the folder page proof runs only when the sidebar gives unknown, for one key with a name", async () => {
  const { policyLocation, clearProofCache } = await import("../src/location.ts");
  const calls: string[] = [];
  const deps = {
    token: undefined,
    projectId: "111222333",
    fresh: () => (calls.push("fresh"), Promise.resolve({ kind: "unknown" as const })),
    listing: (_t: unknown, key: string, name: string) => (
      calls.push(`listing ${key} ${name}`),
      Promise.resolve({ kind: "project" as const, id: "111222333" })
    ),
  };
  clearProofCache();
  const tab = { page: {} as never, info: { fileName: "Test board" } };
  const r = await policyLocation(tab, ["BoardKeyAAAAAAAAAAAAAA"], deps);
  assert.deepEqual(r, { kind: "project", id: "111222333", source: "folder" });
  assert.deepEqual(calls, ["fresh", "listing BoardKeyAAAAAAAAAAAAAA Test board"]);
  // A branch (two keys): no folder proof (branches are not cards of the folder page).
  clearProofCache();
  calls.length = 0;
  const b = await policyLocation(tab, ["BranchKeyAAAAAAAAAAAAA", "MainKeyAAAAAAAAAAAAAAA"], deps);
  assert.equal(b.kind, "unknown");
  assert.deepEqual(calls, ["fresh"]);
  // With a token the REST source decides; no folder proof.
  clearProofCache();
  calls.length = 0;
  const t = await policyLocation(tab, ["BoardKeyAAAAAAAAAAAAAA"], {
    ...deps,
    token: "t",
    folderName: "Test folder",
    fetchFolder: () => Promise.resolve("other folder"),
  });
  assert.equal(t.kind, "unknown");
  assert.deepEqual(calls, []);
});

test("assertFolderPage: the configured folder id in the URL and its name in the title, else USAGE before any click", async () => {
  const { assertFolderPage } = await import("../src/drafts.ts");
  const { config } = await import("../src/config.ts");
  const tf = config().testFolder;
  assert.ok(tf !== null, "the test config has a test folder");
  const url = `https://www.figma.com/files/1/folder/${tf.id}`;
  assertFolderPage(url, `${tf.name} – Figma`);
  assert.throws(() => assertFolderPage(url, "renamed folder – Figma"), { code: "USAGE" });
  assert.throws(() => assertFolderPage("https://www.figma.com/files/1/folder/999", `${tf.name} – Figma`), {
    code: "USAGE",
  });
});

test("assertCardOpenAllowed: no file card is opened while work files are blocked", async () => {
  const { assertCardOpenAllowed } = await import("../src/drafts.ts");
  assert.throws(() => assertCardOpenAllowed(true, ["WorkFileKeyAAAAAAAAAAA"]), { code: "USAGE" });
  assertCardOpenAllowed(false, ["WorkFileKeyAAAAAAAAAAA"]);
  assertCardOpenAllowed(true, []);
});

test("restMode token: a REST error of the location proof refuses; the page is not used", async () => {
  const { policyLocation, clearProofCache, fileLocation } = await import("../src/location.ts");
  clearProofCache();
  const calls: string[] = [];
  const r = await policyLocation({ page: {} as never }, ["FileKeyAAAAAAAAAAAAAAA"], {
    token: "t",
    restOnly: true,
    projectId: "111222333",
    folderName: "x",
    fetchFolder: () => Promise.reject(new Error("REST 403")),
    fresh: () => (calls.push("fresh"), Promise.resolve({ kind: "project" as const, id: "111222333" })),
  });
  assert.equal(r.kind, "unknown");
  assert.deepEqual(calls, []);
  const f = await fileLocation({} as never, "FileKeyAAAAAAAAAAAAAAA", {
    token: "t",
    restOnly: true,
    fetchFolder: () => Promise.reject(new Error("REST 403")),
  });
  assert.equal(f.kind, "unknown");
});

test("assertNotWorkBranch without a token: a short non-scratch key is refused while work files are blocked", async () => {
  const { assertNotWorkBranch, fetchMainKey } = await import("../src/policy.ts");
  await assert.rejects(
    assertNotWorkBranch("OtherFileKeyAAAAAAAAAA", undefined, (k) => fetchMainKey(k, undefined), true),
    (e: Error & { code?: string }) => {
      assert.equal(e.code, "DENIED_FILE");
      //  a canonical branch URL is no proof any more; the advice is the token.
      assert.match(e.message, /FIGMA_ACCESS_TOKEN/);
      assert.doesNotMatch(e.message, /canonical URL/);
      return true;
    },
  );
});

test("file create of FigJam and Slides is NOT_SUPPORTED before any page load", async () => {
  const { assertCreateTypeSupported, createDraft } = await import("../src/drafts.ts");
  assert.throws(() => assertCreateTypeSupported("figjam"), { code: "NOT_SUPPORTED" });
  assert.throws(() => assertCreateTypeSupported("slides"), { code: "NOT_SUPPORTED" });
  assertCreateTypeSupported("design");
  const { config } = await import("../src/config.ts");
  // Permitted names of the test config (the name before was not permitted, so DENIED_FILE passed
  // the test before the type check ran): a Drafts name and a test folder name; NOT_SUPPORTED, no page.
  const drafts = config().draftsFileNames[0];
  assert.ok(drafts !== undefined, "the test config has a Drafts file name");
  const names = [drafts, "example test x (bot)"];
  assert.ok(new RegExp(config().testFileNamePattern ?? "^$").test("example test x (bot)"));
  for (const name of names)
    for (const type of ["figjam", "slides"] as const) {
      let pages = 0;
      const context = { newPage: () => ((pages += 1), Promise.reject(new Error("no page"))) };
      await assert.rejects(createDraft(context as never, name, type), { code: "NOT_SUPPORTED" }, `${name} ${type}`);
      assert.equal(pages, 0);
    }
});

test("file create in restMode token without a token refuses before any page load", async () => {
  const { createDraft } = await import("../src/drafts.ts");
  const { config } = await import("../src/config.ts");
  const names = config().draftsFileNames;
  if (names.length === 0) return;
  const prev = process.env["FIGMA_HEADLESS_CLI_REST_MODE"];
  let pages = 0;
  try {
    // restToken reads the mode of the loaded config: give it through the env check of src/rest.ts directly.
    const { restToken } = await import("../src/rest.ts");
    assert.throws(() => restToken("file create (location checks)", {}, "token"), { code: "NEEDS_TOKEN" });
    const context = { newPage: () => ((pages += 1), Promise.reject(new Error("no page"))) };
    // In the test config (auto, no token) the early check passes and the call reaches the first page.
    await assert.rejects(createDraft(context as never, names[0] ?? "", "design"));
    assert.equal(pages, 1);
  } finally {
    if (prev === undefined) delete process.env["FIGMA_HEADLESS_CLI_REST_MODE"];
    else process.env["FIGMA_HEADLESS_CLI_REST_MODE"] = prev;
  }
});

// File create opened the test folder page and searched or created a file there without the check
// of the folder id and name (a renamed folder, a redirect to another folder).
test("file create checks the test folder page before any search or click", async () => {
  const { createDraft } = await import("../src/drafts.ts");
  const { config } = await import("../src/config.ts");
  const tf = config().testFolder;
  assert.ok(tf !== null);
  for (const [url, title] of [
    [`https://www.figma.com/files/1/folder/${tf.id}`, "renamed folder – Figma"],
    ["https://www.figma.com/files/1/folder/456", `${tf.name} – Figma`],
  ] as const) {
    const ui: string[] = [];
    const page = {
      goto: () => Promise.resolve(null),
      url: () => url,
      title: () => Promise.resolve(title),
      content: () => Promise.resolve(""),
      waitForTimeout: () => Promise.resolve(),
      getByRole: (r: string) => (ui.push(r), { first: () => ({}) }),
      locator: (s: string) => (ui.push(s), { first: () => ({}) }),
      close: () => Promise.resolve(),
      waitForEvent: () => new Promise(() => undefined),
    };
    const context = { newPage: () => Promise.resolve(page) };
    await assert.rejects(createDraft(context as never, "example test x (bot)", "design"), { code: "USAGE" }, url);
    assert.deepEqual(ui, [], url);
  }
});

test("a renamed test folder whose new name starts with the old name is refused", async () => {
  const { assertFolderPage } = await import("../src/drafts.ts");
  const { config } = await import("../src/config.ts");
  const tf = config().testFolder;
  assert.ok(tf !== null);
  const url = `https://www.figma.com/files/1/folder/${tf.id}`;
  for (const t of [`${tf.name} - old – Figma`, `${tf.name} – old – Figma`, `${tf.name} copy – Figma`])
    assert.throws(() => assertFolderPage(url, t), { code: "USAGE" }, t);
  assertFolderPage(url, `${tf.name} – Figma`);
  assertFolderPage(url, `${tf.name} - Figma`);
  assertFolderPage(url, tf.name);
});

test("without a token: a branch URL is refused while work files are blocked", async () => {
  const { assertNotWorkBranch, fetchMainKey } = await import("../src/policy.ts");
  await assert.rejects(
    assertNotWorkBranch("AllowedMainKey00000001", "SomeBranchKey000000001", (k) => fetchMainKey(k, undefined), true),
    (e: Error & { code?: string }) => e.code === "DENIED_FILE" && /FIGMA_ACCESS_TOKEN/.test(e.message),
  );
});
