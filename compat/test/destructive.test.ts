// Destructive actions need the owner's approval for each case:
// gate class, confirm with the plan code plus ownerWord, also in test files. Single node deletes inside a write batch
// stay write (listed apart for the owner).
// Test isolation first (own state, test config): also for a direct node --test run.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { classOf, DELETE_TOOLS, DESTRUCTIVE_GATES, pinnedTools } from "../src/classes.ts";
import { CliFailure } from "../../src/errors.ts";
import { assertGateArgs } from "../src/ops.ts";

const byName = new Map(pinnedTools().tools.map((t) => [t.name, t]));

void test("destructive: collection, slide (page) and comment deletes are gate class", () => {
  for (const n of ["figma_delete_variable_collection", "figma_delete_slide", "figma_delete_comment"]) {
    const t = byName.get(n);
    assert.ok(t, n);
    assert.equal(classOf(t), "gate", n);
    assert.ok(DESTRUCTIVE_GATES.includes(n), n);
  }
});

void test("destructive: the confirm needs ownerWord; the plan does not", () => {
  for (const n of ["figma_delete_variable_collection", "figma_delete_slide"]) {
    assert.throws(() => assertGateArgs(n, { confirm: "X" }), /ownerWord/);
    assertGateArgs(n, { confirm: "X", ownerWord: "yes, delete it" });
    assertGateArgs(n, { plan: true });
  }
  assert.throws(() => assertGateArgs("figma_delete_comment", { confirm: "X", comment_id: "12" }), /ownerWord/);
});

void test("destructive: single deletes stay write and are listed for the owner", () => {
  for (const n of ["figma_delete_node", "figma_delete_variable", "figma_delete_component_property"]) {
    const t = byName.get(n);
    assert.ok(t);
    assert.equal(classOf(t), "write", n);
    assert.ok(DELETE_TOOLS.includes(n), n);
  }
});

void test("figma_post_comment: the confirm needs ownerWord (a message to people); the plan does not", () => {
  assert.throws(
    () => assertGateArgs("figma_post_comment", { confirm: "123456", message: "hi" }),
    (e: unknown) => e instanceof CliFailure && e.code === "GATE_REJECTED" && /message to people/.test(e.message),
  );
  assert.doesNotThrow(() =>
    assertGateArgs("figma_post_comment", { confirm: "123456", message: "hi", ownerWord: "ok, send it" }),
  );
  assert.doesNotThrow(() => assertGateArgs("figma_post_comment", { plan: true, message: "hi" }));
});
