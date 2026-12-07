// Browser session: Playwright persistent context on the profile folder.
// Channel: installed Google Chrome (channel "chrome"); FIGMA_HEADLESS_CLI_CHANNEL=chromium selects the Playwright Chromium.
// Every navigation goes through gotoFigma(), which accepts only https://www.figma.com/ URLs.
import fs from "node:fs";
import path from "node:path";
import { chromium, type BrowserContext, type Page, type Response } from "playwright-core";
import { CliFailure } from "./errors.ts";
import { assertPollTime, pollTimeLeft } from "./deadline.ts";
import { startMemorySampler, type MemorySampler } from "./metrics.ts";
import { CDN_BLOCK_TITLE_RE, globalLimitsFromEnv, limitsFromEnv, NavGuard } from "./navguard.ts";
import type { RunMeta } from "./output.ts";
import { assertTestSandbox, globalGuardFile, toolHome } from "./paths.ts";
import { assertAccessAllowed, assertNotWorkBranch, fetchMainKey, journalDir } from "./policy.ts";
import { figmaHostsOnly, startEgressProxy, type EgressProxy, type HostRule } from "./proxy.ts";
import { navigationUrl, parseFigmaUrl } from "./url.ts";

export interface Session {
  context: BrowserContext;
  /** The browser channel of this session. */
  channel: "chrome" | "chromium";
  page: Page;
  /** Set when a headless run saw a main-frame navigation to a foreign host (the browser is then closed). */
  foreignNavigation(): CliFailure | undefined;
  meta(): Promise<RunMeta>;
  close(): Promise<void>;
}

export interface LaunchOptions {
  profile: string;
  headless: boolean;
  /** For tests: the host rule of headless navigations (default navigationAllowed). */
  allowNavigation?: (url: string) => boolean;
  /** Chrome --host-resolver-rules for a headless run (default DEFAULT_HOST_RULES; tests pass their own). */
  hostRules?: string;
  /** Host rule of the egress proxy of a headless run (default: figma.com and subdomains; tests pass their own). */
  allowHost?: HostRule;
  /** For the DNS-layer test only: false runs a headless browser without the egress proxy. */
  proxy?: boolean;
  /**
   * Sample the memory of the browser tree each 500 ms for meta().peakRssMiB (auth login only). The daemon does not
   * sample: its sampler ran for the whole daemon life and nobody read it.
   */
  sampleMemory?: boolean;
  /** For tests: launch a different browser function. */
  launcher?: typeof chromium.launchPersistentContext;
}

/**
 * Network-layer block: in a headless run every host except figma.com and its subdomains resolves to
 * NOTFOUND inside Chrome, so no request (also a redirect, a sub-frame or a sub-resource) reaches another host.
 * Third-party hosts seen in a real run 2026-12-03 and blocked by this rule: events.launchdarkly.com,
 * app.launchdarkly.com, clientstream.launchdarkly.com, browser-intake-datadoghq.com, prodregistryv2.org.
 * Limit: an IP literal is not resolved by DNS (the route and the request listener still stop main-frame navigations).
 * auth login (window) does not use the rule: the owner may log in through an SSO provider.
 */
export const DEFAULT_HOST_RULES = "MAP * ~NOTFOUND, EXCLUDE figma.com, EXCLUDE *.figma.com";

export function channelFromEnv(): "chrome" | "chromium" {
  return process.env["FIGMA_HEADLESS_CLI_CHANNEL"] === "chromium" ? "chromium" : "chrome";
}

/** Maps a launch error to a typed failure. The profile lock of Chrome gives PROFILE_LOCKED. */
export function launchFailure(err: unknown): CliFailure {
  const msg = err instanceof Error ? err.message : String(err);
  if (/ProcessSingleton|profile (directory )?is already in use|SingletonLock/i.test(msg)) {
    return new CliFailure(
      "PROFILE_LOCKED",
      "The profile is in use by another figma-headless-cli run. One run at a time.",
    );
  }
  return new CliFailure("BROWSER_LAUNCH_FAILED", msg.split("\n")[0] ?? "launch failed");
}

