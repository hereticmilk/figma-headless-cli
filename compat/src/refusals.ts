// Tools that the headless bridge does not support, refused on the client side too (the CLI and the MCP server answer
// without the daemon). Light module: no browser and no upstream import (src/cli.ts and compat/src/mcp.ts use it).
import { CliFailure } from "../../src/errors.ts";

/**
 * The Token Browser (an MCP App of the upstream) keeps one lastFileUrl for all sessions of the shared upstream; the
 * headless bridge does not support it. Its data comes from the data tools.
 */
export const TOKEN_BROWSER_TOOLS: readonly string[] = [
  "figma_browse_tokens",
  "token_browser_refresh",
  "token_browser_export",
];
/** The MCP App view of the Token Browser (not served). */
export const TOKEN_BROWSER_URI = "ui://figma-console/token-browser";
export const TOKEN_BROWSER_NOT_SUPPORTED =
  "the Token Browser (MCP App) is not supported in the headless bridge; read the variables with figma_get_variables or the core variables.* operations, and write token files with figma_export_tokens.";

/** The tool that a call runs: the inner tool of figma_call (its arguments carry the name). */
function innerTool(id: string, body: Record<string, unknown>): string {
  return id === "figma_call" && typeof body["tool"] === "string" ? body["tool"] : id;
}

/** NOT_SUPPORTED for a call of a Token Browser tool (also through figma_call), else undefined. */
export function localRefusal(id: string, body: Record<string, unknown>): CliFailure | undefined {
  const t = innerTool(id, body);
  return TOKEN_BROWSER_TOOLS.includes(t)
    ? new CliFailure("NOT_SUPPORTED", `${t}: ${TOKEN_BROWSER_NOT_SUPPORTED}`)
    : undefined;
}
