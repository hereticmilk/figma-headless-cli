---
# figdiff v2: этапы 3–6 — matching, Inspect diff, renderer и CLI

## Current production work (2026-10-09, closed 2026-11-10)

The active user goal is a production CLI for developers and LLMs, with priority
on remote Figma files and their version history. The user also requested branch
merge/conflict assistance and readable diffs/changelogs without raw Figma service
JSON. These requirements extend the historical two-snapshot specification below.
The checked historical items are implementation history, not proof that this
expanded production goal is complete.

- [x] Run live version discovery and previous/current comparison on the Design
  Kit file. The latest save has no Inspect changes; the CLI returns 0 with empty
  stdout. A range starting at “Before Icon Button XL” returns 3 and real changes.
- [x] Repair the real-file timeout: 30 seconds was insufficient for the body.
  Requests now default to 120 seconds, support `FIGDIFF_TIMEOUT_MS`, and explain
  a deadline failure. Pinned snapshot reuse is verified without a token/network.
- [x] Record 76 read-only `getCSSAsync()` observations from eight design pages,
  a same-session REST snapshot, and a minimized fresh local export under
  `test/fixtures/inspect-captures`. Real layout assertions cover both adapters;
  this is partial CSS acceptance, not a blanket equivalence claim.
- [x] Correct hug/fill sizing and preserve known CSS value changes when variable
  names are unavailable. Remove position uncertainty for normal-flow layers.
- [x] Preserve a real changed-version component under
  `test/fixtures/remote-history` and exercise the actual CLI/history/cache pipeline.
- [x] Finish CSS acceptance across the supported features. Captures verify
  border shorthands, independent zero edges, font metadata weights,
  Auto/percentage line heights, percentage tracking, and section/group behavior.
  Complete section/frame/group, row, wrapping frame, slot, absolute indicator,
  text-label, dashed-border, padding and absolute Loader/Badges Group fixtures
  replay both original adapters in the golden suite. The text labels retain all
  six original CSS declarations and residual typography evidence. Layout
  defaults omit redundant gaps and retain explicit alignment; local slot type
  follows its explicit property reference, legacy or modern.
  Fill-only text overrides preserve uniform typography, while base paint/font
  edits and variable retargets remain reviewable for mixed runs.
  Paint and gradient aliases preserve same-color retargets.
- [x] Read the archive's document color profile and support explicitly supplied
  remote profiles through `--color-profile srgb|display-p3`. Missing profiles
  remain unavailable; color and token edits still retain comparison evidence.
  The text golden's remote P3 profile is an explicit enrichment linked to the
  original Plugin API observation, not a fabricated field in its REST capture.
- [x] Project verified local OpenType settings and explicit REST flags as
  `font-feature-settings`, with deterministic, validated tags. Captured local
  ligature settings reproduce `'liga' off, 'clig' off`; the matching REST styles
  omit those flags and remain unavailable. Unhandled typography detail and
  feature edits with missing font metadata retain comparison evidence.
- [x] Close the complete-CSS gaps the release gate names: padding; `top` and
  `left`; and proven bound variable syntax (2026-11-10). A padded frame, the
  Loader (`left: 35px; top: 8px`, token-bound width) and Badges Group
  (`left: 16px; top: -8px`, token-bound gap) replay every captured declaration
  through both adapters. Closing them required three projector/adapter
  corrections found by the captures: a clipping frame never states
  `overflow: hidden` (now the structural `clip content` flag), the modern
  parameter table supersedes the legacy binding table, and an omitted
  `codeSyntax` map is the unset field. The REST adapter has no token names, so
  it replays the fallback and the Plugin-observed binding identity.
  Mixed text, gradients, grid, min/max sizes and text truncation remain outside
  the captured categories and stay unavailable values or review evidence.
