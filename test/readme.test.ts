// Docs test: README.md and llms.txt name only things that the code has. It reads the two files and compares each
// command line, option, operation id, error code, config field, environment variable and link with the code.
// It does not start a daemon or a browser (parseCli, loadConfig and the request schemas of the contract only).
import "./isolate.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { UPSTREAM_VERSION } from "../compat/src/classes.ts";
import { parseCli } from "../src/cli.ts";
import { loadConfig } from "../src/config.ts";
import { CliFailure, ERROR_CODES } from "../src/errors.ts";
import { OP_META } from "../src/optable.ts";
import { testRoot } from "../src/paths.ts";
import { doc } from "./openapi.ts";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), "utf8");
const guideNames = [
  "README.md",
  "docs/clients.md",
  "docs/operations.md",
  "docs/configuration.md",
  "docs/comparison.md",
];
const guides = guideNames.map((name) => [name, read(name)] as const);
const readme = guides.map(([, body]) => body).join("\n");
const llms = fs.existsSync(path.join(root, "llms.txt")) ? read("llms.txt") : "";

/** Example values of the docs: fake file keys (not keys of real files). */
const FAKE_KEYS = ["FileKeyAAAAAAAAAAAAAAA", "ZZZZZZZZZZZZZZZZZZZZZZ"] as const;
/** Placeholders of the docs (uppercase with underscores) and the value that a check uses for each. */
const PLACEHOLDERS: Record<string, string> = {
  FILE_KEY: FAKE_KEYS[0],
  BRANCH_KEY: FAKE_KEYS[1],
  CODE: "A1B2C3D4E5",
  SNAPSHOT_ID: "snap-20260101T000000Z-0123abcd",
  PORT: "40000",
  TOKEN: "t",
  PACKAGE_DIR: "/opt/figma-headless-cli",
};
/** Uppercase words in code font that are not error codes, placeholders or variables. */
const OTHER_UPPERCASE = ["POST", "JSON", "PNG", "FRAME", "COLOR", "HOME"];
/** Texts at the start of a SCRIPT_ERROR message (src/eval.ts). They are not error codes. */
const MESSAGE_PREFIXES = ["DESTRUCTIVE_REJECTED", "RESULT_TOO_LARGE"];
/** Words of the CLI that src/cli.ts runCli handles before parseCli. */
const RUN_CLI_WORDS = ["help", "--help", "serve"];
const CORE_GROUPS = "auth|session|file|plugin|variables|nodes|components|snapshot|version|bindings|branch|library";

type Json = Record<string, unknown>;
const addFormats = addFormatsModule as unknown as (a: Ajv2020) => Ajv2020;
const ajv = addFormats(new Ajv2020({ strict: false, allErrors: true }));
ajv.addSchema({ $id: "contract", components: doc["components"] });

/** Errors of an input against the request schema of the operation in the contract (limits, enums, unknown fields). */
function inputErrors(route: string, body: unknown): string[] {
  const post = (doc["paths"] as Record<string, Json>)[route]?.["post"] as Json | undefined;
  const content = (post?.["requestBody"] as Json | undefined)?.["content"] as Json | undefined;
  const schema = (content?.["application/json"] as Json | undefined)?.["schema"];
  if (schema === undefined) return [];
  const validate = ajv.compile(
    JSON.parse(JSON.stringify(schema).replaceAll('"#/components/', '"contract#/components/')) as Json,
  );
  if (validate(body)) return [];
  return (validate.errors ?? []).map((e) => `${e.instancePath} ${e.message ?? ""} ${JSON.stringify(e.params)}`);
}

function fenced(md: string): { lang: string; body: string }[] {
  return [...md.matchAll(/^```([a-z]*)\n([\s\S]*?)^```$/gm)].map((m) => ({ lang: m[1] ?? "", body: m[2] ?? "" }));
}

