// Drafts of the owner: find a file by exact name, create a new design file and rename it (file.create).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { BrowserContext, Locator, Page } from "playwright-core";
import { gotoFigma } from "./browser.ts";
import { safeClick } from "./commands.ts";
import { OPENER_EXCEPTIONS } from "./guards.ts";
import { CliFailure } from "./errors.ts";
import { FIGJAM_SLIDES_NOT_SUPPORTED, fileNameFromTitle, waitEditorReady } from "./figma.ts";
import { fetchFolderName, fileLocation, TEST_FOLDER_NAME } from "./location.ts";
import { needsToken, restMode, restToken } from "./rest.ts";
import type { RestMode } from "./config.ts";
import { config } from "./config.ts";
import { toolHome } from "./paths.ts";
import { BLOCK_ALL_ACCESS_TO_WORK_FILES, DENY_KEYS, OWNER_RELEASED_KEYS, SCRATCH_KEYS } from "./policy.ts";
import { assertNotFailStopped, closePage, failStopped } from "./tabs.ts";
import { parseFigmaUrl } from "./url.ts";

/** Names that file.create may give a file in Drafts (config "draftsFileNames"; default none). */
export const CREATE_NAME_ALLOW: readonly string[] = config().draftsFileNames;
/** Page of the test folder (config "testFolder.url"), or undefined. */
export const TEST_FOLDER_URL: string | undefined = config().testFolder?.url;
/** Names of new files in the test folder (config "testFileNamePattern"), or undefined: none permitted. */
export const TEST_FILE_NAME_RE: RegExp | undefined = config().testFileNamePattern ?? undefined;
export type NewFileType = "design" | "figjam" | "slides";
/** Menu item of "New file" and URL segment per type (folder page menu seen 2026-12-03: Design, FigJam, Slides, ...). */
const NEW_FILE: Record<NewFileType, { menu: string; segment: string }> = {
  design: { menu: "Design", segment: "design" },
  figjam: { menu: "FigJam", segment: "board" },
  slides: { menu: "Slides", segment: "slides" },
};

const HOME_URL = "https://www.figma.com/files/recent";

export async function openDrafts(page: Page, notes: string[]): Promise<void> {
  await gotoFigma(page, HOME_URL, 60_000);
  const drafts = page.getByRole("button", { name: "Drafts", exact: true }).first();
  await drafts.waitFor({ state: "visible", timeout: 30_000 });
  await safeClick(drafts, "Drafts");
  await page.waitForTimeout(3000);
  notes.push('Opened the file browser and clicked "Drafts".');
}

/** Accessible name of a file button in a file list: "<name>, <kind> file". */
/** Any file card of a file list; the same kinds as fileButtonName (also "Published file"). */
export const FILE_CARD_RE = /, (Design|FigJam|Slides|Published|Make|Spec|Site|Buzz) file$/;

