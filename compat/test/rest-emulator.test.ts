// No-token REST emulator of the bridge layer: routes of
// compat/src/rest-emulator.ts with a fake page, NEEDS_TOKEN for REST-only endpoints and tools, image files, and the
// preload compat/src/rest-shim.ts in a real child process (the request reaches the emulator, never the network).
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { toolHome } from "../../src/paths.ts";
import {
  assertRestTool,
  localImageText,
  markNeedsToken,
  newWatchRuntime,
  REST_ONLY_TOOLS,
  watchNeedsToken,
} from "../src/ops.ts";
import { emulate, emulatorFileKey, saveImages, startEmulator, type RunInOpenTab } from "../src/rest-emulator.ts";
import { KeyedQueue as WQueue } from "../../src/tabs.ts";

/** A bridge read holds the tab queue of its files; the bridge calls run one at a time (runCall). */
const wctx = { tabs: { queue: new WQueue() } };
const wserial = new WQueue();
const runCall = <T>(fn: () => Promise<T>): Promise<T> => wserial.run("call", fn);
import { emulatorUrl, imagePath } from "../src/rest-shim.ts";
import { PLACEHOLDER_TOKEN, shimFile, upstreamEnv } from "../src/upstream.ts";

const KEY = "TestFileKeyAAAAAAAAAAA";

void test("emulate: files, nodes, images and published lists route to a page read with the REST query", async () => {
  const seen: Record<string, unknown>[] = [];
  const run: RunInOpenTab = (key, params) => {
    if (key !== KEY) return Promise.resolve(undefined);
    seen.push(params);
    return Promise.resolve(
      params["op"] === "image"
        ? { images: { "1:2": Buffer.from("png").toString("base64"), "9:9": null } }
        : { ok: true },
    );
  };
  for (const url of [
    `/v1/files/${KEY}?depth=1`,
    `/v1/files/${KEY}`,
    `/v1/files/${KEY}?ids=1:2&depth=2`,
    `/v1/files/${KEY}/nodes?ids=1:2,1-3&depth=2`,
    `/v1/images/${KEY}?ids=1:2,9:9&format=svg&scale=9`,
  ]) {
    const a = await emulate("GET", url, run);
    assert.equal(a.status, 200, url);
  }
  assert.deepEqual(seen, [
    { op: "file", depth: 1, ids: null },
    { op: "file", depth: null, ids: null },
    { op: "file", depth: 2, ids: ["1:2"] },
    { op: "nodes", ids: ["1:2", "1:3"], depth: 2 },
    // scale out of 0.01..4 falls back to 1 (REST range)
    { op: "image", ids: ["1:2", "9:9"], format: "svg", scale: 1, options: {} },
  ]);
});

void test("emulate: a file without an open tab is 404 (no navigation); REST-only endpoints and ?version= are 501 NEEDS_TOKEN", async () => {
  const run: RunInOpenTab = (key) => Promise.resolve(key === KEY ? { ok: true } : undefined);
  const notOpen = await emulate("GET", "/v1/files/OtherFileKeyBBBBBBBBBB/nodes?ids=1:2", run);
  assert.equal(notOpen.status, 404);
  assert.match(JSON.stringify(notOpen.body), /not open in figma-headless-cli/);
  for (const [m, u] of [
    ["GET", `/v1/files/${KEY}/comments`],
    ["POST", `/v1/files/${KEY}/comments`],
    ["GET", `/v1/files/${KEY}/versions`],
    ["GET", `/v1/files/${KEY}/variables/local`],
    ["GET", "/v1/components/abc123"],
    ["GET", "/v1/component_sets/abc123"],
    ["GET", `/v1/files/${KEY}?version=123`],
    ["GET", "/v1/me"],
    ["DELETE", `/v1/files/${KEY}/comments/1`],
  ] as const) {
    const a = await emulate(m, u, run);
    assert.equal(a.status, 501, `${m} ${u}`);
    assert.match(JSON.stringify(a.body), /NEEDS_TOKEN/);
  }
  const noIds = await emulate("GET", `/v1/files/${KEY}/nodes`, run);
  assert.equal(noIds.status, 400);
});

