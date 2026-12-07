// Test isolation first (own state, test config): also for a direct node --test run.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { pinnedTools } from "../src/classes.ts";
import { assertNavigated, batchFailure, UNSUPPORTED_EDITOR_TOOLS, NOTES, verdictOf } from "../parity/verdicts.ts";
import { CASES } from "../parity/suite.ts";

const names = new Set(pinnedTools().tools.map((t) => t.name));

void test("verdicts: every note and every unsupported editor tool is a pinned tool", () => {
  for (const n of [...Object.keys(NOTES), ...UNSUPPORTED_EDITOR_TOOLS]) assert.ok(names.has(n), n);
});

void test("verdictOf: ok = works; ok with a known difference = works_with_difference; gate plan = difference", () => {
  assert.equal(verdictOf("ok", "figma_set_fills").v, "works");
  assert.equal(verdictOf("ok", "figma_navigate").v, "works_with_difference");
  assert.equal(verdictOf("ok_plan", "figma_post_comment").v, "works_with_difference");
});

void test("verdictOf: an error takes the verdict of the note (blocked, environment), else does_not_work", () => {
  assert.equal(verdictOf("tool_error", "figma_lint_design").v, "blocked");
  assert.equal(verdictOf("tool_error", "figma_extend_library_collection").v, "skipped");
  assert.equal(verdictOf("tool_error", "figma_get_library_component_by_key").v, "environment");
  assert.equal(verdictOf("tool_error", "figma_set_fills").v, "does_not_work");
  assert.equal(verdictOf("ok", "figma_lint_design").v, "works", "a blocked tool that works counts as works");
  assert.equal(
    verdictOf("ok", "figma_import_svg").v,
    "works_with_difference",
    "no migration, earlier bridge records not seen",
  );
  assert.equal(verdictOf(undefined, "figjam_create_sticky").v, "not_run");
});

void test("batch tools: all items failed is a failure, some failed is marked", () => {
  assert.equal(batchFailure({ success: true, created: 0, failed: 2 }), "all");
  assert.equal(batchFailure({ success: true, updated: 0, failed: 1 }), "all");
  assert.equal(batchFailure({ created: 1, failed: 1 }), "some");
  assert.equal(batchFailure({ created: 2, failed: 0 }), undefined);
  assert.equal(batchFailure({ success: true }), undefined);
  assert.equal(batchFailure(null), undefined);
});

void test("destructive gates run as plan only in the suite; their table row does not claim a live gate run", () => {
  for (const tool of ["figma_delete_variable_collection", "figma_delete_slide"]) {
    const c = CASES.find((x) => x.tool === tool);
    assert.equal(c?.args?.["plan"], true, tool);
  }
  assert.equal(verdictOf("ok", "figma_delete_variable_collection").v, "works_with_difference");
});

void test("a note 'works with a difference' does not turn a failed call into a success", () => {
  assert.equal(verdictOf("tool_error", "figma_delete_variable_collection").v, "does_not_work");
  assert.equal(verdictOf("ok_plan", "figma_delete_variable_collection").v, "works_with_difference");
});

void test("scripts stop when figma_navigate did not open the file", () => {
  assert.throws(() => assertNavigated({ ok: false, error: { code: "EDITOR_TIMEOUT" } }, "u"), /did not open/);
  assert.throws(() => assertNavigated({ ok: true, data: { isError: true } }, "u"), /did not open/);
  assert.doesNotThrow(() => assertNavigated({ ok: true, data: { content: [] } }, "u"));
});

void test("a gate call that did not run stays not_run, also with a note", () => {
  assert.equal(verdictOf("not_run", "figma_delete_variable_collection").v, "not_run");
  assert.equal(verdictOf(undefined, "figma_delete_variable_collection").v, "not_run");
});

void test("the Slides report gives the current refusal and keeps the earlier run history", () => {
  for (const tool of ["figma_delete_slide", "figma_reorder_slides"]) {
    const note = verdictOf(undefined, tool);
    assert.equal(note.v, "blocked", tool);
    assert.match(note.text, /earlier run did not capture the duplicate ID/, tool);
    assert.match(note.text, /later runs.*grid view.*(?:can not|failed to) prove the location/, tool);
    assert.match(note.text, /returns NOT_SUPPORTED for Slides commands/, tool);
    assert.match(note.remove, /headless Slides support/, tool);
  }
});

void test("the held read report describes the current typed read without promising an undo", () => {
  const note = verdictOf("tool_error", "figma_lint_design");
  assert.equal(note.v, "blocked");
  assert.match(note.text, /counts the engine frames and leaves earlier writes in place/);
  assert.match(note.remove, /rerun the affected typed reads/i);
});
