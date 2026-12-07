# figdiff — целевая спецификация Inspect CLI

> Статус: текущий нормативный контракт Inspect CLI. Acceptance раздела 10.1
> закрыта 2026-11-10: реальная local/REST пара одной ревизии не даёт ни одного
> различающегося значения и ни одного неразрешённого сравнения — остаётся только
> зафиксированный local/REST projection gap из односторонних ограничений форматов,
> а реальные `getCSSAsync()` fixtures покрывают обязательные категории
> (`scripts/check-release.mjs`). Реализация включает source
> grammar, REST history/cache, branch-aware snapshots, lineage matching,
> contextual projection, semantic `InspectDiff`, pure renderer и CLI. Lossless
> JSON v1 остаётся отдельным compatibility/diagnostic library API; его legacy
> reference находится в [`spec.md`](./spec.md), но он не является CLI contract.

## 0. Цель

`figdiff` должен отвечать разработчику на вопрос «что изменилось в дизайне?» так
же прямо, как `git diff` отвечает на вопрос «что изменилось в коде».

Основной stdout — короткий semantic diff по элементам:

- путь элемента в Figma;
- добавление, удаление, переименование или перемещение элемента;
- изменившиеся CSS-свойства в терминах Figma Dev Mode Inspect;
- изменившийся текст и component properties, когда это не CSS.

Raw Kiwi/REST fields, служебные version counters, binary payloads и полный
`diff.json` не являются пользовательским интерфейсом. Если raw-данные изменились,
но Inspect-проекция осталась прежней, пользовательского изменения нет.

В CLI нет отдельных `summary`, `report`, Markdown, review, annotations,
web viewer или полноэкранного TUI. Одна команда сравнивает два source и
печатает один git-style diff в stdout. Единственная интерактивность — выбор
источников на stderr в терминале (раздел 1.2); stdout она не касается.

---

## 1. Источники и CLI

### 1.1. Два явных source mode

У CLI есть ровно два способа задать источник:

- `--local <path>` — локальный бинарный `.fig`;
- `--remote <figma-url>` — Figma Design file через REST API.

Флаг относится к конкретному source, а не ко всему запуску. Поэтому local и
remote разрешено смешивать. Порядок появления source-флагов всегда задаёт
`before -> after`.

~~~text
figdiff --local before.fig --local after.fig
figdiff --remote URL_BEFORE --remote URL_AFTER
figdiff --local before.fig --remote URL_AFTER
figdiff --remote URL_BEFORE --local after.fig
~~~

Два source-флага означают ровно два snapshot. Для unversioned remote URL
используется текущая версия. Если URL содержит `version-id`, используется эта
версия.

### 1.2. Одна remote-ссылка

Один `--remote` — сокращение для обычного сценария «предыдущая доступная версия
этого файла -> текущая»:

~~~text
figdiff --remote https://www.figma.com/design/FILE_KEY/File-name
~~~

Если ссылка содержит `version-id`, выбранная версия считается `after`, а
`before` становится ближайшая доступная версия, созданная раньше неё.

Ссылка на ветку (раздел 2.1) ведёт себя единообразно: previous → current **самой
ветки**, по её собственной version history. Сравнение ветки с main или двух
веток между собой задаётся явной парой source-флагов либо интерактивным выбором
ниже — отдельных флагов для этого нет.

Когда одиночный `figdiff --remote <url>` запущен без явного выбора версий, а
stdin и stderr подключены к терминалу, CLI предлагает выбор источников на
stderr. stdout и в интерактивном запуске несёт только diff, поэтому его можно
перенаправлять, а его байт-детерминизм не меняется. Вне терминала — в pipe и
CI — диалога нет: действует алгоритм previous → current выше. URL с
`version-id`, `--from`/`--to` и `--list-versions` — уже явный выбор, диалог не
открывается.

Ссылка — только точка входа в файл и его ветки. Диалог, его списки и его
defaults одинаковы для main-ссылки и branch-ссылки и от вида ссылки не зависят.

Диалог задаёт до четырёх вопросов; Enter принимает default:

1. **ветка базы, с которой сравниваем** — default: main; список — main и все
   ветки из `branches` ответа (раздел 2.1); у файла без веток оба branch-шага
   пропускаются без вопроса;
2. **версия базы** — default: текущая;
3. **какую ветку сравниваем с базой** — default: main;
4. **её версия** — default: текущая; когда ветки шагов 1 и 3 совпали, версия,
   уже взятая базой, в этом списке недоступна — одну и ту же версию с двух
   сторон выбрать невозможно по построению — и default становится новейшей из
   оставшихся, то есть предыдущей.

Шаги 1–2 задают `before` — базу, шаги 3–4 — `after`: diff отвечает «что
изменилось во втором выборе относительно базы». Review ветки — один выбор
ветки на шаге 3: база main@текущая уже стоит по умолчанию. Имена веток, labels
и timestamps в диалоге проходят escaping раздела 7.2; сам диалог не печатает в
stdout ни байта.

Алгоритм для unversioned URL:

1. получить current snapshot и его `version` через `GET /v1/files/:key`;
2. получить version history через `GET /v1/files/:key/versions`;
3. если current ID присутствует в history, взять непосредственно предыдущую по
   `created_at` запись;
4. если current ID в history отсутствует, взять самую новую запись history как
   `before`;
5. получить `before` через `GET /v1/files/:key?version=<id>`.

Response order не используется как неявная гарантия: версии канонически
сортируются от новых к старым по `created_at`, затем по `id` по возрастанию
code points. Tie-break обязателен: два save могут разделять один timestamp, и без
него «предыдущая версия» зависела бы от порядка ответа сервера. Pagination
обходится собственными параметрами запроса, а не URL из response body; страница,
после которой не появилось ни одной новой записи, — ошибка, а не молча
усечённая history. Если предыдущей версии нет, команда завершается понятной
ошибкой, а не сравнивает current сам с собой; это же относится к явному
диапазону, обе стороны которого разрешились в одну версию.

Явный диапазон для одной ссылки:

~~~text
figdiff --remote URL --from VERSION_ID
figdiff --remote URL --from VERSION_ID --to VERSION_ID
~~~

`--from` задаёт `before`. Без `--to` значением `after` является current.
`--to` без `--from` запрещён. `--from`/`--to` запрещены при двух source-флагах:
для такой пары нужная версия задаётся `version-id` внутри соответствующего URL.
URL с `version-id` нельзя сочетать с `--from`/`--to`.

### 1.3. Список версий

~~~text
figdiff --remote URL --list-versions
~~~

Команда принимает ровно один remote source, обходит pagination и печатает
стабильную таблицу:

~~~text
ID            CREATED AT              LABEL
1234567890    2026-08-09T10:42:13Z    Checkout polish
1234567000    2026-08-08T16:21:04Z    —
~~~

Каждая колонка расширяется до самого широкого escaped значения, колонки
разделяются четырьмя пробелами, последняя не дополняется, значения никогда не
сокращаются. Пустой label печатается как `—`.

Описание версии, автор, comments и annotations не выводятся. `--list-versions`
нельзя сочетать со вторым source, `--from`/`--to` или `--exit-code`. Для ссылки
на ветку печатается история самой ветки. ID, timestamp и label
проходят те же однострочные escaping-правила, что git-style renderer раздела
7.2.

### 1.4. Полная грамматика

~~~text
figdiff (--local <path> | --remote <url>)
        (--local <path> | --remote <url>)
        [--changelog] [--exit-code]

figdiff --remote <url>
        [--from <version-id> [--to <version-id>]]
        [--changelog] [--exit-code]

figdiff --remote <url> --list-versions

figdiff --remote <target-url> --remote <incoming-url>
        --base <remote-url-with-version-id> [--exit-code]

figdiff --help
figdiff --version
~~~

Один `--local` — usage error. Больше двух source-флагов — usage error.
Позиционные input paths не поддерживаются: вид источника всегда должен быть
виден в команде.

Options вроде `--json`, `--format`, `--all`, `--limit` и presentation
subcommands в целевой CLI отсутствуют.

`--color-profile srgb|display-p3` задаёт явно известный profile для всех remote
revisions сравнения, включая base merge review. Local sources используют
`documentColorProfile` архива; отсутствующий/legacy profile не угадывается.
Флаг запрещён с `--list-versions` и для двух local sources. REST RGB channels
без profile дают `unavailable('unknown-color-profile')`, но channel edits и
binding retargets остаются видны как indeterminate. Cache хранит исходный REST
ответ; эта metadata применяется при normalization и не переписывает cache.

