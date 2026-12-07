// Write and gate policy: deny list of work files, write guard, one-time confirm codes, journal.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { currentCaller } from "./caller.ts";
import { CliFailure } from "./errors.ts";
import { config } from "./config.ts";
import { restToken } from "./rest.ts";
import { assertTestSandbox, toolHome } from "./paths.ts";
import type { FigmaUrlInfo } from "./url.ts";

/**
 * Work files of the user config (src/config.ts): read only. Write and gate classes need --work-file for these keys and
 * for any branch whose main key is one of them.
 */
export const DENY_KEYS: readonly string[] = config().workFiles.map((w) => w.key);

/** Config "blockWorkFiles": true refuses all access to work files, also reads and navigations. */
export const BLOCK_ALL_ACCESS_TO_WORK_FILES: boolean = config().blockWorkFiles;

/** Throws DENIED_FILE for any URL of a deny-listed file while BLOCK_ALL_ACCESS_TO_WORK_FILES is on. */
/**
 * Main file key of a file through REST GET /v1/files/:key?depth=1&branch_data=true (token FIGMA_ACCESS_TOKEN):
 * mainFileKey for a branch, the key itself for a main file. Throws if the answer is not available.
 */
export async function fetchMainKey(
  key: string,
  token: string | undefined = restToken("the REST proof of the main file of a branch"),
  timeoutMs = 30_000,
): Promise<string> {
  if (token === undefined || token === "")
    throw new Error("no REST token (FIGMA_ACCESS_TOKEN unset or restMode no-token)");
  const r = await fetch(`https://api.figma.com/v1/files/${encodeURIComponent(key)}?depth=1&branch_data=true`, {
    headers: { "X-Figma-Token": token },
    signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
  });
  if (!r.ok) throw new Error(`REST ${r.status}`);
  const body = (await r.json()) as { mainFileKey?: unknown; name?: unknown; document?: unknown };
  // A file answer has a name and a document; anything else is no proof.
  if (
    typeof body.name !== "string" ||
    typeof body.document !== "object" ||
    body.document === null ||
    Array.isArray(body.document)
  )
    throw new Error("unexpected REST answer");
  if (body.mainFileKey !== undefined && typeof body.mainFileKey !== "string") throw new Error("unexpected mainFileKey");
  return typeof body.mainFileKey === "string" ? body.mainFileKey : key;
}

/**
 * (security): a short URL (/design/<key>/) can name a branch of a work file; its key is not on the deny
 * list. Before a navigation to a key that is not a canonical branch URL and not the scratch file, prove its main key
 * by REST; a work main key is refused; if the proof is not available, the navigation is refused (fail closed).
 */
/** Branch key -> the REST proof of its main file key in this process. */
const PROVED_BRANCH_MAIN = new Map<string, Promise<string>>();

