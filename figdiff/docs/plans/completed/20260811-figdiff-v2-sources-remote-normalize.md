# figdiff v2, этапы 1–2: source refs, remote client и единая normalized model

## Overview

Реализовать этапы 1 и 2 из `_doc/spec-v2.md` §10.2: `SourceRef`, Figma REST client,
version resolver, pagination, immutable cache, `listRemoteVersions` и новые error codes;
затем `SourceSnapshot`/`NormalizedNode` и оба адаптера (local `.fig` и REST JSON)
с доказанной эквивалентностью общей публичной поверхности.

CLI в этом плане не переключается: `src/cli.ts`, JSON v1, `summary`/`report` и весь
legacy остаются как есть и продолжают проходить существующие тесты. Новый код доступен
только как library surface.

Matching (этап 3), Inspect projector (этап 4), `InspectDiff`/renderer (этап 5) и
переключение CLI (этап 6) — отдельные планы.

## Context

- Нормативный контракт: `_doc/spec-v2.md` §1–3, §8, §10.1 (блоки «Remote»,
  «Normalization и matching»), §10.2 пункты 1–2. `_doc/spec.md` остаётся контрактом
  реализованного JSON v1.
- Gap analysis: `gap.txt`, пункты 1–2 «Что осталось реализовать».
- Существующий код, который переиспользуется: `src/parser.ts` (`RawFigFile`,
  `parseFigFile`), `src/snapshot.ts` (hierarchy/breadcrumbs), `src/errors.ts`
  (`FigDiffError` + code table), `src/canonical.ts` (детерминированная канонизация
  значений).
- Существующий код, который НЕ переиспользуется: `src/semantics/registry.ts`
  (spec-v2 §10.2 прямо запрещает его как источник Inspect CSS), `src/present/*`,
  `src/diff/*`.
- Установленные факты по данным (проверено на `_examples`):
  - `message.originFileKey` — стабильный local identity (`local-origin-file`); `meta`
    содержит только `file_name`, `exported_at`, `client_meta`.
  - `SYMBOL`: `componentKey`, `variantPropSpecs`, `componentPropDefs`; `INSTANCE`:
    `symbolData.symbolID`, `componentPropAssignments`, `componentPropRefs`,
    `derivedSymbolData`.
  - `componentPropDefs[]` = `{ id: {sessionID, localID}, name, type, sortPosition,
    varValue }` — explicit definition order берётся из `sortPosition`, имя не парсится.
  - Raw types в корпусе: `DOCUMENT, CANVAS, VARIABLE_SET, VARIABLE, ROUNDED_RECTANGLE,
    FRAME, SYMBOL, INSTANCE, VECTOR, TEXT, BOOLEAN_OPERATION, SECTION, ELLIPSE,
    CONNECTOR, LINE`.
- Тестовые конвенции: `node:test` + `node:assert/strict`, импорт `src/*.ts` напрямую,
  фикстуры `_examples/*.fig` не коммитятся (тесты пропускаются через `existsSync`),
  committed snapshot-фикстуры в `test/fixtures/`.
- Зависимости: новых runtime-зависимостей нет. HTTP — глобальный `fetch` Node 24+,
  инъектируемый в тестах. Кэш — `node:fs` + `node:os`.

## Development Approach

- **Testing approach**: TDD для чистых функций (URL parsing, version resolver, ordering,
  escaping, normalization) — тест из формулировки spec-v2 §10.1 пишется первым;
  Regular для I/O-модулей (client, cache), где тест идёт сразу после реализации
  в той же задаче.
- Никакого сетевого доступа в тестах: `fetch` и `cacheDir` инъектируются опциями.
  Ни один тест не читает `FIGMA_TOKEN` из реального окружения.
- Спека, код и тесты меняются вместе: если реализация обнаруживает неточность
  в `_doc/spec-v2.md`, правка спеки входит в ту же задачу (перечислено в задаче 10).
- Каждая задача завершается полностью: `npm test` и `npm run typecheck` зелёные
  до начала следующей.
- **CRITICAL: every task MUST include new/updated tests**
- **CRITICAL: all tests must pass before starting next task**

## Implementation Steps

### Task 1: Error codes, SourceRef и разбор remote URL

**Files:**
- Modify: `src/errors.ts`
- Create: `src/sources/ref.ts`, `test/sources.test.mjs`

- [x] добавить в `FigDiffErrorCode` коды spec-v2 §8: `E_REMOTE_URL`, `E_AUTH`,
      `E_REMOTE_ACCESS`, `E_VERSION`, `E_RATE_LIMIT`, `E_NETWORK` (без `E_PROJECT` —
      он появится на этапе 4)
