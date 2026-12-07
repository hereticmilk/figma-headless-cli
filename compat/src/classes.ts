// Operation class of each bridge tool (figma-console-mcp 2.5.1). Light module: no browser import.
// Rules, in this order (test/classes.test.ts checks that every tool of upstream/tools-2.5.1/ has one class):
//  1. GATE_TOOLS: actions on records that other people see or that leave the file (comments notify people; Code
//     Connect publish changes what Dev Mode shows to every user): plan + confirm code (core src/ui-ops.ts gate flow).
//  2. LOCAL_TOOLS: no change in a Figma file (session state of the server, local files, or a read of Figma before a
//     local write). Class read: if one of them sends a plugin command, the read hold of the core prevents an edit.
//  3. annotations.readOnlyHint === true: read.
//  4. All other tools: write (also the delete tools, see DELETE_TOOLS; the owner may move some of them to gate).
// figma_call has the class of the tool that it runs (src/ops.ts).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ToolDef, ToolList } from "./schema.ts";

export type BridgeClass = "read" | "write" | "gate";

export const UPSTREAM_VERSION = "2.5.1";

export const GATE_TOOLS: readonly string[] = [
  "figma_post_comment",
  "figma_delete_comment",
  "figma_publish_code_connect",
  "figma_unpublish_code_connect",
  // Runs the repo's Code Connect CLI with the owner's token: the owner approves each run.
  "figma_preview_code_connect",
  // Destructive at collection or page level.
  "figma_delete_variable_collection",
  "figma_delete_slide",
];

/** Gates whose confirm needs ownerWord (the owner's words from the chat, journaled): destructive or owner's token. */
export const DESTRUCTIVE_GATES: readonly string[] = [
  "figma_delete_variable_collection",
  "figma_delete_slide",
  "figma_delete_comment",
  "figma_unpublish_code_connect",
];

export const LOCAL_TOOLS: readonly string[] = [
  "figma_enable_toolsets", // changes the tool list of the server
  "figma_clear_console", // clears the log buffer of the server
  "figma_reconnect", // reconnects the server
  "figma_reload_plugin", // reloads the plugin UI (here: the ui.html page and code.js host)
  "figma_navigate", // switches the active file (here: also opens it headless)
  "figma_get_design_changes", // reads and clears the change buffer of the server
  "figma_ds_analyze", // reads codebases, writes files in outDir
  "figma_ds_extract_tokens", // writes token files in outDir
  "figma_ds_scaffold", // writes a package skeleton in outDir
  "figma_ds_setup_storybook", // writes Storybook files in outDir
  "figma_ds_status", // reads or writes outDir/.extraction/status.json
  "figma_generate_code_connect", // reads a component, writes local Code Connect files
  "figma_generate_component_doc", // reads a component, writes local markdown
  "figma_export_assets", // reads nodes, writes local image files
  "figma_export_tokens", // reads variables, writes local token files
];

// Not local although it writes a local file: figma_export_animation sent edit frames around the read guard on the
// parity test file: it changes the document during the export. Write class.

/**
 * Delete-type tools. figma_delete_variable_collection and figma_delete_slide are gates (DESTRUCTIVE_GATES); the others
 * stay write class (single deletes inside a versioned write batch) and the owner decides on them later.
 */
export const DELETE_TOOLS: readonly string[] = [
  "figma_delete_node",
  "figma_delete_variable",
  "figma_delete_variable_collection",
  "figma_delete_component_property",
  "figma_delete_slide",
  "figma_remove_animation",
  "figma_reset_slot",
  "figma_reset_variable_override",
  "figma_manage_animation_styles",
  "figma_manage_dev_resources",
  "figjam_replace_diagram",
  "figma_import_tokens",
  "figma_import_svg",
  "figma_execute",
  "figma_execute_across_files",
];

const here = path.dirname(fileURLToPath(import.meta.url));

/** Folder of the pinned tool list: one file per tool and index.json (each file is small enough for one review). */
export function toolListDir(version = UPSTREAM_VERSION): string {
  return path.join(here, "..", "upstream", `tools-${version}`);
}

/** The files of a tool list: index.json (upstream, version, count, order) and tools/<name>.json. */
export function toolListFiles(list: ToolList): Map<string, string> {
  const files = new Map<string, string>();
  const order = list.tools.map((t) => t.name);
  const index = { upstream: list.upstream, version: list.version, count: list.count, order };
  files.set("index.json", `${JSON.stringify(index, null, 2)}\n`);
  for (const t of list.tools) {
    if (!/^[a-z0-9_]+$/.test(t.name)) throw new Error(`tool name ${t.name} is not a safe file name`);
    files.set(path.join("tools", `${t.name}.json`), `${JSON.stringify(t, null, 2)}\n`);
  }
  return files;
}

/** The pinned tool list (compat/upstream/tools-<version>/index.json and tools/<name>.json, in the index order). */
export function pinnedTools(version = UPSTREAM_VERSION): ToolList {
  const dir = toolListDir(version);
  const index = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8")) as Omit<ToolList, "tools"> & {
    order: string[];
  };
  const tools = index.order.map(
    (name) => JSON.parse(fs.readFileSync(path.join(dir, "tools", `${name}.json`), "utf8")) as ToolDef,
  );
  return { upstream: index.upstream, version: index.version, count: index.count, tools };
}

export function classOf(t: Pick<ToolDef, "name" | "annotations">): BridgeClass {
  if (GATE_TOOLS.includes(t.name)) return "gate";
  if (LOCAL_TOOLS.includes(t.name)) return "read";
  if (t.annotations?.["readOnlyHint"] === true) return "read";
  return "write";
}
