// Light metadata of all operations for the CLI (no browser imports, fast start). The core table is generated from
// spec/openapi.yaml (src/optable.gen.ts, scripts/gen-optable.ts); the registry (src/registry.ts)
// joins the handlers to it by id. The optional compat layer adds its metadata
// through compat/src/meta.ts (exports compatMeta(): OpMeta[]; must stay light: no browser import).
import fs from "node:fs";
import path from "node:path";
import { CORE_META } from "./optable.gen.ts";
export type OpClass = "read" | "write" | "gate" | "session" | "by-flag";

export interface OpMeta {
  id: string;
  route: string;
  cls: OpClass;
  implemented: boolean;
  daemon: boolean;
  needsUrl: boolean;
}

// ".ts" from the sources, ".js" from the build (dist/).
const COMPAT_META_URL = new URL(
  `../compat/src/meta${path.extname(new URL(import.meta.url).pathname)}`,
  import.meta.url,
);
const compatMeta: OpMeta[] = fs.existsSync(COMPAT_META_URL)
  ? ((await import(COMPAT_META_URL.href)) as { compatMeta(): OpMeta[] }).compatMeta()
  : [];

export const OP_META: OpMeta[] = [...CORE_META, ...compatMeta];
