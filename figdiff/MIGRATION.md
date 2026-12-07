# figdiff in figma-headless-cli: migration note

## Source and licence

- Source: `figdiff` 0.2.0.
- The source revision used MIT. The engine is now first-party code under [the Apache-2.0 project license](../LICENSE).
- openfig-core 0.4.1 (MIT) was the `.fig` parser of figdiff. It is not carried and not a dependency here: the `.fig` source is out. No code of openfig-core is in this folder.
- Dev dependencies (types only, for the type-level proof `types/normalize-baseline.ts`): `@figma/plugin-typings` 1.132.0 (MIT), `@figma/rest-api-spec` 0.41.0 (MIT). The type check uses the TypeScript of figma-headless-cli (`../node_modules`).

## What figma-headless-cli gives

| Surface | figdiff 0.2.0 | figma-headless-cli |
|---|---|---|
| Diff | `figdiff --remote A --remote B` | `figma_cli_diff { before, after?, nodeId? }` (HTTP `POST /tools/figma_cli_diff`, CLI `figma-headless-cli call figma_cli_diff`, MCP `figma_cli_diff`) |
| Changelog | `figdiff ... --changelog` | `figma_cli_changelog` (same inputs) |
| Exit code 3 (changes) | `--exit-code` | `structuredContent.changes` (true: the figdiff rule `hasResult`) |
| Sources | local `.fig`, REST file, REST version, REST branch | live file and branch URL (read in the Figma page), snapshots; a version URL (`?version-id=`) is NOT_IMPLEMENTED: its page shows the live document |
| Projection of one node | — | `figma_cli_read { detail: "inspect" }` |

Both sides are read in the page with `exportAsync({ format: "JSON_REST_V1" })` of each page (with `nodeId` too; the result is then limited to the subtree of the node and the child order of its parent). That JSON has the shape of the REST file API. The figdiff REST adapter (`src/normalize/remote.ts`) reads it unchanged. `src/sources/rest-json.ts` `restDocument()` does the checks of the old REST `getFile` without the request. Code: `../compat/src/figdiff.ts`.

## Carried code

`src/canonical.ts`, `src/errors.ts`, `src/inspect/*` (project, diff, render, changelog, format, model, merge, color, effect-variables), `src/match/*`, `src/normalize/model.ts`, `src/normalize/registry.ts`, `src/normalize/remote.ts`, `src/sources/ref.ts`, `src/sources/snapshot.ts`. Changes to carried code: comments that named the REST client; the field `variables` of `SourceSnapshot` (only the `.fig` adapter set it; no carried code reads it); the type import of `RemoteFileResponse` moved to `src/sources/rest-json.ts`. Code style: the figdiff style (not the prettier style of figma-headless-cli), so a diff to the original stays small. The figma-headless-cli lint and format skip this folder; its checks are `npm test` and `npm run typecheck` here.

## Not carried, and why

| Part | Reason | Evidence |
|---|---|---|
| `.fig` source: `src/parser.ts`, `src/snapshot.ts`, `src/normalize/local.ts`, `src/normalize/instance-*.ts`, `src/normalize/variables.ts`, openfig-core | Owner: no local `.fig` source | — |
| REST source: `src/remote/client.ts`, `src/remote/cache.ts`, `src/remote/versions.ts`, `src/normalize/variable-sidecar.ts`, `FIGMA_TOKEN` | Owner: no REST API, no token | — |
| figdiff CLI: `src/cli.ts`, `src/cli/interactive.ts`, `src/index.ts`, `src/version.ts` | figma-headless-cli surfaces (CLI, HTTP, MCP) replace it | `compat/test/figdiff.test.ts` |
| v1 structural diff: `src/diff/*`, `src/present/*`, `src/semantics/*`, `src/output.ts`, `src/resources.ts`, `types/semantics-baseline.ts` | Not used by the Inspect diff (spec-v2); it diffs raw `.fig` records | `src/inspect/*` imports none of them |
| `src/inspect/compare.ts` | Loads `.fig` and REST sources; `compat/src/figdiff.ts` `readSource` replaces it | — |
| Three-way review (`--base`) as a tool | Library code is carried (`src/inspect/merge.ts`, tests `inspect-merge`); no figma-headless-cli tool yet. Follow-up: `figma_cli_merge_review { target, incoming, base }` | `inspect-merge.test.mjs` 15/15 |
| Version list | figdiff read it from REST. figma-headless-cli `version.list` reads the "Version history" panel (labels and times; ids are not shown). figma-headless-cli `version.save` returns the id (Plugin API `saveVersionHistoryAsync`), and the journal keeps the id of each version that figma-headless-cli made | `src/ui-ops.ts` `versionList` |
| Snapshot cache | REST cache only; a page read is not cached | — |
| Package and release (`dist`, `scripts/*`, `.github`, `CLAUDE.md`) | figdiff is not published from here | — |
| Fixtures of `.fig` files, `_examples/`, `local-rest-pair/`, `variables/`, part of `instance-tree/`, `equivalence/format-divergence.json` | Used only by tests that are not carried. `local-rest-pair` is not committed | `MIGRATION-files.tsv` |

## Fixture identifiers

The committed fixtures hold no real Figma component key or file key. Each real key (40 hex characters) and file key (22 characters) that the default betterleaks rules find was replaced one-to-one by a fixed fake (`0…0<n>` and `FFFFFFFFFFFFFF<n>`), in the same order, in every file of `test/`. Four provenance records state a sha256 of a fixture file: they now state the digest of the changed file, the digest of the original file (`originalSnapshotSha256`, `originalArchiveSha256`), and a field `sanitized`. All 311 tests pass on the changed fixtures. Keep raw captures outside the source tree. Before committing a fixture, replace private file names and identifiers with sample values. Keep the references between captures and refresh their digests. Run the package source check before including the fixture in an export.

## Branch parentage

REST stated `mainFileKey` in the response. The page states no main file key. figma-headless-cli takes the main key from the branch URL (`/design/<main>/branch/<branch>/`) and checks that `figma.fileKey` of the page is the branch key (`snapshotOf`: else `USAGE`). So a branch lineage is URL-proven plus page-proven for the branch key, not response-proven for the main key.

## Tests

Original: 59 files, 742 tests, 742 pass (`node --test` in `figdiff`, 2026-12-03). Port: 31 files, 311 tests, 311 pass, 0 skipped.

- `MIGRATION-files.tsv`: test count of each file, original and port.
- `MIGRATION-tests.tsv`: each test of a changed file (kept, changed, removed), the count of removed asserts, and the reason. Rules of the change: replace the REST client by `restDocument()` with the same body, file key and version; remove only code that needs a removed module (the `.fig` adapter, the CLI, the capture scripts); keep every remaining expected value; no skip.
- Some test names still say "both adapters". They keep the original name so that each row of `MIGRATION-tests.tsv` maps to the original test. They now check the REST-JSON adapter only.
- `remote-history-acceptance.test.mjs` is now a library test on the same two REST bodies: the same text asserts; the request counts and the offline cache checks are removed (no REST, no cache).
- The real-data gate of spec-v2 10.1 (one revision through two formats gives one projection) is re-established on the figma-headless-cli source with snapshots: a snapshot and a live read of one state give no record; two snapshots around one edit give exactly that edit. `test/figma-headless-cli-gate.test.mjs` with `test/fixtures/figma-headless-cli-gate/`.