- [x] реализовать `SourceRef`, `SourceIdentity`, `SourceIdentityNamespace` (spec-v2 §3.1)
      и `parseRemoteSource(url)`: main-file key из `/design/<key>/…` и legacy
      `/file/<key>/…`, `version-id` из query, игнорирование `node-id`
- [x] отклонять `E_REMOTE_URL` для prototype/`/proto/`, Community, board/FigJam и URL
      без main file key; сообщение не угадывает причину сверх того, что видно из URL
- [x] реализовать `parseSourceRefs(args)` для пары source-флагов: порядок появления
      задаёт `before -> after`, один `--local`, больше двух source-флагов, `--from` без
      `--remote`, `--to` без `--from`, `--from/--to` при двух source, `version-id` вместе
      с `--from/--to`, `--list-versions` со вторым source — всё `E_USAGE` (spec-v2 §1.4).
      CLI это ещё не вызывает
- [x] тесты: таблица валидных/невалидных URL, извлечение key и version-id, полная
      матрица usage-ошибок из §1.4
- [x] `npm test` и `npm run typecheck` зелёные

### Task 2: Figma REST client

**Files:**
- Create: `src/remote/client.ts`, `test/remote-client.test.mjs`

- [x] `createFigmaClient({ fetch, token, baseUrl })` с `resolveFigmaToken(options)`,
      читающим `FIGMA_TOKEN` только здесь; token никогда не принимается аргументом CLI
      и не попадает в сообщения, `cause`, cache key или request metadata (маскирование
      в одном месте)
- [x] `getFile({ fileKey, versionId })` и `getFileVersions({ fileKey, pageParams })`:
      заголовок `X-Figma-Token`, SHA-256 канонического response body, отдельный тип
      `RemoteFileResponse` с `fileKey`, `versionId`, `name`, schema/version metadata
- [x] классификация ответов по публичному error contract: нет token до сетевого запроса
      и `401` → `E_AUTH`; `403`/`404` → `E_REMOTE_ACCESS` с HTTP status и подсказкой
      проверить token/scopes/доступ/URL, без выдуманной точной причины; `429` →
      `E_RATE_LIMIT` с сохранённым `Retry-After`; сетевой сбой и невалидный JSON →
      `E_NETWORK`/`E_PARSE`; скрытых retry нет
- [x] отклонять branch: если response содержит `mainFileKey`, отличный от запрошенного
      key → `E_REMOTE_URL`
- [x] не выполнять запросы к images, comments, annotations, dev resources и variables
- [x] тесты на мокированном `fetch`: каждая ветка классификации, маскирование token
      в сообщении и в `cause`, branch-detection, стабильность хэша тела, отсутствие
      лишних endpoint-ов
- [x] `npm test` и `npm run typecheck` зелёные

### Task 3: Version history, resolver и `--list-versions`

**Files:**
- Create: `src/remote/versions.ts`, `src/inspect/escape.ts`, `test/remote-versions.test.mjs`,
  `test/escape.test.mjs`

- [x] `escapeSingleLine(fragment)` по spec-v2 §7.2: `\\`, `\n`, `\r`, `\t`, `\uXXXX` для
      остальных C0/C1, `U+007F`, `U+2028`, `U+2029` и bidi controls, `\"` внутри quoted,
      `\/` внутри breadcrumb segment; остальной Unicode без normalization
- [x] `listRemoteVersions(client, source)`: обход pagination, канонический порядок
      «новые → старые» по `created_at`, затем лексикографически по `id`; response order
      не считается гарантией; `RemoteVersion` = `{ id, createdAt, label }`
- [x] `resolveVersionRange({ versionIdFromUrl, from, to }, currentVersionId, versions)` —
      чистая функция по алгоритму §1.2: unversioned → предыдущая по `created_at`;
      current ID отсутствует в history → самая новая запись как `before`; версия из URL →
      ближайшая более ранняя; `--from`/`--to`; отсутствие предыдущей версии и неизвестный
      version id → `E_VERSION`
- [x] `formatVersionTable(versions)`: колонки `ID`, `CREATED AT`, `LABEL`, `—` для пустого
      label, каждое поле через `escapeSingleLine`, без автора, описания и comments
- [x] тесты: pagination по нескольким страницам, сортировка при перемешанном порядке и
      одинаковых timestamps, все ветки resolver-а, `E_VERSION`, escaping вредоносного
      label (newline, ESC, bidi, tab, quote) не создаёт новую физическую строку