- [x] Complete guarded integration of local instance expansion and effective
  values. Reusable pure helpers retain definitions and override contexts,
  reproduce recorded nested-instance identities/order, resolve proven scoped
  property swaps and variants, and read exact referenced style versions plus
  derived geometry. Missing definitions, ambiguous styles, unresolved slots,
  mode-dependent variants and unsupported swaps remain unavailable. The local
  adapter now expands proven descendants; unresolved names omit their branch,
  unresolved styles and scaled dimensions retain field-level uncertainty.
  Incomplete branches never fabricate additions/deletions in mixed or local
  comparisons. Internal library canvases supply definitions but do not appear
  as design pages. The fresh archive normalizes to 66,383 design nodes including
  45,947 virtual descendants; this does not establish complete CSS equivalence.
  Compact captures retain definition subtrees and hide support roots while
  preserving descendant phases. Alias/default edits retain comparison evidence.
- [x] Resolve virtual paint aliases and font size, line height and letter spacing
  from exact variable references, inherited explicit modes and text-style
  precedence. Missing mode selection remains unavailable unless every mode is
  present and resolves equally. Replayed captures cover light/platform modes,
  token alpha and node/style typography bindings. Hidden children retain their
  fixed/hug size; stale absolute flags outside auto layout are inactive.
- [x] Complete the instance-value audit beyond paints and typography
  (2026-11-10), measured on the complete October export against the pinned REST
  version of the same revision. Default modes (first authored sort position),
  mode selection across published collection versions, detached styles (the
  null reference), numeric weight tokens, lining/tabular numerals, modern slot
  references and property-swapped nested instances are resolved from evidence
  recorded in the fixtures, together with stale style copies on physical
  layers, cleared bindings a legacy table still carries, grid hug sizing,
  round-less shapes and widgets REST does not describe. The comparison went
  from 143,715 review items and 631 known value disagreements to 63,800 and 13.
  Of the review items 58,401 are one-sided format limits. Remaining
  local-adapter incompleteness is explicit: 5,399 unresolved comparisons
  (unexpanded instance branches, unresolved or token-bound styles, scaled
  dimensions and unnamed token retargets) and 2,072 REST instance descendants
  the adapter declines to expand, including swap names that real files resolve
  both ways. The 13 remaining value disagreements are twelve instance-swap
  property targets (seven with equal display names and different component
  identity, five where REST reports the variant a mode-dependent expression
  selects) and one polygon radius token REST does not report; none is on the
  committed pair. REST states a stale stored weight under a weight token,
  so the REST adapter no longer asserts it. The available REST credential
  expired; all REST evidence is from the immutable snapshot cache.
- [x] Extend the read-only desktop recorder to retain exact CSS alongside font
  features, ancestor mode context, collection defaults and bounded variable
  alias dependencies. Failed or mixed binding roots remain explicit; VM tests
  verify preserved CSS, inaccessible metadata and traversal limits. The capture
  guide identifies concrete nodes for the remaining checks. Recorder preparation
  alone does not count as evidence or close the acceptance gate.
- [x] Add four complete October 9 CSS goldens for background, opacity, a shadow
  with backdrop blur, and nonzero letter spacing. Both original adapters replay
  every declaration, and tests compare goldens with their immutable Plugin
  observations. Uniform blurs use half the authored radius; group drop shadows
  use filters; shadow zeros and multiword font families match captured CSS.
  Bound uniform blur syntax remains unavailable until observed.
  The local export predated the remote revision. A fresh export was requested
  within a recorded stable-version window. These node-level CSS goldens do not
  establish revision equivalence.
- [x] Resolve exact scalar variables for spacing, padding, radius, stroke width,
  dimensions and opacity, plus proven effect color/radius/vertical-offset
  aliases. Modern parameter tables replace legacy tables on the same source
  record; computed instance geometry wins over authored dimension tokens.
  New compact captures replay these rules and preserve unknown-mode evidence.
  Captured hidden auto-height text retains CSS height omission in the REST
  adapter. Unknown parent layout no longer implies known `inline-flex`.