/** Inline code spans outside the fenced blocks. */
function spans(md: string): string[] {
  const prose = md.replace(/^```[a-z]*\n[\s\S]*?^```$/gm, "");
  return [...prose.matchAll(/`([^`\n]+)`/g)].map((m) => m[1] ?? "");
}

/** Splits one shell line into words: single quotes, double quotes with $VAR, a comment after "#". */
function shellWords(line: string, vars: Map<string, string>): string[] {
  const out: string[] = [];
  let cur = "";
  let has = false;
  let i = 0;
  const variable = (at: number): { text: string; length: number } => {
    const m = /^\$\{?([A-Z_]+)\}?/.exec(line.slice(at));
    const v = m?.[1] !== undefined ? vars.get(m[1]) : undefined;
    if (m === null || v === undefined) throw new Error(`a shell variable without an assignment in: ${line}`);
    return { text: v, length: m[0].length };
  };
  while (i < line.length) {
    const c = line[i] ?? "";
    if (c === "'") {
      const j = line.indexOf("'", i + 1);
      if (j < 0) throw new Error(`a single quote does not end in: ${line}`);
      cur += line.slice(i + 1, j);
      has = true;
      i = j + 1;
    } else if (c === '"') {
      i++;
      while (i < line.length && line[i] !== '"') {
        if (line[i] === "\\" && i + 1 < line.length) {
          cur += line[i + 1] ?? "";
          i += 2;
        } else if (line[i] === "$") {
          const v = variable(i);
          cur += v.text;
          i += v.length;
        } else {
          cur += line[i] ?? "";
          i++;
        }
      }
      if (i >= line.length) throw new Error(`a double quote does not end in: ${line}`);
      has = true;
      i++;
    } else if (c === "$") {
      const v = variable(i);
      cur += v.text;
      has = true;
      i += v.length;
    } else if (c === " " || c === "\t") {
      if (has) out.push(cur);
      cur = "";
      has = false;
      i++;
    } else if (c === "#" && !has) {
      break;
    } else {
      cur += c;
      has = true;
      i++;
    }
  }
  if (has) out.push(cur);
  return out;
}

/** The figma-headless-cli command lines of the sh blocks, as argument lists (placeholders replaced). */
function cliCommands(md: string, itemsFile: string): { line: string; argv: string[] }[] {
  const out: { line: string; argv: string[] }[] = [];
  for (const block of fenced(md).filter((b) => b.lang === "sh")) {
    // PWD: the shell sets it; an absolute --out path is built from it.
    const vars = new Map<string, string>([["PWD", path.join(testRoot(), "readme-pwd")]]);
    for (const raw of block.body.replace(/\\\n\s*/g, "").split("\n")) {
      const line = raw.trim();
      if (line === "IFS= read -r OWNER_APPROVAL < ./approval.txt || exit 1") {
        vars.set("OWNER_APPROVAL", "- Merge the `Spacing` branch");
        continue;
      }
      // A command substitution "$(...)" of an assignment gets a sample value (for example a commit id).
      const assign = /^([A-Z_]+)=(\S.*)$/.exec(line.replace(/\$\([^()]*\)/g, "abc1234"));
      if (assign !== null && shellWords(assign[2] ?? "", vars).length === 1) {
        vars.set(assign[1] ?? "", shellWords(assign[2] ?? "", vars)[0] ?? "");
        continue;
      }
      if (!/^(?:[A-Z_]+=\S+\s+)*(?:bin\/)?figma-headless-cli(?:\s|$)/.test(line)) continue;
      const words = shellWords(line, vars).filter((w) => !/^[A-Z_]+=/.test(w));
      const argv = words.slice(1).map((w) => {
        let v = w === "./items.json" ? itemsFile : w;
        for (const [name, value] of Object.entries(PLACEHOLDERS)) v = v.replaceAll(name, value);
        return v;
      });
      out.push({ line, argv });
    }
  }
  return out;
}

test("README: each figma-headless-cli command line of a shell block parses to a valid input of an operation", () => {
  // The items file of the write example: the JSON block of the README that shows its content.
  const items = fenced(readme).find((b) => b.lang === "json" && b.body.includes('"variable"'));
  assert.ok(items !== undefined, "no example of items.json");
  const itemsFile = path.join(testRoot(), `readme-items-${process.pid}.json`);
  fs.mkdirSync(path.dirname(itemsFile), { recursive: true });
  fs.writeFileSync(itemsFile, items.body);
  try {
    const commands = cliCommands(readme, itemsFile);
    assert.ok(commands.length >= 20, `only ${commands.length} command lines found`);
    for (const { line, argv } of commands) {
      if (RUN_CLI_WORDS.includes(argv[0] ?? "")) {
        const rest = argv.slice(1).join(" ");
        assert.ok(rest === "" || (argv[0] === "serve" && /^--idle \d+$/.test(rest)), line);
        continue;
      }
      let parsed: ReturnType<typeof parseCli>;
      try {
        parsed = parseCli(argv);
      } catch (e) {
        assert.fail(`${line} -> ${e instanceof CliFailure ? `${e.code}: ${e.message}` : String(e)}`);
      }
      assert.equal(parsed.op.implemented, true, line);
      // The input must also obey the contract of the operation (for example scale <= 4).
      assert.deepEqual(inputErrors(parsed.op.route, parsed.body), [], line);
    }
  } finally {
    fs.rmSync(itemsFile, { force: true });
  }
});

test("README: each option in code font is an option of the CLI", () => {
  const flags = new Set<string>();
  for (const s of spans(readme)) {
    const m = /^(--[a-z][a-z-]*)(?:[ =]|$)/.exec(s);
    if (m?.[1] !== undefined) flags.add(m[1]);
  }
  assert.ok(flags.size >= 15, `only ${flags.size} options found`);
  for (const flag of flags) {
    if (RUN_CLI_WORDS.includes(flag)) continue;
    // An unknown option gives "Unknown option" from parseArgs (strict). A known option gives another answer.
    let message = "";
    try {
      parseCli(["session", "status", flag]);
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    assert.doesNotMatch(message, /Unknown option/, flag);
  }
});

test("README: each operation id, tool name and MCP name in code font is an operation", () => {
  const ids = new Set(OP_META.filter((o) => o.implemented).map((o) => o.id));
  let checked = 0;
  for (const s of spans(readme)) {
    if (new RegExp(`^(${CORE_GROUPS})\\.[A-Za-z]+$`).test(s) || /^(figma|figjam|ds)_[a-z0-9_]+$/.test(s)) {
      assert.ok(ids.has(s), `${s} is not an operation`);
      checked++;
    } else if (new RegExp(`^(${CORE_GROUPS})_[A-Za-z]+$`).test(s)) {
      // MCP name of a core operation: the id with "_" for "." (compat/src/mcp.ts mcpName).
      assert.ok(ids.has(s.replace("_", ".")), `${s} is not the MCP name of an operation`);
      checked++;
    }
  }
  assert.ok(checked >= 30, `only ${checked} names found`);
});

test("README: the operation counts are the counts of the operation table", () => {
  const m =
    /(\d+) operations: (\d+) core operations, the (\d+) tools of figma-console-mcp ([\d.]+) and (\d+) own tools/.exec(
      readme,
    );
  assert.ok(m !== null, "no sentence with the operation counts");
  const bridge = OP_META.filter((o) => o.route.startsWith("/tools/"));
  const own = bridge.filter((o) => o.id.startsWith("figma_cli_"));
  assert.deepEqual(m.slice(1), [
    String(OP_META.length),
    String(OP_META.length - bridge.length),
    String(bridge.length - own.length),
    UPSTREAM_VERSION,
    String(own.length),
  ]);
  const node = /Node\.js (\d+) or later/.exec(readme);
  const engines = (JSON.parse(read("package.json")) as { engines: { node: string } }).engines.node;
  assert.equal(`>=${node?.[1] ?? "?"}.0.0`, engines);
});

test("README: each uppercase name in code font is an error code, a variable, a placeholder or a listed word", () => {
  const sources = ["src", "compat/src", "bin", "scripts"]
    .flatMap((dir) =>
      fs
        .readdirSync(path.join(root, dir), { recursive: true, encoding: "utf8" })
        .map((f) => path.join(root, dir, f))
        .filter((f) => fs.statSync(f).isFile()),
    )
    .map((f) => fs.readFileSync(f, "utf8"))
    .join("\n");
  const codes: readonly string[] = ERROR_CODES;
  let errorCodes = 0;
  for (const s of new Set(spans(readme))) {
    if (!/^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$/.test(s) || s.length < 4) continue;
    if (codes.includes(s)) errorCodes++;
    else if (MESSAGE_PREFIXES.includes(s)) assert.ok(read("src/eval.ts").includes(`${s}:`), s);
    else if (/^(FIGMA|XDG)_/.test(s)) assert.ok(sources.includes(`"${s}"`), `${s} is not read by the code`);
    else assert.ok(s in PLACEHOLDERS || OTHER_UPPERCASE.includes(s), `${s} is not an error code`);
  }
  assert.ok(errorCodes >= 12, `only ${errorCodes} error codes found`);
  // Every FIGMA_ variable of the text, also inside the code blocks.
  for (const v of new Set(readme.match(/\bFIGMA_[A-Z0-9_]+\b/g) ?? []))
    assert.ok(sources.includes(`"${v}"`), `${v} is not read by the code`);
  for (const p of MESSAGE_PREFIXES) assert.ok(!codes.includes(p), `${p} is an error code now: change the README`);
});

test("README: the config example loads, and the field table has each config field", () => {
  const example = fenced(readme).find((b) => b.lang === "json" && b.body.includes('"workFiles"'));
  assert.ok(example !== undefined, "no config example");
  const dir = path.join(testRoot(), `readme-config-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const file = path.join(dir, "config.json");
    fs.writeFileSync(file, example.body);
    const cfg = loadConfig({ HOME: dir, FIGMA_HEADLESS_CLI_CONFIG: file });
    assert.equal(cfg.file, fs.realpathSync(file));
    assert.deepEqual(
      cfg.workFiles.map((w) => w.key),
      [FAKE_KEYS[0]],
    );
    // The accepted fields: the FIELDS set of src/config.ts.
    const set = /const FIELDS = new Set\(\[([\s\S]*?)\]\)/.exec(read("src/config.ts"));
    const accepted = [...(set?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1] ?? "").sort();
    const table = [...readme.matchAll(/^\| `([$A-Za-z]+)` +\| /gm)].map((m) => m[1] ?? "");
    const documented = table.filter((f) => accepted.includes(f)).sort();
    assert.deepEqual(documented, accepted);
    const inExample = Object.keys(JSON.parse(example.body) as Record<string, unknown>).sort();
    assert.deepEqual(
      inExample,
      accepted.filter((f) => f !== "$schema"),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  for (const b of fenced(readme).filter((x) => x.lang === "json"))
    assert.doesNotThrow(() => JSON.parse(b.body) as unknown);
});

