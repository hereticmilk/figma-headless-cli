import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseReviewAria, parseReviewText } from "../src/commands.ts";
import { parseUpdatesSnapshot } from "../src/ui-ops.ts";

// Shape of the "Branch review" dialog text seen 2026-12-03 (people replaced by fake names).
const TEXT = [
  "Branch review",
  "This branch has 4 conflicts with the main file that need to be resolved before merging.",
  "Resolve conflicts",
  "Add Dropdown footer",
  "Example Design Kit / Web v: 2.0 · 6 changes",
  "Reviewers",
  "Add people to approve or provide feedback on your changes. They'll get notified when you add them.",
  "Editors on main",
  "P",
  "Person One",
  "Editor on team",
  "Add",
  "❖ Dropdown with Search",
  "Edited",
  "Dropdown",
  "Affects 1 item",
  "Edited",
  "Frame 1",
  "Removed",
  "Screenshot 2026-11-12 at 11.59.",
  "18 1",
  "Removed",
  "Dropdown",
  "Removed",
  "Dropdown",
  "Library changes",
  "Updated",
  "Variable collection",
  "Conflicts with Example Design Kit / Web v: 2.0 must be resolved to merge this branch",
  "Merge branch",
  "Request review",
].join("\n");

test("parseReviewText reads the change cards, groups and summary, and no reviewer names", () => {
  const r = parseReviewText(TEXT);
  assert.deepEqual(r.items, [
    { name: "Dropdown", kind: "❖ Dropdown with Search", change: "Edited" },
    { name: "Frame 1", kind: "❖ Dropdown with Search", change: "Edited" },
    { name: "Screenshot 2026-11-12 at 11.59. 18 1", kind: "❖ Dropdown with Search", change: "Removed" },
    { name: "Dropdown", kind: "❖ Dropdown with Search", change: "Removed" },
    { name: "Dropdown", kind: "❖ Dropdown with Search", change: "Removed" },
    { name: "Variable collection", kind: "Library changes", change: "Updated" },
  ]);
  assert.equal(r.summary, "Example Design Kit / Web v: 2.0 · 6 changes");
  assert.equal(r.banner, "This branch has 4 conflicts with the main file that need to be resolved before merging.");
  assert.doesNotMatch(JSON.stringify(r), /Person One/);
});

test("parseReviewText gives no items for a loading or empty dialog", () => {
  assert.deepEqual(parseReviewText("Branch review\nGenerating changed items").items, []);
});

// ARIA snapshot of the scratch branch review (2026-12-03): group buttons [expanded] and item buttons with texts.
const ARIA = `- dialog "Branch review":
  - heading "Branch review" [level=2]
  - text: No conflicts detected. Feel free to merge.
  - text: example scratch branch (bot) example scratch (bot) · 2 changes Reviewers
  - button "Add reviewers"
  - button "Variable collections" [expanded]
  - button "seed Edited":
    - img
    - text: seed
    - img
    - text: Edited
    - img
  - button "Page 1" [expanded]
  - button "Added Frame branch frame":
    - img
    - text: Added
    - img "Frame":
      - img
    - text: branch frame
  - text: You are able to merge this branch, along with other editors of example scratch (bot)
  - button "Merge branch"
  - button "Request review" [disabled]
  - button "Close"`;

test("parseReviewAria reads groups and items in both orders (name-badge and badge-name)", () => {
  assert.deepEqual(parseReviewAria(ARIA).items, [
    { name: "seed", kind: "Variable collections", change: "Edited" },
    { name: "branch frame", kind: "Page 1", change: "Added" },
  ]);
});

test("parseReviewText stops at the merge footer line", () => {
  const r = parseReviewText(
    "Page 1\nAdded\nbranch frame\nYou are able to merge this branch, along with other editors of X\nMerge branch",
  );
  assert.deepEqual(r.items, [{ name: "branch frame", change: "Added" }]);
});

// "Updates" tab of the library update review (ARIA seen 2026-12-03 in the test consumer).
const UPDATES = `- tabpanel "Updates":
  - heading "Updates from example test library (bot)" [level=3]
  - button "Update instances of example test tokens": Update
  - heading "Updates from example test library (bot)" [level=3]
  - button "Review updates for example test button"
  - button "Update instances of example test button": Update
  - checkbox "Show updates for all pages"
  - button "Update all"`;

test("parseUpdatesSnapshot lists the updates with their library", () => {
  assert.deepEqual(parseUpdatesSnapshot(UPDATES), [
    { name: "example test tokens", kind: "example test library (bot)", change: "update" },
    { name: "example test button", kind: "example test library (bot)", change: "update" },
  ]);
});

// A layer name equal to a change badge.
test("a layer named like a badge stays in the list (ARIA and text); a card that can not be split is counted", () => {
  const aria = `- dialog "Branch review":
  - button "Page 1" [expanded]
  - button "Edited Edited":
    - img
    - text: Edited
    - img
    - text: Edited
  - button "Edited Button":
    - img
    - text: Edited
    - text: Button
  - button "Added Removed":
    - text: Added
    - text: Removed
  - button "Merge branch"`;
  const a = parseReviewAria(aria);
  assert.deepEqual(a.items, [
    { name: "Edited", kind: "Page 1", change: "Edited" },
    { name: "Button", kind: "Page 1", change: "Edited" },
  ]);
  assert.equal(a.unreadable, 1); // "Added" + "Removed": which is the name is not known
  const t = parseReviewText("Page 1\nEdited\nEdited\nEdited\nButton\nRemoved\nMerge branch");
  assert.deepEqual(t.items, [
    { name: "Edited", change: "Edited" },
    { name: "Button", change: "Edited" },
  ]);
  assert.equal(t.unreadable, 1); // the last badge has no name
  assert.equal(parseReviewText(TEXT).unreadable, 0);
  assert.equal(parseReviewAria(ARIA).unreadable, 0);
});