void test("saveImages: files in <tool home>/images, mode 0600, readable after the emulator stops; the shim serves them", () => {
  const dir = path.join(toolHome(), "images");
  const out = saveImages(KEY, { "1:2": Buffer.from("abc").toString("base64"), "3:4": null }, "png", 2, dir);
  assert.equal(out["3:4"], null);
  const p = new URL(String(out["1:2"])).pathname;
  assert.equal(fs.readFileSync(p, "utf8"), "abc");
  assert.equal(fs.statSync(p).mode & 0o777, 0o600);
  assert.equal(imagePath(String(out["1:2"]), dir), p);
  assert.equal(imagePath("file:///etc/passwd", dir), undefined);
  assert.equal(imagePath(`file://${dir}/../x.png`, dir), undefined);
});

void test("saveImages: a home path with # and a space gives a file URL that the shim reads", () => {
  const dir = path.join(toolHome(), "Design #2 x", "images");
  const out = saveImages(KEY, { "1:2": Buffer.from("hash").toString("base64") }, "png", 1, dir);
  const url = String(out["1:2"]);
  const p = imagePath(url, dir);
  assert.ok(p !== undefined, url);
  assert.equal(fs.readFileSync(p, "utf8"), "hash");
  assert.equal(new URL(url).hash, "");
});

void test("emulatorUrl: only api.figma.com goes to the emulator", () => {
  assert.equal(
    emulatorUrl("https://api.figma.com/v1/files/K/nodes?ids=1:2", "http://127.0.0.1:9"),
    "http://127.0.0.1:9/emu/v1/files/K/nodes?ids=1:2",
  );
  assert.equal(emulatorUrl("https://www.figma.com/v1/files/K", "http://127.0.0.1:9"), undefined);
  assert.equal(emulatorUrl("https://api.figma.com.evil.example/v1", "http://127.0.0.1:9"), undefined);
  assert.equal(emulatorUrl("not a url", "http://127.0.0.1:9"), undefined);
});

void test("upstreamEnv: no-token mode never passes a real token; the emulator gets the placeholder and its address", () => {
  const stateDir = path.join(toolHome(), "compat-test", `env-${process.pid}-${Date.now()}`);
  const real = { PATH: "/bin", FIGMA_ACCESS_TOKEN: "real-token-value" };
  const emuEnv = upstreamEnv({
    env: real,
    port: 30001,
    stateDir,
    rest: { emulator: { url: "http://127.0.0.1:1", secret: "s", images: "/tmp/i" } },
  });
  assert.equal(emuEnv["FIGMA_ACCESS_TOKEN"], PLACEHOLDER_TOKEN);
  assert.equal(emuEnv["FIGMA_HEADLESS_CLI_REST_EMU_URL"], "http://127.0.0.1:1");
  const none = upstreamEnv({ env: real, port: 30001, stateDir });
  assert.equal(none["FIGMA_ACCESS_TOKEN"], undefined);
  const tok = upstreamEnv({ env: real, port: 30001, stateDir, rest: { token: "real-token-value" } });
  assert.equal(tok["FIGMA_ACCESS_TOKEN"], "real-token-value");
  assert.equal(tok["FIGMA_HEADLESS_CLI_REST_EMU_URL"], undefined);
});

void test("rest shim in a child process: api.figma.com reaches the emulator with its secret; the placeholder never leaves", async () => {
  const hits: string[] = [];
  const emu = await startEmulator((key) => {
    hits.push(key);
    return Promise.resolve(key === KEY ? { name: "fake", nodes: {} } : undefined);
  });
  try {
    const script = `
      const a = await fetch("https://api.figma.com/v1/files/${KEY}/nodes?ids=1:2", { headers: { "X-Figma-Token": "${PLACEHOLDER_TOKEN}" } });
      const b = await fetch("https://api.figma.com/v1/files/${KEY}/comments", { method: "POST", body: "{}" });
      console.log(JSON.stringify({ a: a.status, ab: await a.json(), b: b.status, bb: await b.text() }));`;
    // Async spawn: the emulator runs in this process and must answer while the child waits (spawnSync would block it).
    const r = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const c = spawn(
        process.execPath,
        ["--import", pathToFileURL(shimFile()).href, "--input-type=module", "-e", script],
        {
          env: {
            PATH: process.env["PATH"] ?? "",
            FIGMA_HEADLESS_CLI_REST_EMU_URL: emu.url,
            FIGMA_HEADLESS_CLI_REST_EMU_SECRET: emu.secret,
          },
        },
      );
      let stdout = "";
      let stderr = "";
      c.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
      c.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
      const t = setTimeout(() => c.kill(), 30_000);
      c.on("close", (status) => {
        clearTimeout(t);
        resolve({ status, stdout, stderr });
      });
    });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout.trim()) as { a: number; ab: unknown; b: number; bb: string };
    assert.equal(out.a, 200);
    assert.deepEqual(out.ab, { name: "fake", nodes: {} });
    assert.equal(out.b, 501);
    assert.match(out.bb, /NEEDS_TOKEN/);
    assert.deepEqual(hits, [KEY]);
    // A wrong secret is refused.
    const bad = await fetch(`${emu.url}/emu/v1/files/${KEY}/nodes?ids=1:2`, {
      headers: { authorization: "Bearer nope" },
    });
    assert.equal(bad.status, 401);
  } finally {
    await emu.close();
  }
});

