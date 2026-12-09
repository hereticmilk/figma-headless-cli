// Operations that drive the Figma interface (Playwright, elements by ARIA role and name), and the gate flow.
// Where the interface has no roles (for example the branch review cards), the output has fragile: true.
import type { Locator, Page } from "playwright-core";
import {
  openBranchReview,
  parseReviewAria,
  parseReviewText,
  resolveShotPath,
  reviewItems,
  safeClick,
  shoot,
} from "./commands.ts";
import { createDraft, readPending } from "./drafts.ts";
import { parseHistory, parseHistorySnapshot, yamlValue, type HistoryEntry } from "./history.ts";
import { config } from "./config.ts";
import { CliFailure } from "./errors.ts";
import { OPENER_EXCEPTIONS, assertClickAllowed } from "./guards.ts";
import {
  inTab,
  readScript,
  saveVersion,
  str,
  timeoutSec,
  url,
  withWrite,
  type Input,
  type OpCtx,
  type OpHandler,
  type OpResult,
} from "./ops.ts";
import { versionThenConfirm } from "./versioning.ts";
import { policyLocation } from "./location.ts";
import {
  allowedByKey,
  DENY_KEYS,
  appendJournal,
  assertAllowedTarget,
  assertMergeMainAllowed,
  assertSameBind,
  assertWritable,
  consumeCode,
  peekCode,
  issueCode,
  journaled,
  paramsHash,
} from "./policy.ts";
import {
  documentDigest,
  journaledByTitle,
  journaledVariableIds,
  journaledVariables,
  sameNames,
  variableIdsDigest,
  variablesDigest,
  type JournaledVersion,
} from "./version-vars.ts";
import {
  assertNotFailStopped,
  closePage,
  evalInTab,
  fileKeyOf,
  pageFileKey as readPageFileKey,
  tabIsBranch,
  Tabs,
  withTimeout,
  type Tab,
} from "./tabs.ts";
import {
  DOC_DIGEST,
  LIBRARY_ASSETS,
  LIBRARY_STATUSES,
  REMOTE_ASSETS,
  assetBind,
  assetItems,
  notPublished,
  notInFile,
  removedPublished,
  restPublished,
  notUpdated,
  unplannedChanges,
  updateHits,
  updateProblems,
  pollUntil,
  readError,
  remotePublishTimes,
  fetchJson,
  restDocDigest,
  restToken,
  restVersions,
  stillPublished,
  toPublish,
  toUnpublish,
  type DocDigest,
  type FetchJson,
  type LibraryAsset,
  type PublishedRef,
  type RemoteAsset,
  type RestVersion,
} from "./gate-check.ts";
import { parseFigmaFileUrl, parseFigmaUrl } from "./url.ts";
import { PUBLISH_WAIT_MS, assertPollTime, outsidePoll, pollTimeLeft } from "./deadline.ts";
import { needsToken } from "./rest.ts";

// ---------- gate flow ----------

export interface GatePlanPart {
  summary: string;
  items: { name: string; kind?: string; change?: string }[];
  counts?: Record<string, number>;
  notes: string[];
  fragile: boolean;
  /** False when the interface does not allow the action now (for example conflicts): no code is issued. */
  possible: boolean;
  /** What the confirm must see again before the click (bound to the code by hash). */
  bind?: unknown;
  /** The confirm of this plan needs the owner's words (checked before the code is used). */
  needsOwnerWord?: boolean;
  /**
   * Checks of the result that can not run now (no REST token: src/rest.ts). The confirm then reports done: false with
   * verify.status "unverified" (never done: true without the check).
   */
  unverified?: string[];
}

/**
 * The result of a confirm with the unverified rule: done only when the spec verified the result and no check was
 * skipped; verify.status "verified", "unverified" (a check could not run without REST) or "not verified" (the checks
 * ran and did not pass).
 */
export function gateOutcome(r: { done: boolean; notes: string[]; verify?: Record<string, unknown> }): {
  done: boolean;
  notes: string[];
  verify: Record<string, unknown>;
} {
  const raw = r.verify?.["unverified"];
  const unverified = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
  const done = r.done && unverified.length === 0;
  const status = done ? "verified" : unverified.length > 0 ? "unverified" : "not verified";
  return {
    done,
    notes:
      unverified.length > 0
        ? // Not only a missing token can make a check skip: the reasons say why.
          [...r.notes, `Unverified: ${unverified.join("; ")}. done is false.`]
        : r.notes,
    verify: { ...r.verify, status, unverified },
  };
}

export interface GateSpec {
  action: string;
  /**
   * Destructive action (delete or archive a file, branch, page, collection, library-level
   * assets, unpublish a library): the confirm needs the code and the owner's words (`ownerWord`), on every file.
   */
  destructive?: true;
  /**
   * Destructive only now (owner approval on the confirm): library.publish without REST, where the deletions of
   * published assets can not be excluded. Deleting published styles needs the owner’s words, also in test files.
   */
  destructiveWhen?: () => boolean;
  /** Parameters bound to the code (besides file and action). */
  params(input: Input): unknown;
  /**
   * Reads the facts from the file, goes up to the confirm control, does not confirm, leaves the screen as it is for
   * the screenshot. ctx: for a gate that reads another file (merge: the main file).
   */
  plan(tab: Tab, input: Input, ctx?: OpCtx): Promise<GatePlanPart>;
  /**
   * Reads the facts again and checks them against the plan (check(current): CONFIRM_INVALID on a difference), awaits
   * beforeClick() (the version save; no version for a stale plan; it gives the exact title of the
   * saved version), confirms, then verifies the result from the file. done is true only when the result is verified;
   * verify holds the facts of that check.
   */
  confirm(
    tab: Tab,
    input: Input,
    check: (current: unknown) => void,
    beforeClick: () => Promise<string | void>,
    ctx?: OpCtx,
  ): Promise<{ done: boolean; notes: string[]; verify?: Record<string, unknown> }>;
  /** Closes dialogs after plan or confirm. */
  close(tab: Tab): Promise<void>;
  /** URL of the file that the confirm changes, when it is not this tab's file (merge: the main file). */
  versionTargetUrl?(tab: Tab): string | undefined;
}

async function gateTarget(tab: Tab, input: Input, changesMain = false): Promise<string> {
  const pageFileKey = await readPageFileKey(tab);
  const workFile = input["workFile"] === true;
  // Work files: only with --work-file (assertWritable refuses it on any other file); no location proof.
  const key = assertWritable(
    {
      requested: parseFigmaUrl(url(input)),
      final: parseFigmaUrl(tab.page.url()),
      pageFileKey: pageFileKey ?? undefined,
      pageIsBranch: await tabIsBranch(tab),
    },
    str(input, "expectFileKey"),
    undefined,
    workFile,
  );
  const final = parseFigmaUrl(tab.page.url());
  if (workFile) {
    // A merge writes to the main file: with --work-file it must be a work file too, or have a permit (a work-file branch of another main file).
    const main = final.branchKey !== undefined ? final.fileKey : undefined;
    if (changesMain && main !== undefined && !allowedByKey(main, undefined) && !DENY_KEYS.includes(main))
      assertMergeMainAllowed(main, await policyLocation(tab, [main]), true);
    return key;
  }
  // Location proof for each plan and each confirm: REST list of the test folder (no navigation), else a new tab;
  // cached 10 min per file key (never the warm sidebar).
  const mainKey = final.branchKey !== undefined ? final.fileKey : undefined;
  // A key that alone allows the target needs no location proof.
  if (!allowedByKey(key, mainKey))
    assertAllowedTarget(
      key,
      mainKey,
      await policyLocation(
        tab,
        [key, mainKey].filter((k): k is string => k !== undefined),
      ),
    );
  // A merge writes to the main file: its own permit.
  if (changesMain && mainKey !== undefined && !allowedByKey(mainKey, undefined))
    assertMergeMainAllowed(mainKey, await policyLocation(tab, [mainKey]));
  return key;
}

/**
 * A clear refusal or "not yet" in the owner's text (Russian and English). the owner's word is a traceable
 * record, not an authentication; this is an accident guard only, it does not parse the full meaning.
 */
export const OWNER_REFUSAL_RE =
  /(^|[^\p{L}])(нет|не|пока не|стоп|подожди|отмена|отмени|no|not|not yet|don'?t|do not|stop|wait|cancel|later)([^\p{L}]|$)/iu;

/**
 * For destructive gates, the confirm needs `ownerWord` (the owner's words for this case, as given in the
 * chat). Checked before the code is used, so a refused confirm does not spend the code. Returns the words or undefined.
 */
/** The gate as assertOwnerWord sees it: destructive also when destructiveWhen() is true now. */
export function ownerWordSpec(
  g: Pick<GateSpec, "action" | "destructive" | "destructiveWhen">,
): Pick<GateSpec, "action" | "destructive"> {
  return g.destructive === true || g.destructiveWhen?.() === true
    ? { action: g.action, destructive: true }
    : { action: g.action };
}

export function assertOwnerWord(
  g: Pick<GateSpec, "action" | "destructive">,
  input: Input,
  workFile = false,
): string | undefined {
  // every gate on a work file needs the owner's words, also a gate that is not destructive.
  if (g.destructive !== true && !workFile) return undefined;
  const w = (typeof input["ownerWord"] === "string" ? input["ownerWord"] : "").trim();
  if (w.length < 2)
    throw new CliFailure(
      "CONFIRM_REQUIRED",
      g.destructive === true
        ? `${g.action} is destructive - owner approval: give --owner-word '<the owner's words for this case>' with the code.`
        : `${g.action} on a work file needs the owner's approval: give --owner-word '<the owner's words for this case>' with the code.`,
      { destructive: g.destructive === true, workFile },
    );
  // Accident guard: a clear negation or "not yet" refuses. No trusted channel:
  // the caller obtains the approval in the chat; the journal keeps it.
  if (OWNER_REFUSAL_RE.test(w))
    throw new CliFailure(
      "CONFIRM_REQUIRED",
      `The owner's words contain a refusal or "not yet": "${w.slice(0, 120)}". Ask the owner again.`,
      { destructive: true },
    );
  return w.slice(0, 300);
}

/**
 * Unattended publish (config unattendedPublish or FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH, off by default): the source of
 * the setting when a confirm of this action needs no ownerWord, else undefined. Only library.publish, and never on a
 * work file (the work-file rules stay). The plan, the bind checks, the version before the click and the check after
 * the click do not change.
 */
export function unattendedPublishSource(action: string, input: Input): "config" | "env" | undefined {
  if (action !== "library.publish" || input["workFile"] === true) return undefined;
  const c = config();
  return c.unattendedPublish && c.unattendedPublishSource !== "default" ? c.unattendedPublishSource : undefined;
}

/** Runs fn with tab.workFileKey set, so that the in-page deny check passes. */
async function withWorkKey<R>(tab: Tab, workFile: boolean, key: string, fn: () => Promise<R>): Promise<R> {
  if (!workFile) return fn();
  tab.workFileKey = key;
  try {
    return await fn();
  } finally {
    delete tab.workFileKey;
  }
}

/** Two steps: plan (no confirm, one-time code) or confirm (valid code first, then the click). Both journaled. */
export async function runGate(tab: Tab, input: Input, g: GateSpec, ctx?: OpCtx): Promise<Record<string, unknown>> {
  const label = str(input, "label") ?? "";
  if (label.length < 3) throw new CliFailure("USAGE", "--label needs 3 or more characters.");
  const plan = input["plan"] === true;
  const code = str(input, "confirm", false);
  if (plan === (code !== undefined))
    throw new CliFailure("CONFIRM_REQUIRED", "Gate: give exactly one of --plan or --confirm <code>.");
  // Deny list and --expect-file-key before any click.
  const fileKey = await gateTarget(tab, input, g.versionTargetUrl !== undefined);
  const workFile = input["workFile"] === true;
  const base: {
    fileKey: string;
    fileName: string;
    command: string;
    label: string;
    ownerWord?: string;
    workFile?: true;
    unattendedPublish?: true;
    unattendedPublishSource?: "config" | "env";
  } = {
    fileKey,
    fileName: tab.info.fileName,
    command: g.action,
    label,
    ...(workFile ? { workFile: true as const } : {}),
  };
  const t0 = Date.now();
  if (plan) {
    try {
      const p = await g.plan(tab, input, ctx);
      const shot = await shoot(tab.page, resolveShotPath(undefined, `gate-${g.action}-${fileKey}`));
      let rec: { code: string; expiresAt: number } | undefined;
      if (p.possible)
        rec = issueCode(fileKey, g.action, g.params(input), Date.now(), undefined, p.bind, p.needsOwnerWord === true);
      // The hash of the change list that the code is bound to: the plan shows it, the
      // journal keeps it, the confirm re-reads the list and refuses on a difference (assertSameBind).
      const bindHash = p.bind !== undefined ? paramsHash(p.bind) : undefined;
      const journal = appendJournal({
        time: new Date().toISOString(),
        ...base,
        step: "plan",
        result:
          `${p.possible ? "code issued" : "not possible"}${bindHash !== undefined ? ` bind ${bindHash.slice(0, 16)}` : ""}: ${p.summary}`.slice(
            0,
            300,
          ),
        durationMs: Date.now() - t0,
      });
      if (!p.possible)
        throw new CliFailure("GATE_REJECTED", `The interface does not allow ${g.action} now: ${p.summary}`, {
          notes: p.notes,
          screenshot: shot.path,
        });
      return {
        step: "plan",
        action: g.action,
        fileKey,
        fileName: tab.info.fileName,
        confirmCode: rec?.code ?? "",
        expiresAt: new Date(rec?.expiresAt ?? Date.now()).toISOString(),
        summary: p.summary,
        items: p.items,
        ...(p.counts !== undefined ? { counts: p.counts } : {}),
        ...(bindHash !== undefined ? { bindHash } : {}),
        ...(p.unverified !== undefined && p.unverified.length > 0 ? { unverified: p.unverified } : {}),
        screenshot: shot.path,
        fragile: p.fragile,
        notes: p.notes,
        journal: { file: journal },
      };
    } finally {
      await g.close(tab).catch(() => undefined);
    }
  }
  // Destructive gates: the owner's words first (the code stays valid if they are missing).
  // A plan that needs the owner's words (a publish that removes assets) marks its code: checked here, before the code
  // is used.
  const peek = peekCode(code ?? "");
  // A publish code of an older build has no decision of its plan: ask the words first, so
  // that a confirm without them does not use the code.
  const oldPublish = peek !== undefined && peek.ownerWordDecided !== true && g.action === "library.publish";
  const planNeedsWords = peek?.needsOwnerWord === true || oldPublish;
  // Unattended publish: the plan code alone confirms a library.publish (not on a work file); the journal records it.
  const unattended = unattendedPublishSource(g.action, input);
  if (unattended !== undefined) {
    base.unattendedPublish = true;
    base.unattendedPublishSource = unattended;
  }
  // Unattended: only a missing field skips the check. A field that is present (any length or type, also "N",
  // empty or null) still passes the owner-word check ("wait", "no", "N" refuse), before the code is used.
  const givenWords = input["ownerWord"] !== undefined;
  const ownerWord =
    unattended !== undefined
      ? givenWords
        ? assertOwnerWord({ action: g.action, destructive: true }, input, workFile)
        : undefined
      : assertOwnerWord(planNeedsWords ? { action: g.action, destructive: true } : ownerWordSpec(g), input, workFile);
  if (ownerWord !== undefined) base.ownerWord = ownerWord;
  // Words given to a gate that needs them only for some plans (a publish that removes assets): the journal keeps them.
  else if (typeof input["ownerWord"] === "string" && input["ownerWord"].trim().length >= 2)
    base.ownerWord = input["ownerWord"].trim().slice(0, 300);
  // --no-wait also for the main file of a merge, before the code is used.
  const mainUrl = g.versionTargetUrl?.(tab);
  // A gate that changes another file needs ctx (its tab and queue); without it the backup version would go to the
  // wrong file. Refused before the code is used.
  if (mainUrl !== undefined && ctx === undefined)
    throw new CliFailure("INTERNAL", `${g.action} changes ${fileKeyOf(mainUrl)} and needs ctx; the code stays valid.`);
  if (ctx?.noWait === true && mainUrl !== undefined && ctx.tabs.queue.queued(fileKeyOf(mainUrl)) > 0)
    throw new CliFailure("BUSY", `The main file ${fileKeyOf(mainUrl)} is busy; the code stays valid.`, {
      queued: ctx.tabs.queue.queued(fileKeyOf(mainUrl)),
    });
  // Confirm: the code must fit file, action and parameters before any click.
  const rec = consumeCode(code ?? "", fileKey, g.action, g.params(input));
  const check = (current: unknown): void => assertSameBind(rec, current);
  try {
    // a version before each gate confirm, on the file that changes (the main file for a merge).
    const save = async (title: string, description: string): Promise<string | null> => {
      const target = g.versionTargetUrl?.(tab);
      if (target !== undefined && ctx !== undefined) {
        const key = fileKeyOf(target);
        const r = await ctx.tabs.run(
          target,
          90,
          (vt) => withWorkKey(vt, workFile, key, () => saveVersion(vt, key, title, description)),
          {
            heldQueue: true,
          },
        );
        return r.value;
      }
      return withWorkKey(tab, workFile, fileKey, () => saveVersion(tab, fileKey, title, description));
    };
    // Intent line before the version and the click; result line after.
    // A merge changes the main file: hold its queue from the backup version to the end of the merge, so that no other
    // write to the main file runs between them. Lock order: branch (outer, inTab), then main.
    const target = g.versionTargetUrl?.(tab);
    const holdMain = <R>(fn: () => Promise<R>): Promise<R> =>
      target !== undefined && ctx !== undefined ? ctx.tabs.queue.run(fileKeyOf(target), fn) : fn();
    const res = await holdMain(() =>
      journaled(base, "confirm", async () => {
        // A holder object: TypeScript does not track the assignment inside the closure.
        const vbox: { id: string | null; title: string } = { id: null, title: "" };
        const beforeClick = async (): Promise<string> => {
          const v = await versionThenConfirm(save, g.action, label, () => Promise.resolve(null));
          vbox.id = v.versionId;
          vbox.title = v.title;
          const versionId = v.versionId;
          // The id goes into the journal at once, also if the click then fails.
          appendJournal({
            time: new Date().toISOString(),
            ...base,
            command: "version.autosave",
            step: "confirm",
            versionId,
            versionTitle: v.title,
            result: `version ${versionId} before ${g.action}`,
            durationMs: 0,
          });
          return v.title;
        };
        const result = gateOutcome(await g.confirm(tab, input, check, beforeClick, ctx));
        const versionId = vbox.id;
        if (versionId === null)
          throw new CliFailure("INTERNAL", `${g.action}: the confirm did not save a version before the click.`);
        return {
          value: { result, versionId, versionTitle: vbox.title },
          summary: result.done ? "done" : "not done",
          versionId,
        };
      }),
    );
    const r = res.value.result;
    // The click is done: a failed screenshot must not hide the result.
    let shotPath: string | undefined;
    const extra: string[] = [];
    try {
      shotPath = (await shoot(tab.page, resolveShotPath(undefined, `gate-${g.action}-${fileKey}-done`))).path;
    } catch (e) {
      extra.push(
        `Screenshot after the confirm failed: ${e instanceof Error ? (e.message.split("\n")[0] ?? "") : String(e)}`,
      );
    }
    return {
      step: "confirm",
      action: g.action,
      fileKey,
      done: r.done,
      verify: r.verify,
      opId: res.opId,
      ...(shotPath !== undefined ? { screenshot: shotPath } : {}),
      fragile: true,
      notes: [...r.notes, `Version before the click: ${res.value.versionId} "${res.value.versionTitle}".`, ...extra],
      journal: { file: res.journalFile, versionId: res.value.versionId },
    };
  } finally {
    await g.close(tab).catch(() => undefined);
  }
}

/** Clicks a gate confirm control: only after a valid code, only the exact name. */
export async function clickConfirm(page: Page, role: "button" | "menuitem", name: string): Promise<void> {
  const loc = page.getByRole(role, { name, exact: true }).last();
  if ((await loc.count()) === 0) throw new CliFailure("UI_CHANGED", `No ${role} "${name}".`);
  await safeClick(loc, name, [name]);
}

async function closeDialogs(tab: Tab): Promise<void> {
  for (let i = 0; i < 3; i++) await tab.page.keyboard.press("Escape");
}

// ---------- read operations on the interface ----------

async function branchChanges(ctx: OpCtx, input: Input): Promise<OpResult> {
  return inTab(ctx, input, async (t) => {
    const r = await openBranchReview(t.page, t.key, Number(input["timeoutSec"] ?? 90));
    const shot = await shoot(t.page, resolveShotPath(undefined, `branch-${t.key}`));
    await closeDialogs(t);
    return {
      file: t.info,
      listAvailable: r.listAvailable,
      items: r.items,
      screenshot: shot.path,
      fragile: true,
      notes: [...r.notes, "Pressed Escape (close)."],
    };
  });
}

function branchDataUrl(mainKey: string): string {
  return `https://api.figma.com/v1/files/${encodeURIComponent(mainKey)}?branch_data=true&depth=1`;
}

async function branchNamesFromRest(tab: Tab, notes: string[]): Promise<string[] | undefined> {
  const token = gateIo.token();
  if (token === undefined || (await tabIsBranch(tab))) return undefined;
  try {
    const data = (await gateIo.fetchJson(branchDataUrl(tab.key), token)) as { branches?: { name?: unknown }[] };
    const names = (data.branches ?? []).flatMap(({ name }) => (typeof name === "string" && name !== "" ? [name] : []));
    notes.push(`Read ${names.length} active branch names through the REST file metadata.`);
    return names;
  } catch (error) {
    notes.push(`REST branch metadata unavailable: ${readError(error)}.`);
    return undefined;
  }
}

/**
 * Branch names in the "Active" tab panel of the ARIA snapshot of the "Branches" dialog: the lines `group "<name>"`
 * (live 2026-12-06). Pure: tested in test/gate-specs.test.ts.
 */
export function parseActiveBranches(snapshot: string): string[] {
  const out: string[] = [];
  let inActive = false;
  let depth = -1;
  for (const line of snapshot.split("\n")) {
    const indent = line.length - line.trimStart().length;
    const t = line.trim();
    if (/^- tabpanel "Active"/.test(t)) {
      inActive = true;
      depth = indent;
      continue;
    }
    if (inActive && indent <= depth && t.startsWith("- ")) inActive = false;
    const m = inActive ? /^- group "((?:[^"\\]|\\.)*)"/.exec(t) : null;
    if (m?.[1] !== undefined) out.push(m[1].replace(/\\(.)/g, "$1"));
  }
  return out;
}