export async function assertNotWorkBranch(
  fileKey: string | undefined,
  branchKey: string | undefined,
  resolve: (key: string) => Promise<string> = (k) => fetchMainKey(k),
  block = BLOCK_ALL_ACCESS_TO_WORK_FILES,
  /**
   * The wait of this call for the proof. The REST request is shared and has its own limit
   * (fetchMainKey); the end of one wait ends only that call.
   */
  waitMs?: number,
): Promise<void> {
  if (!block || fileKey === undefined) return;
  const waitFor = <T>(p: Promise<T>): Promise<T> =>
    waitMs === undefined
      ? p
      : Promise.race([
          p,
          new Promise<never>((_r, reject) =>
            setTimeout(() => reject(new Error(`REST proof not ready within ${waitMs} ms`)), waitMs).unref(),
          ),
        ]);
  if (branchKey !== undefined) {
    //  /design/<main>/branch/<branch>/ names <main> as a claim of the client. The branch is
    // accepted only when REST proves that its main file is <main> (and <main> is not a work file); without a proof
    // (no token) it is refused (fail closed).
    // A deny-listed branch key is refused by the deny check. A scratch key as a branch is no exception: the pair
    // (main, branch) is the claim to prove.
    if (DENY_KEYS.includes(branchKey)) return;
    // The main file of a branch never changes: a proof is kept for the process, so each later use of the branch (a
    // warm tab, another URL with another claimed main) is compared with it without a new request.
    // One request per branch also for calls at the same time: the request in flight is shared.
    let bmain: string;
    let pending = PROVED_BRANCH_MAIN.get(branchKey);
    if (pending === undefined) {
      pending = resolve(branchKey);
      PROVED_BRANCH_MAIN.set(branchKey, pending);
      pending.catch(() => {
        if (PROVED_BRANCH_MAIN.get(branchKey) === pending) PROVED_BRANCH_MAIN.delete(branchKey); // a failure is not kept
      });
    }
    try {
      bmain = await waitFor(pending);
    } catch (e) {
      throw new CliFailure(
        "DENIED_FILE",
        `Branch ${branchKey}: its main file can not be proved (${e instanceof Error ? e.message : String(e)}); while work files are blocked a branch needs FIGMA_ACCESS_TOKEN.`,
      );
    }
    // A file that is not a branch has no mainFileKey: fetchMainKey gives its own key. Then it is no branch of <main>
    // (/design/S/branch/S/).
    if (bmain === branchKey)
      throw new CliFailure("DENIED_FILE", `File ${branchKey} is not a branch (no main file); the URL names it as one.`);
    if (bmain !== fileKey)
      throw new CliFailure(
        "DENIED_FILE",
        `Branch ${branchKey} belongs to file ${bmain}, not to ${fileKey} as the URL says.`,
      );
    assertAccessAllowed([bmain], DENY_KEYS, block);
    return;
  }
  if (SCRATCH_KEYS.includes(fileKey) || DENY_KEYS.includes(fileKey)) return; // the deny check covers work keys
  let main: string;
  try {
    main = await waitFor(resolve(fileKey));
  } catch (e) {
    throw new CliFailure(
      "DENIED_FILE",
      `File ${fileKey} may be a branch of a work file and its main file can not be proved (${e instanceof Error ? e.message : String(e)}). Set FIGMA_ACCESS_TOKEN.`,
    );
  }
  assertAccessAllowed([main], DENY_KEYS, block);
}

export function assertAccessAllowed(
  keys: (string | undefined)[],
  deny: readonly string[] = DENY_KEYS,
  block = BLOCK_ALL_ACCESS_TO_WORK_FILES,
): void {
  if (!block) return;
  const hit = keys.find((k) => k !== undefined && deny.includes(k));
  if (hit !== undefined)
    throw new CliFailure("DENIED_FILE", `No access to work file ${hit} (also no read) while the block is enabled.`, {
      key: hit,
    });
}

/** Scratch files of the config and their branches (by main key): write targets without a location proof. */
export const SCRATCH_KEYS: readonly string[] = config().scratchKeys;
/** Project id of the test folder of the config, or undefined (no test folder: no file is proved by location). */
export const TEST_FOLDER_ID: string | undefined = config().testFolder?.id;
/** Keys that the config permits as write targets ("releasedKeys"). */
export const OWNER_RELEASED_KEYS: readonly string[] = config().releasedKeys;

/**
 * Write and gate run only in: the scratch file (or its branch), a file proven to be in the test folder, or a key the
 * owner released. Else DENIED_FILE ("cannot prove"). Location comes from the editor sidebar (src/location.ts).
 */
/**
 * True if a key alone allows the target: a scratch file or a branch of it, or a released key (that file only, not its
 * branches). No location proof needed.
 */
export function allowedByKey(fileKey: string, mainKey: string | undefined): boolean {
  return (
    OWNER_RELEASED_KEYS.includes(fileKey) || [fileKey, mainKey].some((k) => k !== undefined && SCRATCH_KEYS.includes(k))
  );
}

export function assertAllowedTarget(
  fileKey: string,
  mainKey: string | undefined,
  loc: { kind: string; id?: string },
): void {
  if (allowedByKey(fileKey, mainKey)) return;
  if (TEST_FOLDER_ID !== undefined && loc.kind === "project" && loc.id === TEST_FOLDER_ID) return;
  throw new CliFailure(
    "DENIED_FILE",
    `Write and gate run only in a scratch file, in the test folder${TEST_FOLDER_ID !== undefined ? ` ${TEST_FOLDER_ID}` : " (none in the config)"}, or in a released key of the config; this file is in ${loc.kind}${loc.id !== undefined ? ` ${loc.id}` : ""}.`,
    { location: loc },
  );
}

/**
 * A merge changes the main file: the main file needs its own permit, by key (released or
 * scratch) or by location (the test folder); a permit of the branch is not one for its main file.
 */
export function assertMergeMainAllowed(mainKey: string, loc: { kind: string; id?: string }, workFile = false): void {
  // With --work-file the main file may be a work file of the config; else the permits of other files.
  if (workFile && DENY_KEYS.includes(mainKey)) return;
  assertAllowedTarget(mainKey, undefined, loc);
}

