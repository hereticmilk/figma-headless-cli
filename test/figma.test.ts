// Figma file keys and the user:pw URL in this file are test data, not secrets (a file key is a public link id); lines are marked gitleaks:allow.
import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { loginWindowUrls } from "../src/commands.ts";
import { CliFailure } from "../src/errors.ts";
import {
  buildFileInfo,
  fileNameFromTitle,
  isLoggedInUrl,
  judgeProbe,
  waitEditorReady,
  waitForLogin,
  type Clock,
} from "../src/figma.ts";

function fakeClock(): Clock & { t: number } {
  const c = { t: 0, now: () => c.t, sleep: async (ms: number) => void (c.t += ms) };
  return c;
}

test("logged-in URL: file browser and editors only", () => {
  assert.equal(isLoggedInUrl("https://www.figma.com/files/recent"), true);
  assert.equal(isLoggedInUrl("https://www.figma.com/design/WorkKitAAAAAAAAAAAAAAA/Kit"), true);
  assert.equal(isLoggedInUrl("https://www.figma.com/login"), false);
  assert.equal(isLoggedInUrl("https://www.figma.com/"), false);
  assert.equal(isLoggedInUrl("https://accounts.google.com/files"), false);
  assert.equal(isLoggedInUrl("about:blank"), false);
});

test("waitForLogin returns when a page reaches the app", async () => {
  const clock = fakeClock();
  const urls = ["https://www.figma.com/login"];
  setTimeout(() => undefined, 0);
  let calls = 0;
  const waited = await waitForLogin(
    () => {
      calls++;
      if (calls === 4) urls.push("https://www.figma.com/files/recent");
      return urls;
    },
    60_000,
    clock,
  );
  assert.equal(waited, 3000);
});

test("waitForLogin throws LOGIN_TIMEOUT when no login", async () => {
  const clock = fakeClock();
  await assert.rejects(
    waitForLogin(() => ["https://www.figma.com/login"], 5000, clock),
    { code: "LOGIN_TIMEOUT" },
  );
  assert.equal(clock.t, 5000);
});

test("authLogin fails fast when the owner closes the login window", async () => {
  const pages: string[] = [];
  const ctx = { pages: () => pages.map((u) => ({ url: () => u })) };
  await assert.rejects(waitForLogin(loginWindowUrls(ctx), 60_000, fakeClock()), {
    code: "LOGIN_TIMEOUT",
    message: /closed/,
  });
});

test("file name from title", () => {
  assert.equal(fileNameFromTitle("Example Design Kit – Figma"), "Example Design Kit");
  assert.equal(fileNameFromTitle("Add Dropdown footer - Figma"), "Add Dropdown footer");
  // Seen 2026-12-03: the tab title of an open branch is "⌥ <branch name>" without " – Figma".
  assert.equal(fileNameFromTitle("⌥ Add Dropdown footer"), "Add Dropdown footer");
  assert.equal(fileNameFromTitle("⌥ Add Dropdown footer – Figma"), "Add Dropdown footer");
  // Other editors have different title suffixes.
  assert.equal(fileNameFromTitle("Untitled – FigJam"), "Untitled");
  assert.equal(fileNameFromTitle("Untitled – Figma Slides"), "Untitled");
  assert.equal(fileNameFromTitle("Board X – FigJam"), "Board X");
  assert.equal(fileNameFromTitle("FigJam"), undefined);
  assert.equal(fileNameFromTitle("Figma"), undefined);
  assert.equal(fileNameFromTitle(""), undefined);
});

test("judgeProbe: login page, foreign host, ready, wait", () => {
  const login = judgeProbe({ url: "https://www.figma.com/login?cont=x", title: "Figma", canvas: false });
  assert.ok(login instanceof CliFailure && login.code === "NOT_LOGGED_IN");
  const foreign = judgeProbe({ url: "https://accounts.google.com/x", title: "", canvas: false });
  assert.ok(foreign instanceof CliFailure && foreign.code === "NAVIGATION_FAILED");
  assert.equal(
    judgeProbe({ url: "https://www.figma.com/design/abcdefghij/K", title: "K – Figma", canvas: true, uiLoaded: true }),
    "ready",
  );
  // Seen 2026-12-03 on the kit: canvas and title present while the loading bar still shows (skeleton sidebar).
  assert.equal(
    judgeProbe({ url: "https://www.figma.com/design/abcdefghij/K", title: "K – Figma", canvas: true, uiLoaded: false }),
    "wait",
  );
  assert.equal(
    judgeProbe({ url: "https://www.figma.com/design/abcdefghij/K", title: "K – Figma", canvas: false }),
    "wait",
  );
  assert.equal(judgeProbe({ url: "https://www.figma.com/design/abcdefghij/K", title: "Figma", canvas: true }), "wait");
  assert.equal(judgeProbe({ url: "about:blank", title: "", canvas: false }), "wait");
});

