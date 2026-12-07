// Figma file keys and the user:pw URL in this file are test data, not secrets (a file key is a public link id); lines are marked gitleaks:allow.
// Sample outputs of the implemented commands, written by hand from spec/main.tsp (not copied from a run).
const meta = {
  durationMs: 4210,
  browser: { channel: "chrome", headless: true, version: "158.0.8127.91" },
  peakRssMiB: 812.4,
};
const file = {
  fileKey: "WorkKitAAAAAAAAAAAAAAA", // gitleaks:allow
  isBranch: false,
  fileName: "Test file A",
  editorType: "design",
  loadMs: 6400,
  finalUrl: "https://www.figma.com/design/WorkKitAAAAAAAAAAAAAAA/Test-file-A",
};

export const VALID: [string, unknown][] = [
  [
    "auth.login",
    {
      ok: true,
      command: "auth.login",
      data: { loggedIn: true, waitedMs: 41000 },
      meta: { ...meta, browser: { channel: "chrome", headless: false } },
    },
  ],
  [
    "auth.status",
    {
      ok: true,
      command: "auth.status",
      data: {
        loggedIn: true,
        finalPath: "/files/recent",
        toolHome: "/example/user/.figma-headless-cli",
        configFile: null,
      },
      meta,
    },
  ],
  [
    "auth.status",
    {
      ok: true,
      command: "auth.status",
      data: {
        loggedIn: false,
        finalPath: "/login",
        toolHome: "/x",
        configFile: "/example/user/.config/figma-headless-cli/config.json",
      },
      meta,
    },
  ],
  ["file.open", { ok: true, command: "file.open", data: file, meta }],
  [
    "file.open",
    {
      ok: true,
      command: "file.open",
      data: { ...file, fileKey: "WorkFileBBBBBBBBBBBBBB", branchKey: "WorkFileBranchCCCCCCCC", isBranch: true }, // gitleaks:allow
      meta,
    },
  ],
  [
    "screenshot",
    {
      ok: true,
      command: "screenshot",
      data: { path: "/x/shots/k.png", bytes: 123456, widthPx: 1600, heightPx: 1000, via: "viewport", file },
      meta,
    },
  ],
  [
    "plugin.eval",
    {
      ok: true,
      command: "plugin.eval",
      data: {
        reachedVia: "main-world",
        result: { collections: [{ name: "Platform", modes: ["iOS"] }] },
        evalMs: 120,
        class: "read",
        localChanges: 0,
      },
      meta,
    },
  ],
  [
    "plugin.eval",
    {
      ok: true,
      command: "plugin.eval",
      data: {
        reachedVia: "main-world",
        result: null,
        evalMs: 5,
        class: "write",
        localChanges: 3,
        journal: { file: "/x/2026-12-03.jsonl", versionId: "123" },
      },
      meta,
    },
  ],
  [
    "branch.changes",
    {
      ok: true,
      command: "branch.changes",
      data: {
        file,
        listAvailable: true,
        items: [{ name: "Dropdown", kind: "Component", change: "Edited" }],
        screenshot: "/x/b.png",
        fragile: true,
        notes: ["Opened."],
      },
      meta,
    },
  ],
  [
    "file.open",
    { ok: false, command: "file.open", error: { code: "NOT_LOGGED_IN", message: "Figma shows the login page." }, meta },
  ],
  [
    "file.open",
    {
      ok: false,
      command: "file.open",
      error: { code: "URL_REJECTED", message: "Host evil.example is not permitted." },
    },
  ],
  [
    "plugin.eval",
    {
      ok: false,
      command: "plugin.eval",
      error: {
        code: "PLUGIN_API_UNAVAILABLE",
        message: "No Plugin API.",
        details: { mainWorld: [{ type: "undefined" }], frames: [] },
      },
      meta,
    },
  ],
];