void test("REST-only tools give NEEDS_TOKEN without a token and pass with one", () => {
  for (const tool of Object.keys(REST_ONLY_TOOLS)) {
    assert.throws(() => assertRestTool(tool, "page"), { code: "NEEDS_TOKEN" }, tool);
    assert.throws(() => assertRestTool(tool, "none"), { code: "NEEDS_TOKEN" }, tool);
    assertRestTool(tool, "token");
  }
  assertRestTool("figma_get_file_data", "page");
  for (const t of ["figma_get_comments", "figma_post_comment", "figma_delete_comment", "figma_publish_code_connect"])
    assert.ok(t in REST_ONLY_TOOLS, t);
});

void test("localImageText: a file:// image says local file, not 30 days", () => {
  const r = localImageText({
    content: [
      {
        type: "text",
        text: JSON.stringify({
          imageUrl: "file:///x/images/a.png",
          expiresIn: "30 days",
          note: "Use this image as visual reference for component development. Image URLs expire after 30 days.",
        }),
      },
    ],
  });
  const t = JSON.parse((r["content"] as { text: string }[])[0]!.text) as Record<string, string>;
  assert.match(t["expiresIn"]!, /local file/);
  assert.doesNotMatch(t["note"]!, /30 days/);
});

void test("namedFiles: target keys plus the library file of libraryFileKey and libraryFileUrl", async () => {
  const { namedFiles } = await import("../src/ops.ts");
  const m = namedFiles({ libraryFileKey: "LibraryKeyAAAAAAAAAAAA" }, ["DesignKeyAAAAAAAAAAAAA"]);
  assert.deepEqual([...m.keys()], ["DesignKeyAAAAAAAAAAAAA", "LibraryKeyAAAAAAAAAAAA"]);
  const u = "https://www.figma.com/design/LibraryKeyBBBBBBBBBBBB/Lib";
  const n = namedFiles({ libraryFileUrl: u, fileUrl: "https://www.figma.com/design/DesignKeyAAAAAAAAAAAAA/x" }, [
    "DesignKeyAAAAAAAAAAAAA",
  ]);
  // The URL is built from the keys (no name slug); a value that is not a key or a file URL is refused.
  assert.equal(n.get("LibraryKeyBBBBBBBBBBBB"), "https://www.figma.com/design/LibraryKeyBBBBBBBBBBBB/");
  assert.equal(n.get("DesignKeyAAAAAAAAAAAAA"), "https://www.figma.com/design/DesignKeyAAAAAAAAAAAAA/");
  assert.throws(() => namedFiles({ libraryFileKey: "bad key" }, []), { code: "URL_REJECTED" });
});

