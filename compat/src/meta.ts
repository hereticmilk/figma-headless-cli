// Light CLI table of the compat operations (INTERFACES.md section 1): no browser import.
import type { OpMeta } from "../../src/optable.ts";
import { classOf, pinnedTools } from "./classes.ts";
import { OWN_TOOLS } from "./own-tools.ts";

export function compatMeta(): OpMeta[] {
  return pinnedTools()
    .tools.map((t) => ({
      id: t.name,
      route: `/tools/${t.name}`,
      cls: classOf(t),
      implemented: true,
      daemon: true,
      needsUrl: false,
    }))
    .concat([
      ...OWN_TOOLS.map((t) => ({
        id: t.name,
        route: `/tools/${t.name}`,
        cls: classOf(t),
        implemented: true,
        daemon: true,
        needsUrl: false,
      })),
    ]);
}
