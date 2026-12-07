// An upstream tool error is a failed call on every transport: HTTP status, CLI exit code, MCP result.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { CliFailure } from "../../src/errors.ts";
import { httpStatusFor } from "../../src/daemon.ts";
import { errorEnvelope, exitCode } from "../../src/output.ts";
import { contractTools, toCallResult } from "../src/mcp.ts";
import { fullContract } from "../src/openapi.ts";
import { assertNoToolError, toolErrorClass } from "../src/ops.ts";
import { toolErrorAsData } from "../src/compare-lib.ts";

const upstream = { isError: true, content: [{ type: "text", text: "Node 1:2 not found" }] };

void test("assertNoToolError: an upstream isError becomes TOOL_ERROR with the upstream result in details", () => {
  assert.doesNotThrow(() => assertNoToolError("figma_get_status", { content: [{ type: "text", text: "{}" }] }, "read"));
  const e = (() => {
    try {
      assertNoToolError(
        "figma_set_fills",
        {
          ...upstream,
          _meta: { "figma-headless-cli/journal": [{ fileKey: "K" }] },
        },
        "write",
      );
    } catch (x) {
      return x;
    }
    return undefined;
  })();
  assert.ok(e instanceof CliFailure);
  assert.equal(e.code, "TOOL_ERROR");
  assert.match(e.message, /figma_set_fills: Node 1:2 not found/);
  // The write journal stays in the result.
  assert.deepEqual((e.details?.["result"] as { _meta: unknown })._meta, {
    "figma-headless-cli/journal": [{ fileKey: "K" }],
  });
});

void test("assertNoToolError: a gate confirm with an upstream error keeps the gate data in details.gate", () => {
  const gate = { step: "confirm", done: false, notes: ["n"], result: upstream };
  assert.throws(
    () => assertNoToolError("figma_delete_comment", gate, "gate"),
    (e: unknown) =>
      e instanceof CliFailure &&
      e.code === "TOOL_ERROR" &&
      JSON.stringify(e.details?.["result"]) === JSON.stringify(upstream) &&
      JSON.stringify(e.details?.["gate"]) === JSON.stringify({ step: "confirm", done: false, notes: ["n"] }),
  );
  assert.doesNotThrow(() =>
    assertNoToolError("figma_delete_comment", { step: "plan", result: { content: [] } }, "gate"),
  );
});

void test("TOOL_ERROR: HTTP 502, CLI exit 1, MCP gives the upstream content with isError", () => {
  const env = errorEnvelope(
    "figma_set_fills",
    new CliFailure("TOOL_ERROR", "figma_set_fills: x", { result: upstream }),
  );
  assert.equal(httpStatusFor(env.error.code), 502);
  assert.equal(exitCode(env), 1);
  const t = contractTools(fullContract()).find((x) => x.name === "figma_set_fills");
  assert.ok(t);
  const r = toCallResult(t, env as unknown as Record<string, unknown>);
  assert.equal(r["isError"], true);
  assert.deepEqual(r["content"], upstream.content);
  const g = errorEnvelope(
    "figma_delete_comment",
    new CliFailure("TOOL_ERROR", "x", { result: upstream, gate: { step: "confirm", done: false } }),
  );
  const tg = contractTools(fullContract()).find((x) => x.name === "figma_delete_comment");
  assert.ok(tg);
  const rg = toCallResult(tg, g as unknown as Record<string, unknown>);
  // A gate confirm keeps the shape of before: {...gate, result} in
  // structuredContent and in the text block, with isError.
  const full = { step: "confirm", done: false, result: upstream };
  assert.equal(rg["isError"], true);
  assert.deepEqual(rg["structuredContent"], full);
  assert.deepEqual(rg["content"], [{ type: "text", text: JSON.stringify(full) }]);
});