void test("named files are attached to the bridge (also lists)", async () => {
  const { openNamedFiles, namedFiles } = await import("../src/ops.ts");
  const attached: string[] = [];
  const rt = {
    restSource: "page",
    bridges: new Map<string, { url: string; ui: unknown }>(),
    attach: (u: string) => (attached.push(u), Promise.resolve()),
  };
  const ctx = { tabs: { list: () => [{ key: "OpenKeyAAAAAAAAAAAAAAA" }] } };
  await openNamedFiles(
    ctx as never,
    rt as never,
    { fileUrl: "https://www.figma.com/design/DesignKeyAAAAAAAAAAAAA/x" },
    ["DesignKeyAAAAAAAAAAAAA"],
  );
  assert.deepEqual(attached, ["https://www.figma.com/design/DesignKeyAAAAAAAAAAAAA/"]); // built from the key
  const m = namedFiles(
    { libraryFileKeys: ["LibAKeyAAAAAAAAAAAAAAA", "LibBKeyBBBBBBBBBBBBBBB"], libraryFileUrls: [] },
    [],
  );
  assert.deepEqual([...m.keys()], ["LibAKeyAAAAAAAAAAAAAAA", "LibBKeyBBBBBBBBBBBBBBB"]);
  const t = localImageText({
    content: [
      {
        type: "text",
        text: JSON.stringify({ imageUrl: "file:///x.png", note: "Image URL provided (valid for 30 days)." }),
      },
    ],
  });
  assert.doesNotMatch((t["content"] as { text: string }[])[0]!.text, /30 days/);
});

void test("published lists are NEEDS_TOKEN, ids keep every page, image options reach exportAsync, library reads refuse", async () => {
  const seen: Record<string, unknown>[] = [];
  const run: RunInOpenTab = (_k, p) => (seen.push(p), Promise.resolve({ images: { "1:2": "eA==" } }));
  for (const ep of ["styles", "components", "component_sets"]) {
    const a = await emulate("GET", `/v1/files/${KEY}/${ep}`, run);
    assert.equal(a.status, 501, ep);
  }
  await emulate(
    "GET",
    `/v1/images/${KEY}?ids=1:2&format=svg&svg_outline_text=false&svg_include_id=true&contents_only=true`,
    run,
  );
  assert.deepEqual(seen.at(-1)?.["options"], { contentsOnly: true, svgOutlineText: false, svgIdAttribute: true });
  assert.throws(() => assertRestTool("figma_search_components", "page", { libraryFileKey: "LibKeyAAAAAAAAAAAAAAAA" }), {
    code: "NEEDS_TOKEN",
  });
  assertRestTool("figma_search_components", "page", { query: "Button" });
  assert.throws(() => assertRestTool("figma_export_assets", "page", { output: "urls" }), { code: "NEEDS_TOKEN" });
  assertRestTool("figma_export_assets", "page", { output: "files" });
  assert.throws(() => assertRestTool("figma_get_styles", "page"), { code: "NEEDS_TOKEN" });
  const t = localImageText({
    content: [
      {
        type: "text",
        text: JSON.stringify({
          imageUrl: "file:///x.png",
          expiresIn: "30 days",
          component: { description: "Free trial (valid for 30 days)" },
          metadata: { note: "Image URL provided (valid for 30 days)." },
        }),
      },
    ],
  });
  const o = JSON.parse((t["content"] as { text: string }[])[0]!.text) as Record<string, Record<string, string>>;
  assert.equal(o["component"]?.["description"], "Free trial (valid for 30 days)");
  assert.doesNotMatch(o["metadata"]?.["note"] ?? "", /30 days/);
});

void test("/the emulator reports each NEEDS_TOKEN answer (not the variables fallback); deny-all answers every request with it", async () => {
  const seen: string[] = [];
  const run: RunInOpenTab = () => Promise.resolve({ name: "fake", nodes: {} });
  const emu = await startEmulator(run, { onNeedsToken: (m, k) => seen.push(`${m} [${String(k)}]`) });
  const deny = await startEmulator(run, {
    denyAll: true,
    onNeedsToken: (m, k) => seen.push(`deny ${m} [${String(k)}]`),
  });
  const get = async (base: string, secret: string, p: string): Promise<number> =>
    (await fetch(`${base}/emu${p}`, { headers: { authorization: `Bearer ${secret}` } })).status;
  try {
    assert.equal(await get(emu.url, emu.secret, `/v1/files/${KEY}/nodes?ids=1:2`), 200);
    assert.deepEqual(seen, []);
    assert.equal(await get(emu.url, emu.secret, `/v1/files/${KEY}/components`), 501);
    assert.equal(seen.length, 1);
    assert.match(seen[0] ?? "", /NEEDS_TOKEN: the published components of a library.*\[TestFileKeyAAAAAAAAAAA\]$/);
    // The upstream asks the variables endpoints only after the plugin path failed or found no variable
    // (figma-console-mcp dist/core/figma-tools.js:1433-1441, variable-resolver.js:53-73, apps/shared/data.js:220-225).
    assert.equal(await get(emu.url, emu.secret, `/v1/files/${KEY}/variables/local`), 501);
    assert.equal(seen.length, 1);
    // restMode token without a token: every REST request is NEEDS_TOKEN, also the reads that have a page way.
    assert.equal(await get(deny.url, deny.secret, `/v1/files/${KEY}/nodes?ids=1:2`), 501);
    assert.equal(await get(deny.url, deny.secret, `/v1/files/${KEY}`), 501);
    assert.equal(seen.length, 3);
    assert.match(seen[1] ?? "", /^deny NEEDS_TOKEN: .*restMode is "token"/);
  } finally {
    await emu.close();
    await deny.close();
  }
});

