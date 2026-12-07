// Verdicts of the parity table that a run result alone does not give: known differences of tools that work, and the
// reason (and the way to remove the block) for tools that do not work. Every entry names its evidence.
import { TOKEN_BROWSER_TOOLS } from "../src/refusals.ts";

export type Verdict =
  "works" | "works_with_difference" | "does_not_work" | "blocked" | "environment" | "skipped" | "not_run";

export interface Note {
  verdict?: Verdict;
  text: string;
  remove?: string;
}

const ENGINE_FRAMES_NOTE = {
  verdict: "blocked" as const,
  text: "An earlier held read returned READ_VIOLATION when Figma's engine sent multiplayer frames. The edit hold dropped those frames and the tab closed. The current typed read counts the engine frames and leaves earlier writes in place.",
  remove: "Rerun the affected typed reads with the current read policy and check the results.",
};
export const UNSUPPORTED_EDITOR_NOTE = {
  verdict: "not_run" as const,
  text: "Needs a FigJam / Slides test file: the core can not open FigJam or Slides files (src/figma.ts:60-67 accepts only the title suffix ' – Figma'; file.create and file.open give EDITOR_TIMEOUT).",
  remove: "Recognize FigJam and Figma Slides title suffixes, then run both editor parts of the parity suite.",
};

const SLIDES_LOCATION_NOTE = {
  verdict: "blocked" as const,
  text: "The headless bridge returns NOT_SUPPORTED for Slides commands. An earlier run did not capture the duplicate ID. The suite now reads the ID from the duplicate response. In later runs the Slides grid view hid the sidebar, and the core failed to prove the location.",
  remove: "Add headless Slides support before rerunning Slides parity tests.",
};