export interface WriteTarget {
  /** Keys from the request URL. */
  requested: FigmaUrlInfo;
  /** Keys from the final URL of the open tab. */
  final: FigmaUrlInfo;
  /** figma.fileKey read in the page. */
  pageFileKey: string | undefined;
  /** True if the page shows the file as a branch (final URL /branch/ or the branch file name control). */
  pageIsBranch: boolean;
}

/**
 * Throws DENIED_FILE or USAGE unless a write or gate on this target is permitted. Fail closed. Work files (the deny
 * list and their canonical branches): permitted only with workFile (flag --work-file); workFile on any other
 * file is a USAGE error, so that the flag never skips the location proof of another file.
 */
export function assertWritable(
  t: WriteTarget,
  expectFileKey: string | undefined,
  deny: readonly string[] = DENY_KEYS,
  workFile = false,
): string {
  const keys = [t.requested.fileKey, t.requested.branchKey, t.final.fileKey, t.final.branchKey, t.pageFileKey].filter(
    (k): k is string => k !== undefined,
  );
  const hit = keys.find((k) => deny.includes(k));
  if (hit !== undefined && !workFile)
    throw new CliFailure(
      "DENIED_FILE",
      `File key ${hit} is a work file: a write or gate needs --work-file with --expect-file-key and --label.`,
      { key: hit },
    );
  if (t.pageFileKey === undefined)
    throw new CliFailure("DENIED_FILE", "figma.fileKey is not readable: the file is not identified.");
  // A branch must show its main key in the final URL (/design/<main>/branch/<branch>/): else the main key is unknown.
  if (t.pageIsBranch && t.final.branchKey === undefined) {
    throw new CliFailure(
      "DENIED_FILE",
      "The file is a branch, but the main file key is unknown. Open the canonical branch URL.",
    );
  }
  if (hit === undefined && workFile)
    throw new CliFailure(
      "USAGE",
      `--work-file is only for work files of the config (${
        config()
          .workFiles.map((w) => w.name)
          .join(", ") || "none"
      }) and their branches.`,
    );
  // The work-file status comes from the open tab (final URL and figma.fileKey), never from the request URL alone: a
  // warm tab of another file can serve a request URL that names a work file.
  if (workFile && ![t.final.fileKey, t.final.branchKey, t.pageFileKey].some((k) => k !== undefined && deny.includes(k)))
    throw new CliFailure(
      "DENIED_FILE",
      "--work-file: the open tab does not show a work file (its URL and figma.fileKey name no work key).",
    );
  const openKey = t.final.branchKey ?? t.final.fileKey;
  if (expectFileKey === undefined) throw new CliFailure("USAGE", "Write and gate need --expect-file-key <key>.");
  if (expectFileKey !== openKey || expectFileKey !== t.pageFileKey) {
    throw new CliFailure(
      "DENIED_FILE",
      `--expect-file-key ${expectFileKey} does not match the open file ${t.pageFileKey ?? "?"}.`,
      {
        open: t.pageFileKey ?? null,
      },
    );
  }
  return openKey ?? expectFileKey;
}

// ---------- confirm codes ----------

export interface GateRecord {
  code: string;
  fileKey: string;
  action: string;
  paramsHash: string;
  expiresAt: number;
  /** Hash of what the plan showed (items, counts, dialog text): the confirm checks it again before the click. */
  bindHash?: string;
  /** The plan needs the owner's words (a publish that removes assets): checked before the code is used. */
  needsOwnerWord?: boolean;
  /**
   * The plan decided needsOwnerWord (every record of this build). A record without it comes from an older build
   * For a gate whose plan can need the words, they are asked before the code is used.
   */
  ownerWordDecided?: true;
}

/** throws CONFIRM_INVALID if the screen now shows something else than the plan. */
export function assertSameBind(rec: { bindHash?: string }, current: unknown): void {
  if (rec.bindHash === undefined) return;
  if (paramsHash(current) !== rec.bindHash) {
    throw new CliFailure(
      "CONFIRM_INVALID",
      "The screen changed since the plan (other items or counts). Make a new plan.",
      { reason: "plan changed" },
    );
  }
}

const CODE_TTL_MS = 15 * 60 * 1000;

function gateFile(): string {
  return path.join(toolHome(), "gates.json");
}

function readGates(file: string): GateRecord[] {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as GateRecord[];
  } catch {
    return [];
  }
}

