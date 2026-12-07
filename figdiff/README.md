# figdiff in figma-headless-cli

The Inspect diff engine of figdiff 0.2.0 absorbed into figma-headless-cli and covered by its [Apache-2.0 license](../LICENSE). It compares two Figma documents
and prints a git-style Inspect diff (CSS-like property lines) or a short changelog. Language: STE.

- Sources: only what figma-headless-cli reads in the Figma page: the live file, a branch URL, and snapshots (`snapshot.save`, `version.save --snapshot`). A version URL (`?version-id=`) gives `NOT_IMPLEMENTED`: the Plugin API in a version page shows the live document (gate run 2026-12-04).
  No `.fig` files, no REST API, no token.
- Use it through figma-headless-cli: `figma_cli_diff` and `figma_cli_changelog` (`../docs/REFERENCE.md`, `../compat/src/figdiff.ts`).
- What is carried and what is not: `MIGRATION.md`. The contract of the engine: `_doc/spec-v2.md` (its REST and `.fig`
  parts are history). The original README: `_doc/README-figdiff-0.2.0.md`.

```sh
npm ci --ignore-scripts   # dev types only (@figma/plugin-typings, @figma/rest-api-spec)
npm test                  # node --test: 311 tests
npm run typecheck         # src (strict, exactOptionalPropertyTypes) and the type-level proof types/normalize-baseline.ts
```

Example (figma-headless-cli daemon running):

```sh
bin/figma-headless-cli snapshot save https://www.figma.com/design/<key>/   # gives snapshotId; scope: the current page
# ... changes ...
bin/figma-headless-cli call figma_cli_diff --input '{"before":"<snapshotId>"}'
```
