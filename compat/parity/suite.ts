// Parity suite: one call for each of the 160 bridge tools (figma-console-mcp 2.5.1), in an order that builds on
// fixtures. ${NAME} in a string is replaced by a value of the run (setup ids, file URLs, folders). A whole-string
// placeholder keeps the type of the value. Files: d = design test file, b = FigJam test file, s = Slides test file,
// - = no file needed. Runner: compat/scripts/parity-suite.ts.
export interface Case {
  tool: string;
  file: "d" | "b" | "s" | "-";
  args: Record<string, unknown>;
  /** Saves values of the JSON text of the result: var name -> dotted path. */
  capture?: Record<string, string>;
  /** Gate tools: the run does plan only (confirm requires approval). */
  planOnly?: boolean;
  note?: string;
}

/** Fixture script (figma_execute, write class) for the design file. Returns the ids. */
export const DESIGN_SETUP = `
await figma.loadAllPagesAsync();
const page = figma.createPage(); page.name = "parity " + Date.now();
await figma.setCurrentPageAsync(page);
const sec = figma.createSection(); sec.name = "parity section"; page.appendChild(sec); sec.resizeWithoutConstraints(2000, 1200);
const frame = figma.createFrame(); frame.name = "parity frame"; frame.resize(400, 300); sec.appendChild(frame);
const rect = figma.createRectangle(); rect.name = "parity rect"; frame.appendChild(rect);
const del = figma.createRectangle(); del.name = "parity delete me"; frame.appendChild(del);
await figma.loadFontAsync({ family: "Inter", style: "Regular" });
const text = figma.createText(); text.characters = "parity text"; frame.appendChild(text);
const comp = figma.createComponent(); comp.name = "ParityButton"; comp.resize(120, 40); sec.appendChild(comp); comp.x = 500;
const label = figma.createText(); label.characters = "Label"; comp.appendChild(label);
const propName = comp.addComponentProperty("Label", "TEXT", "Label");
label.componentPropertyReferences = { characters: propName };
const v1 = figma.createComponent(); v1.name = "State=Default"; v1.resize(80, 32);
const v2 = figma.createComponent(); v2.name = "State=Hover"; v2.resize(80, 32);
sec.appendChild(v1); sec.appendChild(v2);
const set = figma.combineAsVariants([v1, v2], sec); set.name = "ParityToggle"; set.x = 700;
const slotComp = figma.createComponent(); slotComp.name = "ParityCard"; slotComp.resize(200, 120); sec.appendChild(slotComp); slotComp.x = 1000;
const slotFrame = figma.createFrame(); slotFrame.name = "content"; slotComp.appendChild(slotFrame);
const inst = comp.createInstance(); frame.appendChild(inst);
const slotInst = slotComp.createInstance(); sec.appendChild(slotInst); slotInst.x = 1300;
const col = figma.variables.createVariableCollection("parity collection " + Date.now());
const dark = col.addMode("Dark");
const vc = figma.variables.createVariable("parity/color", col, "COLOR");
vc.setValueForMode(col.modes[0].modeId, { r: 1, g: 0, b: 0, a: 1 });
const vf = figma.variables.createVariable("parity/space", col, "FLOAT");
vf.setValueForMode(col.modes[0].modeId, 8);
const vdel = figma.variables.createVariable("parity/delete", col, "FLOAT");
const col2 = figma.variables.createVariableCollection("parity delete collection " + Date.now());
const ts = figma.createTextStyle(); ts.name = "parity/body " + Date.now();
return { FRAME: frame.id, RECT: rect.id, DEL_RECT: del.id, TEXT: text.id, COMP: comp.id, COMP_KEY: comp.key, SET: set.id,
  SLOT_COMP: slotComp.id, SLOT_FRAME: slotFrame.id, INSTANCE: inst.id, COLLECTION: col.id, MODE0: col.modes[0].modeId,
  MODE1: dark, VAR_COLOR: vc.id, VAR_FLOAT: vf.id, VAR_DELETE: vdel.id, COLLECTION_DELETE: col2.id, TEXT_STYLE: ts.id,
  PAGE: page.id, VAR_COLOR_KEY: vc.key, SECTION: sec.id, SLOT_INSTANCE: slotInst.id };
`;

const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