export async function openSession(opts: LaunchOptions): Promise<Session> {
  const started = Date.now();
  const channel = channelFromEnv();
  fs.mkdirSync(opts.profile, { recursive: true, mode: 0o700 });
  const sampler: MemorySampler =
    opts.sampleMemory === true ? startMemorySampler(opts.profile) : { stop: () => Promise.resolve(undefined) };
  const launch = opts.launcher ?? chromium.launchPersistentContext.bind(chromium);
  // in a headless run every request goes through the egress proxy (src/proxy.ts); loopback too (<-loopback>).
  // FIGMA_HEADLESS_CLI_EGRESS_PROXY=0 turns the proxy off; the host
  // rules and the main-frame host check stay.
  // proxy: true forces the proxy (the redirect test proves it), false turns it off (the DNS test), absent = env.
  const proxyOn =
    opts.headless &&
    (opts.proxy === true || (opts.proxy !== false && process.env["FIGMA_HEADLESS_CLI_EGRESS_PROXY"] !== "0"));
  // openSession owns the sampler, the proxy and the context until it returns: a failure of any
  // setup step after one of them started closes all of them.
  let proxy: EgressProxy | undefined;
  try {
    proxy = proxyOn ? await startEgressProxy(opts.allowHost ?? figmaHostsOnly) : undefined;
  } catch (err) {
    await sampler.stop();
    throw err;
  }
  let context: BrowserContext;
  try {
    context = await launch(opts.profile, {
      headless: opts.headless,
      ...(channel === "chrome" ? { channel: "chrome" } : {}),
      viewport: { width: 1600, height: 1000 },
      locale: "en-US",
      acceptDownloads: false,
      ...(opts.headless
        ? {
            args: [
              // The proxy address must resolve (else ERR_PROXY_CONNECTION_FAILED, seen 2026-12-03); all traffic, also
              // to loopback, still goes through the proxy (<-loopback>), which allows only its host rule.
              `--host-resolver-rules=${opts.hostRules ?? DEFAULT_HOST_RULES}${proxy !== undefined ? ", EXCLUDE 127.0.0.1" : ""}`,
              // Without the egress proxy, no proxy at all: a system proxy resolves names itself, so the host rules
              // would not apply.
              ...(proxy !== undefined
                ? [`--proxy-server=http://127.0.0.1:${proxy.port}`, "--proxy-bypass-list=<-loopback>"]
                : ["--no-proxy-server"]),
            ],
          }
        : {}),
    });
  } catch (err) {
    await proxy?.close().catch(() => undefined);
    await sampler.stop();
    throw launchFailure(err);
  }
  if (proxy !== undefined) proxyByContext.set(context, proxy);
  try {
    return await sessionOf(context, proxy, sampler, opts, started, channel);
  } catch (err) {
    await context.close().catch(() => undefined);
    await proxy?.close().catch(() => undefined);
    await sampler.stop();
    throw err;
  }
}

async function sessionOf(
  context: BrowserContext,
  proxy: EgressProxy | undefined,
  sampler: MemorySampler,
  opts: LaunchOptions,
  started: number,
  channel: "chrome" | "chromium",
): Promise<Session> {
  // Headless commands: abort a main-frame navigation (also a redirect) to a host other than www.figma.com.
  // auth login keeps all navigations: the owner may log in through an SSO provider.
  // A redirect is not routed (Playwright types.d.ts:4441 "The handler will only be called for the first url if the
  // response is a redirect"), so a request listener also watches main-frame navigations and closes the browser.
  let foreign: CliFailure | undefined;
  const allow = opts.allowNavigation ?? navigationAllowed;
  if (opts.headless) {
    context.on("request", (req) => {
      if (foreign === undefined && req.isNavigationRequest() && isMainFrame(req) && !allow(req.url())) {
        foreign = foreignNavigationFailure(req.url());
        void context.close().catch(() => undefined);
      }
    });
    await context.route("**/*", (route) => {
      const req = route.request();
      if (req.isNavigationRequest() && isMainFrame(req) && !allow(req.url())) {
        return route.abort("blockedbyclient");
      }
      return route.fallback();
    });
  }
  const page = context.pages()[0] ?? (await context.newPage());
  const version = context.browser()?.version();
  let peak: number | undefined;
  let closed = false;
  return {
    context,
    channel,
    page,
    foreignNavigation: () => foreign,
    async meta() {
      if (!closed) peak = await sampler.stop();
      closed = true;
      const m: RunMeta = { durationMs: Date.now() - started, browser: { channel, headless: opts.headless } };
      if (version !== undefined) m.browser.version = version;
      if (peak !== undefined) m.peakRssMiB = peak;
      return m;
    },
    async close() {
      if (!closed) peak = await sampler.stop();
      closed = true;
      await context.close();
      await proxy?.close();
    },
  };
}

