// Local-variable digest of each version that figma-headless-cli saves:
// REST has no variable values and the Plugin API shows the current file while an old version is selected (checked live
// 2026-12-04), so a restore can prove the variable values only against a digest that figma-headless-cli journaled at save time.
import fs from "node:fs";
import path from "node:path";
import { clientGone } from "./caller.ts";
import { CliFailure } from "./errors.ts";
import { EXPORT_DIGEST, SAME_NAMES, VARIABLE_IDS_DIGEST, VARIABLES_DIGEST } from "./gate-check.ts";
import { restToken } from "./rest.ts";
import { appendJournal, journalDir } from "./policy.ts";
import { evalInTab, type Tab } from "./tabs.ts";

export const VERSION_VARIABLES_COMMAND = "version.variables";

/** Digest of the local variables of the open file (Plugin API, read class). */
export async function variablesDigest(tab: Tab): Promise<string> {
  const out = await evalInTab(tab, {
    code: `const P = null;\n${VARIABLES_DIGEST}`,
    cls: "read",
    hold: false,
    timeoutSec: 300,
  });
  return String(out.result);
}

/** Digest of the local variables with their ids (Plugin API, read class). */
export async function variableIdsDigest(tab: Tab): Promise<string> {
  const out = await evalInTab(tab, {
    code: `const P = null;\n${VARIABLE_IDS_DIGEST}`,
    cls: "read",
    hold: false,
    timeoutSec: 300,
  });
  return String(out.result);
}

/** True when the open file has same-name collections, variables or styles (read class). */
export async function sameNames(tab: Tab): Promise<boolean> {
  const out = await evalInTab(tab, {
    code: `const P = null;\n${SAME_NAMES}`,
    cls: "read",
    hold: false,
    timeoutSec: 300,
  });
  return out.result === true;
}

/**
 * Digest of the open file for a restore without REST (Plugin API, read class; src/gate-check.ts EXPORT_DIGEST: the
 * JSON_REST_V1 export of each page and the local styles, with ids).
 */
export async function documentDigest(tab: Tab): Promise<string> {
  const out = await evalInTab(tab, {
    code: `const P = null;\n${EXPORT_DIGEST}`,
    cls: "read",
    hold: false,
    timeoutSec: 300,
    maxBytes: 1 << 20,
  });
  return (out.result as { digest: string }).digest;
}

export interface SaveDigestOpts {
  /** The exact title of the version (a restore without REST finds the version by this title). */
  title?: string;
  /**
   * Also journal the Plugin API document digest. Default: when no REST token is used (src/rest.ts): a restore without
   * REST can prove the document of the version only against this digest.
   */
  withDocument?: boolean;
  readDocument?: (tab: Tab) => Promise<string>;
  /** Reader of the variables digest with ids (default variableIdsDigest). */
  readIds?: (tab: Tab) => Promise<string>;
  /**
   * Only a version that a restore without a token can verify: when the
   * document digest is journaled (no REST token), a digest read that fails or changes gives VERSION_FAILED (after the
   * save with details.versionId) and the action does not run.
   */
  requireDocument?: boolean;
}

function noRestToken(): boolean {
  try {
    return restToken("the REST checks of a restore") === undefined;
  } catch {
    // restMode "token" without a token: the restore will need REST and refuse; no page digest is needed.
    return false;
  }
}

/**
 * Runs save (a version save that returns the id) between two digests of the local variables (and, without REST, of
 * the document). When both digests are equal, a journal line "version.variables" keeps them with the version id and
 * title. A failed digest read never stops the save unless opts.requireDocument: the line is then not written (a restore
 * to that version reports variables "not compared", and without REST the document "unverified").
 */