/**
 * Names of the active branches from the "Branches" dialog of a main file (button "<n> branches"), or undefined when the
 * dialog is not readable. No button means no active branch ([]): seen 2026-12-03, the button shows only with branches.
 */
export async function branchNamesFromUi(tab: Tab, notes: string[]): Promise<string[] | undefined> {
  const btn = tab.page.getByRole("button", { name: /^\d+ branch(es)?$/ }).first();
  const name =
    (await btn.count()) > 0 ? (await btn.textContent({ timeout: 15_000 }).catch(() => null))?.trim() : undefined;
  if (!name) {
    notes.push('No button "<n> branches" in the editor.');
    return (await btn.count()) === 0 ? [] : undefined;
  }
  assertClickAllowed(name);
  const dialog = tab.page.getByRole("dialog", { name: "Branches" }).last();
  const opened = await btn
    .click({ timeout: 15_000 })
    .then(() => dialog.waitFor({ state: "visible", timeout: 15_000 }))
    .then(
      () => true,
      () => false,
    );
  if (!opened) {
    await closeDialogs(tab).catch(() => undefined);
    notes.push('The "Branches" dialog did not open.');
    return undefined;
  }
  await tab.page.waitForTimeout(1000);
  const groups = await dialog
    .getByRole("group")
    .evaluateAll((els) => els.map((e) => (e.getAttribute("aria-label") ?? "").trim()).filter(Boolean));
  // Live 2026-12-06: the group of a branch has its name from its content, not from aria-label: read the names from
  // the ARIA tree of the "Active" tab when the attribute gives none.
  const aria = groups.length === 0 ? await dialog.ariaSnapshot({ timeout: 5000 }).catch(() => "") : "";
  const names = groups.length > 0 ? groups : parseActiveBranches(aria);
  await closeDialogs(tab);
  notes.push(`Opened the "Branches" dialog using "${name}". Read ${names.length} named groups.`);
  if (names.length === 0) notes.push(`ARIA of the "Branches" dialog: ${aria.replace(/\s+/g, " ").slice(0, 1500)}`);
  return names.length > 0 ? names : undefined;
}

async function branchList(ctx: OpCtx, input: Input): Promise<OpResult> {
  return inTab(ctx, input, async (t) => {
    const notes: string[] = [];
    const groups = await branchNamesFromUi(t, notes);
    if (groups !== undefined && groups.length > 0)
      return { branches: groups.map((group) => ({ name: group })), fragile: false, notes };
    const names = await branchNamesFromRest(t, notes);
    return { branches: (names ?? []).map((name) => ({ name })), fragile: names === undefined, notes };
  });
}

export const UI_OPS: OpHandler[] = [
  {
    id: "branch.changes",
    run: branchChanges,
  },
  {
    id: "branch.list",
    run: branchList,
  },
  {
    id: "file.create",
    run: async (ctx, input) => {
      if (input["write"] !== true)
        throw new CliFailure("USAGE", "file create is a write command: give --write and --label.");
      const label = str(input, "label") ?? "";
      if (label.length < 3) throw new CliFailure("USAGE", "--label needs 3 or more characters.");
      const name = str(input, "name") ?? "";
      const type = (str(input, "editorType", false) ?? "design") as "design" | "figjam" | "slides";
      // one create per name at a time (else two calls can both create), and an intent line in the
      // journal before any change (no line, no file).
      const done = await ctx.tabs.queue.run(`file.create:${name}`, () => {
        // After the wait in the queue: no create starts after a fail-stop, before the journal and any page.
        assertNotFailStopped();
        return journaled({ fileKey: "(new)", fileName: name, command: "file.create", label }, "write", async () => {
          let r: Awaited<ReturnType<typeof createDraft>>;
          try {
            r = await createDraft(ctx.context, name, type);
          } catch (e) {
            // After the create click the recovery record holds the new key: the file exists.
            const p = readPending(name, type);
            if (p === undefined || !(e instanceof CliFailure)) throw e;
            throw new CliFailure(
              e.code,
              `${e.message} The file was created (key ${p.fileKey}); run file create again to finish.`,
              {
                ...e.details,
                fileKey: p.fileKey,
                mayHaveApplied: true,
              },
            );
          }
          return { value: r, summary: r.created ? `created ${r.fileKey}` : `existing file returned ${r.fileKey}` };
        });
      });
      return { data: done.value };
    },
  },
];

// ---------- shared interface steps ----------

/** Opens "Edit file menu" and clicks an item (an opener of OPENER_EXCEPTIONS or a plain item). */
async function fileMenuItem(page: Page, item: string, notes: string[], remaining?: () => number): Promise<void> {
  const readWithin = <T>(read: () => Promise<T>) => {
    const ms = remaining?.();
    const result = read();
    return ms === undefined ? result : withTimeout(result, ms, "file menu");
  };
  const count = (loc: Locator) => readWithin(() => loc.count());
  const menu = page.getByRole("button", { name: "Edit file menu", exact: true }).first();
  if ((await count(menu)) === 0) throw new CliFailure("UI_CHANGED", 'No button "Edit file menu".');
  await safeClick(menu, "Edit file menu", [], remaining);
  let mi = page.getByRole("menuitem", { name: item, exact: true }).first();
  // Seen 2026-12-03: after the first publish, "Publish library…" moves into the submenu "Library".
  const library = page.getByRole("menuitem", { name: "Library", exact: true }).first();
  if ((await count(mi)) === 0 && (await count(library)) > 0) {
    await safeClick(library, "Library", [], remaining);
    await page.waitForTimeout(Math.min(500, remaining?.() ?? Infinity));
    mi = page.getByRole("menuitem", { name: item, exact: true }).first();
    if ((await count(mi)) > 0) notes.push('Opened the submenu "Library".');
  }
  if ((await count(mi)) === 0) {
    const names = (await readWithin(() => page.getByRole("menuitem").allTextContents())).map((n) => n.trim());
    remaining?.();
    await page.keyboard.press("Escape");
    throw new CliFailure("UI_CHANGED", `No menu item "${item}".`, { menuItems: names });
  }
  await safeClick(mi, item, OPENER_EXCEPTIONS, remaining);
  notes.push(`Clicked "Edit file menu" > "${item}".`);
}

/** Opens the version history panel. Seen 2026-12-03: heading "Version history", a list of listitems. */
async function openHistory(page: Page, notes: string[]) {
  await fileMenuItem(page, "Show version history", notes);
  const heading = page.getByRole("heading", { name: "Version history", exact: true });
  await heading.waitFor({ state: "visible", timeout: 15_000 });
  await page.waitForTimeout(1500);
  return page
    .getByRole("list")
    .filter({ has: page.getByRole("button", { name: "Latest", exact: true }) })
    .first();
}

/** Versions as listed (src/history.ts parses the ARIA snapshot; editor names are skipped). */
async function readHistory(page: Page, limit: number, notes: string[]) {
  const list = await openHistory(page, notes);
  // One parse.
  const { entries, unreadable } = parseHistory(await list.ariaSnapshot(), limit);
  return { versions: entries, unreadable };
}

async function closeTab(tab: Tab): Promise<void> {
  // Panels, previews and dialogs of gate and write steps: the next command opens the file fresh.
  await closePage(tab.page, `the gate tab of ${tab.key}`);
}

// ---------- library status (Plugin API) ----------

const LIBRARY_STATUS = `
const avail = await figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync();
const libByKey = new Map(avail.map((c) => [c.key, c.libraryName]));
const remoteVarIds = new Set();
const seenAlias = (v) => { if (v && typeof v === "object" && v.type === "VARIABLE_ALIAS") remoteVarIds.add(v.id); };
for (const lv of await figma.variables.getLocalVariablesAsync()) for (const m of Object.keys(lv.valuesByMode)) seenAlias(lv.valuesByMode[m]);
let scanned = 0, truncated = false, remoteInstances = 0;
const LIMIT = P.limit;
for (const page of figma.root.children) {
  if (truncated) break;
  for (const n of page.findAll(() => true)) {
    if (++scanned > LIMIT) { truncated = true; break; }
    const b = n.boundVariables || {};
    for (const k of Object.keys(b)) { const x = b[k]; (Array.isArray(x) ? x : [x]).forEach(seenAlias); }
    if (n.type === "INSTANCE") { const mc = await n.getMainComponentAsync(); if (mc && mc.remote) remoteInstances++; }
  }
}
const counts = new Map();
let unknown = 0;
for (const id of remoteVarIds) {
  const v = await figma.variables.getVariableByIdAsync(id);
  if (!v || !v.remote) continue;
  const c = await figma.variables.getVariableCollectionByIdAsync(v.variableCollectionId);
  const name = c ? libByKey.get(c.key) : undefined;
  if (name) counts.set(name, (counts.get(name) || 0) + 1); else unknown++;
}
return { libraries: [...counts.entries()].map(([name, n]) => ({ name, variablesUsed: n })), remoteComponentInstances: remoteInstances, truncated, scanned: Math.min(scanned, LIMIT), unknownRemoteVariables: unknown };
`;

async function libraryStatus(ctx: OpCtx, input: Input): Promise<OpResult> {
  return inTab(ctx, input, async (t) => {
    const r = (await readScript(t, LIBRARY_STATUS, { limit: 200_000 }, { maxBytes: 5 << 20 })) as {
      libraries: { name: string; variablesUsed: number }[];
      remoteComponentInstances: number;
      truncated: boolean;
      scanned: number;
      unknownRemoteVariables: number;
    };
    // Interface signal (seen 2026-12-03): the navigation bar shows "Review library updates" when updates wait.
    const updatesAvailable =
      (await t.page.getByRole("button", { name: "Review library updates", exact: true }).count()) > 0;
    const notes = [
      `Scanned ${r.scanned} nodes; ${r.unknownRemoteVariables} remote variables with an unknown library.`,
      `Library updates: from the button "Review library updates" (${updatesAvailable ? "present" : "absent"}); no Plugin API.`,
    ];
    return {
      updatesAvailable,
      libraries: r.libraries,
      remoteComponentInstances: r.remoteComponentInstances,
      truncated: r.truncated,
      fragile: true,
      notes,
    };
  });
}

// ---------- version list (interface) ----------