export const CASES: Case[] = [
  // ---- session and status (no file) ----
  { tool: "figma_get_status", file: "-", args: {} },
  { tool: "figma_diagnose", file: "-", args: {} },
  { tool: "figma_list_open_files", file: "-", args: {} },
  { tool: "figma_enable_toolsets", file: "-", args: { toolsets: ["inspect"] } },
  { tool: "figma_clear_console", file: "-", args: {} },
  { tool: "figma_scan_code_accessibility", file: "-", args: { html: '<button aria-label="Go">Go</button>' } },
  {
    tool: "figma_audit_code_adherence",
    file: "-",
    args: {
      designSystem: { components: ["Button"] },
      sources: [
        {
          path: "src/components/Button.jsx",
          content: 'import { Button } from "@acme/ui"; export const A = () => <Button label="x" />;',
        },
      ],
    },
  },
  { tool: "figma_ds_analyze", file: "-", args: { targets: ["${FIXTURE_APP}"], outDir: "${OUT}/ds" } },
  { tool: "figma_ds_extract_tokens", file: "-", args: { targets: ["${FIXTURE_APP}"], outDir: "${OUT}/ds" } },
  { tool: "figma_ds_status", file: "-", args: { outDir: "${OUT}/ds" } },
  { tool: "figma_ds_scaffold", file: "-", args: { outDir: "${OUT}/ds" } },
  { tool: "figma_ds_extract_component", file: "-", args: { outDir: "${OUT}/ds", component: "Button" } },
  { tool: "figma_ds_verify", file: "-", args: { outDir: "${OUT}/ds" } },
  { tool: "figma_ds_setup_storybook", file: "-", args: { outDir: "${OUT}/ds" } },
  // ---- design file: open, fixtures ----
  { tool: "figma_navigate", file: "d", args: { url: "${DESIGN_URL}" } },
  { tool: "figma_reconnect", file: "d", args: {} },
  { tool: "figma_list_open_files", file: "d", note: "again with a file open", args: {} },
  { tool: "figma_clear_console", file: "d", note: "again with a file open", args: {} },
  { tool: "figma_execute", file: "d", args: { code: "${DESIGN_SETUP}", timeout: 30000 }, capture: { "*": "result" } },
  { tool: "figma_call", file: "d", args: { tool: "figma_get_styles", arguments: '{"fileUrl":"${DESIGN_URL}"}' } },
  // ---- design file: reads ----
  { tool: "figma_cli_select_nodes", file: "d", args: { nodeIds: ["${FRAME}"] } },
  { tool: "figma_get_selection", file: "d", args: {} },
  { tool: "figma_capture_screenshot", file: "d", args: { nodeId: "${FRAME}", scale: 0.5 } },
  { tool: "figma_take_screenshot", file: "d", args: { nodeId: "${FRAME}", scale: 0.5 } },
  { tool: "figma_get_variables", file: "d", args: { format: "summary" } },
  { tool: "figma_get_token_values", file: "d", args: {} },
  { tool: "figma_get_text_styles", file: "d", args: {} },
  { tool: "figma_get_styles", file: "d", args: { fileUrl: "${DESIGN_URL}" } },
  { tool: "figma_get_design_system_summary", file: "d", args: {} },
  { tool: "figma_get_design_system_kit", file: "d", args: { format: "compact" } },
  { tool: "figma_search_components", file: "d", args: { query: "Parity" } },
  { tool: "figma_resolve_components", file: "d", args: { needs: ["a button"], askUser: false } },
  { tool: "figma_get_component", file: "d", args: { fileUrl: "${DESIGN_URL}", nodeId: "${COMP}" } },
  { tool: "figma_get_component_details", file: "d", args: { componentName: "ParityButton" } },
  { tool: "figma_get_component_image", file: "d", args: { fileUrl: "${DESIGN_URL}", nodeId: "${COMP}", scale: 1 } },
  {
    tool: "figma_get_component_for_development",
    file: "d",
    args: { fileUrl: "${DESIGN_URL}", nodeId: "${COMP}", includeImage: false },
  },
  { tool: "figma_get_component_for_development_deep", file: "d", args: { nodeId: "${COMP}" } },
  { tool: "figma_analyze_component_set", file: "d", args: { nodeId: "${SET}" } },
  { tool: "figma_get_file_data", file: "d", args: { fileUrl: "${DESIGN_URL}", depth: 1 } },
  { tool: "figma_get_file_for_plugin", file: "d", args: { fileUrl: "${DESIGN_URL}", depth: 1 } },
  { tool: "figma_lint_design", file: "d", args: { nodeId: "${FRAME}" } },
  { tool: "figma_audit_adherence", file: "d", args: { nodeId: "${FRAME}" } },
  { tool: "figma_audit_component_accessibility", file: "d", args: { nodeId: "${COMP}" } },
  { tool: "figma_audit_design_system", file: "d", args: { fileUrl: "${DESIGN_URL}" } },
  { tool: "figma_audit_design_system_report", file: "d", args: { fileUrl: "${DESIGN_URL}", format: "summary" } },
  { tool: "ds_dashboard_refresh", file: "d", args: { fileUrl: "${DESIGN_URL}" } },
  { tool: "figma_find_usages", file: "d", args: { kind: "variable", id: "${VAR_COLOR}" } },
  { tool: "figma_get_annotations", file: "d", args: { nodeId: "${FRAME}" } },
  { tool: "figma_get_annotation_categories", file: "d", args: {} },
  { tool: "figma_get_console_logs", file: "d", args: { count: 5 } },
  { tool: "figma_watch_console", file: "d", args: { duration: 1 } },
  { tool: "figma_get_design_changes", file: "d", args: {} },
  { tool: "figma_get_animations", file: "d", args: { nodeId: "${FRAME}" } },
  { tool: "figma_list_shaders", file: "d", args: {}, capture: { SHADER: "available.0.id" } },
  { tool: "figma_get_code_layers", file: "d", args: {} },
  { tool: "figma_get_slots", file: "d", args: { nodeId: "${SLOT_COMP}" } },
  { tool: "figma_get_comments", file: "d", args: { fileUrl: "${DESIGN_URL}" } },
  {
    tool: "figma_get_file_versions",
    file: "d",
    args: { fileUrl: "${DESIGN_URL}", max_versions: 3 },
    capture: { VERSION_A: "versions.1.id", VERSION_B: "versions.0.id" },
  },
  {
    tool: "figma_get_file_at_version",
    file: "d",
    args: { fileUrl: "${DESIGN_URL}", version_id: "${VERSION_A}", depth: 1 },
  },
  {
    tool: "figma_diff_versions",
    file: "d",
    args: { fileUrl: "${DESIGN_URL}", from_version: "${VERSION_A}", to_version: "${VERSION_B}" },
  },
  {
    tool: "figma_generate_changelog",
    file: "d",
    args: { fileUrl: "${DESIGN_URL}", from_version: "${VERSION_A}", to_version: "${VERSION_B}" },
  },
  {
    tool: "figma_get_changes_since_version",
    file: "d",
    args: { fileUrl: "${DESIGN_URL}", since_version: "${VERSION_A}" },
  },
  {
    tool: "figma_blame_node",
    file: "d",
    args: { fileUrl: "${DESIGN_URL}", node_id: "${FRAME}", target_child_node_id: "${RECT}", max_versions_to_walk: 3 },
  },
  { tool: "figma_get_library_components", file: "d", args: { libraryFileUrl: "${DESIGN_URL}", limit: 5 } },
  { tool: "figma_get_library_variables", file: "d", args: {} },
  { tool: "figma_get_library_component_by_key", file: "d", args: { componentKey: "${COMP_KEY}" } },
  { tool: "figma_get_library_analytics", file: "d", args: { asset: "component", metric: "usages" } },
  { tool: "figma_check_library_parity", file: "d", args: { components: ["Button"] } },
  {
    tool: "figma_check_design_parity",
    file: "d",
    args: { nodeId: "${COMP}", codeSpec: { visual: { borderRadius: "6px" } } },
  },
  { tool: "figma_get_code_connect_map", file: "d", args: { nodeId: "${COMP}", repoRoot: "${FIXTURE_APP}" } },
  { tool: "figma_audit_code_connect", file: "d", args: { repoRoot: "${FIXTURE_APP}" } },
  {
    tool: "figma_preview_code_connect",
    file: "d",
    planOnly: true,
    args: {
      plan: true,
      mode: "instances",
      nodeId: "${FRAME}",
      repoRoot: "${FIXTURE_APP}",
    },
  },
  {
    tool: "figma_generate_code_connect",
    file: "d",
    args: {
      targets: [{ nodeId: "${COMP}", component: "Button", source: "src/components/Button.jsx" }],
      repoRoot: "${FIXTURE_APP}",
      write: false,
    },
  },
  { tool: "figma_generate_component_doc", file: "d", args: { fileUrl: "${DESIGN_URL}", nodeId: "${COMP}" } },
  { tool: "figma_export_tokens", file: "d", args: { format: "css-vars", outputPath: "${OUT}/tokens.css" } },
  {
    tool: "figma_export_assets",
    file: "d",
    args: { nodeIds: ["${RECT}"], format: "PNG", outputDir: "${OUT}/assets", overwrite: true },
  },
  // ---- design file: writes ----
  {
    tool: "figma_create_child",
    file: "d",
    args: { parentId: "${FRAME}", nodeType: "RECTANGLE", properties: { name: "child rect" } },
  },
  { tool: "figma_clone_node", file: "d", args: { nodeId: "${RECT}" } },
  { tool: "figma_move_node", file: "d", args: { nodeId: "${RECT}", x: 10, y: 10 } },
  { tool: "figma_resize_node", file: "d", args: { nodeId: "${RECT}", width: 50, height: 40 } },
  { tool: "figma_rename_node", file: "d", args: { nodeId: "${RECT}", newName: "parity rect renamed" } },
  { tool: "figma_set_fills", file: "d", args: { nodeId: "${RECT}", fills: [{ type: "SOLID", color: "#1463FF" }] } },
  {
    tool: "figma_set_strokes",
    file: "d",
    args: { nodeId: "${RECT}", strokes: [{ type: "SOLID", color: "#000000" }], strokeWeight: 2 },
  },
  { tool: "figma_set_text", file: "d", args: { nodeId: "${TEXT}", text: "parity text 2" } },
  { tool: "figma_set_layout", file: "d", args: { nodeId: "${FRAME}", mode: "VERTICAL", gap: 8, padding: 12 } },
  { tool: "figma_bind_tokens", file: "d", args: { nodeId: "${FRAME}", bindings: { gap: "${VAR_FLOAT}" } } },
  { tool: "figma_set_image_fill", file: "d", args: { nodeIds: ["${RECT}"], imageData: PNG_1PX } },
  {
    tool: "figma_import_image",
    file: "d",
    args: { images: [{ data: PNG_1PX, name: "parity png" }], parentId: "${FRAME}" },
  },
  {
    tool: "figma_import_svg",
    file: "d",
    args: { svgs: [{ markup: "${ICON_SVG}", name: "parity icon" }], parentId: "${FRAME}" },
  },
  { tool: "figma_set_description", file: "d", args: { nodeId: "${COMP}", description: "Parity button" } },
  { tool: "figma_set_annotations", file: "d", args: { nodeId: "${RECT}", annotations: [{ label: "parity note" }] } },
  {
    tool: "figma_instantiate_component",
    file: "d",
    args: { componentKey: "${COMP_KEY}", nodeId: "${COMP}", parentId: "${FRAME}" },
  },
  { tool: "figma_set_instance_properties", file: "d", args: { nodeId: "${INSTANCE}", properties: { Label: "Go" } } },
  {
    tool: "figma_add_component_property",
    file: "d",
    args: { nodeId: "${COMP}", propertyName: "Show icon", type: "BOOLEAN", defaultValue: true },
    capture: { PROP: "propertyName" },
  },
  {
    tool: "figma_edit_component_property",
    file: "d",
    args: { nodeId: "${COMP}", propertyName: "${PROP}", newValue: { defaultValue: false } },
  },
  { tool: "figma_delete_component_property", file: "d", args: { nodeId: "${COMP}", propertyName: "${PROP}" } },
  {
    tool: "figma_execute",
    file: "d",
    note: "helper: the current page back to the parity page (a READ_VIOLATION reopens the tab on the first page)",
    args: {
      code: 'await figma.setCurrentPageAsync(await figma.getNodeByIdAsync("${PAGE}")); return figma.currentPage.id;',
    },
  },
  {
    tool: "figma_create_component_set",
    file: "d",
    args: { baseComponentId: "${COMP}", properties: { Size: ["S", "M"] }, name: "ParitySized", parentId: "${SECTION}" },
  },
  { tool: "figma_arrange_component_set", file: "d", args: { componentSetId: "${SET}" } },
  { tool: "figma_create_slot", file: "d", args: { nodeId: "${SLOT_COMP}", name: "body" } },
  {
    tool: "figma_add_slot_property",
    file: "d",
    args: { nodeId: "${SLOT_COMP}", propertyName: "content", frameNodeId: "${SLOT_FRAME}" },
  },
  {
    tool: "figma_append_to_slot",
    file: "d",
    args: { instanceId: "${SLOT_INSTANCE}", slotName: "body", nodeType: "RECTANGLE" },
  },
  { tool: "figma_reset_slot", file: "d", args: { instanceId: "${SLOT_INSTANCE}", slotName: "body" } },
  { tool: "figma_create_variable_collection", file: "d", args: { name: "parity tool collection" } },
  {
    tool: "figma_create_variable",
    file: "d",
    args: { name: "parity/new", collectionId: "${COLLECTION}", resolvedType: "FLOAT", valuesByMode: { "${MODE0}": 4 } },
  },
  {
    tool: "figma_batch_create_variables",
    file: "d",
    args: {
      collectionId: "${COLLECTION}",
      variables: [
        { name: "parity/batch1", resolvedType: "STRING" },
        { name: "parity/batch2", resolvedType: "BOOLEAN" },
      ],
    },
  },
  { tool: "figma_update_variable", file: "d", args: { variableId: "${VAR_FLOAT}", modeId: "${MODE0}", value: 12 } },
  {
    tool: "figma_batch_update_variables",
    file: "d",
    args: { updates: [{ variableId: "${VAR_FLOAT}", modeId: "${MODE1}", value: 16 }] },
  },
  { tool: "figma_rename_variable", file: "d", args: { variableId: "${VAR_FLOAT}", newName: "parity/space-renamed" } },
  { tool: "figma_add_mode", file: "d", args: { collectionId: "${COLLECTION}", modeName: "Contrast" } },
  {
    tool: "figma_rename_mode",
    file: "d",
    args: { collectionId: "${COLLECTION}", modeId: "${MODE1}", newName: "Night" },
  },
  {
    tool: "figma_setup_design_tokens",
    file: "d",
    args: {
      collectionName: "parity tokens",
      modes: ["Light"],
      tokens: [{ name: "color/primary", resolvedType: "COLOR", values: { Light: "#1463FF" } }],
    },
  },
  {
    tool: "figma_import_tokens",
    file: "d",
    args: { payload: '{"spacing":{"sm":{"$type":"dimension","$value":"4px"}}}', format: "dtcg" },
  },
  {
    tool: "figma_extend_library_collection",
    file: "d",
    args: { collectionId: "${COLLECTION}", name: "parity extended" },
  },
  {
    tool: "figma_reset_variable_override",
    file: "d",
    args: { collectionId: "${COLLECTION}", variableId: "${VAR_COLOR}" },
  },
  { tool: "figma_import_library_variable", file: "d", args: { variableKey: "${VAR_COLOR_KEY}" } },
  { tool: "figma_apply_animation", file: "d", args: { nodeId: "${FRAME}", preset: "Opacity" } },
  {
    tool: "figma_export_animation",
    file: "d",
    args: { nodeId: "${FRAME}", format: "GIF", outputPath: "${OUT}/anim.gif", overwrite: true },
  },
  { tool: "figma_manage_animation_styles", file: "d", args: { action: "list_presets" } },
  { tool: "figma_remove_animation", file: "d", args: { nodeId: "${FRAME}", all: true } },
  { tool: "figma_apply_shader", file: "d", args: { nodeId: "${RECT}", shaderId: "${SHADER}" } },
  { tool: "figma_manage_dev_resources", file: "d", args: { action: "list", nodeIds: ["${COMP}"] } },
  {
    tool: "figma_import_html",
    file: "d",
    args: { html: "<div style='display:flex;gap:8px'><button>OK</button></div>" },
  },
  {
    tool: "figma_execute_across_files",
    file: "d",
    args: { code: "return figma.root.name", fileKeys: ["${DESIGN_KEY}"] },
  },
  { tool: "figma_get_design_changes", file: "d", note: "after the writes", args: {} },
  { tool: "figma_reload_plugin", file: "d", args: {} },
  { tool: "figma_delete_variable", file: "d", args: { variableId: "${VAR_DELETE}" } },
  // Destructive gates: plan only (the confirm needs the owner's words).
  { tool: "figma_delete_variable_collection", file: "d", args: { collectionId: "${COLLECTION_DELETE}", plan: true } },
  { tool: "figma_delete_node", file: "d", args: { nodeId: "${DEL_RECT}" } },
  // ---- design file: gates (plan only) ----
  {
    tool: "figma_post_comment",
    file: "d",
    args: { fileUrl: "${DESIGN_URL}", message: "parity test comment", plan: true },
    planOnly: true,
  },
  {
    tool: "figma_delete_comment",
    file: "d",
    args: { fileUrl: "${DESIGN_URL}", comment_id: "0", plan: true },
    planOnly: true,
  },
  {
    tool: "figma_publish_code_connect",
    file: "d",
    args: { fileKey: "${DESIGN_KEY}", repoRoot: "${FIXTURE_APP}", dryRun: true, plan: true },
    planOnly: true,
  },
  {
    tool: "figma_unpublish_code_connect",
    file: "d",
    args: { mode: "files", fileKey: "${DESIGN_KEY}", repoRoot: "${FIXTURE_APP}", dryRun: true, plan: true },
    planOnly: true,
  },
  // ---- FigJam file ----
  { tool: "figma_navigate", file: "b", args: { url: "${BOARD_URL}" } },
  { tool: "figjam_create_sticky", file: "b", args: { text: "parity A" }, capture: { STICKY_A: "data.id" } },
  {
    tool: "figjam_create_stickies",
    file: "b",
    args: { stickies: [{ text: "parity B" }, { text: "parity C" }] },
    capture: { STICKY_B: "data.results.0.id" },
  },
  { tool: "figjam_create_connector", file: "b", args: { startNodeId: "${STICKY_A}", endNodeId: "${STICKY_B}" } },
  { tool: "figjam_create_shape_with_text", file: "b", args: { text: "parity shape" } },
  { tool: "figjam_create_section", file: "b", args: { name: "parity section" } },
  { tool: "figjam_create_table", file: "b", args: { rows: 2, columns: 2 } },
  { tool: "figjam_create_code_block", file: "b", args: { code: "const a = 1;", language: "JAVASCRIPT" } },
  { tool: "figjam_auto_arrange", file: "b", args: { nodeIds: ["${STICKY_A}", "${STICKY_B}"] } },
  { tool: "figjam_get_board_contents", file: "b", args: {} },
  { tool: "figjam_get_connections", file: "b", args: {} },
  {
    tool: "figjam_generate_diagram",
    file: "b",
    args: { mermaid: "flowchart LR\n A --> B" },
    capture: { DIAGRAM: "diagramId" },
  },
  { tool: "figjam_read_diagram", file: "b", args: { diagramId: "${DIAGRAM}" } },
  { tool: "figjam_replace_diagram", file: "b", args: { diagramId: "${DIAGRAM}", mermaid: "flowchart LR\n A --> C" } },
  // ---- Slides file ----
  { tool: "figma_navigate", file: "s", args: { url: "${SLIDES_URL}" } },
  { tool: "figma_create_slide", file: "s", args: {}, capture: { SLIDE: "data.id" } },
  { tool: "figma_list_slides", file: "s", args: {} },
  { tool: "figma_get_slide_grid", file: "s", args: {} },
  { tool: "figma_get_slide_content", file: "s", args: { slideId: "${SLIDE}" } },
  { tool: "figma_add_text_to_slide", file: "s", args: { slideId: "${SLIDE}", text: "parity" } },
  {
    tool: "figma_add_shape_to_slide",
    file: "s",
    args: { slideId: "${SLIDE}", shapeType: "RECTANGLE", x: 10, y: 10, width: 100, height: 50 },
  },
  { tool: "figma_set_slide_background", file: "s", args: { slideId: "${SLIDE}", color: "#F0F0F0" } },
  { tool: "figma_set_slide_transition", file: "s", args: { slideId: "${SLIDE}", style: "DISSOLVE" } },
  { tool: "figma_get_slide_transition", file: "s", args: { slideId: "${SLIDE}" } },
  { tool: "figma_skip_slide", file: "s", args: { slideId: "${SLIDE}", skip: true } },
  { tool: "figma_duplicate_slide", file: "s", args: { slideId: "${SLIDE}" }, capture: { SLIDE2: "data.newId" } },
  { tool: "figma_focus_slide", file: "s", args: { slideId: "${SLIDE}" } },
  { tool: "figma_get_focused_slide", file: "s", args: {} },
  { tool: "figma_reorder_slides", file: "s", args: { grid: [["${SLIDE2}", "${SLIDE}"]] } },
  { tool: "figma_delete_slide", file: "s", args: { slideId: "${SLIDE2}", plan: true } },
  // Last: in grid view the Slides editor hides the left sidebar, so the core location proof of later writes in this
  // tab fails (DENIED_FILE "this file is in unknown"; a fresh tab proves it again).
  { tool: "figma_set_slides_view_mode", file: "s", args: { mode: "grid" } },
];
