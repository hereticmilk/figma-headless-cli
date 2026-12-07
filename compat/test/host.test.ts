// Test isolation first (own state, test config): also for a direct node --test run.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import { buildHostInstall, patchUiHtml, UI_PORT_END, UI_PORT_START, uiUrlAllowed } from "../src/host.ts";
import { pluginFile } from "../src/upstream.ts";

type Msg = Record<string, unknown>;

/** A fake page: vm context with a fake `figma`, then the host install of the REAL code.js of the pinned package. */
async function loadHost() {
  const calls: string[] = [];
  const page = { id: "0:1", name: "Page 1", selection: [] as unknown[], type: "PAGE", children: [] };
  const figma = {
    editorType: "figma",
    fileKey: "TESTKEY000000000000000",
    mixed: Symbol("mixed"),
    root: { name: "fake file", children: [page], type: "DOCUMENT", id: "0:0" },
    currentPage: page,
    viewport: { center: { x: 0, y: 0 }, zoom: 1 },
    variables: {
      getLocalVariablesAsync: () => Promise.resolve([]),
      getLocalVariableCollectionsAsync: () => Promise.resolve([]),
    },
    loadAllPagesAsync: () => Promise.resolve(),
    on: () => undefined,
    getNodeByIdAsync: () => Promise.resolve(null),
    createFrame: () => {
      calls.push("createFrame");
      return { id: "1:1" };
    },
    ui: {},
    showUI: () => calls.push("realShowUI"),
    clientStorage: { setAsync: () => calls.push("realClientStorage") },
  };
  const realConsole = {
    log: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
  };
  const consoleLog = realConsole.log;
  const ctx = vm.createContext({ figma, console: realConsole, setTimeout, clearTimeout, btoa, atob });
  const body = buildHostInstall(pluginFile("code.js"));
  const out = (await vm.runInContext(`(async (figma) => {${body}\n})(globalThis.figma)`, ctx)) as Msg;
  const host = vm.runInContext("globalThis.__figmaCompatHost", ctx) as {
    dispatch(m: Msg, mode: string): Promise<Msg[]>;
    drain(): Msg[];
    state(): Msg;
  };
  return { out, host, calls, ctx, realConsole, consoleLog };
}

void test("host: the real code.js of 2.5.1 loads with the shim and sets its message handler", async () => {
  const h = await loadHost();
  assert.equal(h.out["installed"], true);
  assert.equal(h.out["loadError"], null);
  assert.equal(h.host.state()["handler"], true);
  assert.equal(h.host.state()["mode"], "read");
});

void test("host: code.js gets its own console; the page console stays the same object methods", async () => {
  const h = await loadHost();
  assert.equal(h.realConsole.log, h.consoleLog);
});

void test("host: showUI, ui and clientStorage of the page are not used (plugin-only parts come from the shim)", async () => {
  const h = await loadHost();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(!h.calls.includes("realShowUI"));
  assert.ok(!h.calls.includes("realClientStorage"));
  const msgs = h.host.drain();
  assert.ok(msgs.some((m) => m["__compat"] === "showUI" && m["count"] === 1));
  assert.ok(msgs.some((m) => m["type"] === "VARIABLES_DATA"));
});

void test("host: GET_FILE_INFO goes through code.js and answers GET_FILE_INFO_RESULT with the file key", async () => {
  const h = await loadHost();
  h.host.drain();
  const msgs = await h.host.dispatch({ type: "GET_FILE_INFO", requestId: "r1" }, "read");
  const r = msgs.find((m) => m["type"] === "GET_FILE_INFO_RESULT");
  assert.ok(r);
  assert.equal(r["requestId"], "r1");
  assert.equal((r["fileInfo"] as Msg)["fileKey"], "TESTKEY000000000000000");
});

void test("host: in read mode a write call of a script is rejected by the core membrane, in write mode it runs", async () => {
  const h = await loadHost();
  const code = "figma.createFrame(); return 1;";
  const rd = await h.host.dispatch({ type: "EXECUTE_CODE", requestId: "r2", code, timeout: 1000 }, "read");
  const r1 = rd.find((m) => m["type"] === "EXECUTE_CODE_RESULT");
  assert.equal(r1?.["success"], false);
  assert.match(String(r1?.["error"]), /WRITE_REJECTED/);
  assert.ok(!h.calls.includes("createFrame"));
  const wr = await h.host.dispatch({ type: "EXECUTE_CODE", requestId: "r3", code, timeout: 1000 }, "write");
  const r2 = wr.find((m) => m["type"] === "EXECUTE_CODE_RESULT");
  assert.equal(r2?.["success"], true);
  assert.deepEqual(
    h.calls.filter((c) => c === "createFrame"),
    ["createFrame"],
  );
  assert.equal(h.host.state()["mode"], "read", "back to read after the write command");
});

void test("host: a second install in the same page does nothing", async () => {
  const h = await loadHost();
  const again = (await vm.runInContext(
    `(async (figma) => {${buildHostInstall("throw new Error('must not run')")}\n})(globalThis.figma)`,
    h.ctx,
  )) as Msg;
  assert.equal(again["installed"], false);
});

void test("patchUiHtml: one port, parent shim first, refuses a changed ui.html", () => {
  const html = pluginFile("ui.html");
  const p = patchUiHtml(html, 9461);
  assert.ok(p.includes("var WS_PORT_RANGE_START = 9461;"));
  assert.ok(p.includes("var WS_PORT_RANGE_END = 9461;"));
  assert.ok(!p.includes(UI_PORT_START));
  assert.ok(!p.includes(UI_PORT_END));
  assert.ok(p.indexOf("window.parent = {") < p.indexOf("<style>"));
  assert.throws(() => patchUiHtml(html.replace(UI_PORT_START, ""), 9461), /expected 1/);
  assert.throws(() => patchUiHtml(`${html}${UI_PORT_END}`, 9461), /expected 1/);
});

void test("uiUrlAllowed: only localhost or 127.0.0.1 on our port and scheme", () => {
  assert.ok(uiUrlAllowed("ws://localhost:9461", 9461, ["ws:"]));
  assert.ok(uiUrlAllowed("http://127.0.0.1:9461/health", 9461, ["http:"]));
  assert.ok(!uiUrlAllowed("ws://localhost:9223", 9461, ["ws:"]));
  assert.ok(!uiUrlAllowed("ws://example.com:9461", 9461, ["ws:"]));
  assert.ok(!uiUrlAllowed("wss://figma-console-mcp.southleft.com", 9461, ["ws:"]));
  assert.ok(!uiUrlAllowed("http://localhost:9461/health", 9461, ["ws:"]));
  assert.ok(!uiUrlAllowed("ws://u:p@localhost:9461", 9461, ["ws:"]));
  assert.ok(!uiUrlAllowed("not a url", 9461, ["ws:"]));
});