void test("/a bridge read that got a NEEDS_TOKEN answer from the emulator fails with NEEDS_TOKEN, not a partial result", async () => {
  const rt = newWatchRuntime();
  // No REST answer during the call: the result passes.
  assert.deepEqual(
    await watchNeedsToken(rt, "figma_get_design_system_kit", ["KeyA"], () => Promise.resolve({ ok: 1 })),
    {
      ok: 1,
    },
  );
  const taint = (key: string | undefined) => () => {
    markNeedsToken(rt, "NEEDS_TOKEN: the published styles of a library", key);
    return Promise.resolve({ content: [{ type: "text", text: '{"styles":[]}' }] });
  };
  await assert.rejects(
    watchNeedsToken(rt, "figma_get_design_system_kit", ["KeyA"], taint("KeyA")),
    (e: Error & { code?: string }) =>
      e.code === "NEEDS_TOKEN" &&
      /figma_get_design_system_kit/.test(e.message) &&
      /published styles of a library/.test(e.message),
  );
  assert.equal(rt.needsTokenWatch.size, 0, "the watch is removed after the call");
  // the upstream caches the partial result; a second call without a REST request must not
  // pass. The refusal stays for this tool and these files while the runtime lives (its REST source does not change).
  await assert.rejects(
    watchNeedsToken(rt, "figma_get_design_system_kit", ["KeyA"], () => Promise.resolve({ cached: true })),
    { code: "NEEDS_TOKEN" },
  );
  // Another file or another tool is not refused by it.
  assert.deepEqual(await watchNeedsToken(rt, "figma_get_design_system_kit", ["KeyB"], () => Promise.resolve(1)), 1);
  assert.deepEqual(await watchNeedsToken(rt, "figma_get_file_data", ["KeyA"], () => Promise.resolve(2)), 2);
});

void test("the refusal covers every tool that reads the same upstream cache", async () => {
  const rt = newWatchRuntime();
  await assert.rejects(
    watchNeedsToken(rt, "figma_audit_design_system", ["KeyA"], () => {
      markNeedsToken(rt, "NEEDS_TOKEN: the published styles of a library", "KeyA");
      return Promise.resolve("partial");
    }),
    { code: "NEEDS_TOKEN" },
  );
  // The audit data fetcher of the upstream is shared (figma-console-mcp dist/local.js:3036-3043, apps/shared/data.js:157
  // and :467): the report tool and the dashboard refresh read the cached incomplete data without a REST request.
  for (const t of ["figma_audit_design_system_report", "ds_dashboard_refresh", "figma_audit_design_system"])
    await assert.rejects(
      watchNeedsToken(rt, t, ["KeyA"], () => Promise.resolve("cached")),
      { code: "NEEDS_TOKEN" },
      t,
    );
  assert.equal(await watchNeedsToken(rt, "figma_get_file_data", ["KeyA"], () => Promise.resolve("ok")), "ok");
});