`--changelog` — краткое текстовое представление того же `InspectDiff`: количество
added/removed/changed layers, версии (если доступны), added/removed subtrees
одной строкой и изменённые свойства в форме `before -> after`. Descendant counts
учитывают только added/removed nodes, а не перенесённые существующие layers.
Indeterminate properties сохраняются в общем счётчике, в счётчике свёрнутого
subtree или отдельной строке `?` с читаемым объяснением. Raw JSON и node IDs не
выводятся. Порядок и escaping детерминированы; пустой diff даёт пустой stdout.
Exit semantics совпадают с обычным diff. Вместе с `--list-versions` флаг запрещён.

### 1.5. Review конфликтов веток

По запросу пользователя от 2026-10-08 `--base` расширяет прежний two-snapshot
контракт: первый remote — target, второй — incoming, третий явно выбранный
snapshot — shared base с обязательным `version-id`. Это read-only review;
figdiff не меняет Figma file и не угадывает branch point по timestamp.
Все три source должны иметь доказанную общую remote family (`source-id` или
`branch`, без эвристического node-graph matching). Вызов несовместим с
`--from`, `--to`, `--list-versions` и `--changelog`.

Review классифицирует semantic changes как incoming, target, matching,
conflict или review. Он показывает base/target/incoming для изменённых свойств,
имён, родителей, типов, наличия layers и порядка surviving children.
Удаление subtree пересекается с edits/additions/moves/reordering другой стороны
и требует разрешения конфликта. Indeterminate значения не становятся matching
лишь из-за одинакового placeholder. Результат ограничен Inspect semantics,
не является гарантией отсутствия всех конфликтов Figma и не является executable
merge patch. Пользователь выбирает настоящий shared base и разрешает конфликт
в Figma. `--exit-code` возвращает 3 при любом reported change, включая review.

---

## 2. Remote-доступ

### 2.1. URL и авторизация

`--remote` принимает file URL вида
`https://www.figma.com/design/<file-key>/...`; legacy `/file/` также допустим.
`node-id` не ограничивает diff: сравнивается весь файл. `version-id` выбирает
snapshot. Prototype, Community и URL без file key отклоняются.

Ветка — полноправный remote source со своим собственным file key, своей
version history и своим кэшем. URL ветки имеет вид
`https://www.figma.com/design/<main-key>/branch/<branch-key>/...`: скачивается
файл `<branch-key>`, а `<main-key>` является **заявкой** URL о родителе, но не
evidence. Каждый file-запрос несёт `branch_data`, и доказательством родства
служит только `mainFileKey` из REST response:

- заявка branch-URL сверяется с ответом; противоречие (ответ называет другой
  `mainFileKey` либо не называет никакого) — `E_REMOTE_URL`;
- плоский `/design/<key>`, чей ответ называет `mainFileKey`, принимается как
  доказанная ветка этого main-файла, а не отклоняется;
- ключ ветки и ключ main никогда не подменяют друг друга: адресация, кэш и
  identity ветки используют её собственный ключ, доказанный родитель хранится
  отдельно (раздел 3.1).

Первая версия CLI использует Personal Access Token из `FIGMA_TOKEN`. Передавать
token аргументом запрещено: он не должен попадать в shell history, process list,
stdout, stderr или cache key.

Remote diff требует:

- `file_content:read` для содержимого файла;
- `file_versions:read` дополнительно для автоматического previous/current и
  `--list-versions`.

Scopes не расширяют права пользователя: token видит только файлы, к которым его
владелец уже имеет доступ. OAuth может быть добавлен как другой provider
credentials, не меняя `SourceRef` и comparison pipeline.

Нормативные REST endpoints:

