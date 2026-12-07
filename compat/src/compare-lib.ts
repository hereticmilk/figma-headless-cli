// Pure helpers of the bridge comparison (scripts/compare.ts): result text and the shape of a result.
type Json = Record<string, unknown>;

/** Volatile keys: their values differ between two runs of the same call. */
export const VOLATILE = new Set([
  "timestamp",
  "startTime",
  "endTime",
  "connectedAt",
  "durationMs",
  "ms",
  "duration",
  "runId",
  "ai_instruction",
  "hint",
  "hints",
  "message",
  "clearedCount",
  "lastSeen",
  "startedAt",
  "pid",
  "port",
  "preferredPort",
  "data",
  "imageHash",
  "version",
  "lastModified",
  "uptime",
  "requestId",
  "transport",
  "monitoredPageUrl",
]);

/** Shape of a value: object keys (without volatile keys) with the shape of each value; arrays by their first item. */
export function shape(v: unknown): unknown {
  if (Array.isArray(v)) return v.length === 0 ? [] : [shape(v[0])];
  if (v !== null && typeof v === "object") {
    const r: Json = {};
    for (const k of Object.keys(v).sort()) if (!VOLATILE.has(k)) r[k] = shape((v as Json)[k]);
    return r;
  }
  return typeof v;
}

export function textOf(result: Json): unknown {
  const c = result["content"];
  if (!Array.isArray(c)) return result;
  const t = (c as Json[]).find((b) => b["type"] === "text")?.["text"];
  if (typeof t !== "string") return null;
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
}

/**
 * The content blocks of a result in their order (a lost image block must not compare equal): the type, for an
 * image or audio block also its MIME type and "data" or "empty". undefined when the result has no content list.
 */
export function blocksOf(result: Json): string[] | undefined {
  const c = result["content"];
  if (!Array.isArray(c)) return undefined;
  return (c as Json[]).map((b) => {
    const t = typeof b["type"] === "string" ? b["type"] : "?";
    if (t !== "image" && t !== "audio") return t;
    const data = typeof b["data"] === "string" && b["data"].length > 0 ? "data" : "empty";
    return `${t}:${typeof b["mimeType"] === "string" ? b["mimeType"] : "?"}:${data}`;
  });
}

/**
 * True when two recorded rows have the same result shape: the shape of the text, and the same blocks when both rows
 * recorded blocks. A row with a non-text block against a row without a block record is not the same (fail closed).
 */
export function sameResult(a: Json | undefined, b: Json | undefined): boolean {
  if (JSON.stringify(shape(a?.["text"])) !== JSON.stringify(shape(b?.["text"]))) return false;
  const ba = a?.["blocks"] as string[] | undefined;
  const bb = b?.["blocks"] as string[] | undefined;
  if (ba !== undefined && bb !== undefined) return JSON.stringify(ba) === JSON.stringify(bb);
  const one = ba ?? bb;
  return one === undefined || one.every((x) => x === "text");
}

/**
 * A TOOL_ERROR envelope as the Ok envelope that the live scripts read before: data is the upstream
 * result (a gate confirm: the gate data with the upstream result in data.result). Other envelopes are unchanged.
 */
export function toolErrorAsData(env: Json): Json {
  const err = env["error"] as Json | undefined;
  const details = err?.["details"] as Json | undefined;
  if (env["ok"] === true || err?.["code"] !== "TOOL_ERROR" || details?.["result"] === undefined) return env;
  const gate = details["gate"] as Json | undefined;
  return { ok: true, data: gate !== undefined ? { ...gate, result: details["result"] } : details["result"] };
}

/**
 * The caller id of one compare.ts run: the given id (or "compare") with only the characters of
 * src/caller.ts sanitizeCaller, cut to 40, then "-<pid>-<time>": at most 64 characters, so the daemon keeps it and two
 * runs do not share one active file.
 */
export function runCallerId(given: string | undefined, pid: number, now: number): string {
  const prefix = (given ?? "compare").replace(/[^A-Za-z0-9._:@-]/g, "-").slice(0, 40) || "compare";
  return `${prefix}-${pid}-${now}`.slice(0, 64);
}
