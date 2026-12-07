// JSON envelopes of spec/main.tsp: Ok<T> and CliError.
import { compact, type Json } from "./compact.ts";
import { CliFailure } from "./errors.ts";

export interface RunMeta {
  durationMs: number;
  browser: { channel: "chrome" | "chromium"; headless: boolean; version?: string };
  peakRssMiB?: number;
  daemon?: boolean;
  warm?: boolean;
  multiplayerFrames?: number;
  queuedMs?: number;
  /** Read operations: "compact" (default, src/compact.ts) or "raw" (input raw: true). */
  format?: "raw" | "compact";
}

export interface OkEnvelope<T> {
  ok: true;
  command: string;
  data: T;
  /** Compact read output: the dictionary of repeated values ("§<n>"), when one was needed. */
  dict?: Record<string, unknown>;
  meta: RunMeta;
}

export interface ErrorEnvelope {
  ok: false;
  command: string;
  error: { code: string; message: string; details?: Record<string, unknown> };
  meta?: RunMeta;
}

/** Replaces each URL in a text by origin + path: a query or a hash can hold a secret. */
export function redactUrls(text: string): string {
  // A backslash ends the URL too: in a JSON text inside a JSON string the quote after a URL is escaped (\"), and the
  // replacement must not eat the backslash.
  return text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>\\]+/gi, (m) => {
    try {
      const u = new URL(m);
      return `${u.origin}${u.pathname}`;
    } catch {
      return "<url>";
    }
  });
}

/** redactUrls on every string inside a JSON value. */
export function redactDeep(v: unknown): unknown {
  if (typeof v === "string") return redactUrls(v);
  if (Array.isArray(v)) return v.map(redactDeep);
  if (typeof v === "object" && v !== null) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(x)]));
  }
  return v;
}

export function okEnvelope<T>(command: string, data: T, meta: RunMeta): OkEnvelope<T> {
  return { ok: true, command, data, meta };
}

/**
 * The Ok envelope of an operation: a read operation gives the compact form by
 * default (src/compact.ts: data, dict, meta.format "compact") and the raw data with raw: true (meta.format "raw").
 * Other classes (write, gate, session, by-flag) are unchanged.
 */
export function resultEnvelope(
  op: { id: string; cls: string; route: string },
  data: unknown,
  meta: RunMeta,
  raw: boolean,
): OkEnvelope<unknown> {
  if (op.cls !== "read") return okEnvelope(op.id, data, meta);
  if (raw) return okEnvelope(op.id, data, { ...meta, format: "raw" });
  const bridge = op.route.startsWith("/tools/");
  const c = compact(data as Json, bridge);
  return {
    ok: true,
    command: op.id,
    data: c.data,
    ...(c.dict !== undefined ? { dict: c.dict } : {}),
    meta: { ...meta, format: "compact" },
  };
}

export function errorEnvelope(command: string, err: unknown, meta?: RunMeta): ErrorEnvelope {
  const e =
    err instanceof CliFailure
      ? err
      : new CliFailure("INTERNAL", err instanceof Error ? `${err.name}: ${err.message}` : String(err));
  const env: ErrorEnvelope = { ok: false, command, error: { code: e.code, message: redactUrls(e.message) } };
  if (e.details !== undefined) env.error.details = redactDeep(e.details) as Record<string, unknown>;
  if (meta !== undefined) env.meta = meta;
  return env;
}

/** Exit code of an envelope: 0 ok, 2 usage error, 1 other error. */
export function exitCode(env: OkEnvelope<unknown> | ErrorEnvelope): number {
  if (env.ok) return 0;
  return env.error.code === "USAGE" ? 2 : 1;
}