export function fileButtonName(name: string): RegExp {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${esc}, (Design|FigJam|Slides|Published|Make|Spec|Site|Buzz) file$`);
}

/** Finds a draft by exact name. Seen 2026-12-03: each file is a button "<name>, Design file" in a group "<name>". */
/** The found file must be of the requested type (a FigJam request returned a design file). */
export function assertFoundType(url: string, type: NewFileType, name: string): void {
  const seg = new URL(url).pathname.split("/")[1] ?? "";
  if (seg !== NEW_FILE[type].segment)
    throw new CliFailure(
      "USAGE",
      `A file named "${name}" exists as a ${seg || "unknown"} file, not ${type}; give another name.`,
      {
        fileKey: parseFigmaUrl(url).fileKey ?? "",
      },
    );
}

/** The config keys that a REST probe may read: scratch, released and work files (not work files while blocked). */
export function restProbeKeys(): string[] {
  return [...new Set([...SCRATCH_KEYS, ...OWNER_RELEASED_KEYS, ...DENY_KEYS])].filter(
    (key) => !BLOCK_ALL_ACCESS_TO_WORK_FILES || !DENY_KEYS.includes(key),
  );
}

/**
 * REST /v1/files/:key/meta answers for a known file of the config (token present, API reachable), else USAGE. The
 * probe key: a scratch key, else a released key, else a work file (a read of its metadata). Without a REST token
 * (restMode "no-token", or "auto" without FIGMA_ACCESS_TOKEN) it returns false: the location is then proved from the
 * page (folderListingProof). Returns true when REST works.
 */
export async function assertRestLocationWorks(
  fetchFolder: (k: string, t: string, signal: AbortSignal) => Promise<string> = fetchFolderName,
  token: string | undefined = restToken("the REST location proof of a new file"),
  probeKeys: readonly string[] = [...SCRATCH_KEYS, ...OWNER_RELEASED_KEYS, ...DENY_KEYS],
): Promise<boolean> {
  if (token === undefined || token === "") return false;
  const keys = [...new Set(probeKeys)].filter((key) => !BLOCK_ALL_ACCESS_TO_WORK_FILES || !DENY_KEYS.includes(key));
  if (keys.length === 0)
    throw new CliFailure(
      "USAGE",
      "file create in restMode token needs the REST location proof, and the config names no permitted file to check it with (scratchKeys, releasedKeys or workFiles).",
    );
  // An inaccessible key must not hide a later readable one. All probes share the same deadline.
  const signal = AbortSignal.timeout(20_000);
  let reason = "";
  for (const probe of keys) {
    if (signal.aborted) break;
    try {
      await fetchFolder(probe, token, signal);
      return true;
    } catch (e) {
      reason = e instanceof Error ? e.message : String(e);
    }
  }
  throw new CliFailure(
    "USAGE",
    `The REST location proof does not work now (${signal.aborted ? "timed out" : reason}); no file is created.`,
  );
}

/**
 * Before a create without REST: the page is the folder page of the configured id and its title names the configured
 * folder (seen 2026-12-05: "<folder name> – Figma"); the move dialog finds the folder by this name. Else USAGE.
 */
export function assertFolderPage(url: string, title: string): void {
  if (!isFolderPage(url, TEST_FOLDER_ID))
    throw new CliFailure("USAGE", "The test folder page did not open (folder id of the config); no file is created.");
  const name = TEST_FOLDER_NAME ?? "";
  // Only the Figma suffix of the title is removed; the rest must be the full folder name (a
  // folder renamed to "<name> - old" passed a prefix check).
  const folder = title.replace(/ [–-] Figma$/, "");
  if (name === "" || folder !== name)
    throw new CliFailure(
      "USAGE",
      `The test folder page is named "${title}", not "${name}" (config testFolder.name); the move to the folder would fail: no file is created.`,
    );
}

/** NOT_SUPPORTED for FigJam and Slides file create, before any page load. */
export function assertCreateTypeSupported(type: NewFileType): void {
  if (type !== "design")
    throw new CliFailure("NOT_SUPPORTED", `file create with editorType ${type}: ${FIGJAM_SLIDES_NOT_SUPPORTED}`);
}

/** USAGE while work files are blocked: a file card opens its file before the key is known. */
export function assertCardOpenAllowed(
  block = BLOCK_ALL_ACCESS_TO_WORK_FILES,
  deny: readonly string[] = DENY_KEYS,
): void {
  if (block && deny.length > 0)
    throw new CliFailure(
      "USAGE",
      "blockWorkFiles is on: a file card of the file browser shows no file key, so a double click could open a blocked work file before its key is known. The card is not opened.",
    );
}

/** True when a page URL is the folder page of this folder id (/files/<team>/folder/<id> or /project/<id>). */
export function isFolderPage(url: string, folderId: string | undefined): boolean {
  if (folderId === undefined) return false;
  try {
    const u = new URL(url);
    return (
      u.origin === "https://www.figma.com" &&
      new RegExp(`^/files/\\d+/(?:folder|project)/${folderId}/?$`).test(u.pathname)
    );
  } catch {
    return false;
  }
}

/**
 * Location proof without REST (no-token mode; live probe 2026-12-05, scripts/probe-folder-cards.ts: the cards of the
 * folder page have no link and no file key in the DOM): opens the folder page of the test folder (its id is in the
 * URL), finds the one card with the exact file name, opens it with a double click and compares the key in the URL with
 * the expected key. Proves the folder id.
 * Returns the location, or unknown with the reason in notes. One navigation (rate guard) plus the open of the card.
 */
export async function folderListingProof(
  page: Page,
  name: string,
  key: string,
  notes: string[],
): Promise<{ kind: "project" | "unknown"; id?: string }> {
  if (TEST_FOLDER_URL === undefined || TEST_FOLDER_ID === undefined) {
    notes.push("Folder proof: no test folder in the config.");
    return { kind: "unknown" };
  }
  if (BLOCK_ALL_ACCESS_TO_WORK_FILES && DENY_KEYS.length > 0) {
    notes.push(
      "Folder proof: not possible while work files are blocked (a card opens its file before its key is known).",
    );
    return { kind: "unknown" };
  }
  await gotoFigma(page, TEST_FOLDER_URL, 60_000);
  if (!isFolderPage(page.url(), TEST_FOLDER_ID)) {
    notes.push(`Folder proof: the folder page did not open (path ${new URL(page.url()).pathname}).`);
    return { kind: "unknown" };
  }
  const hit = await findDraft(page, name, notes);
  if (!hit.found || hit.url === undefined) {
    notes.push(`Folder proof: no card "${name}" in the test folder ${TEST_FOLDER_ID}.`);
    return { kind: "unknown" };
  }
  const opened = parseFigmaUrl(hit.url).fileKey;
  if (opened !== key) {
    notes.push(`Folder proof: the card "${name}" opens file ${opened ?? "?"}, not ${key}.`);
    return { kind: "unknown" };
  }
  notes.push(`Folder proof: the test folder page ${TEST_FOLDER_ID} has one card "${name}" and it opens file ${key}.`);
  return { kind: "project", id: TEST_FOLDER_ID };
}

export async function findDraft(
  page: Page,
  name: string,
  notes: string[],
  kind: "Design" | "FigJam" | "Slides" = "Design",
): Promise<{ found: boolean; url?: string }> {
  // Wait until the file list is loaded: a file button or the empty-folder heading (a 5 s fixed wait was too short
  // on the test folder 2026-12-03 and file create made a second file).
  // The same card kinds as fileButtonName, also "Published file".
  const anyFile = page.getByRole("button", { name: FILE_CARD_RE });
  const empty = page.getByRole("heading", { name: "This folder is empty" });
  const tList = Date.now();
  while (Date.now() - tList < 20_000 && (await anyFile.count()) === 0 && (await empty.count()) === 0)
    await page.waitForTimeout(250);
  if ((await anyFile.count()) === 0 && (await empty.count()) === 0)
    throw new CliFailure("UI_CHANGED", "The file list did not load within 20 s; no file is created.");
  // Any kind suffix: a published library shows "<name>, Published file" (seen 2026-12-03; searching only
  // "<name>, Design file" missed it and file create made a second file).
  void kind;
  const fs1 = page.getByRole("button", { name: fileButtonName(name) });
  const n = await fs1.count();
  notes.push(`${n} file button(s) named "${name}, <kind> file".`);
  if (n === 0) return { found: false };
  if (n > 1) throw new CliFailure("USAGE", `Drafts has ${n} files named "${name}"; resolve by hand.`);
  // A card shows no file key (live probe 2026-12-05, scripts/probe-folder-cards.ts): the double click would open the
  // file before its key is known, and with blockWorkFiles that open can be a read of a blocked work file. Refuse before the click.
  assertCardOpenAllowed();
  // Opening the file is read only: a double click opens it in the same tab.
  await fs1.first().dblclick();
  const t0 = Date.now();
  while (Date.now() - t0 < 30_000 && parseFigmaUrl(page.url()).fileKey === undefined) await page.waitForTimeout(250);
  const key = parseFigmaUrl(page.url()).fileKey;
  if (key === undefined) throw new CliFailure("UI_CHANGED", "The draft did not open.");
  return { found: true, url: page.url().split("?")[0] ?? `https://www.figma.com/design/${key}/` };
}

