// Figma page logic: login detection, editor-ready wait, file facts. Pure parts take plain values so tests need no browser.
import { CliFailure } from "./errors.ts";
import { parseFigmaUrl, stripQuery, type EditorType } from "./url.ts";

export interface FileInfo {
  fileKey: string;
  branchKey?: string;
  isBranch: boolean;
  fileName: string;
  editorType: EditorType;
  loadMs: number;
  finalUrl: string;
}

const LOGIN_PATH_RE = /^\/(login|signup|email|reset_password|sso|oauth|verify)(\/|$)/;
const APP_PATH_RE = /^\/(files|design|file|board|slides|proto|make|site)(\/|$)/;

export function isLoginPath(p: string): boolean {
  return LOGIN_PATH_RE.test(p);
}

/** True when a figma.com URL shows the app after a login (file browser or an editor). */
export function isLoggedInUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && u.hostname === "www.figma.com" && APP_PATH_RE.test(u.pathname);
  } catch {
    return false;
  }
}

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/** Polls the URLs of all open pages until one is logged in. Returns the wait in ms; throws LOGIN_TIMEOUT. */
export async function waitForLogin(
  pageUrls: () => string[],
  timeoutMs: number,
  clock: Clock = realClock,
  pollMs = 1000,
): Promise<number> {
  const t0 = clock.now();
  for (;;) {
    if (pageUrls().some(isLoggedInUrl)) return clock.now() - t0;
    if (clock.now() - t0 >= timeoutMs) {
      throw new CliFailure("LOGIN_TIMEOUT", `No login within ${Math.round(timeoutMs / 1000)} s.`);
    }
    await clock.sleep(pollMs);
  }
}

/** Title "Name – Figma" or "⌥ Branch" -> the name. Undefined if the title is not the title of an open file. */
export function fileNameFromTitle(title: string): string | undefined {
  const t = title.trim();
  // Suffixes: "Figma" (design), "FigJam", "Figma Slides" (seen 2026-12-03); other Figma editors by name.
  const m = /^(.*\S)\s+[–-]\s+(?:Figma(?: Slides| Make| Sites| Buzz)?|FigJam)$/.exec(t);
  const name = m?.[1] ?? (t.startsWith("⌥") ? t : undefined);
  // A branch tab: "⌥ <branch name>" (with or without the suffix).
  const branch = name !== undefined ? /^⌥\s*(.*\S)$/.exec(name) : null;
  return branch?.[1] ?? name;
}

export interface PageProbe {
  url: string;
  title: string;
  canvas: boolean;
  /** An e-mail login form on the page (Figma shows it on a file URL without a session). */
  loginWall?: boolean;
  /** The file UI is loaded: rows in the page list of the left sidebar (not the loading skeleton). */
  uiLoaded?: boolean;
  /** The Plugin API of the page is ready: figma.root has children and figma.fileKey is set. */
  apiReady?: boolean;
}

/** Decision for one probe of the editor page: ready, wait, or a typed failure. */
export function judgeProbe(p: PageProbe): "ready" | "wait" | CliFailure {
  let u: URL;
  try {
    u = new URL(p.url);
  } catch {
    return "wait";
  }
  if (u.protocol === "about:") return "wait";
  if (u.hostname !== "www.figma.com") {
    return new CliFailure("NAVIGATION_FAILED", `The page left www.figma.com (host ${u.hostname}).`);
  }
  if (/^ERROR: The request could not be satisfied/.test(p.title)) {
    return new CliFailure("NAVIGATION_FAILED", `Figma CDN blocked the request (title "${p.title}").`, {
      title: p.title,
    });
  }
  if (isLoginPath(u.pathname) || (p.loginWall === true && !p.canvas)) {
    return new CliFailure("NOT_LOGGED_IN", "Figma shows the login page. Run: figma-headless-cli auth login");
  }
  if (p.canvas && (p.uiLoaded === true || p.apiReady === true) && fileNameFromTitle(p.title) !== undefined)
    return "ready";
  return "wait";
}

/** The message of NOT_SUPPORTED for FigJam and Slides. */
export const FIGJAM_SLIDES_NOT_SUPPORTED =
  "figma-headless-cli does not support FigJam and Slides files: it covers Figma Design files only.";

/** NOT_SUPPORTED for a FigJam (/board/) or Slides (/slides/) URL: before an open and on the final URL after a redirect. */
export function assertSupportedEditor(url: string): void {
  const t = parseFigmaUrl(url).editorType;
  if (t === "board" || t === "slides")
    throw new CliFailure("NOT_SUPPORTED", `${t} file: ${FIGJAM_SLIDES_NOT_SUPPORTED}`);
}

export function buildFileInfo(finalUrl: string, title: string, loadMs: number): FileInfo {
  assertSupportedEditor(finalUrl);
  const info = parseFigmaUrl(finalUrl);
  if (info.fileKey === undefined) throw new CliFailure("NAVIGATION_FAILED", "The final URL does not name a file.");
  const out: FileInfo = {
    fileKey: info.fileKey,
    isBranch: info.branchKey !== undefined,
    fileName: fileNameFromTitle(title) ?? "",
    editorType: info.editorType,
    loadMs,
    finalUrl: stripQuery(finalUrl),
  };
  if (info.branchKey !== undefined) out.branchKey = info.branchKey;
  return out;
}

/** The parts of a Playwright Page that waitEditorReady uses. */
export interface ProbePage {
  url(): string;
  evaluate<R>(fn: () => R): Promise<R>;
}

/** Rejects when p does not settle within ms (real time). */
function withinMs<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<never>((_r, reject) => {
    timer = setTimeout(() => reject(new Error(`probe evaluate: no answer within ${ms} ms`)), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

/** Waits until the editor is ready: canvas present and the title is "<file> – Figma". */
export async function waitEditorReady(
  page: ProbePage,
  timeoutMs: number,
  clock: Clock = realClock,
): Promise<PageProbe> {
  const t0 = clock.now();
  let last: PageProbe = { url: page.url(), title: "", canvas: false };
  for (;;) {
    try {
      // A time limit inside the open deadline: a busy renderer can hold an evaluate without end.
      const left = Math.max(1, timeoutMs - (clock.now() - t0));
      const dom = await withinMs(
        page.evaluate(() => ({
          title: document.title,
          canvas: Array.from(document.querySelectorAll("canvas")).some((c) => c.width > 0 && c.height > 0),
          loginWall: document.querySelector('input[type="email"], input[name="email"]') !== null,
          uiLoaded: document.querySelector('[aria-label="Left sidebar"] [role="row"]') !== null,
          apiReady: (() => {
            try {
              const f = (globalThis as unknown as { figma?: { fileKey?: string; root?: { children?: unknown[] } } })
                .figma;
              return typeof f?.fileKey === "string" && (f.root?.children?.length ?? 0) > 0;
            } catch {
              return false;
            }
          })(),
        })),
        left,
      );
      last = { url: page.url(), ...dom };
    } catch {
      // The page navigates (redirect): probe again.
      last = { ...last, url: page.url() };
    }
    const verdict = judgeProbe(last);
    if (verdict === "ready") return last;
    if (verdict instanceof CliFailure) throw verdict;
    if (clock.now() - t0 >= timeoutMs) {
      throw new CliFailure("EDITOR_TIMEOUT", `The editor was not ready within ${Math.round(timeoutMs / 1000)} s.`, {
        title: last.title,
        path: new URL(last.url).pathname,
        canvas: last.canvas,
      });
    }
    await clock.sleep(250);
  }
}