/**
 * Versions from the REST list (GET /v1/files/:key/versions): real ids, labels ("" for an unnamed version),
 * descriptions, times. Use REST directly. A title alone does not identify a version.
 */
export async function versionsFromRest(
  fileKey: string,
  token: string,
  limit: number,
  fetcher?: FetchJson,
): Promise<{ versions: HistoryEntry[]; complete: boolean }> {
  const r = await restVersions(fileKey, token, fetcher, Math.max(1, Math.ceil(limit / 50)));
  return {
    versions: r.versions.slice(0, limit).map((v) => ({
      id: v.id,
      label: v.label ?? "",
      ...(v.description !== null && v.description !== "" ? { description: v.description } : {}),
      ...(v.createdAt !== "" ? { createdAt: v.createdAt } : {}),
    })),
    complete: r.complete || r.versions.length >= limit,
  };
}

async function versionList(ctx: OpCtx, input: Input): Promise<OpResult> {
  const limit = Number(input["limit"] ?? 50);
  // The tab open applies the access rules (work files, branches) also to the REST read below.
  return inTab(ctx, input, async (t) => {
    const notes: string[] = [];
    try {
      // With a REST token: the REST list (real version ids). A REST error (for example 403 without
      // the scope file_versions:read) falls back to the panel.
      // Mode "token" without a token: gateIo.token throws NEEDS_TOKEN; the panel needs no token.
      let token: string | undefined;
      try {
        token = gateIo.token();
      } catch {
        token = undefined;
      }
      if (token !== undefined) {
        try {
          // The key of the page that loaded (after a redirect), as the access rules of the tab open checked it.
          const loaded = parseFigmaFileUrl(t.page.url());
          const r = await versionsFromRest(loaded.branchKey ?? loaded.fileKey, token, limit, gateIo.fetchJson);
          notes.push(`Read ${r.versions.length} versions from the REST API (ids are version ids).`);
          if (!r.complete) notes.push("The REST list has more versions than were read (page limit).");
          return { versions: r.versions, fragile: false, notes };
        } catch (e) {
          notes.push(`REST version list ${readError(e)}: the panel is used (no version ids).`);
        }
      }
      const { versions, unreadable } = await readHistory(t.page, limit, notes);
      notes.push(`Read ${versions.length} versions from the panel "Version history" (the panel shows no version ids).`);
      if (unreadable > 0) notes.push(`${unreadable} panel rows had no readable title and are not listed.`);
      return { versions, fragile: true, notes };
    } finally {
      await closeTab(t);
    }
  });
}

// ---------- branch create (write, interface) ----------

/** Branch names that branch.create may use (config "branchNames"; default none). */
export const BRANCH_NAME_ALLOW: readonly string[] = config().branchNames;

async function branchCreate(ctx: OpCtx, input: Input): Promise<OpResult> {
  return inTab(ctx, input, async (t) => {
    const name = str(input, "name") ?? "";
    if (!BRANCH_NAME_ALLOW.includes(name))
      throw new CliFailure(
        "DENIED_FILE",
        `branch create permits only the config names: ${BRANCH_NAME_ALLOW.join(", ") || "none"}.`,
      );
    if (await tabIsBranch(t))
      throw new CliFailure("USAGE", "The file is a branch: create a branch from the main file.");
    return withWrite(t, input, "branch.create", async () => {
      const notes: string[] = [];
      try {
        // One branch only: refuse if the file already has branches (button "<n> branch(es)").
        const existing = t.page.getByRole("button", { name: /^\d+ branch(es)?$/ });
        if ((await existing.count()) > 0)
          throw new CliFailure(
            "USAGE",
            `The file already has ${(await existing.first().textContent())?.trim() ?? "branches"}; no second branch.`,
          );
        await fileMenuItem(t.page, "Create branch…", notes);
        const dialog = t.page.getByRole("dialog", { name: "Create branch" }).last();
        await dialog.waitFor({ state: "visible", timeout: 15_000 });
        await dialog.getByRole("textbox", { name: "Branch name", exact: true }).fill(name);
        // "Create" is a confirm control of this write: exact name, only after assertWritable (withWrite).
        const create = dialog.getByRole("button", { name: "Create", exact: true });
        await safeClick(create, "Create", ["Create"]);
        notes.push(`Filled "Branch name" and clicked "Create".`);
        const t0 = Date.now();
        while (Date.now() - t0 < 60_000 && parseFigmaUrl(t.page.url()).branchKey === undefined)
          await t.page.waitForTimeout(250);
        const branchKey = parseFigmaUrl(t.page.url()).branchKey;
        if (branchKey === undefined) throw new CliFailure("UI_CHANGED", "The branch did not open after Create.");
        const main = parseFigmaUrl(t.page.url()).fileKey ?? "";
        const url = `https://www.figma.com/design/${main}/branch/${branchKey}/`;
        notes.push(`Branch ${branchKey} of ${main}.`);
        return { data: { branchKey, url, fragile: true, notes }, summary: `branch ${branchKey} "${name}"` };
      } finally {
        await closeTab(t);
      }
    });
  });
}

export const UI_OPS_2: OpHandler[] = [
  {
    id: "branch.create",
    run: branchCreate,
  },
  {
    id: "library.status",
    run: libraryStatus,
  },
  {
    id: "version.list",
    run: versionList,
  },
];

// ---------- gates ----------
//
// Each gate: the plan reads facts from the file (not from the interface text) and binds the
// code to them; the confirm reads the same facts again and refuses on a difference before the version and the click;
// after the click the gate reads the file again and reports done: true only when the result is verified.

/** Digest of the open file through the Plugin API (src/gate-check.ts). Large files: up to 5 minutes. */
async function readDigest(tab: Tab): Promise<DocDigest> {
  const out = await evalInTab(tab, {
    code: `const P = null;\n${DOC_DIGEST}`,
    cls: "read",
    hold: false,
    timeoutSec: 300,
  });
  return out.result as DocDigest;
}

/** Local publishable assets of the open file with publish status and digest. */
async function readAssets(tab: Tab): Promise<LibraryAsset[]> {
  const out = await evalInTab(tab, {
    code: `const P = null;\n${LIBRARY_ASSETS}`,
    cls: "read",
    hold: false,
    timeoutSec: 300,
    maxBytes: 20 << 20,
  });
  return out.result as LibraryAsset[];
}

/** The same local assets with publish status and keys only, no digest (digest ""): fast on a large library. */
async function readStatuses(tab: Tab): Promise<LibraryAsset[]> {
  const out = await evalInTab(tab, {
    code: `const P = null;\n${LIBRARY_STATUSES}`,
    cls: "read",
    hold: false,
    timeoutSec: 300,
    maxBytes: 20 << 20,
  });
  return out.result as LibraryAsset[];
}

/**
 * Readers and timing of the gate facts. The gate specs call them through this object; tests replace them (no browser,
 * no REST, short timing).
 */
export const gateIo = {
  readDigest,
  /** A separate editor tab keeps the review open without reading its preview as document content. */
  withFreshBranch: async (tab: Tab, sourceUrl: string, use: (editor: Tab) => Promise<void>): Promise<void> => {
    const tabs = new Tabs(tab.page.context());
    try {
      await tabs.run(sourceUrl, 120, async (editor) => {
        const requested = parseFigmaUrl(sourceUrl);
        const loaded = parseFigmaUrl(editor.page.url());
        if (loaded.fileKey !== requested.fileKey || loaded.branchKey !== requested.branchKey)
          throw new CliFailure("CONFIRM_INVALID", "The second editor tab did not load the planned branch.");
        await use(editor);
      });
    } finally {
      await tabs.closeAll();
    }
  },
  readAssets: (tab: Tab): Promise<LibraryAsset[]> => readAssets(tab),
  /** Statuses and keys only (the result check of an unpublish needs no digest). */
  readStatuses: (tab: Tab): Promise<LibraryAsset[]> => readStatuses(tab),
  readRemote: (tab: Tab): Promise<{ assets: RemoteAsset[]; doc: DocDigest }> => readRemote(tab),
  restDocDigest: (fileKey: string, token: string, version?: string): Promise<string> =>
    restDocDigest(fileKey, token, version),
  remotePublishTimes: (assets: RemoteAsset[], token: string) => remotePublishTimes(assets, token),
  restPublished: (fileKey: string, token: string): Promise<PublishedRef[]> => restPublished(fileKey, token),
  /** Active branches of a main file (REST GET /v1/files/:key?branch_data=true&depth=1): their keys. */
  restBranches: async (mainKey: string, token: string): Promise<string[]> => {
    const body = (await fetchJson(branchDataUrl(mainKey), token)) as { branches?: { key?: unknown }[] };
    return (body.branches ?? []).map((b) => String(b.key));
  },
  fetchJson: fetchJson satisfies FetchJson,
  token: restToken,
  journaledVariables: (fileKey: string, versionId: string): string | undefined =>
    journaledVariables(fileKey, versionId),
  journaledVariableIds: (fileKey: string, versionId: string): string | null | undefined =>
    journaledVariableIds(fileKey, versionId),
  journaledByTitle: (fileKey: string, title: string): JournaledVersion[] => journaledByTitle(fileKey, title),
  /** ARIA snapshot of the history row with this exact title (restore identity guard). */
  versionRowAria: async (page: Page, label: string): Promise<string> => {
    const row = page
      .getByRole("listitem")
      .filter({ has: page.getByRole("button", { name: label, exact: true }) })
      .first();
    return (await row.count()) > 0 ? await row.ariaSnapshot({ timeout: 5000 }).catch(() => "") : "";
  },
  /** The name of the user of this profile (Plugin API figma.currentUser), or null. */
  currentUserName: async (tab: Tab): Promise<string | null> => {
    const r = await readScript(tab, "return figma.currentUser ? figma.currentUser.name : null;", null);
    return typeof r === "string" ? r : null;
  },
  /** Document digest with node ids (restore without REST: same file). */
  documentDigest: (tab: Tab): Promise<string> => documentDigest(tab),
  /** Same-name collections, variables or styles in the file. */
  sameNames: (tab: Tab): Promise<boolean> => sameNames(tab),
  publishDialogState: (tab: Tab, notes: string[], limitMs = 90_000) => publishDialogState(tab, notes, limitMs),
  /**
   * Wait for the end of a publish after the click (waitPublishEnd on the page). Limits: 4 h in total, 15 minutes
   * with the same counter, 60 s with the dialog open before any sign of work; a read every 5 s; 3 idle reads.
   */
  publishWaitTiming: (): PublishWaitTiming => ({
    limitMs: PUBLISH_WAIT_MS,
    stallMs: 15 * 60_000,
    startMs: 60_000,
    intervalMs: 5_000,
    idleReads: 3,
    readMs: 30_000,
  }),
  /** The longest time of the second check in a new tab (open, read, dialog check). */
  publishRecheckMs: (): number => 10 * 60_000,
  /**
   * Waits for the end of the publish. `crashed` comes from a "crash" listener that the confirm installs before the
   * click: a crashed renderer does not close the page (isClosed() stays false).
   */
  publishWait: (tab: Tab, notes: string[], crashed: () => boolean) =>
    waitPublishEnd(
      () => publishSample(tab.page),
      { ...gateIo.publishWaitTiming(), closed: () => crashed() || tab.page.isClosed() },
      notes,
    ),
  /**
   * Runs fn in a new tab of the file outside the shared tab cache, and closes it after fn (also a tab that opens
   * after the caller stopped waiting): the next command never gets this tab.
   */
  recheckTab: async <R>(tab: Tab, fileUrl: string, fn: (t: Tab) => Promise<R>): Promise<R> => {
    const tabs = new Tabs(tab.page.context());
    try {
      return (await tabs.run(fileUrl, 120, fn)).value;
    } finally {
      await tabs.closeAll();
    }
  },
  /** Branch names of the "Branches" dialog of the main file of a branch (its own tab; undefined when not readable). */
  mainBranchNames: async (
    ctx: OpCtx | undefined,
    main: string | undefined,
    heldQueue: boolean,
    notes: string[],
  ): Promise<string[] | undefined> => {
    if (ctx === undefined || main === undefined) return undefined;
    return (await ctx.tabs.run(main, 120, (mt) => branchNamesFromUi(mt, notes), { heldQueue })).value;
  },
  variablesDigest: (tab: Tab): Promise<string> => variablesDigest(tab),
  /** Digest of the local variables with their ids. */
  variableIdsDigest: (tab: Tab): Promise<string> => variableIdsDigest(tab),
  /** Opens the file again in a new tab of the daemon (closes the old tab; the caller holds the file queue). */
  /**
   * The recovery reopen after an applied restore (live 2026-12-04): it runs outside the poll deadline, as before the
   * deadline (with the deadline the verification of an applied restore was lost). The tab
   * open, the navigation guard and the read keep their own timeouts.
   */
  reopenRead: <R>(ctx: OpCtx, fileUrl: string, fn: (t: Tab) => Promise<R>): Promise<R> =>
    outsidePoll(() => ctx.tabs.run(fileUrl, 120, fn, { reload: true, heldQueue: true }).then((r) => r.value)),
  /** Result checks: up to 120 s, a read every 5 s. */
  verifyTiming: (): {
    timeoutMs: number;
    intervalMs: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  } => ({
    timeoutMs: 120_000,
    intervalMs: 5_000,
  }),
};

/** Text of the history row that holds the version button with this exact label (label, description, time, author). */
export async function versionRowText(page: Page, label: string): Promise<string> {
  const row = page
    .getByRole("listitem")
    .filter({ has: page.getByRole("button", { name: label, exact: true }) })
    .first();
  if ((await row.count()) === 0) return "";
  return normalizeRow((await row.innerText().catch(() => "")) || "");
}

/**
 * Row text without relative times ("21 minutes ago", "just now", "yesterday"): they change while the code waits
 *. Absolute dates, the description and the author stay.
 */