- [x] `npm test` и `npm run typecheck` зелёные

### Task 4: Immutable snapshot cache

**Files:**
- Create: `src/remote/cache.ts`, `test/remote-cache.test.mjs`

- [x] `resolveCacheDir()` — per-user OS cache directory (`XDG_CACHE_HOME`/`~/.cache`,
      `~/Library/Caches`, `LOCALAPPDATA`), директория `0700`, файлы `0600`, никогда не
      внутри проекта; путь инъектируется опцией `cacheDir` для тестов
- [x] cache key = `fileKey + versionId + requestShape`; token не участвует в ключе и
      не сохраняется; запись содержит канонический JSON и его SHA-256
- [x] `readCachedSnapshot`/`writeCachedSnapshot`: точный pinned hit работает без сети и
      без token; unversioned current всегда идёт по сети и не подменяется stale snapshot;
      повреждённая запись игнорируется как miss, а не падает
- [x] тесты: повторное использование immutable записи без `fetch`, обязательный сетевой
      запрос для unversioned current, отсутствие token в файлах и в ключе, права
      `0600`/`0700`, невалидная запись → miss
- [x] `npm test` и `npm run typecheck` зелёные

### Task 5: Normalized model и versioned registry

**Files:**
- Create: `src/normalize/model.ts`, `src/normalize/registry.ts`, `src/sources/snapshot.ts`,
  `test/normalize-model.test.mjs`

- [x] `src/normalize/model.ts`: `AvailableValue<T>`, `UnavailableReason`, `NormalizedNode`,
      `NormalizedComponentProperty`, `InspectProjectionEvidence`, `InspectInput` (layout,
      sizing modes, constraints, bounds/transform, paints, strokes, effects, typography,
      visibility, opacity, bound variables — только типизированные поля, никаких raw path)
- [x] чистые хелперы в том же модуле: конструкторы tri-state,
      `canonicalComponentProperties(entries)` (стабильный `order` из explicit definition
      order, иначе `displayName` → `type` → `sourceKey` по code points; одноимённые
      properties не склеиваются) и `evidenceFingerprint(input)` из канонического typed input
- [x] `src/normalize/registry.ts`: versioned таблица raw type → public type, доказанная
      корпусом и официальной документацией (`SYMBOL` → `COMPONENT`, `STATE_GROUP` →
      `COMPONENT_SET`, `CANVAS` → `PAGE`, `ROUNDED_RECTANGLE` → `RECTANGLE`, …),
      классификация non-scene записей (`VARIABLE`, `VARIABLE_SET`) и versioned список
      публичных `InspectProjectionEvidence` feature names; неизвестный raw type — явная
      ошибка, а не догадка
- [x] `src/sources/snapshot.ts`: `SourceSnapshot` (§3.1) и `describeSource(snapshot)` →
      `InspectSourceDescriptor` (`fileKey` только для remote identity, `versionId` только
      из `SourceRef`, machine-local path и raw local identity наружу не выходят)
- [x] тесты: таблица типов покрывает все raw types корпуса и падает на неизвестном;
      правила `order`/`displayName`; `absent` ≠ `unavailable` и отсутствие default по
      догадке; `describeSource` не раскрывает path и originFileKey
- [x] `npm test` и `npm run typecheck` зелёные

### Task 6: Local adapter — структура, identity и component properties

**Files:**
- Create: `src/normalize/local.ts`, `test/normalize-local.test.mjs`

- [x] `normalizeLocalDocument(rawFile: RawFigFile): SourceSnapshot` поверх
      `createFigSnapshot`: `id`, `parentId`, `childIndex` из канонического порядка
      `parentIndex.position`, public `type`, `name`, `breadcrumb`, `revision` =
      `archiveSha256`, `name` = `meta.file_name`
- [x] `identity`: `message.originFileKey` → `{ kind: 'stable', namespace:
      'local-origin-file' }`, при отсутствии — `{ kind: 'none' }`; сравнение с remote key
      по похожести запрещено
- [x] `definitionKey` только для `COMPONENT`/`COMPONENT_SET` из `componentKey`; ключ
      компонента у `INSTANCE` (`symbolData.symbolID`) в `definitionKey` не попадает
- [x] `componentProperties` только из `componentPropDefs`, `variantPropSpecs`,
      `componentPropAssignments`/`componentPropRefs`; `sourceKey` канонизируется как
      `<name>#<sessionID>:<localID>`, `displayName` без generated suffix; имя вида
      `A=B, C=D` не парсится; при отсутствии доказанной metadata —
      `unavailable('not-in-source-format')` у применимых nodes и `absent` у неприменимых