void test("the refusal of a tool outside a cache group is bound to its arguments", async () => {
  const rt = newWatchRuntime();
  const styles = { include: ["styles"] };
  await assert.rejects(
    watchNeedsToken(
      rt,
      "figma_get_design_system_kit",
      ["KeyA"],
      () => {
        markNeedsToken(rt, "NEEDS_TOKEN: the published styles of a library", "KeyA");
        return Promise.resolve("partial");
      },
      styles,
    ),
    { code: "NEEDS_TOKEN" },
  );
  // The same arguments again: refused (cache). Other arguments (tokens only, no REST): pass.
  await assert.rejects(
    watchNeedsToken(rt, "figma_get_design_system_kit", ["KeyA"], () => Promise.resolve("c"), { include: ["styles"] }),
    { code: "NEEDS_TOKEN" },
  );
  assert.equal(
    await watchNeedsToken(rt, "figma_get_design_system_kit", ["KeyA"], () => Promise.resolve("tokens"), {
      include: ["tokens"],
    }),
    "tokens",
  );
});

void test("a read without its own file key watches the attached files", async () => {
  const { watchKeys } = await import("../src/needs-token.ts");
  assert.deepEqual(watchKeys([], ["KeyA", "KeyB"]), ["KeyA", "KeyB"]);
  assert.deepEqual(watchKeys(["KeyC"], ["KeyA"]), ["KeyC"]);
  const rt = newWatchRuntime();
  await assert.rejects(
    watchNeedsToken(rt, "figma_audit_design_system_report", watchKeys([], ["KeyA"]), () => {
      markNeedsToken(rt, "NEEDS_TOKEN: the published styles of a library", "KeyA");
      return Promise.resolve("62/100");
    }),
    { code: "NEEDS_TOKEN" },
  );
  // A later call with an explicit fileUrl of that file reads the cache: refused too.
  await assert.rejects(
    watchNeedsToken(rt, "figma_audit_design_system_report", ["KeyA"], () => Promise.resolve("62/100")),
    { code: "NEEDS_TOKEN" },
  );
});

void test("a NEEDS_TOKEN answer for file B does not fail a parallel read of file A", async () => {
  const rt = newWatchRuntime();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => (release = r));
  const a = watchNeedsToken(rt, "figma_get_file_data", ["KeyA"], async () => {
    await gate;
    return "a";
  });
  const b = watchNeedsToken(rt, "ds_dashboard_refresh", ["KeyB"], () => {
    markNeedsToken(rt, "NEEDS_TOKEN: the published styles of a library", "KeyB");
    release();
    return Promise.resolve("b");
  });
  await assert.rejects(b, { code: "NEEDS_TOKEN" });
  assert.equal(await a, "a");
  // A request that names no file (for example /v1/components/:key) marks every read in flight: fail closed.
  let release2: () => void = () => undefined;
  const gate2 = new Promise<void>((r) => (release2 = r));
  const c = watchNeedsToken(rt, "figma_get_file_data", ["KeyC"], async () => {
    await gate2;
    return "c";
  });
  markNeedsToken(rt, "NEEDS_TOKEN: GET /v1/components/x", undefined);
  release2();
  await assert.rejects(c, { code: "NEEDS_TOKEN" });
});

void test("the emulator names the file key of a NEEDS_TOKEN request", () => {
  assert.equal(emulatorFileKey(`/v1/files/${KEY}/styles`), KEY);
  assert.equal(emulatorFileKey(`/v1/images/${KEY}?ids=1:2`), KEY);
  assert.equal(emulatorFileKey("/v1/components/abc"), undefined);
});

