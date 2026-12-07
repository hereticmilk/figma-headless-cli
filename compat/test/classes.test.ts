// Test isolation first (own state, test config): also for a direct node --test run.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { classOf, DELETE_TOOLS, DESTRUCTIVE_GATES, GATE_TOOLS, LOCAL_TOOLS, pinnedTools } from "../src/classes.ts";

const tools = pinnedTools().tools;
const names = new Set(tools.map((t) => t.name));

void test("the pinned list has 160 tools of figma-console-mcp 2.5.1", () => {
  const l = pinnedTools();
  assert.equal(l.version, "2.5.1");
  assert.equal(l.count, 160);
  assert.equal(tools.length, 160);
});

void test("every name in the class lists is a tool of the pinned list", () => {
  for (const n of [...GATE_TOOLS, ...LOCAL_TOOLS, ...DELETE_TOOLS]) assert.ok(names.has(n), n);
});

void test("class rules: gate list first, then local, then readOnlyHint, else write", () => {
  assert.equal(classOf({ name: "figma_post_comment", annotations: { readOnlyHint: true } }), "gate");
  assert.equal(classOf({ name: "figma_enable_toolsets", annotations: { readOnlyHint: false } }), "read");
  assert.equal(classOf({ name: "x_unknown", annotations: { readOnlyHint: true } }), "read");
  assert.equal(classOf({ name: "x_unknown", annotations: {} }), "write");
  assert.equal(classOf({ name: "x_unknown" }), "write");
});

void test("delete tools are write class", () => {
  for (const n of DELETE_TOOLS.filter((x) => !DESTRUCTIVE_GATES.includes(x))) {
    const t = tools.find((x) => x.name === n);
    assert.ok(t);
    assert.equal(classOf(t), "write", n);
  }
});

void test("class counts of the 160 tools", () => {
  const c = { read: 0, write: 0, gate: 0 };
  for (const t of tools) c[classOf(t)]++;
  // 67 readOnlyHint tools + 15 local tools = 82 read; 7 gate (preview_code_connect is a gate; collection and
  // slide deletes); the rest write.
  assert.deepEqual(c, { read: 82, write: 71, gate: 7 });
});

void test("figma_export_animation is write class (it sent edit frames during an export)", () => {
  const t = tools.find((x) => x.name === "figma_export_animation");
  assert.ok(t);
  assert.equal(classOf(t), "write");
});