test("judgeProbe: a new single-page file has no page list rows; the ready Plugin API counts as loaded", () => {
  // Seen 2026-12-03 on a new draft: title "Untitled – Figma", canvas true, no row in the page list.
  const p = {
    url: "https://www.figma.com/design/abcdefghij/Untitled",
    title: "Untitled – Figma",
    canvas: true,
    uiLoaded: false,
  };
  assert.equal(judgeProbe(p), "wait");
  assert.equal(judgeProbe({ ...p, apiReady: true }), "ready");
});

test("judgeProbe: inline login wall on the file URL gives NOT_LOGGED_IN", () => {
  // Seen 2026-12-03 without a session: heading "Want to check out this file? Sign up or Log in", textbox "Email".
  const wall = judgeProbe({
    url: "https://www.figma.com/design/abcdefghij/",
    title: "Figma",
    canvas: false,
    loginWall: true,
  });
  assert.ok(wall instanceof CliFailure && wall.code === "NOT_LOGGED_IN");
});

test("judgeProbe: CloudFront block page gives NAVIGATION_FAILED at once", () => {
  // Seen 2026-12-03 for https://www.figma.com/design/<branch key>/<name> in headless Chrome: 403, this title.
  const r = judgeProbe({
    url: "https://www.figma.com/design/abcdefghij/x",
    title: "ERROR: The request could not be satisfied",
    canvas: false,
  });
  assert.ok(r instanceof CliFailure && r.code === "NAVIGATION_FAILED");
});

test("waitEditorReady throws EDITOR_TIMEOUT with evidence", async () => {
  const clock = fakeClock();
  const page = {
    url: () => "https://www.figma.com/design/abcdefghij/K",
    evaluate: async <R>() => ({ title: "Figma", canvas: false }) as R,
  };
  await assert.rejects(waitEditorReady(page, 2000, clock), (e: unknown) => {
    assert.ok(e instanceof CliFailure);
    assert.equal(e.code, "EDITOR_TIMEOUT");
    assert.deepEqual(e.details, { title: "Figma", path: "/design/abcdefghij/K", canvas: false });
    return true;
  });
});

// spike: a probe evaluate that never settles (a busy renderer) must not hold
// the open past its timeout: EDITOR_TIMEOUT (the caller closes the tab).
test("waitEditorReady ends with EDITOR_TIMEOUT when the probe evaluate hangs", async () => {
  const page = {
    url: () => "https://www.figma.com/design/abcdefghij/K",
    evaluate: <R>() => new Promise<R>(() => undefined),
  };
  const t0 = Date.now();
  await assert.rejects(
    waitEditorReady(page, 300),
    (e: unknown) => e instanceof CliFailure && e.code === "EDITOR_TIMEOUT",
  );
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
});

test("buildFileInfo for a branch URL", () => {
  const fi = buildFileInfo(
    "https://www.figma.com/design/WorkFileBBBBBBBBBBBBBB/branch/WorkFileBranchCCCCCCCC/Test-file-B?node-id=1-2",
    "Test file B – Figma",
    1234,
  );
  assert.deepEqual(fi, {
    fileKey: "WorkFileBBBBBBBBBBBBBB", // gitleaks:allow
    branchKey: "WorkFileBranchCCCCCCCC", // gitleaks:allow
    isBranch: true,
    fileName: "Test file B",
    editorType: "design",
    loadMs: 1234,
    finalUrl: "https://www.figma.com/design/WorkFileBBBBBBBBBBBBBB/branch/WorkFileBranchCCCCCCCC/Test-file-B",
  });
});

test("FigJam and Slides files are NOT_SUPPORTED on the open path, also after a redirect", async () => {
  const { assertSupportedEditor } = await import("../src/figma.ts");
  for (const u of [
    "https://www.figma.com/board/Key0000000000000000001/x",
    "https://www.figma.com/slides/Key0000000000000000001/x",
  ]) {
    assert.throws(() => assertSupportedEditor(u), { code: "NOT_SUPPORTED" });
    // A design URL that redirects to a board: the final URL decides.
    assert.throws(() => buildFileInfo(u, "x – Figma", 1), { code: "NOT_SUPPORTED" });
  }
  assert.doesNotThrow(() => assertSupportedEditor("https://www.figma.com/design/Key0000000000000000001/x"));
  assert.equal(
    buildFileInfo("https://www.figma.com/design/Key0000000000000000001/x", "x – Figma", 1).editorType,
    "design",
  );
});
