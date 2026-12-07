# figdiff — спецификация Core v1

> Статус: реализованный legacy-контракт `figdiff 0.1.0` — local `.fig` и
> lossless JSON v1. Целевой developer-facing CLI с `--local`/`--remote`,
> mixed sources и git-style Inspect/CSS diff определён отдельно в
> [`spec-v2.md`](./spec-v2.md). До его реализации этот документ остаётся
> нормативным для существующего кода.

## 0. Назначение

`figdiff` сравнивает два локальных Figma-файла и выводит один
детерминированный JSON с различиями.

Главный критерий продукта:

> Разработчик без Figma и без помощи дизайнера должен понять, что изменилось
> между файлами и где находится изменённый объект.

Одинаковый механизм покрывает два сценария:

1. сравнение старой и новой версии одного дизайна;
2. сравнение любых двух независимых `.fig`-файлов.

Первый аргумент всегда считается `before`, второй — `after`. Имена файлов,
timestamps и metadata не используются для определения направления.

Основная команда:

~~~text
figdiff before.fig after.fig > diff.json
~~~

JSON должен позволять определить:

- какие nodes добавлены, удалены и изменены;
- что именно изменилось в каждом node;
- где node находится в иерархии;
- изменились ли document metadata, images, thumbnail или geometry blobs;
- какие nodes используют изменённый resource, если связь известна;
- различаются ли только bytes ZIP-контейнера или logical state тоже изменился.

Нормативные слова `ОБЯЗАН`, `НЕ ДОЛЖЕН` и `МОЖЕТ` обозначают обязательное,
запрещённое и допустимое поведение Core v1.

---

## 1. Продуктовый контракт и scope

### 1.1. Принципы

Core v1 ОБЯЗАН:

- работать локально, без Figma API, авторизации, сети и telemetry;
- читать только два явно переданных файла и не изменять их;
- всегда выводить JSON основной командой; отдельного `--json` нет;
- давать node change вместе с `name`, `type`, parent и breadcrumb;
- сохранять точные `before`/`after` для каждого изменения;
- сравнивать неизвестные decoded fields, а не только известный allow-list;
- завершаться ошибкой вместо truncation или silent omission;
- выдавать побайтово одинаковый JSON для одинаковых inputs и версий tool/parser.

JSON содержит два уровня одного результата:

- `summary` для быстрой оценки;
- exact change records как доказательство summary.

Summary, categories, breadcrumbs и resource usage являются производным
контекстом. Они не заменяют exact values.

### 1.2. Core v1 включает

- parsing через `openfig-core`;
- валидацию минимальных инвариантов;
- matching nodes по GUID;
- полный field diff matched nodes;
- полные records added/removed nodes;
- сравнение общих полей message и meta;
- content-aware сравнение blobs;
- сравнение images и thumbnail;
- точные изменённые binary payloads;
- bounded attribution resources к nodes;
- JSON stdout основной команды.

### 1.3. Core v1 не включает

- UI, web viewer и TUI;
- comments, review threads и approvals;
- применение или инверсию diff;
- восстановление `.fig` из diff;
- byte-exact ZIP patch;
- самостоятельный ZIP/Kiwi parser;
- сравнение compression metadata и raw chunks;
- pixel diff;
- эвристический matching nodes без GUID;
- сериализацию произвольных JavaScript object graphs;
- пользовательские ignore rules;
- HTML, Markdown и human-text output основной команды.

Запрет human-readable output относится именно к основной команде: её stdout
остаётся одним JSON object. Presentation-подкоманды раздела 11 — производные
views над уже посчитанным JSON v1, они печатают текст и Markdown в собственный
stdout и не меняют ни формат, ни факты основной команды.

Эти ограничения задают границу продукта. `figdiff` — comparison tool, а не
архиватор, patch engine или универсальный serializer.

---

## 2. Граница полноты и отсутствия потерь

### 2.1. Logical comparison domain

Source-derived logical document Core v1:

~~~ts
interface LogicalFigDocument {
  readonly header: FigDocument['header'];
  readonly message: FigDocument['message'];
  readonly meta: FigDocument['meta'];
  readonly thumbnail: FigDocument['thumbnail'];
  readonly images: FigDocument['images'];
}
~~~

Внутри этого domain:

- отсутствующий key, `undefined` и `null` различаются;
- strings не нормализуются;
- numbers не округляются;
- unknown object keys сравниваются автоматически;
- added/removed values выводятся полностью;
- replace содержит полные `before` и `after`;
- binary equality подтверждается exact bytes;
- truncation, preview-only и hash-only output запрещены.

### 2.2. Единственный владелец каждого source path

| Source data | Output owner |
|---|---|
| `header` | `changes.header` |
| `message.nodeChanges` | `changes.nodes` |
| `message.blobs` | `changes.blobs` |
| остальные `message.*` | `changes.message` |
| `meta` | `changes.meta` |
| `images` | `changes.images` |
| `thumbnail` | `changes.thumbnail` |

Generic message diff ОБЯЗАН mask-ировать `nodeChanges` и `blobs`. Один факт не
выводится повторно на decoded, chunk, ZIP-entry и archive уровнях.

### 2.3. Производные и storage-only данные

Не являются отдельными logical domains:

- `nodes` — проекция `message.nodeChanges`;
- `nodeMap` и `childrenMap` — runtime indexes;
- `compiledSchema` — runtime decoder/encoder;
- `schema` — описание Kiwi encoding;
- `rawChunks` — физическое encoding уже decoded message;
- array order `nodeChanges` — storage order; sibling order задаёт
  `parentIndex.position`;
- blob index — storage locator; logical blob identity задают exact bytes.

Изменение только этих представлений не считается изменением дизайна.

### 2.4. Archive equality не равна logical equality

Source descriptors содержат byte length и SHA-256 полного файла. Поэтому
допустим результат:

~~~text
summary.hasChanges = false
summary.sourceBytesEqual = false
~~~

Он означает: decoded logical state одинаков, но container bytes различаются.
Core сообщает этот факт, но не встраивает оба архива и не объясняет ZIP-level
разницу.

### 2.5. Coverage invariant