- [x] `instance-swap`: `valueKey` = стабильный `componentKey` цели, `value` = её
      developer-facing имя/путь; неразрешимая ссылка → `unavailable('not-in-source-format')`,
      raw node ID не подставляется
- [x] `text` для `TEXT` из `characters`; mixed styles не схлопываются в выдуманное значение
- [x] тесты на in-memory `RawFigFile` (стиль `test/snapshot.test.mjs`): identity/`none`,
      definitionKey у COMPONENT и его отсутствие у INSTANCE, все пять типов properties,
      instance-swap, узел с именем `A=B, C=D` даёт только имя
- [x] `npm test` и `npm run typecheck` зелёные

Уточнения, доказанные корпусом в этой задаче (учесть в задачах 7–10):

- component set в `.fig` — это `FRAME` с `isStateGroup`, а не raw type `STATE_GROUP`;
  адаптер приводит его к строке `STATE_GROUP` и публичный тип по-прежнему берёт
  из registry;
- в корпусе есть ещё два raw type — `BRUSH` и `CODE_LIBRARY`; оба добавлены в registry
  как `non-scene` (в publiс `NodeType` их нет), список `CORPUS_RAW_TYPES` в
  `test/normalize-model.test.mjs` дополнен;
- `componentPropDefs` варианта — это ссылки `{ id, parentPropDefId }` без имени; цепочка
  разворачивается до именующей definition, поэтому `sourceKey` у set, варианта и instance
  один и тот же;
- значение property читается из legacy `value`, затем из `varValue.value`;
  `varValue.dataType === 'ALIAS'` → `unavailable('unresolved-variable')`.

### Task 7: Local adapter — InspectInput, evidence и corpus coverage

**Files:**
- Modify: `src/normalize/local.ts`, `test/normalize-local.test.mjs`
- Create: `test/normalize-corpus.test.mjs`, `test/fixtures/corpus-inspect-input-coverage.json`

- [x] заполнять `InspectInput` из raw полей: layout mode/direction/wrap/spacing/padding/
      alignment, sizing modes, constraints, bounds и transform, paints, strokes, corner
      radii, effects, blend/opacity/visible/clipsContent, typography, `boundVariables`
- [x] реализовать обязательство §3.2: для каждого прочитанного raw field доказано одно из
      трёх — supported `InspectInput`, internal/non-Inspect или `projectionEvidence`;
      нераспознанное Inspect-relevant поле становится `InspectProjectionEvidence` с feature
      из registry и `fingerprint` из canonical typed input
- [x] committed snapshot `test/fixtures/corpus-inspect-input-coverage.json` — «raw field →
      supported | internal | evidence», по образцу `corpus-path-classification.json`; тест
      пропускается через `existsSync`, когда `_examples/*.fig` отсутствуют
- [x] тесты: fingerprint стабилен между запусками и различается при различии typed input;
      raw path, raw value и fingerprint не выходят в публичные поля; corpus snapshot совпадает
- [x] `npm test` и `npm run typecheck` зелёные

Уточнения, доказанные корпусом в этой задаче (учесть в задачах 8–10):

- evidence пишется только для того, что `InspectInput` не может нести вовсе (grid tracks,
  mask, min/max size, truncation, typography detail, rotation, нерешённые variable
  bindings, параметры noise/texture/glass и image crop); gradient, effects, blend mode,
  corner smoothing и dash pattern — типизированные значения, и evidence им не нужен;
- в registry добавлены две feature: `min-max-size` и `typography-detail`;
- пустой список paints/effects и полностью отсутствующий radius — это `absent`
  («у node нет заливки»), а не `unavailable`; REST-адаптер обязан прийти к тому же
  состоянию, иначе эквивалентность задачи 9 сломается на `[]` против `absent`;
- `fill` разрешается в адаптере из `stackChildPrimaryGrow`/`stackChildAlignSelf` и
  layout mode родителя, потому что REST отдаёт `layoutSizing*` уже разрешённым;
- `absoluteBounds` у local — `unavailable('unsupported-projection')`: формат states
  parent-relative transform, а composition через ancestors в этом build не делается;
- в формате левый padding — это `stackHorizontalPadding`, верхний — `stackVerticalPadding`
  (подтверждено variable fields `STACK_PADDING_LEFT`/`STACK_PADDING_TOP`);
  `SPACE_EVENLY` — это `space-between`, `FOREGROUND_BLUR` — layer blur,
  `STRETCH` у image paint — crop, `RAW` у lineHeight — auto;
