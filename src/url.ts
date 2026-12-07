// URL guard and parser. Only https://www.figma.com/ URLs pass.
import { CliFailure } from "./errors.ts";

export type EditorType = "design" | "board" | "slides" | "site" | "make" | "proto" | "other";

export interface FigmaUrlInfo {
  url: string;
  fileKey: string | undefined;
  branchKey: string | undefined;
  editorType: EditorType;
  nodeId: string | undefined;
}

const EDITOR_BY_SEGMENT: Record<string, EditorType> = {
  design: "design",
  file: "design",
  board: "board",
  slides: "slides",
  site: "site",
  make: "make",
  proto: "proto",
};

const KEY_RE = /^[A-Za-z0-9]{10,64}$/;

/** Returns the parsed URL. Throws URL_REJECTED for any other host, scheme, port or user info. */
export function parseFigmaUrl(raw: string): FigmaUrlInfo {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new CliFailure("URL_REJECTED", "Not a valid URL.");
  }
  if (u.protocol !== "https:") throw new CliFailure("URL_REJECTED", `Scheme ${u.protocol} is not permitted.`);
  if (u.hostname !== "www.figma.com") throw new CliFailure("URL_REJECTED", `Host ${u.hostname} is not permitted.`);
  if (u.port !== "" || u.username !== "" || u.password !== "") {
    throw new CliFailure("URL_REJECTED", "Port or user info in the URL is not permitted.");
  }
  const seg = u.pathname.split("/").filter(Boolean);
  const editorType = (seg[0] !== undefined && EDITOR_BY_SEGMENT[seg[0]]) || "other";
  const fileKey = editorType !== "other" && seg[1] !== undefined && KEY_RE.test(seg[1]) ? seg[1] : undefined;
  const pathBranch = fileKey && seg[2] === "branch" && seg[3] !== undefined && KEY_RE.test(seg[3]) ? seg[3] : undefined;
  // ?branch-id=<key> also names the branch, as figma-console-mcp reads it
  // (dist/core/figma-api.js extractFigmaUrlInfo). A URL that names two branches is refused; an empty value is none.
  const qs = [...new Set(u.searchParams.getAll("branch-id").filter((x) => x !== ""))];
  if (qs.length > 1) throw new CliFailure("URL_REJECTED", `The URL names two branches (branch-id ${qs.join(", ")}).`);
  const q = qs[0];
  const queryBranch = fileKey && q !== undefined ? q : undefined;
  if (queryBranch !== undefined && !KEY_RE.test(queryBranch))
    throw new CliFailure("URL_REJECTED", "The branch-id of the URL is not a file key.");
  if (pathBranch !== undefined && queryBranch !== undefined && pathBranch !== queryBranch)
    throw new CliFailure("URL_REJECTED", `The URL names two branches (${pathBranch} and branch-id ${queryBranch}).`);
  const branchKey = pathBranch ?? queryBranch;
  const node = u.searchParams.get("node-id");
  const nodeId = node && /^[0-9]+[:-][0-9]+$/.test(node) ? node.replace("-", ":") : undefined;
  return { url: u.toString(), fileKey, branchKey, editorType, nodeId };
}

/**
 * The URL that a navigation uses: a file URL becomes /<editor>/<key>/ (+ branch/<key>/)
 * with only version-id and node-id kept in the query; the file-name slug, other query parts and the fragment go.
 * In one capture, all five CloudFront blocks were on paths with slugs, and
 * 65 of 65 bare paths loaded. A URL that names no file stays as it is. Call it after the URL guard (parseFigmaUrl).
 */
export function navigationUrl(raw: string): string {
  const info = parseFigmaUrl(raw);
  if (info.fileKey === undefined) return info.url;
  const u = new URL(info.url);
  const seg0 = u.pathname.split("/").filter(Boolean)[0] ?? "design";
  const out = new URL(
    `https://www.figma.com/${seg0}/${info.fileKey}/${info.branchKey !== undefined ? `branch/${info.branchKey}/` : ""}`,
  );
  for (const k of ["version-id", "node-id"]) {
    const v = u.searchParams.get(k);
    if (v !== null) out.searchParams.set(k, v);
  }
  return out.toString();
}

/** Same as parseFigmaUrl, but the URL must name a file. */
export function parseFigmaFileUrl(raw: string): FigmaUrlInfo & { fileKey: string } {
  const info = parseFigmaUrl(raw);
  if (info.fileKey === undefined) throw new CliFailure("URL_REJECTED", "The URL does not name a Figma file.");
  return { ...info, fileKey: info.fileKey };
}

/** URL without query and hash: for output (no tokens or ids from the query string). */
export function stripQuery(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.origin}${u.pathname}`;
  } catch {
    return "";
  }
}
