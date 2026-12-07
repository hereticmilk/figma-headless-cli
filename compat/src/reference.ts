// The full reference of all daemon operations (core and bridge-compatible), generated from the merged contract
// compat/spec/openapi.full.yaml. Output: docs/REFERENCE.md (test/docs.test.ts checks that it is current).
import { contractTools, mcpName } from "./mcp.ts";
import { OWN_TOOLS } from "./own-tools.ts";

const OWN = new Set(OWN_TOOLS.map((t) => t.name));

type Json = Record<string, unknown>;

function typeOf(s: Json): string {
  if (Array.isArray(s["enum"])) return (s["enum"] as unknown[]).map((v) => JSON.stringify(v)).join(" \\| ");
  if (s["const"] !== undefined) return JSON.stringify(s["const"]);
  const t = s["type"];
  if (Array.isArray(t)) return t.join(" \\| ");
  if (t === "array") return `${typeOf((s["items"] as Json | undefined) ?? {})}[]`;
  if (typeof t === "string") return t;
  if (Array.isArray(s["anyOf"])) return (s["anyOf"] as Json[]).map(typeOf).join(" \\| ");
  if (Array.isArray(s["oneOf"])) return (s["oneOf"] as Json[]).map(typeOf).join(" \\| ");
  return "any";
}

function cell(text: unknown, max = 160): string {
  const s = (typeof text === "string" ? text : text === undefined || text === null ? "" : JSON.stringify(text))
    .replace(/\s+/g, " ")
    .replace(/\|/g, "\\|")
    .trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function buildReference(doc?: Json): string {
  const tools = contractTools(doc);
  const out: string[] = [
    "# figma-headless-cli reference",
    "",
    "Generated from `compat/spec/openapi.full.yaml` by `node compat/scripts/gen-docs.ts`. Do not edit. Start page: `docs/START.md`.",
    "",
    "Each operation has one name on the three surfaces: HTTP `POST <route>`, CLI `figma-headless-cli call <id> --input '<json>'`, MCP tool `<mcp name>` (the id with `.` replaced by `_`). The CLI-only `auth.login` is not on HTTP and MCP.",
    "",
    `Operations: ${tools.length} (core ${tools.filter((t) => !t.bridge).length}, bridge-compatible ${tools.filter((t) => t.bridge && !OWN.has(t.id)).length}, figma-headless-cli own ${OWN.size}: ${[...OWN].join(", ")}).`,
    "",
    "| Id | MCP name | Class | Route |",
    "|---|---|---|---|",
    ...tools.map((t) => `| \`${t.id}\` | \`${mcpName(t.id)}\` | ${t.cls} | \`${t.route}\` |`),
    "",
  ];
  for (const t of tools) {
    out.push(
      `## ${t.id}`,
      "",
      `Class: **${t.cls}**. Route: \`POST ${t.route}\`. MCP: \`${t.name}\`.${OWN.has(t.id) ? " figma-headless-cli own tool (not in the bridge)." : t.bridge ? " Bridge-compatible (figma-console-mcp 2.5.1)." : ""}`,
      "",
    );
    out.push(cell(t.description, 600), "");
    const props = (t.inputSchema["properties"] as Record<string, Json> | undefined) ?? {};
    const req = new Set((t.inputSchema["required"] as string[] | undefined) ?? []);
    const names = Object.keys(props);
    if (names.length === 0) out.push("Input: none.", "");
    else {
      out.push("| Input | Type | Required | Description |", "|---|---|---|---|");
      for (const n of names) {
        const p = props[n] ?? {};
        out.push(`| \`${n}\` | ${cell(typeOf(p), 80)} | ${req.has(n) ? "yes" : ""} | ${cell(p["description"])} |`);
      }
      out.push("");
    }
  }
  return out.join("\n");
}
