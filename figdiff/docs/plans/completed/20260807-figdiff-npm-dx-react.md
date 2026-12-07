# figdiff: bigint-фикс, semantic mapping registry, presentation-слой и публикация на npm

## Overview

Ядро (этапы 1–5 спеки) реализовано: 19 тестов и `npm run typecheck` проходят, покрытие 86.67% строк. Задача — довести проект до публикации на npm с DX, пригодным для веб/React-разработчиков, по выбранному варианту: библиотека + presentation-команды поверх JSON v1 + этап 6 спеки (versioned semantic mapping registry). JSON v1 основной команды остаётся байт-в-байт тем же, кроме одного обязательного расширения canonical domain (см. ниже).

Что выяснено измерением, а не из спеки:

1. **Блокер.** На реальном файле `_examples/test-file-b-before.fig` тулза падает: `E_UNSUPPORTED_VALUE: before node 12002:41802: /strokeSeed: unsupported bigint value`. `openfig-core` декодирует uint64-поля как `bigint`, а §5.1 спеки запрещает BigInt. Публиковать инструмент, который крэшится на обычном `.fig`, нельзя. Спека §10.4 прямо разрешает уточнять формат вместе с tests/spec до первого публичного релиза, поэтому canonical domain расширяется тегом `bigint` (lossless, без округления) и §5 спеки правится. Это единственное изменение JSON v1 в плане.

2. **Основание для DX.** На референсной паре: 26 926 nodes, 106 647 field changes, 182 различных path-паттерна, вывод 116 МБ. При этом топ паттернов — служебный шум: `**/assetRef/version` (~70k), `/editInfo/lastEditedAt` (6 831), `/userFacingVersion` (2 791), `/sharedSymbolVersion` (2 674), `/publishedVersion` (1 882), `/derivedSymbolData/**` (~3k). Реальные дизайн-изменения — короткий хвост: `/name`, `/transform/m02`, `/size/x`, `/fillPaints/**`, `/borderBottomWeight`, `/componentPropDefs`. Поэтому registry со статусом `internal` — не украшение, а механизм, который делает отчёт читаемым; presentation по умолчанию сворачивает `internal`.

3. Кандидаты mapping проверены по фикстуре: `/name`, `/visible`, `/opacity`, `/locked`, `/stackSpacing`(=`itemSpacing`), `/strokeWeight`, `/cornerRadius`, `/textData/characters`, `/fontSize`, `/fontName` присутствуют; `/size` = `{x,y}`, `/transform` = `{m00..m12}`, `/fillPaints[0]` = `{type,color,opacity,visible,blendMode}`. Поля `blendMode` и `reactions` на nodes в корпусе отсутствуют (0 вхождений) — их нельзя объявлять mapped, они остаются `unknown`. Типы nodes в файле — внутренние (`SYMBOL`, `ROUNDED_RECTANGLE`), а не публичные (`COMPONENT`, `RECTANGLE`).

4. Имя `figdiff` на npm свободно. `openfig-core@0.4.1` — MIT. Git remote не настроен, `npm whoami` не авторизован — сама публикация остаётся ручным шагом.

## Context

- Файлы ядра (есть, менять точечно): `src/cli.ts`, `src/canonical.ts`, `src/parser.ts`, `src/snapshot.ts`, `src/resources.ts`, `src/output.ts`, `src/errors.ts`, `src/version.ts`, `src/diff/{value,nodes,document}.ts`
- Новое: `src/semantics/{registry,converters}.ts`, `src/present/{classify,select,text,markdown}.ts`, `src/index.ts`, `types/semantics-baseline.ts`, `tsconfig.semantics.json`, `README.md`, `LICENSE`, `CLAUDE.md`
- Нормативная спека: `_doc/spec.md` (правится в §1.3, §5.1, §5.2, §5.4, §10.1, §10.4 и новый §11)
- Тесты: `test/*.test.mjs`, ESM `.mjs`, импортируют `src/*.ts` напрямую через type stripping Node 24+; запуск `node --test`
- Фикстуры: `_examples/*.fig` (в git не хранятся) — все новые тесты на корпусе обязаны пропускаться при отсутствии файлов
- Зависимости: runtime `openfig-core@0.4.1` (единственная); новые dev-only exact-pinned `@figma/plugin-typings@1.132.0`, `@figma/rest-api-spec@0.41.0` (разрешено §3.1 именно потому, что появятся tests, проверяющие registry)
- Существующие соглашения: core-модули не зависят от CLI; pure transforms не читают fs/clock/env и не мутируют parser output; ошибки — `FigDiffError` с кодом из таблицы §9.2

