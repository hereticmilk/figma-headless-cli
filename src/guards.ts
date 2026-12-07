// Click guard: no click on a button or menu item with a forbidden word in its name, except an exact name that the
// caller passes (explicit allowance for the branch review opener; gate confirm controls after a valid confirm code).
// The read class is enforced at run time
// in src/eval.ts.
import { CliFailure } from "./errors.ts";

export const FORBIDDEN_CLICK_WORDS = [
  "merge",
  "publish",
  "update",
  "accept",
  "restore",
  "delete",
  "archive",
  "duplicate",
  "share",
  "invite",
  // Actions of the branch review screen (owner answer 2026-12-03): never click them.
  "resolve",
  "pick main",
  "pick branch",
  // messages to people and other changes.
  "request",
  "approve",
  "send",
  "submit",
  "create",
  "add",
  "save",
  "rename",
  "move",
  "remove",
  "import",
  "transfer",
  "leave",
  "convert",
  "detach",
] as const;

/**
 * The only menu item that opens the branch review
 * screen may be clicked, matched by its exact accessible name. Only branch.changes passes this list.
 */
// Exact name seen 2026-12-03 in "Edit file menu" of a branch (U+2026 at the end).
export const REVIEW_OPENER_EXCEPTIONS: readonly string[] = ["Review and merge changes…"];

/**
 * Menu items that only open a dialog of a write or gate operation (no change by themselves). Exact
 * names seen 2026-12-03 in "Edit file menu" of the scratch file. Confirm controls are never in this list: they pass
 * only through clickConfirm after a valid confirm code (src/ui-ops.ts).
 */
export const OPENER_EXCEPTIONS: readonly string[] = [
  ...REVIEW_OPENER_EXCEPTIONS,
  "Publish library…",
  "Create branch…",
  // Opens the move dialog; used only by file.create to put a new test file into the owner's test folder.
  "Move file…",
  // Opens the library update review (seen 2026-12-03 in the navigation bar of the test consumer after a publish).
  "Review library updates",
  // Opens the publish dialog from the card in "Manage libraries" > "This file".
  "Publish this file",
  // Opens the list of the publish dialog (where to publish; holds "Unpublish" for a published library).
  "Publish to",
];

/**
 * Throws CLICK_REJECTED if the accessible name contains a forbidden word (any case, also inside a word).
 * A name that is exactly (same case, no extra space) in `exceptions` passes.
 */
export function assertClickAllowed(name: string, exceptions: readonly string[] = []): void {
  if (exceptions.includes(name)) return;
  const lower = name.toLowerCase();
  const hit = FORBIDDEN_CLICK_WORDS.find((w) => lower.includes(w));
  if (hit !== undefined) {
    throw new CliFailure("CLICK_REJECTED", `Click on "${name}" is not permitted (word "${hit}").`, { name, word: hit });
  }
}
