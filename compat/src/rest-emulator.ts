// REST emulator for the bridge layer without a Figma REST token. The pinned upstream figma-console-mcp reads some data only through the Figma REST API
// (node_modules/figma-console-mcp/dist/core/figma-api.js:7 FIGMA_API_BASE, :191 fetch). In no-token mode the daemon
// starts the upstream child with a preload (compat/src/rest-shim.ts) that sends each request to
// https://api.figma.com/v1/... to this loopback server instead of the network. The server answers from the page of a
// file that the daemon has open (Plugin API, read class, membrane on): exportAsync({ format: "JSON_REST_V1" }) gives the
// REST node JSON (@figma/plugin-typings plugin-api.d.ts:5250, :9283; used by src/snapshot.ts).
//
// Endpoints with a page way (the answer has the REST shape; differences are listed in docs/NO-TOKEN.md):
//   GET /v1/files/:key                 (depth, ids)    document from exportAsync of each page; lastModified and version null
//   GET /v1/files/:key/nodes           (ids, depth)    exportAsync of each node; a missing node is null
//   GET /v1/images/:key                (ids, format, scale)  exportAsync PNG/JPG/SVG/PDF into <tool home>/images, file:// URLs
// Every other request (comments, versions, variables, analytics, library keys, published lists of styles and
// components, ?version=, writes): 501 NEEDS_TOKEN.
// Safety: only files with an open daemon tab are served (no navigation from here: 404 otherwise); a request needs the
// secret of this process; the server listens on 127.0.0.1 only.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readScript } from "../../src/ops.ts";
import { toolHome } from "../../src/paths.ts";
import type { Tab } from "../../src/tabs.ts";

/** The folder of emulated images (kept after the daemon stops). */
export function imagesDir(): string {
  return path.join(toolHome(), "images");
}

export interface EmuAnswer {
  status: number;
  body: unknown;
}

/**
 * Runs EMU_SCRIPT with these params in the open tab of a file key; undefined when no tab holds the key (no navigation).
 * The runtime uses pageRead; tests give a fake.
 */
export type RunInOpenTab = (key: string, params: Record<string, unknown>) => Promise<unknown>;

/** The read of the runtime: EMU_SCRIPT in the tab (read class, membrane on, no hold), up to 60 MB. */
export function pageRead(tab: Tab, params: Record<string, unknown>): Promise<unknown> {
  return readScript(tab, EMU_SCRIPT, params, { maxBytes: 60 << 20 });
}