- [x] Retain nested effect-member alias identity in both adapters. Shadow and
  blur tokens stay attached to their own CSS property and member, and aggregate
  effect aliases cannot fabricate a member or turn list order into a change.
- [x] Reproduce all six recorded CSS declarations for the real wrapping Frame 6,
  retaining its 12 original children from the local export and full pinned REST
  cache. AUTO alignment needs a visible, in-flow, non-stretch child witness;
  documented SPACE_BETWEEN omits inactive cross spacing. Unknown modes preserve
  the known main gap without turning declaration grouping into false changes.
  The release check now requires captured sizing/layout regimes and proven
  bound CSS variable syntax, in addition to the existing property coverage.
- [x] Keep remembered grid settings out of the rendered comparison when final
  node and parent layout inputs prove grid is inactive. The original adapter
  evidence remains intact, and active or unavailable grid context keeps review
  items. A mutation of the real wrapping frame verifies the former false change
  now produces an empty semantic diff.
- [x] Keep hide/show as a structural Boolean and project explicit aspect ratios.
  Preserve exact dash-pattern differences alongside the supported dashed border.
  Reconcile equivalent gap, padding, radius and border declaration groupings during
  comparison, including a shared grouping for all three merge inputs.
- [x] Add a readable changelog view using semantic changes, including additions,
  removals, renamed/moved layers, and unavailable comparisons.
  The real changed-version report shrank from roughly 17,600 to 548 lines.
  Default diffs also use readable uncertainty states and lossless float32
  decimal formatting; real captures now cover radii, font styles, and opacity.
- [x] Add branch conflict analysis against an explicit shared base and a useful
  merge review. Whether resolutions should also be applied to Figma is a pending
  user clarification; no write/apply workflow has been authorized or implemented.
  `--base` now reviews base/target/incoming changes, subtree delete/edit
  conflicts, reordering, concurrent parent cycles, and CSS shorthand overlaps.
  Concurrent moves to different positions in the same parent are conflicts;
  ordinary diffs/changelogs show child order once on the parent without treating
  sibling insertions/deletions as reordering.
  Real remote history was exercised with three pinned, cached revisions.
- [x] Reconcile release gates and current documentation with the final scope,
  verify the installed package and complete the production audit (2026-11-10).
  The former gate demanded zero indeterminate records between a local and a
  REST reading of one design, which the contract itself rules out: §4.4 keeps a
  property one format cannot state as `unavailable`. The gate now requires no
  added or removed layer, no differing value and no unresolved comparison, and
  accepts only a comparison in which exactly one format answers
  `not-in-source-format`; `divergence.json` pins those records. The pair is the
  October 8 export and the REST version 6 minutes 43 seconds older, validated
  by complete-document node identity; the August pair could not be kept because
  its export no longer exists. `npm run release:check` passes. This
  reconciliation and the promotion of `_doc/spec-v2.md` below were decided
  during an unattended run and are the two decisions to review.

## Overview

Реализовать оставшийся pipeline из `_doc/spec-v2.md`: lineage-aware matching, contextual Inspect CSS projection с golden corpus, semantic `InspectDiff` и git-style renderer, затем переключить CLI на `--local`/`--remote`. JSON v1 и его library API остаются отдельной compatibility/diagnostic surface, а legacy CLI заменяется целевой командой.

## Context

- Files involved: `src/sources/*`, `src/remote/*`, `src/normalize/*`, новые `src/match/*` и `src/inspect/*`, `src/cli.ts`, `src/index.ts`, `README.md`, `CLAUDE.md`, `_doc/spec-v2.md` и соответствующие `test/*`.
- Related patterns: pure transforms below the I/O boundary; injected `fetch`/environment/cache options; `node:test` + `node:assert/strict`; deterministic comparison through `compareCodePoints`; shared escaping in `src/inspect/escape.ts`.
- Dependencies: без новых runtime-зависимостей. Golden fixtures сохраняют вход normalized model и эталон `getCSSAsync()`; Figma desktop/Plugin API не становится runtime dependency.
- Предпосылка: завершить branch-поля (`claimedMainFileKey`, `branchOfFileKey`) и REST validation из стадий 1–2, так как они необходимы для lineage, renderer identity и CLI.