export interface CreateResult {
  created: boolean;
  fileKey: string;
  fileName: string;
  url: string;
  fragile: boolean;
  notes: string[];
}

/**
 * The tab of a just-created file: this tab or a tab that appeared after the click, with a file key in its URL.
 * Tabs that existed before (other files of the daemon, maybe work files) are never picked.
 */
export function pickNewFileTab<T extends { url(): string }>(page: T, popup: T | undefined): T | undefined {
  return [page, popup].find((p): p is T => p !== undefined && parseFigmaUrl(p.url()).fileKey !== undefined);
}

/** Project id of the user's Drafts (config "draftsProjectId"; the sidebar link "Drafts"), or undefined. */
export const DRAFTS_PROJECT_ID: string | undefined = config().draftsProjectId ?? undefined;

/** Before a rename (fresh or resumed): the file is "Untitled" or already the target name, in Drafts or the test folder. */
export function assertRenameTarget(current: string, target: string, loc: { kind: string; id?: string }): void {
  if (current !== "Untitled" && current !== target) {
    throw new CliFailure(
      "UI_CHANGED",
      `The file to rename is "${current}", not "Untitled" or "${target}": not renamed.`,
    );
  }
  const ok =
    loc.kind === "drafts" ||
    (loc.kind === "project" && loc.id !== undefined && (loc.id === DRAFTS_PROJECT_ID || loc.id === TEST_FOLDER_ID));
  if (!ok)
    throw new CliFailure(
      "UI_CHANGED",
      `The file to rename is not in Drafts or the test folder (${loc.kind} ${loc.id ?? ""}): not renamed.`,
    );
}

