// Writes compat/spec/openapi.compat.yaml and compat/spec/openapi.full.yaml from the pinned tool list and the core
// spec/openapi.yaml. Usage: node compat/scripts/gen-openapi.ts. Side effects: writes the two files.
import fs from "node:fs";
import path from "node:path";
import { buildCompatPart, buildFull, COMPAT_SPEC, FULL_SPEC, loadCore, render } from "../src/openapi.ts";

const core = loadCore();
const part = buildCompatPart(core);
fs.mkdirSync(path.dirname(COMPAT_SPEC), { recursive: true });
fs.writeFileSync(COMPAT_SPEC, await render(part));
fs.writeFileSync(FULL_SPEC, await render(buildFull(core, part)));
console.log(`WROTE ${COMPAT_SPEC} and ${FULL_SPEC}`);
