// Validates saved CLI outputs (JSON files) against the emitted OpenAPI schema of their command.
// Usage: node scripts/validate-output.ts <out1.json> [out2.json ...]. Side effects: none. Exit 1 if one file is invalid.
import fs from "node:fs";
import { validateOutput } from "../test/openapi.ts";

let bad = 0;
for (const f of process.argv.slice(2)) {
  const v = JSON.parse(fs.readFileSync(f, "utf8")) as { command: string };
  const errs = validateOutput(v.command, v);
  console.log(
    `${errs.length === 0 ? "VALID  " : "INVALID"} ${v.command} ${f.split("/").pop() ?? f}${errs.length ? ` ${errs.join("; ")}` : ""}`,
  );
  if (errs.length > 0) bad++;
}
process.exit(bad > 0 ? 1 : 0);
