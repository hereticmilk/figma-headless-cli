// a version before each BATCH of writes on one file (a batch =
// one label/task per file; a new label starts a new batch) and before EACH gate confirm. If the save fails, the
// action does not run.
import crypto from "node:crypto";
import { clientGone } from "./caller.ts";
import { config } from "./config.ts";
import { CliFailure } from "./errors.ts";

export type SaveVersion = (title: string, description: string) => Promise<string | null>;

export interface BatchState {
  batchLabel?: string;
  versionId?: string | null;
  versionTitle?: string;
}

/**
 * A short random tag for a saved title: two batches with the same label got the same title, and a
 * restore by title then found two versions and refused both.
 */
export function versionTag(): string {
  return crypto.randomBytes(3).toString("hex");
}

/**
 * Version title: "Before <what>: <label>[ #<tag>]<config versionSuffix>", at most 100 characters (the label is cut,
 * never the tag or the suffix). A saved version always has a tag.
 */
export function versionTitle(what: string, label: string, suffix = config().versionSuffix, tag?: string): string {
  const tail = (tag !== undefined ? ` #${tag}` : "") + suffix.slice(0, 50);
  // One space between words and none at the end of the cut part: the panel shows an
  // accessible name with single spaces, so a double space made the title differ from the journaled one.
  const head = `Before ${what}: ${label}`.replace(/\s+/g, " ");
  return head.slice(0, 100 - tail.length).trimEnd() + tail;
}

async function saveOrFail(save: SaveVersion, title: string, description: string): Promise<string> {
  // No version after the client stopped waiting: a retry of the client would save a second one.
  if (clientGone())
    throw new CliFailure(
      "VERSION_FAILED",
      `The client stopped waiting for this request; the version "${title}" was not saved and the action did not run.`,
    );
  let id: string | null;
  try {
    id = await save(title, description);
  } catch (e) {
    // A version that was saved but refused (src/version-vars.ts requireDocument) keeps its own error and version id.
    if (e instanceof CliFailure && e.code === "VERSION_FAILED") throw e;
    throw new CliFailure("VERSION_FAILED", `The version "${title}" was not saved; the action did not run.`, {
      cause: e instanceof Error ? e.message.split("\n")[0] : String(e),
    });
  }
  if (typeof id !== "string" || id === "")
    throw new CliFailure(
      "VERSION_FAILED",
      `saveVersionHistoryAsync gave no id for "${title}"; the action did not run.`,
    );
  return id;
}

/** Saves a version when the label starts a new batch on this file. Returns the version id of the batch. */
export async function ensureBatchVersion(
  state: BatchState,
  label: string,
  save: SaveVersion,
  tag: () => string = versionTag,
): Promise<{ versionId: string; saved: boolean; title: string }> {
  if (state.batchLabel === label && typeof state.versionId === "string")
    return { versionId: state.versionId, saved: false, title: state.versionTitle ?? "" };
  const title = versionTitle("write", label, undefined, tag());
  const id = await saveOrFail(save, title, "Saved by figma-headless-cli before a batch of writes.");
  state.batchLabel = label;
  state.versionId = id;
  state.versionTitle = title;
  return { versionId: id, saved: true, title };
}

/** Saves a version, then runs the confirm click. The click does not run if the save fails. */
export async function versionThenConfirm<T>(
  save: SaveVersion,
  action: string,
  label: string,
  confirm: () => Promise<T>,
  tag: () => string = versionTag,
): Promise<{ versionId: string; title: string; result: T }> {
  const title = versionTitle(action, label, undefined, tag());
  const versionId = await saveOrFail(
    save,
    title,
    `Saved by figma-headless-cli before the gate action ${action}.`,
  ).catch((e: unknown) => {
    // The confirm code is spent: a retry needs a new plan.
    if (e instanceof CliFailure && !/new plan/.test(e.message))
      throw new CliFailure(e.code, `${e.message} The confirm code is spent: make a new plan.`, e.details);
    throw e;
  });
  return { versionId, title, result: await confirm() };
}
