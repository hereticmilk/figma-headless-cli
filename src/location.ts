// Where a file lives, from the editor interface (no API gives it): the left sidebar shows a link to the project or
// folder of the file ("/files/<org>/project/<id>" seen 2026-12-03 on the kit), or the text "Drafts" (scratch file).
import type { Page } from "playwright-core";
import { config } from "./config.ts";
import { restMode, restToken } from "./rest.ts";
import { assertNotFailStopped, closePage } from "./tabs.ts";

export interface FileLocation {
  kind: "project" | "drafts" | "unknown";
  id?: string;
}

/** Parses hrefs of the sidebar links and its text. Pure: tested in test/location.test.ts. */
export function locationFrom(hrefs: string[], sidebarText: string): FileLocation {
  for (const h of hrefs) {
    const m = /^https:\/\/www\.figma\.com\/files\/\d+\/(?:project|folder)\/(\d+)(?:[/?#]|$)/.exec(h);
    if (m?.[1] !== undefined) return { kind: "project", id: m[1] };
  }
  if (/(^|\n)Drafts(\n|$)/.test(sidebarText)) return { kind: "drafts" };
  return { kind: "unknown" };
}

export async function readLocation(page: Page): Promise<FileLocation> {
  // FigJam (seen 2026-12-03): no "Left sidebar" region and a collapsed panel; expand it to show the location link.
  const expand = page.getByRole("button", { name: /^Expand panel for file named / }).first();
  if ((await expand.count()) > 0) {
    await expand.click().catch(() => undefined);
    await page.waitForTimeout(800);
  }
  // Only the sidebar of the current file proves its location. A link elsewhere in the page (a document, a comment)
  // is not proof: without the sidebar the answer is unknown, and the caller refuses.
  const side = page.getByRole("region", { name: "Left sidebar" }).first();
  if ((await side.count()) === 0) return { kind: "unknown" };
  const hrefs = await side.getByRole("link").evaluateAll((els) => els.map((e) => (e as HTMLAnchorElement).href));
  return locationFrom(hrefs, await side.innerText().catch(() => ""));
}

/**
 * Location for write and gate checks: a fresh proof each time (a kept location survived a move of
 * the file). If the sidebar is hidden and the location is unknown, reopen the file once with a fresh
 * navigation (default view) and prove again; still unknown -> unknown (the caller refuses).
 */
export async function provenLocation(
  tab: { page: Page },
  reopen: (page: Page) => Promise<void> = async (page) => {
    const { gotoFigma } = await import("./browser.ts");
    const { waitEditorReady } = await import("./figma.ts");
    await gotoFigma(page, page.url(), 60_000);
    await waitEditorReady(page, 120_000);
  },
): Promise<FileLocation> {
  const loc = await readLocation(tab.page);
  if (loc.kind !== "unknown") return loc;
  await reopen(tab.page);
  return readLocation(tab.page);
}

/**
 * Fresh proof: the sidebar of a warm tab can be stale after another person moves
 * the file. Opens the file in a new tab of the same browser context, reads the sidebar, closes that tab. The working
 * tab and its in-page state do not change.
 */
export async function freshLocation(tab: { page: Page }): Promise<FileLocation> {
  const { gotoFigma } = await import("./browser.ts");
  const { waitEditorReady } = await import("./figma.ts");
  const p = await tab.page.context().newPage();
  try {
    await gotoFigma(p, tab.page.url(), 60_000);
    await waitEditorReady(p, 120_000);
    return await readLocation(p);
  } finally {
    // A proof tab that does not close stops the daemon: the proof does not go on to a write.
    if (!(await closePage(p, "a location proof tab"))) assertNotFailStopped();
  }
}

/** Exact name of the test folder of the config (REST /v1/files/:key/meta folder_name), or undefined. */
export const TEST_FOLDER_NAME: string | undefined = config().testFolder?.name;
/** Project id of the test folder of the config, or undefined. */
const TEST_FOLDER_PROJECT: string | undefined = config().testFolder?.id;

/**
 * Folder name of a file through the documented REST API GET /v1/files/:key/meta (token FIGMA_ACCESS_TOKEN). Checked
 * live 2026-12-03: the answer has folder_name ("" for Drafts) and no project id. GET /v1/projects/:id/files gave 403
 * for this token (no project scope).
 */
export async function fetchFolderName(
  fileKey: string,
  token: string,
  signal = AbortSignal.timeout(20_000),
): Promise<string> {
  const r = await fetch(`https://api.figma.com/v1/files/${encodeURIComponent(fileKey)}/meta`, {
    headers: { "X-Figma-Token": token },
    signal,
  });
  if (!r.ok) throw new Error(`REST ${r.status}`);
  const body = (await r.json()) as { file?: { folder_name?: unknown } };
  const name = body.file?.folder_name;
  if (typeof name !== "string") throw new Error("REST answer without folder_name");
  return name;
}

export interface PolicyLocationDeps {
  token: string | undefined;
  /** restMode "token": a REST error refuses (no page fallback). */
  restOnly: boolean;
  projectId: string | undefined;
  folderName: string | undefined;
  fetchFolder: (fileKey: string, token: string) => Promise<string>;
  fresh: (tab: { page: Page }) => Promise<FileLocation>;
  /**
   * No-token fallback when the sidebar gives no location (FigJam, Slides): the folder page proof of src/drafts.ts
   * (folderListingProof) in a new tab, for a main file (one key) with a name.
   */
  listing: (tab: { page: Page }, key: string, name: string) => Promise<FileLocation>;
  now: () => number;
}

/** The folder page proof (src/drafts.ts folderListingProof) in a new tab of the same browser context. */
export async function listingLocation(tab: { page: Page }, key: string, name: string): Promise<FileLocation> {
  const { folderListingProof } = await import("./drafts.ts");
  const p = await tab.page.context().newPage();
  try {
    return await folderListingProof(p, name, key, []);
  } finally {
    // A proof tab that does not close stops the daemon: the proof does not go on to a write.
    if (!(await closePage(p, "a location proof tab"))) assertNotFailStopped();
  }
}

const proofCache = new Map<string, { loc: FileLocation; at: number }>();
export const PROOF_TTL_MS = 10 * 60_000;

/** Test hook: clears the proof cache. */
export function clearProofCache(): void {
  proofCache.clear();
}

/**
 * Location proof for write and gate checks. Source 1: REST /v1/files/:key/meta: folder_name equal to the exact name of the test folder (proof by name: the
 * answer has no project id; a folder with the same name elsewhere would pass). Source 2 (no token or
 * a REST error): a new tab (freshLocation, one navigation under the rate guard). A proof is cached per file key for
 * PROOF_TTL_MS in this daemon session, never across keys.  a move of the
 * file within the cache lifetime is not seen.
 */
export async function policyLocation(
  tab: { page: Page; info?: { fileName?: string } },
  keys: string[],
  deps: Partial<PolicyLocationDeps> = {},
): Promise<FileLocation & { source: "rest" | "tab" | "folder" | "cache" }> {
  const d: PolicyLocationDeps = {
    token: "token" in deps ? deps.token : restToken("the REST location proof"),
    restOnly: restMode() === "token",
    projectId: TEST_FOLDER_PROJECT,
    folderName: TEST_FOLDER_NAME,
    fetchFolder: fetchFolderName,
    fresh: freshLocation,
    listing: listingLocation,
    now: Date.now,
    ...deps,
  };
  const ck = keys.join("|");
  const hit = proofCache.get(ck);
  if (hit !== undefined && d.now() - hit.at < PROOF_TTL_MS) return { ...hit.loc, source: "cache" };
  let loc: FileLocation | undefined;
  let source: "rest" | "tab" | "folder" = "rest";
  if (d.token !== undefined && d.token !== "") {
    try {
      let inFolder = false;
      // No test folder in the config: no REST answer proves a location.
      if (d.folderName !== undefined && d.projectId !== undefined)
        for (const k of keys) if ((await d.fetchFolder(k, d.token)) === d.folderName) inFolder = true;
      loc = inFolder && d.projectId !== undefined ? { kind: "project", id: d.projectId } : { kind: "unknown" };
    } catch {
      loc = undefined;
    }
  }
  // restMode "token": the page is not a source; a REST error gives unknown (the caller refuses).
  if (loc === undefined && d.restOnly) loc = { kind: "unknown" };
  if (loc === undefined) {
    source = "tab";
    loc = await d.fresh(tab);
    const name = tab.info?.fileName;
    const noRest = d.token === undefined || d.token === "";
    if (loc.kind === "unknown" && noRest && keys.length === 1 && keys[0] !== undefined && name) {
      source = "folder";
      loc = await d.listing(tab, keys[0], name);
    }
  }
  // Only a positive proof is cached: a refusal is checked again at the next call.
  if (loc.kind === "project") proofCache.set(ck, { loc, at: d.now() });
  return { ...loc, source };
}

/**
 * Location of a file for file create (rename and move checks): REST /v1/files/:key/meta first (folder_name "" =
 * Drafts, the test folder name = the test folder), else the sidebar (FigJam has no
 * "Left sidebar" region, so the sidebar alone gave unknown and stopped file create after the file was made).
 */
export async function fileLocation(
  page: Page,
  key: string,
  deps: {
    token?: string | undefined;
    restOnly?: boolean;
    fetchFolder?: (k: string, t: string) => Promise<string>;
  } = {},
): Promise<FileLocation> {
  const token = "token" in deps ? deps.token : restToken("the REST location proof");
  const restOnly = deps.restOnly ?? restMode() === "token";
  const fetchFolder = deps.fetchFolder ?? fetchFolderName;
  if (token !== undefined && token !== "") {
    try {
      const name = await fetchFolder(key, token);
      if (name === "") return { kind: "drafts" };
      if (TEST_FOLDER_NAME !== undefined && TEST_FOLDER_PROJECT !== undefined && name === TEST_FOLDER_NAME)
        return { kind: "project", id: TEST_FOLDER_PROJECT };
      return { kind: "unknown" };
    } catch {
      // restMode "token": no page fallback; else fall back to the sidebar
      if (restOnly) return { kind: "unknown" };
    }
  }
  return readLocation(page);
}