## Development Approach

- **Testing approach**: Regular (сначала код, потом тесты) — совпадает с текущим состоянием репозитория
- Каждая задача завершается полностью до перехода к следующей
- Тесты — `node:test` + `node:assert/strict` в `test/*.test.mjs`, без внешних тест-фреймворков
- Никакого нового runtime-зависимого кода: presentation и semantics — pure functions над `DiffDocumentV1`
- Semantic layer НЕ ДОЛЖЕН переименовывать raw paths, заменять `fieldChanges` или участвовать в coverage proof (§6.4)
- **CRITICAL: every task MUST include new/updated tests**
- **CRITICAL: all tests must pass before starting next task**

## Implementation Steps

### Task 1: Lossless bigint в canonical domain (разблокировать реальные файлы)

**Files:**
- Modify: `src/canonical.ts`, `src/diff/value.ts`, `_doc/spec.md`
- Modify: `test/canonical.test.mjs`, `test/diff.test.mjs`

- [x] добавить в `src/canonical.ts` тег `CanonicalBigInt = { readonly $figdiff: 'bigint'; readonly value: string }`, где `value` — результат `bigint.toString()` (десятичный, без ведущих нулей), включить его в `CanonicalTaggedValue`
- [x] обработать `typeof value === 'bigint'` в `toCanonicalValue` как leaf (не объект), убрать bigint из ветки `E_UNSUPPORTED_VALUE`
- [x] в `valuesEqual` сравнивать bigint через `===`; bigint и number считать неравными всегда (в т.ч. `1n` vs `1`), missing/undefined/null по-прежнему различать
- [x] убедиться, что `diff/value.ts` трактует bigint как leaf и выдаёт `add`/`remove`/`replace`, а не рекурсию по ключам
- [x] поправить спеку: §5.1 (bigint переходит из запрещённых в поддерживаемые значения), §5.2 (тег в `CanonicalTaggedValue` + пример), §5.4 (правило равенства bigint и запрет неявной коэрции к number), §10.1 (группа canonical: bigint round-trip)
- [x] написать тесты: bigint round-trip через canonical, `0n` ≠ `0`, `1n` ≠ `1`, отрицательные и >2^53 значения, замена bigint→bigint даёт один `replace` с точными строками
- [x] написать тест: пара `_examples/test-file-b-before.fig` → `_examples/test-file-b-after.fig` проходит end-to-end с exit 0 (skip при отсутствии файлов)
- [x] прогнать `npm run typecheck` и `npm test` — должны пройти до начала Task 2

### Task 2: Закрыть пробелы обязательных тестов §10.1 по ядру

**Files:**
- Modify: `test/parser.test.mjs`, `test/cli.test.mjs`, `test/diff.test.mjs`, `src/parser.ts`
- Create: `test/reference.test.mjs`