export const NOTES: Record<string, Note> = {
  figma_reorder_slides: SLIDES_LOCATION_NOTE,
  figma_delete_slide: SLIDES_LOCATION_NOTE,
  figma_delete_variable_collection: {
    verdict: "works_with_difference",
    text: "Gate (destructive, owner's words). An earlier run deleted a collection directly before this tool became a gate. The gate path (plan, then confirm with ownerWord) is not run live yet.",
  },
  figma_navigate: {
    text: "Opens the file in the headless browser (the bridge only switches between files open in Figma Desktop) and pins it (lock true by default; lock false keeps the upstream behaviour).",
  },
  figma_list_open_files: { text: "Lists the files that figma-headless-cli opened (not the windows of Figma Desktop)." },
  figma_reconnect: { text: "Reconnects to the headless page; no Figma Desktop." },
  figma_reload_plugin: {
    text: "Reloads the ui.html page of figma-headless-cli; code.js keeps running (same as the bridge).",
  },
  figma_get_selection: {
    text: "Nobody selects in the headless session: select with figma_cli_select_nodes (figma-headless-cli own tool) first; then the bridge result is the same. Tools that fall back to the selection (audits, exports, blame, changelog, code connect map) use it the same way.",
  },
  figma_get_design_changes: {
    text: "The page fires no change events, so figma-headless-cli diffs a document snapshot after each write command and before this tool (including writes from other clients). Result difference: one event per command or per call (the bridge: one per Figma event), changeCount counts changed nodes; changes of other users appear at the next call, not live. figma-headless-cli answers from its own buffer per file; a call without a file uses the file of the session; after a reload of the tab the answer has baselineReset: true one time.",
  },
  figma_execute: {
    text: "Write class: runs only in the test project or the scratch file (core policy), version and journal. The script runs in the main world of the page with the shim `figma`, not in the plugin sandbox.",
  },
  figma_execute_across_files: {
    text: "Write class per file (each target file needs the test-folder proof). Targets are the files open in figma-headless-cli.",
  },
  figma_arrange_component_set: {
    text: "Works with a difference: records that the Desktop Bridge plugin wrote earlier (private plugin data) are not seen, so a repeat import updates an icon or image once, and an old arrangement container that a set left stays. figma-headless-cli's own records work (shared plugin data, namespace figma_cli_bridge). no migration.",
  },
  figma_import_image: {
    text: "Works with a difference: records that the Desktop Bridge plugin wrote earlier (private plugin data) are not seen. With nodeIds, an image that the bridge applied is applied again once (not 'unchanged'); a bridge resumeRunId can not be resumed. A plain import without nodeIds creates a new layer at each call, with the bridge too. figma-headless-cli's own records work (shared plugin data, namespace figma_cli_bridge). no migration.",
  },
  figma_import_svg: {
    text: "Works with a difference: records that the Desktop Bridge plugin wrote earlier (private plugin data) are not seen, so a repeat import updates an icon or image once, and an old arrangement container that a set left stays. figma-headless-cli's own records work (shared plugin data, namespace figma_cli_bridge). no migration. The update of an existing component that has instances (onExisting update) asks a person: figma-headless-cli refuses it.",
  },
  figma_manage_dev_resources: {
    text: "Read and add work. action delete asks a person in the upstream (form elicitation): figma-headless-cli refuses it.",
  },
  figma_import_tokens: {
    text: "strategy merge and dry runs work. strategy replace deletes variables: figma-headless-cli runs it only with dryRun true (gate needed).",
  },
  figma_export_animation: { text: "Write class here (it sent edit frames during the export)." },
  figma_post_comment: {
    text: "Gate: plan, then confirm with the code (the bridge posts at once). Confirm not run: a comment is a message to people (human gate). Needs FIGMA_ACCESS_TOKEN as the bridge.",
  },
  figma_delete_comment: {
    text: "Gate: plan, then confirm. Confirm not run (human gate). Needs FIGMA_ACCESS_TOKEN as the bridge.",
  },
  figma_publish_code_connect: {
    text: "Gate: plan, then confirm with the code and ownerWord (the owner's words from the chat, journaled). The confirm runs the repo's Code Connect CLI with the owner's token; publish / unpublish only as a dry run. Confirm not run live (needs a repo with @figma/code-connect and FIGMA_ACCESS_TOKEN). Limit: stops accidents, traceable; does not stop a hostile agent with a shell.",
  },
  figma_unpublish_code_connect: {
    text: "Gate: plan, then confirm with the code and ownerWord (the owner's words from the chat, journaled). The confirm runs the repo's Code Connect CLI with the owner's token; publish / unpublish only as a dry run. Confirm not run live (needs a repo with @figma/code-connect and FIGMA_ACCESS_TOKEN). Limit: stops accidents, traceable; does not stop a hostile agent with a shell.",
  },
  figma_browse_tokens: {
    verdict: "skipped",
    text: "NOT_SUPPORTED in the headless bridge: the Token Browser keeps one lastFileUrl for all sessions of the shared upstream. Use figma_get_variables, the core variables.* operations and figma_export_tokens.",
  },
  figma_audit_design_system: {
    text: "MCP App tool: the data comes back, and the figma-headless-cli MCP server serves the ui:// view (resources/list, resources/read; tools/list carries _meta.ui.resourceUri). Checked with an app-capable MCP client; not checked in a real app host (Claude Desktop).",
  },
  ds_dashboard_refresh: {
    text: "MCP App tool: the data comes back, and the figma-headless-cli MCP server serves the ui:// view (resources/list, resources/read; tools/list carries _meta.ui.resourceUri). Checked with an app-capable MCP client; not checked in a real app host (Claude Desktop).",
  },
  token_browser_refresh: {
    verdict: "skipped",
    text: "NOT_SUPPORTED in the headless bridge: the Token Browser keeps one lastFileUrl for all sessions of the shared upstream. Use figma_get_variables, the core variables.* operations and figma_export_tokens.",
  },
  token_browser_export: {
    verdict: "skipped",
    text: "NOT_SUPPORTED in the headless bridge: the Token Browser keeps one lastFileUrl for all sessions of the shared upstream. Use figma_get_variables, the core variables.* operations and figma_export_tokens.",
  },
  figma_get_library_analytics: {
    verdict: "skipped",
    text: "Skipped: needs an Enterprise plan and a token with library_analytics:read.",
  },
  figma_extend_library_collection: {
    verdict: "skipped",
    text: "Skipped: extended collections need an Enterprise plan.",
  },
  figma_reset_variable_override: {
    verdict: "skipped",
    text: "Skipped: needs an extended collection (Enterprise plan).",
  },
  figma_get_library_component_by_key: {
    verdict: "environment",
    text: "Needs a published library component; the fixture component is not published (REST answer 'key not found', same for the bridge).",
    remove:
      "A published test library (library.publish is not implemented in figma-headless-cli: the owner publishes it in Figma), then run again.",
  },
  figma_import_library_variable: {
    verdict: "environment",
    text: "Needs a variable of a subscribed library; the fixture variable is local.",
    remove:
      "A test library with a published variable (the owner publishes it in Figma; library.publish is not implemented in figma-headless-cli) subscribed by the test file.",
  },
  figma_preview_code_connect: {
    text: "Gate: plan, then confirm with the code and ownerWord (the owner's words from the chat, journaled). The confirm runs the repo's Code Connect CLI with the owner's token; publish / unpublish only as a dry run. Confirm not run live (needs a repo with @figma/code-connect and FIGMA_ACCESS_TOKEN). Limit: stops accidents, traceable; does not stop a hostile agent with a shell.",
  },
  figma_apply_shader: {
    verdict: "skipped",
    text: "Skipped: no shader is available in this account (account setting; figma_list_shaders gives none).",
  },
  figma_get_component_for_development_deep: ENGINE_FRAMES_NOTE,
  figma_analyze_component_set: ENGINE_FRAMES_NOTE,
  figma_lint_design: ENGINE_FRAMES_NOTE,
  figma_audit_adherence: ENGINE_FRAMES_NOTE,
  figma_audit_component_accessibility: ENGINE_FRAMES_NOTE,
  figma_get_annotations: ENGINE_FRAMES_NOTE,
  figma_get_annotation_categories: {
    ...ENGINE_FRAMES_NOTE,
    text: "Timeout 5 s: getAnnotationCategoriesAsync waits for a multiplayer answer that the edit hold keeps back.",
  },
  figma_audit_code_connect: ENGINE_FRAMES_NOTE,
  figma_find_usages: {
    ...ENGINE_FRAMES_NOTE,
    text: `${ENGINE_FRAMES_NOTE.text} The engine frames depend on the file state.`,
  },
};