До записи JSON Core ОБЯЗАН проверить:

1. каждый top-level key `message` принадлежит ровно одному output domain;
2. все own enumerable keys поддерживаемых values посещены;
3. каждый unequal leaf logical projection покрыт change record;
4. каждый binary reference output разрешается в `binaryPayloads`;
5. summary пересчитан из фактических records.

Невозможность доказать coverage вызывает fatal error, а не degraded diff.

---

## 3. Стек и CLI

### 3.1. Стек

- Node.js `>= 24.12.0`;
- TypeScript strict, ESM;
- npm;
- `openfig-core@0.4.1`;
- `node:crypto`, `node:fs`, `node:util.parseArgs`, `node:test`.

Версия `openfig-core` фиксируется точно. Core не вызывает ZIP/Kiwi API напрямую,
поэтому `fflate`, `kiwi-schema` и `fzstd` не становятся direct dependencies.

Обновление parser требует прогона reference corpus и review decoded shape.

Официальные Figma type packages являются versioned reference baselines, а не
runtime-зависимостями парсера:

- `@figma/plugin-typings@1.132.0` — основной словарь публичного Plugin API;
- `@figma/rest-api-spec@0.41.0` — вспомогательная сериализуемая модель REST API.

Они МОГУТ быть добавлены как exact-pinned dev dependencies только когда код или
tests действительно используют их типы либо проверяют mapping registry. Их
наличие не меняет требования работать offline и не разрешает runtime-вызовы
Figma API.

### 3.2. Нормативные источники терминов Figma

У `figdiff` есть два разных источника истины, которые нельзя смешивать:

1. decoded `.fig` от зафиксированной версии `openfig-core` задаёт фактические
   данные, подлежащие lossless comparison;
2. официальные публичные API Figma задают developer-facing названия, типы,
   enum values и поведение для semantic interpretation этих данных.

Нормативные публичные источники:

