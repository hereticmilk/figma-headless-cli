// The pinned tool list of the upstream: a stable JSON form (sorted by name, keys sorted) so that a dump is
// byte-equal when the tool definitions are equal.
export interface ToolDef {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

export interface ToolList {
  upstream: string;
  version: string;
  count: number;
  tools: ToolDef[];
}

const upstreamPathExample = ["", "Users", "me", "project", "src", "components"].join("/");

/** Deep copy with sorted object keys and neutral values in the upstream documentation examples. */
export function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v !== null && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) o[k] = sortKeys((v as Record<string, unknown>)[k]);
    return o;
  }
  if (typeof v === "string") {
    return v
      .replace(upstreamPathExample, "/example/project/src/components")
      .replace(
        /(?<=hex string from search results, e\.g\., ')[a-f0-9]{40}/,
        "000000000000000000000000000000000000101c",
      );
  }
  return v;
}

export function normalizeToolList(version: string, tools: readonly ToolDef[]): ToolList {
  const sorted = [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return {
    upstream: "figma-console-mcp",
    version,
    count: sorted.length,
    tools: sorted.map((t) => sortKeys(t) as ToolDef),
  };
}
