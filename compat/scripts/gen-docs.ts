// Writes docs/REFERENCE.md from the merged contract. Usage: node compat/scripts/gen-docs.ts
// Side effects: writes the file (formatted with the Prettier config of the package).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { format } from "prettier";
import { buildReference } from "../src/reference.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
export const REFERENCE = path.join(here, "..", "..", "docs", "REFERENCE.md");
fs.mkdirSync(path.dirname(REFERENCE), { recursive: true });
fs.writeFileSync(REFERENCE, await format(buildReference(), { parser: "markdown", printWidth: 120 }));
console.log(`WROTE ${REFERENCE}`);
