// Own compat tools (not in the Desktop Bridge). Light module: no browser import (src/meta.ts, src/openapi.ts use it).
import type { ToolDef } from "./schema.ts";

/**
 * Own compat tool (not in the bridge): set the selection by node ids. In Figma Desktop the person selects; in the
 * headless session nobody does, and many bridge tools fall back to the selection (figma_get_selection,
 * figma_audit_adherence, figma_export_assets, figma_blame_node, ...). Write class: a selection change sends a
 * multiplayer frame (probe 2026-12-03: multiplayerFrames 1).
 */
export const SELECT_TOOL: ToolDef = {
  name: "figma_cli_select_nodes",
  description:
    "figma-headless-cli only (not in the Desktop Bridge): select nodes by id in the open file (the file of figma_navigate, or fileKey), so that the bridge tools that use the current selection see it. An empty list clears the selection. All nodes must be on one page (else USAGE); nodes on another page switch the current page first.",
  inputSchema: {
    type: "object",
    properties: {
      nodeIds: {
        type: "array",
        items: { type: "string" },
        maxItems: 500,
        description: "Node ids, for example ['12:3'].",
      },
      fileKey: { type: "string", description: "Run in this open file instead of the pinned one." },
    },
    required: ["nodeIds"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false },
};

/**
 * Own compat tool: the MCP resources of the upstream (MCP App views ui://..., skill://... texts). The figma-headless-cli MCP
 * server serves them as resources/list, resources/templates/list and resources/read, so that an app-capable client
 * gets the app view of figma_audit_design_system.
 */
export const RESOURCES_TOOL: ToolDef = {
  name: "figma_cli_resources",
  description:
    "figma-headless-cli only (not in the Desktop Bridge): the MCP resources of the bridge server. action list | templates | read (with uri). The figma-headless-cli MCP server uses it for resources/list and resources/read (MCP App views, skills).",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list", "templates", "read"] },
      uri: {
        type: "string",
        description: "read: the resource uri, for example ui://figma-console/design-system-dashboard.",
      },
    },
    required: ["action"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false },
};

/** Own compat tool: compact read of a node tree (src/compact.ts; detail inspect: src/figdiff.ts). */
export const READ_TOOL: ToolDef = {
  name: "figma_cli_read",
  description:
    "figma-headless-cli only: token-efficient read of a node tree. detail minimal (id, name, type, size), compact (+ layout, fills and strokes, radius, opacity, text, component and properties, bound variables; instances as a stub), full (+ position, effects, constraints, instance children), inspect (CSS-like Inspect projection of figdiff, no ids). Invisible nodes and default values are left out; variables and styles appear by name, with one dictionary name -> id for writes. format outline gives one text line per node.",
  inputSchema: {
    type: "object",
    properties: {
      nodeId: { type: "string", description: "Root node (default: the current page)." },
      url: { type: "string", description: "File URL (default: the file of figma_navigate)." },
      fileKey: { type: "string", description: "File key (alternative to url)." },
      depth: { type: "integer", minimum: 0, maximum: 30, default: 3 },
      detail: { type: "string", enum: ["minimal", "compact", "full", "inspect"], default: "compact" },
      format: { type: "string", enum: ["json", "outline"], default: "json" },
      includeHidden: { type: "boolean", default: false },
      dedupe: {
        type: "boolean",
        default: true,
        description:
          "Siblings with the same structure as an earlier sibling become one line: same as #id, with their texts.",
      },
      maxNodes: { type: "integer", minimum: 1, maximum: 20000, default: 2000 },
      maxText: { type: "integer", minimum: 0, maximum: 5000, default: 200 },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false },
};

const SOURCE_INPUT: Record<string, unknown> = {
  type: "object",
  properties: {
    before: {
      type: "string",
      description:
        "The old side: a Figma design URL of the live file or a branch (/design/<main>/branch/<branch>/...), or a snapshot id (snap-..., from snapshot.save or version.save --snapshot). A ?version-id= URL gives NOT_IMPLEMENTED: its page shows the live document.",
    },
    after: {
      type: "string",
      description:
        "The new side (same forms). Default: the live file of before (of the snapshot file when before is a snapshot).",
    },
    nodeId: {
      type: "string",
      description:
        "Compare only this node and its descendants (a page id is a node id too). Default: all pages, or the scope of a snapshot side.",
    },
  },
  required: ["before"],
  additionalProperties: false,
};

/**
 * Own tools: figdiff in figma-headless-cli. Both sides are read in the Figma page (no REST, no
 * token, no .fig); read class.
 */
export const DIFF_TOOL: ToolDef = {
  name: "figma_cli_diff",
  description:
    "figma-headless-cli only: git-style Inspect diff (figdiff) of two Figma documents: the live file, a branch, or a snapshot (snapshot.save / version.save --snapshot). Layers added, removed and changed, with CSS-like property lines (- old / + new). Read in the Figma page; no REST token.",
  inputSchema: SOURCE_INPUT,
  annotations: { readOnlyHint: true, destructiveHint: false },
};

export const CHANGELOG_TOOL: ToolDef = {
  name: "figma_cli_changelog",
  description:
    "figma-headless-cli only: short changelog (figdiff) of two Figma documents: the live file, a branch, or a snapshot. Same inputs as figma_cli_diff. Read in the Figma page; no REST token.",
  inputSchema: SOURCE_INPUT,
  annotations: { readOnlyHint: true, destructiveHint: false },
};

export const OWN_TOOLS: readonly ToolDef[] = [SELECT_TOOL, RESOURCES_TOOL, READ_TOOL, DIFF_TOOL, CHANGELOG_TOOL];
