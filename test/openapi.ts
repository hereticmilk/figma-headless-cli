// Test helper: loads spec/openapi.yaml and validates a JSON value against the response schema of an operation.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { parse } from "yaml";

type Json = Record<string, unknown>;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// With the compat layer present, its full contract (core + compat) is the contract. It is built in
// memory (compat/src/openapi.ts fullContract); the YAML files are build output.
const COMPAT = path.join(root, "compat/src/openapi.ts");
export const CONTRACT_FILE = fs.existsSync(COMPAT) ? "compat fullContract()" : path.join(root, "spec/openapi.yaml");
export const doc: Json = fs.existsSync(COMPAT)
  ? (await import("../compat/src/openapi.ts")).fullContract()
  : (parse(fs.readFileSync(CONTRACT_FILE, "utf8")) as Json);

export interface OpInfo {
  operationId: string;
  path: string;
  cls: unknown;
  implemented: unknown;
  daemon: boolean;
  destructive: boolean;
  tags: string[];
}

export function operations(): OpInfo[] {
  const out: OpInfo[] = [];
  for (const [p, item] of Object.entries(doc["paths"] as Record<string, Json>)) {
    const op = item["post"] as Json;
    out.push({
      operationId: String(op["operationId"]),
      path: p,
      cls: op["x-figma-headless-cli-class"],
      implemented: op["x-figma-headless-cli-implemented"],
      daemon: op["x-figma-headless-cli-daemon"] !== false,
      destructive: op["x-figma-headless-cli-destructive"] === true,
      tags: Array.isArray(op["tags"]) ? (op["tags"] as string[]) : [],
    });
  }
  return out;
}

const addFormats = addFormatsModule as unknown as (a: Ajv2020) => Ajv2020;
const ajv = addFormats(new Ajv2020({ strict: false, allErrors: true }));
ajv.addSchema({ $id: "oas", components: doc["components"] });

function responseSchema(operationId: string, status: "200" | "default"): Json {
  const op = operations().find((o) => o.operationId === operationId);
  if (!op) throw new Error(`no operation ${operationId}`);
  const post = (doc["paths"] as Record<string, Json>)[op.path]?.["post"] as Json;
  const resp = (post["responses"] as Record<string, Json>)[status];
  const schema = ((resp?.["content"] as Json)["application/json"] as Json)["schema"] as Json;
  // Relative refs (#/components/...) resolve against the "oas" document.
  return JSON.parse(JSON.stringify(schema).replaceAll('"#/components/', '"oas#/components/')) as Json;
}

/** Returns the list of validation errors (empty when valid). Ok envelopes use 200, error envelopes use default. */
export function validateOutput(operationId: string, value: unknown): string[] {
  const ok = (value as { ok?: unknown }).ok === true;
  const validate = ajv.compile(responseSchema(operationId, ok ? "200" : "default"));
  if (validate(value)) return [];
  return (validate.errors ?? []).map((e) => `${e.instancePath} ${e.message ?? ""} ${JSON.stringify(e.params)}`);
}