- в корпусе есть ещё одно top-level поле, `strokeSeed` (bigint), — internal
  `vector-geometry`; всего 190 полей: 62 supported, 98 internal, 30 evidence.

### Task 8: REST adapter

**Files:**
- Create: `src/normalize/remote.ts`, `test/normalize-remote.test.mjs`

- [x] `normalizeRemoteDocument(response): SourceSnapshot`: обход `document` tree,
      `childIndex` из порядка `children`, `breadcrumb`, `revision` = version ID, `name` =
      имя файла, `identity` = `{ stable, 'figma-main-file', fileKey }`
- [x] `definitionKey` из `components`/`componentSets` maps только для
      `COMPONENT`/`COMPONENT_SET`; `componentId` у `INSTANCE` как provenance, не identity
- [x] `componentProperties` из `componentPropertyDefinitions` и `componentProperties`
      инстанса: тот же канонический `sourceKey` `<displayName>#<id>`, `displayName` без
      generated suffix, `order` из explicit definition order; `instance-swap` разрешается
      через `components` map в `valueKey`/`value`
- [x] `InspectInput` из REST-полей (`absoluteBoundingBox`, `layoutMode`, `layoutSizing*`,
      `constraints`, `fills`, `strokes`, `effects`, `style`, `boundVariables`, …) плюс
      `projectionEvidence` для распознанных, но не поддержанных features; отсутствующее
      в формате поле — `unavailable('not-in-source-format')`, а не `absent`
- [x] тесты на committed JSON-фикстурах: identity и file key, definitionKey, все типы
      component properties, instance-swap через `components` map, tri-state для полей,
      которых в REST нет
- [x] `npm test` и `npm run typecheck` зелёные

Уточнения, доказанные реализацией в этой задаче (учесть в задачах 9–10):

- `SourceSnapshot.source` не выводится из response целиком: `RemoteFileResponse` знает
  file key и version, но не URL, который набрал человек. Поэтому
  `normalizeRemoteDocument(response, source?)` принимает `RemoteSourceRef` вторым
  аргументом, а без него подставляет канонический `https://www.figma.com/design/<key>`
  без `version-id` — иначе `describeSource` показывал бы pinned version у unpinned
  сравнения. Пара «source другого файла + response» — `E_USAGE`;
- variant property Figma ключует голым именем, а generated suffix даёт только
  boolean/text/instance-swap. Local adapter составлял `Size#5:1` и тем изобретал ключ,
  которого у Figma нет, поэтому `sourceKeyOf` в `src/normalize/local.ts` стал type-aware
  (тесты задачи 6 обновлены). Теперь `sourceKey` одинаков у обоих адаптеров;
- в registry добавлена одна feature — `wrap-alignment` (REST `counterAxisAlignContent`);
- расхождения, которые задача 9 обязана сравнивать отдельно, а не приравнивать:
  `absoluteBounds` (REST — value, local — `unsupported-projection`), `size`/`transform`
  (local — value, REST — `not-in-source-format` без `geometry=paths`; `size` выводится из
  `absoluteBoundingBox` только у неповёрнутого node), variant `value` у component set
  (REST — `defaultValue`, local — `not-in-source-format`), properties варианта внутри set
  (local — из `variantPropSpecs`, REST — `not-in-source-format`, потому что значения
  лежат только в `name`);
- вложенные `X | null` внутри `value` — это тоже «формат не утверждает»: `fontWeight`
  (REST — число, local — `null`), `gradientTransform` (local — матрица, REST — `null`,
  потому что REST отдаёт три handle positions и они уходят в `gradient-paint` evidence).
  Тест эквивалентности задачи 9 обязан трактовать `null` как non-statement, иначе он
  сравнивает не то;
- `REMOTE_RAW_FIELDS` покрывает все поля pinned REST node union по образцу
  `LOCAL_RAW_FIELDS`; отдельный corpus snapshot для REST не нужен — корпуса REST нет,
  таблица проверяется на фикстурах теста.
- `componentPropertyDefinitions` и `componentProperties` — REST maps без explicit
  order metadata. Порядок JSON keys не считается definition order: remote adapter
  использует стабильный fallback `displayName` → `type` → `sourceKey`, а доказанный
  local `sortPosition` остаётся format divergence; values сравниваются по `sourceKey`.

### Task 9: Доказательство эквивалентности адаптеров