1. [`@figma/plugin-typings`](https://github.com/figma/plugin-typings) и
   [Figma Plugin API](https://developers.figma.com/docs/plugins/api/api-reference/)
   — основной источник имён properties, node interfaces/mixins, типов и enum;
2. [`@figma/rest-api-spec`](https://github.com/figma/rest-api-spec) и
   [Figma REST API](https://developers.figma.com/docs/rest-api/)
   — вспомогательный источник экспортируемых JSON shapes и REST-only понятий.

REST specification имеет beta status и описывает более узкую либо иначе
версионируемую поверхность, чем Plugin API и бинарный файл. Поэтому она НЕ
ДОЛЖНА ограничивать raw comparison или заставлять отбрасывать значения, которых
ещё нет в REST types. Если официальные surfaces расходятся, mapping явно
указывает выбранный `apiSurface`; несовместимые определения не сливаются и не
исправляются догадкой.

Документация и typings также могут обновляться независимо. Semantic mapping
всегда привязан к точным baseline versions выше. Их обновление требует:

1. diff публичных типов и enum;
2. review всех затронутых mappings;
3. прогона mapping tests и reference corpus;
4. явного обновления baseline versions в этой спецификации и output metadata,
   когда semantic output войдёт в стабильный JSON schema.

Сторонние npm packages, их типы и человекочитаемые aliases не являются
нормативными определениями Figma. Они МОГУТ использоваться как исследовательское
свидетельство или UX reference, но каждое заимствованное соответствие всё равно
должно подтверждаться официальным API и реальным `.fig` fixture. В частности,
нельзя переносить в machine contract сокращения наподобие `size`, `pos`, `fill`,
`radius`, `text` вместо официальных properties или отбрасывать дополнительные
paints, text ranges и другие значения ради компактного представления.

### 3.3. Основная команда

~~~text
figdiff <before.fig> <after.fig>
~~~

Требуется ровно два path arguments. Пути могут быть relative/absolute, Unicode,
с пробелами или symlink. `-` и app-level glob expansion не поддерживаются.

При успехе stdout содержит ровно один JSON object с indentation `2` и одним LF
в конце. Logs, progress и warnings в stdout запрещены; stderr пуст.

Ошибка:

~~~text
figdiff: <ERROR_CODE>: <message>
~~~

Exit codes:

- `0` — полный JSON записан;
- `1` — read/parse/validation/diff/serialization/write error;
- `2` — usage error.

Наличие изменений не влияет на exit code.

Общие options: `-h, --help`, `-v, --version`. Вызов без arguments эквивалентен
`--help`: help печатается в stdout, exit `0` — это не usage error.

---

## 4. Parsing, validation и snapshot

### 4.1. Поток

Каждый input:

1. читается ровно один раз;
2. получает SHA-256 исходных bytes;
3. передаётся этими же bytes в `openfig-core.parseFig`;
4. валидируется без мутации;
5. индексируется по nodes и resources.

Затем snapshots сравниваются, change records собираются в `DiffDocument`,
валидируются и сериализуются.

### 4.2. Parser adapter

~~~ts
interface RawFigFile {
  readonly sourcePath: string;
  readonly archiveName: string;
  readonly archiveBytes: number;
  readonly archiveSha256: string;
  readonly document: FigDocument;
}
~~~

`sourcePath` используется только во время обработки; в JSON абсолютный path не
попадает.

### 4.3. Минимальные инварианты

Core проверяет:

- `header.prelude` string и `header.version` number;
- `message` plain object;
- `message.nodeChanges` и `message.blobs` dense arrays;
- каждый blob entry является `Uint8Array` или plain object с единственным
  enumerable key `bytes`, который `openfig-core.getBlobBytes` разрешает точно;
- `images` имеет type `Map<string, Uint8Array>`;
- optional `meta` — plain object;
- optional `thumbnail` — `Uint8Array`;
- каждый node имеет GUID и string `type`;
- node GUIDs уникальны;
- parent GUID существует;
- hierarchy не содержит cycles.

Нарушение — fatal error. Core v1 не угадывает identity повреждённых nodes.

Для `openfig-core@0.4.1` известны top-level keys:

~~~text
header, nodes, nodeMap, childrenMap, schema, compiledSchema,
rawChunks, message, meta, thumbnail, images
~~~

Неизвестный новый top-level parser key вызывает ошибку до явной классификации
как source-derived или runtime-derived. Новые keys внутри message/node/meta
сравниваются автоматически; специализированная blob shape валидируется по
правилу выше. Неизвестная blob metadata вызывает explicit error, а не omission.

### 4.4. Snapshot и breadcrumbs

~~~ts
interface FigSnapshotNode {
  readonly id: string;
  readonly parentId: string | null;
  readonly position: string | null;
  readonly type: string;
  readonly name: string | null;
  readonly phase: string | null;
  readonly sourceIndex: number;
  readonly raw: FigNode;
}

interface NodeBreadcrumbItem {
  readonly id: string;
  readonly type: string;
  readonly name: string | null;
}
~~~

ID строится через `openfig-core.nodeId` как `<sessionID>:<localID>`. `raw`
сохраняется по ссылке, без сокращения и копирования.

Breadcrumb строится отдельно для before/after от root до самого node по parent
GUID. Он нужен для чтения JSON человеком; exact parent/position остаются в
field diff.

---

## 5. Exact values и generic diff

### 5.1. Поддерживаемые значения

Canonicalizer поддерживает parser domain:

- `null`, boolean, string, number;
- `bigint` — parser декодирует uint64-поля (`strokeSeed` и другие) как BigInt,
  поэтому это обычное значение реального `.fig`, а не экзотика;
- explicit enumerable `undefined`;
- dense arrays;
- plain objects с enumerable string keys;
- `Uint8Array`;
- `Map<string, Uint8Array>` только в images adapter.

Sparse arrays, nested Map/Set, symbols, functions/accessors, class instances,
cycles и typed arrays кроме `Uint8Array` вызывают `E_UNSUPPORTED_VALUE`.

BigInt — leaf value: он не обходится по ключам и представляется losslessly
десятичной строкой без округления и без конверсии в number.

Повторное появление одного plain object сравнивается по значению в каждой
logical position. Object identity не является данными и не сериализуется.

### 5.2. Canonical representation

~~~ts
type CanonicalValue =
  | null | boolean | string | number
  | readonly CanonicalValue[]
  | { readonly [key: string]: CanonicalValue }
  | CanonicalTaggedValue;

type CanonicalTaggedValue =
  | { readonly $figdiff: 'undefined' }
  | {
      readonly $figdiff: 'number';
      readonly value: 'nan' | 'positive-infinity' | 'negative-infinity' | 'negative-zero';
    }
  | { readonly $figdiff: 'bigint'; readonly value: string }
  | {
      readonly $figdiff: 'object';
      readonly entries: readonly { readonly key: string; readonly value: CanonicalValue }[];
    }
  | BinaryValue
  | BlobReferenceValue;
~~~

Обычные JSON values выводятся напрямую. Object keys сортируются по UTF-16 code
units; insertion order plain object не считается logical data. Array order
сохраняется.

Не представимые обычным JSON values получают tags:

~~~json
[
  { "$figdiff": "undefined" },
  { "$figdiff": "number", "value": "nan" },
  { "$figdiff": "number", "value": "positive-infinity" },
  { "$figdiff": "number", "value": "negative-infinity" },
  { "$figdiff": "number", "value": "negative-zero" },
  { "$figdiff": "bigint", "value": "18446744073709551615" }
]
~~~

`bigint.value` — результат `BigInt.prototype.toString()`: десятичная запись без
ведущих нулей, со знаком `-` для отрицательных значений. Round-trip
`BigInt(value)` возвращает исходное число целиком.

Если source object содержит own key `$figdiff`, весь object кодируется без
коллизии:

~~~json
{
  "$figdiff": "object",
  "entries": [
    { "key": "$figdiff", "value": "source value" },
    { "key": "other", "value": 1 }
  ]
}
~~~

`entries` сортируются по key. Другой universal graph codec не нужен.

### 5.3. Binary payloads

Binary value в change record:

~~~ts
interface BinaryValue {
  readonly $figdiff: 'bytes';
  readonly payloadId: string;
  readonly byteLength: number;
  readonly sha256: string;
}

interface BinaryPayload {
  readonly id: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly base64: string;
}
~~~

В `binaryPayloads` попадают только bytes, используемые changes. Bytes полные,
без truncation. Payload дедуплицируется только после exact byte comparison;
SHA-256 служит ID и fast reject, но не доказательством equality. Одинаковый hash
для разных bytes вызывает `E_HASH_COLLISION`.

### 5.4. Equality

- primitives и strings сравниваются exact;
- numbers — `Object.is`, поэтому `0 !== -0`, а `NaN` равен `NaN`;
- bigints сравниваются через `===` между собой; bigint и number никогда не равны
  (`1n !== 1`, `0n !== 0`), неявная коэрция bigint к number запрещена;
- missing, undefined и null различаются;
- objects равны по union own enumerable keys;
- dense arrays равны по length, order и elements;
- binary: length, optional hash fast reject, затем exact bytes;
- float epsilon и Unicode normalization запрещены.

### 5.5. ValueChange

~~~ts
type ValueChange =
  | { readonly op: 'add'; readonly path: string; readonly after: CanonicalValue }
  | { readonly op: 'remove'; readonly path: string; readonly before: CanonicalValue }
  | {
      readonly op: 'replace';
      readonly path: string;
      readonly before: CanonicalValue;
      readonly after: CanonicalValue;
    }
  | {
      readonly op: 'splice';
      readonly path: string;
      readonly index: number;
      readonly before: readonly CanonicalValue[];
      readonly after: readonly CanonicalValue[];
    };
~~~

Paths — RFC 6901 JSON Pointer относительно domain root: `~` -> `~0`, `/` ->
`~1`, root -> empty string.

Object diff рекурсивно обходит sorted union keys. Arrays одинаковой length
сравниваются по index. При разной length выделяются equal prefix/suffix, а весь
middle выводится одной exact `splice`. Myers/LCS и heuristic alignment в v1 не
используются.

`changes.header`, `changes.message` и `changes.meta` используют этот algorithm.
Message mask-ирует nodeChanges/blobs. Meta absent/present задаётся root
add/remove; absent и empty object различаются.

---

## 6. Node diff и developer-readable context

### 6.1. Matching

Nodes сопоставляются только по exact GUID:

- ID только в after — added;
- ID только в before — removed;
- ID в обоих — matched.

Name/type/position не используются как fallback. Это исключает уверенное, но
ошибочное сопоставление разных объектов.

### 6.2. Output shape

~~~ts
type NodeChangeCategory =
  | 'renamed' | 'retyped' | 'moved'
  | 'reordered' | 'phase-changed' | 'modified';

interface NodeSide {
  readonly id: string;
  readonly type: string;
  readonly name: string | null;
  readonly parentId: string | null;
  readonly position: string | null;
  readonly phase: string | null;
  readonly sourceIndex: number;
  readonly breadcrumb: readonly NodeBreadcrumbItem[];
  readonly raw?: CanonicalValue;
}

interface NodeChange {
  readonly id: string;
  readonly kind: 'added' | 'removed' | 'updated';
  readonly categories: readonly NodeChangeCategory[];
  readonly before: NodeSide | null;
  readonly after: NodeSide | null;
  readonly fieldChanges: readonly ValueChange[];
}
~~~

Added содержит полный `after.raw`, `before: null`, пустые `fieldChanges`.
Removed содержит полный `before.raw`, `after: null`, пустые `fieldChanges`.

Updated содержит обе compact sides и все exact `fieldChanges`, но не копирует
полные raw records. Unchanged matched node не выводится.

### 6.3. Categories

Fixed order и правила:

1. `renamed` — изменился `/name`;
2. `retyped` — изменился `/type`;
3. `moved` — изменился parent GUID;
4. `reordered` — parent тот же, изменилась position;
5. `phase-changed` — изменился `/phase`;
6. `modified` — есть любое другое field change.

Categories могут пересекаться и никогда не заменяют exact changes.

При move before/after breadcrumbs показывают прежнее и новое расположение. Если
изменился только ancestor, descendants не получают искусственные changes: их
raw records не менялись.

### 6.4. Контракт semantic mapping

Этот registry описывает только производную классификацию raw paths в Core v1.
Он не является моделью Figma Dev Mode Inspect и не должен становиться основой
user-facing CSS diff. Контекстная Inspect-проекция следующей версии определяется
разделом 4 [целевой спецификации](./spec-v2.md).

Developer-facing interpretation является только производной проекцией exact
changes. Она НЕ ДОЛЖНА переименовывать raw paths, заменять `fieldChanges`,
участвовать в coverage proof или скрывать неподдержанное значение. Сначала Core
полностью строит и проверяет lossless diff; semantic adapter работает поверх
этого результата.

Canonical machine names в semantic layer сохраняются дословно из официального
API, включая регистр. Например:

- `AutoLayoutMixin.itemSpacing`, а не `layout.gap`;
- `MinimalFillsMixin.fills` и `MinimalStrokesMixin.strokes`, а не один `fill`
  или `border`;
- `BlendMixin.opacity`, `BlendMixin.blendMode`, `BlendMixin.effects`;
- `TextNode.characters`, `TextNode.fontName`, `TextNode.fontSize`,
  `TextNode.lineHeight`, `TextNode.letterSpacing`;
- `ComponentPropertiesMixin.componentPropertyDefinitions` и
  `InstanceNode.componentProperties`;
- `SceneNodeMixin.boundVariables`;
- `ReactionMixin.reactions`;
- `ExportMixin.exportSettings`.

Названия вроде `appearance`, `content`, `size`, `pos`, `gap`, `text` МОГУТ
когда-либо использоваться только как отдельные presentation labels. Они не
являются canonical properties, не участвуют в identity и не попадают в stable
machine contract вместо терминов Figma.

Каждое известное соответствие хранится в едином versioned mapping registry:

~~~ts
type SemanticMappingStatus =
  | 'exact-public'
  | 'derived-public'
  | 'internal'
  | 'unknown';

type PublicApiSurface = 'plugin-api' | 'rest-api';

interface SemanticFieldMapping {
  readonly id: string;
  readonly rawPathPattern: string;
  readonly status: SemanticMappingStatus;
  readonly apiSurface?: PublicApiSurface;
  readonly owner?: string;
  readonly property?: string | readonly string[];
  readonly sourceVersion?: string;
  readonly documentation?: string;
  readonly converter?: string;
  readonly fixtureEvidence: readonly string[];
}
~~~

Registry является implementation data, а не новым источником определений.
`owner`, `property`, enum values и public value shape копируются из выбранной
официальной surface. `converter` идентифицирует детерминированное преобразование
в коде; свободный текст не считается реализацией mapping.

Статусы означают:

- `exact-public` — raw field уже имеет ту же семантику, units, cardinality и
  value shape, что указанное public property; преобразование не требуется;
- `derived-public` — public value достоверно вычисляется из одного или нескольких
  raw fields детерминированным converter;
- `internal` — назначение raw field установлено, но в зафиксированных публичных
  surfaces нет эквивалентного property;
- `unknown` — доказательств недостаточно; semantic meaning не утверждается.

Для `exact-public` и `derived-public` обязательны `apiSurface`, точные
`owner`/`property`, `sourceVersion`, official documentation и хотя бы один
реальный fixture/test. `derived-public` дополнительно требует `converter`. Для
`internal` и `unknown` public property запрещено. Совпадение имени или
правдоподобный результат на одном файле не являются достаточным доказательством.

Один public property может собираться из нескольких raw paths, а один raw path
может участвовать в нескольких публичных представлениях. Поэтому semantic
records, когда они будут добавлены в JSON schema, ОБЯЗАНЫ ссылаться на все
участвующие raw paths и mapping `id`; они не встраиваются как неоднозначная
одиночная annotation в `ValueChange`.

По той же причине `property` — это либо одно имя, либо непустой список имён:
если `derived-public` converter выводит из одного raw path несколько public
properties (`/size` → `LayoutMixin.width` и `LayoutMixin.height`), mapping
объявляет их все. Назвать только первое означало бы утверждать изменение одного
property там, где изменилось другое; каждое имя списка проверяется по pinned
baseline отдельно, и presentation печатает их как `Owner.a/b`.

Особые запреты:

- нельзя оставлять только первый paint, effect, text range, variable mode,
  reaction или component property;
- нельзя округлять numbers, нормализовать strings или заменять mixed values
  одним representative value;
- нельзя считать variable alias разрешённым без collection, selected mode,
  consumer context и полной alias chain; при недостатке контекста значение
  остаётся явно unresolved;
- нельзя выдавать CSS из `getCSSAsync`, resolved remote component data или
  другое runtime-computed Plugin API значение, если его нельзя доказуемо
  восстановить из двух локальных файлов;
- deprecated public property не выбирается вместо актуального только потому,
  что его имя похоже на raw field.

Текущий `DiffDocumentV1` в разделе 8 содержит только exact contract и не
объявляет ad-hoc semantic keys. Добавление semantic records требует отдельного
review JSON shape, явного решения об изменении prerelease v1 либо выпуске новой
schema version, metadata с API baselines и compatibility tests. Этот раздел
заранее фиксирует допустимый источник и качество mappings, но не разрешает
менять JSON v1 молча.

---

## 7. Blobs, images и thumbnail

### 7.1. Blob comparison

Blob не имеет стабильного GUID. Его logical identity — exact bytes. Для каждого
distinct content фиксируются SHA-256, byte length и все source indices.

Blobs сравниваются как multiset exact payloads:

- content только в after — added;
- content только в before — removed;
- тот же content в другом index — storage relocation, не design change;
- изменение числа duplicate occurrences — added/removed occurrence.

BlobChange:

~~~ts
interface BlobChange {
  readonly id: string;
  readonly kind: 'added' | 'removed';
  readonly payload: BinaryValue;
  readonly beforeIndices: readonly number[];
  readonly afterIndices: readonly number[];
  readonly usedByBefore: readonly ResourceUsage[];
  readonly usedByAfter: readonly ResourceUsage[];
}
~~~

Нет `updated`: без стабильной identity произвольная pairing removed/added blobs
была бы догадкой.

### 7.2. Известные blob references

Core v1 разрешает integer fields `commandsBlob` и `vectorNetworkBlob` через
`openfig-core.getBlobBytes` либо эквивалентную строгую проверку.

Logical value такого поля — referenced bytes, не index:

- другой index с теми же bytes не создаёт node change;
- другие bytes создают exact reference change;
- `null`, `undefined` и integer `< 0` означают отсутствие resource;
- integer `0..blobs.length - 1` обязан разрешаться в bytes;
- non-integer, out-of-range или неразрешимый blob entry вызывает error;
- неизвестный numeric field остаётся обычным number и не игнорируется.

В field change ссылка представляется как:

~~~ts
interface BlobReferenceValue {
  readonly $figdiff: 'blob-reference';
  readonly payload: BinaryValue;
}
~~~

Для полных raw added/removed nodes исходный integer index сохраняется.

### 7.3. Resource attribution

~~~ts
interface ResourceUsage {
  readonly nodeId: string;
  readonly nodeType: string;
  readonly nodeName: string | null;
  readonly breadcrumb: readonly NodeBreadcrumbItem[];
  readonly path: string;
}
~~~

`usedBy` помогает понять binary change без Figma. Это bounded derived view, а не
универсальный relation graph; он не влияет на detection исходного change.

### 7.4. Images и thumbnail

Images match-ятся по exact key `FigDocument.images`:

~~~ts
interface ImageChange {
  readonly key: string;
  readonly kind: 'added' | 'removed' | 'updated';
  readonly before: BinaryValue | null;
  readonly after: BinaryValue | null;
  readonly usedByBefore: readonly ResourceUsage[];
  readonly usedByAfter: readonly ResourceUsage[];
}

interface ThumbnailChange {
  readonly kind: 'added' | 'removed' | 'updated';
  readonly before: BinaryValue | null;
  readonly after: BinaryValue | null;
}
~~~

Known image usage — byte hash по paths, оканчивающимся `/image/hash` или
`/imageThumbnail/hash`; hash преобразуется в lowercase hex и match-ится с image
key. Unknown reference shape остаётся видимым в node field diff, но может не
получить `usedBy`. Thumbnail с nodes не связывается.

---

## 8. JSON-контракт

### 8.1. DiffDocument

~~~ts
interface DiffDocumentV1 {
  readonly schemaVersion: 1;
  readonly tool: {
    readonly name: 'figdiff';
    readonly version: string;
    readonly parser: { readonly name: 'openfig-core'; readonly version: '0.4.1' };
  };
  readonly before: SourceDescriptor;
  readonly after: SourceDescriptor;
  readonly summary: DiffSummary;
  readonly changes: {
    readonly header: readonly ValueChange[];
    readonly message: readonly ValueChange[];
    readonly meta: readonly ValueChange[];
    readonly nodes: readonly NodeChange[];
    readonly blobs: readonly BlobChange[];
    readonly images: readonly ImageChange[];
    readonly thumbnail: ThumbnailChange | null;
  };
  readonly binaryPayloads: readonly BinaryPayload[];
}
~~~

Все contract fields обязательны; empty arrays не опускаются.

### 8.2. Sources и summary

~~~ts
interface SourceDescriptor {
  readonly archiveName: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly format: { readonly prelude: string; readonly kiwiVersion: number };
  readonly documentName: string | null;
  readonly counts: { readonly nodes: number; readonly blobs: number; readonly images: number };
  readonly hasMeta: boolean;
  readonly thumbnailByteLength: number | null;
}

interface DiffSummary {
  readonly hasChanges: boolean;
  readonly sourceBytesEqual: boolean;
  readonly nodes: {
    readonly before: number;
    readonly after: number;
    readonly added: number;
    readonly removed: number;
    readonly updated: number;
    readonly renamed: number;
    readonly retyped: number;
    readonly moved: number;
    readonly reordered: number;
  };
  readonly documentFieldChanges: number;
  readonly blobChanges: number;
  readonly imageChanges: number;
  readonly thumbnailChanged: boolean;
  readonly binaryPayloads: number;
  readonly binaryPayloadBytes: number;
}
~~~

`archiveName` — basename; absolute path запрещён. `documentFieldChanges` — сумма
header/message/meta operations. `hasChanges` true только при logical change;
category counts могут пересекаться.

Stable IDs:

- node — GUID;
- image — image key;
- blob и payload — `sha256:<64 lowercase hex>`.

### 8.3. Сокращённый пример

~~~json
{
  "schemaVersion": 1,
  "tool": {
    "name": "figdiff",
    "version": "0.1.0",
    "parser": { "name": "openfig-core", "version": "0.4.1" }
  },
  "before": {
    "archiveName": "old.fig",
    "byteLength": 1000,
    "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "format": { "prelude": "fig-kiwi", "kiwiVersion": 106 },
    "documentName": "Test file A",
    "counts": { "nodes": 2, "blobs": 0, "images": 0 },
    "hasMeta": true,
    "thumbnailByteLength": null
  },
  "after": {
    "archiveName": "new.fig",
    "byteLength": 1100,
    "sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "format": { "prelude": "fig-kiwi", "kiwiVersion": 106 },
    "documentName": "Test file A",
    "counts": { "nodes": 2, "blobs": 0, "images": 0 },
    "hasMeta": true,
    "thumbnailByteLength": null
  },
  "summary": {
    "hasChanges": true,
    "sourceBytesEqual": false,
    "nodes": {
      "before": 2, "after": 2, "added": 0, "removed": 0, "updated": 1,
      "renamed": 1, "retyped": 0, "moved": 0, "reordered": 0
    },
    "documentFieldChanges": 0,
    "blobChanges": 0,
    "imageChanges": 0,
    "thumbnailChanged": false,
    "binaryPayloads": 0,
    "binaryPayloadBytes": 0
  },
  "changes": {
    "header": [],
    "message": [],
    "meta": [],
    "nodes": [
      {
        "id": "12:34",
        "kind": "updated",
        "categories": ["renamed"],
        "before": {
          "id": "12:34", "type": "FRAME", "name": "Old card",
          "parentId": "0:1", "position": "!", "phase": "CREATED", "sourceIndex": 1,
          "breadcrumb": [
            { "id": "0:0", "type": "DOCUMENT", "name": "Document" },
            { "id": "0:1", "type": "CANVAS", "name": "Components" },
            { "id": "12:34", "type": "FRAME", "name": "Old card" }
          ]
        },
        "after": {
          "id": "12:34", "type": "FRAME", "name": "Card",
          "parentId": "0:1", "position": "!", "phase": "CREATED", "sourceIndex": 1,
          "breadcrumb": [
            { "id": "0:0", "type": "DOCUMENT", "name": "Document" },
            { "id": "0:1", "type": "CANVAS", "name": "Components" },
            { "id": "12:34", "type": "FRAME", "name": "Card" }
          ]
        },
        "fieldChanges": [
          { "op": "replace", "path": "/name", "before": "Old card", "after": "Card" }
        ]
      }
    ],
    "blobs": [],
    "images": [],
    "thumbnail": null
  },
  "binaryPayloads": []
}
~~~

---

## 9. Детерминированность, ошибки и эксплуатационные требования

### 9.1. Ordering

До `JSON.stringify`:

- arbitrary object keys сортируются lexicographically без locale;
- nodes — по numeric `(sessionID, localID)`;
- categories — в порядке раздела 6.3;
- field changes — object key, затем array index;
- blobs — kind, SHA-256;
- images — key;
- usages — node ID, затем path;
- payloads — ID.

Contract object fields следуют порядку interfaces. Randomness, timestamps,
absolute paths, PID и traversal timing в output запрещены.

### 9.2. Errors

| Code | Значение |
|---|---|
| `E_USAGE` | неверные arguments/options |
| `E_READ` | input не прочитан |
| `E_PARSE` | parser не разобрал input |
| `E_INVALID_DOCUMENT` | нарушен document/node invariant |
| `E_UNSUPPORTED_VALUE` | decoded value нельзя представить точно |
| `E_INVALID_REFERENCE` | blob/image reference некорректен |
| `E_HASH_COLLISION` | одинаковый SHA-256 у разных bytes |
| `E_INTERNAL_COVERAGE` | logical difference не покрыта output |
| `E_SERIALIZE` | итоговый JSON не сформирован |
| `E_WRITE` | stdout не записан полностью |

Error включает before/after, basename и logical path, когда они известны.
Partial/degraded success отсутствует.

Диагностика занимает ровно одну строку. `<message>` цитирует фрагменты, взятые
из argv или из runtime-сообщения (option, path, name), поэтому перед записью в
stderr он экранируется теми же правилами, что и отрендеренный факт в 11.1: иначе
escape introducer перекрасил бы остаток строки терминала, а перевод строки
разбил бы одну диагностику на две, где вторая читается как `figdiff: <CODE>:`,
которого инструмент не выдавал.

### 9.3. Performance

Reference pair:

| File | Archive | Nodes | Blobs | Images | Kiwi |
|---|---:|---:|---:|---:|---:|
| `v_old.fig` | ~85 MB | 27 425 | 3 914 | 39 | 106 |
| `v_1.22.fig` | ~85 MB | 26 926 | 4 124 | 42 | 106 |

У пары 24 273 common GUIDs. Node/blob matching не должен быть quadratic.
Ожидаемые сложности: file/hash O(bytes), indexes O(items), binary hashing
O(binary bytes), object diff O(fields), arrays O(before+after), serialization
O(output).

Нужно избегать повторного file read/hash, копий полного архива, Base64
неизменённых resources и `JSON.stringify` как equality algorithm.

Большой реальный binary change может дать большой JSON. Core не обрезает
payloads и не переходит на hash-only; memory/write failure является error.

### 9.4. Privacy

Diff может содержать тексты, plugin data, metadata, images, thumbnail и geometry.
Его следует считать таким же чувствительным, как `.fig`.

Core не выполняет redaction, telemetry, network requests, cache writes и disk
extraction. Decoded strings/plugin data не исполняются как code.

---

## 10. Проверка и реализация

### 10.1. Обязательные группы тестов

Parser/validation:

- missing/invalid file, Unicode path, real fixture;
- duplicate/missing GUID, dangling parent, hierarchy cycle;
- invalid images/meta/thumbnail;
- unknown top-level parser key fails;
- unknown message/node/meta key сохраняется.

Canonical/generic diff:

- primitives, missing/undefined/null, special numbers, Unicode;
- bigint round-trip: отрицательные значения и значения больше `2^53`
  представляются точно, `0n !== 0` и `1n !== 1`, замена bigint -> bigint даёт
  один `replace` с точными строками;
- dense arrays, reserved `$figdiff`, exact binary round-trip;
- unsupported runtime values fail;
- object add/remove/replace, escaped pointer, array splice;
- equal input даёт empty diff; unequal unknown key не теряется.

Nodes/resources:

- add/remove/update, rename, retype, move, reorder, phase;
- full raw sides, breadcrumbs и отсутствие descendant cascades;
- blob relocation, duplicate occurrences, changed blob reference;
- image add/remove/update и usage;
- thumbnail transitions, payload integrity/deduplication.

Semantic mapping registry:

- baseline package versions фиксированы и обновляются только явно;
- каждый mapping проходит structural validation требований раздела 6.4;
- public `owner`, `property`, types и enum совпадают с указанной official
  surface и version;
- `derived-public` имеет deterministic converter и fixture evidence;
- unknown raw path остаётся `unknown`, а не получает guessed property;
- multiple paints/effects/ranges/modes/reactions/properties не схлопываются;
- unresolved variable aliases и runtime-only values не объявляются resolved;
- semantic projection не изменяет exact field changes и coverage result.

CLI/integration:

- arguments/options, stdout/stderr, exit codes;
- no absolute paths, valid JSON, two-run byte equality;
- summary/coverage consistency;
- archive hashes differ при empty logical diff;
- оба local reference files сравниваются end-to-end.

Presentation/CLI (раздел 11):

- вывод основной команды не меняется байт-в-байт после добавления подкоманд;
- подкоманда распознаётся только как первый argument; всё остальное идёт в
  основную команду;
- `summary`/`report` для `.fig`-пары и для сохранённого diff через
  `--json <file|->`, включая stdin;
- невалидный, чужой или несогласованный `--json` падает с кодом раздела 9.2,
  а не печатает отчёт;
- exit codes `0`/`1`/`2` и `3` при `--exit-code` с изменениями;
- `--format=md` даёт Markdown с теми же фактами, что и text;
- неизвестная option и `report`-only option у `summary` дают `E_USAGE` и `2`;
- collapse noise, `--all`, каждый фильтр и `--limit` со счётчиком скрытого;
- рендереры детерминированы и не печатают absolute paths и ANSI-escapes.

### 10.2. Reference corpus

~~~text
_examples/test-file-a-before.fig
dbc0ee024970ea7009c456524c513a2536e006b4955a6a17103d2ae7eef4baee

_examples/test-file-a-after.fig
6e68725a946f7befb9b34a3cf325f46379c030b26264ad3b43ec54dc35a5a62d
~~~

The 1.22 reference was refreshed from the user's Figma export on 2026-10-08;
the August local/REST pair retains its original minimized archive separately.

Direction: old = before, 1.22 = after. Большие fixtures не обязаны храниться в
Git и никогда не скачиваются автоматически.

### 10.3. Модули

~~~text
src/
  cli.ts           # arguments, stdout/stderr, exit codes
  index.ts         # public library surface (npm entry point)
  parser.ts        # read, hash, parse, validation
  snapshot.ts      # GUID index, hierarchy, breadcrumbs
  canonical.ts     # exact values and payload references
  resources.ts     # blobs/images and bounded attribution
  diff/value.ts    # generic diff
  diff/nodes.ts    # node matching and context
  diff/document.ts # domains, coverage and summary
  output.ts        # validation and deterministic JSON
  errors.ts
  version.ts       # tool and parser versions
~~~

Core modules не зависят от CLI. Pure transforms не читают filesystem, clock,
environment и не мутируют parser output. Plugin architecture, worker pool и
streaming protocol не создаются до измеренной необходимости.

Semantic layer живёт отдельными модулями, а не условиями внутри generic diff:

~~~text
src/semantics/
  registry.ts      # versioned raw-to-public mappings and validation
  converters.ts    # deterministic derived-public conversions
  project.ts       # projection from exact changes; never their replacement
                   # (этап 8, ещё не реализован — см. 10.4)
~~~

Presentation раздела 11 живёт отдельными модулями над готовым JSON v1 и не
участвует в diff:

~~~text
src/present/
  classify.ts      # significant vs collapsible field changes
  select.ts        # deterministic filters and limit with drop counters
  text.ts          # renderer-independent model and plain-text output
  markdown.ts      # same facts as Markdown
~~~

### 10.4. Порядок реализации

1. Укрепить parser: source SHA, validation, descriptors.
2. Реализовать canonical values, binary store, equality и generic diff.
3. Реализовать GUID node diff, breadcrumbs, categories и summary.
4. Добавить blobs/images/thumbnail, known references и coverage check.
5. Подключить основную CLI-команду и end-to-end tests.
6. Инвентаризировать raw paths reference corpus и классифицировать их через
   versioned mapping registry без изменения JSON output.
7. Отдельно утвердить semantic JSON shape, API baseline metadata и правило
   связи semantic records с exact raw paths.
8. Реализовать semantic projection и compatibility tests только после этапа 7.

Текущее состояние проекта: этапы 1–6 реализованы. Основная команда работает на
reference pair; формат уточнялся вместе с tests/spec до первого публичного
релиза, версия которого — `0.1.0`.

Этап 6 выполнен: raw paths reference corpus инвентаризированы и классифицированы
через versioned mapping registry (`src/semantics/`), JSON output при этом не
изменился. Классификация зафиксирована committed snapshot
`test/fixtures/corpus-path-classification.json` (refreshed 2026-10-08:
345 patterns, 188 463 field changes: 82 593 `internal`, 2 563 `exact-public`,
18 965 `derived-public`, 84 342 `unknown`), так что любой дрейф registry виден
в diff того же commit. The current export includes substantive design changes;
internal metadata is no longer the majority of this measured comparison.
Наличие похожего поля в Plugin API по-прежнему само по себе не считается
выполненным mapping: без pinned baseline, официальной документации и
`fixtureEvidence` path остаётся `unknown`.

Этапы 7–8 (semantic JSON shape внутри документа и semantic projection) вне scope
`0.1.0`. Registry читается только производными views раздела 11 и публичной
функцией `resolveMapping`; в JSON v1 semantic records не попадают. Единственный
потребитель registry внутри репозитория — `src/present/`, поэтому утверждение
semantic JSON shape не блокирует релиз.

Для дальнейшей разработки этот старый маршрут «semantic records внутри
lossless JSON» заменён целевой спецификацией `spec-v2.md`. Не следует расширять
огромный JSON v1 ради нового DX: user-facing результат строится из общей
normalized Inspect-проекции local/REST sources.

### 10.5. Definition of done

Core v1 готов, когда:

1. reference pair сравнивается end-to-end;
2. JSON валиден и детерминирован;
3. summary показывает масштаб изменения;
4. node records понятны без Figma благодаря context/breadcrumbs;
5. каждый unequal supported logical value покрыт exact change;
6. added/removed values и changed binaries полные;
7. blob reindex не создаёт ложный design change;
8. container-only difference виден без archive payload;
9. неизвестное неподдерживаемое значение вызывает explicit error;
10. `npm run typecheck` и `npm test` проходят.

Compatibility-viewer, построенный именно над Core v1, не меняет факты JSON
молча. Новый default CLI не следует этому старому presentation-маршруту:
его normalized Inspect domain и renderer определены в `spec-v2.md`.

---

## 11. Presentation-команды

### 11.1. Позиция в контракте

`summary` и `report` — производные views над JSON v1, а не второй формат diff.
Они читают готовый `DiffDocumentV1` и печатают то же самое человеку. Правила:

- ни один факт не создаётся и не изменяется в presentation: значения, paths,
  node IDs, breadcrumbs и summary берутся из документа как есть. Разрешены
  ровно два преобразования, и ни одно из них не меняет значение в JSON v1:
  экранирование (control characters, обязательные переводы строки вне C0 и
  bidi-переопределения — `\n`, `\u2028`, `\u202e`, плюс Markdown-quoting —
  code span, экранирование `|` и `\` в таблицах), чтобы один
  факт оставался одной строкой в том порядке, в котором его утверждает
  документ; и сентинелы `<absent>`, `<root>`, `<none>`, `<TYPE id>` — для
  отсутствующей стороны, пустого pointer, отсутствующего parent и отсутствующего
  или пустого name, чтобы отсутствие было названо, а не напечатано как ничто;
- raw path никогда не заменяется публичным именем; публичный ярлык раздела 6.4
  показывается рядом с ним (`/stackSpacing → AutoLayoutMixin.itemSpacing`);
- сокращение значения (`[N items]`, `{…}`, укороченный SHA-256) допускается
  только с явной пометкой, что полные значения лежат в JSON v1;
- свёрнутое и отфильтрованное всегда сопровождается счётчиком: сколько field
  changes скрыто и по какой причине, сколько nodes отброшено filters и limit;
  счётчик описывает то, что действительно произошло: при `--all` ничего не
  сворачивается, и вывод не называет эти изменения свёрнутыми;
- порядок nodes в `report` фиксирован: сначала added, removed и updated с
  `exact-public`/`derived-public` изменениями, затем — по numeric node id
  раздела 9.1. Added и removed вообще не несут field changes, поэтому попадают
  в первую группу всегда;
- вывод детерминирован и не зависит от терминала: ANSI-цвета, timestamps,
  absolute paths и PID запрещены так же, как в разделе 9.1;
- presentation не участвует в coverage proof раздела 2.5 и не влияет на
  основную команду.

Статусы раздела 6.4 определяют, что считается изменением дизайна:
`exact-public` и `derived-public` показываются по умолчанию, `internal` и
`unknown` сворачиваются. Это не суждение о важности, а следствие измерения
reference corpus, где подавляющее большинство field changes — служебные
version-бампы.

### 11.2. Команды

~~~text
figdiff summary <before.fig> <after.fig> [options]
figdiff report  <before.fig> <after.fig> [options]
~~~

Подкоманда распознаётся только если она стоит первым argument и равна ровно
`summary` или `report`. Во всех остальных случаях работает основная команда
раздела 3.3, включая её usage errors.

Diff считается в памяти: промежуточный JSON не сериализуется и на диск не
пишется. `--json <file|->` читает ранее сохранённый JSON v1 вместо двух `.fig`
(`-` — stdin); одновременно с двумя path arguments он запрещён. Прочитанный
документ проходит те же структурные проверки, что и перед записью основной
командой: несогласованный или чужой документ даёт error раздела 9.2, а не отчёт.

Общие options подкоманд: `--json <file|->`, `--format=text|md` (default
`text`), `--exit-code`. Только у `report`: `--all`, `--page=<name>`,
`--frame=<name>`, `--type=<TYPE>`, `--limit=<n>`. Передача `report`-only option
в `summary` — `E_USAGE`.

`summary` печатает масштаб изменения без перечисления nodes. `report`
дополнительно печатает document changes и список изменённых nodes с
breadcrumb-путём, категориями раздела 6.3 и field changes. `--format=md` даёт
те же факты в Markdown для PR-комментария.

### 11.3. Exit codes подкоманд

- `0` — отчёт напечатан;
- `1` — read/parse/validation error;
- `2` — usage error;
- `3` — только с `--exit-code` и только при `summary.hasChanges === true`.

Отдельный код `3` нужен, чтобы CI отличал «есть изменения» от падения тулзы.
Без `--exit-code` наличие изменений не влияет на exit code, как и в разделе 3.3.

---

Итоговое правило: `figdiff` обязан дать разработчику самостоятельный,
проверяемый ответ на вопрос «что изменилось?», сохранив точные logical changes
и не раздувая результат физическими копиями тех же данных.