export async function saveWithVariables(
  tab: Tab,
  fileKey: string,
  save: () => Promise<string | null>,
  read: (tab: Tab) => Promise<string> = variablesDigest,
  opts: SaveDigestOpts = {},
): Promise<string | null> {
  // restMode token without a token: a version that no restore could verify; refuse before it.
  if (opts.requireDocument === true && opts.withDocument === undefined)
    restToken("a verified version before a write or a gate confirm");
  const withDoc = opts.withDocument ?? noRestToken();
  const readDoc = opts.readDocument ?? documentDigest;
  const readIds = opts.readIds ?? variableIdsDigest;
  // A version that a restore without a token must verify (requireDocument): no version without both digests before
  // the save, and no action when they are missing or changed after it.
  const required = opts.requireDocument === true && withDoc;
  const before = await read(tab).catch(() => undefined);
  const idsBefore = before !== undefined ? await readIds(tab).catch(() => undefined) : undefined;
  const docBefore = withDoc ? await readDoc(tab).catch(() => undefined) : undefined;
  const tokenTip =
    "A REST token (FIGMA_ACCESS_TOKEN with restMode token or auto) avoids this check, for example on a large file whose digest read times out (docs/NO-TOKEN.md).";
  if (required && (before === undefined || idsBefore === undefined || docBefore === undefined))
    throw new CliFailure(
      "VERSION_FAILED",
      `The digest read of the file failed before the version "${opts.title ?? ""}", so a restore without a token could not verify that version; no version was saved and the action did not run. Run it again (a gate confirm needs a new plan). ${tokenTip}`,
    );
  // Just before the save, after the digest reads that can take minutes: no version for a
  // client that no longer waits.
  if (clientGone())
    throw new CliFailure(
      "VERSION_FAILED",
      `The client stopped waiting for this request; the version "${opts.title ?? ""}" was not saved and the action did not run.`,
    );
  const id = await save();
  // The time of the save: a restore compares it with the time of the panel row (the reads below can take minutes).
  const savedAt = new Date().toISOString();
  if (id === null || before === undefined) return id;
  const after = await read(tab).catch(() => undefined);
  const idsAfter = idsBefore !== undefined ? await readIds(tab).catch(() => undefined) : undefined;
  const docAfter = withDoc && docBefore !== undefined ? await readDoc(tab).catch(() => undefined) : undefined;
  if (required && (after === undefined || idsAfter === undefined || docAfter === undefined))
    throw new CliFailure(
      "VERSION_FAILED",
      `The version "${opts.title ?? id}" was saved, but the digest read of the file after it failed, so a restore without a token could not verify it; the action did not run. Run it again (a gate confirm needs a new plan): it saves a new version. ${tokenTip}`,
      { versionId: id },
    );
  if (required && (after !== before || idsAfter !== idsBefore || docAfter !== docBefore))
    throw new CliFailure(
      "VERSION_FAILED",
      `The version "${opts.title ?? id}" was saved, but the file changed during the save, so a restore without a token could not verify it; the action did not run. Run it again (a gate confirm needs a new plan): it saves a new version.`,
      { versionId: id },
    );
  if (after === before)
    appendJournal({
      time: savedAt,
      fileKey,
      fileName: tab.info.fileName,
      command: VERSION_VARIABLES_COMMAND,
      label: "variables digest of a saved version",
      versionId: id,
      ...(opts.title !== undefined ? { versionTitle: opts.title } : {}),
      variablesDigest: before,
      // Not stable or not read: the line says so, so that a restore never treats the file
      // as equal to the version by the older digests alone.
      ...(idsBefore !== undefined && idsAfter === idsBefore
        ? { variableIdsDigest: idsBefore }
        : { variableIdsUnstable: true as const }),
      ...(docBefore !== undefined && docAfter === docBefore
        ? { documentDigest: docBefore, documentDigestFormat: DOCUMENT_DIGEST_FORMAT }
        : {}),
      result: `variables ${before}`,
      durationMs: 0,
    });
  return id;
}

/** Format 3 distinguishes items with the same name. The restore check also reads digests saved in format 2. */
export const DOCUMENT_DIGEST_FORMAT = 3;