## Development Approach

- **Testing approach**: TDD для pure matching, projection, semantic diff и rendering; regular с немедленными integration tests для source loading, cache и CLI streams.
- Complete each task fully before moving to the next.
- Для любого dynamic text использовать `src/inspect/escape.ts`; сортировать по исходным Unicode code points до escaping и оставлять IDs только невидимым final tie-breaker.
- Не использовать `DiffDocumentV1`, raw semantic registry и `src/present/*` для Inspect semantics либо renderer.
- **CRITICAL: every task MUST include new/updated tests.**
- **CRITICAL: all tests must pass before starting next task.**

## Implementation Steps

### Task 1: Завершить branch sources и реализовать lineage-aware node matching

**Files:**
- Modify: `src/sources/ref.ts`, `src/sources/snapshot.ts`, `src/remote/client.ts`, `src/normalize/remote.ts`, `src/errors.ts`, `src/index.ts`
- Create: `src/match/lineage.ts`, `src/match/nodes.ts`
- Modify: `test/sources.test.mjs`, `test/remote-client.test.mjs`, `test/normalize-remote.test.mjs`, `test/package.test.mjs`
- Create: `test/match.test.mjs`

- [x] Парсить branch URL в собственный `fileKey` branch и `claimedMainFileKey`; проверять URL-заявку только по `mainFileKey` REST response, принимать branch, адресованный плоским `/design/<branch-key>`.
- [x] Добавить доказанный `branchOfFileKey` в snapshot/descriptor и сохранить identity branch по собственному file key; сделать недопустимые combinations namespace/source и mismatch claim response явными `FigDiffError`.
- [x] Добавить `E_PROJECT` в общий error contract для будущих projection invariant failures.
- [x] Вычислять pair-level lineage в порядке `source-id`, доказанный `branch`, консервативный cross-format `node-graph`, затем `none`; сохранить точные anchor/parent counters.
- [x] Match-ить nodes по ID при `source-id`/`branch`/`node-graph`, затем уникальным `definitionKey` только для `COMPONENT`/`COMPONENT_SET`; остальные candidates оставлять remove/add. Branch ID matching включён после выполнения следующего gate.
- [x] Покрыть branch URL/response validation, main↔branch и branch↔branch lineage, ID collision разных file keys, границы node-graph threshold, unique/ambiguous definition keys и запрет fallback для `INSTANCE`.
- [x] Сохранить реальную main/branch пару и подтвердить сохранение node IDs до нормативного принятия branch ID matching. Офлайн-тест `test/match.test.mjs` проверяет сохранённую пару из `test/fixtures/branch-pair`. Все 173/173 node IDs сохраняют id/type/parent. Branch ID matching включён.
- [x] Run `npm test` and `npm run typecheck` — must pass before task 2.

### Task 2: Построить contextual Inspect projector и golden corpus

**Files:**
- Create: `src/inspect/project.ts`, `src/inspect/project-registry.ts`
- Modify: `src/normalize/model.ts`, `src/normalize/registry.ts`
- Create: `test/inspect-project.test.mjs`, `test/fixtures/inspect-golden/*.json`
- Modify: `test/normalize-equivalence.test.mjs`, `test/normalize-corpus.test.mjs`, `test/fixtures/equivalence/format-divergence.json`