test("an ARIA card that can not be split is not replaced by the text parse", async () => {
  const { reviewItems } = await import("../src/commands.ts");
  const aria = parseReviewAria(`- dialog "Branch review":
  - button "Page 1" [expanded]
  - button "Added Edited":
    - text: Added
    - text: Edited
  - button "Merge branch"`);
  assert.deepEqual(aria.items, []);
  assert.equal(aria.unreadable, 1);
  const text = parseReviewText("Page 1\nEdited\nAdded\nMerge branch");
  const r = reviewItems(aria, text);
  assert.equal(r.unreadable, 1);
  assert.deepEqual(r.items, []);
  // No card buttons in ARIA: the text parse decides.
  const none = reviewItems(parseReviewAria('- dialog "Branch review"'), text);
  assert.equal(none.items.length, 1);
});

// A review list longer than the 500 items that the plan keeps was cut, and the
// plan still gave a code. The cut cards count as not read, so the plan is not possible.
test("a review list over 500 cards counts the cut cards as not read", async () => {
  const { reviewItems } = await import("../src/commands.ts");
  const many = Array.from({ length: 501 }, (_, i) => ({ name: `Layer ${i}`, change: "Edited" }));
  for (const [aria, text] of [
    [
      { items: many, unreadable: 0 },
      { items: [], unreadable: 0 },
    ],
    [
      { items: [], unreadable: 0 },
      { items: many, unreadable: 0 },
    ],
  ] as const) {
    const r = reviewItems(aria as never, text as never);
    assert.equal(r.items.length, 500);
    assert.equal(r.unreadable, 1);
    assert.equal(r.cut, 1);
  }
});

// ARIA had one change card (a button) and the text had two (one card
// is only text); the plan took ARIA, unreadable 0, and the merge went on without the second change. When both sources
// have cards and their counts differ, the difference counts as not read.
test("ARIA and text with different card counts give unreadable cards", async () => {
  const { reviewItems } = await import("../src/commands.ts");
  const aria = { items: [{ name: "Button", change: "Edited" }], unreadable: 0 };
  const text = {
    items: [
      { name: "Button", change: "Edited" },
      { name: "Navigation", change: "Removed" },
    ],
    unreadable: 0,
  };
  const r = reviewItems(aria, text);
  assert.ok(r.unreadable >= 1, JSON.stringify(r));
  // Same counts: as before.
  assert.equal(reviewItems(aria, { items: [aria.items[0]!], unreadable: 0 }).unreadable, 0);
});

// (1) the text parser can end the list early at a layer name that looks like a control, so a
// complete ARIA list must not count as incomplete; (2) a text parse with an unreadable rest shows more cards than ARIA:
// the list is not complete. No count from the summary line (a branch or layer name such as "History · 3 changes" looks
// like it).
test("cards and unreadable rest of the text decide; a shorter text list does not block", async () => {
  const { reviewItems } = await import("../src/commands.ts");
  const two = [
    { name: "Button", change: "Edited" },
    { name: "History · 3 changes", change: "Removed" },
  ];
  // Full ARIA list, the text parser read both or stopped after one: no unreadable card.
  assert.equal(reviewItems({ items: two, unreadable: 0 }, { items: two, unreadable: 0 }).unreadable, 0);
  assert.equal(reviewItems({ items: two, unreadable: 0 }, { items: [two[0]!], unreadable: 0 }).unreadable, 0);
  // A parsed dialog whose layer name looks like a summary line: no count from it.
  const parsed = parseReviewText("Branch · 2 changes\nEdited\nButton\nRemoved\nHistory · 3 changes\nMerge branch");
  assert.equal(reviewItems({ items: two, unreadable: 0 }, parsed).unreadable, 0);
  // ARIA has one card, the text has one card and an unreadable rest: not complete.
  assert.ok(reviewItems({ items: [two[0]!], unreadable: 0 }, { items: [two[0]!], unreadable: 1 }).unreadable >= 1);
});

// The text parse took a layer named "Request review" (the name line
// right after a badge) for the end of the list, so a removed layer between two ARIA cards was missed and the counts
// still matched. The line after a badge is always the name of that card.
test("a layer named like a button of the dialog is a card name, not the end of the list", async () => {
  const { reviewItems } = await import("../src/commands.ts");
  const text = parseReviewText("Edited\nButton\nRemoved\nRequest review\nEdited\nFooter\nMerge branch");
  assert.deepEqual(
    text.items.map((i) => `${i.change} ${i.name}`),
    ["Edited Button", "Removed Request review", "Edited Footer"],
  );
  const aria = {
    items: [
      { name: "Button", change: "Edited" },
      { name: "Footer", change: "Edited" },
    ],
    unreadable: 0,
  };
  assert.ok(reviewItems(aria, text).unreadable >= 1);
});

// A layer named "Affects 1 item" (or a card whose name is not in the text) must not take the
// footer sentence "You are able to merge ..." as its name; the counter line is never a name either (
// as a name it hid a card without a name). Such a card stays unreadable.
test("the footer and the counter are never a card name", async () => {
  const text = parseReviewText(
    "Edited\nButton\nRemoved\nAffects 1 item\nYou are able to merge this branch.\nMerge branch",
  );
  assert.deepEqual(
    text.items.map((i) => `${i.change} ${i.name}`),
    ["Edited Button"],
  );
  assert.equal(text.unreadable, 1);
  const noName = parseReviewText("Edited\nButton\nRemoved\nYou are able to merge this branch.\nMerge branch");
  assert.equal(noName.unreadable, 1);
});