/** Navigates only to an accepted Figma URL. Returns the navigation start time. */
export async function gotoFigma(page: Page, url: string, timeoutMs: number, deadline?: number): Promise<number> {
  // deadline: the slot wait, the load and the CDN check use the rest of it.
  const rest = (): number => (deadline === undefined ? timeoutMs : Math.max(1, deadline - Date.now()));
  const parsed = parseFigmaUrl(url);
  // Refuse navigation to a deny-listed work file (src/policy.ts).
  assertAccessAllowed([parsed.fileKey, parsed.branchKey]);
  // The REST proof of a branch runs within the open deadline.
  await assertNotWorkBranch(parsed.fileKey, parsed.branchKey, mainKeyResolver(), undefined, rest());
  // Bare file URL: no file-name slug, only version-id and node-id (src/url.ts navigationUrl; CDN blocks, inferred).
  const accepted = navigationUrl(parsed.url);
  // Rate guard per profile: minimum interval, 10-minute cap, cool-down after a block.
  await navGuard().acquire(deadline === undefined ? undefined : rest());
  if (deadline !== undefined && Date.now() >= deadline)
    throw new CliFailure("BUSY", "Navigation rate guard: no slot before the deadline of the tab open.");
  // Inside a gate poll: no page load after its deadline, and the load waits at most the time left.
  assertPollTime("the page load");
  const t0 = Date.now();
  let resp: Awaited<ReturnType<Page["goto"]>> | undefined;
  // A CloudFront 403 answer of the navigation records the block when it comes, also when the load then fails or ends
  // after the deadline.
  let blocked = false;
  const onResponse = (r: {
    status(): number;
    headers(): Record<string, string>;
    request(): { isNavigationRequest(): boolean };
    frame(): unknown;
  }): void => {
    if (!blocked && r.request().isNavigationRequest() && r.frame() === page.mainFrame() && isCdn403(r)) {
      blocked = true;
      // Never a throw out of the event handler (a full disk stopped the process); the main
      // path records the block again with the saved page.
      try {
        navGuard().markBlocked();
      } catch {
        // recorded below
      }
    }
  };
  // (A page of a unit test may have no events.)
  const events = page as unknown as {
    on?: (e: "response", f: (r: never) => void) => unknown;
    off?: (e: "response", f: (r: never) => void) => unknown;
  };
  events.on?.call(page, "response", onResponse);
  try {
    resp = await page.goto(accepted, {
      waitUntil: "domcontentloaded",
      timeout: Math.max(1, Math.min(rest(), pollTimeLeft() ?? timeoutMs)),
    });
    // Incident trace (CDN analysis) only on request: FIGMA_HEADLESS_CLI_NAV_TRACE=1.
    if (process.env["FIGMA_HEADLESS_CLI_NAV_TRACE"] === "1")
      await logNavigation(accepted, resp, proxyOf(page)).catch(() => undefined);
  } catch (err) {
    // No URL query in the message (a token in a query reached stderr through a script).
    const first = err instanceof Error ? (err.message.split("\n")[0] ?? "") : String(err);
    if (!blocked) throw new CliFailure("NAVIGATION_FAILED", redactUrls(first));
  } finally {
    events.off?.call(page, "response", onResponse);
  }
  if (blocked) throw await recordBlock(page, "CloudFront 403", deadline === undefined ? 30_000 : rest());
  await checkCdnBlock(page, deadline === undefined ? undefined : rest(), resp ?? null);
  return t0;
}

/**
 * REST resolver of main keys; a test run can set a fake one (globalThis.__figmaCliMainKey, test runs only). The request
 * has the limit of fetchMainKey; the wait of each call is set in assertNotWorkBranch.
 */
function mainKeyResolver(): (key: string) => Promise<string> {
  const fake = (globalThis as { __figmaCliMainKey?: (key: string) => Promise<string> }).__figmaCliMainKey;
  return process.env["FIGMA_HEADLESS_CLI_TEST_RUN"] !== undefined && fake !== undefined
    ? fake
    : (k: string) => fetchMainKey(k);
}