/** Project id of the test folder (config "testFolder.id"), or undefined. */
export const TEST_FOLDER_ID: string | undefined = config().testFolder?.id;

async function moveToTestFolder(editor: Page, notes: string[]): Promise<void> {
  await safeClick(editor.getByRole("button", { name: "Edit file menu", exact: true }).first(), "Edit file menu");
  await safeClick(
    editor.getByRole("menuitem", { name: "Move file…", exact: true }).first(),
    "Move file…",
    OPENER_EXCEPTIONS,
  );
  const dialog = editor.getByRole("dialog").filter({ hasText: "Move file" }).last();
  await dialog.waitFor({ state: "visible", timeout: 15_000 });
  const dest = dialog.getByRole("button", { name: TEST_FOLDER_NAME ?? "", exact: true });
  // The list of places loads after the dialog opens.
  await dest
    .first()
    .waitFor({ state: "visible", timeout: 15_000 })
    .catch(() => undefined);
  if ((await dest.count()) !== 1)
    throw new CliFailure("UI_CHANGED", `Move dialog: ${await dest.count()} buttons "${TEST_FOLDER_NAME}".`);
  await safeClick(dest, TEST_FOLDER_NAME ?? "");
  const move = dialog.getByRole("button", { name: "Move", exact: true });
  await move.waitFor({ state: "visible", timeout: 10_000 });
  // "Move" confirms the move of this new test file into the owner's test folder (exact name, file.create only).
  await safeClick(move, "Move", ["Move"]);
  await editor.waitForTimeout(3000);
  notes.push(`Moved the file: "Move file…" > "${TEST_FOLDER_NAME}" > "Move".`);
}

/**
 * Recovery record of an interrupted create. The path has a hash of the exact name (two
 * names with the same slug shared one record); the record also keeps the exact name and the editor type.
 */