- [x] parser/validation: dangling parent GUID, hierarchy cycle, неизвестный top-level parser key падает, invalid `images`/`meta`/`thumbnail`, missing file → `E_READ`, невалидный архив → `E_PARSE` (для проверки декодированного документа `validateDocument` экспортирован из `src/parser.ts` как `validateFigDocument` — поведение не изменилось)
- [x] parser: путь с Unicode/эмодзи и пробелами читается (использовать реальные имена из `_examples`, skip при отсутствии)
- [x] generic diff: неизвестный новый ключ в `message`/`node`/`meta` сохраняется в diff и не теряется; `meta` absent vs empty object различаются
- [x] CLI: stdout — валидный JSON с indent 2 и одним LF, stderr пуст, exit 0; в выводе нет абсолютных путей (проверять отсутствие `resolve(cwd)` и `_examples` prefix в сериализованной строке)
- [x] CLI/детерминированность: два запуска на одной паре дают побайтово одинаковый вывод (на паре test-file-b); сравнение файла с самим собой даёт `hasChanges: false` и `sourceBytesEqual: true`
- [x] `test/reference.test.mjs`: e2e на референсной паре test-file-a — проверить SHA-256 из §10.2, прогнать `createDiffDocument` + `validateDiffDocument`, проверить согласованность summary без сериализации 116 МБ; skip при отсутствии фикстур
- [x] прогнать `npm test` — должны пройти до начала Task 3

### Task 3: Инфраструктура semantic mapping registry (этап 6 спеки)

**Files:**
- Create: `src/semantics/registry.ts`, `src/semantics/converters.ts`, `types/semantics-baseline.ts`, `tsconfig.semantics.json`, `test/semantics.test.mjs`
- Modify: `package.json`

- [x] `src/semantics/registry.ts`: типы `SemanticMappingStatus`, `PublicApiSurface`, `SemanticFieldMapping` дословно по §6.4; константа `FIGMA_API_BASELINES = { 'plugin-api': '1.132.0', 'rest-api': '0.41.0' }`
- [x] матчер `rawPathPattern`: `*` — один сегмент (array index/ключ), `**` — любой суффикс; `resolveMapping(rawPath)` возвращает mapping либо явный `unknown`-результат, никогда не угадывает (при нескольких совпадениях выигрывает самый специфичный, остальные возвращаются в `matches`)
- [x] `validateSemanticRegistry()`: `exact-public`/`derived-public` требуют `apiSurface`, `owner`, `property`, `sourceVersion` (= baseline), `documentation` (официальный `https://developers.figma.com/…`) и непустой `fixtureEvidence` формата `<fixture>#<pointer>`; `derived-public` дополнительно требует существующий `converter`; `internal`/`unknown` запрещают любые публичные поля; `id` и `rawPathPattern` уникальны; ошибки — отдельный `RegistryError extends Error` (не часть CLI-контракта §9.2, потому что это программная инвариантность, проверяемая тестами)
- [x] `src/semantics/converters.ts`: экспорт map детерминированных converters по id (`size-to-width-height`, `transform-to-relative-transform`); каждая функция чистая, без округления, без схлопывания множественных значений; неожиданная форма даёт явный `unconvertible`, а не догадку
- [x] добавить exact-pinned dev deps `@figma/plugin-typings@1.132.0` и `@figma/rest-api-spec@0.41.0`
- [x] `types/semantics-baseline.ts` + `tsconfig.semantics.json`: type-level проверка, что каждая пара `owner`/`property` существует в baseline typings (файл вне `test/`, чтобы `node --test` его не исполнял); `typecheck` в package.json прогоняет оба tsconfig
- [x] тесты: registry проходит структурную валидацию; нарушение каждого правила §6.4 в синтетическом mapping падает; converters детерминированы (два вызова — идентичный результат); неизвестный raw path остаётся `unknown`
- [x] прогнать `npm run typecheck` и `npm test` — должны пройти до начала Task 4

### Task 4: Классификация raw paths референсного корпуса

**Files:**
- Modify: `src/semantics/registry.ts`, `src/semantics/converters.ts`
- Create: `test/fixtures/corpus-path-classification.json`, `test/semantics-corpus.test.mjs`