/** GitHub anchor of a heading text. */
function anchor(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/`/g, "")
    .replace(/[^a-z0-9 _-]/g, "")
    .trim()
    .replace(/ /g, "-");
}

function assertLinks(name: string, md: string): number {
  const anchors = new Set([...md.matchAll(/^#{1,6} (.+)$/gm)].map((m) => anchor(m[1] ?? "")));
  let n = 0;
  for (const m of md.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g)) {
    const target = m[1] ?? "";
    if (/^https:\/\//.test(target)) continue;
    assert.doesNotMatch(target, /^[a-z]+:/, `${name}: ${target}`);
    if (target.startsWith("#")) {
      assert.ok(anchors.has(target.slice(1)), `${name}: no heading for ${target}`);
      continue;
    }
    const file = path.resolve(root, path.dirname(name), target.split("#")[0] ?? "");
    assert.ok(fs.statSync(file, { throwIfNoEntry: false })?.isFile(), `${name}: ${target} does not exist`);
    const fragment = target.split("#")[1];
    if (fragment) {
      const headings = [...fs.readFileSync(file, "utf8").matchAll(/^#{1,6} (.+)$/gm)];
      assert.ok(
        headings.some((h) => anchor(h[1] ?? "") === fragment),
        `${name}: no heading for ${target}`,
      );
    }
    // Build output (docs/REFERENCE.md, dist/) is not in the repository: a link to it would be dead there.
    assert.notEqual(spawnSync("git", ["check-ignore", "-q", file], { cwd: root }).status, 0, `${name}: ${target}`);
    n++;
  }
  return n;
}

test("README and llms.txt: each relative link names a file of the repository, each anchor a heading", () => {
  for (const [name, body] of guides) assertLinks(name, body);
  assert.ok(assertLinks("README.md", read("README.md")) >= 5);
  assert.ok(assertLinks("llms.txt", llms) >= 6);
});

test("llms.txt: the format of llmstxt.org (H1, blockquote, notes, H2 sections with link lists)", () => {
  const lines = llms.split("\n");
  assert.match(lines[0] ?? "", /^# \S/, "line 1 must be the H1");
  assert.equal(lines.filter((l) => /^# /.test(l)).length, 1, "one H1 only");
  const afterTitle = lines.slice(1).findIndex((l) => l.trim() !== "") + 1;
  assert.match(lines[afterTitle] ?? "", /^> \S/, "a blockquote must follow the H1");
  const firstH2 = lines.findIndex((l) => /^## /.test(l));
  assert.ok(firstH2 > afterTitle, "no H2 section");
  const sections = lines.slice(firstH2).filter((l) => /^## /.test(l));
  assert.ok(sections.length >= 2);
  assert.equal(new Set(sections).size, sections.length, "an H2 name is used two times");
  // In an H2 section: an optional summary paragraph, then only link items "- [name](url): notes".
  let items = 0;
  for (const l of lines.slice(firstH2)) {
    if (!l.startsWith("- ")) continue;
    assert.match(l, /^- \[[^\]]+\]\([^)\s]+\)(: \S.*)?$/, l);
    items++;
  }
  assert.ok(items >= 6, `only ${items} link items`);
  assert.doesNotMatch(lines.slice(firstH2).join("\n"), /^#{3,} /m, "no subheading in an H2 section");
});

test("README and llms.txt: no internal value (decision id, internal path, message id, real file key)", () => {
  for (const [name, text] of [...guides, ["llms.txt", llms]] as const) {
    assert.doesNotMatch(text, /\bD-0\d\d\b|\.context[/]|\.agent-runs|\.tooling[/]|msg_[0-9a-f]{6}|~\/Developer/, name);
    for (const key of text.match(/\b[A-Za-z0-9]{22}\b/g) ?? [])
      assert.ok((FAKE_KEYS as readonly string[]).includes(key), `${name}: ${key} looks like a file key`);
  }
});

test("comparison: README and llms.txt link it; it has the date of the check, the table and https sources", () => {
  assert.match(read("README.md"), /\]\(docs\/comparison\.md\)/, "README.md must link docs/comparison.md");
  assert.match(llms, /^- \[[^\]]+\]\(docs\/comparison\.md\): \S/m, "llms.txt must list docs/comparison.md");
  const md = read("docs/comparison.md");
  assert.match(md, /checked\b[^.]*\b\d{4}-\d{2}-\d{2}\b/, "no date of the check");
  const header = md.split("\n").find((l) => l.startsWith("| Tool "));
  assert.ok(header !== undefined, "no comparison table");
  const columns = header
    .split("|")
    .map((c) => c.trim())
    .filter((c) => c !== "");
  assert.equal(columns.length, 16, `columns: ${columns.join(", ")}`);
  const rows = md.split("\n").filter((l) => /^\| \S/.test(l) && !l.startsWith("| Tool ") && !l.startsWith("| -"));
  for (const tool of [
    "figma-headless-cli",
    "figma-console-mcp",
    "Figma MCP server",
    "Framelink",
    "Talk to Figma",
    "figma-use",
    "silships/figma-cli",
    "REST API",
    "Plugin API",
  ])
    assert.ok(
      rows.some((r) => (r.split("|")[1] ?? "").includes(tool)),
      `no row for ${tool}`,
    );
  for (const r of rows) assert.equal(r.split("|").length - 2, columns.length, r);
  const sources = md.slice(md.indexOf("\n## Sources"));
  assert.ok(sources.length > 20, "no Sources section");
  const urls = [...sources.matchAll(/\]\((\S+?)\)/g)].map((m) => m[1] ?? "");
  assert.ok(urls.length >= 9, `only ${urls.length} sources`);
  for (const u of urls) assert.match(u, /^https:\/\//, u);
  // Each reference [n] in the text has a source with that number.
  const numbers = new Set([...sources.matchAll(/^(\d+)\. /gm)].map((m) => m[1]));
  for (const m of md.slice(0, md.indexOf("\n## Sources")).matchAll(/\[(\d+)\](?!\()/g))
    assert.ok(numbers.has(m[1]), `no source [${m[1] ?? ""}]`);
});

test("the npm package declares project links and ships the documentation index", () => {
  const pkg = JSON.parse(read("package.json")) as {
    repository: { url: string };
    homepage: string;
    bugs: { url: string };
    files: string[];
  };
  const url = "https://github.com/hereticmilk/figma-headless-cli";
  assert.equal(pkg.repository?.url, `git+${url}.git`);
  assert.equal(pkg.homepage, `${url}#readme`);
  assert.equal(pkg.bugs?.url, `${url}/issues`);
  assert.ok(pkg.files.includes("llms.txt"));
  // README.md links docs/comparison.md, so the package ships it.
  assert.ok(pkg.files.includes("docs/comparison.md"));
});