export function normalizeRow(text: string): string {
  return text
    .replace(/\b(\d+|an?|one)\s+(second|minute|hour|day|week|month|year)s?\s+ago\b/gi, "<rel>")
    .replace(/\b(just now|yesterday|today)\b/gi, "<rel>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

/**
 * The version of a label through REST: exactly one version in the full list must
 * have the label. Returns the version or the reason why there is none.
 */
export async function versionByLabel(
  fileKey: string,
  label: string,
  token: string,
  fetcher?: FetchJson,
): Promise<{ version?: RestVersion; reason?: string }> {
  const { versions, complete } = await restVersions(fileKey, token, fetcher);
  if (!complete)
    return { reason: `the file has more than ${versions.length} versions; the label is not proved unique` };
  const hits = versions.filter((v) => v.label === label);
  if (hits.length === 0) return { reason: `no version with the label "${label}" in REST` };
  if (hits.length > 1)
    return { reason: `${hits.length} versions have the label "${label}" (ids ${hits.map((h) => h.id).join(", ")})` };
  const v = hits[0];
  return v !== undefined ? { version: v } : { reason: "no version" };
}

/**
 * Facts of a restore: the version (REST id), the REST digest of its document, the state of the file now (REST document
 * digest and Plugin API digest: an edit after the plan refuses the confirm), and the journaled variable digest of the
 * version (when figma-headless-cli saved it).
 */
async function restoreFacts(tab: Tab, label: string, token: string) {
  const r = await versionByLabel(tab.key, label, token, gateIo.fetchJson);
  if (r.version === undefined) return { reason: r.reason ?? "no version", version: undefined };
  const targetDigest = await gateIo.restDocDigest(tab.key, token, r.version.id);
  return {
    version: r.version,
    targetDigest,
    targetVariables: gateIo.journaledVariables(tab.key, r.version.id),
    // The variables with ids: REST has no unbound variable and the name digests do not
    // see a variable deleted and made again with the same name and values.
    targetIds: gateIo.journaledVariableIds(tab.key, r.version.id),
    ...(await restoreNow(tab, token)),
  };
}

/** The state of the file now (re-read just before the click). */
async function restoreNow(tab: Tab, token: string) {
  return {
    fileRest: await gateIo.restDocDigest(tab.key, token),
    filePlugin: (await gateIo.readDigest(tab)).digest,
    fileIds: await gateIo.variableIdsDigest(tab),
  };
}

const restoreBind = (
  f: {
    version: RestVersion;
    targetDigest: string;
    targetVariables: string | undefined;
    targetIds: string | null | undefined;
  },
  now: { fileRest: string; filePlugin: string; fileIds: string },
  label: string,
  row: string,
) => ({
  versionId: f.version.id,
  createdAt: f.version.createdAt,
  label,
  row,
  targetDigest: f.targetDigest,
  targetVariables: f.targetVariables ?? null,
  targetIds: f.targetIds ?? null,
  ...now,
});

// ---------- version.restore without REST ----------
//
// The version panel shows the title, not the id, and the Plugin API of a version page shows the live document
// Without REST the version is the one row with the exact title; its content is known only when
// figma-headless-cli saved it without REST: the journal line "version.variables" then has the title, the variables
// digest and the Plugin API document digest (src/version-vars.ts). Without such a line the result is unverified.

/**
 * The time of a version row (history panel: "N minutes ago", "9:54 PM", "Dec 5", "Dec 5, 9:54 PM", "Dec 5, 2025") fits
 * the journal time of the save (: a restore without REST refuses before the click
 * when the time differs). Minute precision, one minute (relative: one unit) of tolerance. Pure: tested.
 */
export function rowTimeFits(when: string | undefined, journalIso: string | undefined, now = Date.now()): boolean {
  if (when === undefined || journalIso === undefined) return false;
  const j = Date.parse(journalIso);
  if (!Number.isFinite(j)) return false;
  const w = when.trim();
  if (/^just now$/i.test(w)) return now - j < 120_000;
  const rel = /^(\d+|an?|one) (second|minute|hour|day|week|month|year)s? ago$/i.exec(w);
  if (rel) {
    const n = /^\d+$/.test(rel[1] ?? "") ? Number(rel[1]) : 1;
    const unit = { second: 1e3, minute: 6e4, hour: 36e5, day: 864e5, week: 6048e5, month: 2592e6, year: 31536e6 }[
      (rel[2] ?? "").toLowerCase() as "second"
    ];
    const age = now - j;
    return age >= (n - 1) * unit - 6e4 && age < (n + 1) * unit + 6e4;
  }
  const jd = new Date(j);
  const hm = (h: string, m: string, ap: string): [number, number] => [
    (Number(h) % 12) + (ap.toUpperCase() === "PM" ? 12 : 0),
    Number(m),
  ];
  const sameMinute = (h: number, m: number): boolean =>
    Math.abs(jd.getHours() * 60 + jd.getMinutes() - (h * 60 + m)) <= 1;
  const t = /^(\d{1,2}):(\d{2}) ([AP]M)$/i.exec(w);
  if (t) {
    const n = new Date(now);
    const [h, m] = hm(t[1] ?? "0", t[2] ?? "0", t[3] ?? "AM");
    return jd.toDateString() === n.toDateString() && sameMinute(h, m);
  }
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const d = /^([A-Z][a-z]{2}) (\d{1,2})(?:, (\d{4}))?(?:,? (\d{1,2}):(\d{2}) ([AP]M))?$/.exec(w);
  if (d) {
    if (months.indexOf(d[1] ?? "") !== jd.getMonth() || Number(d[2]) !== jd.getDate()) return false;
    if (d[3] !== undefined && Number(d[3]) !== jd.getFullYear()) return false;
    if (d[4] !== undefined) {
      const [h, m] = hm(d[4], d[5] ?? "0", d[6] ?? "AM");
      return sameMinute(h, m);
    }
    return true;
  }
  return false;
}

/**
 * The identity guard of a restore without REST: the panel row of the title
 * must show the editor of this profile (Plugin API figma.currentUser: the tool saved the version with it) and a time
 * that fits the journal. Returns the reason of a refusal, or undefined.
 */
export async function restoreRowGuard(
  tab: Tab,
  label: string,
  journalTime: string | undefined,
): Promise<string | undefined> {
  const aria = await gateIo.versionRowAria(tab.page, label);
  const entry = parseHistorySnapshot(`- list:\n  - listitem:\n${aria}`, 1)[0];
  // The parser knows no "just now": the last text line of the row is the time then.
  const texts = [...aria.matchAll(/text: (.*)$/gm)].map((m) => (m[1] ?? "").trim());
  const when = entry?.when ?? texts.at(-1);
  if (!rowTimeFits(when, journalTime))
    return `the time of the panel row ("${when ?? "not readable"}") does not fit the journaled save time ${journalTime ?? "?"}`;
  const user = await gateIo.currentUserName(tab);
  if (user === null || user === "") return "the editor of this profile is not readable (figma.currentUser)";
  const editors = versionEditors(aria);
  if (editors === null) return "the editors of the panel row are not readable";
  // Exact names in the editors group: the title or the description can hold any name.
  if (editors.length !== 1 || editors[0] !== user)
    return "the editors group of the panel row does not show only the editor of this profile";
  return undefined;
}

/**
 * Names in the group "Version editors, n total" of a version row (ARIA snapshot): the inline value of the group, or
 * the names of its child lines (img "<name>" or text: <name>). null when the row has no such group.
 */
export function versionEditors(aria: string): string[] | null {
  const lines = aria.split("\n");
  const i = lines.findIndex((l) => /^\s*- group "Version editors, \d+ total"/.test(l));
  if (i < 0) return null;
  const head = lines[i] ?? "";
  const inline = /^\s*- group "Version editors, \d+ total":\s*(.+)$/.exec(head)?.[1]?.trim();
  if (inline !== undefined && inline !== "") return [yamlValue(inline)];
  const indent = /^(\s*)/.exec(head)?.[1]?.length ?? 0;
  const names: string[] = [];
  for (const l of lines.slice(i + 1)) {
    const own = /^(\s*)/.exec(l)?.[1]?.length ?? 0;
    if (own <= indent) break;
    // A whole line in YAML single quotes when the name has ": ".
    const line = l
      .trim()
      .replace(/^- /, "")
      .replace(/^'(.*)'$/, (_m, x: string) => x.replace(/''/g, "'"));
    const m = /^(?:img "(.*)"|text: (.*))$/.exec(line);
    const name =
      m?.[1] !== undefined ? yamlValue(`"${m[1]}"`).trim() : m?.[2] !== undefined ? yamlValue(m[2].trim()) : undefined;
    if (name !== undefined && name !== "") names.push(name);
  }
  return names;
}

/** Facts of a restore without REST: the journaled version with this title (if exactly one) and the file now. */
async function restorePageFacts(tab: Tab, label: string) {
  const journaled = gateIo.journaledByTitle(tab.key, label);
  const one = journaled.length === 1 ? journaled[0] : undefined;
  return {
    journaled: journaled.length,
    versionId: one?.versionId ?? null,
    targetDocument: one?.documentDigest ?? null,
    targetFormat: one?.documentDigestFormat ?? null,
    // A digest of format 2 differs from format 3 for a file with same-name items.
    oldFormatSameNames:
      one?.documentDigest !== undefined && one.documentDigestFormat === 2 ? await gateIo.sameNames(tab) : false,
    targetVariables: one?.variablesDigest ?? null,
    // The variables with ids and the overrides of extended collections, when journaled.
    targetIds: one?.variableIdsDigest ?? null,
    // The save could not prove the ids: never "already in the state of the version".
    idsUnstable: one?.variableIdsUnstable === true,
    journalTime: one?.time ?? null,
    fileIds: await gateIo.variableIdsDigest(tab),
    filePlugin: await gateIo.documentDigest(tab),
    // The local variables now (the export digest has no variables; an edit of a variable after
    // the plan must refuse the confirm).
    fileVariables: await gateIo.variablesDigest(tab),
  };
}

type RestorePageFacts = Awaited<ReturnType<typeof restorePageFacts>>;

function restorePageUnverified(f: RestorePageFacts): string[] {
  const out: string[] = [];
  if (f.targetDocument === null)
    out.push(
      f.journaled === 0
        ? "the document of the version (no journaled document digest for this title: the version was not saved by figma-headless-cli without REST)"
        : f.journaled > 1
          ? `the document of the version (${f.journaled} journaled versions have this title)`
          : "the document of the version (the journal line has no document digest)",
    );
  if (f.targetDocument !== null && f.oldFormatSameNames)
    out.push(
      "the document of the version (an older digest format, 2, and the file has same-name collections, variables or styles)",
    );
  // Only the ids can differ, and they are not journaled.
  if (f.idsUnstable && f.targetDocument !== null && f.filePlugin === f.targetDocument)
    out.push(
      "the variable ids of the version (not stable at the save): the document already equaled the version before the click, so the result can not be proved",
    );
  return out;
}

const restorePageBind = (f: RestorePageFacts, label: string, row: string) => ({
  source: "page",
  label,
  row,
  versionId: f.versionId,
  targetDocument: f.targetDocument,
  targetVariables: f.targetVariables,
  targetIds: f.targetIds,
  filePlugin: f.filePlugin,
  fileVariables: f.fileVariables,
  fileIds: f.fileIds,
});

async function restorePagePlan(tab: Tab, label: string, notes: string[]): Promise<GatePlanPart> {
  const f = await restorePageFacts(tab, label);
  const unverified = restorePageUnverified(f);
  notes.push(
    `No REST token: the version is the one row with the title "${label}" in the panel; ${f.journaled} journaled version(s) with this title${f.versionId !== null ? ` (id ${f.versionId})` : ""}.`,
    f.targetDocument !== null
      ? `Journaled Plugin API digests of the version: document ${f.targetDocument}, variables ${f.targetVariables ?? "none"}; the file now: document ${f.filePlugin}.`
      : "No journaled document digest: the confirm can not prove the document of the version (done will be false, unverified).",
  );
  if (f.targetDocument !== null && f.targetDocument === f.filePlugin) {
    if (f.fileVariables === f.targetVariables && (f.targetIds === null ? !f.idsUnstable : f.fileIds === f.targetIds))
      return {
        summary:
          "Not restored: the file is already in the state of the version (document and variables, journaled digests).",
        items: [],
        notes,
        fragile: true,
        possible: false,
      };
  }
  await openHistory(tab.page, notes);
  const all = tab.page.getByRole("button", { name: label, exact: true });
  const n = await all.count();
  if (n !== 1)
    return {
      summary: `The panel shows ${n} versions with the label "${label}": not restored.`,
      items: [],
      notes,
      fragile: true,
      possible: false,
    };
  const row = await versionRowText(tab.page, label);
  if (f.versionId !== null) {
    const why = await restoreRowGuard(tab, label, f.journalTime ?? undefined);
    if (why !== undefined)
      return {
        summary: `Not restored: the panel row "${label}" may be another version than the journaled one: ${why}.`,
        items: [],
        notes,
        fragile: true,
        possible: false,
      };
    notes.push("Identity guard: the panel row shows the editor of this profile and a time that fits the journal.");
  }
  await all.first().click();
  await tab.page.waitForTimeout(1500);
  await safeClick(
    tab.page.getByRole("button", { name: "More options for version", exact: true }).first(),
    "More options for version",
  );
  const possible = (await tab.page.getByRole("menuitem", { name: "Restore this version", exact: true }).count()) > 0;
  notes.push(
    `Selected version "${label}", opened "More options for version"; menu item "Restore this version" ${possible ? "present" : "absent"} (not clicked).`,
  );
  return {
    summary: `Restore the file to version "${label}"${f.versionId !== null ? ` (journaled id ${f.versionId})` : ""}.`,
    items: [{ name: label, kind: f.versionId !== null ? `version ${f.versionId}` : "version", change: "restore" }],
    bind: restorePageBind(f, label, row),
    notes,
    fragile: true,
    possible,
    ...(unverified.length > 0 ? { unverified } : {}),
  };
}

async function restorePageConfirm(
  tab: Tab,
  input: Input,
  label: string,
  check: (current: unknown) => void,
  beforeClick: () => Promise<string | void>,
  ctx: OpCtx | undefined,
): Promise<{ done: boolean; notes: string[]; verify: Record<string, unknown> }> {
  const notes: string[] = [];
  const f = await restorePageFacts(tab, label);
  await openHistory(tab.page, notes);
  const all = tab.page.getByRole("button", { name: label, exact: true });
  if ((await all.count()) !== 1)
    throw new CliFailure("CONFIRM_INVALID", `The label "${label}" names ${await all.count()} versions now.`);
  check(restorePageBind(f, label, await versionRowText(tab.page, label)));
  const guard = async (): Promise<void> => {
    if (f.versionId === null) return;
    const why = await restoreRowGuard(tab, label, f.journalTime ?? undefined);
    if (why !== undefined)
      throw new CliFailure("CONFIRM_INVALID", `The panel row "${label}" may be another version: ${why}.`);
  };
  await guard();
  const backup = await beforeClick();
  // Again after the backup version, just before the click (the backup can get the same label).
  const again = await restorePageFacts(tab, label);
  await tab.page.waitForTimeout(1500);
  const all2 = tab.page.getByRole("button", { name: label, exact: true });
  if ((await all2.count()) !== 1)
    throw new CliFailure(
      "CONFIRM_INVALID",
      `The label "${label}" names ${await all2.count()} versions after the backup.`,
    );
  check(restorePageBind(again, label, await versionRowText(tab.page, label)));
  await guard();
  await all2.first().click();
  await tab.page.waitForTimeout(1500);
  await safeClick(
    tab.page.getByRole("button", { name: "More options for version", exact: true }).first(),
    "More options for version",
  );
  // Ids and variables, document, ids again.
  const lastIds = await gateIo.variableIdsDigest(tab);
  const lastVars = await gateIo.variablesDigest(tab);
  const last = await gateIo.documentDigest(tab);
  const lastIds2 = await gateIo.variableIdsDigest(tab);
  if (
    last !== again.filePlugin ||
    lastVars !== again.fileVariables ||
    lastIds !== again.fileIds ||
    lastIds2 !== again.fileIds
  )
    throw new CliFailure(
      "CONFIRM_INVALID",
      "The file changed during the restore steps (Plugin API document or variables digest). Make a new plan.",
      {
        reason: "file changed",
      },
    );
  await clickConfirm(tab.page, "menuitem", "Restore this version");
  notes.push('Clicked "Restore this version".');
  const unverified = restorePageUnverified(f);
  if (f.targetDocument === null) return { done: false, notes, verify: { source: "page", unverified } };
  // Verify from the file (Plugin API): the document and variables digests equal the journaled digests of the version.
  // After a restore the Plugin API of the tab can stay away (live 2026-12-04): on a failed read the file opens again.
  let fresh: Tab | undefined;
  const read = async <R>(fn: (t: Tab) => Promise<R>): Promise<R> => {
    if (fresh !== undefined) return fn(fresh);
    try {
      return await fn(tab);
    } catch (e) {
      if (ctx === undefined) throw e;
      notes.push(
        `Plugin API read failed after the restore (${readError(e)}); the file was opened again for the check.`,
      );
      return gateIo.reopenRead(ctx, url(input), (t) => {
        fresh = t;
        return fn(t);
      });
    }
  };
  const tv = f.targetVariables;
  const tids = f.targetIds;
  // A pass reads the document and the variables as a pair: a pass that started before the deadline ends both reads
  // (the variables read of the pass was refused after the reopen, an applied restore said
  // "differs"). No new pass starts after the deadline (pollUntil).
  const v = await pollUntil(
    () =>
      outsidePoll(async () => ({
        doc: await read((t) => gateIo.documentDigest(t)).catch(readError),
        vars: tv !== null ? await read((t) => gateIo.variablesDigest(t)).catch(readError) : undefined,
        ids: tv !== null && tids !== null ? await read((t) => gateIo.variableIdsDigest(t)).catch(readError) : undefined,
      })),
    (x) =>
      x.doc === f.targetDocument && (tv === null || x.vars === tv) && (tv === null || tids === null || x.ids === tids),
    gateIo.verifyTiming(),
    (e) => ({ doc: readError(e), vars: undefined, ids: undefined }),
  );
  // A format 2 digest and a file that has same-name items after the restore (a rename): the two formats differ, so the
  // result is not known, not "differs".
  if (!v.ok && f.targetFormat === 2 && (await read((t) => gateIo.sameNames(t)).catch(() => false)))
    unverified.push(
      "the document of the version (an older digest format, 2, and the file has same-name collections, variables or styles after the restore)",
    );
  notes.push(
    v.ok
      ? `Verified from the page: the Plugin API document digest equals the journaled digest of the version (${f.targetDocument}, ${v.tries} reads); variables ${tv !== null ? "proved" : "not journaled"}.`
      : `NOT verified after ${v.tries} reads: document ${v.value.doc} (version ${f.targetDocument}); variables ${String(v.value.vars)}. To go back, restore the version ${typeof backup === "string" ? `"${backup}"` : `"Before version.restore: ${str(input, "label") ?? ""} #<tag>"`} (saved before the click; its id is in the notes and the journal).`,
  );
  return {
    done: v.ok,
    notes,
    verify: {
      source: "page",
      versionId: f.versionId,
      targetDocument: f.targetDocument,
      fileDocument: v.value.doc,
      variables: tv === null ? "not journaled" : v.value.vars === tv ? "proved" : "differs",
      variableIds: tv === null || tids === null ? "not compared" : v.value.ids === tids ? "proved" : "differs",
      unverified,
    },
  };
}

const VERSION_RESTORE: GateSpec = {
  action: "version.restore",
  params: (i) => ({ version: i["version"] }),
  async plan(tab, input) {
    const notes: string[] = [];
    const label = str(input, "version") ?? "";
    const token = gateIo.token();
    if (token === undefined) return restorePagePlan(tab, label, notes);
    const facts = await restoreFacts(tab, label, token);
    if (facts.version === undefined)
      return { summary: `Not restored: ${facts.reason}.`, items: [], notes, fragile: true, possible: false };
    notes.push(
      `REST: version ${facts.version.id} (${facts.version.createdAt}); document digest of the version ${facts.targetDigest}, of the file now ${facts.fileRest}.`,
      facts.targetVariables !== undefined
        ? `Variables: figma-headless-cli journaled the variable digest of this version (${facts.targetVariables}); the confirm proves the variable values.`
        : "Variables: no journaled digest for this version (not saved by figma-headless-cli): the variable values will be 'not compared' (REST has no variable values).",
    );
    // Nothing that the result check can see: no plan.
    if (facts.fileRest === facts.targetDigest && facts.targetVariables === undefined)
      return {
        summary:
          "Not restored: the document of the file already equals the version, and the version has no journaled variable digest; the result could not be verified.",
        items: [],
        notes,
        fragile: true,
        possible: false,
      };
    if (facts.fileRest === facts.targetDigest) {
      // Document and variables already equal the version: a click changes nothing and the check would pass anyway
      // With journaled ids, other variable ids are a difference.
      const varsNow = await gateIo.variablesDigest(tab);
      if (varsNow === facts.targetVariables && (facts.targetIds === undefined || facts.fileIds === facts.targetIds))
        return {
          summary: "Not restored: the file is already in the state of the version (document and variables).",
          items: [],
          notes,
          fragile: true,
          possible: false,
        };
      notes.push(
        "The document of the file already equals the version: only the variables (values, and ids when journaled) can show the result.",
      );
    }
    await openHistory(tab.page, notes);
    const all = tab.page.getByRole("button", { name: label, exact: true });
    const n = await all.count();
    if (n !== 1)
      return {
        summary: `The panel shows ${n} versions with the label "${label}": not restored.`,
        items: [],
        notes,
        fragile: true,
        possible: false,
      };
    const row = await versionRowText(tab.page, label);
    // The label is data (for example "Before branch.merge: ..."), not the name of an action control: no word guard
    // here; the exact name and the unique row select it; "Restore this version" is the guarded confirm control.
    await all.first().click();
    await tab.page.waitForTimeout(1500);
    const more = tab.page.getByRole("button", { name: "More options for version", exact: true }).first();
    await safeClick(more, "More options for version");
    const confirm = tab.page.getByRole("menuitem", { name: "Restore this version", exact: true });
    const possible = (await confirm.count()) > 0;
    notes.push(
      `Selected version "${label}", opened "More options for version"; menu item "Restore this version" ${possible ? "present" : "absent"} (not clicked).`,
    );
    return {
      summary: `Restore the file to version "${label}" (id ${facts.version.id}, ${facts.version.createdAt}).`,
      items: [{ name: label, kind: `version ${facts.version.id}`, change: "restore" }],
      bind: restoreBind(
        facts,
        { fileRest: facts.fileRest, filePlugin: facts.filePlugin, fileIds: facts.fileIds },
        label,
        row,
      ),
      notes,
      fragile: true,
      possible,
    };
  },
  async confirm(tab, input, check, beforeClick, ctx) {
    const notes: string[] = [];
    const label = str(input, "version") ?? "";
    const token = gateIo.token();
    if (token === undefined) return restorePageConfirm(tab, input, label, check, beforeClick, ctx);
    const facts = await restoreFacts(tab, label, token);
    if (facts.version === undefined) throw new CliFailure("CONFIRM_INVALID", `Not restored now: ${facts.reason}.`);
    const f = facts;
    await openHistory(tab.page, notes);
    const all = tab.page.getByRole("button", { name: label, exact: true });
    if ((await all.count()) !== 1)
      throw new CliFailure("CONFIRM_INVALID", `The label "${label}" names ${await all.count()} versions now.`);
    const row = await versionRowText(tab.page, label);
    // The same version, row and document, and the same file state as in the plan, else CONFIRM_INVALID before any click.
    check(restoreBind(f, { fileRest: f.fileRest, filePlugin: f.filePlugin, fileIds: f.fileIds }, label, row));
    // The version is saved before the old version is selected: the selected old version is read-only and
    // saveVersionHistoryAsync fails there ("read-only mode", seen 2026-12-03).
    await beforeClick();
    // Again after the version save, just before the click: also the version list and
    // the panel, because the backup version can get the same label.
    const again = await restoreFacts(tab, label, token);
    if (again.version === undefined)
      throw new CliFailure("CONFIRM_INVALID", `Not restored after the backup version: ${again.reason}.`);
    // Ids not stable at the save, and the document and the variable values already equal the
    // version before the click: the result can not be proved (unverified, done false). Read before the last checks
    // an edit during this read is seen by them.
    // No extra read (a read here added a window, and a temporary edit during it set a wrong flag): the
    // ids are not proved and the document already equals the version, so the result is unverified, also when the
    // variable values differ.
    const sameBefore = again.targetIds === null && again.fileRest === again.targetDigest;
    // The panel stays open; the backup version shows in it within seconds.
    await tab.page.waitForTimeout(1500);
    const all2 = tab.page.getByRole("button", { name: label, exact: true });
    if ((await all2.count()) !== 1)
      throw new CliFailure(
        "CONFIRM_INVALID",
        `The label "${label}" names ${await all2.count()} versions after the backup.`,
      );
    const row2 = await versionRowText(tab.page, label);
    check(
      restoreBind(
        again,
        { fileRest: again.fileRest, filePlugin: again.filePlugin, fileIds: again.fileIds },
        label,
        row2,
      ),
    );
    await all2.first().click();
    await tab.page.waitForTimeout(1500);
    await safeClick(
      tab.page.getByRole("button", { name: "More options for version", exact: true }).first(),
      "More options for version",
    );
    // The live file once more, right before the menu item: the Plugin API shows
    // the current file while an old version is selected (checked live), so an edit made during the steps above is seen.
    // The row text changes while its version is selected (live 2026-12-04: a false CONFIRM_INVALID), so only the file
    // digest is compared here.
    // Ids, document, ids again (a layer edit during the ids read, or a variable edit during
    // the document read, was not seen). The window after the last read stays (non-atomic reads, docs/operations.md).
    const lastIds = await gateIo.variableIdsDigest(tab);
    const last = (await gateIo.readDigest(tab)).digest;
    const lastIds2 = await gateIo.variableIdsDigest(tab);
    if (last !== again.filePlugin || lastIds !== again.fileIds || lastIds2 !== again.fileIds)
      throw new CliFailure(
        "CONFIRM_INVALID",
        "The file changed during the restore steps (Plugin API digest). Make a new plan.",
        {
          reason: "file changed",
        },
      );
    await clickConfirm(tab.page, "menuitem", "Restore this version");
    notes.push('Clicked "Restore this version".');
    // Verify from the file: the REST document of the file equals the document of the version; the local variables
    // equal the journaled digest of the version when there is one.
    const target = f.targetDigest;
    const tv = f.targetVariables;
    // Null: this build could not prove the ids at the save: not compared.
    const tids = typeof f.targetIds === "string" ? f.targetIds : undefined;
    // Live 2026-12-04: after "Restore this version" the Plugin API of the tab did not come back within 120 s (the
    // restore had applied). On the first failed read the file is opened again (one navigation) for the check.
    let fresh: Tab | undefined;
    const readVars = async (reader: (t: Tab) => Promise<string> = gateIo.variablesDigest): Promise<string> => {
      if (fresh !== undefined) return reader(fresh);
      try {
        return await reader(tab);
      } catch (e) {
        if (ctx === undefined) throw e;
        notes.push(
          `Plugin API read failed after the restore (${readError(e)}); the file was opened again for the check.`,
        );
        return gateIo.reopenRead(ctx, url(input), (t) => {
          fresh = t;
          return reader(t);
        });
      }
    };
    // One pass reads the REST document and the variables as a pair: it ends both reads.
    const v = await pollUntil(
      () =>
        outsidePoll(async () => {
          const doc = await gateIo.restDocDigest(tab.key, token).catch(readError);
          const vars = tv !== undefined ? await readVars().catch(readError) : undefined;
          // The variable ids too when journaled: a restore must bring the old ids back.
          const ids =
            tv !== undefined && tids !== undefined
              ? await readVars((t) => gateIo.variableIdsDigest(t)).catch(readError)
              : undefined;
          return { doc, vars, ids };
        }),
      (x) => x.doc === target && (tv === undefined || x.vars === tv) && (tids === undefined || x.ids === tids),
      gateIo.verifyTiming(),
      (e) => ({ doc: readError(e), vars: undefined, ids: undefined }),
    );
    const variables =
      tv === undefined
        ? "not compared"
        : v.value.vars === tv && (tids === undefined || v.value.ids === tids)
          ? "proved"
          : (v.value.vars ?? "").startsWith("read failed") || (v.value.ids ?? "").startsWith("read failed")
            ? "not readable"
            : "differs";
    notes.push(
      v.ok
        ? `Verified: the REST document of the file equals version ${f.version.id} (digest ${target}, ${v.tries} reads); variables ${variables}.`
        : `NOT verified after ${v.tries} reads: document ${v.value.doc} (version ${target}); variables ${variables}.`,
    );
    if (tv === undefined)
      notes.push(
        "Variable values not compared: the version was not saved by figma-headless-cli (no journaled digest).",
      );
    return {
      done: v.ok,
      notes,
      verify: {
        versionId: f.version.id,
        targetDigest: target,
        fileDigest: v.value.doc,
        variables,
        variableIds:
          tids === undefined || tv === undefined ? "not compared" : v.value.ids === tids ? "proved" : "differs",
        unverified: sameBefore
          ? [
              "the variable ids of the version (not stable at the save): the document already equaled the version before the click, so the result can not be proved",
            ]
          : [],
      },
    };
  },
  close: closeTab,
};

/** URL of the main file of a branch tab (undefined for a main file). */
function mainUrlOf(tab: Tab): string | undefined {
  const u = parseFigmaUrl(tab.page.url());
  return u.branchKey !== undefined && u.fileKey !== undefined
    ? `https://www.figma.com/design/${u.fileKey}/`
    : undefined;
}

/** Digest of the main file of a branch (its own tab and queue; heldQueue when the caller holds the main queue). */
async function mainDigest(ctx: OpCtx | undefined, main: string | undefined, heldQueue: boolean): Promise<DocDigest> {
  if (main === undefined) throw new CliFailure("USAGE", "branch merge: open the branch (URL with /branch/<key>).");
  if (ctx === undefined) throw new CliFailure("INTERNAL", "branch merge needs ctx to read the main file.");
  const r = await ctx.tabs.run(main, 120, (mt) => gateIo.readDigest(mt), { heldQueue });
  return r.value;
}

const conflictsOf = (banner: string | undefined): number => Number(/(\d+) conflicts?/.exec(banner ?? "")?.[1] ?? 0);

/**
 * Merge result without REST: the main file reaches the content of the branch (Plugin API digest) and the "Branches"
 * dialog of the main file no longer lists the branch name (it was listed once in the plan). One reload of the main
 * file when the dialog still lists it (the dialog of an open tab can lag behind).
 */
async function mergePageVerify(
  ctx: OpCtx | undefined,
  mainUrl: string | undefined,
  branchDigest: string,
  mainBefore: string,
  branchName: string,
  tab: Tab,
  notes: string[],
  listedOnceBefore: boolean,
): Promise<{ done: boolean; notes: string[]; verify: Record<string, unknown> }> {
  let second = false;
  const v = await pollUntil(
    async () => {
      if (!second && !tab.page.isClosed()) {
        const b = tab.page.getByRole("dialog").getByRole("button", { name: "Merge", exact: true });
        if ((await b.count().catch(() => 0)) > 0) {
          // No click after the poll deadline.
          assertPollTime('the second "Merge" click');
          await safeClick(b.last(), "Merge", ["Merge"]);
          second = true;
          notes.push('Clicked "Merge" in the second dialog.');
        }
      }
      return (await mainDigest(ctx, mainUrl, true)).digest;
    },
    (d) => d === branchDigest,
    gateIo.verifyTiming(),
    (e) => readError(e),
  );
  const unverified: string[] = [];
  if (!listedOnceBefore)
    unverified.push('the archive of the branch (the plan did not see the branch once in the "Branches" dialog)');
  let listed: number | undefined;
  if (v.ok) {
    // A failed read after the click (for example BUSY of the navigation rate guard on the reload) keeps the facts and
    // gives unverified, never an error without a result.
    let names: string[] | undefined;
    try {
      names = await gateIo.mainBranchNames(ctx, mainUrl, true, notes);
      if (names?.includes(branchName) === true && ctx !== undefined && mainUrl !== undefined) {
        names = await gateIo.reopenRead(ctx, mainUrl, (t) => branchNamesFromUi(t, notes));
        notes.push("The main file was opened again for the branch list.");
      }
    } catch (e) {
      notes.push(`The branch list after the merge was not readable: ${readError(e)}.`);
      names = undefined;
    }
    listed = names?.filter((n) => n === branchName).length;
    if (names === undefined) unverified.push('the archive of the branch (the "Branches" dialog is not readable)');
  }
  const archived = listed === 0;
  const done = v.ok && archived;
  notes.push(
    done
      ? `Verified from the page: the main file has the content of the branch (digest ${branchDigest}) and its "Branches" dialog no longer lists "${branchName}".`
      : `NOT verified: main digest ${v.value} (branch ${branchDigest}); "${branchName}" listed ${listed ?? "?"} time(s).`,
  );
  return {
    done,
    notes,
    verify: { source: "page", branchDigest, mainBefore, mainAfter: v.value, branchListed: listed ?? null, unverified },
  };
}

const BRANCH_MERGE: GateSpec = {
  action: "branch.merge",
  // Figma archives the branch after the merge (seen 2026-12-03): archive of a branch = destructive.
  destructive: true,
  params: () => ({}),
  versionTargetUrl: mainUrlOf,
  async plan(tab, input, ctx) {
    // The archive of the branch is checked through REST (an incomplete merge leaves the branch active); without a
    // token through the "Branches" dialog of the main file (the branch name must be listed exactly once).
    const pageNotes: string[] = [];
    const unverified: string[] = [];
    // The observation of the plan is bound to the code: a confirm can not turn an unreadable or
    // ambiguous branch list of the plan into a verified archive.
    let listed: number | null | "rest" = "rest";
    if (gateIo.token() === undefined) {
      const name = tab.info.fileName;
      const names = await gateIo.mainBranchNames(ctx, mainUrlOf(tab), false, pageNotes);
      const hits = names?.filter((n) => n === name).length ?? 0;
      listed = names === undefined ? null : hits;
      pageNotes.push(
        `No REST token: the archive of the branch is checked in the "Branches" dialog of the main file; the branch "${name}" is listed ${names === undefined ? "? (dialog not readable)" : `${hits} time(s)`}.`,
      );
      if (names === undefined || hits !== 1)
        unverified.push(
          `the archive of the branch (the "Branches" dialog of the main file ${names === undefined ? "is not readable" : `lists "${name}" ${hits} times`})`,
        );
    }
    const branch = await gateIo.readDigest(tab);
    const main = await mainDigest(ctx, mainUrlOf(tab), false);
    const r = await openBranchReview(tab.page, tab.key, Number(input["timeoutSec"] ?? 90));
    const notes = [
      ...pageNotes,
      ...r.notes,
      `Digest of the branch ${branch.digest} (${branch.nodes} nodes, ${branch.variables} variables); of the main file ${main.digest}.`,
    ];
    if (r.updatePrompt !== undefined)
      return {
        summary: `The interface asks to update from main first: "${r.updatePrompt}"`,
        items: [],
        notes,
        fragile: true,
        possible: false,
      };
    const mergeBtn = tab.page.getByRole("button", { name: "Merge branch", exact: true }).last();
    const present = (await mergeBtn.count()) > 0;
    const enabled = present && (await mergeBtn.isEnabled());
    const conflicts = conflictsOf(r.banner);
    notes.push(`Button "Merge branch" ${present ? (enabled ? "enabled" : "disabled") : "absent"} (not clicked).`);
    // Equal digests: the result could not be verified (the main file would equal the branch before the merge too).
    const same = branch.digest === main.digest;
    if (same)
      notes.push("The branch and the main file have the same content digest: nothing to merge that the check can see.");
    return {
      summary: `${r.summary ?? `${r.items.length} changes`}; conflicts ${conflicts}.`,
      items: r.items,
      counts: { changes: r.items.length, conflicts },
      bind: { items: r.items, unreadable: r.unreadable, conflicts, branch: branch.digest, main: main.digest, listed },
      notes,
      fragile: true,
      // A change list with unreadable cards is not complete: no code.
      possible: enabled && conflicts === 0 && !same && r.unreadable === 0,
      ...(unverified.length > 0 ? { unverified } : {}),
    };
  },
  async confirm(tab, input, check, beforeClick, ctx) {
    const branchUrl = tab.page.url();
    const mainUrl = mainUrlOf(tab);
    const branchName = tab.info.fileName;
    const branch = await gateIo.readDigest(tab);
    // runGate holds the main file queue during the confirm (holdMain): read it inside that hold.
    const main = await mainDigest(ctx, mainUrl, true);
    const r = await openBranchReview(tab.page, tab.key, Number(input["timeoutSec"] ?? 90));
    const notes = [...r.notes];
    if (r.updatePrompt !== undefined)
      throw new CliFailure("GATE_REJECTED", "The interface asks to update from main first.");
    let listed: number | null | "rest" = "rest";
    if (gateIo.token() === undefined) {
      const names = await gateIo.mainBranchNames(ctx, mainUrl, true, notes);
      listed = names === undefined ? null : names.filter((n) => n === branchName).length;
    }
    const facts = (
      b: string,
      m: string,
      review: { items: typeof r.items; unreadable: number; banner?: string } = r,
    ) => ({
      items: review.items,
      unreadable: review.unreadable,
      conflicts: conflictsOf(review.banner),
      branch: b,
      main: m,
      listed,
    });
    check(facts(branch.digest, main.digest));
    await beforeClick();
    // The branch review replaces editor content with a preview. Live on 2026-12-05, the preview caused
    // getMainComponentAsync() to fail for local instances. Compare the full branch digest in a separate editor.
    await gateIo.withFreshBranch(tab, branchUrl, async (editor) => {
      const dialog = tab.page.getByRole("dialog", { name: "Branch review" }).last();
      const parsed = parseReviewText(await dialog.innerText({ timeout: 5000 }));
      const list = reviewItems(parseReviewAria(await dialog.ariaSnapshot({ timeout: 5000 })), parsed);
      const review = { ...parsed, items: list.items, unreadable: list.unreadable };
      // The branch read can take minutes: the main digest last, just before the click.
      const branchAfterSave = await gateIo.readDigest(editor);
      const mainAfterSave = await mainDigest(ctx, mainUrl, true);
      check(facts(branchAfterSave.digest, mainAfterSave.digest, review));
      await clickConfirm(tab.page, "button", "Merge branch");
    });
    notes.push('Clicked "Merge branch".');
    // Verify from the file: the main file must reach the content of the branch. A second confirm dialog can
    // come at any time in this window: its exact "Merge" button is clicked once.
    const token = gateIo.token();
    if (token === undefined)
      return mergePageVerify(ctx, mainUrl, branch.digest, main.digest, branchName, tab, notes, listed === 1);
    const mainKey = parseFigmaUrl(branchUrl).fileKey ?? "";
    let second = false;
    const v = await pollUntil(
      async () => {
        if (!second && !tab.page.isClosed()) {
          const b = tab.page.getByRole("dialog").getByRole("button", { name: "Merge", exact: true });
          if ((await b.count().catch(() => 0)) > 0) {
            // No click after the poll deadline.
            assertPollTime('the second "Merge" click');
            await safeClick(b.last(), "Merge", ["Merge"]);
            second = true;
            notes.push('Clicked "Merge" in the second dialog.');
          }
        }
        const d = (await mainDigest(ctx, mainUrl, true)).digest;
        // Figma archives the branch after a complete merge; an incomplete merge leaves it active (Figma help
        // "Incomplete merges or updates").
        const active = d === branch.digest ? (await gateIo.restBranches(mainKey, token)).includes(tab.key) : undefined;
        return { main: d, active };
      },
      (x) => x.main === branch.digest && x.active === false,
      gateIo.verifyTiming(),
      (e) => ({ main: readError(e), active: undefined }),
    );
    notes.push(
      v.ok
        ? `Verified: the main file has the content of the branch (digest ${branch.digest}) and the branch is not active any more (REST, ${v.tries} reads).`
        : `NOT verified after ${v.tries} reads: main digest ${v.value.main} (branch ${branch.digest}); branch active: ${String(v.value.active)}.`,
    );
    return {
      done: v.ok,
      notes,
      verify: {
        branchDigest: branch.digest,
        mainBefore: main.digest,
        mainAfter: v.value.main,
        branchActive: v.value.active,
      },
    };
  },
  close: closeTab,
};

/** Opens the publish dialog and reads the loaded change list within the operation's dialog wait limit. */
async function openPublishDialog(tab: Tab, notes: string[], limitMs: number) {
  const until = Date.now() + Math.min(limitMs, pollTimeLeft() ?? Infinity);
  const late = () =>
    new CliFailure(
      "EDITOR_TIMEOUT",
      `The publish dialog did not finish loading within the time limit (${Math.round(limitMs / 1000)} s): its change list is not readable. Run again with a larger --timeout.`,
    );
  const remaining = () => {
    const ms = until - Date.now();
    if (ms <= 0) throw late();
    return ms;
  };
  await fileMenuItem(tab.page, "Publish library…", notes, remaining).catch((e: unknown) => {
    remaining();
    throw e;
  });
  const dialog = tab.page.getByRole("dialog").last();
  let unreadable = 0;
  let sawLoading = false;
  const noText = () => new CliFailure("UI_CHANGED", "The publish dialog has no readable change list.");
  while (true) {
    const ms = remaining();
    // Bound the locator lookup and the read. A result returned late must never become the plan.
    const text = await withTimeout(
      dialogText(dialog, ms).catch(() => undefined),
      ms,
      "publish dialog",
    ).catch(() => {
      throw sawLoading ? late() : noText();
    });
    if (text !== undefined && !dialogLoading(text)) {
      const buttonLimit = remaining();
      const publish = dialog.getByRole("button", { name: "Publish", exact: true });
      const enabled = await withTimeout(
        (async () => (await publish.count()) > 0 && (await publish.first().isEnabled({ timeout: remaining() })))(),
        buttonLimit,
        "publish button",
      ).catch((e: unknown) => {
        remaining();
        throw e;
      });
      remaining();
      return { dialog, enabled, text };
    }
    // Text that shows loading can use the whole budget. A dialog with no readable text still gives UI_CHANGED.
    if (text !== undefined) sawLoading = true;
    unreadable = text === undefined ? unreadable + 1 : 0;
    if (!sawLoading && unreadable >= 10) throw noText();
    const left = until - Date.now();
    if (left > 0) await tab.page.waitForTimeout(Math.min(2_000, left));
    if (!sawLoading && Date.now() >= until) throw noText();
  }
}

/**
 * True while the publish dialog loads: the full text is its title, alone or with "Loading", or the text has "Loading…"
 * or "Loading..." (a list that still loads). An asset named "Loading" in a loaded change list is not a loading sign; an
 * asset whose name has "Loading…" holds the plan until the time limit (docs/operations.md, Known limitations).
 */
export const dialogLoading = (text: string): boolean =>
  /^Publish library( Loading)?$/i.test(text) || /Loading(…|\.\.\.)/i.test(text);

const publishChange = (a: LibraryAsset): string => (a.status === "UNPUBLISHED" ? "new" : "changed");

/** Facts of a publish: local assets (Plugin API) and the published components and styles (REST). */
async function publishFacts(tab: Tab, token: string | undefined) {
  // Without REST the published list is not readable: a published asset that is deleted in the file is not listed
  // (the publish dialog shows it as a change; the result check reads the dialog again). REST is read first: the file
  // is the last read before the click, so an edit during the REST read changes the bind.
  const published = token !== undefined ? await gateIo.restPublished(tab.key, token) : [];
  const assets = await gateIo.readAssets(tab);
  return { assets, published, pub: toPublish(assets), removed: removedPublished(published, assets) };
}

/**
 * Full text of a dialog without its input fields, white space folded (the change list of the publish dialog; bound
 * without REST). The description box is removed, so a filled description does not change the text.
 */
async function dialogText(dialog: Locator, timeout?: number): Promise<string> {
  // A failed read throws: an empty text must never be bound or read as "no changes".
  const t = await dialog.evaluate(
    (el) => {
      const c = el.cloneNode(true) as Element;
      for (const n of c.querySelectorAll('textarea, input, [contenteditable], [role="textbox"]')) n.remove();
      return c.textContent ?? "";
    },
    undefined,
    { timeout },
  );
  const text = String(t).replace(/\s+/g, " ").trim();
  if (text === "")
    throw new CliFailure("UI_CHANGED", "The publish dialog has no text: its change list is not readable.");
  return text;
}

/** The longest publish dialog text that a plan binds; a longer change list refuses the plan (no cut text is bound). */
export const MAX_DIALOG_TEXT = 200_000;

/**
 * The state of the publish dialog opened again after the click (pure): "pending" when the button
 * is enabled or the text lists changes; "clean" only when the button is disabled and the text has no change words;
 * else "unreadable" (the result is then unverified).
 */
export function publishState(present: boolean, enabled: boolean, text: string): "clean" | "pending" | "unreadable" {
  if (!present || text.trim() === "") return "unreadable";
  if (enabled) return "pending";
  // Live clean form (2026-12-08): the whole dialog is the title, the only section "Unchanged (<n>)", "Publish to"
  // with the audience, and the buttons "Cancel" and "Publish" (no spaces between the parts). The audience is free
  // text (a team name can have a change word or "Loading"), so this check comes first and does not search it.
  // A partial dialog without the buttons does not match.
  if (/^Publish library\s*Unchanged \(\d+\)\s*Publish to[\s\S]*Cancel\s*Publish\s*$/i.test(text.trim())) return "clean";
  // A dialog that still loads is not "no changes".
  if (/Loading/i.test(text)) return "unreadable";
  if (/Changes \([1-9]/.test(text)) return "pending";
  // Clean only with an explicit sign: a dialog that shows only its title has not loaded
  // its list yet. The wording was not seen live: another text stays unreadable (not verified). The clean
  // Phrases are taken out before the search for change words: "No changes" has the word Changes.
  const clean = /\b(up to date|no (?:new )?changes|nothing to publish)\b/gi;
  if (/\b(Changes|Added|Deleted|Removed|Modified|Changed|Invalid)\b/i.test(text.replace(clean, " ")))
    return "unreadable";
  return new RegExp(clean.source, "i").test(text) ? "clean" : "unreadable";
}

/**
 * Publish result without REST: the publish dialog opened again has no enabled "Publish" button (nothing left to
 * publish, also no deleted asset). Returns "clean", "pending" (the button is enabled) or "unreadable".
 */
export async function publishDialogState(
  tab: Tab,
  notes: string[],
  limitMs = 90_000,
): Promise<"clean" | "pending" | "unreadable"> {
  try {
    // limitMs: the time limit of the operation; inside a poll also the poll deadline (pollTimeLeft).
    const { enabled, text } = await openPublishDialog(tab, notes, limitMs);
    notes.push(
      `Publish dialog after the click: "${text.slice(0, 300)}"; button "Publish" ${enabled ? "enabled" : "absent or disabled"}.`,
    );
    await closeDialogs(tab).catch(() => undefined);
    return publishState(true, enabled, text);
  } catch (e) {
    notes.push(`Publish dialog after the click not readable: ${readError(e)}.`);
    return "unreadable";
  }
}

/**
 * One look at the page after the click on "Publish". Live 2026-12-08: Figma first keeps the dialog open with the
 * footer "Assembling components, styles, and variables" and a disabled "Publish" button (more than 4 minutes on the
 * Design Kit). Then the dialog closes and a toast "Publishing library <n> / <m>" counts the assets (<m> is the
 * number of components and variants). Live 2026-12-08, the old confirm closed the tab after its 120 s check: on the kit
 * the dialog still showed "Assembling" and no asset was published; on a test library of 120 sets (4921 components)
 * the toast showed 336 / 4921, the check after it found 40 sets published, and all were published some minutes later.
 */
export interface PublishSample {
  /** The dialog "Publish library" is open. */
  dialog: boolean;
  /** The open dialog works: its "Publish" button is absent or disabled, or its text has "Assembling". */
  dialogBusy: boolean;
  /** Text of the progress toast "Publishing library <n> / <m>", when it shows. */
  progress?: string;
}

export interface PublishWaitTiming {
  /** The longest wait for the end of the publish. */
  limitMs: number;
  /** The longest time with the same progress text (the counter does not move). */
  stallMs: number;
  /** The longest time with the dialog open and not busy, before any sign of a running publish. */
  startMs: number;
  intervalMs: number;
  /** Reads in a row with no dialog and no progress toast that end the wait. */
  idleReads: number;
  /** The longest time of one read of the page; a read that does not answer in it counts as not readable. */
  readMs?: number;
  /** True when the tab is closed: the wait ends at once ("tab closed"). */
  closed?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export type PublishEnd = "finished" | "stalled" | "timeout" | "not started" | "tab closed";

/** Text of one sample for the notes and the stall check; "idle" when nothing of the publish shows. */
export function publishSampleText(s: PublishSample): string {
  if (s.progress !== undefined) return `toast "${s.progress}"`;
  if (s.dialog) return s.dialogBusy ? "dialog busy" : "dialog open, not busy";
  return "idle";
}

/**
 * Waits until Figma ends the publish that the click started: no publish dialog and no progress toast in
 * `idleReads` reads in a row. A read that throws counts as not idle. Ends early when the counter does not move for
 * `stallMs` ("stalled"), or when the dialog stays open and not busy for `startMs` before any sign of work
 * ("not started"). The notes get each new state with the seconds since the click.
 */
export async function waitPublishEnd(
  sample: () => Promise<PublishSample>,
  timing: PublishWaitTiming,
  notes: string[],
): Promise<{ end: PublishEnd; ms: number; last: string }> {
  const sleep = timing.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = timing.now ?? Date.now;
  const t0 = now();
  let idle = 0;
  let started = false;
  let last = "";
  let since = t0;
  let logged = 0;
  for (;;) {
    if (timing.closed?.() === true) return { end: "tab closed", ms: now() - t0, last };
    let text: string;
    let s: PublishSample | undefined;
    try {
      // Each read has its own limit: a hung page must not hold the file queue past the total limit.
      const readMs = Math.max(1, Math.min(timing.readMs ?? 30_000, timing.limitMs - (now() - t0)));
      s = await withTimeout(sample(), readMs, "publish state read");
      text = publishSampleText(s);
    } catch (e) {
      text = `not readable (${readError(e).slice(0, 120)})`;
    }
    const t = now();
    if (text !== last) {
      last = text;
      since = t;
      // Bounded notes: the first 40 states (a counter changes often).
      if (logged++ < 40) notes.push(`Publish after ${Math.round((t - t0) / 1000)} s: ${text}.`);
    }
    if (s !== undefined && (s.progress !== undefined || s.dialogBusy)) started = true;
    idle = text === "idle" ? idle + 1 : 0;
    if (idle >= timing.idleReads) return { end: "finished", ms: t - t0, last };
    if (s?.progress !== undefined && t - since >= timing.stallMs) return { end: "stalled", ms: t - t0, last };
    if (!started && text === "dialog open, not busy" && t - t0 >= timing.startMs)
      return { end: "not started", ms: t - t0, last };
    if (t - t0 >= timing.limitMs) return { end: "timeout", ms: t - t0, last };
    await sleep(Math.min(timing.intervalMs, Math.max(1, timing.limitMs - (t - t0))));
  }
}

/** Reads one PublishSample from the page (no click, no key press). */
async function publishSample(page: Page): Promise<PublishSample> {
  const dialog = page.getByRole("dialog").filter({ hasText: /^\s*Publish library/ });
  const open = (await dialog.count()) > 0;
  let busy = false;
  if (open) {
    const d = dialog.last();
    const text = await d.innerText({ timeout: 5000 });
    const btn = d.getByRole("button", { name: "Publish", exact: true });
    const enabled = (await btn.count()) > 0 && (await btn.last().isEnabled({ timeout: 5000 }));
    busy = !enabled || /Assembling/i.test(text);
  }
  const toast = page.getByText(/Publishing library\s*[\d,.\s]+\/\s*[\d,.]+/).first();
  const progress =
    (await toast.count()) > 0 ? (await toast.innerText({ timeout: 5000 })).replace(/\s+/g, " ").trim() : undefined;
  return { dialog: open, dialogBusy: busy, ...(progress !== undefined ? { progress } : {}) };
}

const publishBind = (f: { assets: LibraryAsset[]; published: PublishedRef[] }) => ({
  assets: assetBind(f.assets),
  published: f.published,
});

const LIBRARY_PUBLISH: GateSpec = {
  action: "library.publish",
  // A removal of published assets can not be excluded in either mode: without REST deleted assets are only in the
  // dialog; REST has no published variables. The confirm always needs the
  // owner's words.
  destructive: true,
  params: (i) => ({ description: i["description"] ?? null }),
  async plan(tab, input) {
    const notes: string[] = [];
    const token = gateIo.token();
    const f = await publishFacts(tab, token);
    notes.push(
      token !== undefined
        ? `Plugin API: ${f.assets.length} local assets, ${f.pub.length} to publish (status UNPUBLISHED or CHANGED, not hidden). REST: ${f.published.length} published components and styles, ${f.removed.length} of them no longer in the file (the publish removes them).`
        : `Plugin API: ${f.assets.length} local assets, ${f.pub.length} to publish (status UNPUBLISHED or CHANGED, not hidden). No REST token: published assets that are deleted in the file are not listed; the publish dialog shows them, and the result check reads the dialog again.`,
      "Limit: REST has no published variables: a deleted published variable is not listed.",
    );
    // A deleted published asset (a variable also with REST: REST has no published variables) is a change that only
    // the dialog shows: the dialog is read and bound in both modes.
    const { enabled, text: full } = await openPublishDialog(tab, notes, timeoutSec(input) * 1000);
    const text = full.slice(0, 300);
    const unattended = unattendedPublishSource("library.publish", input);
    const unattendedNote =
      unattended !== undefined
        ? `Unattended publish is on (${unattended === "env" ? "environment variable FIGMA_HEADLESS_CLI_UNATTENDED_PUBLISH" : "config field unattendedPublish"}): the confirm needs only the code, no ownerWord.`
        : undefined;
    // A hint only: the words of the change list were not all seen live. The full text is in the notes.
    const dialogRemoves = /\b(Deleted|Removed)\b/i.test(full);
    notes.push(`Dialog text: "${text}". Button "Publish" ${enabled ? "enabled" : "absent or disabled"} (not clicked).`);
    {
      if (full.length > MAX_DIALOG_TEXT)
        return {
          summary: `Not planned: the publish dialog text has ${full.length} characters (limit ${MAX_DIALOG_TEXT}); the full change list must be shown and bound.`,
          items: [],
          notes,
          fragile: true,
          possible: false,
        };
      notes.push(
        `The full text of the publish dialog (its list of changes, also deleted assets) is bound to the code; another change list refuses the confirm. ${unattendedNote ?? "The confirm needs the owner's words (ownerWord)."} The full text:`,
        full,
      );
    }
    if (f.pub.length === 0 && !enabled)
      return {
        summary: "Nothing to publish: every asset is CURRENT or hidden.",
        items: [],
        notes,
        fragile: true,
        possible: false,
      };
    return {
      bind: { ...publishBind(f), dialog: full },
      summary: `Publish ${f.pub.length} assets of this file${f.removed.length > 0 ? ` and remove ${f.removed.length} deleted assets from the library` : ""}${token === undefined ? " (no REST token: deleted assets only as listed in the dialog)" : ""}${dialogRemoves ? "; the publish dialog lists deleted or removed assets (its full text is in the notes)" : ""}.`,
      items: [
        ...assetItems(f.pub, publishChange),
        ...f.removed.map((r) => ({ name: r.name, kind: r.kind, change: "removed" })),
      ],
      counts: {
        new: f.pub.filter((a) => a.status === "UNPUBLISHED").length,
        changed: f.pub.filter((a) => a.status === "CHANGED").length,
        removed: f.removed.length,
      },
      notes: [
        ...notes,
        unattendedNote !== undefined
          ? `${f.removed.length > 0 ? `The publish removes ${f.removed.length} published assets.` : "A removal of published variables can not be excluded (REST and the Plugin API show no published variables)."} ${unattendedNote}`
          : f.removed.length > 0
            ? `The publish removes ${f.removed.length} published assets: the confirm needs the owner's words (ownerWord).`
            : "A removal of published variables can not be excluded (REST and the Plugin API show no published variables): the confirm needs the owner's words (ownerWord).",
      ],
      fragile: true,
      possible: enabled,
      needsOwnerWord: true,
    };
  },
  async confirm(tab, input, check, beforeClick, ctx) {
    const notes: string[] = [];
    const token = gateIo.token();
    const f = await publishFacts(tab, token);
    // Any changed asset (status, digest, new or deleted asset, published list) since the plan: CONFIRM_INVALID.
    // Removing published assets is destructive and requires the owner's words before any click.
    // Unattended publish (not on a work file): the plan showed the removals and the bind refuses another list; the
    // field may be absent, but a field that is present (any value, also null) still passes the owner-word check.
    const words = input["ownerWord"] !== undefined;
    if (f.removed.length > 0 && (unattendedPublishSource("library.publish", input) === undefined || words))
      assertOwnerWord({ action: "library.publish", destructive: true }, input, input["workFile"] === true);
    const { dialog, enabled, text } = await openPublishDialog(tab, notes, timeoutSec(input) * 1000);
    // The dialog text (its change list) is part of the bind in both modes.
    check({ ...publishBind(f), dialog: text });
    if (!enabled) throw new CliFailure("GATE_REJECTED", 'The button "Publish" is absent or disabled now.');
    const desc = str(input, "description", false);
    if (desc !== undefined) {
      const box = dialog.getByRole("textbox").first();
      if ((await box.count()) > 0) await box.fill(desc);
    }
    await beforeClick();
    // Again after the version save, just before the click.
    const again = await publishFacts(tab, token);
    check({ ...publishBind(again), dialog: await dialogText(dialog) });
    // The crash listener is in place before the click: a crash during the click must also end the wait.
    let crashed = false;
    const onCrash = (): void => {
      crashed = true;
    };
    tab.page.on("crash", onCrash);
    let run: Awaited<ReturnType<typeof gateIo.publishWait>>;
    try {
      await clickConfirm(tab.page, "button", "Publish");
      notes.push('Clicked "Publish".');
      // Figma sends the publish from this tab: wait for its end before the result check and the tab close.
      run = await gateIo.publishWait(tab, notes, () => crashed);
    } finally {
      tab.page.off("crash", onCrash);
    }
    if (run.end !== "finished") {
      const left = await gateIo
        .readAssets(tab)
        .then((a) => notPublished(f.pub, a))
        .catch((e: unknown) => [readError(e)]);
      notes.push(
        `NOT verified: the publish did not end in Figma (${run.end} after ${Math.round(run.ms / 1000)} s, last state: ${run.last}). The tab closes now: a publish that is still in the dialog ("Assembling") stops; a publish that already counts its assets can end later, and until then a part of the assets can be published. Make a new plan to see what is left.`,
      );
      return {
        done: false,
        notes,
        verify: {
          source: token !== undefined ? "page and REST" : "page",
          published: f.pub.length,
          removed: f.removed.length,
          run: run.end,
          runSec: Math.round(run.ms / 1000),
          notDone: left,
          unverified: [],
        },
      };
    }
    notes.push(`Figma ended the publish after ${Math.round(run.ms / 1000)} s.`);
    // Verify from the file: each planned asset has the publish status CURRENT and the planned digest (the
    // published content is the planned content); each removed asset is no longer published (REST).
    // The deleted published assets (variables also with REST) are proved only by the publish dialog opened again
    // with nothing left to publish.
    const verifyIn = async (t: Tab) => {
      const v = await pollUntil(
        async () => {
          const left = notPublished(f.pub, await gateIo.readAssets(t));
          if (token !== undefined && f.removed.length > 0) {
            const still = new Set((await gateIo.restPublished(t.key, token)).map((p) => p.key));
            for (const r of f.removed) if (still.has(r.key)) left.push(`${r.kind} "${r.name}": still published`);
          }
          return left;
        },
        (left) => left.length === 0,
        gateIo.verifyTiming(),
        (e) => [readError(e)],
      );
      const state = v.ok ? await gateIo.publishDialogState(t, notes, timeoutSec(input) * 1000) : "unreadable";
      return { v, state };
    };
    let { v, state } = await verifyIn(tab);
    // Live 2026-12-08: after a publish of 9840 components the publishing tab showed 19 sets CHANGED for the whole
    // check, and a new tab at once showed all CURRENT. The publish has ended: open the file again and check there.
    if (!v.ok && ctx !== undefined) {
      notes.push(
        `The publishing tab still showed ${v.value.length} assets not done after the check; the file was opened again for the check.`,
      );
      try {
        // A bound for the whole second check: a hung Chrome must not hold the file queue. The new tab is outside
        // the shared tab cache and closes after the check, also when it opens late.
        ({ v, state } = await withTimeout(
          gateIo.recheckTab(tab, url(input), verifyIn),
          gateIo.publishRecheckMs(),
          "second check in a new tab",
        ));
      } catch (e) {
        // The click is done: keep the result of the first check.
        notes.push(
          `The second check failed: opening the file again failed: ${readError(e)}; the result is from the publishing tab.`,
        );
      }
    }
    {
      const unverified =
        v.ok && state === "unreadable" ? ["deleted published assets (the publish dialog is not readable)"] : [];
      const done = v.ok && state === "clean";
      notes.push(
        done
          ? `Verified from the page: ${f.pub.length} assets have the publish status CURRENT and the publish dialog has nothing left to publish (${v.tries} reads).`
          : `NOT verified: ${v.ok ? `publish dialog ${state}` : v.value.slice(0, 20).join("; ")}.`,
      );
      return {
        done,
        notes,
        verify: {
          source: token !== undefined ? "page and REST" : "page",
          published: f.pub.length,
          removed: f.removed.length,
          dialog: state,
          notDone: v.value,
          unverified,
        },
      };
    }
  },
  close: closeTab,
};

/** Opens the library update review (button "Review library updates"). Returns false when the button is absent. */
async function openUpdates(page: Page, notes: string[]): Promise<boolean> {
  const btn = page.getByRole("button", { name: "Review library updates", exact: true }).first();
  // The button appears some seconds after the editor is ready (confirm failed once 2026-12-03 on a fresh tab).
  await btn.waitFor({ state: "visible", timeout: 15_000 }).catch(() => undefined);
  if ((await btn.count()) === 0) {
    notes.push('No button "Review library updates": no waiting library updates shown.');
    return false;
  }
  await safeClick(btn, "Review library updates", OPENER_EXCEPTIONS);
  await page.getByRole("tabpanel", { name: "Updates" }).first().waitFor({ state: "visible", timeout: 15_000 });
  await page.waitForTimeout(1500);
  notes.push('Clicked "Review library updates"; tab "Updates" open.');
  return true;
}

/** Updates as listed: buttons "Update instances of <item>" under headings "Updates from <library>". */
export function parseUpdatesSnapshot(snapshot: string): { name: string; kind?: string; change: string }[] {
  const out: { name: string; kind?: string; change: string }[] = [];
  let lib: string | undefined;
  for (const raw of snapshot.split("\n")) {
    const line = raw
      .trim()
      .replace(/^- /, "")
      .replace(/^'(.*)'$/, "$1");
    const h = /^heading "Updates from (.*)" \[level=\d\]/.exec(line);
    if (h?.[1] !== undefined) lib = h[1];
    const b = /^button "Update instances of (.*)"/.exec(line);
    if (b?.[1] !== undefined) out.push({ name: b[1], ...(lib !== undefined ? { kind: lib } : {}), change: "update" });
  }
  return out;
}

/** Remote assets that the file uses and the content digest of the file. */
async function readRemote(tab: Tab): Promise<{ assets: RemoteAsset[]; doc: DocDigest }> {
  const out = await evalInTab(tab, {
    code: `const P = null;\n${REMOTE_ASSETS}`,
    cls: "read",
    hold: false,
    timeoutSec: 300,
    maxBytes: 20 << 20,
  });
  return out.result as { assets: RemoteAsset[]; doc: DocDigest };
}

/**
 * Turns on "Show updates for all pages" (a view switch of the update panel; seen 2026-12-04 off by default): without it
 * the panel lists only the updates of the current page, and "Update all" may not cover the other pages.
 */
async function showAllPages(page: Page, notes: string[]): Promise<boolean> {
  const name = "Show updates for all pages";
  for (const role of ["switch", "checkbox"] as const) {
    const sw = page.getByRole(role, { name, exact: true }).first();
    if ((await sw.count()) === 0) continue;
    if ((await sw.getAttribute("aria-checked")) !== "true" && !(await sw.isChecked().catch(() => false))) {
      // A view switch, not an action: the exact name is an exception of the word guard ("update").
      await safeClick(sw, name, [name]);
      await page.waitForTimeout(1500);
      notes.push(`Turned on "${name}" (${role}).`);
    } else notes.push(`"${name}" is on.`);
    return true;
  }
  notes.push(`No switch "${name}": the list may hold only the updates of the current page.`);
  return false;
}

/** The update list of the panel that is open now (no new click on "Review library updates"). */
async function readOpenUpdates(page: Page, notes: string[]) {
  const panel = page.getByRole("tabpanel", { name: "Updates" }).first();
  if ((await panel.count()) === 0) return undefined;
  const allPages = await showAllPages(page, notes);
  return { items: parseUpdatesSnapshot(await panel.ariaSnapshot()), allPages, panel };
}

/** The update list with all pages, or undefined when no updates wait. */
async function readUpdates(page: Page, notes: string[]) {
  if (!(await openUpdates(page, notes))) return undefined;
  const allPages = await showAllPages(page, notes);
  const panel = page.getByRole("tabpanel", { name: "Updates" }).first();
  return { items: parseUpdatesSnapshot(await panel.ariaSnapshot()), allPages, panel };
}

/** The facts of an accept: remote assets with digests, their REST publish times, the file digest. */
/**
 * The facts of an accept: remote assets with digests, the file digest, and the REST publish time of the remote assets
 * that the update items name (only those: one REST call per asset, Tier 3 rate limit).
 */
async function acceptFacts(tab: Tab, token: string, items: { name: string }[]) {
  const remote = await gateIo.readRemote(tab);
  const hits = remote.assets.filter((a) => items.some((it) => updateHits(it, [a]).length > 0));
  const published = await gateIo.remotePublishTimes(hits, token);
  return { remote, hits, published };
}

/**
 * Library variables have no REST publish time (the Variables REST API is Enterprise only): a newer publish of a library
 * variable between plan and click is not seen. the plan and
 * the result list it as unverified, so done stays false for such an update.
 */
function variableRevisionUnverified(hits: RemoteAsset[]): string[] {
  const n = hits.filter((h) => h.kind === "variable").length;
  return n > 0 ? [`the library revision of ${n} library variable(s) (no REST publish time for variables)`] : [];
}

function acceptNeedsToken(): CliFailure {
  return needsToken(
    "library.acceptUpdates",
    "the publish time of each library asset binds the plan to one library revision; the Plugin API and the update panel show no revision of the library, so a newer publish between the plan and the click would be applied unseen",
  );
}

const LIBRARY_ACCEPT: GateSpec = {
  action: "library.acceptUpdates",
  params: () => ({}),
  async plan(tab) {
    const notes: string[] = [];
    const token = gateIo.token();
    // Without REST a new library publish between plan and confirm is not seen, and no page way proves the
    // library revision before the click: NEEDS_TOKEN.
    if (token === undefined) throw acceptNeedsToken();
    const u = await readUpdates(tab.page, notes);
    if (u === undefined)
      return { summary: "No library updates are waiting.", items: [], notes, fragile: true, possible: false };
    const f = await acceptFacts(tab, token, u.items);
    notes.push(
      `Plugin API: ${f.remote.assets.length} remote assets in the file; file digest ${f.remote.doc.digest}.`,
      `REST: publish time of the ${f.hits.length} remote assets that the items name. Variables have no REST publish time: a new publish of a library variable between plan and confirm is not seen.`,
    );
    const all = u.panel.getByRole("button", { name: "Update all", exact: true });
    const problems = updateProblems(u.items, f.remote.assets);
    const possible = (await all.count()) > 0 && u.items.length > 0 && u.allPages && problems.length === 0;
    notes.push(
      `Read ${u.items.length} updates; button "Update all" ${(await all.count()) > 0 ? "present" : "absent"} (not clicked).`,
    );
    if (problems.length > 0) notes.push(`Not verifiable, so not possible: ${problems.join("; ")}.`);
    const unverified = variableRevisionUnverified(f.hits);
    return {
      ...(unverified.length > 0 ? { unverified } : {}),
      bind: { items: u.items, assets: f.remote.assets, published: f.published, digest: f.remote.doc.digest },
      summary:
        problems.length > 0
          ? `Accept is not possible: ${problems.length} update items can not be matched to one remote asset.`
          : `Accept ${u.items.length} library updates.`,
      items: u.items,
      counts: { updates: u.items.length },
      notes,
      fragile: true,
      possible,
    };
  },
  async confirm(tab, _input, check, beforeClick) {
    const notes: string[] = [];
    const token = gateIo.token();
    if (token === undefined) throw acceptNeedsToken();
    const u = await readUpdates(tab.page, notes);
    if (u === undefined) throw new CliFailure("GATE_REJECTED", "No library updates are waiting now.");
    const f = await acceptFacts(tab, token, u.items);
    const facts = (x: typeof f) => ({
      items: u.items,
      assets: x.remote.assets,
      published: x.published,
      digest: x.remote.doc.digest,
    });
    // Same list, same remote assets in the file, same library publish times, same file content.
    check(facts(f));
    if (!u.allPages) throw new CliFailure("GATE_REJECTED", 'No switch "Show updates for all pages" now.');
    await beforeClick();
    // Again after the version save, just before the click: the file facts and the
    // update list with the all-pages switch.
    // The file facts first, the panel last: the list that the click applies is read after the REST reads.
    const f2 = await acceptFacts(tab, token, u.items);
    const u2 = await readOpenUpdates(tab.page, notes);
    if (u2 === undefined || !u2.allPages)
      throw new CliFailure(
        "CONFIRM_INVALID",
        "The update list or its all-pages switch changed after the backup version.",
      );
    check({ ...facts(f2), items: u2.items });
    await clickConfirm(tab.page, "button", "Update all");
    notes.push('Clicked "Update all".');
    // Verify from the file: each remote asset that a listed item names is still in the file and changed.
    const v = await pollUntil(
      async () => {
        const after = (await gateIo.readRemote(tab)).assets;
        // The library publish times after the click must be the planned ones: a newer publish between the last check
        // and the click was applied instead.
        const times = await gateIo.remotePublishTimes(f.hits, token);
        const newer = times
          .filter((t, i) => t[2] !== f.published[i]?.[2])
          .map((t) => `${t[0]} ${t[1]}: published again after the plan (${String(t[2])})`);
        return [
          ...notUpdated(u.items, f.remote.assets, after),
          ...unplannedChanges(u.items, f.remote.assets, after),
          ...newer,
        ];
      },
      (left) => left.length === 0,
      gateIo.verifyTiming(),
      (e) => [readError(e)],
    );
    notes.push(
      v.ok
        ? `Verified: the remote assets of ${u.items.length} updates changed in the file (${v.tries} reads).`
        : `NOT verified after ${v.tries} reads: ${v.value.slice(0, 20).join("; ")}.`,
    );
    return {
      done: v.ok,
      notes,
      verify: { updates: u.items.length, notProved: v.value, unverified: variableRevisionUnverified(f.hits) },
    };
  },
  close: closeTab,
};

/**
 * Opens the detail view of the current file in "Manage libraries" (holds "Unpublish"). Cause of earlier failures
 * (2026-12-03, dev script card-props.ts): the card is aria-disabled until the Assets panel has listed the local assets,
 * and the title div lies over the card button (it intercepts pointer events), so the click goes to the title.
 */
async function openLibraryDetail(
  page: Page,
  fileName: string,
  notes: string[],
  restPublished = false,
): Promise<boolean> {
  await safeClick(page.getByRole("button", { name: "Assets", exact: true }).first(), "Assets");
  const local = page.getByRole("button", { name: /^Created in this file/ }).first();
  await local.waitFor({ state: "visible", timeout: 30_000 }).catch(() => undefined);
  // REST proves a publish of assets that are no longer in the file: go on without local assets.
  if ((await local.count()) === 0 && !restPublished) {
    notes.push('No "Created in this file" in the Assets panel: the file has no local assets to unpublish.');
    return false;
  }
  await safeClick(page.getByRole("button", { name: "Libraries", exact: true }).first(), "Libraries");
  const card = page.locator('[data-testid="library-list-item"]').first();
  await card.waitFor({ state: "visible", timeout: 15_000 });
  const t0 = Date.now();
  while ((await card.getAttribute("aria-disabled")) === "true" && Date.now() - t0 < 30_000)
    await page.waitForTimeout(500);
  if ((await card.getAttribute("aria-disabled")) === "true") {
    // Seen 2026-12-03 after the unpublish: the card of an unpublished file stays disabled (no detail view).
    notes.push("The card of the current file stays disabled in Manage libraries (seen for an unpublished file).");
    return false;
  }

  // The title is a sibling div of the card button in the container (seen 2026-12-03), named by the file name.
  const container = page.locator('[data-testid="library-list-item-container"]').first();
  const title = container.locator(`[aria-label="${fileName.replace(/"/g, '\\"')}"]`).first();
  if ((await title.count()) === 0)
    throw new CliFailure("UI_CHANGED", `No card title "${fileName}" in Manage libraries.`);
  // The file name is data ("Shared Components" has the word "share"). The word guard applies only
  // when the title element is an action control itself (seen 2026-12-03: a plain div with the file name).
  const role = (await title.getAttribute("role")) ?? "";
  if (/^(button|menuitem|menuitemcheckbox|menuitemradio|link|option|tab)$/i.test(role)) assertClickAllowed(fileName);
  const box = await title.boundingBox();
  if (box === null) throw new CliFailure("UI_CHANGED", "No box for the card title.");
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.getByRole("button", { name: "Back", exact: true }).first().waitFor({ state: "visible", timeout: 15_000 });
  await page.waitForTimeout(1000);
  notes.push(`Opened "Manage libraries" > "This file" > "${fileName}" (detail view).`);
  return true;
}

/** Clicks "Unpublish" (opener only) and waits for the dialog "Remove from library?" (seen 2026-12-03). */
async function openUnpublishDialog(page: Page, notes: string[]) {
  const unpublish = page.getByRole("button", { name: "Unpublish", exact: true }).first();
  if ((await unpublish.count()) === 0) return undefined;
  await safeClick(unpublish, "Unpublish", ["Unpublish"]);
  const dialog = page.getByRole("dialog", { name: "Remove from library?" }).last();
  await dialog.waitFor({ state: "visible", timeout: 15_000 });
  notes.push('Clicked "Unpublish" (opener); dialog "Remove from library?" open.');
  return dialog;
}

/** Facts of an unpublish: local assets (Plugin API) and the published components and styles (REST). */
async function unpublishFacts(tab: Tab, token: string | undefined) {
  // Without REST: no published list; published assets that are deleted in the file are not seen (unverified). REST
  // first, the file last (an edit during the REST read changes the bind before the click).
  const published = token !== undefined ? await gateIo.restPublished(tab.key, token) : [];
  const assets = await gateIo.readAssets(tab);
  const pubd = toUnpublish(assets);
  // Published components and styles that were deleted from the file are still in the library. A published variant of a
  // local set is in the file (the set holds it). A key that REST lists for a local asset that is not an item (status
  // UNPUBLISHED, for example after a partial unpublish), or for a variant of such a set, is an item of its own.
  const restOnly = notInFile(published, assets);
  const gone = new Set(restOnly.map((r) => r.key));
  const covered = new Set(pubd.flatMap((a) => [a.key, ...(a.variantKeys ?? [])]));
  const stale = published.filter((p) => !gone.has(p.key) && !covered.has(p.key));
  return { assets, published, pubd, restOnly, stale };
}

const UNPUBLISH_UNVERIFIED =
  "published components and styles that are deleted in the file (only the REST published list shows them)";

const LIBRARY_UNPUBLISH: GateSpec = {
  action: "library.unpublish",
  destructive: true,
  params: () => ({}),
  async plan(tab) {
    const notes: string[] = [];
    const token = gateIo.token();
    const f = await unpublishFacts(tab, token);
    notes.push(
      token !== undefined
        ? `Plugin API: ${f.assets.length} local assets, ${f.pubd.length} published (status CURRENT or CHANGED). REST: ${f.published.length} published components and styles, ${f.restOnly.length} of them not in the file any more, ${f.stale.length} local but not published by the Plugin API status and still listed.`
        : `Plugin API: ${f.assets.length} local assets, ${f.pubd.length} published (status CURRENT or CHANGED). No REST token: published assets that are deleted in the file are not seen.`,
    );
    // Without a token the page sees no published asset that is deleted in the file: "nothing" is not proved.
    const total = f.pubd.length + f.restOnly.length + f.stale.length;
    if (total === 0 && token === undefined)
      throw needsToken(
        "library.unpublish",
        `the file has no published local asset, and ${UNPUBLISH_UNVERIFIED} are not seen without a token, so "nothing to unpublish" can not be proved`,
      );
    if (total === 0)
      return {
        summary: "Nothing to unpublish: no asset is published.",
        items: [],
        notes,
        fragile: true,
        possible: false,
      };
    if (!(await openLibraryDetail(tab.page, tab.info.fileName, notes, f.published.length > 0)))
      return {
        summary: "The interface shows no library detail view for this file.",
        items: [],
        notes,
        fragile: true,
        possible: false,
      };
    const dialog = await openUnpublishDialog(tab.page, notes);
    if (dialog === undefined)
      return { summary: 'No button "Unpublish".', items: [], notes, fragile: true, possible: false };
    const dtext = (await dialog.innerText()).replace(/\s+/g, " ").trim();
    const possible = (await dialog.getByRole("button", { name: "Remove", exact: true }).count()) > 0;
    notes.push(
      `Dialog text: "${dtext.slice(0, 300)}". Button "Remove" ${possible ? "present" : "absent"} (not clicked).`,
    );
    return {
      // The full set of local assets with status and digest and the REST published list.
      bind: publishBind(f),
      summary: `Unpublish the library of this file: ${total} published assets.`,
      items: [
        ...assetItems(f.pubd, () => "unpublish"),
        ...f.restOnly.map((r) => ({ name: r.name, kind: r.kind, change: "unpublish (not in the file)" })),
        ...f.stale.map((r) => ({ name: r.name, kind: r.kind, change: "unpublish (still listed by REST)" })),
      ],
      counts: { published: total },
      notes,
      fragile: true,
      possible,
      ...(token === undefined ? { unverified: [UNPUBLISH_UNVERIFIED] } : {}),
    };
  },
  async confirm(tab, _input, check, beforeClick) {
    const notes: string[] = [];
    const token = gateIo.token();
    const f = await unpublishFacts(tab, token);
    check(publishBind(f));
    if (!(await openLibraryDetail(tab.page, tab.info.fileName, notes, f.published.length > 0)))
      throw new CliFailure("GATE_REJECTED", "The interface shows no library detail view now.");
    const dialog = await openUnpublishDialog(tab.page, notes);
    if (dialog === undefined) throw new CliFailure("GATE_REJECTED", 'No button "Unpublish" now.');
    const remove = dialog.getByRole("button", { name: "Remove", exact: true });
    if ((await remove.count()) === 0)
      throw new CliFailure("UI_CHANGED", 'No button "Remove" in "Remove from library?".');
    // The confirm control: exact name, inside the dialog, only after a valid code (runGate).
    await beforeClick();
    // Again after the version save, just before the click.
    check(publishBind(await unpublishFacts(tab, token)));
    await safeClick(remove.first(), "Remove", ["Remove"]);
    notes.push('Clicked "Remove" in "Remove from library?".');
    // Verify from the file: every published asset has the status UNPUBLISHED, and REST lists none of the planned keys.
    // The whole library is unpublished: with a token REST must list no key at all (also the variants of a set, which
    // REST lists by their own keys, and a key that REST lists first after the click). Every local asset must be
    // UNPUBLISHED, also one that was UNPUBLISHED in the plan (a publish after the click). Each pass reads the Plugin API
    // statuses (no digests: fast, so a status that Figma sets late is read again in time), then REST once; the keys that
    // REST lists come from that last read only. The REST read closes a pass that started before the poll deadline: it
    // runs outside that deadline (a Plugin API read of a large library can end after it), with the REST limit of its own
    // (fetchJsonWith, 60 s). When REST lists no key but a status still shows a publish (Figma sets the status a moment
    // after the click, and a slow REST read can end the poll), the pass reads the statuses once more, also outside the
    // deadline. Known limitation (docs/operations.md): the reads are not atomic, so a publish by another editor during
    // the check can pass it.
    const planned = new Set(f.pubd.map((a) => `${a.kind}|${a.id}`));
    const pending = (now: LibraryAsset[], restKeys: Set<string> | undefined): string[] => {
      const late = toUnpublish(now).filter((a) => !planned.has(`${a.kind}|${a.id}`));
      return stillPublished([...f.pubd, ...late], now, restKeys);
    };
    const v = await pollUntil(
      async () => {
        const now = await gateIo.readStatuses(tab);
        if (token === undefined) return pending(now, undefined);
        const restKeys = new Set((await outsidePoll(() => gateIo.restPublished(tab.key, token))).map((p) => p.key));
        let left = pending(now, restKeys);
        if (restKeys.size === 0 && left.length > 0)
          left = pending(await outsidePoll(() => gateIo.readStatuses(tab)), restKeys);
        for (const k of restKeys) left.push(`key ${k}: still listed by REST`);
        return left;
      },
      (left) => left.length === 0,
      gateIo.verifyTiming(),
      (e) => [readError(e)],
    );
    notes.push(
      v.ok
        ? token !== undefined
          ? `Verified: ${f.pubd.length} assets have the publish status UNPUBLISHED and REST lists none of the published keys (${v.tries} reads).`
          : `Page check passed: ${f.pubd.length} assets have the publish status UNPUBLISHED (${v.tries} reads).`
        : `NOT verified after ${v.tries} reads: ${v.value.slice(0, 20).join("; ")}.`,
    );
    return {
      done: v.ok,
      notes,
      verify: {
        unpublished: f.pubd.length + f.restOnly.length + f.stale.length,
        stillPublished: v.value,
        ...(token === undefined ? { source: "page", unverified: [UNPUBLISH_UNVERIFIED] } : {}),
      },
    };
  },
  close: closeTab,
};

/**
 * The gate operations. A gate is disabled in spec/openapi.yaml:
 * then it has no daemon route and src/registry.ts gives it a NOT_IMPLEMENTED handler.
 */
const GATE_TABLE: [string, GateSpec][] = [
  ["library.unpublish", LIBRARY_UNPUBLISH],
  ["branch.merge", BRANCH_MERGE],
  ["library.publish", LIBRARY_PUBLISH],
  ["library.acceptUpdates", LIBRARY_ACCEPT],
  ["version.restore", VERSION_RESTORE],
];
export const GATE_OPS: OpHandler[] = GATE_TABLE.map(([id, g]) => ({
  id,
  // A gate needs the main key in the tab URL, as a write does.
  run: (ctx, input) => inTab(ctx, input, (t) => runGate(t, input, g, ctx), { canonical: true }),
}));
/** Gate operations that need the owner's words (GateSpec.destructive); the spec marks them x-figma-headless-cli-destructive. */
export const DESTRUCTIVE_GATE_IDS: string[] = GATE_TABLE.filter(([, g]) => g.destructive === true).map(([id]) => id);
/** Gate specs by operation id (tests call plan and confirm with fake tabs and gateIo). */
export const GATE_SPECS: Record<string, GateSpec> = Object.fromEntries(GATE_TABLE);
