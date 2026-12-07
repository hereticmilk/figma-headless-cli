// The 30 tools of the bridge comparison (part 3): 15 read, 15 write, of different kinds. Both sides run on the same
// test file after one fixture script (DESIGN_SETUP of suite.ts, run through figma-headless-cli), so the
// node ids are the same. Bridge side: the agent calls each tool through the figma-console MCP server of its session
// while the owner's Figma Desktop shows the test file with the Desktop Bridge plugin running, and saves each result with
// compat/scripts/compare.ts record. figma-headless-cli side: compare.ts ours. Diff: compare.ts diff.
// Order: the reads first, then the writes; each write targets its own fixture node, so the two sides do not depend on
// each other's writes (the bridge side runs on a second fixture set: FIXTURE_B, created by the same script).
export interface SampleCase {
  tool: string;
  args: Record<string, unknown>;
}

export const SAMPLE30: SampleCase[] = [
  // read
  { tool: "figma_get_status", args: {} },
  { tool: "figma_list_open_files", args: {} },
  { tool: "figma_get_selection", args: {} },
  { tool: "figma_get_variables", args: { format: "summary" } },
  { tool: "figma_get_token_values", args: {} },
  { tool: "figma_get_text_styles", args: {} },
  { tool: "figma_get_design_system_summary", args: {} },
  { tool: "figma_get_design_system_kit", args: { format: "compact" } },
  { tool: "figma_search_components", args: { query: "Parity" } },
  { tool: "figma_get_component_details", args: { componentName: "ParityButton" } },
  { tool: "figma_get_file_for_plugin", args: { fileUrl: "${DESIGN_URL}", depth: 1 } },
  { tool: "figma_capture_screenshot", args: { nodeId: "${FRAME}", scale: 0.5 } },
  { tool: "figma_find_usages", args: { kind: "variable", id: "${VAR_COLOR}" } },
  { tool: "figma_get_slots", args: { nodeId: "${SLOT_COMP}" } },
  { tool: "figma_lint_design", args: { nodeId: "${FRAME}" } },
  // write
  {
    tool: "figma_create_child",
    args: { parentId: "${FRAME}", nodeType: "RECTANGLE", properties: { name: "cmp child" } },
  },
  { tool: "figma_set_fills", args: { nodeId: "${RECT}", fills: [{ type: "SOLID", color: "#1463FF" }] } },
  {
    tool: "figma_set_strokes",
    args: { nodeId: "${RECT}", strokes: [{ type: "SOLID", color: "#000000" }], strokeWeight: 2 },
  },
  { tool: "figma_rename_node", args: { nodeId: "${RECT}", newName: "cmp rect renamed" } },
  { tool: "figma_resize_node", args: { nodeId: "${RECT}", width: 50, height: 40 } },
  { tool: "figma_move_node", args: { nodeId: "${RECT}", x: 10, y: 10 } },
  { tool: "figma_set_text", args: { nodeId: "${TEXT}", text: "cmp text" } },
  { tool: "figma_set_layout", args: { nodeId: "${FRAME}", mode: "VERTICAL", gap: 8, padding: 12 } },
  { tool: "figma_set_description", args: { nodeId: "${COMP}", description: "cmp description" } },
  {
    tool: "figma_create_variable",
    args: { name: "cmp/new", collectionId: "${COLLECTION}", resolvedType: "FLOAT", valuesByMode: { "${MODE0}": 4 } },
  },
  { tool: "figma_update_variable", args: { variableId: "${VAR_FLOAT}", modeId: "${MODE0}", value: 12 } },
  {
    tool: "figma_instantiate_component",
    args: { componentKey: "${COMP_KEY}", nodeId: "${COMP}", parentId: "${FRAME}" },
  },
  { tool: "figma_set_instance_properties", args: { nodeId: "${INSTANCE}", properties: { Label: "Go" } } },
  { tool: "figma_clone_node", args: { nodeId: "${RECT}" } },
  { tool: "figma_delete_node", args: { nodeId: "${DEL_RECT}" } },
];
