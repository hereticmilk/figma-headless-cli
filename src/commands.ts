// Page-level helpers: login, auth status, screenshots, guarded clicks, the branch review screen.
import fs from "node:fs";
import path from "node:path";
import type { Locator, Page } from "playwright-core";
import { gotoFigma, type Session } from "./browser.ts";
import { CliFailure } from "./errors.ts";
import { assertPollTime } from "./deadline.ts";
import { isLoggedInUrl, isLoginPath, waitForLogin } from "./figma.ts";
import { REVIEW_OPENER_EXCEPTIONS, assertClickAllowed } from "./guards.ts";
import { yamlValue } from "./history.ts";
import { shotsDir } from "./paths.ts";
import { assertNotFailStopped, withTimeout } from "./tabs.ts";

export const LOGIN_URL = "https://www.figma.com/login";
export const STATUS_URL = "https://www.figma.com/files/recent";

/** URLs of the open pages of the login window. Throws LOGIN_TIMEOUT when the owner closed all pages. */
export function loginWindowUrls(ctx: { pages(): { url(): string }[] }): () => string[] {
  return () => {
    const pages = ctx.pages();
    if (pages.length === 0) throw new CliFailure("LOGIN_TIMEOUT", "The login window was closed before the login.");
    return pages.map((p) => p.url());
  };
}

export async function authLogin(s: Session, timeoutSec: number): Promise<{ loggedIn: true; waitedMs: number }> {
  await gotoFigma(s.page, LOGIN_URL, 60_000);
  const waitedMs = await waitForLogin(loginWindowUrls(s.context), timeoutSec * 1000);
  return { loggedIn: true, waitedMs };
}

export async function authStatusPage(page: Page): Promise<{ loggedIn: boolean; finalPath: string }> {
  await gotoFigma(page, STATUS_URL, 60_000);
  // Figma redirects with scripts; wait until the URL settles on the app or the login page.
  const t0 = Date.now();
  while (Date.now() - t0 < 30_000) {
    const u = new URL(page.url());
    if (isLoginPath(u.pathname) || isLoggedInUrl(page.url())) break;
    await page.waitForTimeout(250);
  }
  await page.waitForTimeout(1500);
  const u = new URL(page.url());
  return { loggedIn: isLoggedInUrl(page.url()) && !isLoginPath(u.pathname), finalPath: u.pathname };
}

