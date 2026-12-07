// Parser of the "Version history" list (ARIA snapshot seen 2026-12-03 in the scratch file; editor name replaced).
import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHistorySnapshot, unreadableHistoryRows } from "../src/history.ts";
import { versionsFromRest } from "../src/ui-ops.ts";

const SNAP = `- list:
  - listitem:
    - img
    - button "Latest" [pressed]
  - listitem:
    - button "2:55 PM"
    - group "Version editors, 1 total": Person One
  - listitem:
    - img
    - 'button "figma-headless-cli before: cleanup: remove the frame left by the first bypass test"'
    - text: Saved by figma-headless-cli before the first write of this session.
    - group "Version editors, 1 total": Person One
    - text: 10 minutes ago
  - listitem:
    - img
    - 'button "figma-headless-cli before: seed: one frame and a test collection" [pressed]'
    - button "More options for version"
    - text: Saved by figma-headless-cli before the first write of this session. 23 minutes ago`;

test("history parser: labels, descriptions, times; no editor names; Latest skipped", () => {
  // The panel shows no version ids: entries have the label and no id.
  assert.deepEqual(parseHistorySnapshot(SNAP, 50), [
    { label: "2:55 PM" },
    {
      label: "figma-headless-cli before: cleanup: remove the frame left by the first bypass test",
      description: "Saved by figma-headless-cli before the first write of this session.",
      when: "10 minutes ago",
    },
    {
      label: "figma-headless-cli before: seed: one frame and a test collection",
      description: "Saved by figma-headless-cli before the first write of this session.",
      when: "23 minutes ago",
    },
  ]);
  assert.doesNotMatch(JSON.stringify(parseHistorySnapshot(SNAP, 50)), /Person One/);
  assert.equal(parseHistorySnapshot(SNAP, 1).length, 1);
});

test("history: rows without a readable label are counted, not lost silently", () => {
  const snap = `${SNAP}
  - listitem:
    - img
    - text: a row without a button`;
  assert.equal(unreadableHistoryRows(snap), 1);
  assert.equal(unreadableHistoryRows(SNAP), 0);
});

test("version list from REST: real ids, labels, descriptions, times; unnamed versions have an empty label", async () => {
  const fetcher = () =>
    Promise.resolve({
      versions: [
        { id: "111", created_at: "2026-12-05T10:00:00Z", label: "Release", description: "d" },
        { id: "110", created_at: "2026-12-05T09:00:00Z", label: null, description: null },
      ],
    });
  const r = await versionsFromRest("K", "t", 50, fetcher);
  assert.deepEqual(r.versions, [
    { id: "111", label: "Release", description: "d", createdAt: "2026-12-05T10:00:00Z" },
    { id: "110", label: "", createdAt: "2026-12-05T09:00:00Z" },
  ]);
  assert.equal((await versionsFromRest("K", "t", 1, fetcher)).versions.length, 1);
  await assert.rejects(
    versionsFromRest("K", "t", 50, () => Promise.reject(new Error("REST 403 for /v1/files/K/versions"))),
    /403/,
  );
});

test("history: a row with View version and a description that names a button in quotes is counted as unreadable", () => {
  const snap = `- list:
  - listitem:
    - img
    - button "Latest" [pressed]
  - listitem:
    - button "View version"
    - text: Changed the button "Continue"`;
  assert.deepEqual(parseHistorySnapshot(snap, 50), []);
  assert.equal(unreadableHistoryRows(snap), 1);
});

// Playwright 1.65.1 writes a button name as JSON.stringify(name) and a text value that
// needs quotes in YAML double quotes (node_modules/playwright-core/lib/coreBundle.js, createKey and
// yamlEscapeValueIfNeeded); a key that needs quotes is in single quotes with '' for '.
test("history: a title with quotes and a description with ': ' come back as the panel shows them", () => {
  const snap = `- list:
  - listitem:
    - img
    - button "Release \\"Dark mode\\""
    - text: "Scope: buttons"
    - text: 10 minutes ago
  - listitem:
    - 'button "It''s \\"v2\\": a \\\\ path\\u0007" [pressed]'
    - text: "Line \\"one\\"\\ttab \\x01"
    - text: 23 minutes ago`;
  assert.deepEqual(parseHistorySnapshot(snap, 50), [
    { label: 'Release "Dark mode"', description: "Scope: buttons", when: "10 minutes ago" },
    { label: 'It\'s "v2": a \\ path\u0007', description: 'Line "one"\ttab \x01', when: "23 minutes ago" },
  ]);
});