void test("FigJam and Slides tools answer NOT_SUPPORTED before the runtime starts", async () => {
  const { runBridgeTool, isUnsupportedTool } = await import("../src/ops.ts");
  const index = JSON.parse(
    fs.readFileSync(path.join(import.meta.dirname, "..", "upstream", "tools-2.5.1", "index.json"), "utf8"),
  ) as { order: string[] };
  const unsupported = index.order.filter(isUnsupportedTool);
  // figma-console-mcp 2.5.1: 13 FigJam tools (figjam_*) and 16 Slides tools (every name with "slide").
  assert.equal(unsupported.filter((n) => n.startsWith("figjam_")).length, 13);
  assert.equal(unsupported.filter((n) => !n.startsWith("figjam_")).length, 16);
  assert.deepEqual(
    unsupported,
    index.order.filter((n) => n.startsWith("figjam_") || n.includes("slide")),
  );
  for (const n of ["figma_get_file_data", "figma_execute", "figma_get_selection", "figma_set_fills"])
    assert.equal(isUnsupportedTool(n), false, n);
  // No runtime: the ctx has no browser context; the refusal must come first. figma_call reaches the inner tool.
  for (const [name, input] of [
    ["figjam_create_sticky", { text: "x" }],
    ["figma_delete_slide", { slideId: "1:2" }],
    ["figma_call", { tool: "figma_list_slides", arguments: {} }],
    // a FigJam or Slides URL in a file argument of any tool (also lists).
    ["figma_get_file_data", { fileUrl: "https://www.figma.com/board/BoardKeyAAAAAAAAAAAAAA/x" }],
    ["figma_get_file_data", { fileUrl: "https://www.figma.com/slides/SlidesKeyAAAAAAAAAAAAA/x" }],
    ["figma_search_components", { libraryFileUrls: ["https://www.figma.com/board/BoardKeyAAAAAAAAAAAAAA/x"] }],
    [
      "figma_call",
      { tool: "figma_get_file_data", arguments: { fileUrl: "https://www.figma.com/board/BoardKeyAAAAAAAAAAAAAA/x" } },
    ],
  ] as const)
    await assert.rejects(
      runBridgeTool({} as never, name, input),
      (e: Error & { code?: string }) => e.code === "NOT_SUPPORTED" && /FigJam and Slides/.test(e.message),
      JSON.stringify(input),
    );
});

void test("a parallel NEEDS_TOKEN of file A does not refuse a keyless read of B", async () => {
  // files A and B attached, B is the shared active file. A read of A
  // (include styles) waits for its REST answer; a keyless read (include tokens) watches A and B. Before the fix the
  // NEEDS_TOKEN answer for A marked both reads and the keyless read stayed refused. A read now holds the lock of every
  // file that it watches, so the two reads do not overlap and the mark belongs to the read of A only.
  const { watchedRead } = await import("../src/ops.ts");
  const rt = {
    ...newWatchRuntime(),
    calls: new Map(),
    assertTrusted: () => undefined,
  };
  const call = { tool: "kit", cls: "read" as const, allowedKeys: new Set<string>(), commands: {}, scripts: [] };
  const kit = "figma_get_design_system_kit";
  let tokensStarted: () => void = () => undefined;
  const tokensIn = new Promise<void>((r) => (tokensStarted = r));
  let marked: () => void = () => undefined;
  const stylesMarked = new Promise<void>((r) => (marked = r));
  // The REST answer for A comes when the keyless read is in flight, or after 50 ms when it can not start.
  const answer = Promise.race([tokensIn, new Promise((r) => setTimeout(r, 50))]);
  const styles = runCall(() =>
    watchedRead(
      wctx as never,
      rt as never,
      ["KeyA"],
      () => ["KeyA"],
      call,
      kit,
      { include: ["styles"], fileKey: "KeyA" },
      async () => {
        await answer;
        markNeedsToken(rt, "NEEDS_TOKEN: the published styles of a library", "KeyA");
        marked();
        return "partial";
      },
    ),
  );
  const keyless = () =>
    runCall(() =>
      watchedRead(
        wctx as never,
        rt as never,
        [],
        () => ["KeyA", "KeyB"],
        call,
        kit,
        { include: ["tokens"] },
        async () => {
          tokensStarted();
          await stylesMarked;
          return "tokens of B";
        },
      ),
    );
  const tokens = keyless();
  await assert.rejects(styles, { code: "NEEDS_TOKEN" });
  assert.equal(await tokens, "tokens of B");
  // A retry of the keyless read is not refused either.
  assert.equal(await keyless(), "tokens of B");
});

