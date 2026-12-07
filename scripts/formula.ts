// What: sets the url and sha256 of the Homebrew formula (Formula/figma-headless-cli.rb) from the npm package tarball.
// The url is the npm registry tarball of the package.json version; the sha256 is of the tarball that `npm pack` makes
// from this tree (npm publish uploads the same tarball), or of the file given with --tarball (for example the tarball
// downloaded from the registry after the publish: `npm pack figma-headless-cli@<version>`).
// Usage: node scripts/formula.ts [--check] [--tarball <file.tgz>]   (npm run formula, npm run formula:check)
//   --check: write nothing; exit 1 when the formula has another url or sha256.
// Release: run `npm run formula` after the version bump and before `npm publish`; after the publish run
// `npm pack figma-headless-cli@<version>` in a temp folder and `node scripts/formula.ts --check --tarball <that file>`.
// Side effects: writes dist/ (build) and deletes <os temp>/figma-headless-cli-formula-<random>/; without --check
// writes Formula/figma-headless-cli.rb.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const FORMULA = path.join(root, "Formula", "figma-headless-cli.rb");

/** The registry tarball URL of a version (npm registry layout <name>/-/<name>-<version>.tgz). */
export function tarballUrl(name: string, version: string): string {
  return `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`;
}

/** The formula text with this url and sha256 (exactly one url line and one sha256 line, else an error). */
export function setFormula(text: string, url: string, sha256: string): string {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error(`not a sha256: ${sha256}`);
  const urlRe = /^ {2}url "[^"]*"$/m;
  const shaRe = /^ {2}sha256 "[^"]*"$/m;
  for (const [re, what] of [
    [urlRe, "url"],
    [shaRe, "sha256"],
  ] as const)
    if ((text.match(new RegExp(re.source, "gm")) ?? []).length !== 1)
      throw new Error(`the formula must have exactly one ${what} line`);
  return text.replace(urlRe, `  url "${url}"`).replace(shaRe, `  sha256 "${sha256}"`);
}

export function sha256File(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function packTarball(tmp: string): string {
  const build = spawnSync(process.execPath, [path.join(root, "scripts", "build.ts")], { cwd: root, encoding: "utf8" });
  if (build.status !== 0) throw new Error(`build failed: ${build.stderr.slice(-2000)}`);
  const env = { ...process.env, npm_config_cache: path.join(tmp, "npm-cache") };
  // --ignore-scripts: dist/ is built above; the tarball is the same as with prepack.
  const pack = spawnSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", tmp], {
    cwd: root,
    env,
    encoding: "utf8",
  });
  if (pack.status !== 0) throw new Error(`npm pack failed: ${pack.stderr.slice(-2000)}`);
  const info = (JSON.parse(pack.stdout.slice(pack.stdout.indexOf("["))) as { filename: string }[])[0];
  if (info === undefined) throw new Error("npm pack gave no JSON");
  return path.join(tmp, info.filename);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const ti = args.indexOf("--tarball");
  const given = ti >= 0 ? args[ti + 1] : undefined;
  if (ti >= 0 && given === undefined) throw new Error("--tarball needs a file");
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { name: string; version: string };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "figma-headless-cli-formula-"));
  try {
    const tarball = given !== undefined ? path.resolve(given) : packTarball(tmp);
    const sha = sha256File(tarball);
    const url = tarballUrl(pkg.name, pkg.version);
    const before = fs.readFileSync(FORMULA, "utf8");
    const after = setFormula(before, url, sha);
    console.log(`${path.basename(tarball)} sha256 ${sha}`);
    if (check) {
      if (before !== after) {
        console.error(`FAIL: ${path.relative(root, FORMULA)} has another url or sha256; run npm run formula.`);
        process.exitCode = 1;
      } else console.log(`ok: ${path.relative(root, FORMULA)} matches ${url}`);
    } else {
      fs.writeFileSync(FORMULA, after);
      console.log(`wrote ${path.relative(root, FORMULA)}: url ${url}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
