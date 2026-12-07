// OpenAPI of the bridge-compatible tools, generated from the pinned tool list (no TypeSpec: the upstream tool
// definitions are the source). Two files, both generated and checked by test/openapi.test.ts:
//  - compat/spec/openapi.compat.yaml: paths /tools/<name> and the compat components; refs to core components
//    (CliError, RunMeta, GatePlan, FigmaKey, JournalRef) resolve in the merged document;
//  - compat/spec/openapi.full.yaml: spec/openapi.yaml of the core + the compat part = the one contract of the daemon,
//    the CLI (`figma-headless-cli call <id>`) and the MCP server (its tool list comes from this file).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import { classOf, pinnedTools } from "./classes.ts";
import { OWN_TOOLS } from "./own-tools.ts";
import type { ToolDef } from "./schema.ts";

type Json = Record<string, unknown>;
const here = path.dirname(fileURLToPath(import.meta.url));
export const CORE_SPEC = path.join(here, "..", "..", "spec", "openapi.yaml");
export const COMPAT_SPEC = path.join(here, "..", "spec", "openapi.compat.yaml");
export const FULL_SPEC = path.join(here, "..", "spec", "openapi.full.yaml");

/** figma-headless-cli refuses to replace an existing outputPath file unless overwrite is true (same list as src/ops.ts). */
export const OVERWRITE_TOOLS_LIGHT: readonly string[] = ["figma_export_tokens", "figma_generate_component_doc"];
export const OVERWRITE_PROP: Json = {
  overwrite: {
    type: "boolean",
    description: "figma-headless-cli: replace an existing outputPath file (default false: refused).",
  },
};

export const GATE_INPUT_PROPS: Json = {
  plan: {
    type: "boolean",
    description: "Gate step 1: describe the call and issue a one-time confirm code; nothing runs.",
  },
  confirm: {
    type: "string",
    description: "Gate step 2: the confirm code from the plan step; the tool then runs once.",
  },
  label: { type: "string", minLength: 3, description: "Journal label (default: bridge <tool>)." },
  ownerWord: {
    type: "string",
    description:
      "The owner's words from the chat that allow this confirm (journaled). Needed for destructive gates (collection, slide and comment deletes, Code Connect unpublish), for figma_post_comment (a message to people) and the Code Connect gates (they run the repo CLI with the owner's token).",
  },
};

/** Schema of the data of a bridge tool: the MCP CallToolResult of figma-console-mcp, unchanged. */
export const CALL_TOOL_RESULT: Json = {
  type: "object",
  description:
    'MCP CallToolResult of the bridge tool (figma-console-mcp 2.5.1), unchanged. Write tools add _meta["figma-headless-cli/journal"].',
  required: ["content"],
  properties: {
    content: {
      type: "array",
      items: {
        type: "object",
        required: ["type"],
        properties: {
          type: { type: "string", description: "text, image, audio, resource_link or resource" },
          text: { type: "string" },
          data: { type: "string", description: "base64 (image, audio)" },
          mimeType: { type: "string" },
        },
      },
    },
    isError: { type: "boolean", description: "true: the bridge tool reported an error (same as with the bridge)." },
    structuredContent: { type: "object" },
    _meta: { type: "object" },
  },
};

function gateDone(core: Json): Json {
  const g = JSON.parse(JSON.stringify((core["components"] as { schemas: Json }).schemas["GateDone"])) as Json;
  (g["properties"] as Json)["result"] = { $ref: "#/components/schemas/BridgeToolResult" };
  g["description"] =
    "Confirm step of a bridge gate tool: the core GateDone plus result = the CallToolResult of the tool.";
  return g;
}

function envelope(data: Json): Json {
  return {
    type: "object",
    required: ["ok", "command", "data", "meta"],
    properties: {
      ok: { type: "boolean", enum: [true] },
      command: { type: "string", description: "Command id, for example figma_get_status." },
      data,
      meta: { $ref: "#/components/schemas/RunMeta" },
    },
    unevaluatedProperties: { not: {} },
  };
}

/**
 * Limits of figma-headless-cli on upstream tools, added to the tool description of the contract (and so of the MCP tool
 * list). The input schema stays the upstream schema (compat/test/surfaces.test.ts). figma_import_tokens:
 * The upstream schema lists "replace". The bridge enforces its limit in assertImportTokensNoReplace.
 */