void test("a file attached while a keyless read waits is watched too", async () => {
  // a read of A holds the lock of A; a keyless read waits for it;
  // meanwhile file C is attached and becomes the active file of the upstream. The keyless read must watch C (its
  // NEEDS_TOKEN answer must fail the read), not only A and B.
  const { watchedRead } = await import("../src/ops.ts");
  const bridges = new Map<string, unknown>([
    ["KeyA", {}],
    ["KeyB", {}],
  ]);
  const rt = {
    ...newWatchRuntime(),
    calls: new Map(),
    bridges,
    assertTrusted: () => undefined,
  };
  const call = { tool: "kit", cls: "read" as const, allowedKeys: new Set<string>(), commands: {}, scripts: [] };
  const kit = "figma_get_design_system_kit";
  const all = () => [...bridges.keys()];
  let releaseA: () => void = () => undefined;
  const aDone = new Promise<void>((r) => (releaseA = r));
  const a = runCall(() =>
    watchedRead(
      wctx as never,
      rt as never,
      ["KeyA"],
      () => ["KeyA"],
      call,
      kit,
      { fileKey: "KeyA" },
      async () => {
        await aDone;
        return "styles of A";
      },
    ),
  );
  const keyless = runCall(() =>
    watchedRead(wctx as never, rt as never, [], all, call, kit, { include: ["styles"] }, () => {
      markNeedsToken(rt, "NEEDS_TOKEN: the published styles of a library", "KeyC");
      return Promise.resolve("partial styles of C");
    }),
  );
  bridges.set("KeyC", {});
  releaseA();
  assert.equal(await a, "styles of A");
  await assert.rejects(keyless, { code: "NEEDS_TOKEN" });
});

// Notoken .
void test("an empty library list needs no token", () => {
  for (const tool of ["figma_resolve_components", "figma_check_library_parity"]) {
    assertRestTool(tool, "page", { libraryFileKeys: [], needs: ["Button"] });
    assertRestTool(tool, "page", { libraryFileKey: "" });
    assert.throws(() => assertRestTool(tool, "page", { libraryFileKeys: ["LibKeyAAAAAAAAAAAAAAAA"] }), {
      code: "NEEDS_TOKEN",
    });
  }
});

void test("only the image sentence of a note changes", () => {
  const note =
    "Image URL provided (valid for 30 days). Component data optimized for UI implementation. COMPOSITION: 2 sub-component(s) detected (Icon, Label).";
  const r = localImageText({
    content: [
      {
        type: "text",
        text: JSON.stringify({
          imageUrl: "file:///tmp/a.png",
          metadata: { note },
          x: {
            imageUrl: "file:///tmp/b.png",
            note: "Use this image as visual reference for component development. Image URLs expire after 30 days.",
          },
        }),
      },
    ],
  });
  const out = JSON.parse((r["content"] as { text: string }[])[0]!.text) as {
    metadata: { note: string };
    x: { note: string };
  };
  assert.match(out.metadata.note, /COMPOSITION: 2 sub-component\(s\) detected \(Icon, Label\)\./);
  assert.match(out.metadata.note, /Component data optimized for UI implementation\./);
  assert.match(out.metadata.note, /local file of figma-headless-cli/);
  assert.doesNotMatch(out.metadata.note, /30 days/);
  assert.match(out.x.note, /^Use this image as visual reference for component development\./);
  assert.doesNotMatch(out.x.note, /30 days/);
});

void test("a file attached during a keyless read is watched; the read keeps its result otherwise", async () => {
  // A file can attach during reconnect. Returning BUSY after a clear would lose the design events.
  const { watchedRead } = await import("../src/ops.ts");
  const bridges = new Map<string, unknown>([["KeyA", {}]]);
  const rt = {
    ...newWatchRuntime(),
    calls: new Map(),
    bridges,
    assertTrusted: () => undefined,
  };
  const call = { tool: "r", cls: "read" as const, allowedKeys: new Set<string>(), commands: {}, scripts: [] };
  const all = () => [...bridges.keys()];
  // A file attached during the call: the result stays (events are not lost).
  assert.equal(
    await watchedRead(wctx as never, rt as never, [], all, call, "figma_get_design_changes", { clear: true }, () => {
      bridges.set("KeyC", {});
      return Promise.resolve("1 event");
    }),
    "1 event",
  );
  bridges.delete("KeyC");
  // A NEEDS_TOKEN answer for a file attached during the call fails the read, without a refusal that stays.
  await assert.rejects(
    watchedRead(wctx as never, rt as never, [], all, call, "figma_get_design_system_kit", {}, () => {
      bridges.set("KeyC", {});
      markNeedsToken(rt, "NEEDS_TOKEN: x", "KeyC");
      return Promise.resolve("partial");
    }),
    { code: "NEEDS_TOKEN" },
  );
  assert.equal(
    await watchedRead(wctx as never, rt as never, [], all, call, "figma_get_design_system_kit", {}, () =>
      Promise.resolve("full"),
    ),
    "full",
  );
});