export const VALID_STAGE2: [string, unknown][] = [
  // Meta as the daemon builds it (queuedMs was missing in the schema).
  [
    "file.open",
    {
      ok: true,
      command: "file.open",
      data: file,
      meta: { ...meta, daemon: true, warm: true, multiplayerFrames: 0, queuedMs: 0 },
    },
  ],
  [
    "session.status",
    {
      ok: true,
      command: "session.status",
      data: {
        running: true,
        pid: 4242,
        startedAt: "2026-12-03T12:00:00Z",
        idleStopSec: 900,
        tabs: [
          {
            fileKey: "ScratchKey00000000000A",
            fileName: "example scratch (bot)",
            openedAt: "2026-12-03T12:00:01Z",
            lastUsedAt: "2026-12-03T12:01:00Z",
            queued: 0,
          },
        ],
        rssMiB: 900.5,
      },
      meta: { ...meta, daemon: true },
    },
  ],
  ["session.stop", { ok: true, command: "session.stop", data: { stopped: true }, meta: { ...meta, daemon: true } }],
  [
    "variables.setValues",
    {
      ok: true,
      command: "variables.setValues",
      data: {
        written: 899,
        already: 1,
        conflict: 0,
        failed: 0,
        problems: [],
        localChanges: 0,
        journal: { file: "/j/2026-12-03.jsonl", versionId: "99" },
      },
      meta: { ...meta, warm: true },
    },
  ],
  [
    "branch.merge",
    {
      ok: true,
      command: "branch.merge",
      data: {
        step: "plan",
        action: "branch.merge",
        fileKey: "ScratchKey00000000000A",
        fileName: "f",
        confirmCode: "0A1B2C3D4E",
        expiresAt: "2026-12-03T12:15:00Z",
        summary: "2 changes",
        items: [{ name: "Frame", change: "Added" }],
        bindHash: "3f2a9c0d1e4b5a6978c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2",
        screenshot: "/s.png",
        fragile: true,
        notes: [],
        journal: { file: "/j.jsonl" },
      },
      meta,
    },
  ],
  [
    "version.restore",
    {
      ok: true,
      command: "version.restore",
      data: {
        step: "confirm",
        action: "version.restore",
        fileKey: "ScratchKey00000000000A",
        done: true,
        fragile: true,
        notes: [],
        journal: { file: "/j.jsonl" },
      },
      meta,
    },
  ],
  [
    "file.open",
    { ok: false, command: "file.open", error: { code: "DENIED_FILE", message: "File key is on the deny list." } },
  ],
  [
    "plugin.eval",
    {
      ok: false,
      command: "plugin.eval",
      error: { code: "READ_VIOLATION", message: "changed", details: { localChanges: 1, undone: true } },
    },
  ],
];

export const INVALID: [string, unknown, string][] = [
  ["file.open", { ok: true, command: "file.open", data: { ...file, extra: 1 }, meta }, "extra property in data"],
  ["file.open", { ok: true, command: "file.open", data: { ...file, loadMs: undefined }, meta }, "missing loadMs"],
  [
    "file.open",
    { ok: true, command: "file.open", data: { ...file, finalUrl: "https://evil.example/x" }, meta },
    "foreign finalUrl",
  ],
  [
    "file.open",
    { ok: true, command: "file.open", data: { ...file, editorType: "whiteboard" }, meta },
    "unknown editorType",
  ],
  [
    "auth.status",
    {
      ok: true,
      command: "auth.status",
      data: { loggedIn: true, finalPath: "/files", toolHome: "/x", configFile: null, email: "a@b.c" },
      meta,
    },
    "e-mail field",
  ],
  [
    "auth.login",
    { ok: true, command: "auth.login", data: { loggedIn: false, waitedMs: 1 }, meta },
    "login result false",
  ],
  [
    "plugin.eval",
    {
      ok: true,
      command: "plugin.eval",
      // All required fields present: only reachedVia is wrong.
      data: { reachedVia: "worker", result: 1, evalMs: 1, class: "read", localChanges: 0 },
      meta,
    },
    "unknown reachedVia",
  ],
  ["file.open", { ok: false, command: "file.open", error: { code: "OOPS", message: "x" } }, "unknown error code"],
  [
    "branch.merge",
    {
      ok: true,
      command: "branch.merge",
      data: {
        step: "plan",
        action: "branch.merge",
        fileKey: "ScratchKey00000000000A",
        fileName: "f",
        expiresAt: "2026-12-03T12:15:00Z",
        summary: "s",
        items: [],
        screenshot: "/s.png",
        fragile: true,
        notes: [],
        journal: { file: "/j" },
      },
      meta,
    },
    "gate plan without confirmCode",
  ],
  [
    "variables.setValues",
    {
      ok: true,
      command: "variables.setValues",
      data: { written: 1, already: 0, conflict: 0, failed: 0, problems: [], localChanges: 0 },
      meta,
    },
    "write result without journal",
  ],
  [
    "file.open",
    {
      ok: true,
      command: "file.open",
      data: file,
      meta: { durationMs: 1, browser: { channel: "firefox", headless: true } },
    },
    "unknown channel",
  ],
];
