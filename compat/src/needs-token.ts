// The REST emulator reports each NEEDS_TOKEN answer with its file key. A bridge read of that file fails.
import { needsToken } from "../../src/rest.ts";

/** One bridge read in flight: its file keys and the NEEDS_TOKEN message of the emulator, once one came. */
export interface NeedsTokenWatch {
  /** The files of the read; a keyless read also has the files attached during the call (live). */
  keys: { has(key: string): boolean };
  /** The file keys of the NEEDS_TOKEN requests that marked this read. */
  hits: Set<string>;
  message?: string;
}

/** The NEEDS_TOKEN state of a runtime: the reads in flight, and the refusals that stay (tool and files -> message). */
export interface NeedsTokenState {
  needsTokenWatch: Set<NeedsTokenWatch>;
  needsTokenSticky: Map<string, string>;
}

export function newWatchRuntime(): NeedsTokenState {
  return { needsTokenWatch: new Set(), needsTokenSticky: new Map() };
}

/**
 * Upstream tools that share one data cache: a refusal of one is a refusal of all. The design
 * system audit fetcher: figma-console-mcp dist/local.js:3036-3043 (one fetcher for the three tools), apps/shared/data.js
 * :157 (read) and :467 (write of auditDataCache). The Token Browser tools are NOT_SUPPORTED.
 */
const CACHE_GROUP: Readonly<Record<string, string>> = {
  figma_audit_design_system: "ds-audit",
  figma_audit_design_system_report: "ds-audit",
  ds_dashboard_refresh: "ds-audit",
};

/**
 * The emulator gave a NEEDS_TOKEN answer: mark the reads in flight for that file (a read of
 * another file is not marked). A request that names no file marks every read in flight (fail closed).
 */
export function markNeedsToken(rt: NeedsTokenState, message: string, fileKey: string | undefined): void {
  for (const w of rt.needsTokenWatch)
    if (fileKey === undefined || w.keys.has(fileKey)) {
      w.message ??= message;
      if (fileKey !== undefined) w.hits.add(fileKey);
    }
}

/**
 * Runs a bridge read and fails it with NEEDS_TOKEN when the REST emulator gave a NEEDS_TOKEN answer for its files
 * during the call: the upstream turns many REST errors into an empty or partial result (for example
 * figma-console-mcp dist/apps/shared/data.js:410-421, core/design-system-tools.js:552-557). The refusal stays for this
 * tool and these files while the runtime lives: the upstream caches the partial result
 * (data.js:467) and serves it later without a REST request; the REST source of a runtime does not change.
 */
export async function watchNeedsToken<T>(
  rt: NeedsTokenState,
  tool: string,
  keys: readonly string[],
  fn: () => Promise<T>,
  args: Record<string, unknown> = {},
  live?: () => readonly string[],
): Promise<T> {
  // A shared cache group is per file only (its tools have other arguments); another tool is per file and arguments
  // (include styles must not refuse include tokens).
  const group = CACHE_GROUP[tool] ?? `${tool}|${stableJson(args)}`;
  const idOf = (key: string) => `${group}|${key}`;
  const fail = (m: string) =>
    needsToken(
      tool,
      `the upstream asked the Figma REST API and got this answer, so its result would be empty or incomplete: ${m}`,
    );
  for (const k of keys) {
    const sticky = rt.needsTokenSticky.get(idOf(k));
    if (sticky !== undefined) throw fail(sticky);
  }
  // live: a file attached during the call (the upstream can make it its active file) is watched too.
  // Its answer fails this call, but no refusal stays for it because the read did not hold its lock.
  const own = new Set(keys);
  const w: NeedsTokenWatch = {
    keys: live === undefined ? own : { has: (k) => own.has(k) || live().includes(k) },
    hits: new Set(),
  };
  rt.needsTokenWatch.add(w);
  let r: T;
  try {
    r = await fn();
  } finally {
    rt.needsTokenWatch.delete(w);
  }
  if (w.message !== undefined) {
    // The refusal stays for the files that the REST requests named (all watched files when a request named none).
    for (const k of w.hits.size > 0 ? w.hits : own) if (own.has(k)) rt.needsTokenSticky.set(idOf(k), w.message);
    throw fail(w.message);
  }
  return r;
}

/** The file keys a read watches: its own keys, else every attached file (the upstream then uses its current file). */
export function watchKeys(keys: readonly string[], attached: Iterable<string>): string[] {
  return keys.length > 0 ? [...keys] : [...attached];
}

function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v !== null && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v) ?? "null";
}