- [x] заполнить `internal`-mappings для служебного шума, подтверждённого измерением: `**/assetRef/version`, `/editInfo/**`, `/userFacingVersion`, `/publishedVersion`, `/sharedSymbolVersion`, `/derivedSymbolData/**`, `/derivedSymbolDataLayoutVersion`, `/derivedTextData/**`, `/textUserLayoutVersion`, `/fontVersion`, `/strokeSeed`, `/guidPath/**` (взят как `**/guidPath/**`: top-level `/guidPath` в корпусе не встречается, реальные вхождения — вложенные)
- [x] заполнить `exact-public`-mappings, проверенные по фикстуре: `/name`→`BaseNodeMixin.name`, `/visible`→`SceneNodeMixin.visible`, `/opacity`→`BlendMixin.opacity`, `/locked`→`SceneNodeMixin.locked`, `/stackSpacing`→`AutoLayoutMixin.itemSpacing`, `/strokeWeight`→`MinimalStrokesMixin.strokeWeight`, `/cornerRadius`→`CornerMixin.cornerRadius`, `/textData/characters`→`TextNode.characters`, `/fontSize`→`TextNode.fontSize`, `/fontName`→`TextNode.fontName`; дополнительно per-leaf `/size/x`→`LayoutMixin.width`, `/size/y`→`LayoutMixin.height`, `/transform/m02`→`LayoutMixin.x`, `/transform/m12`→`LayoutMixin.y` (документированы как identical to `relativeTransform[0][2]`/`[1][2]`) — иначе топ-паттерны реальных дизайн-изменений остались бы `unknown`
- [x] заполнить `derived-public`-mappings с converters: `/size`→`width`/`height`, `/transform/**`→`LayoutMixin.relativeTransform` (`[[m00,m01,m02],[m10,m11,m12]]`), `/type`→публичный node type (`SYMBOL`→`COMPONENT`, `ROUNDED_RECTANGLE`→`RECTANGLE`, остальные 1:1; surface — `rest-api`, потому что именно она объявляет `CANVAS` и `REGULAR_POLYGON` дословно), `/fillPaints/**`→`MinimalFillsMixin.fills`, `/strokePaints/**`→`MinimalStrokesMixin.strokes`, `/exportSettings/**`→`ExportMixin.exportSettings` — с сохранением всех элементов массивов (одного непредставимого элемента достаточно, чтобы весь массив стал `unconvertible`, а не усох)
- [x] оставить `unknown` всё, что не подтверждено фикстурой (в частности `/componentPropRefs`, `/stackHorizontalPadding`, `blendMode` и `reactions` на nodes); ни одного guessed property. Уточнение измерения: `reactions` в корпусе действительно 0 вхождений, а node-level `blendMode` встречается в `test-file-b-*.fig`, но остаётся `unknown` — покрытие публичного enum по одному файлу не доказано
- [x] `test/fixtures/corpus-path-classification.json`: закоммиченный snapshot «path-паттерн → статус» по референсному корпусу (194 паттерна, 109 214 field changes: 96.9% `internal`, 1049 `exact-public`, 182 `derived-public`, 2137 `unknown`)
- [x] тесты: каждый `fixtureEvidence`-путь реально присутствует в указанной фикстуре; каждый path-паттерн из корпуса резолвится в явный статус; snapshot совпадает (дрейф ловится); проекция registry не меняет `fieldChanges` и результат `validateDiffDocument` (сравнить документ до и после вызова semantic-резолвинга); множественные paints/effects/ranges не схлопываются
- [x] прогнать `npm test` — должны пройти до начала Task 5

### Task 5: Presentation-рендереры поверх JSON v1

**Files:**
- Create: `src/present/classify.ts`, `src/present/select.ts`, `src/present/text.ts`, `src/present/markdown.ts`, `test/present.test.mjs`