**Files:**
- Create: `test/normalize-equivalence.test.mjs`, `test/fixtures/equivalence/logical-document.json`,
  `test/fixtures/equivalence/rest-response.json`

- [x] описать один логический документ (frame с auto-layout, вложенный TEXT,
      COMPONENT_SET с вариантами, COMPONENT с boolean/text/instance-swap properties,
      INSTANCE с assignments, fills/strokes/radius/opacity) как committed фикстуру и
      построить из него обе стороны: in-memory `RawFigFile` и REST JSON response
- [x] тест эквивалентности: общая публичная поверхность `NormalizedNode` (`parentId`,
      `childIndex`, public `type`, `name`, `breadcrumb`, `definitionKey`, `text`, публичные
      поля `componentProperties`, канонический `InspectInput`) идентична у обоих адаптеров
- [x] всё, что один формат доказанно не отдаёт, сравнивается отдельно: committed snapshot
      per-adapter `unavailable('not-in-source-format')`-множеств, чтобы расхождение было
      видимым, а не молча проигнорированным
- [x] тест: `SourceIdentity` двух адаптеров не приравнивается — разные namespaces
      с похожими значениями остаются разными
- [x] `npm test` и `npm run typecheck` зелёные

Уточнения, доказанные реализацией в этой задаче (учесть в задачах 10–11):

- фикстур три, а не две: `logical-document.json` (документ в публичном словаре,
  из него тест собирает `.fig`-сторону), `rest-response.json` (тот же документ,
  написанный руками в словаре REST — из логического он не выводится, иначе тест
  сравнивал бы энкодер сам с собой) и `format-divergence.json` — committed список
  расхождений;
- расхождения не игнорируются по списку путей: тест диффит всю общую поверхность и
  требует, чтобы дифф **совпадал** с committed списком, поэтому новое расхождение
  падает так же, как исчезнувшее. Зафиксированы `absoluteBounds` и `transform`
  (по 8 layers), `componentProperties` у вариантов внутри set, `value` variant
  property у set, `typography.fontWeight`, `fills[].gradientTransform` и
  `boundVariables[].variableId`, а также order component properties, когда local
  states `sortPosition`, а REST даёт только map без order metadata;
- `variableId` у одной и той же переменной различается по формату (library key
  против `VariableID:`) — это восьмое расхождение из спеки не следовало; оно
  зафиксировано как value-level запись и остаётся работой matching (этап 3);
- `size` у неповёрнутого node совпадает: REST выводит его из `absoluteBoundingBox`,
  а `.fig` states напрямую, поэтому в списке расхождений его нет;
- локальный энкодер обязан оставлять `fill` невыраженным в raw (`stackChildPrimaryGrow`
  / `stackChildAlignSelf` + layout mode родителя), иначе тест не проверял бы, что
  адаптер приходит к уже разрешённому `layoutSizing*` REST-а;
- в фикстуре variant `SYMBOL` не несёт link-entries `componentPropDefs`, а assignments
  инстанса указывают прямо на definition id набора: цепочка ссылок покрыта тестами
  задачи 6, а здесь она только скрыла бы сравнение.

### Task 10: Публичная поверхность и документация

**Files:**
- Modify: `src/index.ts`, `test/package.test.mjs`, `README.md`, `CLAUDE.md`, `_doc/spec-v2.md`

- [x] экспортировать из `src/index.ts` новую поверхность этапов 1–2: `parseRemoteSource`,
      `parseSourceRefs`, `createFigmaClient`, `listRemoteVersions`, `resolveVersionRange`,
      `formatVersionTable`, `normalizeLocalDocument`, `normalizeRemoteDocument`,
      `describeSource` и типы `SourceRef`, `SourceIdentity`, `SourceSnapshot`,
      `InspectSourceDescriptor`, `RemoteVersion`, `NormalizedNode`,
      `NormalizedComponentProperty`, `AvailableValue`, `UnavailableReason`,
      `InspectProjectionEvidence`, `InspectInput`
- [x] обновить исчерпывающие списки `PUBLIC_VALUES`/`PUBLIC_TYPES` в `test/package.test.mjs`
- [x] обновить module map в `CLAUDE.md` (все новые файлы под `src/`) и правило I/O:
      граница ввода-вывода теперь `parser.ts`, `remote/client.ts`, `remote/cache.ts` и
      `cli.ts`, всё остальное остаётся чистым; отметить, что registry v1 не участвует
      в v2-нормализации
- [x] добавить в `README.md` раздел о library API этапов 1–2 с явной пометкой, что CLI
      пока не изменился, а `FIGMA_TOKEN` читается только из окружения; импортировать
      в примерах только экспортированные имена