void test("toolErrorAsData: the live comparison scripts still see a tool error as data with isError", () => {
  const env = errorEnvelope("figma_set_fills", new CliFailure("TOOL_ERROR", "x", { result: upstream }));
  assert.deepEqual(toolErrorAsData(env as unknown as Record<string, unknown>), { ok: true, data: upstream });
  const g = errorEnvelope("g", new CliFailure("TOOL_ERROR", "x", { result: upstream, gate: { step: "confirm" } }));
  assert.deepEqual(toolErrorAsData(g as unknown as Record<string, unknown>), {
    ok: true,
    data: { step: "confirm", result: upstream },
  });
  const other = { ok: false, error: { code: "USAGE", message: "m" } };
  assert.equal(toolErrorAsData(other), other);
});

void test("TOOL_ERROR of a write or gate says that the change may have applied; a read does not", () => {
  const catchIt = (f: () => void): CliFailure => {
    try {
      f();
    } catch (e) {
      if (e instanceof CliFailure) return e;
    }
    throw new Error("no CliFailure");
  };
  assert.equal(
    catchIt(() => assertNoToolError("figma_set_fills", upstream, "write")).details?.["mayHaveApplied"],
    true,
  );
  assert.equal(
    catchIt(() => assertNoToolError("figma_delete_comment", { result: upstream }, "gate")).details?.["mayHaveApplied"],
    true,
  );
  assert.equal(
    catchIt(() => assertNoToolError("figma_get_status", upstream, "read")).details?.["mayHaveApplied"],
    false,
  );
});

void test("an upstream JSON text with a URL stays valid JSON after the URL redaction", () => {
  // The upstream text holds JSON inside a JSON string: the quote after the URL is escaped (\").
  const text = JSON.stringify({ error: JSON.stringify({ value: "https://example.com/image.png?token=s" }) });
  const env = errorEnvelope(
    "figma_set_fills",
    new CliFailure("TOOL_ERROR", "x", { result: { isError: true, content: [{ type: "text", text }] } }),
  );
  const out = ((env.error.details?.["result"] as { content: { text: string }[] }).content[0] ?? { text: "" }).text;
  const outer = JSON.parse(out) as { error: string };
  assert.deepEqual(JSON.parse(outer.error), { value: "https://example.com/image.png" });
});

void test("MCP keeps mayHaveApplied of a TOOL_ERROR", () => {
  const t = contractTools(fullContract()).find((x) => x.name === "figma_create_child");
  assert.ok(t);
  const env = errorEnvelope(
    "figma_create_child",
    new CliFailure("TOOL_ERROR", "x", { result: upstream, mayHaveApplied: true }),
  ) as unknown as Record<string, unknown>;
  const r = toCallResult(t, env);
  assert.equal(r["isError"], true);
  assert.deepEqual((r["content"] as unknown[])[0], upstream.content[0]);
  assert.match(JSON.stringify((r["content"] as unknown[]).at(-1)), /mayHaveApplied/);
  assert.equal((r["_meta"] as Record<string, unknown>)["figma-headless-cli/mayHaveApplied"], true);
  const tg = contractTools(fullContract()).find((x) => x.name === "figma_post_comment");
  assert.ok(tg);
  const g = errorEnvelope(
    "figma_post_comment",
    new CliFailure("TOOL_ERROR", "x", { result: upstream, gate: { step: "confirm" }, mayHaveApplied: true }),
  ) as unknown as Record<string, unknown>;
  assert.equal((toCallResult(tg, g)["structuredContent"] as Record<string, unknown>)["mayHaveApplied"], true);
  // A read: no flag.
  const tr = contractTools(fullContract()).find((x) => x.name === "figma_get_status");
  assert.ok(tr);
  const rr = toCallResult(
    tr,
    errorEnvelope(
      "figma_get_status",
      new CliFailure("TOOL_ERROR", "x", { result: upstream, mayHaveApplied: false }),
    ) as unknown as Record<string, unknown>,
  );
  assert.deepEqual(rr["content"], upstream.content);
});

void test("toolErrorClass: navigate and an offline dry run read; a write tool writes", () => {
  assert.equal(toolErrorClass("figma_navigate", { url: "u" }), "read");
  assert.equal(toolErrorClass("figjam_generate_diagram", { dryRun: true, mermaid: "flowchart TD\nA -->" }), "read");
  assert.equal(toolErrorClass("figma_set_fills", {}), "write");
  assert.equal(toolErrorClass("figma_get_status", {}), "read");
});