const TOOL_LIMITS: Readonly<Record<string, string>> = {
  figma_browse_tokens:
    "figma-headless-cli: NOT_SUPPORTED: the Token Browser keeps one file for all sessions of the shared upstream. Use figma_get_variables, the core variables.* operations and figma_export_tokens.",
  token_browser_refresh:
    "figma-headless-cli: NOT_SUPPORTED: the Token Browser keeps one file for all sessions of the shared upstream. Use figma_get_variables, the core variables.* operations and figma_export_tokens.",
  token_browser_export:
    "figma-headless-cli: NOT_SUPPORTED: the Token Browser keeps one file for all sessions of the shared upstream. Use figma_get_variables, the core variables.* operations and figma_export_tokens.",
  // assertOutputPaths (compat/src/ops.ts) refuses the zero-arg call of the upstream description.
  figma_export_tokens:
    "figma-headless-cli: outputPath (an absolute path inside the output roots) and format are required; configPath is refused, and the ZERO-ARG USAGE above (tokens.config.json) does not run here (USAGE). The output paths come from outputPath only, so the tool writes nowhere else.",
  figma_import_tokens:
    'figma-headless-cli: strategy "replace" runs only with dryRun: true (USAGE otherwise); use "merge", and delete collections with the gate figma_delete_variable_collection.',
};

export function toolOperation(t: ToolDef, own = false): Json {
  const cls = classOf(t);
  const input = JSON.parse(JSON.stringify(t.inputSchema)) as Json;
  const limit = TOOL_LIMITS[t.name];
  if (cls === "gate") input["properties"] = { ...(input["properties"] ?? {}), ...GATE_INPUT_PROPS };
  if (OVERWRITE_TOOLS_LIGHT.includes(t.name))
    input["properties"] = { ...(input["properties"] ?? {}), ...OVERWRITE_PROP };
  const data: Json =
    cls === "gate"
      ? { oneOf: [{ $ref: "#/components/schemas/GatePlan" }, { $ref: "#/components/schemas/BridgeGateDone" }] }
      : { $ref: "#/components/schemas/BridgeToolResult" };
  return {
    post: {
      operationId: t.name,
      summary: (t.title ?? t.name).slice(0, 120),
      description: `${t.description ?? ""}${limit !== undefined ? `\n\n${limit}` : ""}`,
      // Own tools also carry "bridge": the same /tools route family and envelope (core contract test filters by it).
      tags: own ? ["bridge", "compat"] : ["bridge"],
      // The daemon reads no body as {} (src/daemon.ts parseBody): a body is required only when a field is.
      requestBody: {
        required: Array.isArray(input["required"]) && input["required"].length > 0,
        content: { "application/json": { schema: input } },
      },
      responses: {
        "200": { description: "Ok envelope.", content: { "application/json": { schema: envelope(data) } } },
        default: {
          description: "Error envelope (class checks, deny list, gate code, no file, ...).",
          content: { "application/json": { schema: { $ref: "#/components/schemas/CliError" } } },
        },
      },
      "x-figma-headless-cli-class": cls,
      "x-figma-headless-cli-implemented": true,
      ...(own ? {} : { "x-figma-headless-cli-upstream": "figma-console-mcp@2.5.1" }),
      ...(t.annotations !== undefined ? { "x-mcp-annotations": t.annotations } : {}),
      ...(t._meta !== undefined ? { "x-mcp-meta": t._meta } : {}),
    },
  };
}

export function loadCore(file = CORE_SPEC): Json {
  return parse(fs.readFileSync(file, "utf8")) as Json;
}

export function buildCompatPart(core: Json, tools = pinnedTools().tools): Json {
  const paths: Json = {};
  for (const t of tools) paths[`/tools/${t.name}`] = toolOperation(t);
  for (const t of OWN_TOOLS) paths[`/tools/${t.name}`] = toolOperation(t, true);
  return {
    openapi: "3.1.0",
    info: {
      title: "figma-headless-cli compat part",
      version: "2.5.1",
      description:
        "Bridge-compatible tools (figma-console-mcp 2.5.1, MIT, Southleft). Merged into openapi.full.yaml. Generated by compat/scripts/gen-openapi.ts; do not edit.",
    },
    paths,
    components: { schemas: { BridgeToolResult: CALL_TOOL_RESULT, BridgeGateDone: gateDone(core) } },
  };
}