- [x] внести в `_doc/spec-v2.md` уточнения, доказанные реализацией: `NormalizedDocument`
      в §3 — это `SourceSnapshot` §3.1; источник local identity — `message.originFileKey`;
      канонический вид `sourceKey`; способ вывода `InspectSourceDescriptor` из snapshot
- [x] `npm test` и `npm run typecheck` зелёные

Уточнения, доказанные реализацией в этой задаче (учесть в задаче 11):

- поверхность ровно та, что перечислена выше: `resolveFigmaToken`, `loadRemoteSnapshot`
  и остальной cache наружу не выходят. §2.1 требует одного читателя `FIGMA_TOKEN`, а
  экспортированный resolver сделал бы их два; cache — часть CLI-wiring этапа 6, поэтому
  сейчас ни один import `figdiff` не пишет на диск, и README говорит это прямо, а не
  повторяет старое «no cache write» про всю библиотеку;
- типы результатов (`SourceArguments`, `FigmaClient`, `VersionRange`, `RemoteFileResponse`)
  не экспортируются: во всех примерах README их достаточно выводить, и оба примера
  проверены дословно strict `tsc` — включая присваивание глобального `fetch` в `RemoteFetch`;
- `test/docs.test.mjs` получил обратную проверку: каждое имя из `src/index.ts` обязано
  быть упомянуто в README (раньше проверялось только вложение README ⊆ exports), а
  `_doc/spec-v2.md` добавлен в bidi-проверку документов;
- README сам был неточен после этапов 1–2 и исправлен вместе с новым разделом: пункт
  Limitations «no Figma REST access» и Privacy «no network request, no cache write»
  теперь относятся к CLI, а не к пакету;
- в §3.1 спеки `SourceRef` дополнен полем `fileKey` у remote — реализация выводит main
  file key из URL один раз, чтобы cache key и запрос не расходились в его понимании.

### Task 11: Verify acceptance criteria

- [x] `npm test` — весь набор, включая существующие legacy-тесты CLI и JSON v1, зелёный
- [x] `npm run typecheck` (оба tsconfig) зелёный
- [x] `npm run test:coverage` — покрытие новых модулей `src/sources/`, `src/remote/`,
      `src/normalize/`, `src/inspect/` не ниже 80% по строкам
- [x] пройти по acceptance-пунктам spec-v2 §10.1 из блоков «Remote» и «Normalization и
      matching», относящимся к этапам 1–2, и отметить, какой тест закрывает каждый пункт,
      а какие пункты остаются за этапами 3–6
- [x] `npm run build` (через `test/package.test.mjs`) собирает `dist/` без `.d.ts.map`
      и с `sourcesContent`

Измеренные результаты этого прогона:

- `npm test` — 358 тестов, 358 pass, 0 fail, 0 skipped (фикстуры `_examples/*.fig` на
  месте, поэтому corpus-тесты задач 7 и 10 действительно исполнялись, а не пропускались);
- `npm run typecheck` — оба tsconfig без диагностик;
- `npm run test:coverage`, строки, порог 80%: `sources/ref.ts` 100.00,
  `sources/snapshot.ts` 100.00, `remote/cache.ts` 100.00, `remote/client.ts` 98.98,
  `remote/versions.ts` 98.77, `normalize/model.ts` 100.00, `normalize/local.ts` 99.12,
  `normalize/registry.ts` 98.29, `normalize/remote.ts` 98.28, `inspect/escape.ts` 100.00.
  Минимум по новым модулям — 98.28%, по всему `src/**` — 98.71% строк и 92.70% ветвей;
- `test/package.test.mjs` — 13 тестов, в `dist/` ноль `*.d.ts.map`, все 28 JS-карт несут
  `sourcesContent`.

#### Acceptance-покрытие §10.1, блок «Remote»

Блок закрыт этапами 1–2 целиком, с одной оговоркой про слово «output» (см. пункт 2).