- [GET file](https://developers.figma.com/docs/rest-api/file-endpoints/);
- [GET file versions](https://developers.figma.com/docs/rest-api/version-history-endpoints/);
- [version history ordering](https://developers.figma.com/docs/rest-api/version-history-types/);
- [scopes](https://developers.figma.com/docs/rest-api/scopes/).

### 2.2. Что скачивается

Remote adapter получает JSON-представление документа, а не оригинальный
бинарный `.fig`. Это достаточно для normalized Inspect diff и не требует
Enterprise subscription.

У snapshot фиксируются:

- file key;
- version ID;
- имя файла;
- REST schema/version metadata;
- полный document tree и нужные component/style maps;
- SHA-256 канонического response body.

Исторические snapshots immutable и кэшируются по `fileKey + versionId +
requestShape`; у ветки `fileKey` — её собственный ключ, так что snapshots ветки
и main не смешиваются. Token никогда не является частью cache key и не
сохраняется.
Pinned version можно повторно сравнивать из cache. Unversioned current всегда
проверяется по сети; CLI не подменяет его молча устаревшим snapshot.
Cache находится в per-user OS cache directory, не в проекте; файлы создаются с
доступом только для текущего пользователя.

Exact pinned cache hit работает без сети и token. Если такого snapshot в cache
нет, remote adapter требует `FIGMA_TOKEN` и скачивает его обычным образом.

Это cache REST JSON, не механизм экспорта `.fig`. В первой версии нет отдельной
команды download/export.

### 2.3. Тарифы и rate limits

File content и version history доступны не только на Enterprise. Enterprise
требуется для Variables REST API, но не для `GET file` или `GET file versions`.

Remote client обязан:

- следовать pagination version history;
- повторно использовать immutable cached versions;
- на `429` показать `Retry-After` и тип лимита;
- не выполнять скрытый бесконечный retry;
- не делать запросы к images, comments, annotations, dev resources или
  variables, если они не нужны Inspect projection.

У Tier 1 file endpoint лимиты могут быть очень низкими, включая несколько
запросов в месяц для некоторых seat/plan combinations. Это часть штатного
поведения API, а не ошибка diff engine:
[Figma REST API rate limits](https://developers.figma.com/docs/rest-api/rate-limits/).

### 2.4. Variables без Enterprise

`GET file` возвращает `boundVariables` с IDs, но полный каталог variables,
collections, modes и WEB code syntax доступен только через Enterprise
[Variables API](https://developers.figma.com/docs/rest-api/variables-endpoints/).
Поэтому:

- resolved CSS value сравнивается всегда, если оно выводится из node data;
- token name/`var(--name)` сравнивается только когда обе стороны полностью
  разрешены;
- unresolved ID не превращается в выдуманное CSS variable name;
- отсутствие token metadata на одной стороне не создаёт ложный diff при
  одинаковом resolved value.

---

## 3. Единая модель данных

Local binary и REST JSON никогда не сравниваются друг с другом напрямую.

~~~text
local .fig ----------\
                      -> SourceSnapshot -> Inspect projection -> semantic diff
Figma REST JSON -----/
~~~

Одна нормализованная сторона — это `SourceSnapshot` раздела 3.1: отдельного типа
`NormalizedDocument` нет, snapshot и есть normalized document.

### 3.1. SourceRef и snapshot

~~~ts
type SourceRef =
  | { readonly kind: 'local'; readonly path: string }
  | {
      readonly kind: 'remote';
      readonly url: string;
      /**
       * Ключ файла, который скачивается, выведенный из `url` один раз
       * (раздел 2.1); у branch-URL это ключ ветки.
       */
      readonly fileKey: string;
      readonly versionId?: string;
      /**
       * Заявка branch-URL о родителе. Проверяется по REST response и сама по
       * себе не является evidence.
       */
      readonly claimedMainFileKey?: string;
    };

interface SourceSnapshot {
  readonly source: SourceRef;
  readonly identity: SourceIdentity;
  readonly revision: string;
  readonly name: string;
  /**
   * Доказанный ответом `mainFileKey`, когда source — ветка; иначе `null`.
   * У local snapshot всегда `null`.
   */
  readonly branchOfFileKey: string | null;
  readonly colorProfile: AvailableValue<'srgb' | 'display-p3'>;
  readonly nodes: readonly NormalizedNode[];
}

type SourceIdentityNamespace = 'figma-main-file' | 'local-origin-file';

type SourceIdentity =
  | {
      readonly kind: 'stable';
      readonly namespace: SourceIdentityNamespace;
      readonly value: string;
    }
  | { readonly kind: 'none' };

type LineageEvidence =
  | {
      readonly kind: 'source-id';
      readonly namespace: SourceIdentityNamespace;
    }
  | {
      /** Оба source — доказанные родственники одного main-файла (раздел 5). */
      readonly kind: 'branch';
      readonly mainFileKey: string;
    }
  | {
      readonly kind: 'node-graph';
      readonly anchors: number;
      readonly comparableNodes: number;
      readonly parentMatches: number;
      readonly parentsCompared: number;
    }
  | { readonly kind: 'none' };

interface InspectSourceDescriptor {
  readonly kind: 'local' | 'remote';
  readonly name: string;
  readonly revision: string;
  readonly fileKey: string | null;
  readonly versionId: string | null;
  /** Из `snapshot.branchOfFileKey` как есть; у local всегда `null`. */
  readonly branchOfFileKey: string | null;
}

interface RemoteVersion {
  readonly id: string;
  readonly createdAt: string;
  readonly label: string | null;
}
~~~

`identity` — стабильный identity одного snapshot, когда adapter может его
установить. Для remote это ключ, по которому файл адресуется REST-ом — у ветки
её **собственный** ключ, не ключ main — в namespace `figma-main-file` (имя
namespace историческое: это пространство REST file keys, main или ветки); local
adapter использует только стабильный file identity из decoded document в
отдельном namespace `local-origin-file`. Значения из разных namespaces никогда
не приравниваются по похожести, имени или формату. Две ветки одного main — два
разных identity: их родство выражает lineage `branch` (раздел 5), а не
подмена identity.
Сохранённая local copy не считается автоматически связанной с REST file:
[Figma при повторном import создаёт новый, не связанный файл](https://help.figma.com/hc/en-us/articles/8403626871063-Save-a-local-copy-of-files).

Источник local identity — `message.originFileKey` decoded document: это
единственное поле формата, которое остаётся одним и тем же у export-ов одного
файла, а `meta` содержит только `file_name`, `exported_at` и `client_meta`.
Когда поля нет, identity равен `{ kind: 'none' }`; догадка по имени файла или по
похожести на remote key запрещена.

`lineage` появляется только у результата сравнения двух snapshots. `revision` —
local content hash либо remote version ID. Machine-local path, raw local
identity и token в публичный result не попадают. Один root/node ID сам по себе
не доказывает lineage. Правила явного cross-format `node-graph` inference и
branch lineage определены в разделе 5.

`InspectSourceDescriptor` выводится из snapshot вычитанием, а не форматированием.
`kind` — из `source`, `name` и `revision` — из snapshot как есть, `fileKey` — из
`identity` и только когда она стабильна и лежит в namespace `figma-main-file`
(иначе `null`), `versionId` — только из `SourceRef` (поэтому у unpinned remote
сравнения он `null`, а фактическая версия видна в `revision`),
`branchOfFileKey` — из snapshot как есть и только из доказанного ответом
`mainFileKey`, никогда из URL-заявки. Path и raw local
identity не появляются ни в одном поле. Namespace, не соответствующий `kind`
источника, — ошибка, а не повод молча выдать `fileKey: null`.

### 3.2. NormalizedNode

~~~ts
interface NormalizedNode {
  readonly id: string;
  readonly parentId: string | null;
  readonly childIndex: number;
  readonly type: string;
  readonly name: string | null;
  readonly breadcrumb: readonly string[];
  readonly definitionKey: AvailableValue<string>;
  readonly componentProperties: AvailableValue<
    readonly NormalizedComponentProperty[]
  >;
  readonly text: AvailableValue<string>;
  readonly inspectInput: InspectInput;
  readonly projectionEvidence: readonly InspectProjectionEvidence[];
}

type NormalizedComponentPropertyType =
  | 'variant'
  | 'boolean'
  | 'text'
  | 'instance-swap'
  | 'slot';

interface NormalizedComponentProperty {
  readonly sourceKey: string;
  readonly displayName: string;
  readonly type: NormalizedComponentPropertyType;
  readonly order: number;
  readonly value: AvailableValue<string | boolean>;
  readonly valueKey: AvailableValue<string>;
}

interface InspectProjectionEvidence {
  readonly feature: string;
  readonly fingerprint: string;
}

type UnavailableReason =
  | 'not-in-source-format'
  | 'unknown-color-profile'
  | 'unresolved-variable'
  | 'unsupported-projection';

type AvailableValue<T> =
  | { readonly state: 'value'; readonly value: T }
  | { readonly state: 'absent' }
  | { readonly state: 'unavailable'; readonly reason: UnavailableReason };
~~~

`InspectInput` содержит только типизированные данные, необходимые contextual CSS
projection: parent/child layout, sizing modes, constraints, bounds/transform,
paints, strokes, effects, typography, visibility, opacity и доступные variables.
`projectionEvidence` сохраняет Inspect-relevant feature, которое adapter уже
распознал, но projector ещё не поддерживает. `feature` берётся из versioned
registry публичных feature names, а `fingerprint` вычисляется из canonical typed
input и используется только для equality. Raw path, raw value и fingerprint в
renderer не попадают. Для каждого прочитанного raw field adapter обязан доказать
одно из трёх: supported `InspectInput`, internal/non-Inspect либо
`projectionEvidence`.

Canonical typed input у каждого adapter-а может отличаться: один и тот же feature два
формата описывают разными полями (`rotation` — матрица против radians,
`gradient-paint` — matrix против трёх handles), и часть feature-ов один формат
видит, а другой нет. Поэтому `fingerprint` сравним только внутри одного source
format. Поэтому mixed
сравнение (`--local` + `--remote`) не создаёт `InspectProjectionChange` из одного
лишь различия fingerprint-ов: различие evidence между двумя форматами — свойство
формата, а не документа, и ложный diff запрещён разделом 10.1.
`projectionEvidence` по этой причине не становится ложным known change, а
расхождения форматов фиксируются в
`test/fixtures/equivalence/format-divergence.json`.

Одинаковый логический файл, прочитанный local и remote adapter, должен давать
эквивалентные `NormalizedNode` для общей публичной поверхности. `absent`
означает доказанное отсутствие значения, `unavailable` — невозможность его
определить из данного source. Эти состояния не взаимозаменяемы и не получают
default по догадке.

`definitionKey` существует только у definition nodes `COMPONENT` и
`COMPONENT_SET`. Key компонента, на который ссылается `INSTANCE`, является
provenance инстанса, а не identity самого layer, и в `definitionKey` никогда не
записывается.

`componentProperties` заполняется только из явной component/variant metadata
source format: definitions component set, variant assignments, exposed
properties и instance assignments. Строка `name` не является такой metadata.
Adapter не разбирает произвольное имя вида `A=B, C=D` через `split` и не
превращает rename в изменение props. Если source не даёт доказанной metadata,
состояние properties у применимого component/instance равно
`unavailable('not-in-source-format')`; у node, к которому properties
неприменимы, оно равно `absent`.

`sourceKey` сохраняет полный Figma property key, включая generated suffix вида
`#0:1`, только для matching и programmatic API. `displayName` соответствует
имени в UI и не содержит доказанный Figma-generated suffix. Adapter удаляет
suffix только по type-aware правилу, подтверждённому definitions metadata и
fixture; произвольный `#...` в пользовательском имени не обрезается.
Одноимённые properties не склеиваются: `sourceKey`, `type` и canonical `order`
остаются разными.

Канонический вид `sourceKey` — type-aware, потому что сам Figma ключует variant
иначе, чем остальные типы:

- `variant` — голое имя property (`Size`). Generated suffix у variant не
  существует, и adapter его не приписывает: иначе local сторона изобрела бы ключ,
  которого нет ни в REST, ни в Plugin API;
- `boolean`, `text`, `instance-swap`, `slot` — `<displayName>#<id>`, где `id` —
  идентификатор definition в терминах формата: `<sessionID>:<localID>` у local
  `.fig` и `<id>` у REST (`Show icon#12:3`). Оба формата дают одну и ту же
  строку для одной и той же definition.

Ключ берётся у именующей definition, а не у ссылки на неё: в `.fig` variant и
instance несут link-entries `{ id, parentPropDefId }` без имени, и цепочка
разворачивается до definition, которая имя задаёт. Поэтому у component set, у его
варианта и у instance `sourceKey` совпадает.
`order` повторяет explicit definition order, когда source его предоставляет;
иначе adapter использует стабильную сортировку по `displayName`, `type`, затем
`sourceKey` по Unicode code points. Оба adapter-а обязаны давать одинаковый
order для эквивалентной metadata.

Порядок членов JSON object не является explicit definition order. В частности,
REST `componentPropertyDefinitions` и `componentProperties` — maps без order
metadata, поэтому REST adapter применяет fallback выше; `.fig` adapter сохраняет
доказанный `sortPosition`. Расхождение order между этими форматами остаётся явно
зафиксированным format divergence, а значения сопоставляются по `sourceKey`.

Для `instance-swap` raw node ID не является developer value. Adapter разрешает
его через component/component-set maps: `valueKey` содержит стабильный component
key, а `value` — developer-facing component name/path. Если разрешить ссылку
нельзя, `value` равно `unavailable('not-in-source-format')`; raw ID никогда не
подставляется вместо имени. Для остальных property types `valueKey` равно
`absent`.

Публичные reference forms — Figma Plugin API
[`componentPropertyDefinitions`](https://developers.figma.com/docs/plugins/api/properties/ComponentPropertiesMixin-componentpropertydefinitions/),
[`InstanceNode.componentProperties`](https://developers.figma.com/docs/plugins/api/InstanceNode/#componentproperties)
и explicit, хотя deprecated,
[`variantProperties`](https://developers.figma.com/docs/plugins/api/properties/nodes-variantproperties/).
Local и REST adapters могут иметь другое encoding, но обязаны доказуемо
нормализовать его к этим значениям.

---

## 4. Inspect projection

### 4.1. Источник истины

Публичный ориентир — Figma Plugin API
[`SceneNode.getCSSAsync()`](https://developers.figma.com/docs/plugins/api/ComponentNode/#getcssasync):
официальная документация прямо определяет его результат как тот же CSS, который
показывает Inspect panel.

Исследование Figma desktop 126.7.10 дополнительно подтвердило модель:

- Inspect вызывает встроенный CSS codegen в pixel mode;
- CSS вычисляется с контекстом parent и layout, а не mapping одного raw field;
- default/неприменимые свойства удаляются;
- свойства группируются как Layout, Position, Other, Typography и Style;
- variables используют WEB code syntax и fallback, когда контекст доступен.

Desktop implementation является исследовательским evidence, но не vendored
runtime dependency. Каждое поддержанное правило закрепляется golden fixture:
Figma node input + сохранённый результат `getCSSAsync()`. Fixture фиксирует
editor version и Plugin API version, чтобы изменение поведения Figma было
явным review, а не незаметным drift.

Каждая сторона проецируется целиком, и только затем сравниваются два property
map. Нельзя строить CSS только из уже найденного raw field change. Изменение
layout родителя может корректно изменить Inspect CSS ребёнка, даже если raw
record ребёнка не изменился.

Сохранённый `DiffDocumentV1` не является допустимым input для этой projection:
у updated nodes он хранит changed fields, но не обязан хранить весь неизменившийся
parent/layout context. Поэтому новый renderer получает `InspectDiff`, построенный
из двух полных snapshots; post-processing старого `diff.json` остаётся только
diagnostic compatibility workflow и обязан обозначать недоступные свойства через
`unavailable`.

### 4.2. Контекстные правила

Inspect projector не является таблицей `raw path -> Plugin API property`.
Минимально обязательные правила:

- width/height зависят от FIXED, HUG и FILL и от layout родителя; raw `size.x`
  сам по себе не означает `width`;
- `aspect-ratio` читается из явно заданного `targetAspectRatio` в обоих
  форматах; равные width/height сами по себе не доказывают aspect constraint;
- x/y/position зависят от auto layout, absolute positioning, constraints и
  parent transform; raw matrix translation не равен CSS `left/top`;
- `stackSpacing` становится `gap`, `row-gap` или `column-gap` только с учётом
  direction, wrap/grid и режима spacing;
- один и тот же paint становится `background`, `color` или `fill` в зависимости
  от типа node и paint context;
- padding, border, radius, opacity, blend, effects и typography выводятся в
  CSS units и порядке Figma;
- эквивалентные shorthand и edge declarations gap, padding, border и radius
  сравниваются по одним typed members с сохранением bindings и unavailable
  states. Для three-way review grouping выбирается сразу для всех трёх сторон;
  captured CSS самого projector остаётся неизменным;
- authored hide/show flag сравнивается как Boolean `visible` в группе
  `structure`: реальные hidden nodes возвращают CSS без `visibility: hidden`.
  Default `true` не печатается без изменения или binding, но при hide/show
  обе известные стороны отображаются как `true`/`false`. Этот flag сохраняется
  и для SECTION и участвует в three-way review; он не является CSS declaration;
- `font-feature-settings` использует явно заданные OpenType tags; отсутствие
  `opentypeFlags` в REST остаётся unavailable, а не доказанным default.
  Lining и tabular numerals (`LNUM`/`TNUM`, в `.fig` — `LINING`/`TABULAR`)
  реальный Inspect печатает как `font-variant-numeric: lining-nums
  tabular-nums`, а не как feature settings; остальные numeric variants без
  capture остаются unavailable;
- REST `fontWeight` под weight token может быть устаревшим stored значением:
  одна и та же ревизия отвечала 400 через REST и 500 через Plugin API. Поэтому
  REST adapter под таким binding не утверждает `font-weight`, а `.fig` adapter
  разрешает token через выбранные modes;
- authored clip flag сравнивается как Boolean `clip content` в группе
  `structure`: реальный Inspect не печатает `overflow: hidden` для clipping
  frame ни с выходящими за границы children, ни без них;
- default values, которые Figma Inspect не показывает, также не выводятся
  `figdiff`;
- image identity сравнивается по стабильному reference/hash, не по временной
  signed URL;
- mixed text styles не схлопываются в одно выдуманное значение; fill-only
  overrides не скрывают uniform typography. Mixed fills остаются unavailable,
  а изменения base paint, bindings и назначения overrides сохраняются как evidence;
- variant и exposed component properties берутся из явной Figma metadata;
  похожее на `Property=Value` имя node остаётся обычным именем, пока metadata
  независимо не подтверждает property и value.

Проектор обязан сохранять значение так, как его увидит web-разработчик:
например `12px`, `rgba(...)`, `display: flex`. Raw GUID structures, внутренние
Figma enum, Kiwi paths и нормализованный Figma node ID вида
`<session>:<local>` в default CLI не печатаются. Node ID остаётся в semantic API
для identity, matching и интеграций.

Реальные captures 2026-10-08 закрепляют дополнительные правила:

- `SECTION` сохраняет structural name/hierarchy, но не создаёт CSS для editor
  background/border/geometry; `GROUP` не создаёт `overflow: hidden`;
- одинаковые stroke edges дают один `border`, если совпадают и значения, и
  variable bindings; разные bindings не схлопываются по одному fallback;
- local font weight читается из совпавшей font metadata, не из названия style;
  Kiwi `RAW` line height — multiplier font size, а `PERCENT 100` — Auto;
- percentage letter spacing разрешается через font size в pixels; float32
  decimals и доказуемая арифметика percentage → pixels печатаются без storage
  noise, сохраняя различие соседних исходных значений;
- color aliases на paints и gradient stops сохраняются как binding identity,
  включая retarget с неизменившимся resolved color. Недоступное WEB name даёт
  indeterminate для такого retarget.

Реальные наблюдения 2026-11-10 и сверка полного экспорта с pinned REST той же
ревизии закрепляют правила local adapter для instance values:

- без унаследованного explicit mode layer использует default mode коллекции —
  первый mode по authored `sortPosition`, а не по порядку stored array (четыре
  живые коллекции, у двух из них stored order назвал бы другой mode); mode,
  выбранный под одной published version коллекции, действует для всех versions
  её key;
- style reference с обеими половинами `2^32 - 1` — null reference: style
  отсоединён, и значения задаёт сама запись;
- modern `parameterConsumptionMap` заменяет legacy `variableConsumptionMap` той
  же записи, включая отсутствие binding; `SLOT_CONTENT_ID` property reference в
  ней типизирует frame как `SLOT`;
- variable без `codeSyntax` map получает name-derived WEB reference только для
  lowercase-kebab имён — так его печатает Inspect той же сессии;
- physical layer хранит копию referenced style, и она может быть старше
  style: если читаемые adapter-ом поля копии отличаются от единственной exact
  version, style без tokens задаёт значения, а style с tokens оставляет своё
  семейство unavailable (modes для physical layers не разрешаются);
- если хоть одна запись цепочки layer содержит modern parameter table, legacy
  table любой записи этой цепочки — история и binding не возвращает;
- grid без `stackPrimarySizing` — hug (REST: 11 из 11), а `ELLIPSE`, `LINE` и
  text не имеют corner radius, даже если архив помнит его и token;
- REST описывает `WIDGET` только identity и children, поэтому его layout и
  placement там `not-in-source-format`, а не default;
- nested instance после swap берёт у нового component только те поля, чья
  stored копия совпадает с исходным component; отличающаяся от обоих override
  оставляет своё семейство unavailable. Имя, равное имени исходного main
  component, следует за новым (106 из 106 измеренных), другое имя переживает
  ровно один explicit swap override (495 из 495); property-driven и повторные
  swaps дают оба исхода и остаются неизвестными.

### 4.3. Группы

Канонические developer property groups результата:

1. `structure`;
2. `layout`;
3. `position`;
4. `typography`;
5. `style`;
6. `content`;
7. `component-properties`.

`structure` содержит `child order` на parent: сравнивается относительный порядок
matched children, оставшихся в этом parent. Вставка/удаление siblings не создаёт
ложный reorder; одинаковые имена получают стабильные occurrence labels.
`layout`, `position`, `typography` и `style` содержат CSS declarations. `content` содержит реальный текст и
другие developer-visible states, для которых projector не имеет доказанного
CSS declaration.
`component-properties` содержит variant и exposed component properties.

`projection` не является восьмой Inspect property group. Это последний
fallback hunk только для `InspectProjectionChange`: он сообщает о доказанном
Inspect-relevant изменении, для которого projector ещё не умеет назвать
property. В renderer он всегда идёт после семи групп выше.

Raw изменение можно исключить только если доказано, что оно internal либо не
влияет на Inspect. Если оно потенциально влияет на developer-visible property,
но projector ещё не умеет получить значение, property получает
`unavailable('unsupported-projection')`. Такое изменение не скрывается:
comparison создаёт indeterminate record, а renderer показывает строку `?`.

### 4.4. Equality

CSS property со значением на обеих сторонах сравнивается по канонической строке
`name: value` после одного и того же projector. Raw numbers, REST enums и local
encoding не участвуют в equality.

Правила tri-state:

- `value/value` — обычное сравнение строк;
- `absent/absent` — изменения нет;
- `value/absent` и `absent/value` — обычное добавление/удаление property;
- если хотя бы одна сторона `unavailable`, результат `indeterminate`, а не
  equal, add или remove;
- два `unavailable` без evidence конкретного изменившегося property не создают
  запись для каждого node; issue появляется только для property, которое
  projector попытался сравнить по данным хотя бы одной стороны либо по
  различающемуся `InspectProjectionEvidence`.

`InspectDiff.complete` равен false при наличии хотя бы одного indeterminate
record. Обычная известная неполнота source format не является `E_PROJECT`:
`E_PROJECT` используется только для нарушения projector invariant или
необработанной ошибки.

Token metadata остаётся частью той CSS property, к которой token привязан, а не
создаёт выдуманную property или отдельную output group:

Opaque variable IDs сравниваются только внутри одного source format: local
asset keys/GUIDs и REST VariableIDs не образуют доказанного общего namespace.
Для cross-format сравнения token reference используются только полностью
разрешённые WEB names; resolved CSS values сравниваются независимо от этого.

- projector хранит resolved CSS value и token reference раздельно;
- одинаковые token identity и resolved value означают отсутствие изменения;
- если token identities доказанно различаются и обе стороны разрешены,
  before/after строки той же CSS property используют WEB code syntax Figma с
  fallback, например `var(--surface-default, #fff)`; даже при одинаковом
  resolved color это обычный known change этой property;
- если evidence доказывает изменение token reference, но human-readable WEB
  syntax хотя бы одной стороны недоступен, та же CSS property получает
  `indeterminate` с `unavailable('unresolved-variable')`;
- недоступная metadata без evidence изменения token reference не превращает
  одинаковый resolved CSS value в ложный diff.

---

## 5. Matching

Matching выполняется после normalization и до property diff.

Сначала определяется pair-level lineage:

1. `source-id` — оба adapter-а дали stable identity с одинаковыми `value` и
   `namespace`. Remote file key нельзя сравнивать с local `originFileKey` по
   похожести или имени;
2. `branch` — оба source remote, identities различаются, и у каждой стороны
   доказан один и тот же корень: main-файл — корень сам себе, ветка — её
   response-proven `mainFileKey` (раздел 2.1). Покрывает main↔branch и
   branch↔branch одного main. Доказательство — только REST response;
   URL-заявка, имя и похожесть ключей evidence не являются. Ветки двух разных
   main-файлов родством не связаны;
3. `node-graph` — только для local/remote, когда прямого source identity нет.
   Root, DOCUMENT и PAGE исключаются. Anchor — node с одинаковым ID и
   normalized public type на обеих сторонах. `N` — число сравнимых nodes
   меньшей стороны и должно быть не меньше трёх. Для `3 <= N <= 20` меньший
   document должен целиком состоять из anchors. Для `N > 20` требуется не меньше
   `max(20, ceil(0.8 * N))` anchors и совпадение parent ID минимум у 90% anchors,
   имеющих parent на обеих сторонах;
4. иначе lineage равен `none`.

Node-ID matching под lineage `branch` опирается на то, что Figma создаёт ветку
как копию main с сохранением node IDs — на этом построен её собственный merge.
Это утверждение не принимается на веру: acceptance-тест branch-слайса обязан
подтвердить его на реальной паре main/branch до включения node-ID matching под
этим lineage.

`node-graph` — консервативное inference на уровне всей пары, а не разрешение
match-ить отдельные случайно совпавшие IDs. Exact threshold выше является
частью контракта, а не настраиваемой эвристикой. Counts сохраняются в
`InspectDiff.lineage`. Если output содержит хотя бы один diff block, git-style
renderer печатает перед blocks одну строку
`identity node-graph <anchors>/<comparableNodes> nodes, <parentMatches>/<parentsCompared> parents`.
Для lineage `branch` по тому же правилу печатается строка
`identity branch <mainFileKey>`: cross-file сопоставление всегда наблюдаемо.
Поэтому cross-format и cross-file inference наблюдаемы и проверяемы. При empty
diff эти служебные строки также не печатаются: stdout остаётся пустым.

Приоритет:

1. exact node ID, только если pair lineage равен `source-id` или
   `node-graph`; `branch` включает этот шаг только после real-fixture gate из
   строк 724–728;
2. exact `definitionKey`, только для definition nodes `COMPONENT` или
   `COMPONENT_SET` и только если key встречается ровно один раз с каждой стороны;
3. иначе nodes остаются removed/added.

Node IDs из двух разных remote file keys нельзя сопоставлять только потому, что
строки совпали. Имя, breadcrumb, sibling order и похожая структура не являются
identity и никогда не превращают remove/add в rename молча.

Programmatic result сохраняет `matchedBy: 'id' | 'definition-key' | null`.
Key исходного компонента на `INSTANCE` не участвует в matching. Неуникальные
definition keys и любые structural candidates остаются честными remove/add.

Nearest developer-facing `COMPONENT`, `COMPONENT_SET` или `INSTANCE` становится
scope. Если его нет, scope — верхний frame внутри page, а при отсутствии frame —
сама page. Scope определяется независимо для before и after стороны каждого
matched layer.

`InspectScopeChange.before` и `.after` всегда описывают один matched scope либо
односторонний added/removed scope. Они никогда не используются как произвольная
пара «scope, из которого ушёл layer -> scope, в который он пришёл». Layer
группируется под своим after scope с fallback на before scope, а его реальные
`beforeScope`/`afterScope` сохраняются в `InspectNodeChange`. Поэтому перенос
layer между двумя продолжающими существовать components не выглядит как rename
одного component в другой. Результат остаётся единственной hierarchy
`scope -> layers -> properties` без отдельного режима CLI.

Изменившийся scope root остаётся обычным `InspectNodeChange` внутри `layers` и
участвует в summary. Renderer может не повторять `layer ... "<root>"`, только
если единственное изменение root уже полностью выражено scope header-ом. При
изменении собственных properties scope root всегда печатается как `<root>`.

---

## 6. Semantic API

CLI и library используют один результат:

~~~ts
interface InspectDiff {
  readonly before: InspectSourceDescriptor;
  readonly after: InspectSourceDescriptor;
  readonly lineage: LineageEvidence;
  readonly complete: boolean;
  readonly scopes: readonly InspectScopeChange[];
  readonly summary: {
    readonly added: number;
    readonly removed: number;
    readonly changed: number;
    readonly indeterminate: number;
    readonly propertiesChanged: number;
  };
}

interface InspectScopeChange {
  readonly before: InspectLayerDescriptor | null;
  readonly after: InspectLayerDescriptor | null;
  readonly layers: readonly InspectNodeChange[];
}

interface InspectLayerDescriptor {
  readonly id: string;
  readonly parentId: string | null;
  readonly type: string;
  readonly name: string | null;
  readonly path: readonly string[];
  readonly documentOrder: readonly number[];
  readonly occurrence: DisplayOccurrence | null;
}

interface InspectNodeChange {
  readonly kind: 'added' | 'removed' | 'changed';
  readonly before: InspectLayerDescriptor | null;
  readonly after: InspectLayerDescriptor | null;
  readonly beforeScope: InspectLayerDescriptor | null;
  readonly afterScope: InspectLayerDescriptor | null;
  readonly matchedBy: 'id' | 'definition-key' | null;
  readonly descendantsBefore: number;
  readonly descendantsAfter: number;
  readonly properties: readonly InspectPropertyChange[];
}

interface DisplayOccurrence {
  readonly index: number;
  readonly total: number;
}

type InspectKnownGroup =
  | 'structure'
  | 'layout'
  | 'position'
  | 'typography'
  | 'style'
  | 'content'
  | 'component-properties';

type InspectPropertyChange =
  | InspectKnownPropertyChange
  | InspectProjectionChange;

interface InspectKnownPropertyChange {
  readonly kind: 'changed' | 'indeterminate';
  readonly group: InspectKnownGroup;
  readonly property: string;
  readonly propertyKey: string | null;
  readonly occurrence: DisplayOccurrence | null;
  readonly order: number;
  readonly valueSyntax: 'css' | 'quoted' | 'boolean' | 'order';
  readonly before: AvailableValue<string>;
  readonly after: AvailableValue<string>;
}

interface InspectProjectionChange {
  readonly kind: 'indeterminate';
  readonly group: 'projection';
  readonly feature: string;
  readonly before: AvailableValue<string>;
  readonly after: AvailableValue<string>;
}
~~~

Минимальная library surface:

~~~ts
compareSources(before: SourceRef, after: SourceRef, options?): Promise<InspectDiff>
compareRemoteHistory(source: SourceRef, range?, options?): Promise<InspectDiff>
listRemoteVersions(source: SourceRef, options?): Promise<readonly RemoteVersion[]>
renderInspectDiff(diff: InspectDiff): string
renderInspectChangelog(diff: InspectDiff): string
compareMergeSources(base: SourceRef, target: SourceRef, incoming: SourceRef, options?): Promise<MergeReview>
createMergeReview(base: SourceSnapshot, target: SourceSnapshot, incoming: SourceSnapshot): MergeReview
renderMergeReview(review: MergeReview): string
~~~

`CompareOptions` позволяет инъецировать transport, environment, cache path,
`timeoutMs`, `AbortSignal` и явно известный remote `colorProfile`. Прямой
`normalizeRemoteDocument(response, source, {colorProfile})` принимает ту же
metadata. Каждый remote request имеет общий 120-секундный
deadline на transport и чтение body по умолчанию (`FIGDIFF_TIMEOUT_MS` меняет
default, explicit `timeoutMs` имеет приоритет); timeout и caller cancellation
классифицируются как `E_NETWORK`. Ранее опубликованная сигнатура
`listRemoteVersions(client, source)` сохраняется как compatibility overload.

`InspectDiff` — небольшой semantic API, пригодный для Node, CI и UI компонентов.
Его hierarchy намеренно повторяет developer model: scope, конкретные layers,
затем properties. Node IDs присутствуют в `InspectLayerDescriptor` только как
programmatic identity и не являются частью default text renderer.
`documentOrder` — child-index path от document root. `occurrence` вычисляется
projection-слоем по полному snapshot, включая unchanged nodes, и задаётся только
когда displayed header identity действительно неуникальна: path для scope,
public type/path для layer. Вместе эти поля делают disambiguation и sorting
воспроизводимыми из одного `InspectDiff`, без доступа renderer-а к исходным
snapshots.
У non-null occurrence выполняется `total >= 2` и
`1 <= index <= total`; для unique displayed identity значение всегда `null`.

Lossless `DiffDocumentV1` остаётся отдельным compatibility/diagnostic API. Он не
передаётся в `renderInspectDiff` и не может считаться эквивалентом
`InspectDiff`: semantic projection требует два полных source snapshots. CLI
JSON v1 не сериализует и не требует от пользователя.

`summary.propertiesChanged` считает только записи `kind: 'changed'`, а
`summary.indeterminate` — записи `kind: 'indeterminate'`. `complete: false`
означает, что хотя бы одно потенциально developer-visible изменение нельзя
полностью спроецировать; оно всё равно присутствует в соответствующем
`scope.layers` и не маскируется под отсутствие diff. `SourceSnapshot` и его
`identity` доступны для programmatic normalization и matching. В public-модели
`InspectDiff` identity не экспортируется ни в
`InspectSourceDescriptor`, ни в renderer output.

`summary.added`, `removed` и `changed` считают layers во всех scopes.
`descendantsBefore`/`descendantsAfter` содержат полный размер subtree без
корневого layer и позволяют renderer-у компактно показать целиком
добавленное/удалённое дерево, не удаляя его nodes из programmatic result.

Для CSS/content records `propertyKey` и `occurrence` равны `null`. Для
`component-properties` поле `property` содержит только `displayName`,
`propertyKey` сохраняет полный internal `sourceKey` для programmatic identity,
а `occurrence` задаётся только для неуникального display name. Internal key не
рендерится. `order` берётся из projector registry, а для component properties —
из `NormalizedComponentProperty.order`. `valueSyntax: 'order'` хранит JSON array
семантических `{name, occurrence}` labels без source IDs; renderer валидирует его
и печатает отдельно quoted имена с occurrence markers, а не JSON.
`valueSyntax` делает result
render-complete: CSS declarations
используют `css`, text/variant/instance-swap — `quoted`, boolean — `boolean`.
Renderer не угадывает syntax по строковому значению.

`InspectProjectionChange` создаётся из различающегося
`InspectProjectionEvidence`, когда feature известен, но конкретное public
property/value ещё нельзя получить. `feature` — canonical public registry name,
не raw path. Для стороны с evidence значение равно
`unavailable('unsupported-projection')`, для доказанно отсутствующей стороны —
`absent`; fingerprints никогда не становятся values. На node допускается одна
агрегированная evidence-запись на feature. Отдельного nullable `property` у
такой записи нет.

Если counterpart позволяет projector-у доказанно назвать конкретную public
property, создаётся `InspectKnownPropertyChange` для этой property: известная
сторона содержит value, unsupported сторона —
`unavailable('unsupported-projection')`. `InspectProjectionChange` используется
только когда назвать property нельзя ни по одной стороне.

---

## 7. Git-style renderer

### 7.1. Формат

~~~diff
diff --figma "Checkout/Payment form"

layer FRAME "Actions/Submit"
@@ layout @@
- width: 320px;
+ width: 360px;
- gap: 8px;
+ gap: 12px;

layer TEXT "Actions/Submit/Label"
@@ typography @@
- font-size: 14px;
+ font-size: 16px;
@@ content @@
- text: "Pay"
+ text: "Pay €42"
~~~

Правила:

- один `diff --figma` block — один `InspectScopeChange`;
- внутри block каждый `layer` называет конкретный изменившийся Figma element;
  следующие за ним groups относятся только к этому layer;
- scope и layer paths заключаются в `"` и состоят из breadcrumb segments.
  Scope path полный. Layer path относителен scope, когда `beforeScope` и
  `afterScope` являются сторонами одного matched scope либо когда у added/removed
  layer существует только одна сторона; сам scope обозначается `<root>`;
- если layer переходит между разными scopes, обе стороны layer header содержат
  полные paths от file root. Block принадлежит after scope с fallback на before
  scope, поэтому такой header показывает перенос layer, а не rename scopes;
- неизменившийся scope имеет header `diff --figma "<scope>"`. Rename, move,
  add и remove используют соответственно `"<before>" -> "<after>"`,
  `/dev/null -> "<after>"` и `"<before>" -> /dev/null`. Стрелка между двумя
  scopes допустима только для двух сторон одного matched scope;
- неизменившийся layer имеет header `layer <TYPE> "<path>"`. При изменении
  type/path или отсутствии стороны header тем же способом показывает обе
  стороны, например
  `layer FRAME "Old" -> COMPONENT "New"` и
  `layer /dev/null -> TEXT "Label"`;
- `<TYPE>` — normalized public Figma type: например raw local `SYMBOL`
  печатается как `COMPONENT`, а не протекает в developer output;
- удалённое значение начинается с `-`, добавленное с `+`;
- rename/move виден из before/after layer paths, без отдельной
  prose-аннотации;
- added layer содержит только `+` declarations, removed — только `-`;
- unchanged declarations не печатаются;
- indeterminate known property печатается одной строкой
  `? <property>: <before> -> <after>`, где состояния кодируются как
  `absent`, `not provided by source`, `variable name unavailable` или
  `needs manual review` вместо внутренних reason-кодов;
- `InspectProjectionChange` печатается последним hunk `@@ projection @@` строкой
  `? <feature>: <before> -> <after>`; raw path и fingerprint не печатаются;
- семь property groups идут в порядке раздела 4.3, затем при наличии идёт
  `projection`;
- known properties внутри группы идут по `InspectKnownPropertyChange.order`,
  затем по public name/occurrence; projection features — по Unicode code points;
- scope blocks сортируются по after path с fallback на before path, затем по
  after `documentOrder` с fallback на before order; layers внутри scope — по
  after displayed path с fallback на before path, затем по after
  `documentOrder` с fallback на before order и по kind. Paths сравниваются
  посегментно по Unicode code points до escaping, `documentOrder` —
  лексикографически по non-negative integer segments. Programmatic node IDs
  используются только как последний невидимый tie-breaker и никогда не
  печатаются;
- при отсутствии изменений stdout пуст, как у `git diff`.

Pure rename/move может состоять только из header без пустого hunk. Перенос layer
между двумя продолжающими существовать scopes выглядит так:

~~~diff
diff --figma "Checkout/Modal"

layer TEXT "Checkout/Card/Label" -> TEXT "Checkout/Modal/Label"
~~~

Если одинаковый displayed scope path либо одинаковые public layer type/path
встречаются больше одного раза, renderer добавляет только необходимый 1-based
occurrence из descriptor:

~~~text
layer TEXT "Labels/Label/Text" [1/2]
layer TEXT "Labels/Label/Text" [2/2]
~~~

Occurrence считается projection-слоем в canonical `documentOrder` по полному
snapshot: для scope — среди одинаковых displayed scope paths, для layer — среди
одинаковых displayed public type/path внутри scope. Для неизменившегося header
используется after occurrence с fallback на before; в двухстороннем header
suffix ставится после соответствующей стороны, например
`layer TEXT "Old" [1/2] -> TEXT "New" [2/3]`. Для уникального пути suffix
отсутствует. Это единственный human-readable disambiguator; raw node ID остаётся
только в API.

В `@@ component-properties @@` выводится `displayName`, а не `sourceKey`.
Строковые значения всегда quoted, boolean — `true`/`false`; occurrence ставится
после quoted имени только при коллизии:

~~~diff
@@ component-properties @@
- "Icon" [1/2]: "Search"
+ "Icon" [1/2]: "Close"
~~~

Instance-swap использует разрешённое component name/path. Generated suffix
property key, raw instance-swap node ID и `propertyKey` никогда не печатаются.

Maximal added или removed subtree не разворачивается в отдельный block для
каждого descendant. Renderer печатает root layer, его собственные projected
properties и, если descendants есть, один точный count:

~~~diff
layer /dev/null -> FRAME "Payment form"
@@ subtree @@
+ descendants: 37
~~~

Descendant changes остаются в `InspectDiff.scopes[].layers`. Collapse применяется
только когда всё subtree целиком added либо removed; updated descendants
существующего tree всегда получают собственный `layer` section.
Collapse вычисляется по всему node tree до группировки renderer output: nested
component/instance scope внутри целиком added/removed subtree тоже подавляется,
а ставший пустым descendant scope block не печатается. `descendants` считает все
descendant nodes независимо от scope boundaries. Programmatic scopes и layers
при этом не удаляются.
`subtree` — renderer-only group для точного count, а не
`InspectPropertyChange.group` и не выдуманное Inspect property.

Plain text является нормативным output stdout. ANSI, comments, annotations,
side-by-side viewer и Markdown не входят в первую версию; интерактивность
существует только как выбор источников на stderr (раздел 1.2) и не меняет ни
одного байта stdout.
Подход [revdiff](https://github.com/umputun/revdiff) используется только как UX
reference для familiar diff headers, hunks и `+`/`-` lines; его TUI/review
surface не переносится.

### 7.2. Однострочное escaping

Каждый fragment, полученный из source или remote response, проходит одну общую
encoding function до вставки в output. Это относится к file/version labels,
scope/layer paths, layer types, text, component properties, projected values и
диагностическим details. Один logical record всегда занимает ровно одну
physical line.

Encoding выполняется так:

- `\` становится `\\`; LF, CR и tab становятся `\n`, `\r` и `\t`;
- остальные C0/C1 controls, `U+007F`, `U+2028`, `U+2029` и bidi controls
  `U+061C`, `U+200E`, `U+200F`, `U+202A–U+202E`, `U+2066–U+2069`
  становятся uppercase `\uXXXX`;
- `"` становится `\"` внутри любого quoted scope/layer path, name или text;
- `/` внутри отдельного breadcrumb segment становится `\/`, после чего
  segments соединяются literal `/`;
- остальной Unicode сохраняется без normalization.

Renderer не добавляет ANSI, не пропускает terminal escape sequences и не
переносит строки по ширине terminal. Значения не сокращаются молча. Эти же
правила применяются к таблице `--list-versions` и stderr diagnostics.

### 7.3. Exit codes

- `0` — сравнение выполнено; изменения могут быть или отсутствовать;
- `1` — source/auth/network/parse/projection error;
- `2` — usage error;
- `3` — найдено известное изменение либо indeterminate record, только если
  передан `--exit-code`.

Errors идут в stderr и не перемешиваются с diff.

---

## 8. Ошибки и безопасность

Минимальные stable codes:

| Code | Значение |
|---|---|
| `E_USAGE` | неверная комбинация source/options |
| `E_READ` | local file не прочитан |
| `E_PARSE` | local `.fig` или remote JSON не разобран |
| `E_REMOTE_URL` | URL не содержит поддержанный file key либо branch-заявка URL противоречит REST response |
| `E_AUTH` | `FIGMA_TOKEN` отсутствует перед network request либо Figma вернула `401` |
| `E_REMOTE_ACCESS` | Figma вернула `403` или `404`; точная причина провайдером не доказана |
| `E_VERSION` | version не найдена или предыдущей версии нет |
| `E_RATE_LIMIT` | Figma вернула `429` |
| `E_NETWORK` | remote request не выполнен |
| `E_PROJECT` | нарушен projector invariant или произошла необработанная projection error |

Один и тот же `403` может означать invalid/expired token, недостаточный scope
или отсутствие доступа; `404` не позволяет надёжно отличить неверный key от
скрытого файла. CLI не угадывает причину: сообщение для `E_REMOTE_ACCESS`
содержит HTTP status и предлагает проверить token, scopes, доступ и URL.
Классификация следует
[публичному REST error contract Figma](https://developers.figma.com/docs/rest-api/errors/),
а не тексту конкретного server message.

Token маскируется во всех nested errors, request metadata и HTTP diagnostics.
Server-provided detail проходит escaping раздела 7.2. Remote response и cache
считаются такими же чувствительными, как исходный Figma file.

---

## 9. Не входит в контракт

- raw JSON как default CLI output;
- автоматический поиск branch point и применение merge; read-only three-way
  review с явно заданным shared base поддерживается разделом 1.5;
- отдельные report/summary/format subcommands (краткий `--changelog` поддерживается);
- comments, annotations, approvals и review workflow;
- web viewer, PR-comment renderer и TUI сверх выбора источников раздела 1.2;
- pixel diff;
- применение или восстановление diff;
- экспорт оригинального binary `.fig` через REST;
- обязательный Enterprise plan;
- silent heuristic matching;
- копирование всей архитектуры revdiff;
- сравнение служебных save/version counters как design changes.

---

## 10. Проверка и миграция

### 10.1. Обязательные acceptance tests

CLI:

- вся матрица local/local, remote/remote, local/remote и remote/local;
- occurrence order всегда задаёт before/after;
- один remote вне терминала выбирает previous/current без диалога;
- интерактивный выбор открывается только в терминале и только без явного
  выбора версий; его четыре шага, их defaults и пропуск branch-шагов у файла
  без веток соответствуют разделу 1.2;
- диалог, его списки и defaults не зависят от вида ссылки: main-ссылка и
  branch-ссылка одного файла дают одинаковый интерактивный выбор;
- при совпавших ветках версия, взятая базой, недоступна на последнем шаге:
  одинаковую пару выбрать нельзя, а default становится новейшей из оставшихся;
- перенаправленный stdout интерактивного запуска не содержит ни байта
  диалога; имена веток и labels в диалоге экранируются по разделу 7.2;
- `version-id`, `--from`/`--to`, pagination и `--list-versions`;
- неверные сочетания дают `E_USAGE`;
- `--exit-code` возвращает `3` и для known change, и для indeterminate record;
- default stdout не содержит raw JSON paths, binary payloads, GUID или node IDs.

Remote:

- отсутствие token и HTTP `401` дают `E_AUTH`; `403`/`404` дают
  `E_REMOTE_ACCESS` без выдуманной точной причины;
- token никогда не попадает в output/cache;
- immutable cache повторно используется;
- unversioned current не подменяется stale cache;
- `429` сохраняет `Retry-After`;
- mocked Starter/Professional/Enterprise responses используют один pipeline.

Branches:

- branch-URL парсится в `fileKey` ветки и `claimedMainFileKey`;
- заявка сверяется с response: подтверждённая даёт snapshot с
  `branchOfFileKey`, противоречащая — `E_REMOTE_URL`;
- плоский `/design/<branch-key>` принимается как доказанная ветка, а не
  отклоняется;
- main↔branch и branch↔branch одного main дают lineage `branch`; сохранение node
  IDs подтверждено реальной закоммиченной парой main/branch;
  ветки разных main остаются
  `none` и честными remove/add;
- один `--remote <branch-url>` сравнивает previous → current самой ветки, а
  `--list-versions` печатает историю ветки;
- pinned версия ветки кэшируется под её собственным ключом;
- descriptor ветки показывает её `fileKey` и `branchOfFileKey` main;
- при непустом diff renderer печатает `identity branch <mainFileKey>`.

Normalization и matching:

- эквивалентный local/REST fixture даёт одинаковую общую Inspect projection:
  ни одного added/removed layer, ни одного различающегося значения и ни одного
  неразрешённого сравнения. Сравнение, в котором ровно один формат отвечает
  `unavailable('not-in-source-format')`, а другой называет значение или
  доказанное отсутствие, остаётся честным односторонним `?` раздела 4.4 и
  фиксируется поштучно в `divergence.json` пары;
- same-source-identity IDs match;
- ID collision разных file keys не match;
- эквивалентная реальная local/REST fixture проходит точный `node-graph`
  threshold; rename и move остаются одним changed node;
- границы `node-graph` threshold проверяются отдельно, а unrelated graph с
  совпавшими отдельными IDs остаётся `lineage: none`;
- при непустом output public result и renderer содержат одинаковые
  `node-graph` counts;
- unique definition-key fallback только для `COMPONENT`/`COMPONENT_SET`;
- две независимые `INSTANCE` одного library component не match по key исходного
  component, даже если каждая встречается по одному разу;
- одинаковые name/breadcrumb/structure без identity дают remove/add;
- неуникальные definition-key candidates дают remove/add;
- layer, перенесённый между двумя продолжающими существовать scopes, сохраняет
  оба scope descriptors и группируется под after scope без ложного scope rename.

Inspect:

- matrix `value`/`absent`/`unavailable` проверяет known и indeterminate
  records, `complete` и оба summary counters;
- Inspect-relevant feature, которое projector пока не поддерживает, создаёт
  typed `InspectProjectionEvidence`, затем `InspectProjectionChange`, и не
  исчезает из результата;
- golden corpus из реального `getCSSAsync()` покрывает fixed/hug/fill,
  auto-layout directions/wrap, padding, absolute positioning с ненулевыми
  offsets, text, fills/strokes, radii, effects, opacity и bound variables;
  `scripts/check-release.mjs` отклоняет релиз при потере любой категории;
- local и remote adapters проходят один набор projector tests;
- default properties и service metadata не создают diff;
- обычный node с именем `A=B, C=D` создаёт только rename; component properties
  появляются исключительно при подтверждённой definitions/assignments metadata;
- Figma-generated component property suffix и instance-swap node ID сохраняются
  только как internal keys: output использует display name/value;
- два component properties с одинаковым display name остаются разными и
  получают стабильные occurrences;
- разные resolved token references при одинаковом CSS fallback меняют ту же CSS
  property через WEB code syntax, не создавая выдуманную `*-token` property;
- unresolved variables без evidence изменения reference не создают ложный token
  diff, а доказанное изменение с недоступным syntax создаёт indeterminate record;
- `DiffDocumentV1` с неполным updated-node context не принимается за
  `InspectDiff` и не создаёт выдуманный CSS;
- output стабилен между двумя запусками.

Renderer:

- один scope block содержит несколько явно названных layer sections;
- unchanged, renamed, moved, added и removed scope/layer headers однозначно
  показывают human-readable стороны без node ID;
- cross-scope layer move печатает полные before/after layer paths внутри after
  scope block и не изображает rename одного scope в другой;
- duplicate scope и layer paths получают стабильные `[i/n]`, вычисленные по
  полному snapshot; уникальные — никакого suffix;
- `renderInspectDiff` воспроизводит occurrence и sorting только из `InspectDiff`
  благодаря `documentOrder`/`occurrence`/property `order`/`valueSyntax`, без
  исходного snapshot и угадывания string-vs-boolean;
- `projection` hunk печатает canonical feature, но не raw path/fingerprint;
- component property output не содержит generated suffix, `propertyKey` или
  raw instance-swap node ID;
- maximal added/removed subtree печатается один раз с точным descendants count,
  включая descendants из nested component/instance scopes, тогда как
  programmatic result сохраняет все scopes/layers;
- malicious newline, ESC, bidi control, quote, slash и tab в version label,
  breadcrumb, node name, text и component property не создают новую physical
  line, ANSI или ложный diff record;
- sorting использует обе path identity и невидимый ID tie-breaker, не зависит
  от escaped representation;
- known empty diff имеет пустой stdout, incomplete diff содержит `?`.

### 10.2. Порядок реализации

1. `SourceRef`, remote client, version resolver и immutable cache — реализованы.
2. Local и REST adapters через `SourceSnapshot` — реализованы.
3. Lineage-aware matching — реализован.
4. Contextual Inspect projector реализован; captured `getCSSAsync()` golden
   fixtures покрывают обязательные категории и остаются release gate.
5. Semantic `InspectDiff` и git-style renderer — реализованы.
6. CLI `--local`/`--remote`, remote history и terminal chooser — реализованы.
7. Synthetic acceptance tests пройдены. Реальная main/branch пара закоммичена
   в `test/fixtures/branch-pair` и включила branch ID matching. Реальная
   local/REST пара закоммичена в `test/fixtures/local-rest-pair`: экспорт
   2026-10-08 и pinned REST version, последнее изменение которой на 6 минут 43
   секунды старше. Одна ревизия подтверждена измерением: все 69 808 nodes
   полного локального документа существуют в REST с тем же type, name и parent,
   а REST-only остаются только instance descendants, которые local adapter
   отказывается раскрывать без доказательства. На закоммиченной странице обе
   стороны дают одинаковые 1 934 nodes, точный `node-graph` threshold, полный ID
   matching и ни одного различающегося значения. Измеренный cross-format разрыв
   этой пары зафиксирован в `divergence.json` и состоит только из односторонних
   ограничений форматов: REST в request shape CLI не отдаёт `relativeTransform`,
   variant assignments, OpenType table для default features и достоверный
   weight под token; `.fig` не называет default value у component set и
   properties swapped component.
   GROUP detection использует FRAME + resizeToFit. Local adapter подключает
   `normalize/instance-tree.ts` и `instance-values.ts`: nested overrides,
   scoped property-driven swaps, exact-version styles и effective text.
   Unresolved slot branches и недоказанные swapped names остаются
   `instance-subtree`, unresolved styles и scaled dimensions — `instance-values`
   evidence. При неполном expansion отсутствующие descendants не считаются
   доказанными added/removed layers ни между форматами, ни между local
   revisions. Вне закоммиченной страницы тот же документ по-прежнему содержит
   такие нераскрытые ветки; это неполнота local adapter, а не контракта.
   `spec.md` остаётся legacy JSON v1 reference.

Branch sources реализованы по разделам 2.1, 3.1 и 5: URL сохраняет собственный
branch file key и optional `claimedMainFileKey`, REST response доказывает
`branchOfFileKey`, branch lineage требует общего доказанного main key, а
renderer печатает branch identity без подмены branch key. One-remote history,
cache and interactive selection always use the branch’s own key.

Существующий `src/semantics/registry.ts` классифицирует raw paths для JSON v1.
Он может остаться diagnostic coverage, но не должен использоваться как источник
CSS Inspect semantics: `size/x -> width` и подобные mappings без parent/layout
context принципиально недостаточны.

---

Итоговый контракт: разработчик передаёт два явно типизированных source либо одну
remote-ссылку, а получает не дамп внутренностей Figma, а обычный diff элементов
и тех CSS-свойств, которые он искал бы в Dev Mode Inspect.
