// Lists the resources and resource templates of the pinned upstream (isolated start, no Figma) and the _meta of its
// app tools. Usage: node compat/scripts/probe-resources.ts. Side effects: one upstream child for a few seconds.
import path from "node:path";
import { toolHome } from "../../src/paths.ts";
import { APPS_CAPABILITIES, listAllTools, startUpstream } from "../src/upstream.ts";

const up = await startUpstream({
  env: process.env,
  port: 9481,
  stateDir: path.join(toolHome(), "compat", "probe"),
  toolsets: "all",
  capabilities: APPS_CAPABILITIES,
});
try {
  const r = await up.client.listResources();
  console.log(
    "resources",
    JSON.stringify(r.resources.map((x) => ({ uri: x.uri, mimeType: x.mimeType, name: x.name }))),
  );
  const tpl = await up.client
    .listResourceTemplates()
    .catch((e: unknown) => ({ resourceTemplates: [], error: String(e) }));
  console.log("templates", JSON.stringify(tpl).slice(0, 400));
  for (const t of await listAllTools(up))
    if (t._meta !== undefined) console.log("tool", t.name, JSON.stringify(t._meta));
  const first = r.resources[0];
  if (first !== undefined) {
    const c = await up.client.readResource({ uri: first.uri });
    console.log(
      "read",
      first.uri,
      JSON.stringify(
        c.contents.map((x) => ({
          uri: x.uri,
          mimeType: x.mimeType,
          bytes: "text" in x ? String(x.text).length : 0,
          meta: x._meta,
        })),
      ),
    );
  }
} finally {
  await up.close();
}