export function buildFull(core: Json, part: Json): Json {
  const full = JSON.parse(JSON.stringify(core)) as Json;
  const info = full["info"] as Json;
  info["description"] =
    `${typeof info["description"] === "string" ? info["description"] : ""} Includes the bridge-compatible tools (tag bridge, paths /tools/<name>). Generated: core spec/openapi.yaml + compat/spec/openapi.compat.yaml; do not edit.`;
  full["tags"] = [...((full["tags"] as Json[]) ?? []), { name: "bridge" }];
  full["paths"] = { ...(full["paths"] as Json), ...(part["paths"] as Json) };
  const comps = full["components"] as { schemas: Json };
  comps.schemas = { ...comps.schemas, ...(part["components"] as { schemas: Json }).schemas, OkCompact: OK_COMPACT };
  for (const item of Object.values(full["paths"] as Record<string, Json>))
    addCompactForm(item["post"] as Json, comps.schemas);
  return full;
}

/**
 * The compact form of a read result. data is the compact
 * value of the raw data (no fixed shape: rules U, I, D, R), dict the dictionary of repeated values.
 */
export const OK_COMPACT: Json = {
  type: "object",
  description:
    "Ok envelope of a read operation in the compact form (default). expandCompact(data, dict) of src/compact.ts gives the raw data without the documented noise (docs/COMPACT.md). Give raw: true for the raw form.",
  required: ["ok", "command", "data", "meta"],
  properties: {
    ok: { type: "boolean", enum: [true] },
    command: { type: "string" },
    data: { description: "Compact value of the raw data (docs/COMPACT.md)." },
    dict: {
      type: "object",
      description: 'Repeated values: each occurrence in data is the string "§<n>".',
      propertyNames: { pattern: "^§[0-9]+$" },
    },
    meta: {
      allOf: [
        { $ref: "#/components/schemas/RunMeta" },
        { type: "object", required: ["format"], properties: { format: { const: "compact" } } },
      ],
    },
  },
  unevaluatedProperties: { not: {} },
};

/** The input of every read operation that selects the raw output. */
export const RAW_INPUT_PROP: Json = {
  raw: {
    type: "boolean",
    default: false,
    description: "true: the raw output (meta.format raw). Default: the compact output (docs/COMPACT.md).",
  },
};

/** A read operation: input raw (boolean) and two success forms (raw with meta.format "raw", OkCompact). */
export function addCompactForm(post: Json, schemas?: Json): void {
  if (post["x-figma-headless-cli-class"] !== "read") return;
  const body = (post["requestBody"] as Json | undefined)?.["content"] as Json | undefined;
  const schema = (body?.["application/json"] as Json | undefined)?.["schema"] as Json | undefined;
  if (schema !== undefined) {
    // A request body by reference is copied inline (MCP needs a top-level object schema with properties).
    const ref = typeof schema["$ref"] === "string" ? schema["$ref"].replace("#/components/schemas/", "") : undefined;
    const target =
      ref !== undefined
        ? (JSON.parse(JSON.stringify((schemas?.[ref] as Json | undefined) ?? { type: "object" })) as Json)
        : schema;
    // Core read operations have raw from spec/main.tsp (ReadInput) already.
    if (((target["properties"] as Json | undefined) ?? {})["raw"] === undefined)
      target["properties"] = {
        ...(target["properties"] ?? {}),
        ...(JSON.parse(JSON.stringify(RAW_INPUT_PROP)) as Json),
      };
    (body as Json)["application/json"] = { schema: target };
  }
  const ok = (post["responses"] as Json)["200"] as Json;
  const json = (ok["content"] as Json)["application/json"] as Json;
  const orig = json["schema"] as Json;
  // Core read operations declare both forms in spec/main.tsp (ReadInput, OkCompact): keep them as they are.
  if (JSON.stringify(orig).includes("#/components/schemas/OkCompact")) return;
  json["schema"] = {
    anyOf: [
      {
        allOf: [
          orig,
          { type: "object", properties: { meta: { type: "object", properties: { format: { const: "raw" } } } } },
        ],
      },
      { $ref: "#/components/schemas/OkCompact" },
    ],
  };
}

let cachedFull: Json | undefined;
/**
 * The one contract of the daemon (core spec/openapi.yaml + the compat part), built in memory. The YAML files
 * compat/spec/openapi.*.yaml are build output of compat/scripts/gen-openapi.ts; code and tests use this function.
 */
export function fullContract(): Json {
  if (cachedFull === undefined) {
    const core = loadCore();
    cachedFull = buildFull(core, buildCompatPart(core));
  }
  return JSON.parse(JSON.stringify(cachedFull)) as Json;
}

/** YAML text in the Prettier format of the package (prettier --check . passes on the generated files). */
export async function render(doc: Json): Promise<string> {
  // Prettier is a build tool (gen scripts, tests), not a runtime dependency of the package.
  const { format } = await import("prettier");
  return format(stringify(doc, { lineWidth: 0 }), { parser: "yaml", printWidth: 120 });
}