- [x] `classify.ts`: разделение `fieldChanges` node-а на significant (`exact-public`/`derived-public`) и noise (`internal`/`unknown`) через `resolveMapping`; подсчёт свёрнутого
- [x] `select.ts`: фильтры `page` (имя CANVAS в breadcrumb), `frame` (имя любого ancestor), `type` (raw или публичный node type), `limit`; детерминированный порядок — significant-first, затем numeric node id; фильтры и лимиты не молчаливые: количество отброшенного возвращается в результате
- [x] `text.ts` — `renderSummary(document, options)` и `renderReport(document, options)`: масштаб изменений, добавленные/удалённые/изменённые nodes с breadcrumb-путём, точные before→after для примитивов, `bytes sha256:… (N)` для binary, `[N items]`/`{…}` для крупных структур с явной пометкой, что полные значения — в JSON v1
- [x] `markdown.ts` — тот же контент в Markdown для PR-комментариев; без ANSI-цветов, чтобы вывод оставался детерминированным
- [x] показывать публичный ярлык рядом с raw path (`/stackSpacing → AutoLayoutMixin.itemSpacing`), никогда не заменяя raw path
- [x] тесты на синтетическом `DiffDocumentV1`: свёртка noise и корректный счётчик скрытого, `--all`-режим показывает всё, каждый фильтр, стабильность порядка, оба формата, отсутствие абсолютных путей
- [x] прогнать `npm test` — должны пройти до начала Task 6

### Task 6: CLI-подкоманды `summary` / `report` + новый раздел спеки

**Files:**
- Modify: `src/cli.ts`, `_doc/spec.md`, `test/cli.test.mjs`

- [x] диспетчеризация: подкоманда только если `positionals[0]` — ровно `summary` или `report`; иначе поведение основной команды не меняется вообще (реализовано как проверка `argv[0]`: подкоманда обязана быть самым первым argument, поэтому ни одна option и ни один path не могут превратить основную команду в presentation-запуск)
- [x] `figdiff summary <before.fig> <after.fig>` и `figdiff report <before.fig> <after.fig>` считают diff в памяти, без промежуточных 116 МБ; `--json <file|->` читает ранее сохранённый diff вместо двух `.fig` (прочитанный документ проходит структурную проверку + `validateDiffDocument`)
- [x] опции `report`: `--format=text|md` (default `text`), `--all`, `--page=<name>`, `--frame=<name>`, `--type=<TYPE>`, `--limit=<n>`; `--json`/`--format`/`--exit-code` общие для обеих подкоманд, `report`-only опция у `summary` даёт `E_USAGE`
- [x] `--exit-code`: exit `3` при `summary.hasChanges === true` (отдельно от `1` = ошибка и `2` = usage, чтобы CI не путал крэш с изменениями); без флага — всегда `0`
- [x] обновить `--help`: основная команда, подкоманды, все опции, таблица exit codes
- [x] спека: новый `## 11` — presentation-команды как производные views над JSON v1, запрет менять факты, их exit codes; уточнить §1.3 (запрет human-readable вывода относится к основной команде) и §10.1 (группа тестов presentation/CLI); §10.3 дополнен модулями `src/present/`
- [x] тесты: вывод основной команды побайтово не изменился (сверка stdout с `serializeDiffDocument(diffFigFiles(...))`); exit codes всех подкоманд включая `3`; `stdout`/`stderr` дисциплина; `--json -` из stdin; неизвестная опция → `E_USAGE` и exit 2; `report --format=md` даёт Markdown
- [x] прогнать `npm test` — должны пройти до начала Task 7

### Task 7: Публичный API библиотеки и npm-упаковка

**Files:**
- Create: `src/index.ts`, `LICENSE`, `scripts/rewrite-declaration-extensions.mjs`
- Modify: `package.json`, `src/version.ts`, `test/cli.test.mjs`, `_doc/spec.md`
- Create: `test/package.test.mjs`

