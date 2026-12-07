# figdiff

> **Archive.** This is the README of the separate package figdiff 0.2.0. It is history, not
> an instruction for this folder. The commands in "Development" `test:coverage`, `verify`, `smoke:package` and `prepublishOnly`
> do not exist in figma-headless-cli or in `figdiff/` here. The current commands: [the engine README](../README.md)
> (`npm test`, `npm run typecheck`) and [the README of figma-headless-cli](../../README.md#install-from-a-source-checkout)
> (`npm run check`; the release check is `npm run release:check`; `prepack` only builds `dist/`, it is not a check).

`figdiff` is a deterministic, git-style Inspect diff for Figma designs. It
compares local `.fig` snapshots, Figma Design URLs, or either combination, and
prints developer-facing structure, layout, style, typography, text, and component-property
changes. It does not print raw Figma JSON, node IDs, binary payloads, or ANSI.
Hide/show changes appear as `visible: true -> false` in the structure group.
`--changelog` gives a shorter review, and `--base` assists with branch conflicts.
Unavailable values use readable explanations, and CSS numbers remove float32
storage noise only when the displayed decimal preserves the stored value.

The Inspect contract is accepted against real Figma data. The release gate
compares a committed local export with the pinned REST version of the same
revision: both formats produce the same 1,934 layers on the captured page, no
value that both can state differs, and nothing is left unresolved. What remains
are properties that one format cannot state at all, which figdiff shows as `?`
instead of guessing:

- REST, in the request shape the CLI uses, has no parent-relative transform, so
  `top`, `left`, `right` and `bottom` of absolutely positioned layers are
  unknown for a remote source;
- REST omits the OpenType table of text with default features and can answer a
  stale stored number under a font-weight token, so `font-feature-settings`,
  `font-variant-numeric` and such a `font-weight` are unknown for a remote
  source;
- REST does not state the variant values of a component inside a component
  set, and a file response carries no token names (the Variables API is
  Enterprise-only) or document color profile;
- a local `.fig` does not state the default values of a component set or the
  property values of a component swapped inside an instance.

A mixed local/remote comparison of an unchanged design therefore still lists
these properties for review; a comparison within one format does not.

Local instances expand through available definitions, overrides, component
properties and exact-version styles. Exact variable references resolve paints,
typography, layout measures, opacity and shadows under inherited explicit modes
and otherwise under the default mode of their collection; computed instance
dimensions take precedence over authored size tokens. A nested instance whose
component was swapped takes the fields of its new component where the archive
proves they were not overridden. Unresolved slots, swap names that real files
resolve both ways, scaled dimensions and missing style metadata remain explicit
review items, and an instance branch that cannot be proven is reported as an
unexpanded subtree, never as added or removed layers. On the complete reference
document about 3% of the REST layers are such unexpanded instance descendants.
Internal library canvases supply definitions without appearing as design pages.

The real remote history, immutable cache, changelog, and three-way review are
covered by offline acceptance tests. Complete captured `getCSSAsync()` fixtures
replay both source adapters for a section, frame, group, auto-layout row,
wrapping frame, slots, a padded frame, absolutely positioned layers with zero
and nonzero offsets, a token-bound width and gap, two text labels, a dashed
border, background, opacity, shadow with backdrop blur, and nonzero letter
spacing; further observations verify specific declarations. Figma states
neither `visibility` for a hidden layer nor `overflow: hidden` for a clipping
frame, so both are structural flags (`visible`, `clip content`), and lining and
tabular numerals are `font-variant-numeric` keywords. CSS fidelity is
incomplete outside the captured categories: gradients, grid layout, min/max
sizes, text truncation and mixed text styles are reported as unavailable values
or review evidence rather than as CSS. Local archive profiles and explicitly
supplied remote profiles support sRGB and Display P3 CSS.
Wrapped track alignment uses the actual child layout context. Missing context
stays uncertain; space-between track distribution ignores inactive cross spacing.
Remembered grid settings do not create changes when the node and its parent
are both known to use other layouts.
Desktop captures also verify half-radius CSS blur values and group drop
shadows. Incomplete REST ligature flags remain uncertain instead of creating a
false font change. Multiword font families use CSS string quoting.

Requires Node.js >= 24.12.0. The current release is figdiff 0.2.0 (openfig-core 0.4.1).

## Install

```sh
npm install --save-dev figdiff
```

Remote comparisons read `FIGMA_TOKEN` from the environment. Never put a token
on the command line.

```sh
export FIGMA_TOKEN=... # needs file_content:read; history also needs file_versions:read
```

## CLI

For two-source diffs, source flags are in `before`, `after` order.

```sh
figdiff --local before.fig --local after.fig
figdiff --remote https://www.figma.com/design/BEFORE/Before --remote https://www.figma.com/design/AFTER/After
figdiff --local before.fig --remote https://www.figma.com/design/AFTER/After
figdiff --remote https://www.figma.com/design/BEFORE/Before --local after.fig
```

`--remote` accepts `https://www.figma.com/design/<file-key>[/name]`, the legacy
`https://www.figma.com/file/<file-key>[/name]`, and branch URLs of the form
`https://www.figma.com/design/<main-key>/branch/<branch-key>[/name]`.
`?version-id=<id>` pins any of these sources. A branch URL is fetched by its own
branch key; the main key in the URL is only a claim that must match the REST
response.

One unversioned remote is shorthand for its previous saved version versus its
current version. In an interactive terminal it offers a branch/version chooser
on stderr; stdout remains the same deterministic diff and can be redirected.
The chooser asks for base branch/version and compare branch/version. Branches
default to main and versions default to current; on the same branch, the chosen
base version is removed from the compare list, so accepting every default gives
current → previous. Select an older base and current comparison explicitly for
the usual previous → current direction. Files without branches skip both branch
questions.
Outside the chooser, `--from V` compares `V` to the current revision and
`--from V --to W` compares `V` to `W`. A URL pinned with `?version-id=V`
compares the nearest earlier saved version to `V`.
Use an explicit range when needed:

```sh
figdiff --remote https://www.figma.com/design/FILE/Name --from VERSION --to VERSION
figdiff --remote https://www.figma.com/design/FILE/Name --list-versions
figdiff --remote https://www.figma.com/design/FILE/Name --from VERSION --changelog
figdiff --remote https://www.figma.com/design/FILE/Name --from VERSION --color-profile display-p3
```

```text
figdiff --local <path> --local <path> [--changelog] [--exit-code]
figdiff --local <path> --remote <url> [--changelog] [--exit-code]
figdiff --remote <url> --local <path> [--changelog] [--exit-code]
figdiff --remote <url> --remote <url> [--changelog] [--exit-code]
figdiff --remote <url> [--from <version-id> [--to <version-id>]] [--changelog] [--exit-code]
figdiff --remote <url> --list-versions
figdiff --remote <target-url> --remote <incoming-url> --base <pinned-url> [--exit-code]
figdiff --help
figdiff --version
```

There are no positional inputs, `summary`, `report`, `--json`, format, filter,
Markdown, or raw-path modes in the v2 CLI. `--list-versions` prints an escaped
table only; it does not compare snapshots.

`--changelog` renders the same comparison as a concise review: added and removed
subtrees appear once, and changed layers show readable `before -> after` values.
It retains counts and explanations for properties that need manual review.
Reordered children appear as a readable `child order` change on their parent;
inserting or removing a sibling does not flag every shifted layer as reordered.
It works with either comparison form, keeps the same exit codes, and cannot be
combined with `--list-versions`. An unchanged comparison produces no output.

`--color-profile srgb|display-p3` supplies the profile that Figma REST omits.
Use it only when that profile applies to every compared remote revision,
including the base of a merge review. Local sources use their archive metadata.
Without a known profile, color changes remain visible as `color profile unavailable`
instead of being rendered as guessed sRGB CSS. The option does not apply to
`--list-versions` or a comparison of two local sources.

For branch merge assistance, supply the shared base explicitly. The first remote
is the target and the second is the incoming branch:

```sh
figdiff --remote https://www.figma.com/design/MAIN/Name \
  --remote https://www.figma.com/design/MAIN/branch/BRANCH/Name \
  --base 'https://www.figma.com/design/MAIN/Name?version-id=BASE_VERSION'
```

`--base` produces a read-only three-way review with base, target, and incoming
values. It identifies independent edits, matching edits, competing values,
delete/edit conflicts in subtrees, moves, renames, and child reordering.
Moving the same layer to competing positions in one parent is a conflict too.
Equivalent gap, padding, radius and border declarations use consistent members
across all three inputs, so shorthand differences do not create false conflicts.
Unavailable comparisons are marked for review. All three snapshots must belong
to the same file family, proved by remote metadata. The base URL must be pinned;
you select the shared revision, and figdiff does not infer a branch point from
timestamps. Pin the other URLs too for reproducible reviews that can reuse the
cache offline. `--base` cannot combine with `--from`, `--to`, `--list-versions`,
or `--changelog`. `--exit-code` still returns 3 for any reported change.

The review covers Inspect changes and does not certify that a complete Figma
merge is conflict-free. Resolve choices and apply the merge in Figma; figdiff
does not modify either file.

Exit codes:

| Code | Meaning |
| --- | --- |
| `0` | Comparison/listing succeeded. |
| `1` | Source, authentication, network, parse, or projection error. |
| `2` | Invalid CLI usage. |
| `3` | A known change or indeterminate record exists, only with `--exit-code`. |

Errors use `figdiff: E_CODE: message` on stderr. Source-derived text is escaped
so every logical record stays on one physical line. A remote branch retains its
own file key; response-proven parentage is reported as branch identity rather
than silently substituting the main-file key.

Stable `FigDiffError.code` values are separate from the numeric process exit
codes above:

| Error code | Meaning |
| --- | --- |
| `E_USAGE` | Invalid source or option combination. |
| `E_READ` | A local input or cache record could not be read. |
| `E_PARSE` | Local `.fig`, remote JSON, or a cache record could not be parsed. |
| `E_INVALID_DOCUMENT` | A document or node invariant is invalid. |
| `E_UNSUPPORTED_VALUE` | An input value cannot be represented exactly. |
| `E_INVALID_REFERENCE` | A blob or image reference is invalid. |
| `E_HASH_COLLISION` | One digest identifies different byte sequences. |
| `E_INTERNAL_COVERAGE` | An internal exhaustiveness invariant failed. |
| `E_SERIALIZE` | A legacy JSON result could not be serialized. |
| `E_WRITE` | Command output or the snapshot cache could not be written. |
| `E_REMOTE_URL` | A remote URL is unsupported or its branch claim conflicts with the response. |
| `E_AUTH` | `FIGMA_TOKEN` is missing or Figma returned 401. |
| `E_REMOTE_ACCESS` | Figma returned 403 or 404 without proving a more specific cause. |
| `E_VERSION` | A requested or previous version is unavailable. |
| `E_RATE_LIMIT` | Figma returned 429. |
| `E_NETWORK` | A remote request failed. |
| `E_PROJECT` | An Inspect projection or semantic-diff invariant failed. |

## Library API

The v2 comparison surface is dependency-injectable for `fetch`, environment,
cache settings, cancellation, and request deadlines. Remote requests default to
a 120-second transport/body timeout. Set `FIGDIFF_TIMEOUT_MS` for larger files
or slower connections; library callers can override it with
`CompareOptions.timeoutMs` (1–2147483647 milliseconds) or pass an `AbortSignal` as `CompareOptions.signal`.
`CompareOptions.colorProfile` supplies an explicitly known remote profile.
Direct normalization accepts the same metadata as
`normalizeRemoteDocument(response, source, { colorProfile: 'display-p3' })`.
`SourceSnapshot.colorProfile` records the typed value or its unavailability;
raw cached responses are kept unchanged.
It returns a semantic `InspectDiff`; `renderInspectDiff` and
`renderInspectChangelog` are pure and need only that result.

`compareMergeSources(base, target, incoming, options)` loads three remote sources
and returns a `MergeReview`. `createMergeReview` accepts their normalized
snapshots directly, and `renderMergeReview` renders the result without I/O.
`MergeReviewChange` carries readable values and a `MergeChangeStatus`
(`incoming`, `target`, `matching`, `conflict`, or `review`); its layer ID and
property key are programmatic identity and are omitted from text output.

```ts
import {
  compareSources,
  parseSourceRefs,
  renderInspectDiff,
  type CompareOptions,
  type InspectDiff,
} from 'figdiff';

const request = parseSourceRefs([
  '--local', 'before.fig', '--remote', 'https://www.figma.com/design/FILE/After',
]);
const [before, after] = request.sources;
const options: CompareOptions = { env: { FIGMA_TOKEN: process.env.FIGMA_TOKEN } };
const diff: InspectDiff = await compareSources(before!, after!, options);
process.stdout.write(renderInspectDiff(diff));
```

`compareRemoteHistory` implements one-remote previous/current and explicit
ranges; `listRemoteVersions(source, options?)` returns canonical version history.
The previously published `listRemoteVersions(client, source)` signature remains
supported for 0.1 consumers. `parseRemoteSource`,
`parseSourceRefs`, `normalizeLocalDocument`, `normalizeRemoteDocument`,
`inferLineage`, `matchNodes`, and `createInspectDiff` are
also public building blocks. Immutable pinned remote snapshots may use cache;
unversioned current snapshots always go to the network. Tokens never appear in
public results or cache diagnostics.

Remote fetches persist the full design JSON under the returned immutable version,
including a freshly fetched unversioned current response; current lookups still
bypass cache reads. Records use a per-user `0700` directory and `0600` files at
`$XDG_CACHE_HOME/figdiff/remote-snapshots` when an absolute XDG path is set,
`~/Library/Caches/figdiff/remote-snapshots` on macOS,
`%LOCALAPPDATA%/figdiff/remote-snapshots` on Windows when available, and
`~/.cache/figdiff/remote-snapshots` otherwise. Treat that directory as sensitive
design data. Library callers can set an absolute `CompareOptions.cacheDir`.

### JSON v1 compatibility API

The previous lossless JSON v1 library API remains available for compatibility
and diagnostics. It is not the v2 CLI contract. `_doc/spec.md` is its legacy
reference; `_doc/spec-v2.md` is the current Inspect contract. Its captured
`getCSSAsync()` fixtures and real local/REST pair are rechecked by the release
gate. A committed real main/branch capture proves
node-ID stability, so branch lineage is reported and enables exact-ID node
matching.

`diffFigFiles`, `createDiffDocument`, `parseFigFile`, `serializeDiffDocument`,
`validateDiffDocument`, `renderSummary`, `renderReport`,
`renderSummaryMarkdown`, `renderReportMarkdown`, and `resolveMapping` operate
on `DiffDocumentV1` and its raw structural model.

## Export inventory

Runtime exports: `FIGDIFF_VERSION`, `FIGMA_API_BASELINES`, `FigDiffError`,
`OPENFIG_CORE_VERSION`, `createDiffDocument`, `diffFigFiles`, `parseFigFile`,
`renderReport`, `renderReportMarkdown`, `renderSummary`,
`renderSummaryMarkdown`, `resolveMapping`, `serializeDiffDocument`,
`validateDiffDocument`, `createFigmaClient`, `describeSource`,
`formatVersionTable`, `inferLineage`, `listRemoteVersions`, `matchNodes`,
`normalizeLocalDocument`, `normalizeRemoteDocument`, `parseRemoteSource`,
`parseSourceRefs`, `resolveVersionRange`, `createInspectDiff`,
`renderInspectDiff`, `renderInspectChangelog`, `compareSources`, `compareRemoteHistory`,
`compareMergeSources`, `createMergeReview`, and `renderMergeReview`.

Type exports: `BinaryPayload`, `BinaryValue`, `BlobChange`, `CanonicalValue`,
`DiffDocumentV1`, `DiffSummary`, `FigDiffErrorCode`, `ImageChange`,
`NodeChange`, `NodeChangeCategory`, `NodeSide`, `PresentOptions`,
`PublicApiSurface`, `RawFigFile`, `SemanticFieldMapping`,
`SemanticMappingStatus`, `SemanticResolution`, `SourceDescriptor`,
`ThumbnailChange`, `ValueChange`, `AvailableValue`, `InspectInput`,
`InspectProjectionEvidence`, `InspectSourceDescriptor`, `LineageEvidence`,
`MatchedBy`, `NodeMatch`, `NodeMatchResult`, `NormalizedComponentProperty`,
`NormalizedNode`, `RemoteVersion`, `SourceIdentity`, `SourceRef`,
`SourceSnapshot`, `UnavailableReason`, `ColorProfile`, `DisplayOccurrence`, `InspectDiff`,
`InspectDiffSummary`, `InspectKnownGroup`, `InspectKnownPropertyChange`,
`InspectLayerDescriptor`, `InspectNodeChange`, `InspectProjectionChange`,
`InspectPropertyChange`, `InspectScopeChange`, `CompareOptions`, and
`CompareRemoteHistoryRange`.

## Development

```sh
npm test
npm run typecheck
npm run build
npm run test:coverage
npm run verify          # type checks, coverage >= 80%, and a clean build
npm run smoke:package   # install and exercise the actual npm tarball
npm run release:check   # real Figma CSS and local/REST acceptance evidence
npm run prepublishOnly  # all release gates, including the installed package
```

The test suite uses `node:test` and `node:assert/strict`. The CLI and renderer
are tested with injected streams and transport; no test needs a live Figma
account. `_doc/spec-v2.md` defines the current Inspect contract, while
`_doc/spec.md` remains the legacy JSON v1 reference.

## Release readiness

The automated suite and publish acceptance are separate checks. `npm run verify`
checks implementation correctness; `npm run release:check` recomputes the real
local/REST comparison and requires captured CSS coverage for layout, position,
style, typography, sizing and layout regimes, and a bound variable, with
provenance for both adapters. The comparison must report no added or removed
layer, no differing value and no unresolved comparison on a pair whose
provenance records validated same-revision evidence; a property that exactly
one format cannot state is the only record it accepts. Synthetic references
remain unit tests and cannot satisfy this release gate. Capture instructions
are in [the Figma capture plugin guide](scripts/inspect-golden-capture/README.md).

The committed evidence currently passes the gate. `npm publish` runs it before
the full verification and installed-package smoke test. Do not bypass it with
`--ignore-scripts`. Before publishing, review the version in `package.json`
and `src/version.ts`, run `npm pack --dry-run`, and publish from the reviewed
branch with an npm account authorized for `figdiff`. `npm pack` always rebuilds
`dist` so a stale build cannot enter a release artifact.

The GitHub Actions workflow checks the minimum Node version, Node 24 and 26 on
Linux, and Node 24 on macOS. A manual workflow run also checks release evidence.
The workflow has read-only repository permissions and does not publish packages.
It uses pinned [checkout](https://github.com/actions/checkout) and
[setup-node](https://github.com/actions/setup-node) actions.