/** Removes query strings and fragments of URLs in a text. */
export function redactUrls(text: string): string {
  return text.replace(/(https?:\/\/[^\s?#"']+)[?#][^\s"']*/g, "$1");
}

/** The egress proxy of each session (by its browser context): the trace names the proxy of the page's own session. */
const proxyByContext = new WeakMap<object, EgressProxy>();
function proxyOf(page: Page): EgressProxy | undefined {
  try {
    return proxyByContext.get(page.context());
  } catch {
    return undefined;
  }
}

/**
 * One JSON line per navigation: status, header names and sizes of the
 * first document request (no values: cookies are secrets), the remote address of the response, and the upstream
 * connection of the egress proxy (remote and local address). File: <folder of the journal folder>/nav-log.jsonl.
 */
export async function logNavigation(url: string, resp: Response | null, proxy: EgressProxy | undefined): Promise<void> {
  const u = new URL(url);
  const entry: Record<string, unknown> = {
    time: new Date().toISOString(),
    path: u.pathname,
    proxy: proxy !== undefined,
  };
  if (resp !== null) {
    let first = resp.request();
    for (let r = first.redirectedFrom(); r !== null; r = r.redirectedFrom()) first = r;
    const headers = await first.allHeaders();
    entry["status"] = resp.status();
    entry["redirects"] = (() => {
      let n = 0;
      for (let r = resp.request().redirectedFrom(); r !== null; r = r.redirectedFrom()) n++;
      return n;
    })();
    entry["requestHeaders"] = Object.entries(headers).map(([k, v]) => ({ name: k, bytes: Buffer.byteLength(v) }));
    entry["requestHeaderBytes"] = Object.entries(headers).reduce(
      (a, [k, v]) => a + k.length + Buffer.byteLength(v) + 4,
      0,
    );
    entry["serverAddr"] = await resp.serverAddr().catch(() => null);
  }
  // The last connection to the host through the proxy of this page's session (an approximation: the proxy does not
  // know which request a connection served).
  const conn = proxy?.connections.filter((c) => c.host === u.hostname).at(-1);
  if (conn !== undefined) entry["proxyUpstream"] = conn;
  // Next to the journal (a test run has its own journal folder).
  const file = path.join(path.dirname(journalDir()), "nav-log.jsonl");
  assertTestSandbox(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

let guard: NavGuard | undefined;
let guardFile = "";
/** One guard per tool home (= per profile). */
export function navGuard(): NavGuard {
  const f = path.join(toolHome(), "nav-guard.json");
  if (guard === undefined || guardFile !== f) {
    // Global counter for all profiles of this computer (one IP), also across configs (paths.ts globalGuardFile).
    const globalFile = globalGuardFile();
    guard = new NavGuard(f, limitsFromEnv, Date.now, undefined, { file: globalFile, limits: globalLimitsFromEnv });
    guardFile = f;
  }
  return guard;
}

/**
 * CloudFront block page: save the page HTML (no second navigation), start the cool-down of the
 * guard, fail. The HTML goes to <tool home>/blocks/ (git-ignored cache, mode 0600).
 */
function isCdn403(r: { status(): number; headers(): Record<string, string> }): boolean {
  const h = r.headers();
  return r.status() === 403 && /cloudfront/i.test(`${h["server"] ?? ""} ${h["x-cache"] ?? ""}`);
}

/**
 * A block that is already known: saves the block page HTML within limitMs (best effort; the owner analyses it), records
 * the block with its page, and gives the failure of the call.
 */
async function recordBlock(page: Pick<Page, "content">, what: string, limitMs: number): Promise<CliFailure> {
  let saved: string | undefined;
  try {
    const dir = path.join(toolHome(), "blocks");
    assertTestSandbox(dir);
    fs.mkdirSync(dir, { recursive: true });
    let timer: NodeJS.Timeout | undefined;
    const html = await Promise.race([
      page.content(),
      new Promise<never>((_r, reject) => {
        timer = setTimeout(() => reject(new Error("page content: no answer in time")), Math.max(1, limitMs));
      }),
    ]).finally(() => clearTimeout(timer));
    saved = path.join(dir, `cdn-block-${new Date().toISOString().replace(/[:.]/g, "-")}.html`);
    fs.writeFileSync(saved, html, { mode: 0o600 });
  } catch {
    saved = undefined;
  }
  let recorded = true;
  try {
    navGuard().markBlocked(saved);
  } catch {
    recorded = false;
  }
  return new CliFailure(
    "NAVIGATION_FAILED",
    `Figma CDN blocked the request (${what}). ${recorded ? "Navigation stopped for this profile (cool-down)" : "The cool-down could not be written (check the disk)"}. Do not retry; report to the owner.`,
    {
      title: what,
      ...(saved !== undefined ? { blockPage: saved } : {}),
      ...(recorded ? {} : { blockNotRecorded: true }),
    },
  );
}

export async function checkCdnBlock(
  page: Pick<Page, "title" | "content">,
  limitMs?: number,
  resp?: { status(): number; headers(): Record<string, string> } | null,
): Promise<void> {
  // A 403 answer of CloudFront is a block by itself, recorded at once and with no page read because title and HTML reads may exceed the deadline.
  if (resp != null && isCdn403(resp)) {
    try {
      navGuard().markBlocked();
    } catch {
      // recorded again in recordBlock
    }
    throw await recordBlock(page, "CloudFront 403", limitMs ?? 30_000);
  }
  // With a limit (a tab open): a title that does not come in time is not a block page; the editor probe then fails.
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<string>((r) => {
    if (limitMs !== undefined) timer = setTimeout(() => r(""), limitMs);
  });
  const title = await Promise.race([page.title().catch(() => ""), ...(limitMs !== undefined ? [late] : [])]).finally(
    () => clearTimeout(timer),
  );
  if (!CDN_BLOCK_TITLE_RE.test(title)) return;
  let saved: string | undefined;
  try {
    const dir = path.join(toolHome(), "blocks");
    assertTestSandbox(dir);
    fs.mkdirSync(dir, { recursive: true });
    saved = path.join(dir, `cdn-block-${new Date().toISOString().replace(/[:.]/g, "-")}.html`);
    // The page HTML within the rest of the open deadline; else no saved page.
    let htmlTimer: NodeJS.Timeout | undefined;
    const html = await Promise.race([
      page.content(),
      new Promise<never>((_r, reject) => {
        htmlTimer = setTimeout(() => reject(new Error("page content: no answer in time")), limitMs ?? 30_000);
      }),
    ]).finally(() => clearTimeout(htmlTimer));
    fs.writeFileSync(saved, html, { mode: 0o600 });
  } catch {
    saved = undefined;
  }
  navGuard().markBlocked(saved);
  throw new CliFailure(
    "NAVIGATION_FAILED",
    `Figma CDN blocked the request (title "${title}"). Navigation stopped for this profile (cool-down). Do not retry; report to the owner.`,
    { title, ...(saved !== undefined ? { blockPage: saved } : {}) },
  );
}

/** True if the request belongs to the main frame. request.frame() can throw before the frame exists (types.d.ts:22657):
 * then the request counts as a main-frame request, so the host rule applies. */
export function isMainFrame(req: { frame(): { parentFrame(): unknown } }): boolean {
  try {
    return req.frame().parentFrame() === null;
  } catch {
    return true;
  }
}

/** Top-level navigation of a headless command: only https://www.figma.com (about:blank for a new page). */
export function navigationAllowed(url: string): boolean {
  if (url === "about:blank") return true;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname === "www.figma.com" && u.port === "";
  } catch {
    return false;
  }
}

/** A frame where plugin eval may run code: only an https://www.figma.com frame. */
export function frameAllowed(url: string): boolean {
  return url !== "about:blank" && navigationAllowed(url);
}

/** Typed failure for a main-frame navigation to a foreign host. Names the host only (no path, no query). */
export function foreignNavigationFailure(url: string): CliFailure {
  let host = "unknown";
  try {
    host = new URL(url).hostname || new URL(url).protocol;
  } catch {
    // keep "unknown"
  }
  return new CliFailure(
    "NAVIGATION_FAILED",
    `The page navigated to a host other than www.figma.com (${host}); stopped.`,
    {
      host,
    },
  );
}
