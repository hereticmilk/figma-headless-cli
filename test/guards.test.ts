import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { assertClickAllowed, REVIEW_OPENER_EXCEPTIONS } from "../src/guards.ts";

for (const name of [
  "Merge",
  "Review and merge changes",
  "Publish…",
  "Update all",
  "Accept all",
  "Restore version",
  "Delete",
  "Archive",
  "Duplicate",
  "Share",
  "Invite members",
  "UPDATE",
]) {
  test(`click guard rejects "${name}"`, () => {
    assert.throws(() => assertClickAllowed(name), { code: "CLICK_REJECTED" });
  });
}

for (const name of ["Resolve", "Pick main", "Pick branch", "Update from main"]) {
  test(`click guard rejects review-screen action "${name}"`, () => {
    assert.throws(() => assertClickAllowed(name), { code: "CLICK_REJECTED" });
  });
}

test("only the exact review opener name passes, only when the caller lists it", () => {
  // Exact name seen 2026-12-03 in "Edit file menu" of a branch: "Review and merge changes…" (U+2026).
  assert.doesNotThrow(() => assertClickAllowed("Review and merge changes…", REVIEW_OPENER_EXCEPTIONS));
  assert.throws(() => assertClickAllowed("Review and merge changes...", REVIEW_OPENER_EXCEPTIONS), {
    code: "CLICK_REJECTED",
  });
  assert.throws(() => assertClickAllowed("Review and merge changes…"), { code: "CLICK_REJECTED" });
  for (const near of [
    "Merge",
    "Review and merge changes now",
    "review and merge changes",
    "Merge changes",
    " Review and merge changes",
  ]) {
    assert.throws(() => assertClickAllowed(near, REVIEW_OPENER_EXCEPTIONS), { code: "CLICK_REJECTED" }, near);
  }
});

for (const name of ["Review changes", "Changes", "Close", "Main menu"]) {
  test(`click guard permits "${name}"`, () => {
    assert.doesNotThrow(() => assertClickAllowed(name));
  });
}