- [x] `src/index.ts`: реэкспорт `diffFigFiles`, `createDiffDocument`, `parseFigFile`, `serializeDiffDocument`, `validateDiffDocument`, `renderSummary`, `renderReport`, `resolveMapping`, `FIGMA_API_BASELINES`, `FigDiffError` и всех публичных типов (`DiffDocumentV1`, `DiffSummary`, `SourceDescriptor`, `NodeChange`, `NodeSide`, `ValueChange`, `CanonicalValue`, `BinaryValue`, `BlobChange`, `ImageChange`, `ThumbnailChange`, `SemanticFieldMapping`); дополнительно реэкспортированы markdown-рендереры и типы, без которых перечисленный API не типизируется у потребителя (`PresentOptions`, `SemanticResolution`, `SemanticMappingStatus`, `PublicApiSurface`, `RawFigFile`, `FigDiffErrorCode`, `NodeChangeCategory`, `BinaryPayload`, `FIGDIFF_VERSION`/`OPENFIG_CORE_VERSION`)
- [x] `package.json`: снять `private`, версия `0.1.0`, license `MIT`, `exports` (`.` → types + import, плюс `./package.json`), `files: ["dist", "README.md", "LICENSE"]`, `sideEffects: false`, `publishConfig.access: public`, keywords (figma, fig, diff, design-diff, design-review, ci, react), скрипты `test:coverage` и `prepublishOnly` (typecheck + test + build); `build` предваряется `clean`, чтобы устаревший `dist` (в нём лежал уже удалённый `inspect.js`) не попал в тарбол
- [x] `LICENSE` — MIT
- [x] синхронизировать `src/version.ts` с версией из package.json (тесты CLI больше не хардкодят строку версии, а импортируют `FIGDIFF_VERSION`; §10.4 спеки перестал утверждать, что формат остаётся `0.0.0`)
- [x] `test/package.test.mjs`: `FIGDIFF_VERSION` совпадает с `package.json`; сборка `npm run build` проходит; `node dist/cli.js --version` работает и shebang сохранён; `import('../dist/index.js')` отдаёт весь публичный API; относительные импорты в `dist` переписаны в `.js`; `npm pack --dry-run` не включает `_examples`, `_doc`, `test`, `types`, `.env`. Измерение: `rewriteRelativeImportExtensions` в tsc 7.0.2 переписывает `.ts`→`.js` только в JS-выводе, в `.d.ts` специфаер остаётся `.ts` — поэтому добавлен детерминированный post-build шаг `scripts/rewrite-declaration-extensions.mjs`, иначе опубликованные декларации ссылались бы на файлы, которых нет в тарболе
- [x] прогнать `npm run typecheck` и `npm test` — должны пройти до начала Task 8

### Task 8: README и DX-документация для веб/React-разработчиков

**Files:**
- Create: `README.md`, `CLAUDE.md`
- Modify: `_doc/spec.md`

