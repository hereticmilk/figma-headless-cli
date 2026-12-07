// A local output tool refuses to replace an existing file unless the call
// has overwrite: true; the error names the path. A new file inside the roots is OK.
// Test isolation first (own state, test config): also for a direct node --test run.
import "../../test/isolate.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { toolHome } from "../../src/paths.ts";
import { assertOutputPaths, forwardArgs, OVERWRITE_TOOLS } from "../src/ops.ts";
import { OVERWRITE_TOOLS_LIGHT } from "../src/openapi.ts";

const dir = path.join(toolHome(), "compat-test", `overwrite-${process.pid}`);
fs.mkdirSync(dir, { recursive: true });
const existing = path.join(dir, "tokens.css");
fs.writeFileSync(existing, ":root{}");

void test("an existing output file needs overwrite: true; the error names the path", () => {
  assert.throws(
    () => assertOutputPaths("figma_export_tokens", { outputPath: existing, format: "css-vars" }, dir),
    (e: Error) => e.message.includes(existing) && /overwrite: true/.test(e.message),
  );
  assertOutputPaths("figma_export_tokens", { outputPath: existing, overwrite: true, format: "css-vars" }, dir);
  assertOutputPaths("figma_export_tokens", { outputPath: path.join(dir, "new.css"), format: "css-vars" }, dir);
  // figma_generate_component_doc writes no file: it only returns outputPath as suggestedOutputPath (upstream
  // dist/core/design-code-tools.js:4614-4672), so no path check applies.
  assert.doesNotThrow(() => assertOutputPaths("figma_generate_component_doc", { outputPath: existing }, dir));
});

void test("overwrite goes to the upstream only for tools that have it in their schema", () => {
  assert.deepEqual(OVERWRITE_TOOLS, ["figma_export_tokens", "figma_generate_component_doc"]);
  assert.deepEqual(OVERWRITE_TOOLS_LIGHT, OVERWRITE_TOOLS);
  assert.equal(forwardArgs("figma_export_tokens", { outputPath: "x", overwrite: true })["overwrite"], undefined);
  assert.equal(forwardArgs("figma_export_assets", { outputDir: "x", overwrite: true })["overwrite"], true);
});