export const UNSUPPORTED_EDITOR_TOOLS: readonly string[] = [
  "figjam_auto_arrange",
  "figjam_create_code_block",
  "figjam_create_connector",
  "figjam_create_section",
  "figjam_create_shape_with_text",
  "figjam_create_stickies",
  "figjam_create_sticky",
  "figjam_create_table",
  "figjam_generate_diagram",
  "figjam_get_board_contents",
  "figjam_get_connections",
  "figjam_read_diagram",
  "figjam_replace_diagram",
  "figma_add_shape_to_slide",
  "figma_add_text_to_slide",
  "figma_create_slide",
  "figma_delete_slide",
  "figma_duplicate_slide",
  "figma_focus_slide",
  "figma_get_focused_slide",
  "figma_get_slide_content",
  "figma_get_slide_grid",
  "figma_get_slide_transition",
  "figma_list_slides",
  "figma_reorder_slides",
  "figma_set_slide_background",
  "figma_set_slide_transition",
  "figma_set_slides_view_mode",
  "figma_skip_slide",
];

/** Result of a tool from its run status and the notes above. */
export function verdictOf(status: string | undefined, tool: string): { v: Verdict; text: string; remove: string } {
  const note = NOTES[tool];
  // NOT_SUPPORTED tools: skipped, whatever an old run recorded.
  if (TOKEN_BROWSER_TOOLS.includes(tool) && note !== undefined) return { v: "skipped", text: note.text, remove: "" };
  if (status === undefined || status === "not_run") {
    // A call that did not run is not a success, also when a note describes the successful call.
    if (note?.verdict === "works_with_difference") return { v: "not_run", text: note.text, remove: note.remove ?? "" };
    if (note === undefined && UNSUPPORTED_EDITOR_TOOLS.includes(tool))
      return { v: "not_run", text: UNSUPPORTED_EDITOR_NOTE.text, remove: UNSUPPORTED_EDITOR_NOTE.remove };
    return { v: note?.verdict ?? "not_run", text: note?.text ?? "not in a run", remove: note?.remove ?? "" };
  }
  if (status === "ok" || status === "ok_plan") {
    // The call ran, but the result for a bridge user differs (recheck 2026-12-03): does_not_work with its path.
    if (note?.verdict === "does_not_work") return { v: "does_not_work", text: note.text, remove: note.remove ?? "" };
    if (note?.verdict === "works_with_difference") return { v: "works_with_difference", text: note.text, remove: "" };
    const diff = status === "ok_plan" || (note !== undefined && note.verdict === undefined);
    return { v: diff ? "works_with_difference" : "works", text: diff ? (note?.text ?? "") : "", remove: "" };
  }
  // A failed call is never a success, also when a note says "works with a difference" for a successful call.
  if (note?.verdict === "works_with_difference")
    return { v: "does_not_work", text: `${status}: ${note.text}`, remove: note.remove ?? "" };
  return { v: note?.verdict ?? "does_not_work", text: note?.text ?? "", remove: note?.remove ?? "" };
}

/**
 * Scripts stop when figma_navigate did not open the file: the next calls without a file argument would go
 * to the file that was active before.
 */
export function assertNavigated(env: unknown, url: string): void {
  const e = env as { ok?: unknown; data?: { isError?: unknown } } | null;
  if (e?.ok !== true || e.data?.isError === true)
    throw new Error(
      `figma_navigate did not open ${url}: ${JSON.stringify(env).slice(0, 300)}. Stop: no calls on another file.`,
    );
}

/**
 * Item result of a batch tool (figma_batch_create_variables, figma_batch_update_variables): "all" when every item
 * failed, "some" when some failed, undefined when none failed or the result has no batch counts. The tool result has
 * no isError for a failed item.
 */
export function batchFailure(parsed: unknown): "all" | "some" | undefined {
  if (parsed === null || typeof parsed !== "object") return undefined;
  const r = parsed as Record<string, unknown>;
  const failed = r["failed"];
  const done = typeof r["created"] === "number" ? r["created"] : r["updated"];
  if (typeof failed !== "number" || typeof done !== "number" || failed === 0) return undefined;
  return done === 0 ? "all" : "some";
}
