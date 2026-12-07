// All operations: core (src/ops.ts), interface and gate operations (src/ui-ops.ts), and the optional compat layer
//. One entry per spec operation.
import fs from "node:fs";
import path from "node:path";
import { BINDINGS_OPS } from "./bindings.ts";
import { CliFailure } from "./errors.ts";
import { OP_META } from "./optable.ts";
import { CORE_OPS, type OpDef, type OpHandler } from "./ops.ts";
import { GATE_OPS, UI_OPS, UI_OPS_2 } from "./ui-ops.ts";

// ".ts" from the sources, ".js" from the build (dist/).
const COMPAT_URL = new URL(`../compat/src/ops${path.extname(new URL(import.meta.url).pathname)}`, import.meta.url);
async function loadCompat(): Promise<OpHandler[]> {
  if (!fs.existsSync(COMPAT_URL)) return [];
  try {
    return ((await import(COMPAT_URL.href)) as { COMPAT_OPS: OpHandler[] }).COMPAT_OPS;
  } catch (e) {
    // The compat layer has its own dependencies: say how to install them.
    if ((e as { code?: unknown }).code === "ERR_MODULE_NOT_FOUND")
      throw new Error(
        `figma-headless-cli: the compat layer needs its dependencies: run "npm ci" in the package folder (${(e as Error).message})`,
        { cause: e },
      );
    throw e;
  }
}
const compat: OpHandler[] = await loadCompat();

/**
 * Joins the handlers to the light table by id (the metadata is only in spec/openapi.yaml and the
 * compat tool list). Every operation of the table has one handler and every handler one operation; else the module
 * throws at load (a missing handler would else be a silent 404). A not implemented operation gets NOT_IMPLEMENTED.
 */
export function joinHandlers(meta: typeof OP_META, handlers: readonly OpHandler[]): OpDef[] {
  const byId = new Map<string, OpHandler>();
  for (const h of handlers) {
    if (byId.has(h.id)) throw new Error(`figma-headless-cli: two handlers for ${h.id}`);
    byId.set(h.id, h);
  }
  const ops = meta.map((m) => {
    const h = byId.get(m.id);
    if (h === undefined) throw new Error(`figma-headless-cli: no handler for ${m.id}`);
    byId.delete(m.id);
    return {
      ...m,
      run: m.implemented
        ? h.run
        : () => Promise.reject(new CliFailure("NOT_IMPLEMENTED", `${m.id} is not in this version.`)),
    };
  });
  if (byId.size > 0)
    throw new Error(`figma-headless-cli: handlers without an operation: ${[...byId.keys()].join(", ")}`);
  return ops;
}

export const OPS: OpDef[] = joinHandlers(OP_META, [
  ...CORE_OPS,
  ...BINDINGS_OPS,
  ...UI_OPS,
  ...UI_OPS_2,
  ...GATE_OPS,
  ...compat,
]);