test("docs: restMode, FIGMA_HEADLESS_CLI_REST_MODE, raw and --raw are documented, and the code accepts them", () => {
  for (const name of [
    "`restMode`",
    "`FIGMA_HEADLESS_CLI_REST_MODE`",
    "`--raw`",
    '"raw": true',
    "docs/NO-TOKEN.md",
    "docs/COMPACT.md",
  ])
    assert.ok(readme.includes(name), `the docs do not name ${name}`);
  const dir = path.join(testRoot(), `readme-rest-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const file = path.join(dir, "config.json");
    for (const mode of ["auto", "token", "no-token"]) {
      fs.writeFileSync(file, JSON.stringify({ restMode: mode }));
      assert.equal(loadConfig({ HOME: dir, FIGMA_HEADLESS_CLI_CONFIG: file }).restMode, mode);
    }
    assert.equal(
      loadConfig({ HOME: dir, FIGMA_HEADLESS_CLI_CONFIG: file, FIGMA_HEADLESS_CLI_REST_MODE: "auto" }).restMode,
      "auto",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const p = parseCli(["variables", "list", `https://www.figma.com/design/${FAKE_KEYS[0]}/`, "--raw"]);
  assert.equal(p.body["raw"], true);
  assert.deepEqual(
    inputErrors("/variables/list", { url: `https://www.figma.com/design/${FAKE_KEYS[0]}/`, raw: true }),
    [],
  );
  assert.deepEqual(inputErrors("/tools/figma_get_file_data", { raw: true }), []);
});

// A curl example put the daemon token in the arguments of curl; on a shared machine
// other local users can read process arguments. The examples give the header on stdin (curl -H @-).
test("docs: no curl example puts the daemon token in its arguments", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  for (const f of ["README.md", "docs/START.md", "docs/clients.md", "docs/operations.md", "docs/configuration.md"]) {
    const text = fs.readFileSync(path.join(root, f), "utf8");
    assert.doesNotMatch(text, /-H\s+"Authorization: Bearer \$/, f);
  }
});

// The agent skill let an agent confirm a gate in the test folder or a scratch file
// right after the plan, without the owner (docs/operations.md: do not confirm before the owner approves the plan).
test("skill: every gate confirm waits for the owner's approval of the plan", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const text = fs.readFileSync(path.join(root, "skills/figma-headless-cli/SKILL.md"), "utf8");
  assert.match(text, /Show the plan to the owner and wait for the approval, also in the test folder or a scratch file/);
  assert.doesNotMatch(text, /In the test folder or a scratch file, confirm with/);
});