/** In-page script (read class; `P` = params, `figma` = membrane). Pure reads: loadAllPagesAsync, getNodeByIdAsync, exportAsync. */
export const EMU_SCRIPT = `
if (typeof figma === "undefined" || figma === null) throw new Error("PLUGIN_API_UNAVAILABLE: no Plugin API in this page");
await figma.loadAllPagesAsync();
// REST at the depth limit keeps an empty children list (live comparison 2026-12-05).
const cut = (n, d) => {
  if (n === null || typeof n !== "object") return n;
  if (!Array.isArray(n.children)) return n;
  n.children = d <= 0 ? [] : n.children.map((c) => cut(c, d - 1));
  return n;
};
// The components, component sets and styles maps of REST cover the returned tree only: node ids in the tree, the
// componentId of instances, and the style ids in "styles" (live comparison 2026-12-05: depth 1 gave 0 components).
const refs = (doc) => {
  const ids = new Set();
  const walk = (n) => {
    if (!n || typeof n !== "object") return;
    if (typeof n.id === "string") ids.add(n.id);
    if (typeof n.componentId === "string") ids.add(n.componentId);
    if (typeof n.componentSetId === "string") ids.add(n.componentSetId);
    if (n.styles && typeof n.styles === "object") for (const v of Object.values(n.styles)) ids.add(v);
    if (Array.isArray(n.children)) n.children.forEach(walk);
  };
  walk(doc);
  return ids;
};
const pick = (map, ids) => { const o = {}; for (const k of Object.keys(map || {})) if (ids.has(k)) o[k] = map[k]; return o; };
const merge = (to, from) => { for (const k of Object.keys(from || {})) to[k] = from[k]; };
// The membrane guards objects of the Plugin API: trim a plain copy, never the export itself (live 2026-12-05).
const plain = (x) => JSON.parse(JSON.stringify(x));
const exportRest = async (n) => plain(await n.exportAsync({ format: "JSON_REST_V1" }));
const pageOf = (n) => { let p = n; while (p && p.type !== "PAGE") p = p.parent; return p; };
const head = { name: figma.root.name, lastModified: null, version: null, editorType: figma.editorType };
if (P.op === "file") {
  const out = { ...head, document: { id: "0:0", name: "Document", type: "DOCUMENT", scrollBehavior: "SCROLLS", children: [] },
    components: {}, componentSets: {}, styles: {}, schemaVersion: 0 };
  let pages = figma.root.children;
  const wanted = Array.isArray(P.ids) && P.ids.length ? new Map() : null;
  if (wanted) {
    for (const id of P.ids) { const n = await figma.getNodeByIdAsync(id); const p = pageOf(n); if (p) { if (!wanted.has(p.id)) wanted.set(p.id, []); if (n.type !== "PAGE") wanted.get(p.id).push(n); } }
  }
  for (const page of pages) {
    // With ids, every page stays in the list (REST keeps the page list; a divider page was
    // lost); a page without a requested node has no children.
    if (wanted && !wanted.has(page.id)) {
      out.document.children.push({ id: page.id, name: page.name, type: "CANVAS", children: [] });
      continue;
    }
    const rest = await exportRest(page);
    const doc = rest.document;
    if (wanted && wanted.get(page.id).length) {
      const kids = [];
      for (const n of wanted.get(page.id)) { const r = await exportRest(n); kids.push(r.document); }
      doc.children = kids;
    }
    const kept = P.depth ? cut(doc, P.depth - 1) : doc;
    out.document.children.push(kept);
    const ids = refs(kept);
    merge(out.components, pick(rest.components, ids)); merge(out.componentSets, pick(rest.componentSets, ids));
    merge(out.styles, pick(rest.styles, ids));
    if (typeof rest.schemaVersion === "number") out.schemaVersion = rest.schemaVersion;
  }
  return out;
}
if (P.op === "nodes") {
  const nodes = {};
  for (const id of P.ids) {
    const n = await figma.getNodeByIdAsync(id);
    if (!n || n.type === "DOCUMENT" || typeof n.exportAsync !== "function") { nodes[id] = null; continue; }
    const r = await exportRest(n);
    if (P.depth) {
      r.document = cut(r.document, P.depth);
      const ids = refs(r.document);
      r.components = pick(r.components, ids); r.componentSets = pick(r.componentSets, ids); r.styles = pick(r.styles, ids);
    }
    nodes[id] = r;
  }
  return { ...head, nodes };
}
if (P.op === "image") {
  const images = {};
  const fmt = { png: "PNG", jpg: "JPG", svg: "SVG", pdf: "PDF" }[P.format] || "PNG";
  for (const id of P.ids) {
    const n = await figma.getNodeByIdAsync(id);
    if (!n || typeof n.exportAsync !== "function" || n.type === "PAGE" || n.type === "DOCUMENT") { images[id] = null; continue; }
    // The REST image options that exportAsync knows (plugin-api.d.ts:5131-5189): contents_only, use_absolute_bounds,
    // svg_outline_text, svg_include_id, svg_simplify_stroke.
    const o = P.options || {};
    const common = { ...(o.contentsOnly !== undefined ? { contentsOnly: o.contentsOnly } : {}), ...(o.useAbsoluteBounds !== undefined ? { useAbsoluteBounds: o.useAbsoluteBounds } : {}) };
    const settings = fmt === "PNG" || fmt === "JPG" ? { format: fmt, constraint: { type: "SCALE", value: P.scale }, ...common }
      : fmt === "SVG" ? { format: fmt, ...common, ...(o.svgOutlineText !== undefined ? { svgOutlineText: o.svgOutlineText } : {}), ...(o.svgIdAttribute !== undefined ? { svgIdAttribute: o.svgIdAttribute } : {}), ...(o.svgSimplifyStroke !== undefined ? { svgSimplifyStroke: o.svgSimplifyStroke } : {}) }
      : { format: fmt, ...common };
    const bytes = await n.exportAsync(settings);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 0x8000)));
    images[id] = btoa(bin);
  }
  return { images };
}
throw new Error("unknown emulator op " + P.op);
`;

/** NEEDS_TOKEN answer (the upstream puts the body into its error text: "Figma API error (501): ..."). */
export function needsTokenAnswer(what: string): EmuAnswer {
  return {
    status: 501,
    body: {
      status: 501,
      error: true,
      code: "NEEDS_TOKEN",
      message: `NEEDS_TOKEN: ${what} needs the Figma REST API and figma-headless-cli runs without a REST token (restMode no-token, or no FIGMA_ACCESS_TOKEN). Set FIGMA_ACCESS_TOKEN before the daemon starts.`,
    },
  };
}