- [x] Спроецировать полный `SourceSnapshot` в typed developer property maps, читая parent/child layout context и сохраняя tri-state `value`/`absent`/`unavailable`.
- [x] Реализовать утверждённый minimum corpus: fixed/hug/fill dimensions, auto-layout direction/wrap/gap/padding, positioning, fills/strokes/radii/effects/opacity/blend, typography/text, visibility/clipping и stable image identity.
- [x] Сравнивать bound variable identity с resolved CSS value: выводить WEB syntax только при полностью доказанном token metadata, не создавать ложные changes при недоступной metadata.
- [x] Перенести component properties исключительно из explicit normalized metadata, сохранить internal key/order отдельно от rendered display value и не разбирать node names.
- [x] Преобразовать unsupported Inspect-relevant evidence в typed projection results; не создавать cross-format evidence diff только по различным fingerprints.
- [x] Добавить versioned synthetic-reference fixtures с normalized node input, CSS/adapter provenance, default/internal fields, mixed text, variables и каждой tri-state комбинацией; закрепить schema/projection тестами и добавить tooling в `scripts/inspect-golden-capture`.
- [x] Record real `getCSSAsync()` observations through the read-only Desktop Bridge and replay complete captured fixtures through both original adapters. The corpus now includes the 2026-10-08 captures; the earlier August bridge limitation is historical. Complete CSS coverage remains an open release requirement in the current production work above.
- [x] Run `npm test` and `npm run typecheck` — must pass before task 3.

### Task 3: Ввести semantic `InspectDiff` и scope hierarchy

**Files:**
- Create: `src/inspect/model.ts`, `src/inspect/diff.ts`
- Modify: `src/sources/snapshot.ts`, `src/index.ts`
- Create: `test/inspect-diff.test.mjs`
- Modify: `test/package.test.mjs`

- [x] Определить и экспортировать public types `InspectDiff`, descriptors, node/property/projection changes, `DisplayOccurrence` и `LineageEvidence`.
- [x] Собрать semantic diff из двух complete snapshots, matcher-а и projector-а: known property changes, indeterminate records, `complete` и все summary counters.
- [x] Вычислять scope independently on обеих сторонах; группировать cross-scope move под after scope с fallback before scope, сохраняя реальные `beforeScope`/`afterScope`.
- [x] Добавить deterministic descriptors с complete paths, child-index `documentOrder`, occurrences из полного snapshot и точными subtree descendant counts.
- [x] Проверить semantic tests added/removed/changed layers, rename/move, cross-scope move без ложного scope rename, duplicate paths/properties, incomplete evidence и summary invariants.
- [x] Run `npm test` and `npm run typecheck` — must pass before task 4.

### Task 4: Реализовать pure git-style Inspect renderer

**Files:**
- Create: `src/inspect/render.ts`
- Create: `test/inspect-render.test.mjs`
- Modify: `src/index.ts`, `test/package.test.mjs`, `test/escape.test.mjs`

- [x] Рендерить `InspectDiff` без доступа к snapshots: deterministic scope/layer headers, шесть упорядоченных hunks, final projection hunk, value syntax, occurrences и empty stdout for known empty diff.
- [x] Реализовать headers для changed/add/remove scope/layer и full paths для cross-scope moves, не печатая node IDs, raw paths, fingerprints, generated property suffixes либо raw instance-swap IDs.
- [x] Сделать collapsing maximal fully added/removed subtree renderer-only, включая nested scopes, с одним точным `descendants` count и без удаления records из semantic API.
- [x] Применить common escaping ко всем source fragments и states; оставить indeterminate records видимыми через `?` и `<unavailable:reason>`.
- [x] Проверить exact output, ordering/tie-breakers, pure rename/move, duplicate occurrences, subtree collapsing, hostile Unicode/control input, branch/node-graph identity lines и воспроизводимость renderer только из `InspectDiff`.
- [x] Run `npm test` and `npm run typecheck` — must pass before task 5.

### Task 5: Добавить library comparison orchestration

**Files:**
- Create: `src/inspect/compare.ts`
- Modify: `src/remote/cache.ts`, `src/remote/versions.ts`, `src/index.ts`
- Create: `test/inspect-compare.test.mjs`
- Modify: `test/remote-cache.test.mjs`, `test/remote-versions.test.mjs`, `test/package.test.mjs`