export function pendingFile(name: string): string {
  const h = crypto.createHash("sha256").update(name).digest("hex").slice(0, 16);
  return path.join(toolHome(), `create-pending-${name.replace(/[^a-z0-9]+/gi, "-")}-${h}.json`);
}

/** Reads a recovery record; a record of another name or editor type is ignored. Pure apart from the read. */
export function readPending(name: string, type: string): { fileKey: string } | undefined {
  try {
    const r = JSON.parse(fs.readFileSync(pendingFile(name), "utf8")) as {
      fileKey?: unknown;
      name?: unknown;
      type?: unknown;
    };
    if (typeof r.fileKey !== "string" || r.name !== name || r.type !== type) return undefined;
    return { fileKey: r.fileKey };
  } catch {
    return undefined;
  }
}

/** File name from the tab title (the file name control can be collapsed in FigJam). */
async function currentFileName(editor: Page): Promise<string> {
  return fileNameFromTitle(await editor.title()) ?? "";
}

/**
 * Types the file name and Enter. No typing after a fail-stop (the
 * rule of clicks and write scripts also for the name entry).
 */
export async function typeFileName(box: Pick<Locator, "fill" | "press">, name: string): Promise<void> {
  assertNotFailStopped();
  await box.fill(name);
  assertNotFailStopped();
  await box.press("Enter");
}

/** Renames the file open in this page through its file name control. Returns the name after the rename. */
export async function renameOpenFile(editor: Page, name: string, notes: string[]): Promise<string> {
  await waitEditorReady(editor, 120_000);
  // FigJam (seen 2026-12-03): the panel is collapsed; "Expand panel for file named <name>" shows the file name control.
  const expand = editor.getByRole("button", { name: /^Expand panel for file named / }).first();
  if ((await editor.getByRole("button", { name: /, file name$/ }).count()) === 0 && (await expand.count()) > 0) {
    const label = (await expand.getAttribute("aria-label")) ?? "Expand panel";
    await safeClick(expand, label);
    await editor.waitForTimeout(1000);
    notes.push(`Clicked "${label}".`);
  }
  const title = editor.getByRole("button", { name: /, file name$/ }).first();
  const current = ((await title.getAttribute("aria-label")) ?? "").replace(/, file name$/, "");
  notes.push(`Editor ready; file name "${current}".`);
  if (current === name) return current;
  await safeClick(title, `${current}, file name`);
  // Seen 2026-12-03: the click shows textbox "File name".
  const box = editor.getByRole("textbox", { name: "File name", exact: true }).first();
  await box.waitFor({ state: "visible", timeout: 10_000 });
  await typeFileName(box, name);
  await editor.waitForTimeout(2000);
  const after = (
    (await editor
      .getByRole("button", { name: /, file name$/ })
      .first()
      .getAttribute("aria-label")) ?? ""
  ).replace(/, file name$/, "");
  notes.push(`Renamed: file name is now "${after}".`);
  return after;
}

/**
 * Before any click of file create: in restMode "token" the location checks after the click have no page fallback
 * (src/location.ts fileLocation), so an expired or limited token would leave an "Untitled" file. Prove that
 * REST /meta answers first (assertRestLocationWorks: a permitted file of the config). Modes "auto" and "no-token" fall
 * back to the editor sidebar: no probe.
 */
export async function assertCreateRestReady(
  mode: RestMode = restMode(),
  token: () => string | undefined = () => restToken("file create (location checks)", process.env, mode),
  probe: (token: string | undefined) => Promise<boolean> = (t) => assertRestLocationWorks(fetchFolderName, t),
  probeKeys: readonly string[] = restProbeKeys(),
): Promise<void> {
  if (mode !== "token") return;
  const t = token();
  if (t === undefined || t === "")
    throw needsToken("file create (location checks)", 'restMode is "token" and FIGMA_ACCESS_TOKEN is not set');
  // No permitted file key in the config (a first setup): there is no file to probe.
  if (probeKeys.length === 0) return;
  await probe(t);
}

