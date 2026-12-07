// What: generates the "Commands" table of README.md from spec/openapi.yaml: one row for each core operation with its
// id, its summary (the OpenAPI "summary" of the operation), and its CLI, HTTP and MCP forms. The table goes between the
// markers <!-- commands:start --> and <!-- commands:end --> of README.md, formatted by Prettier.
// Usage: node scripts/gen-readme-commands.ts [--check]   (npm run spec writes it; npm run spec:check runs --check)
// Side effects: writes README.md; with --check writes nothing and exits 1 when the table is not current.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as prettier from "prettier";
import { parse } from "yaml";

type Json = Record<string, unknown>;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readmePath = path.join(root, "README.md");
export const START = "<!-- commands:start -->";
export const END = "<!-- commands:end -->";

export interface CommandRow {
  id: string;
  summary: string;
  /** CLI words after "figma-headless-cli", with "URL" when the operation needs the file URL. */
  cli: string;
  /** HTTP route, or undefined when the operation does not run in the daemon (CLI only). */
  route: string | undefined;
  /** MCP tool name, or undefined when the operation is not an MCP tool. */
  mcp: string | undefined;
}

/** The rows of the table, in the order of the paths of the contract. */
export function rows(spec: string): CommandRow[] {
  const doc = parse(spec) as { paths: Record<string, { post: Json }>; components: { schemas: Record<string, Json> } };
  const resolve = (s: Json | undefined): Json | undefined => {
    const ref = s?.["$ref"];
    return typeof ref === "string" ? doc.components.schemas[ref.split("/").pop() ?? ""] : s;
  };
  return Object.entries(doc.paths).map(([route, item]) => {
    const op = item.post;
    const id = String(op["operationId"]);
    const summary = op["summary"];
    if (typeof summary !== "string" || summary.trim() === "")
      throw new Error(`${id} has no summary in spec/openapi.yaml: add @summary in spec/main.tsp`);
    const body = resolve(
      ((op["requestBody"] as Json | undefined)?.["content"] as Json | undefined)?.["application/json"] as
        Json | undefined,
    );
    const schema = resolve(body?.["schema"] as Json | undefined);
    const required = (s: Json | undefined): boolean =>
      ((s?.["required"] as string[] | undefined) ?? []).includes("url");
    const needsUrl =
      required(schema) || ((schema?.["allOf"] as Json[] | undefined) ?? []).some((x) => required(resolve(x)));
    const daemon = op["x-figma-headless-cli-daemon"] !== false;
    const words = route.split("/").filter((w) => w !== "");
    return {
      id,
      summary,
      cli: [...words, ...(needsUrl ? ["URL"] : [])].join(" "),
      route: daemon ? route : undefined,
      // compat/src/mcp.ts: the MCP server lists each daemon operation as the id with "_" for "." (mcpName).
      mcp: daemon ? id.replace(/\./g, "_") : undefined,
    };
  });
}

/** The Markdown table, formatted by Prettier with the config of the package. */
export async function table(spec: string): Promise<string> {
  const lines = [
    "| Command | What it does | CLI command words | HTTP | MCP |",
    "| --- | --- | --- | --- | --- |",
    ...rows(spec).map(
      (r) =>
        `| \`${r.id}\` | ${r.summary.replaceAll("|", "\\|")} | \`figma-headless-cli ${r.cli}\` | ${
          r.route !== undefined ? `\`POST ${r.route}\`` : "CLI only"
        } | ${r.mcp !== undefined ? `\`${r.mcp}\`` : "CLI only"} |`,
    ),
  ];
  const options = (await prettier.resolveConfig(readmePath)) ?? {};
  return (await prettier.format(lines.join("\n"), { ...options, parser: "markdown" })).trimEnd();
}

/** README text with the table between the markers replaced. */
export function apply(readme: string, tableText: string): string {
  const a = readme.indexOf(START);
  const b = readme.indexOf(END);
  if (a < 0 || b < a) throw new Error(`README.md has no ${START} ... ${END} block`);
  return `${readme.slice(0, a + START.length)}\n\n${tableText}\n\n${readme.slice(b)}`;
}

const isMain = process.argv[1] !== undefined && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const readme = fs.readFileSync(readmePath, "utf8");
  const next = apply(readme, await table(fs.readFileSync(path.join(root, "spec", "openapi.yaml"), "utf8")));
  if (process.argv.includes("--check")) {
    if (next !== readme) {
      console.error("The Commands table of README.md is not the table of spec/openapi.yaml. Run: npm run spec");
      process.exit(1);
    }
    console.log("The Commands table of README.md is current.");
  } else {
    fs.writeFileSync(readmePath, next);
    console.log("wrote the Commands table of README.md");
  }
}
