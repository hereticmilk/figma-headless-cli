// Test isolation first (own state, test config): also for a direct node --test run.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { writeDaemonFile } from "../../src/daemon-file.ts";
import { testRoot } from "../../src/paths.ts";
import { test } from "node:test";
import { blocksOf, sameResult, shape, textOf } from "../src/compare-lib.ts";

void test("shape: keys and types, volatile keys dropped, arrays by their first item", () => {
  const a = { success: true, timestamp: 1, nodes: [{ id: "1:2", name: "x" }, { id: "1:3" }], ai_instruction: "..." };
  const b = { success: false, timestamp: 2, nodes: [{ id: "9:9", name: "y" }] };
  assert.deepEqual(shape(a), shape(b));
  assert.notDeepEqual(shape(a), shape({ success: true, nodes: [] }));
  assert.notDeepEqual(shape({ count: 1 }), shape({ count: "1" }));
});

void test("textOf: the JSON of the first text block, else the text, else the value", () => {
  assert.deepEqual(textOf({ content: [{ type: "image" }, { type: "text", text: '{"a":1}' }] }), { a: 1 });
  assert.equal(textOf({ content: [{ type: "text", text: "plain" }] }), "plain");
  assert.deepEqual(textOf({ x: 1 }), { x: 1 });
});

void test("fixture comparison sends no operations to a daemon with a different config", async () => {
  const dir = fs.mkdtempSync(path.join(testRoot(), "compare-config-"));
  const file = path.join(dir, "config.json");
  const home = path.join(dir, "state");
  const routes: string[] = [];
  const server = http.createServer((request, response) => {
    routes.push(request.url ?? "");
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ ok: true, data: {} }));
  });
  fs.writeFileSync(file, JSON.stringify({ home }));
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  try {
    const address = server.address() as import("node:net").AddressInfo;
    writeDaemonFile(
      { pid: process.pid, port: address.port, token: "test", startedAt: "", idleStopSec: 60, configHash: "other" },
      path.join(home, "daemon.json"),
    );
    const exec = promisify(execFile);
    const script = fileURLToPath(new URL("../scripts/compare.ts", import.meta.url));
    const env = {
      ...process.env,
      FIGMA_HEADLESS_CLI_CONFIG: file,
      FIGMA_HEADLESS_CLI_HOME: home,
      FIGMA_HEADLESS_CLI_NO_DAEMON: "0",
    };
    await assert.rejects(
      exec(
        process.execPath,
        [script, "fixtures", "--design", "https://www.figma.com/design/ExampleFileKeyAAAAAAAA/", "--out", dir],
        { env },
      ),
      /CONFIG_MISMATCH/,
    );
    assert.deepEqual(routes, ["/session/status"]);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A long caller id plus the run suffix was
// over 64 characters, so the daemon made both runs "unknown" and they shared one active file again.
void test("the run caller id stays valid and unique", async () => {
  const { runCallerId } = await import("../src/compare-lib.ts");
  const { sanitizeCaller } = await import("../../src/caller.ts");
  const long = "parity-compare-figma-headless-cli-qa-runner-nightly";
  const a = runCallerId(long, 12345, 1765000000000);
  const b = runCallerId(long, 12346, 1765000000000);
  for (const id of [a, b, runCallerId(undefined, 1, 2), runCallerId("bad name/with space", 1, 2)])
    assert.equal(sanitizeCaller(id), id, id);
  assert.notEqual(a, b);
});

void test("compare: a lost image block is not the same result", () => {
  const withImage = {
    content: [
      { type: "text", text: '{"ok":true}' },
      { type: "image", mimeType: "image/png", data: "iVBO" },
    ],
  };
  const textOnly = { content: [{ type: "text", text: '{"ok":true}' }] };
  assert.deepEqual(blocksOf(withImage), ["text", "image:image/png:data"]);
  assert.deepEqual(blocksOf({ content: [{ type: "image", mimeType: "image/png", data: "" }] }), [
    "image:image/png:empty",
  ]);
  const row = (r: Record<string, unknown>) => ({ text: textOf(r), blocks: blocksOf(r) });
  assert.equal(sameResult(row(withImage), row(textOnly)), false);
  assert.equal(sameResult(row(withImage), row(withImage)), true);
  assert.equal(sameResult(row(textOnly), { text: { ok: true } }), true, "text-only against a text record");
  assert.equal(
    sameResult(row(withImage), { text: { ok: true } }),
    false,
    "an image against a text record: fail closed",
  );
});