function writeGates(file: string, recs: GateRecord[]): void {
  assertTestSandbox(file);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(recs), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function paramsHash(params: unknown): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(params ?? null))
    .digest("hex")
    .slice(0, 16);
}

/** Issues a one-time code bound to file, action and parameters, valid 15 minutes. */
export function issueCode(
  fileKey: string,
  action: string,
  params: unknown,
  now = Date.now(),
  file = gateFile(),
  bind?: unknown,
  needsOwnerWord = false,
): GateRecord {
  const code = crypto.randomBytes(5).toString("hex").toUpperCase();
  const rec: GateRecord = {
    code,
    fileKey,
    action,
    paramsHash: paramsHash(params),
    expiresAt: now + CODE_TTL_MS,
    ownerWordDecided: true,
  };
  if (bind !== undefined) rec.bindHash = paramsHash(bind);
  if (needsOwnerWord) rec.needsOwnerWord = true;
  writeGates(file, [...readGates(file).filter((r) => r.expiresAt > now), rec]);
  return rec;
}

/** The record of a code without using it (undefined if unknown). */
export function peekCode(code: string, file = gateFile()): GateRecord | undefined {
  return readGates(file).find((r) => r.code === code);
}

/** Consumes a code. Throws CONFIRM_INVALID with the reason. A code works once. */
export function consumeCode(
  code: string,
  fileKey: string,
  action: string,
  params: unknown,
  now = Date.now(),
  file = gateFile(),
): GateRecord {
  const recs = readGates(file);
  const rec = recs.find((r) => r.code === code);
  if (rec === undefined)
    throw new CliFailure("CONFIRM_INVALID", "Unknown or used confirm code.", { reason: "unknown" });
  const reason =
    rec.expiresAt <= now
      ? "expired"
      : rec.fileKey !== fileKey
        ? "other file"
        : rec.action !== action
          ? "other action"
          : rec.paramsHash !== paramsHash(params)
            ? "other parameters"
            : undefined;
  if (reason !== undefined)
    throw new CliFailure("CONFIRM_INVALID", `The confirm code does not fit: ${reason}.`, { reason });
  writeGates(
    file,
    recs.filter((r) => r.code !== code),
  );
  return rec;
}

// ---------- journal ----------

export interface JournalEntry {
  time: string;
  fileKey: string;
  fileName: string;
  command: string;
  label: string;
  scriptSha256?: string;
  versionId?: string | null;
  /** Exact title of a saved version (unique tag). */
  versionTitle?: string;
  step?: "write" | "plan" | "confirm" | "intent";
  /** Id of one write or gate operation: the intent line and the result line share it. */
  opId?: string;
  result: string;
  durationMs: number;
  /** Caller of the daemon request (header X-Figma-Headless-Cli-Caller); set by appendJournal when absent. */
  caller?: string;
  /** True for a write or gate on a work file. */
  workFile?: true;
  /** The owner's words for a destructive gate. */
  ownerWord?: string;
  /** A library.publish confirm without ownerWord by the setting unattendedPublish ("unattended publish"). */
  unattendedPublish?: true;
  /** Source of that setting: "config" (config field unattendedPublish) or "env" (FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH). */
  unattendedPublishSource?: "config" | "env";
  /** Digest of the local variables with their ids at the same time. */
  variableIdsDigest?: string;
  /** The ids digest was not stable or not readable at the save. */
  variableIdsUnstable?: true;
  /** Digest of the local variables when figma-headless-cli saved this version. */
  variablesDigest?: string;
  /** Id of a test run (FIGMA_HEADLESS_CLI_TEST_RUN); never in the owner's journal. */
  testRun?: string;
  /** Real path of the config file (null: defaults) and its hash; set by appendJournal on every line. */
  configFile?: string | null;
  configHash?: string;
}

/** Journal folder: config "journalDir" (default <home>/journal). FIGMA_HEADLESS_CLI_JOURNAL overrides it (tests). */
export function journalDir(): string {
  return process.env["FIGMA_HEADLESS_CLI_JOURNAL"] ?? config().journalDir;
}

/** Saves the script by its hash next to the journal (no script text in the journal line). Returns the hash. */
export function saveScript(code: string, dir = journalDir()): string {
  const sha = crypto.createHash("sha256").update(code).digest("hex");
  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
  const f = path.join(dir, "scripts", `${sha}.js`);
  if (!fs.existsSync(f)) fs.writeFileSync(f, code, { mode: 0o600 });
  return sha;
}