/**
 * Creates one design file in Drafts with the name, or returns the existing one. Interface steps, no Plugin API.
 * The key of a new file is saved in <tool home>/scratch-pending.json before the rename, so a failed rename is
 * repaired on the next call (no second file).
 */
/**
 * Closes the creation tab of a new file (a popup) when it is not the command page. A tab that does not close stops the
 * daemon; then file create stops with BUSY (it went on to open, rename and
 * remove the pending record while the daemon stopped). The file key is in the details; the pending record stays.
 */
export async function closeCreationTab(editor: Page, page: Page, key: string): Promise<void> {
  if (editor === page || (await closePage(editor, "the creation tab of a new file"))) return;
  throw new CliFailure(
    "BUSY",
    `The creation tab of the new file ${key} did not close; the daemon stops. The file ${key} exists and its pending record stays: a retry with the same name continues it.`,
    { fileKey: key, failStop: failStopped() ?? "" },
  );
}

export async function createDraft(
  context: BrowserContext,
  name: string,
  type: NewFileType = "design",
): Promise<CreateResult> {
  const inFolder = TEST_FILE_NAME_RE?.test(name) === true;
  if (!CREATE_NAME_ALLOW.includes(name) && !inFolder)
    throw new CliFailure(
      "DENIED_FILE",
      `file create permits only the config names: ${CREATE_NAME_ALLOW.join(", ") || "none"} (Drafts)${TEST_FILE_NAME_RE !== undefined ? ` or names that match ${TEST_FILE_NAME_RE.source} (test folder)` : ""}.`,
    );
  if (NEW_FILE[type] === undefined) throw new CliFailure("USAGE", "editorType must be design, figjam or slides.");
  // FigJam and Slides: not supported, before any page load and click.
  assertCreateTypeSupported(type);
  // restMode "token": no token gives NEEDS_TOKEN, a REST error gives USAGE, before any page load or click (the location
  // checks after the click would fail and leave an "Untitled" file).
  await assertCreateRestReady();
  // file create looks for an existing card first (findDraft): refuse before any page load and any click while work
  // files are blocked.
  assertCardOpenAllowed();
  const notes: string[] = [];
  const page = await context.newPage();
  try {
    const pending = readPending(name, type);
    let key: string;
    let created: boolean;
    let editor: Page = page;
    if (pending !== undefined) {
      key = pending.fileKey;
      created = true;
      notes.push(`Pending file ${key} from an earlier call: rename it (no new file).`);
      await gotoFigma(page, `https://www.figma.com/${NEW_FILE[type].segment}/${key}/`, 60_000);
    } else {
      if (inFolder) {
        await gotoFigma(page, TEST_FOLDER_URL ?? "", 60_000);
        await page.waitForTimeout(5000);
        // The folder id in the URL and its name in the title before any search or click (a
        // renamed folder or a redirect to another folder made a file in Drafts or returned a file of another folder).
        assertFolderPage(page.url(), await page.title());
        notes.push(`Opened the test folder ${TEST_FOLDER_ID ?? ""}.`);
      } else {
        await openDrafts(page, notes);
      }
      const hit = await findDraft(page, name, notes, "Design");
      if (hit.found && hit.url !== undefined) {
        assertFoundType(hit.url, type, name);
        return {
          created: false,
          fileKey: parseFigmaUrl(hit.url).fileKey ?? "",
          fileName: name,
          url: hit.url,
          fragile: true,
          notes,
        };
      }
      // only this page or its own popup can hold the new file (never another daemon tab).
      const popupP = page.waitForEvent("popup", { timeout: 15_000 }).catch(() => undefined);
      if (inFolder) {
        // Seen 2026-12-03 on the folder page: button "New file" opens a menu (Design, FigJam, ...).
        await safeClick(page.getByRole("button", { name: "New file", exact: true }).first(), "New file");
        await safeClick(
          page.getByRole("menuitem", { name: NEW_FILE[type].menu, exact: true }).first(),
          NEW_FILE[type].menu,
        );
        notes.push(`Clicked "New file" > "${NEW_FILE[type].menu}".`);
      } else {
        const btn = page.getByRole("button", { name: "New Design file", exact: true }).first();
        if ((await btn.count()) === 0) throw new CliFailure("UI_CHANGED", 'No button "New Design file".');
        await safeClick(btn, "New Design file");
        notes.push('Clicked "New Design file".');
      }
      const t0 = Date.now();
      let popup: Page | undefined;
      void popupP.then((p) => (popup = p));
      const keyed = () => pickNewFileTab(page, popup);
      while (Date.now() - t0 < 60_000 && keyed() === undefined) await page.waitForTimeout(250);
      editor = keyed() ?? page;
      const k = parseFigmaUrl(editor.url()).fileKey;
      if (k === undefined) throw new CliFailure("UI_CHANGED", "The new file did not open.");
      key = k;
      created = true;
      fs.mkdirSync(toolHome(), { recursive: true });
      fs.writeFileSync(pendingFile(name), JSON.stringify({ fileKey: key, name, type }), { mode: 0o600 });
      notes.push(`New file key ${key}.`);
      // Seen 2026-12-03 twice: the file name control was not found in the tab of the creation; the same steps on a
      // fresh navigation to the file URL worked. Open the file by URL in this tab.
      await closeCreationTab(editor, page, key);
      editor = page;
      await gotoFigma(page, `https://www.figma.com/${NEW_FILE[type].segment}/${key}/`, 60_000);
    }
    await waitEditorReady(editor, 120_000);
    const currentName = await currentFileName(editor);
    const before = await fileLocation(editor, key);
    assertRenameTarget(currentName, name, before);
    const after = await renameOpenFile(editor, name, notes);
    if (after !== name)
      throw new CliFailure("UI_CHANGED", `The rename did not apply (name is "${after}"). File key ${key}.`, {
        fileKey: key,
      });
    if (inFolder) {
      // Seen 2026-12-03: "New file" > "Design" puts the file in Drafts (sidebar link "Drafts").
      // Move it: "Edit file menu" > "Move file…" > folder button > "Move". Only for TEST_FILE_NAME_RE names.
      let loc0 = await fileLocation(editor, key);
      if (loc0.kind !== "project" || loc0.id !== TEST_FOLDER_ID) {
        await moveToTestFolder(editor, notes);
        // The REST answer can lag behind the move: read it again for up to 10 s.
        for (let i = 0; i < 5; i++) {
          loc0 = await fileLocation(editor, key);
          if (loc0.kind === "project" && loc0.id === TEST_FOLDER_ID) break;
          await editor.waitForTimeout(2000);
        }
      }
      const loc = loc0;
      notes.push(`Location from the sidebar: ${loc.kind}${loc.id !== undefined ? ` ${loc.id}` : ""}.`);
      if (loc.kind !== "project" || loc.id !== TEST_FOLDER_ID) {
        throw new CliFailure(
          "UI_CHANGED",
          `The new file ${key} is not proven to be in the test folder (sidebar: ${loc.kind}).`,
          { fileKey: key },
        );
      }
    } else {
      fs.writeFileSync(
        path.join(toolHome(), "scratch.json"),
        JSON.stringify({ fileKey: key, name, createdAt: new Date().toISOString() }),
        { mode: 0o600 },
      );
    }
    // The recovery record stays when the daemon stops now: the rename may not be checked.
    assertNotFailStopped();
    fs.rmSync(pendingFile(name), { force: true });
    return {
      created,
      fileKey: key,
      fileName: name,
      url: `https://www.figma.com/${NEW_FILE[type].segment}/${key}/`,
      fragile: true,
      notes,
    };
  } finally {
    // Close only this tab and tabs that this call opened.
    await closePage(page, "the tab of file create");
  }
}