- [x] README: что делает тулза, установка и `npx figdiff before.fig after.fig`, quickstart с реальным выводом `figdiff summary` и `figdiff report` на референсной паре (весь вывод в README скопирован из реальных прогонов, включая `report --format=md`)
- [x] README: раздел про масштаб — почему полный JSON на реальной паре ~116 МБ, что 80% field changes это внутренние version-бампы, и как читать результат через `report` (со счётчиком свёрнутого) или фильтры `--page`/`--frame`/`--type`. Измерение вместо оценки: полный JSON референсной пары — 116 093 691 байт, а доля `internal` среди 106 647 node field changes равна 97.5% (104 015), по корпусу целиком — 96.9%; в README указаны измеренные числа, а не «80%»
- [x] README: программный API на TypeScript (`import { diffFigFiles } from 'figdiff'`), типы, и React-рецепт — рендер diff-вьюера из `DiffDocumentV1` (summary + список node changes с breadcrumbs), явно отмечая, что viewer строится над JSON v1 и не меняет его факты
- [x] README: CI-рецепт GitHub Actions на `figdiff summary --exit-code` (exit 3 = есть изменения) и Markdown-отчёт в PR-комментарий через `figdiff report --format=md`
- [x] README: exit codes, гарантия детерминированности, ограничения (matching только по GUID, нет pixel diff, нет применения diff), privacy-предупреждение (diff так же чувствителен, как `.fig`), требование Node >= 24.12.0
- [x] `CLAUDE.md`: карта модулей, соглашения (core не зависит от CLI, pure transforms, semantic layer только поверх lossless diff), команды `npm test` / `npm run typecheck` / `npm run test:coverage`, `_doc/spec.md` как нормативный контракт
- [x] спека §10.4: обновить «текущее состояние» — этап 6 выполнен, этапы 7–8 (semantic records внутри JSON schema) остаются вне scope
- [x] тесты: `test/docs.test.mjs` — анти-дрейф документации: README документирует каждую CLI-опцию (список читается из `src/cli.ts`, а не дублируется) и все exit codes, каждый импорт из `'figdiff'` в README реально экспортируется из `src/index.ts`, версии в примерах вывода совпадают с `FIGDIFF_VERSION`/`OPENFIG_CORE_VERSION`, карта модулей `CLAUDE.md` покрывает все файлы `src/`, в документации нет абсолютных путей
- [x] прогнать `npm test` — должны пройти до начала Task 9

### Task 9: Verify acceptance criteria

- [x] прогнать `npm test` — все тесты проходят (126 тестов, 0 fail, 0 skipped: обе фикстурные пары на месте, поэтому corpus-тесты реально исполнились). После review-фиксов число выросло: 163 теста, 0 fail, 0 skipped с фикстурами; без них — 140 pass, 11 skipped, 0 fail (end-to-end путь `.fig` → документ покрыт синтетическими архивами и на чистом клоне)
- [x] прогнать `npm run typecheck` (оба tsconfig) — линтера в проекте нет, strict-typecheck является gate; оба прошли без вывода
- [x] прогнать `npm run test:coverage` и проверить покрытие ≥ 80% строк (базовая линия 86.67%) — фактически 96.14% строк / 90.15% branches / 98.65% functions; после review-фиксов 98.22% строк / 94.70% branches / 98.80% functions
- [x] прогнать `npm run build` и `npm pack --dry-run`, проверить состав и размер архива — 75 файлов, 71.9 kB packed / 326.2 kB unpacked; вне `dist/` только `LICENSE`, `README.md`, `package.json`; `_examples`, `_doc`, `test`, `types`, `scripts`, `src`, `.env` отсутствуют
- [x] проверить оба локальных reference pairs end-to-end: exit 0, валидный JSON, и `figdiff summary` даёт осмысленный человекочитаемый вывод — test-file-a: exit 0, stderr пуст, 116 093 691 байт (совпадает с числом в README), `schemaVersion: 1`, 106 647 field changes (104 015 internal); test-file-b: exit 0, stderr пуст, 317 197 884 байта, 8 bigint-тегов; в обоих выводах нет ни cwd, ни префикса `_examples/`; `summary`/`report` печатают только basename фикстуры
- [x] проверить, что вывод основной команды не изменился относительно pre-change прогона (кроме нового bigint-тега и версии tool) — сравнение предыдущей и текущей версий CLI на паре test-file-a: единственный diff во всех 116 МБ — `"version": "0.0.0"` → `"0.1.0"`. Пара test-file-b сравнению не поддаётся по построению: pre-change падал с `E_UNSUPPORTED_VALUE: before node 12002:41802: /strokeSeed: unsupported bigint value` (exit 1) — то есть второй допустимый дельтой является ровно bigint-тег, разблокировавший этот файл

## Post-Completion (manual, вне агентских чекбоксов)

- `npm login` и `npm publish` (сейчас `npm whoami` не авторизован)
- Создать git remote и добавить в package.json `repository`/`homepage`/`bugs` (сейчас remote отсутствует)
- Поставить git tag `v0.1.0`