export function appendJournal(e: JournalEntry, dir = journalDir()): string {
  // A test run never writes the user's journal (unit tests wrote 6 lines there).
  assertTestSandbox(dir);
  // The config decides the policy: every line names it.
  e = { ...e, configFile: config().file, configHash: config().hash };
  const caller = e.caller ?? currentCaller();
  if (caller !== undefined) e = { ...e, caller };
  const run = process.env["FIGMA_HEADLESS_CLI_TEST_RUN"];
  if (run !== undefined) e = { ...e, testRun: run };
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${e.time.slice(0, 10)}.jsonl`);
  fs.appendFileSync(f, `${JSON.stringify(e)}\n`, { mode: 0o600 });
  return f;
}

/**
 * an intent line before the change, a result line after it. If the intent line can not be
 * written, the change does not run. If the result line fails after the change, the error says applied: true with the
 * opId, so that a caller checks the file before a retry.
 */
/**
 * Error codes that are raised before a change starts (version save, bind check, deny list, usage). BUSY is not in the
 * list: the rate guard can raise it in the middle of a change. A step can also set
 * details.mayHaveApplied = true itself.
 */
const NOT_STARTED_CODES = new Set<string>([
  "VERSION_FAILED",
  "CONFIRM_INVALID",
  "CONFIRM_REQUIRED",
  "DENIED_FILE",
  "USAGE",
]);

export async function journaled<T>(
  base: Omit<JournalEntry, "time" | "result" | "durationMs" | "step" | "opId">,
  step: "write" | "confirm",
  run: () => Promise<{ value: T; summary: string; versionId?: string | null; scriptSha256?: string }>,
  append: (e: JournalEntry) => string = appendJournal,
  /** Set by the run when it chose its batch version: an error line carries it. */
  progress: { versionId?: string | null } = {},
): Promise<{ value: T; journalFile: string; opId: string }> {
  const opId = crypto.randomBytes(4).toString("hex");
  try {
    append({ ...base, time: new Date().toISOString(), step: "intent", opId, result: `intent: ${step}`, durationMs: 0 });
  } catch (e) {
    throw new CliFailure("INTERNAL", "The journal is not writable; the change did not run.", {
      cause: e instanceof Error ? e.message.split("\n")[0] : String(e),
    });
  }
  const t0 = Date.now();
  let r: Awaited<ReturnType<typeof run>>;
  try {
    r = await run();
  } catch (e) {
    // a failed change can be partly applied (a write script that stopped after some nodes,
    // a click that went through before a timeout). Only codes that are raised before the change starts prove "not
    // applied".
    const code = e instanceof CliFailure ? e.code : "INTERNAL";
    const details0 = e instanceof CliFailure ? e.details : undefined;
    const mayHaveApplied = details0?.["mayHaveApplied"] === true || !NOT_STARTED_CODES.has(code);
    try {
      append({
        ...base,
        time: new Date().toISOString(),
        step,
        opId,
        result: `error: ${code}${mayHaveApplied ? " (may have applied: check the file before a retry)" : ""}`,
        durationMs: Date.now() - t0,
        ...(progress.versionId !== undefined ? { versionId: progress.versionId } : {}),
      });
    } catch {
      // The error of the change is the important one.
    }
    const message = e instanceof Error ? e.message : String(e);
    const details = e instanceof CliFailure ? e.details : undefined;
    throw new CliFailure(
      code,
      mayHaveApplied
        ? `${message} The change may have applied in part (opId ${opId}): check the file before a retry.`
        : message,
      {
        ...details,
        opId,
        mayHaveApplied,
        ...(progress.versionId !== undefined ? { versionId: progress.versionId } : {}),
      },
    );
  }
  try {
    const entry: JournalEntry = {
      ...base,
      time: new Date().toISOString(),
      step,
      opId,
      result: r.summary,
      durationMs: Date.now() - t0,
    };
    if (r.versionId !== undefined) entry.versionId = r.versionId;
    if (r.scriptSha256 !== undefined) entry.scriptSha256 = r.scriptSha256;
    return { value: r.value, journalFile: append(entry), opId };
  } catch (e) {
    throw new CliFailure(
      "INTERNAL",
      `The change was applied, but its journal line failed (opId ${opId}). Check the file before a retry.`,
      { opId, applied: true, cause: e instanceof Error ? e.message.split("\n")[0] : String(e) },
    );
  }
}