export interface JournaledVersion {
  versionId: string;
  variablesDigest: string;
  documentDigest?: string;
  /** Format of documentDigest (2 or 3). */
  documentDigestFormat?: number;
  /** Digest of the variables with ids, when the journal line has it. */
  variableIdsDigest?: string;
  /** This build could not prove the ids digest at the save. */
  variableIdsUnstable?: true;
  /** Time of the journal line (ISO), just after the save: the restore compares it with the time in the panel row. */
  time?: string;
}

/**
 * The journaled versions of a file with this exact title (newest first). A restore without REST needs exactly one:
 * the version panel shows the title, not the id.
 */
export function journaledByTitle(fileKey: string, title: string, dir = journalDir()): JournaledVersion[] {
  let files: string[];
  try {
    files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl"))
      .sort()
      .reverse();
  } catch {
    return [];
  }
  const out: JournaledVersion[] = [];
  const seen = new Set<string>();
  for (const f of files)
    for (const l of fs.readFileSync(path.join(dir, f), "utf8").split("\n").reverse()) {
      if (!l.includes(VERSION_VARIABLES_COMMAND)) continue;
      try {
        const e = JSON.parse(l) as Record<string, unknown>;
        if (
          e["command"] !== VERSION_VARIABLES_COMMAND ||
          e["fileKey"] !== fileKey ||
          e["versionTitle"] !== title ||
          typeof e["versionId"] !== "string" ||
          typeof e["variablesDigest"] !== "string" ||
          seen.has(e["versionId"])
        )
          continue;
        seen.add(e["versionId"]);
        out.push({
          versionId: e["versionId"],
          variablesDigest: e["variablesDigest"],
          // Formats 2 and 3 give the same digest for a file without same-name items.
          ...(typeof e["documentDigest"] === "string" &&
          (e["documentDigestFormat"] === DOCUMENT_DIGEST_FORMAT || e["documentDigestFormat"] === 2)
            ? { documentDigest: e["documentDigest"], documentDigestFormat: e["documentDigestFormat"] }
            : {}),
          ...(typeof e["variableIdsDigest"] === "string" ? { variableIdsDigest: e["variableIdsDigest"] } : {}),
          ...(e["variableIdsUnstable"] === true ? { variableIdsUnstable: true as const } : {}),
          ...(typeof e["time"] === "string" ? { time: e["time"] } : {}),
        });
      } catch {
        // a broken line is skipped
      }
    }
  return out;
}

/** The journaled variable digest of a version (newest journal files first), or undefined. */
export function journaledVariables(fileKey: string, versionId: string, dir = journalDir()): string | undefined {
  const v = journaledField(fileKey, versionId, "variablesDigest", dir);
  return typeof v === "string" ? v : undefined;
}

/**
 * The journaled digest of the variables with ids of a version: undefined for a line of an earlier version (no field),
 * null when this build could not prove it at the save (unstable or not read).
 */
export function journaledVariableIds(
  fileKey: string,
  versionId: string,
  dir = journalDir(),
): string | null | undefined {
  if (journaledField(fileKey, versionId, "variableIdsUnstable", dir) === true) return null;
  const v = journaledField(fileKey, versionId, "variableIdsDigest", dir);
  return typeof v === "string" ? v : undefined;
}

function journaledField(
  fileKey: string,
  versionId: string,
  field: "variablesDigest" | "variableIdsDigest" | "variableIdsUnstable",
  dir: string,
): unknown {
  let files: string[];
  try {
    files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl"))
      .sort()
      .reverse();
  } catch {
    return undefined;
  }
  for (const f of files) {
    // Newest line first inside a file too.
    const lines = fs.readFileSync(path.join(dir, f), "utf8").split("\n").reverse();
    for (const l of lines) {
      if (!l.includes(versionId)) continue;
      try {
        const e = JSON.parse(l) as Record<string, unknown>;
        if (
          e["command"] === VERSION_VARIABLES_COMMAND &&
          e["fileKey"] === fileKey &&
          e["versionId"] === versionId &&
          typeof e["variablesDigest"] === "string"
        ) {
          return e[field];
        }
      } catch {
        // a broken line is skipped
      }
    }
  }
  return undefined;
}
