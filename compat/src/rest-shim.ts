// Preload of the upstream child (node --import) in no-token mode. It wraps the
// global fetch of the child: a request to https://api.figma.com/ goes to the REST emulator of the daemon
// (compat/src/rest-emulator.ts) with its secret, never to the network; a GET of a file:// URL inside the images folder
// of the emulator reads that file (the upstream downloads the image URLs that the emulator gives:
// node_modules/figma-console-mcp/dist/core/asset-export-tools.js). Every other request passes unchanged.
// Environment (set by compat/src/upstream.ts): FIGMA_HEADLESS_CLI_REST_EMU_URL, FIGMA_HEADLESS_CLI_REST_EMU_SECRET,
// FIGMA_HEADLESS_CLI_REST_EMU_IMAGES.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const EMU = process.env["FIGMA_HEADLESS_CLI_REST_EMU_URL"];
const SECRET = process.env["FIGMA_HEADLESS_CLI_REST_EMU_SECRET"];
const IMAGES = process.env["FIGMA_HEADLESS_CLI_REST_EMU_IMAGES"];

/** The emulator URL for a REST URL, or undefined when the request is not for api.figma.com. Pure: tested. */
export function emulatorUrl(target: string, emu: string): string | undefined {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return undefined;
  }
  if (u.hostname !== "api.figma.com") return undefined;
  return `${emu}/emu${u.pathname}${u.search}`;
}

/** The local path of a file:// URL inside the images folder, or undefined. Pure: tested. */
export function imagePath(target: string, images: string): string | undefined {
  if (!target.startsWith("file://")) return undefined;
  let p: string;
  try {
    p = fileURLToPath(target);
  } catch {
    return undefined;
  }
  const root = path.resolve(images) + path.sep;
  return path.resolve(p).startsWith(root) ? path.resolve(p) : undefined;
}

if (EMU !== undefined && SECRET !== undefined) {
  const real = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const local = IMAGES !== undefined ? imagePath(target, IMAGES) : undefined;
    if (local !== undefined) return new Response(fs.readFileSync(local), { status: 200 });
    const emu = emulatorUrl(target, EMU);
    if (emu === undefined) return real(input, init);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    // Only the method and the secret go to the emulator: the placeholder token and the body of the upstream do not.
    return real(emu, { method, headers: { authorization: `Bearer ${SECRET}` } });
  };
}