const NODE_ID_RE = /^-?[0-9]+[:-][0-9]+(;[0-9]+[:-][0-9]+)*$|^I?[0-9]+:[0-9]+(;[0-9]+:[0-9]+)*$/;

/** "1-2" -> "1:2" (REST accepts both in ids). */
export function normalizeId(id: string): string {
  return /^[0-9]+-[0-9]+$/.test(id) ? id.replace("-", ":") : id;
}

function idsOf(q: URLSearchParams): string[] {
  return (q.get("ids") ?? "")
    .split(",")
    .map((s) => normalizeId(s.trim()))
    .filter((s) => s !== "" && NODE_ID_RE.test(s));
}

function depthOf(q: URLSearchParams): number | undefined {
  const d = q.get("depth");
  if (d === null || d === "") return undefined;
  const n = Number(d);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/**
 * Routes one GET of the REST API to a page read. Pure apart from run and the image files: tests give a fake run.
 */
export async function emulate(method: string, rawUrl: string, run: RunInOpenTab): Promise<EmuAnswer> {
  let u: URL;
  try {
    u = new URL(rawUrl, "https://api.figma.com");
  } catch {
    return { status: 400, body: { status: 400, error: true, message: "bad URL" } };
  }
  const p = u.pathname.replace(/\/+$/, "");
  const q = u.searchParams;
  if (method !== "GET") return needsTokenAnswer(`${method} ${p}`);
  let m = /^\/v1\/files\/([A-Za-z0-9]{10,64})$/.exec(p);
  if (m) {
    if (q.has("version")) return needsTokenAnswer("an old version of a file");
    const ids = idsOf(q);
    return answerFrom(run, m[1] as string, { op: "file", depth: depthOf(q) ?? null, ids: ids.length ? ids : null });
  }
  m = /^\/v1\/files\/([A-Za-z0-9]{10,64})\/nodes$/.exec(p);
  if (m) {
    const ids = idsOf(q);
    if (ids.length === 0) return { status: 400, body: { status: 400, error: true, message: "ids is required" } };
    return answerFrom(run, m[1] as string, { op: "nodes", ids, depth: depthOf(q) ?? null });
  }
  m = /^\/v1\/images\/([A-Za-z0-9]{10,64})$/.exec(p);
  if (m) {
    const ids = idsOf(q);
    if (ids.length === 0) return { status: 400, body: { status: 400, error: true, message: "ids is required" } };
    const format = (q.get("format") ?? "png").toLowerCase();
    if (!["png", "jpg", "svg", "pdf"].includes(format))
      return { status: 400, body: { status: 400, error: true, message: `format ${format}` } };
    const scaleRaw = Number(q.get("scale") ?? "1");
    const scale = Number.isFinite(scaleRaw) && scaleRaw >= 0.01 && scaleRaw <= 4 ? scaleRaw : 1;
    const key = m[1] as string;
    const bool = (k: string): boolean | undefined => (q.has(k) ? q.get(k) === "true" : undefined);
    const options = Object.fromEntries(
      (
        [
          ["contentsOnly", bool("contents_only")],
          ["useAbsoluteBounds", bool("use_absolute_bounds")],
          ["svgOutlineText", bool("svg_outline_text")],
          ["svgIdAttribute", bool("svg_include_id")],
          ["svgSimplifyStroke", bool("svg_simplify_stroke")],
        ] as const
      ).filter(([, v]) => v !== undefined),
    );
    const a = await answerFrom(run, key, { op: "image", ids, format, scale, options });
    if (a.status !== 200) return a;
    return {
      status: 200,
      body: {
        err: null,
        images: saveImages(key, (a.body as { images: Record<string, string | null> }).images, format, scale),
      },
    };
  }
  // The published lists of a library (styles, components, component sets): the page sees local assets only, not a
  // published asset that is deleted in the file and not yet published again, so a list from the page can be incomplete
  // (the publish gate has the same limit). NEEDS_TOKEN: no incomplete list as a full one.
  m = /^\/v1\/files\/([A-Za-z0-9]{10,64})\/(styles|components|component_sets)$/.exec(p);
  if (m)
    return needsTokenAnswer(
      `the published ${m[2]?.replace("_", " ")} of a library (the page can not see a published asset that is deleted in the file)`,
    );
  return needsTokenAnswer(`GET ${p}`);
}

async function answerFrom(run: RunInOpenTab, key: string, params: Record<string, unknown>): Promise<EmuAnswer> {
  try {
    const body = await run(key, params);
    if (body === undefined)
      return {
        status: 404,
        body: {
          status: 404,
          error: true,
          message: `File ${key} is not open in figma-headless-cli: open it first (figma_navigate { url }); the no-token REST emulator reads only open files.`,
        },
      };
    return { status: 200, body };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { status: 500, body: { status: 500, error: true, message: `page read failed: ${msg}` } };
  }
}

/** Writes base64 images to <tool home>/images (0600) and returns file:// URLs (null stays null). */
export function saveImages(
  key: string,
  images: Record<string, string | null>,
  format: string,
  scale: number,
  dir = imagesDir(),
): Record<string, string | null> {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const out: Record<string, string | null> = {};
  const stamp = Date.now();
  for (const [id, b64] of Object.entries(images)) {
    if (b64 === null) {
      out[id] = null;
      continue;
    }
    const f = path.join(dir, `${key}-${id.replace(/[^0-9A-Za-z]+/g, "-")}-${scale}x-${stamp}.${format}`);
    fs.writeFileSync(f, Buffer.from(b64, "base64"), { mode: 0o600 });
    // pathToFileURL escapes '#', '?', '%' and spaces of the home path; rest-shim reads it back.
    out[id] = pathToFileURL(f).href;
  }
  return out;
}

export interface Emulator {
  url: string;
  secret: string;
  close(): Promise<void>;
}

export interface EmulatorOptions {
  /** restMode "token" without a token: every request is NEEDS_TOKEN (no page read). */
  denyAll?: boolean;
  /**
   * Called with the message of each NEEDS_TOKEN answer: the runtime fails the bridge read that caused it,
   * because the upstream often turns the error into an empty or partial result. Not called for the variables
   * endpoints: the upstream asks them only after its plugin path failed or found no variable
   * (figma-console-mcp dist/core/figma-tools.js:1433-1441, variable-resolver.js:53-73, apps/shared/data.js:220-225).
   */
  onNeedsToken?: (message: string, fileKey: string | undefined) => void;
}

/** The file key of a REST path (/v1/files/:key..., /v1/images/:key), or undefined when the path names no file. */
export function emulatorFileKey(target: string): string | undefined {
  return /^\/v1\/(?:files|images)\/([A-Za-z0-9]{10,64})(?:[/?]|$)/.exec(target)?.[1];
}

/** The answer of the deny-all emulator (restMode "token" without a token). */
export function denyAnswer(method: string, rawUrl: string): EmuAnswer {
  const a = needsTokenAnswer(`${method} ${rawUrl.split("?")[0] ?? ""}`);
  const body = a.body as { message: string };
  body.message = body.message.replace(
    "runs without a REST token (restMode no-token, or no FIGMA_ACCESS_TOKEN)",
    'has no REST token (restMode is "token" and FIGMA_ACCESS_TOKEN is not set)',
  );
  return a;
}

/** Starts the loopback server. Each request needs `Authorization: Bearer <secret>`. */
export async function startEmulator(run: RunInOpenTab, opts: EmulatorOptions = {}): Promise<Emulator> {
  const secret = crypto.randomBytes(32).toString("hex");
  const want = Buffer.from(`Bearer ${secret}`);
  const server = http.createServer((req, res) => {
    const got = Buffer.from(req.headers.authorization ?? "");
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
      res.writeHead(401, { "content-type": "application/json" }).end('{"status":401,"error":true}');
      return;
    }
    const target = (req.url ?? "").replace(/^\/emu/, "");
    const method = req.method ?? "GET";
    const answer = opts.denyAll === true ? Promise.resolve(denyAnswer(method, target)) : emulate(method, target, run);
    void answer.then(
      (a) => {
        const body = a.body as { code?: unknown; message?: unknown } | null;
        if (
          a.status === 501 &&
          body?.code === "NEEDS_TOKEN" &&
          !/^\/v1\/files\/[^/]+\/variables\//.test(target) &&
          typeof body.message === "string"
        )
          opts.onNeedsToken?.(body.message, emulatorFileKey(target));
        res.writeHead(a.status, { "content-type": "application/json" }).end(JSON.stringify(a.body));
      },
      (e: unknown) =>
        res
          .writeHead(500, { "content-type": "application/json" })
          .end(JSON.stringify({ status: 500, error: true, message: e instanceof Error ? e.message : String(e) })),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    secret,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
