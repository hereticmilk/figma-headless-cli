// What: builds the JavaScript of the npm package into dist/ (Node does not strip TypeScript types under node_modules,
// so the package can not run the .ts sources). tsc emits src/, compat/src/ and figdiff/src/ with the relative import
// extensions rewritten to .js (tsconfig.build.json, no type check: `npm run typecheck` does that); then the files that
// the code reads at run time are copied with the same relative layout: spec/openapi.yaml and the pinned upstream tool
// list compat/upstream/tools-<version>/ (with its license). The build also
// includes the full OpenAPI contract for HTTP clients.
// Usage: node scripts/build.ts   (npm run build; npm pack runs it as prepack)
// Side effects: deletes and writes dist/ in the package folder.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fullContract, render } from "../compat/src/openapi.ts";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dist = path.join(root, "dist");
fs.rmSync(dist, { recursive: true, force: true });
execFileSync(
  process.execPath,
  [path.join(root, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.build.json"],
  {
    cwd: root,
    stdio: "inherit",
  },
);
const assets = [
  "spec/openapi.yaml",
  ...fs.readdirSync(path.join(root, "compat", "upstream")).map((d) => `compat/upstream/${d}`),
];
for (const a of assets) fs.cpSync(path.join(root, a), path.join(dist, a), { recursive: true });

const httpContract = path.join(dist, "compat", "spec", "openapi.full.yaml");
fs.mkdirSync(path.dirname(httpContract), { recursive: true });
fs.writeFileSync(httpContract, await render(fullContract()));

// A left .ts specifier would fail at run time in the package.
const bad: string[] = [];
const walk = (d: string): void => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (p.endsWith(".js") && /(?:from |import\()\s*["'`][^"'`]+\.ts["'`]/.test(fs.readFileSync(p, "utf8")))
      bad.push(path.relative(root, p));
  }
};
walk(dist);
if (bad.length > 0) {
  console.error(`build: .ts import specifiers left in ${bad.join(", ")}`);
  process.exit(1);
}
console.log(`build: dist/ ready (${assets.length} asset folders and files copied)`);