// README.md is for users: the tagline, the independence line, the MCP setup and the install line must name the real
// package and its MCP command, and the Commands table must be the table of the contract (scripts/gen-readme-commands.ts).
const ownReadme = read("README.md");
const pkg = JSON.parse(read("package.json")) as {
  name: string;
  bin: Record<string, string>;
  engines: { node: string };
};

test("README: tagline, independence line, install line and requirements", () => {
  const lines = ownReadme.split("\n");
  assert.equal(lines[0], "# figma-headless-cli");
  // The tagline of the owner (2026-12-09): one line; the old second line "No plugin. No desktop app." is gone.
  assert.ok(lines.includes("**Headless Figma automation for CI, scripts, and agents.**"), "the tagline");
  assert.ok(!lines.includes("No plugin. No desktop app."), "no old second tagline line");
  assert.match(
    ownReadme,
    /figma-headless-cli is an independent project\. It is not affiliated with or endorsed by Figma\./,
  );
  assert.doesNotMatch(ownReadme, /Developer Terms|terms of (service|use)/i, "nothing about Figma terms");
  assert.doesNotMatch(
    ownReadme.replace(/^```[a-z]*\n[\s\S]*?^```$/gm, "").replace(/<!--|`[^`\n]*`/g, ""),
    /!/,
    "no exclamation marks",
  );
  const install = fenced(ownReadme).filter((b) => b.lang === "sh" && /^npm i -g /m.test(b.body));
  assert.equal(install.length, 1, "one install block");
  assert.equal(install[0]?.body.trim(), `npm i -g ${pkg.name}`);
  const brew = fenced(ownReadme).filter((b) => b.lang === "sh" && /^brew install /m.test(b.body));
  assert.equal(brew[0]?.body.trim(), `brew install hereticmilk/tap/${pkg.name}`, "the Homebrew install line");
  assert.doesNotMatch(ownReadme, /coming later/i);
  const node = /Node\.js (\d+) or later/.exec(ownReadme);
  assert.equal(`>=${node?.[1] ?? "?"}.0.0`, pkg.engines.node);
  // The H2 order of the owner's skeleton.
  const h2 = [...ownReadme.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(h2, [
    "Use with your agent",
    "Install",
    "Sign in",
    "Automate from scripts and CI",
    "Features",
    "Not supported",
    "Commands",
    "Docs",
    "Compare",
    "License",
  ]);
});

test("README: the MCP setup of Claude Code, Codex and Cursor starts the MCP command of the package", () => {
  const mcpBin = Object.keys(pkg.bin).find((b) => b.endsWith("-mcp"));
  assert.ok(
    mcpBin !== undefined && fs.existsSync(path.join(root, pkg.bin[mcpBin] ?? "")),
    "the MCP bin of package.json",
  );
  const setup = ownReadme.slice(ownReadme.indexOf("## Use with your agent"), ownReadme.indexOf("## Install"));
  const sh = fenced(setup).filter((b) => b.lang === "sh");
  const commands = sh.flatMap((b) => b.body.split("\n")).filter((l) => l.trim() !== "" && !l.startsWith("#"));
  // Claude Code: claude mcp add [options] <name> -- <command>; Codex: codex mcp add <NAME> -- <COMMAND>.
  assert.deepEqual(commands, [`claude mcp add ${pkg.name} -- ${mcpBin}`, `codex mcp add ${pkg.name} -- ${mcpBin}`]);
  const cursor = fenced(setup).filter((b) => b.lang === "json");
  assert.equal(cursor.length, 1, "one Cursor config");
  assert.match(setup, /`~\/\.cursor\/mcp\.json`/);
  const servers = (JSON.parse(cursor[0]?.body ?? "{}") as { mcpServers: Record<string, Json> }).mcpServers;
  assert.deepEqual(servers, { [pkg.name]: { type: "stdio", command: mcpBin } });
});

test("README: the Commands table is the table of spec/openapi.yaml", async () => {
  const gen = await import("../scripts/gen-readme-commands.ts");
  const spec = read("spec/openapi.yaml");
  assert.equal(gen.apply(ownReadme, await gen.table(spec)), ownReadme, "run: npm run spec");
  const { contractTools } = await import("../compat/src/mcp.ts");
  const mcp = new Map(contractTools().map((t) => [t.id, t.name]));
  const rows = gen.rows(spec);
  assert.deepEqual(
    rows.map((r) => r.id).sort(),
    OP_META.filter((o) => !o.route.startsWith("/tools/"))
      .map((o) => o.id)
      .sort(),
  );
  for (const r of rows) {
    const meta = OP_META.find((o) => o.id === r.id);
    assert.ok(meta !== undefined, r.id);
    // "URL" in the CLI form exactly when the operation needs the file URL (src/optable.gen.ts).
    const words = r.cli.split(" ");
    assert.equal(words.at(-1) === "URL", meta.needsUrl, r.cli);
    // The CLI words name this operation: the rule of src/cli.ts opIdFromWords (the id, or group.word with
    // a dashed word for a capital letter), then parseCli, which may only refuse a missing input (never "Unknown command").
    const [a = "", b = ""] = words;
    const camel = b.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
    assert.ok(r.id === a || r.id === `${a}.${camel}`, r.cli);
    const argv = words.map((w) => (w === "URL" ? `https://www.figma.com/design/${FAKE_KEYS[0]}/` : w));
    try {
      assert.equal(parseCli(argv).op.id, r.id, r.cli);
    } catch (e) {
      assert.ok(e instanceof CliFailure && e.code === "USAGE", String(e));
      assert.doesNotMatch(e.message, /Unknown command|needs a URL/, r.cli);
    }
    assert.equal(r.route, meta.daemon ? meta.route : undefined, r.id);
    assert.equal(r.mcp, mcp.get(r.id), r.id);
  }
  // The CLI column has no parameters: the text above the table links the contract that has them.
  const intro = ownReadme.slice(ownReadme.indexOf("## Commands"), ownReadme.indexOf(gen.START));
  assert.match(
    intro,
    /command words only: the parameters of each command are in the \[core API contract\]\(spec\/openapi\.yaml\)/,
  );
  // The screenshot without a node captures the visible area of the editor (src/ops.ts page.screenshot), not the page.
  assert.match(rows.find((r) => r.id === "screenshot")?.summary ?? "", /visible area/);
  // bindings.clean removes only the kinds and fields that it supports (src/bindings.ts skipReason); the gaps are in
  // docs/operations.md, Known limitations.
  assert.match(rows.find((r) => r.id === "bindings.clean")?.summary ?? "", /of the supported kinds/);
  // The kinds enum of bindings.clean in the contract is the list that the handler accepts (src/bindings.ts
  // CLEANABLE_KINDS): a contract that accepted old-collection gave USAGE from the handler.
  const { CLEANABLE_KINDS } = await import("../src/bindings.ts");
  const post = (doc["paths"] as Record<string, Json>)["/bindings/clean"]?.["post"] as Json;
  const schema = JSON.stringify(post["requestBody"]);
  const ref = /"kinds":\{"type":"array","items":\{"\$ref":"#\/components\/schemas\/([A-Za-z]+)"/.exec(schema);
  assert.ok(ref !== null, schema.slice(0, 300));
  const kindsEnum = ((doc["components"] as Json)["schemas"] as Record<string, Json>)[ref[1] ?? ""]?.["enum"];
  assert.deepEqual([...(kindsEnum as string[])].sort(), [...CLEANABLE_KINDS].sort());
  assert.match(
    read("docs/operations.md"),
    /`bindings clean` does not remove every binding that `bindings audit` finds/,
  );
  // Each CLI word pair maps to its own operation: a wrong pair gives "Unknown command".
  assert.throws(() => parseCli(["variables", "set-value"]), /Unknown command/);
});

test("README: each cell of the Features table agrees with docs/comparison.md", () => {
  const cmp = read("docs/comparison.md");
  const cells = (line: string): string[] =>
    line
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
  const cmpHeader = cells(cmp.split("\n").find((l) => l.startsWith("| Tool ")) ?? "");
  const cmpRows = cmp
    .split("\n")
    .filter((l) => /^\| \S/.test(l) && !l.startsWith("| Tool ") && !l.startsWith("| -"))
    .map(cells);
  const section = ownReadme.slice(ownReadme.indexOf("## Features"), ownReadme.indexOf("## Not supported"));
  const date = /checked the other tools on (\d{4}-\d{2}-\d{2})/.exec(section);
  assert.ok(date !== null && cmp.includes(`We checked the facts on ${date[1] ?? ""}`), "the date of the check");
  assert.match(section, /\]\(docs\/comparison\.md\)/);
  const lines = section.split("\n").filter((l) => l.startsWith("| "));
  const header = cells(lines[0] ?? "");
  assert.equal(header[0], "Feature");
  const tools = header.slice(1);
  assert.equal(tools[0], "figma-headless-cli");
  // README column -> the row of docs/comparison.md (its first cell starts with this name).
  const cmpRowOf = (tool: string): string[] => {
    const name = tool === "Figma MCP server" ? "Figma MCP server (official)" : tool;
    const row = cmpRows.find((r) => (r[0] ?? "").startsWith(name));
    assert.ok(row !== undefined, `no row for ${tool} in docs/comparison.md`);
    return row;
  };
  // README feature -> the column of docs/comparison.md.
  const column: Record<string, string> = {
    "Library publish and unpublish": "Publish, unpublish, accept updates",
    "Accept library updates": "Publish, unpublish, accept updates",
    "Branch merge": "Branch merge",
    "Version restore": "Version restore",
    "Writes to files": "Writes",
    "Variables, read and write": "Variables",
    "File snapshots (save the state of pages before a change)": "Snapshots",
    "Compare snapshots, branches and the live file, with Inspect-style output": "Compare",
    "Compact output for agents": "Compact output",
  };
  const features = lines.slice(2).map(cells);
  // The rows that the owner requires (positioning.md, Features section), each exactly once.
  for (const required of [
    "Writes with no Figma Desktop, plugin or window",
    "Writes from your own scripts and CI, headless",
  ])
    assert.equal(features.filter((f) => f[0] === required).length, 1, `row "${required}"`);
  // About 10-13 rows: positioning.md of the landing page.
  assert.ok(features.length >= 10 && features.length <= 13, `${features.length} rows`);
  let compared = 0;
  for (const f of features) {
    const name = f[0] ?? "";
    for (const [i, tool] of tools.entries()) {
      const value = f[i + 1] ?? "";
      // Plain cells only (owner, 2026-12-08): the caveats are in the docs, for example docs/NO-TOKEN.md.
      assert.match(value, /^(Yes|No|Partial)$/, `${name} / ${tool}`);
      const row = cmpRowOf(tool);
      const at = (col: string): string => {
        const k = cmpHeader.indexOf(col);
        assert.ok(k >= 0, col);
        return row[k] ?? "";
      };
      let fact: string | undefined;
      if (column[name] !== undefined) {
        const at = cmpHeader.indexOf(column[name]);
        assert.ok(at >= 0, column[name]);
        fact = row[at];
      } else if (name === "CLI") fact = /\bCLI\b/.test(at("Interfaces")) ? "Yes" : "No";
      else if (name === "Writes with no Figma Desktop, plugin or window")
        // "Where figma-headless-cli is better", bullet 1: each other writer needs Figma Desktop, a plugin or a window.
        fact =
          /^No\b/.test(at("Writes")) ||
          /^Yes\b/.test(at("Needs Figma Desktop")) ||
          /^(Yes|Only)\b/.test(at("Needs a plugin")) ||
          /^No\b/.test(at("Runs headless"))
            ? "No"
            : /^Yes\b/.test(at("Runs headless"))
              ? "Yes"
              : `Partial: ${at("Writes")}`;
      else if (name === "Writes from your own scripts and CI, headless")
        // "Where figma-headless-cli is better", bullet 2: a tool that does not write, or needs Figma Desktop, a plugin
        // or a window, is No. A tool that accepts only the clients of the Figma MCP catalog is Partial: a script or a
        // CI job reaches it only through such a client, not directly.
        fact =
          /^No\b/.test(at("Writes")) ||
          /^Yes\b/.test(at("Needs Figma Desktop")) ||
          /^(Yes|Only)\b/.test(at("Needs a plugin")) ||
          /^No\b/.test(at("Runs headless"))
            ? "No"
            : /\bFigma MCP catalog\b/.test(at("Writes"))
              ? "Partial: only through a client from the Figma MCP catalog"
              : /^Yes\b/.test(at("Runs headless"))
                ? "Yes"
                : `Partial: ${at("Writes")}`;
      else if (name === "A version before each batch of writes")
        // "Where figma-headless-cli is better", bullet 4: no other tool states that it saves a version before a write.
        fact = /\bversion before\b/i.test(at("Safety steps")) ? "Yes" : "No";
      assert.ok(fact !== undefined, `${name}: no source in docs/comparison.md`);
      compared++;
      const no = /^(No\b|Not found)/.test(fact);
      if (value.startsWith("No")) assert.ok(no, `${name} / ${tool}: README No, comparison "${fact}"`);
      else assert.ok(!no, `${name} / ${tool}: README ${value}, comparison "${fact}"`);
      if (value.startsWith("Yes"))
        assert.match(fact, /^(Yes|Read and write)\b/, `${name} / ${tool}: README Yes, comparison "${fact}"`);
      // Partial: a limited form, or a "Yes" that the source limits ("Remote server only").
      if (value === "Partial")
        assert.ok(!/^(Yes|Read and write)\b/.test(fact) || /\bonly\b/.test(fact), `${name} / ${tool}: "${fact}"`);
    }
  }
  assert.equal(compared, features.length * tools.length, "each cell has a source");
  // The caveat of the plain "Yes" for accepting library updates: docs/NO-TOKEN.md names the token need.
  assert.match(read("docs/NO-TOKEN.md"), /\| `library\.acceptUpdates` +\| \*\*`NEEDS_TOKEN`\*\*/);
  // First the rows where no other tool has a full Yes (figma-headless-cli: Yes).
  const first = features.findIndex((f) => f.slice(2).some((c) => c.startsWith("Yes")));
  assert.ok(first >= 5, "the rows where only figma-headless-cli has Yes come first");
  for (const f of features.slice(0, first)) assert.match(f[1] ?? "", /^Yes/, f[0] ?? "");
  for (const f of features.slice(first))
    assert.ok(
      f.slice(2).some((c) => c.startsWith("Yes")),
      f[0] ?? "",
    );
});

// The owner wants the README to show capabilities and benefits; the commands, flags and gotchas are in docs/.
// A multi-step CI script in the README planned a publish after a failed write and reused one rollback version.
test("README: the scripts and CI section lists benefits with links to the docs, no commands", () => {
  const section = ownReadme.slice(
    ownReadme.indexOf("## Automate from scripts and CI"),
    ownReadme.indexOf("## Features"),
  );
  assert.equal(fenced(section).length, 0, "no command block");
  const items = section.split("\n").filter((l) => l.startsWith("- "));
  assert.ok(items.length >= 3 && items.length <= 4, `${items.length} lines`);
  for (const l of items) assert.match(l, /^- \*\*[^*]+\*\*: .+\]\(docs\/[^)]+\)\.$/, l);
  assert.doesNotMatch(section, /--[a-z]/, "no flags");
});