/** Output PNG path: only *.png. Default: <tool home>/shots/<key>-<time>.png. */
export function resolveShotPath(out: string | undefined, key: string): string {
  if (out === undefined) {
    return path.join(shotsDir(), `${key}-${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
  }
  if (!out.toLowerCase().endsWith(".png")) throw new CliFailure("USAGE", "--out must end with .png");
  const p = path.resolve(out);
  // Never replace an existing file (a reference PNG was overwritten). The write uses flag "wx".
  if (fs.existsSync(p))
    throw new CliFailure("USAGE", `--out ${p} exists; give a new path (figma-headless-cli does not overwrite).`);
  return p;
}

export async function shoot(
  page: Page,
  file: string,
): Promise<{ path: string; bytes: number; widthPx: number; heightPx: number }> {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const buf = await page.screenshot({ path: file, fullPage: false });
  const vp = page.viewportSize();
  return { path: file, bytes: buf.length, widthPx: vp?.width ?? 0, heightPx: vp?.height ?? 0 };
}

/** Clicks a control only if its accessible name has no forbidden word. The name is read again from the element. */
export async function safeClick(
  loc: Locator,
  expectedName: string,
  exceptions: readonly string[] = [],
  remaining?: () => number,
): Promise<void> {
  assertClickAllowed(expectedName, exceptions);
  const timeout = remaining?.();
  const name = loc.evaluate((el) => (el.getAttribute("aria-label") ?? el.textContent ?? "").trim(), undefined, {
    timeout,
  });
  const actual = await (timeout === undefined ? name : withTimeout(name, timeout, `name of "${expectedName}"`));
  assertClickAllowed(actual, exceptions);
  // Inside a gate poll: no click after its deadline. By default, a click that starts keeps its 5 s timeout.
  assertPollTime(`the click "${expectedName}"`);
  assertNotFailStopped();
  await loc.click({ timeout: Math.min(5_000, remaining?.() ?? Infinity) });
}

export interface ChangeItem {
  name: string;
  kind?: string;
  change?: string;
}

/** Text on the review screen that asks to update the branch from main first (report and stop). */
export const UPDATE_PROMPT_RE =
  /update (the )?branch|update from main|changes (were made|in) (the )?main|bring in changes from main/i;

const BADGE_RE = /^(Added|Edited|Removed|Updated|Moved|Renamed|New)$/;
const HEADER_RE = /^(❖ .+|Library changes)$/;
const END_RE = /^(Conflicts with .*|You are able to merge .*|Merge branch|Request review)$/;

/**
 * Parses the ARIA snapshot of the "Branch review" dialog. Shape seen 2026-12-03 (scratch branch): a group is a button
 * with [expanded]; an item is a button with child "text:" lines, the badge (Added, Edited, ...) first or last. The rest
 * of the texts is the name. items is [] when the snapshot has no such item buttons (seen on the kit review: cards
 * without a role); the caller then parses the text. A card whose badge and name can not be told apart (for example
 * the two texts "Added" and "Removed") is not guessed: it counts in unreadable.
 */
export function parseReviewAria(snapshot: string): { items: ChangeItem[]; unreadable: number } {
  const items: ChangeItem[] = [];
  let unreadable = 0;
  let group: string | undefined;
  let cur: { texts: string[] } | undefined;
  const flush = () => {
    if (cur === undefined) return;
    const tx = cur.texts;
    cur = undefined;
    const n = tx.length;
    if (!tx.some((t) => BADGE_RE.test(t))) return; // not a change card
    const first = n > 0 && BADGE_RE.test(tx[0] ?? "");
    const last = n > 1 && BADGE_RE.test(tx[n - 1] ?? "");
    let badge: string | undefined;
    let rest: string[] = [];
    if (first && last) {
      // Two badge texts: a name equal to its badge is the only readable case.
      if (n === 2 && tx[0] === tx[1]) [badge, rest] = [tx[0], [tx[1] ?? ""]];
    } else if (first) [badge, rest] = [tx[0], tx.slice(1)];
    else if (last) [badge, rest] = [tx[n - 1], tx.slice(0, -1)];
    const name = rest.join(" ").trim();
    if (badge === undefined || name === "") {
      unreadable++;
      return;
    }
    items.push({ name, ...(group !== undefined ? { kind: group } : {}), change: badge });
  };
  for (const raw of snapshot.split("\n")) {
    const indent = raw.length - raw.trimStart().length;
    const line = raw
      .trim()
      .replace(/^- /, "")
      .replace(/^'(.*)'$/, "$1");
    if (indent <= 2) {
      flush();
      const g = /^button "(.*)" \[expanded\]$/.exec(line);
      if (g?.[1] !== undefined) group = g[1];
      else if (/^button ".*":$/.test(line)) cur = { texts: [] };
      continue;
    }
    const t = /^text: (.*)$/.exec(line);
    if (cur !== undefined && t?.[1] !== undefined) cur.texts.push(yamlValue(t[1].trim()));
  }
  flush();
  return { items, unreadable };
}

/**
 * The change list of the review: the ARIA cards when ARIA has change cards (also only unreadable ones), else the text
 * parse (a card that ARIA could not split was replaced by a wrong text parse). At most 500
 * items are kept; the cut cards count as not read (a cut list gave a code).
 */
export function reviewItems(
  aria: { items: ChangeItem[]; unreadable: number },
  text: { items: ChangeItem[]; unreadable: number },
): { items: ChangeItem[]; unreadable: number; cut: number; source: "aria" | "text" } {
  const src = aria.items.length > 0 || aria.unreadable > 0 ? aria : text;
  const cut = Math.max(0, src.items.length - 500);
  // Completeness: the text parse counts its cards and the cards it could
  // not read; more than ARIA saw means that ARIA missed some. Fewer does not count against ARIA (the text parse can stop
  // early). No count from the summary line: a branch or layer name can look like it.
  const seen = src.items.length + src.unreadable;
  const differ = Math.max(0, text.items.length + text.unreadable - seen);
  return {
    items: src.items.slice(0, 500),
    unreadable: src.unreadable + cut + differ,
    cut,
    source: src === aria ? "aria" : "text",
  };
}

export interface ReviewText {
  items: ChangeItem[];
  /** Cards without a readable name: the list is not complete when this is more than 0. */
  unreadable: number;
  summary?: string;
  banner?: string;
}

/**
 * Parses the innerText of the "Branch review" dialog (fallback: the cards have no ARIA role). Shape seen 2026-12-03:
 * group header ("❖ <component set>" or "Library changes"), then per card: badge line, name line(s), "Affects N item".
 * Lines before the first badge (reviewers, people) are not read, except the summary and the banner.
 */
export function parseReviewText(text: string): ReviewText {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const out: ReviewText = { items: [], unreadable: 0 };
  const summary = lines.find((l) => /· \d+ changes?$/.test(l));
  if (summary !== undefined) out.summary = summary;
  const banner = lines.find((l) => /^This branch .*\.$/.test(l));
  if (banner !== undefined) out.banner = banner;
  const first = lines.findIndex((l) => BADGE_RE.test(l));
  if (first < 0) return out;
  let group = first > 0 && HEADER_RE.test(lines[first - 1] ?? "") ? lines[first - 1] : undefined;
  let cur: ChangeItem | undefined;
  const rest = lines.slice(first);
  for (const [k, l] of rest.entries()) {
    // The line right after a badge is the name of that card when the end of the list still comes later, also when it
    // reads like a button of the dialog (a layer named "Request
    // review" ended the list). Else it is the end (a card without a name stays unreadable).
    // Only a button label can be a name here; a footer sentence never is.
    const nameSlot =
      cur !== undefined &&
      cur.name === "" &&
      /^(Merge branch|Request review)$/.test(l) &&
      rest.slice(k + 1).some((x) => END_RE.test(x));
    if (END_RE.test(l) && !nameSlot) break;
    // A card always has a name: a badge word right after the badge is the name.
    if (BADGE_RE.test(l) && cur !== undefined && cur.name === "") {
      cur.name = l;
    } else if (BADGE_RE.test(l)) {
      cur = { name: "", change: l };
      if (group !== undefined) cur.kind = group;
      out.items.push(cur);
    } else if (HEADER_RE.test(l)) {
      group = l;
      cur = undefined;
    } else if (/^Affects \d+ items?$/.test(l)) {
      // Always the counter of a card (as a name it hid a card without a readable name). A card
      // whose layer is named like it stays unreadable: the plan is not possible.
      continue;
    } else if (cur !== undefined) {
      cur.name = cur.name === "" ? l : `${cur.name} ${l}`;
    }
  }
  out.unreadable = out.items.filter((x) => x.name === "").length;
  out.items = out.items
    .filter((x) => x.name !== "")
    .map((x) => ({ name: x.name, ...(x.kind ? { kind: x.kind } : {}), change: x.change }));
  return out;
}

/**
 * Branch review, read-only. Steps: open the branch; click "Edit file menu"; click the one permitted menu item
 * "Review and merge changes…" (exact accessible name); read the screen; screenshot; Escape. No other click.
 */
export interface ReviewScreen {
  opened: boolean;
  listAvailable: boolean;
  items: ChangeItem[];
  /** Change cards that could not be read; a plan with such cards is not possible. */
  unreadable: number;
  summary?: string;
  banner?: string;
  updatePrompt?: string;
  notes: string[];
  text: string;
}

/**
 * Opens the "Branch review" dialog of the branch in this page and reads it. Clicks: "Edit file menu" and the one
 * permitted item "Review and merge changes…". Leaves the dialog open (the caller screenshots and
 * closes it). Evidence (ARIA and text) goes to the git-ignored cache: it can hold names of people.
 */
export async function openBranchReview(page: Page, key: string, timeoutSec: number): Promise<ReviewScreen> {
  const notes: string[] = [];
  const evidenceDir = path.join(path.dirname(shotsDir()), "branch");
  fs.mkdirSync(evidenceDir, { recursive: true });
  const out: ReviewScreen = { opened: false, listAvailable: false, items: [], unreadable: 0, notes, text: "" };
  const menuBtn = page.getByRole("button", { name: "Edit file menu", exact: true }).first();
  if ((await menuBtn.count()) === 0) {
    notes.push('No button "Edit file menu".');
    return out;
  }
  await safeClick(menuBtn, "Edit file menu");
  const openerName = REVIEW_OPENER_EXCEPTIONS[0] ?? "";
  const opener = page.getByRole("menuitem", { name: openerName, exact: true }).first();
  if ((await opener.count()) === 0) {
    const names = await page.getByRole("menuitem").allTextContents();
    notes.push(`No menu item "${openerName}". Menu items: ${JSON.stringify(names.map((n) => n.trim()))}.`);
    await page.keyboard.press("Escape");
    return out;
  }
  await safeClick(opener, openerName, REVIEW_OPENER_EXCEPTIONS);
  notes.push(`Clicked menu item "${openerName}" (exact accessible name).`);
  const dialog = page.getByRole("dialog", { name: "Branch review" }).last();
  const hasDialog = await dialog
    .waitFor({ state: "visible", timeout: 30_000 })
    .then(() => true)
    .catch(() => false);
  if (!hasDialog) notes.push('No dialog "Branch review" within 30 s; the page text is read.');
  out.opened = hasDialog;
  const scope = hasDialog ? dialog : page.locator("body");
  // Seen 2026-12-03: "Checking for changes", then "Generating changed items". Wait while a loading status shows.
  const t0 = Date.now();
  while (
    /Checking for changes|Generating changed items/i.test(await scope.innerText()) &&
    Date.now() - t0 < timeoutSec * 1000
  ) {
    await page.waitForTimeout(1000);
  }
  notes.push(`Waited ${Date.now() - t0} ms for the loading status of the review to end.`);
  await page.waitForTimeout(1500);
  fs.writeFileSync(path.join(evidenceDir, `${key}-review.aria.yml`), await scope.ariaSnapshot());
  // The full text for the parse (the confirm parses the full text too); the cut is
  // only for the evidence file and the answer.
  const full = await scope.innerText();
  const text = full.slice(0, 20000);
  fs.writeFileSync(path.join(evidenceDir, `${key}-review.txt`), text);
  out.text = text;
  // The update prompt is at the top of the review: search the first 20 000 characters, as before (a
  // layer name late in a long change list is not the prompt).
  const prompt = UPDATE_PROMPT_RE.exec(text);
  if (prompt) {
    const at = Math.max(0, prompt.index - 120);
    out.updatePrompt = text.slice(at, prompt.index + 200).replace(/\s+/g, " ");
    notes.push(`The screen asks to update from main first; not accepted. Text: "${out.updatePrompt}".`);
    return out;
  }
  const roleRows = await scope.locator("[role=listitem], [role=treeitem], [role=row], [role=option]").count();
  notes.push(
    `ARIA: ${roleRows} list rows by role in the review screen; the change cards have no role, so the text is parsed (fragile).`,
  );
  const parsed = parseReviewText(full);
  const list = reviewItems(parseReviewAria(await scope.ariaSnapshot()), parsed);
  out.items = list.items;
  out.unreadable = list.unreadable;
  if (list.cut > 0)
    notes.push(`${list.cut} change card(s) over the limit of 500 were not read: the list is not complete.`);
  if (out.unreadable > list.cut)
    notes.push(
      `${out.unreadable - list.cut} change card(s) could not be read (name and badge not told apart): the list is not complete.`,
    );
  notes.push(
    list.source === "aria"
      ? "Items read from ARIA roles and names (item buttons)."
      : "Items read from the dialog text (no item buttons in ARIA).",
  );
  out.listAvailable = out.items.length > 0;
  if (parsed.summary !== undefined) out.summary = parsed.summary;
  if (parsed.banner !== undefined) out.banner = parsed.banner;
  if (parsed.summary !== undefined) notes.push(`Summary: "${parsed.summary}".`);
  if (parsed.banner !== undefined) notes.push(`Banner: "${parsed.banner}" (no button on it was clicked).`);
  notes.push(`Read ${out.items.length} items from the text of ${hasDialog ? "the dialog" : "the page"}.`);
  return out;
}