| Пункт §10.1 | Закрывающий тест |
| --- | --- |
| отсутствие token и `401` → `E_AUTH` | `remote-client`: «a missing token is E_AUTH before any request is sent», «HTTP status classification follows the public error contract» |
| `403`/`404` → `E_REMOTE_ACCESS` без выдуманной причины | `remote-client`: «E_REMOTE_ACCESS names the status and the things to check, not a cause» |
| token никогда не попадает в output/cache | `remote-client`: «resolveFigmaToken reads FIGMA_TOKEN in one place only», «a token quoted by the transport is masked in message and cause», «a transport failure is E_NETWORK and never carries the token»; `remote-cache`: «no cache file and no cache name holds the token», «a cache key is the file, the version and the request shape only» |
| immutable cache повторно используется | `remote-cache`: «a stored pinned snapshot is read back exactly», «an exact pinned hit needs neither the network nor a token» |
| unversioned current не подменяется stale cache | `remote-cache`: «the current version is always fetched and never served from cache» |
| `429` сохраняет `Retry-After` | `remote-client`: «E_RATE_LIMIT keeps Retry-After and names the limited request» |
| mocked Starter/Professional/Enterprise → один pipeline | `remote-client`: «every plan shape goes through one pipeline» |

Оговорка: «token не попадает в output» проверено на уровне библиотеки — сообщения,
`cause`, cache key, cache record и request metadata. Stdout остаётся стадией 6, потому
что CLI ещё не вызывает ни client, ни cache; отдельного stdout-теста на token не будет,
пока `--remote` не появится в `src/cli.ts`.

Version history из блока «CLI» (`version-id`, `--from`/`--to`, pagination,
`--list-versions`) реализована как library surface и закрыта `remote-versions`
(«listRemoteVersions walks every page by parameter, not by URL», «versions sharing a
timestamp are ordered by id, not by arrival», все ветки resolver-а, `E_VERSION`,
`formatVersionTable …»); флаги в CLI — стадия 6.

#### Acceptance-покрытие §10.1, блок «Normalization и matching»

Из одиннадцати пунктов этапами 1–2 закрыт один — первый; ещё два закрыты наполовину,
предпосылкой в модели. Остальные ждут matching (этап 3) и `InspectDiff` (этап 5): это
ожидаемо, §10.2 отдаёт lineage целиком этапу 3.

| Пункт §10.1 | Статус | Тест или этап |
| --- | --- | --- |
| эквивалентный local/REST fixture даёт одинаковую общую projection | закрыт для общей поверхности `NormalizedNode`/`InspectInput` | `normalize-equivalence`: «the shared public surface differs exactly where the two formats do», «nothing outside the committed divergences differs», «both adapters state the layout, sizing and paints of the fixture», «both adapters state the same component keys and properties». Формулировка «Inspect projection» в смысле CSS — этап 4 |
| same-source-identity IDs match | предпосылка закрыта, matching нет | `sources`: «source identity is never equated across namespaces»; `normalize-equivalence`: «the identities of the two adapters are never equated». Сам match — этап 3 |
| ID collision разных file keys не match | предпосылка закрыта, matching нет | те же два теста: namespace + file key уже различают идентичности. Сам match — этап 3 |
| `node-graph` threshold на реальной паре fixture; rename и move — один changed node | остаётся | этап 3 |
| границы threshold отдельно; unrelated graph → `lineage: none` | остаётся | этап 3 |
| public result и renderer дают одинаковые `node-graph` counts | остаётся | этап 5 |
| unique definition-key fallback только для `COMPONENT`/`COMPONENT_SET` | модель закрыта, fallback нет | `normalize-local`: «definitionKey belongs to definition nodes and to nothing else»; `normalize-remote`: «definitionKey comes from the maps and belongs to definition nodes only». Сам fallback — этап 3 |
| две независимые `INSTANCE` одного library component не match по key | модель закрыта, matching нет | те же два теста: `componentId`/`symbolID` инстанса не становится `definitionKey`. Сам match — этап 3 |
| одинаковые name/breadcrumb/structure без identity → remove/add | остаётся | этап 3 |
| неуникальные definition-key candidates → remove/add | остаётся | этап 3 |
| перенесённый между scopes layer сохраняет оба scope descriptors | остаётся | этапы 3 и 5 |

Блоки «Inspect» и «Renderer» целиком за этапами 4–6, с одним исключением: правило
экранирования §7.2 уже реализовано и закрыто (`escape`, десять тестов, включая «every BMP
code point is escaped exactly when the rules say so»), а пункт Renderer-а про malicious
newline/ESC/bidi/quote/tab заранее закрыт для version label — `remote-versions`:
«a hostile version label cannot add a line, ANSI or a fake column».

## Post-Completion

- Ручная проверка на реальном Figma-файле с настоящим `FIGMA_TOKEN` (сеть в тестах
  не используется).
- Следующие планы: этап 3 (lineage-aware matching), этап 4 (Inspect projector с golden
  `getCSSAsync()` fixtures), этапы 5–6 (`InspectDiff`, renderer, переключение CLI).