// The tool can not prove that a person approved a gate: it records the owner words that the caller gives
// (src/ui-ops.ts assertOwnerWord). The text must not promise that the tool waits for a person.
test("README and landing text do not promise that the tool waits for a person", () => {
  const site = path.join(root, "..", "figma-headless-cli-site", "website.md");
  const texts = [ownReadme, ...(fs.existsSync(site) ? [fs.readFileSync(site, "utf8")] : [])];
  for (const t of texts) {
    assert.doesNotMatch(t, /waits for a person|after a person approves/);
    // The README and the landing text show capabilities; the exact confirmation and protection rules are in
    // docs/operations.md (Gate, Protected files) and docs/configuration.md. A detailed claim here was wrong twice.
    assert.doesNotMatch(t, /need a plan and a confirmation code|the caller gives it|nothing changes until you name/);
    assert.match(
      t,
      /\*\*Two-step actions\*\*: publish, merge, restore and other UI actions run as a plan and a confirmation, with a version saved first\./,
    );
    assert.match(
      t,
      /\*\*Protected files\*\*: mark files that the tool changes only with an explicit opt-in, or not at all\./,
    );
    assert.doesNotMatch(t, /version saved before its changes|before every change/);
    assert.match(t, /version saved before each batch of edits to a file/);
  }
});

// A "|" in a summary split its row of the Commands table into more cells.
test("the Commands table generator escapes | in a summary", async () => {
  const gen = await import("../scripts/gen-readme-commands.ts");
  const spec = read("spec/openapi.yaml").replace(
    "summary: List the local variables.",
    "summary: List the local | remote variables.",
  );
  assert.notEqual(spec, read("spec/openapi.yaml"), "the sample summary is in the contract");
  const row = (await gen.table(spec)).split("\n").find((l) => l.includes("`variables.list`"));
  assert.ok(row !== undefined);
  assert.equal(row.replaceAll("\\|", "").split("|").length - 2, 5, row);
});