- [x] Экспортировать `compareSources`, `compareRemoteHistory`, `listRemoteVersions` и `renderInspectDiff` как единую v2 library surface с инъектируемыми fetch/environment/cache dependencies.
- [x] Загрузить local и remote snapshots через существующие parsers/adapters; использовать immutable pinned cache, но обязательно проверять unversioned current через сеть.
- [x] Resolve one-remote previous/current и explicit `--from`/`--to`, исключить equal revisions и корректно cache historical branch snapshots under branch key.
- [x] Проверить local/local, remote/remote, local/remote и remote/local pipelines на committed clean-clone fixture, cache hit/miss, auth/error propagation, range semantics и отсутствие token в public result/cache diagnostics. Local source matrix создаёт deterministic `.fig` fixture из committed `openfig-core` test surface и больше не skip при отсутствии `_examples/*.fig`.
- [x] Run `npm test` and `npm run typecheck` — must pass before task 6.

### Task 6: Переключить CLI на целевую grammar и terminal source chooser

**Files:**
- Modify: `src/cli.ts`, `src/version.ts`
- Create: `src/cli/interactive.ts`
- Modify: `test/cli.test.mjs`, `test/docs.test.mjs`

- [x] Удалить positional inputs, `summary`/`report`, `--json`, formats, filters и Markdown path; принимать только §1.4 grammar через `parseSourceRefs`, `--help`, `--version`, `--exit-code`.
- [x] Wire CLI to v2 compare APIs and `renderInspectDiff`; направлять ошибки только в stderr, map `E_USAGE` в 2, other errors в 1, а changes/indeterminate в 3 только с `--exit-code`.
- [x] Реализовать `--list-versions` со stable escaped table и без comparison/rendering.
- [x] Реализовать stderr-only interactive selection только для one unversioned remote in TTY: branch/default/version steps, skipped branch steps, prevented equal same-branch versions и идентичное поведение от main или branch entry URL.
- [x] Покрыть CLI grammar/error matrix, four source combinations, previous/current вне TTY, redirected stdout, mocked terminal dialog, list output, exit code behavior и отсутствие raw identifiers/JSON в default stdout.
- [x] Run `npm test` and `npm run typecheck` — must pass before task 7.

### Task 7: Обновить контрактную документацию и выполнить полный acceptance gate

**Files:**
- Modify: `README.md`, `CLAUDE.md`, `_doc/spec-v2.md`, `test/docs.test.mjs`, `test/package.test.mjs`
- Create: `test/inspect-acceptance.test.mjs`

- [x] Обновить README для v2 CLI и semantic library API; убрать описания legacy CLI paths, сохранив отдельное описание compatibility JSON v1 library API.
- [x] Обновить CLAUDE module map, I/O boundary, public exports, commands и test conventions для новых inspect/matching modules.
- [x] Перевести `_doc/spec-v2.md` из contract candidate в текущий нормативный contract после выполнения real-fixture acceptance; оставить `_doc/spec.md` legacy JSON v1 reference. Выполнено 2026-11-10: статус спецификации, README и CLAUDE.md называют её текущим контрактом, §4.2 и §10 описывают закрытую acceptance и оставшиеся односторонние ограничения форматов.
- [x] Завершить full §10.1 acceptance настоящими equivalent local/REST и `getCSSAsync()` captures. Captured fixtures покрывают все категории release gate; local/REST пара одной ревизии даёт одинаковые 1 934 nodes, ни одного различающегося значения и ни одного неразрешённого сравнения. Complete CSS coverage and a validated same-revision pair are enforced by `scripts/check-release.mjs`.
- [x] После завершения adapter integration и real-fixture gates повторно выполнить `npm test`, `npm run typecheck`, `npm run build`, `npm run test:coverage`, installed-package smoke and `npm run prepublishOnly`; verify coverage is at least 80%. Результаты прогона 2026-11-10 записаны в разделе «Current production work».
---
