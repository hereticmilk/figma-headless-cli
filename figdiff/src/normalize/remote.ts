// The REST adapter (spec-v2 §3.2): one `GET /v1/files/:key` response becomes one
// `SourceSnapshot` of `NormalizedNode`s. Pure — the caller (figma-headless-cli) already
// read the document in the page, so nothing here touches the network, the filesystem, the
// clock or the environment, and nothing mutates the response.
//
// It answers to the same three rules as the local adapter, from the other side of
// the model:
//
//  - A public value is never guessed from a name. REST states the variant values
//    of a component only in its `name` (`Size=Large, Icon=true`), and §3.2 forbids
//    splitting that string, so a variant whose set states no definitions ends up
//    `unavailable('not-in-source-format')` rather than parsed.
//  - A raw node id is not a developer value. `componentId`, the `defaultValue` of
//    an instance-swap property and the swap value of an instance are all node ids;
//    each one is resolved through the `components`/`componentSets` maps into a
//    stable key and a developer-facing name, and an unresolvable one stays
//    `unavailable`.
//  - `absent` and `unavailable` are different claims. REST omits a field for two
//    different reasons — the node cannot have it, or the request did not ask for
//    it — and only the first one is `absent`. `size` and `relativeTransform`
//    arrive only with `geometry=paths`, which spec-v2 §2.3 does not request, so
//    they are `unavailable` rather than absent.
//
// The coverage obligation of §3.2 applies here too: `REMOTE_RAW_FIELDS` states,
// for every field of the pinned REST node union, whether it becomes typed
// `InspectInput`, another public member of `NormalizedNode`, internal data or
// `InspectProjectionEvidence`.
//
// What one source omits — absolute bounds, font metadata, or the default value
// of a variant property — stays a difference in the tri-state rather than
// something either side invents.

import { FigDiffError } from '../errors.ts';
import { quoteSingleLine } from '../inspect/escape.ts';
import type { JsonObject, JsonValue, RemoteFileResponse } from '../sources/rest-json.ts';
import {
  isFileKey,
  parseRemoteSource,
  stableSourceIdentity,
  type RemoteSourceRef,
  type SourceIdentity,
} from '../sources/ref.ts';
import type { SourceSnapshot } from '../sources/snapshot.ts';
import {
  evidenceFingerprint,
  ABSENT,
  NOT_IN_SOURCE_FORMAT,
  availableValue,
  canonicalComponentProperties,
  compareCodePoints,
  createInspectInput,
  unavailableValue,
  type AvailableValue,
  type ColorProfile,
  type BlendMode,
  type BoundVariableRef,
  type ColorStop,
  type ConstraintType,
  type ConstraintsInput,
  type CornerRadiiInput,
  type CounterAxisAlign,
  type EffectInput,
  type EffectKind,
  type ImageScaleMode,
  type InspectInput,
  type InspectInputField,
  type InspectProjectionEvidence,
  type LayoutAlign,
  type LayoutInput,
  type LayoutMode,
  type LayoutPositioning,
  type LayoutWrap,
  type NormalizedComponentProperty,
  type NormalizedComponentPropertyInput,
  type NormalizedComponentPropertyType,
  type NormalizedNode,
  type NormalizedNodeMember,
  type PaintInput,
  type PaintKind,
  type PrimaryAxisAlign,
  type Rect,
  type Rgba,
  type SizingInput,
  type SizingMode,
  type StrokeAlign,
  type StrokesInput,
  type TextAlignHorizontal,
  type TextAlignVertical,
  type TextAutoResize,
  type TextCase,
  type TextDecoration,
  type TextMeasure,
  type Transform2D,
  type TypographyInput,
  type Vector,
} from './model.ts';
import {
  canonicalProjectionEvidence,
  publicNodeType,
  resolveNodeType,
  type InspectProjectionFeature,
  type ProjectionEvidenceInput,
} from './registry.ts';

/**
 * The REST component property types → the public types of spec-v2 §3.2. The
 * pinned `ComponentPropertyType` of `@figma/rest-api-spec` 0.41.0 declares only
 * the first four, but the live API already answers with `SLOT` (observed
 * 2026-08-14 in a production file response; 0.42.0, the newest published
 * typings, still lack it), and the public spelling is pinned by the Plugin API
 * `ComponentPropertyType` of `@figma/plugin-typings` 1.132.0, which declares
 * `'SLOT'` — the same surface that proves the local adapter's `SLOT` spelling.
 * An unlisted name is `E_UNSUPPORTED_VALUE` rather than a type invented at the
 * call site.
 */
const PROPERTY_TYPES: Readonly<
  Record<string, NormalizedComponentPropertyType>
> = {
  VARIANT: 'variant',
  BOOLEAN: 'boolean',
  TEXT: 'text',
  INSTANCE_SWAP: 'instance-swap',
  SLOT: 'slot',
};

/**
 * The Figma-generated suffix of a component property key. Spec-v2 §3.2 allows
 * stripping it only by a type-aware rule: Figma appends it to boolean, text and
 * instance-swap properties and never to a variant one, so an arbitrary `#…` a
 * person typed into a name survives — only a trailing `#<number>:<number>` on a
 * non-variant property is removed.
 */
const GENERATED_SUFFIX = /#\d+:\d+$/;

function parseError(message: string): never {
  throw new FigDiffError('E_PARSE', `the file response ${message}`);
}

function unsupported(message: string): never {
  throw new FigDiffError('E_UNSUPPORTED_VALUE', message);
}

// --- raw field access ------------------------------------------------------
//
// A response body is `JsonValue`, so every read below goes through one of these
// helpers. `null` and omission are non-statements in the REST schema; a present
// value of the wrong type is malformed input and must not be confused with one.

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function field(raw: JsonObject, key: string): JsonValue | undefined {
  return Object.hasOwn(raw, key) ? raw[key] : undefined;
}

function readString(raw: JsonObject, key: string): string | null {
  const value = field(raw, key);
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    parseError(`field ${quoteSingleLine(key)} is not a string`);
  }
  return value;
}

function readNumber(raw: JsonObject, key: string): number | null {
  const value = field(raw, key);
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    parseError(`field ${quoteSingleLine(key)} is not a finite number`);
  }
  return value;
}

function readBoolean(raw: JsonObject, key: string): boolean | null {
  const value = field(raw, key);
  if (value === undefined || value === null) return null;
  if (typeof value !== 'boolean') {
    parseError(`field ${quoteSingleLine(key)} is not a boolean`);
  }
  return value;
}

function readObject(raw: JsonObject, key: string): JsonObject | null {
  const value = field(raw, key);
  if (value === undefined || value === null) return null;
  if (!isJsonObject(value)) {
    parseError(`field ${quoteSingleLine(key)} is not an object`);
  }
  return value;
}

function readArray(raw: JsonObject, key: string): readonly JsonValue[] | null {
  const value = field(raw, key);
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) {
    parseError(`field ${quoteSingleLine(key)} is not an array`);
  }
  return value;
}

function readObjects(raw: JsonObject, key: string): readonly JsonObject[] {
  return (readArray(raw, key) ?? []).map((value, index) => {
    if (!isJsonObject(value)) {
      parseError(`field ${quoteSingleLine(key)} has a non-object item at index ${index}`);
    }
    return value;
  });
}

/**
 * A raw enum through a closed table. An absent field is `null` — the caller
 * decides what the format's silence means — while a value the table does not list
 * is `E_UNSUPPORTED_VALUE`, because the alternative is putting an invented public
 * value in front of a developer.
 */
function readEnum<T extends string>(
  raw: JsonObject,
  key: string,
  table: Readonly<Record<string, T>>,
): T | null {
  const value = field(raw, key);
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    unsupported(`${key} is ${typeof value} rather than an enum name`);
  }
  if (!Object.hasOwn(table, value)) {
    unsupported(`${key} value ${quoteSingleLine(value)} is not supported`);
  }
  return table[value] as T;
}

/**
 * A lookup that reads only a table's own keys. The tables below are object
 * literals and the keys come out of a response, so plain indexing would resolve
 * `constructor` or `toString` to a member of `Object.prototype` and put a
 * function where a public token belongs — an unmapped key is one this adapter
 * does not know, whatever `Object.prototype` happens to carry.
 */
function tableEntry<T>(
  table: Readonly<Record<string, T>>,
  key: string,
): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/**
 * A raw enum name as a public kebab-case token, for evidence input only. The
 * fingerprint has to change when the value does, and a feature the projection
 * does not support has no closed table to translate through yet, so the name is
 * lowered instead of guessed at.
 */
function evidenceName(raw: JsonObject, key: string): string | null {
  const value = readString(raw, key);
  return value === null ? null : value.toLowerCase().replaceAll('_', '-');
}

/**
 * Whether the response says anything usable about any of these keys. An explicit
 * `null` is not a statement: every reader above — `readEnum`, `readBoolean`,
 * `readNumber` — treats it as absence, so counting it as presence here would
 * report an unsupported feature on a node that has none, and give that node a
 * fingerprint differing from the same node without the key.
 */
function stated(raw: JsonObject, keys: readonly string[]): boolean {
  return keys.some((key) => {
    const value = field(raw, key);
    return value !== undefined && value !== null;
  });
}

// --- the closed enum tables ------------------------------------------------
//
// Each table translates one REST enum into the public spelling of `InspectInput`.
// The public names are the Plugin API concepts of spec-v2 §4.1, which is what
// lets the local adapter reach the same value from a different spelling.

const LAYOUT_MODES: Readonly<Record<string, LayoutMode>> = {
  NONE: 'none',
  HORIZONTAL: 'horizontal',
  VERTICAL: 'vertical',
  GRID: 'grid',
};

const LAYOUT_WRAPS: Readonly<Record<string, LayoutWrap>> = {
  NO_WRAP: 'no-wrap',
  WRAP: 'wrap',
};

const PRIMARY_ALIGNS: Readonly<Record<string, PrimaryAxisAlign>> = {
  MIN: 'min',
  CENTER: 'center',
  MAX: 'max',
  SPACE_BETWEEN: 'space-between',
};

const COUNTER_ALIGNS: Readonly<Record<string, CounterAxisAlign>> = {
  MIN: 'min',
  CENTER: 'center',
  MAX: 'max',
  BASELINE: 'baseline',
};

/** REST states the resolved sizing mode of both axes directly. */
const SIZING_MODES: Readonly<Record<string, SizingMode>> = {
  FIXED: 'fixed',
  HUG: 'hug',
  FILL: 'fill',
};

/**
 * The older per-axis encoding, kept because a response may still carry only it:
 * `AUTO` is the hug the newer field spells out, and `FILL` is not expressible in
 * it at all — that is a statement about the parent, which `layoutSizing*` makes.
 */
const AXIS_SIZING_MODES: Readonly<Record<string, SizingMode>> = {
  FIXED: 'fixed',
  AUTO: 'hug',
};

const LAYOUT_ALIGNS: Readonly<Record<string, LayoutAlign>> = {
  INHERIT: 'inherit',
  STRETCH: 'stretch',
  MIN: 'min',
  CENTER: 'center',
  MAX: 'max',
};

const POSITIONINGS: Readonly<Record<string, LayoutPositioning>> = {
  AUTO: 'auto',
  ABSOLUTE: 'absolute',
};

/**
 * REST names a constraint after the edge it pins to; the Plugin API names the end
 * of the axis. `LEFT_RIGHT` and `TOP_BOTTOM` are the stretch of both edges.
 */
const HORIZONTAL_CONSTRAINTS: Readonly<Record<string, ConstraintType>> = {
  LEFT: 'min',
  RIGHT: 'max',
  CENTER: 'center',
  LEFT_RIGHT: 'stretch',
  SCALE: 'scale',
};

const VERTICAL_CONSTRAINTS: Readonly<Record<string, ConstraintType>> = {
  TOP: 'min',
  BOTTOM: 'max',
  CENTER: 'center',
  TOP_BOTTOM: 'stretch',
  SCALE: 'scale',
};

const BLEND_MODES: Readonly<Record<string, BlendMode>> = {
  PASS_THROUGH: 'pass-through',
  NORMAL: 'normal',
  DARKEN: 'darken',
  MULTIPLY: 'multiply',
  LINEAR_BURN: 'linear-burn',
  COLOR_BURN: 'color-burn',
  LIGHTEN: 'lighten',
  SCREEN: 'screen',
  LINEAR_DODGE: 'linear-dodge',
  COLOR_DODGE: 'color-dodge',
  OVERLAY: 'overlay',
  SOFT_LIGHT: 'soft-light',
  HARD_LIGHT: 'hard-light',
  DIFFERENCE: 'difference',
  EXCLUSION: 'exclusion',
  HUE: 'hue',
  SATURATION: 'saturation',
  COLOR: 'color',
  LUMINOSITY: 'luminosity',
};

/**
 * `VIDEO` is outside the pinned `Paint` union, which declares four kinds. It is
 * kept because the editor produces video fills and the public kind is the one
 * `PaintKind` already names — refusing it would fail a whole comparison over a
 * value this build can state — and it is the only entry here that is not
 * declared by the baseline.
 */
const PAINT_KINDS: Readonly<Record<string, PaintKind>> = {
  SOLID: 'solid',
  GRADIENT_LINEAR: 'gradient-linear',
  GRADIENT_RADIAL: 'gradient-radial',
  GRADIENT_ANGULAR: 'gradient-angular',
  GRADIENT_DIAMOND: 'gradient-diamond',
  IMAGE: 'image',
  PATTERN: 'pattern',
  VIDEO: 'video',
};

/** REST spells the crop the UI shows as `STRETCH`, the same way the file does. */
const IMAGE_SCALE_MODES: Readonly<Record<string, ImageScaleMode>> = {
  FILL: 'fill',
  FIT: 'fit',
  TILE: 'tile',
  STRETCH: 'crop',
  CROP: 'crop',
};

const STROKE_ALIGNS: Readonly<Record<string, StrokeAlign>> = {
  INSIDE: 'inside',
  OUTSIDE: 'outside',
  CENTER: 'center',
};

/** `GLASS` is outside the pinned `Effect` union, for the reason `VIDEO` is. */
const EFFECT_KINDS: Readonly<Record<string, EffectKind>> = {
  DROP_SHADOW: 'drop-shadow',
  INNER_SHADOW: 'inner-shadow',
  LAYER_BLUR: 'layer-blur',
  BACKGROUND_BLUR: 'background-blur',
  NOISE: 'noise',
  TEXTURE: 'texture',
  GLASS: 'glass',
};

const TEXT_CASES: Readonly<Record<string, TextCase>> = {
  ORIGINAL: 'original',
  UPPER: 'upper',
  LOWER: 'lower',
  TITLE: 'title',
  SMALL_CAPS: 'small-caps',
  SMALL_CAPS_FORCED: 'small-caps-forced',
};

const TEXT_DECORATIONS: Readonly<Record<string, TextDecoration>> = {
  NONE: 'none',
  UNDERLINE: 'underline',
  STRIKETHROUGH: 'strikethrough',
};

const TEXT_ALIGNS_HORIZONTAL: Readonly<Record<string, TextAlignHorizontal>> = {
  LEFT: 'left',
  CENTER: 'center',
  RIGHT: 'right',
  JUSTIFIED: 'justified',
};

const TEXT_ALIGNS_VERTICAL: Readonly<Record<string, TextAlignVertical>> = {
  TOP: 'top',
  CENTER: 'center',
  BOTTOM: 'bottom',
};

const TEXT_AUTO_RESIZES: Readonly<Record<string, TextAutoResize>> = {
  NONE: 'none',
  WIDTH_AND_HEIGHT: 'width-and-height',
  HEIGHT: 'height',
  TRUNCATE: 'truncate',
};

/**
 * `INTRINSIC_%` is the line height the font metrics decide, which the Plugin API
 * states as `{ unit: 'AUTO' }` and therefore without a value; a percentage of it
 * other than 100 has nowhere to go and becomes `typography-detail` evidence.
 */
const LINE_HEIGHT_UNITS: Readonly<Record<string, TextMeasure['unit']>> = {
  PIXELS: 'pixels',
  'FONT_SIZE_%': 'percent',
  'INTRINSIC_%': 'auto',
};

/**
 * Public types that can carry auto layout, so a `layout` of `absent` on any other
 * node is a proved absence rather than an omission.
 */
const LAYOUT_CONTAINERS: ReadonlySet<string> = new Set([
  'FRAME',
  'COMPONENT',
  'COMPONENT_SET',
  'INSTANCE',
  'WIDGET',
  'SLOT', // Plugin SlotNode extends DefaultFrameMixin; captured REST confirms it.
]);

/**
 * The two public types that are not layers on a canvas. They have no size, no
 * transform and no paint of their own, so every geometric field of `InspectInput`
 * is `absent` for them instead of unavailable.
 */
const NON_GEOMETRIC_TYPES: ReadonlySet<string> = new Set(['DOCUMENT', 'PAGE']);

/**
 * Public types a source format states clipping for, so `clipsContent` of any
 * other node is a proved absence rather than an omission. The pinned REST
 * surface makes `clipsContent` a required member of the frame traits —
 * `FRAME`, `TRANSFORM_GROUP`, `COMPONENT`, `COMPONENT_SET`,
 * `INSTANCE` — and the `.fig` format states it for those plus `SECTION`,
 * `WIDGET` and `CONNECTOR`, which REST does not describe: silence there is a
 * response that could not say, which is why it is `not-in-source-format` and
 * never `absent`. Groups share the REST frame trait but cannot clip, as
 * confirmed by the Plugin API and captured Inspect CSS.
 */
const CLIPPING_TYPES: ReadonlySet<string> = new Set([
  'FRAME',
  'TRANSFORM_GROUP',
  'COMPONENT',
  'COMPONENT_SET',
  'INSTANCE',
  'SECTION',
  'WIDGET',
  'CONNECTOR',
  'SLOT', // DefaultFrameMixin includes clipsContent; both captures state false.
]);

/**
 * Public types that carry characters. `TEXT` is not the only one: this surface
 * makes `characters` a required member of `TypePropertiesTrait` (`TEXT`),
 * `TextPathPropertiesTrait` (`TEXT_PATH`) and `HasTextSublayerTrait`
 * (`TABLE_CELL`, `STICKY`, `SHAPE_WITH_TEXT`, `CONNECTOR`). Gating on `TEXT`
 * alone would drop the whole content of a sticky and report `absent` — the §3.2
 * claim that the type provably has no text. The local adapter carries the same
 * set.
 */
const TEXT_BEARING_TYPES: ReadonlySet<string> = new Set([
  'TEXT',
  'TEXT_PATH',
  'TABLE_CELL',
  'STICKY',
  'SHAPE_WITH_TEXT',
  'CONNECTOR',
]);

/**
 * Public types that carry a type style of their own. The same surface makes
 * `style` required on `TypePropertiesTrait` and `TextPathPropertiesTrait` and on
 * neither of the text-sublayer types, whose typography belongs to the sublayer.
 */
const TYPOGRAPHY_TYPES: ReadonlySet<string> = new Set(['TEXT', 'TEXT_PATH']);

/**
 * A key of the REST `boundVariables` object → the typed `InspectInput` field it
 * applies to. A key the table does not list — `characters`, a component property,
 * a text range fill — is not an `InspectInput` binding and becomes
 * `variable-binding` evidence rather than a reference to a field it cannot name.
 */
interface BoundVariableTarget {
  readonly field: InspectInputField;
  readonly target: string;
  readonly childTargets?: Readonly<Record<string, string>>;
}

const BOUND_VARIABLE_FIELDS: Readonly<Record<string, BoundVariableTarget>> = {
  size: { field: 'size', target: 'size', childTargets: { x: 'width', y: 'height' } },
  minWidth: { field: 'size', target: 'minWidth' },
  maxWidth: { field: 'size', target: 'maxWidth' },
  minHeight: { field: 'size', target: 'minHeight' },
  maxHeight: { field: 'size', target: 'maxHeight' },
  individualStrokeWeights: {
    field: 'strokes',
    target: 'weight',
    childTargets: {
      top: 'weight.top',
      right: 'weight.right',
      bottom: 'weight.bottom',
      left: 'weight.left',
      BORDER_TOP_WEIGHT: 'weight.top',
      BORDER_RIGHT_WEIGHT: 'weight.right',
      BORDER_BOTTOM_WEIGHT: 'weight.bottom',
      BORDER_LEFT_WEIGHT: 'weight.left',
    },
  },
  strokes: { field: 'strokes', target: 'paint' },
  itemSpacing: { field: 'layout', target: 'itemSpacing' },
  counterAxisSpacing: { field: 'layout', target: 'counterAxisSpacing' },
  paddingLeft: { field: 'layout', target: 'paddingLeft' },
  paddingRight: { field: 'layout', target: 'paddingRight' },
  paddingTop: { field: 'layout', target: 'paddingTop' },
  paddingBottom: { field: 'layout', target: 'paddingBottom' },
  visible: { field: 'visible', target: 'visible' },
  opacity: { field: 'opacity', target: 'opacity' },
  topLeftRadius: { field: 'cornerRadii', target: 'topLeft' },
  topRightRadius: { field: 'cornerRadii', target: 'topRight' },
  bottomLeftRadius: { field: 'cornerRadii', target: 'bottomLeft' },
  bottomRightRadius: { field: 'cornerRadii', target: 'bottomRight' },
  rectangleCornerRadii: {
    field: 'cornerRadii',
    target: 'uniform',
    childTargets: {
      RECTANGLE_TOP_LEFT_CORNER_RADIUS: 'topLeft',
      RECTANGLE_TOP_RIGHT_CORNER_RADIUS: 'topRight',
      RECTANGLE_BOTTOM_RIGHT_CORNER_RADIUS: 'bottomRight',
      RECTANGLE_BOTTOM_LEFT_CORNER_RADIUS: 'bottomLeft',
      topLeft: 'topLeft',
      topRight: 'topRight',
      bottomRight: 'bottomRight',
      bottomLeft: 'bottomLeft',
    },
  },
  fills: { field: 'fills', target: 'paint' },
  effects: { field: 'effects', target: 'effect' },
  fontFamily: { field: 'typography', target: 'fontFamily' },
  fontSize: { field: 'typography', target: 'fontSize' },
  fontStyle: { field: 'typography', target: 'fontStyle' },
  fontWeight: { field: 'typography', target: 'fontWeight' },
  letterSpacing: { field: 'typography', target: 'letterSpacing' },
  lineHeight: { field: 'typography', target: 'lineHeight' },
  paragraphSpacing: { field: 'typography', target: 'paragraphSpacing' },
  paragraphIndent: { field: 'typography', target: 'paragraphIndent' },
};

/** Grid layout beyond `LayoutMode`, which `LayoutInput` cannot carry. */
const GRID_FIELDS: readonly string[] = [
  'gridChildHorizontalAlign',
  'gridChildVerticalAlign',
  'gridColumnAnchorIndex',
  'gridColumnCount',
  'gridColumnGap',
  'gridColumnSpan',
  'gridColumnsSizing',
  'gridRowAnchorIndex',
  'gridRowCount',
  'gridRowGap',
  'gridRowSpan',
  'gridRowsSizing',
];

/** Typography of the `style` object that `TypographyInput` cannot carry. */
const TYPOGRAPHY_DETAIL_FIELDS: readonly string[] = [
  'italic',
  'hyperlink',
  'lineHeightPercent',
  'listSpacing',
  'opentypeFlags',
  'paragraphIndent',
  'paragraphSpacing',
  'semanticItalic',
  'semanticWeight',
];

// --- structure -------------------------------------------------------------

interface WalkedNode {
  readonly raw: JsonObject;
  readonly id: string;
  readonly parentId: string | null;
  /**
   * The layout mode of the parent, which is what decides whether the node states
   * anything about growing or aligning inside a stack. The root has no parent
   * and therefore no mode.
   */
  readonly parentMode: LayoutMode;
  /** World-space bounding dimensions are usable only through unrotated ancestors. */
  readonly unrotatedAncestors: boolean;
  readonly childIndex: number;
  /** The normalized public type, from the versioned registry. */
  readonly type: string;
  readonly name: string | null;
  readonly breadcrumb: readonly string[];
}

function rawTypeOf(raw: JsonObject): string {
  const type = readString(raw, 'type');
  if (type === null || type === '') parseError('contains a node without a type');
  return type;
}

function isLayer(raw: JsonObject): boolean {
  return resolveNodeType(rawTypeOf(raw)).classification === 'scene';
}

/**
 * Document order over the layers only, `childIndex` from the position in
 * `children`. A record that is not a scene node is skipped together with its
 * subtree and does not consume an index, so `childIndex` means the same thing
 * here and in a `.fig` document that stores variables between two pages.
 */
function walkLayers(document: JsonObject): readonly WalkedNode[] {
  const ordered: WalkedNode[] = [];
  const seen = new Set<string>();

  const visit = (
    raw: JsonObject,
    parentId: string | null,
    parentMode: LayoutMode,
    childIndex: number,
    ancestry: readonly string[],
    unrotatedAncestors: boolean,
  ): void => {
    const id = readString(raw, 'id');
    if (id === null || id === '') parseError('contains a node without an id');
    if (seen.has(id)) {
      parseError(`states the node id ${quoteSingleLine(id)} twice`);
    }
    seen.add(id);

    const name = readString(raw, 'name');
    // A layer without a name contributes an empty segment; whether the name is
    // absent or empty stays visible in `name` of that node itself.
    const breadcrumb = [...ancestry, name ?? ''];
    ordered.push({
      raw,
      id,
      parentId,
      parentMode,
      unrotatedAncestors,
      childIndex,
      type: publicNodeType(rawTypeOf(raw)),
      name,
      breadcrumb,
    });

    const children = readObjects(raw, 'children').filter(isLayer);
    const mode = layoutModeOf(raw);
    const transform = transformOf(field(raw, 'relativeTransform'));
    const unrotated = (readNumber(raw, 'rotation') ?? 0) === 0 &&
      (transform === null || transform.m01 === 0 && transform.m10 === 0 &&
        Math.abs(transform.m00) === 1 && Math.abs(transform.m11) === 1);
    for (const [index, child] of children.entries()) {
      visit(child, id, mode, index, breadcrumb, unrotatedAncestors && unrotated);
    }
  };

  if (!isLayer(document)) {
    parseError('has a document root that is not a layer');
  }
  visit(document, null, 'none', 0, [], true);
  return ordered;
}

// --- the component maps ----------------------------------------------------

/**
 * One entry of the `components` or `componentSets` map. Both are keyed by node
 * id and are the only place a REST response states a stable component key, which
 * is what makes them the way an instance-swap reference becomes a developer
 * value instead of the node id it is stored as.
 */
interface DefinitionRecord {
  readonly key: string | null;
  readonly name: string | null;
}

function definitionRecords(
  body: JsonObject,
  mapKey: string,
): ReadonlyMap<string, DefinitionRecord> {
  const records = new Map<string, DefinitionRecord>();
  const map = readObject(body, mapKey);
  if (map === null) return records;
  for (const [nodeId, entry] of Object.entries(map)) {
    if (!isJsonObject(entry)) {
      parseError(
        `field ${quoteSingleLine(mapKey)} has a non-object entry for ${quoteSingleLine(nodeId)}`,
      );
    }
    records.set(nodeId, {
      key: readString(entry, 'key'),
      name: readString(entry, 'name'),
    });
  }
  return records;
}

interface RemoteContext {
  readonly components: ReadonlyMap<string, DefinitionRecord>;
  readonly componentSets: ReadonlyMap<string, DefinitionRecord>;
  /**
   * Every document node's name by its id. Slot content is a node *below* the
   * instance that names it, so a single top-down pass has not seen it yet when
   * the property is read — the same reason the local adapter resolves through
   * its prebuilt snapshot index.
   */
  readonly nodeNames: ReadonlyMap<string, string>;
}

/**
 * Spec-v2 §3.2: only a definition node has one, and it comes from the map that
 * matches its kind. A component the response does not describe still has a key in
 * Figma, so the state is `unavailable` — `absent` would claim it has none. The key
 * of the component an `INSTANCE` points at is provenance, so every other node
 * states `absent`.
 */
function definitionKeyOf(
  context: RemoteContext,
  node: WalkedNode,
): AvailableValue<string> {
  const records =
    node.type === 'COMPONENT'
      ? context.components
      : node.type === 'COMPONENT_SET'
        ? context.componentSets
        : null;
  if (records === null) return ABSENT;
  const key = records.get(node.id)?.key ?? null;
  return key === null || key === '' ? NOT_IN_SOURCE_FORMAT : availableValue(key);
}

// --- component properties --------------------------------------------------

interface PropertyValue {
  readonly value: AvailableValue<string | boolean>;
  readonly valueKey: AvailableValue<string>;
  readonly targetFingerprint?: string;
}

/** Spec-v2 §3.2: only an instance-swap property has a `valueKey`. */
const NO_VALUE_KEY: AvailableValue<string> = ABSENT;

/**
 * The component a swap points at. REST states it as a node id, which is not a
 * developer value, so it is resolved through the two maps: `valueKey` is the
 * stable component key and `value` the developer-facing name. A reference the
 * response does not describe stays `unavailable`; the id is never substituted.
 */
function resolveSwapTarget(
  context: RemoteContext,
  nodeId: string | null,
): PropertyValue {
  const record =
    nodeId === null
      ? undefined
      : (context.components.get(nodeId) ?? context.componentSets.get(nodeId));
  if (record === undefined) {
    // The name is not in the response, but the target node id still tells two
    // targets apart within one file lineage. Only its digest is kept, as
    // comparison-only identity (componentComparisonIdentity); never rendered.
    return {
      value: NOT_IN_SOURCE_FORMAT,
      valueKey: NOT_IN_SOURCE_FORMAT,
      ...(nodeId === null ? {} : { targetFingerprint: evidenceFingerprint({ swapTarget: nodeId }) }),
    };
  }
  return {
    value:
      record.name === null || record.name === ''
        ? NOT_IN_SOURCE_FORMAT
        : availableValue(record.name),
    valueKey:
      record.key === null || record.key === ''
        ? NOT_IN_SOURCE_FORMAT
        : availableValue(record.key),
  };
}

function propertyValue(
  context: RemoteContext,
  type: NormalizedComponentPropertyType,
  raw: JsonValue | undefined,
): PropertyValue {
  switch (type) {
    case 'variant':
    case 'text': {
      if (raw !== undefined && raw !== null && typeof raw !== 'string') {
        parseError(`component property value is not a string`);
      }
      return {
        value: typeof raw === 'string' ? availableValue(raw) : NOT_IN_SOURCE_FORMAT,
        valueKey: NO_VALUE_KEY,
      };
    }
    case 'boolean': {
      if (raw !== undefined && raw !== null && typeof raw !== 'boolean') {
        parseError(`component property value is not a boolean`);
      }
      return {
        value: typeof raw === 'boolean' ? availableValue(raw) : NOT_IN_SOURCE_FORMAT,
        valueKey: NO_VALUE_KEY,
      };
    }
    case 'instance-swap': {
      if (raw !== undefined && raw !== null && typeof raw !== 'string') {
        parseError(`instance-swap property value is not a node id string`);
      }
      return resolveSwapTarget(context, typeof raw === 'string' ? raw : null);
    }
    case 'slot': {
      return resolveSlotContent(context, raw);
    }
  }
}

/**
 * The two integer spellings of the empty-slot sentinel: the file format stores
 * both guid halves as `2^32 - 1`, and the live REST response spells the same
 * bit pattern as signed `-1` (observed 2026-08-14). Either way it is a
 * sentinel, not a node.
 */
function isEmptySlotHalf(value: number): boolean {
  return value === -1 || value === 0xffffffff;
}

/**
 * Slot content as the live API states it: `{ guid: { sessionID, localID } }` —
 * fixture evidence, because the pinned REST spec does not describe `SLOT`
 * values yet. The sentinel is a proved absence of content rather than a
 * reference that failed to resolve. Real content is a document node below the
 * instance, so its developer value is that node's name, resolved through the
 * prebuilt index; the raw id is never substituted (spec-v2 §3.2). A response
 * that states no value at all leaves the content undeterminable from this
 * source — claiming an empty slot there would be a guessed default, which the
 * tri-state of §3.2 forbids.
 */
function resolveSlotContent(
  context: RemoteContext,
  raw: JsonValue | undefined,
): PropertyValue {
  if (raw === undefined || raw === null) {
    return { value: NOT_IN_SOURCE_FORMAT, valueKey: NO_VALUE_KEY };
  }
  if (!isJsonObject(raw)) {
    parseError('states slot content as something other than a reference object');
  }
  const guid = readObject(raw, 'guid');
  if (guid === null) {
    parseError('states slot content without a "guid" object');
  }
  const sessionId = field(guid, 'sessionID');
  const localId = field(guid, 'localID');
  if (
    typeof sessionId !== 'number' ||
    !Number.isInteger(sessionId) ||
    typeof localId !== 'number' ||
    !Number.isInteger(localId)
  ) {
    parseError('states a slot content guid that is not a pair of integers');
  }
  if (isEmptySlotHalf(sessionId) && isEmptySlotHalf(localId)) {
    return { value: ABSENT, valueKey: NO_VALUE_KEY };
  }
  const name = context.nodeNames.get(`${sessionId}:${localId}`) ?? null;
  return {
    value: name === null ? NOT_IN_SOURCE_FORMAT : availableValue(name),
    valueKey: NO_VALUE_KEY,
  };
}

function unresolvedVariable(
  type: NormalizedComponentPropertyType,
): PropertyValue {
  const unresolved = unavailableValue('unresolved-variable');
  return {
    value: unresolved,
    valueKey: type === 'instance-swap' ? unresolved : NO_VALUE_KEY,
  };
}

function propertyTypeOf(sourceKey: string, raw: JsonObject): NormalizedComponentPropertyType {
  const type = readEnum(raw, 'type', PROPERTY_TYPES);
  if (type === null) {
    unsupported(`component property ${quoteSingleLine(sourceKey)} states no type`);
  }
  return type;
}

/**
 * Spec-v2 §3.2: `displayName` is what the UI shows and `sourceKey` keeps the full
 * Figma property key. REST states that key as the map key, so nothing is composed
 * here — only the generated suffix of a non-variant property is removed.
 */
function displayNameOf(
  sourceKey: string,
  type: NormalizedComponentPropertyType,
): string {
  if (type === 'variant') return sourceKey;
  const stripped = sourceKey.replace(GENERATED_SUFFIX, '');
  return stripped === '' ? sourceKey : stripped;
}

function propertyEntry(
  context: RemoteContext,
  sourceKey: string,
  raw: JsonValue,
  valueField: 'defaultValue' | 'value',
): NormalizedComponentPropertyInput {
  if (!isJsonObject(raw)) {
    parseError(
      `states the component property ${quoteSingleLine(sourceKey)} as something other than an object`,
    );
  }
  const type = propertyTypeOf(sourceKey, raw);
  // Spec-v2 §2.4: a value bound to a variable is not resolved to something
  // plausible, so the binding makes the value unavailable rather than the
  // default that sits next to it.
  const bound = readObject(raw, 'boundVariables');
  const value =
    bound !== null && field(bound, 'value') !== undefined
      ? unresolvedVariable(type)
      : propertyValue(context, type, field(raw, valueField));

  return {
    sourceKey,
    displayName: displayNameOf(sourceKey, type),
    type,
    value: value.value,
    valueKey: value.valueKey,
    ...(value.targetFingerprint === undefined ? {} : { targetFingerprint: value.targetFingerprint }),
  };
}

/**
 * The component properties of one layer, or the tri-state that says why there are
 * none. REST represents definitions and assignments as maps without explicit
 * order metadata, so member insertion order is deliberately ignored and the
 * model's stable name/type/source-key fallback assigns `order`.
 *
 * A variant `COMPONENT` inside a set states its values only in its `name`, which
 * §3.2 forbids parsing, so it ends up `unavailable('not-in-source-format')`
 * unless the response gives it definitions of its own.
 */
function componentPropertiesOf(
  context: RemoteContext,
  node: WalkedNode,
): AvailableValue<readonly NormalizedComponentProperty[]> {
  const definitions =
    node.type === 'COMPONENT' || node.type === 'COMPONENT_SET'
      ? readObject(node.raw, 'componentPropertyDefinitions')
      : null;
  if (definitions !== null) {
    return availableValue(
      canonicalComponentProperties(
        Object.entries(definitions).map(([sourceKey, raw]) =>
          propertyEntry(context, sourceKey, raw, 'defaultValue'),
        ),
      ),
    );
  }

  const assigned =
    node.type === 'INSTANCE' ? readObject(node.raw, 'componentProperties') : null;
  if (assigned !== null) {
    return availableValue(
      canonicalComponentProperties(
        Object.entries(assigned).map(([sourceKey, raw]) =>
          propertyEntry(context, sourceKey, raw, 'value'),
        ),
      ),
    );
  }

  // Applicable to the node, but this response proves nothing about it.
  if (
    node.type === 'COMPONENT' ||
    node.type === 'COMPONENT_SET' ||
    node.type === 'INSTANCE'
  ) {
    return NOT_IN_SOURCE_FORMAT;
  }
  return ABSENT;
}

// --- text ------------------------------------------------------------------

/**
 * The characters of a text layer. Mixed styles live in `styleOverrideTable` next
 * to them and are not collapsed into one invented value: the characters are the
 * whole string either way, and what differs between segments is typography, which
 * `InspectInput` states separately.
 */
function textOf(node: WalkedNode): AvailableValue<string> {
  if (!TEXT_BEARING_TYPES.has(node.type)) return ABSENT;
  const characters = readString(node.raw, 'characters');
  return characters === null ? NOT_IN_SOURCE_FORMAT : availableValue(characters);
}

// --- typed geometry, paints and typography ---------------------------------

function vectorOf(raw: JsonObject | null): Vector | null {
  if (raw === null) return null;
  const x = readNumber(raw, 'x');
  const y = readNumber(raw, 'y');
  if (x === null || y === null) parseError('has an incomplete vector');
  return { x, y };
}

function aspectRatioOf(raw: JsonObject): AvailableValue<Vector> {
  const ratio = vectorOf(readObject(raw, 'targetAspectRatio'));
  if (ratio === null) return ABSENT;
  if (ratio.x <= 0 || ratio.y <= 0) {
    parseError('target aspect ratio must contain two positive finite dimensions');
  }
  return availableValue(ratio);
}

function rectOf(raw: JsonObject | null): Rect | null {
  if (raw === null) return null;
  const x = readNumber(raw, 'x');
  const y = readNumber(raw, 'y');
  const width = readNumber(raw, 'width');
  const height = readNumber(raw, 'height');
  if (x === null || y === null || width === null || height === null) {
    parseError('has an incomplete rectangle');
  }
  return { x, y, width, height };
}

/**
 * REST states a transform as the top two rows of a 3×3 matrix. The public shape
 * names the six members instead of nesting arrays, so the two formats cannot
 * disagree about which member is which.
 */
function transformOf(raw: JsonValue | undefined): Transform2D | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || raw.length !== 2) {
    parseError('field "relativeTransform" is not a 2-by-3 numeric matrix');
  }
  const members: number[] = [];
  for (const row of raw) {
    if (!Array.isArray(row) || row.length !== 3) {
      parseError('field "relativeTransform" is not a 2-by-3 numeric matrix');
    }
    for (const value of row) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        parseError('field "relativeTransform" is not a 2-by-3 numeric matrix');
      }
      members.push(value);
    }
  }
  const [m00, m01, m02, m10, m11, m12] = members as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  return { m00, m01, m02, m10, m11, m12 };
}

function colorOf(raw: JsonObject | null): Rgba | null {
  if (raw === null) return null;
  const r = readNumber(raw, 'r');
  const g = readNumber(raw, 'g');
  const b = readNumber(raw, 'b');
  if (r === null || g === null || b === null) parseError('has an incomplete color');
  return { r, g, b, a: readNumber(raw, 'a') ?? 1 };
}

function gradientStopsOf(paint: JsonObject): readonly ColorStop[] | null {
  const stops = readArray(paint, 'gradientStops');
  if (stops === null) return null;
  const converted: ColorStop[] = [];
  for (const [index, stop] of stops.entries()) {
    if (!isJsonObject(stop)) {
      parseError(`field "gradientStops" has a non-object item at index ${index}`);
    }
    const color = colorOf(readObject(stop, 'color'));
    const position = readNumber(stop, 'position');
    if (color === null || position === null) {
      parseError(`field "gradientStops" has an incomplete item at index ${index}`);
    }
    converted.push({ position, color });
  }
  return converted;
}

function paintOf(
  raw: JsonObject,
  evidence: ProjectionEvidenceInput[],
): PaintInput {
  const kind = readEnum(raw, 'type', PAINT_KINDS);
  if (kind === null) unsupported('a paint states no type');
  const isGradient = kind.startsWith('gradient-');

  const paint: PaintInput = {
    kind,
    visible: readBoolean(raw, 'visible') ?? true,
    opacity: readNumber(raw, 'opacity') ?? 1,
    blendMode: readEnum(raw, 'blendMode', BLEND_MODES) ?? 'normal',
    color: kind === 'solid' ? colorOf(readObject(raw, 'color')) : null,
    gradientStops: isGradient ? gradientStopsOf(raw) : null,
    // REST states the geometry of a gradient as three handle positions rather
    // than as a matrix. Deriving one from the other is projection work this
    // build does not do, so the handles become evidence and the typed member
    // stays `null` — a non-statement, not a claim of an identity transform.
    gradientTransform: null,
    imageRef: kind === 'image' ? readString(raw, 'imageRef') : null,
    scaleMode: readEnum(raw, 'scaleMode', IMAGE_SCALE_MODES),
  };

  if (isGradient) {
    const handles = readObjects(raw, 'gradientHandlePositions').map(vectorOf);
    evidence.push({ feature: 'gradient-paint', input: { kind, handles } });
    return { ...paint, gradientHandles: handles.filter((handle): handle is Vector => handle !== null) };
  }
  if (kind === 'image') {
    // `PaintInput` keeps the reference and the scale mode; the crop transform,
    // the rotation, the tiling factor and the adjustment filters have nowhere
    // to go.
    const rotation = readNumber(raw, 'rotation') ?? 0;
    const scale = readNumber(raw, 'scalingFactor');
    const filters = readObject(raw, 'filters');
    const cropTransform = field(raw, 'imageTransform');
    const gifRef = readString(raw, 'gifRef');
    if (
      rotation !== 0 ||
      scale !== null ||
      filters !== null ||
      cropTransform !== undefined ||
      gifRef !== null
    ) {
      evidence.push({
        feature: 'image-paint',
        input: { rotation, scale, filters, cropTransform, gifRef },
      });
    }
  }
  if (kind === 'pattern' || kind === 'video') {
    // These fields are not representable by PaintInput, but they decide what
    // the user sees. They remain private to the same-format evidence digest.
    evidence.push({
      feature: kind === 'pattern' ? 'pattern-paint' : 'video-paint',
      input:
        kind === 'pattern'
          ? {
              kind,
              sourceNodeId: readString(raw, 'sourceNodeId'),
              tileType: evidenceName(raw, 'tileType'),
              scalingFactor: readNumber(raw, 'scalingFactor'),
              spacing: vectorOf(readObject(raw, 'spacing')),
              horizontalAlignment: evidenceName(raw, 'horizontalAlignment'),
              verticalAlignment: evidenceName(raw, 'verticalAlignment'),
            }
          : {
              kind,
              videoRef:
                readString(raw, 'videoRef') ??
                readString(raw, 'videoHash') ??
                readString(raw, 'imageRef'),
              scaleMode: evidenceName(raw, 'scaleMode'),
              scalingFactor: readNumber(raw, 'scalingFactor'),
              rotation: readNumber(raw, 'rotation') ?? 0,
              transform:
                field(raw, 'videoTransform') ?? field(raw, 'imageTransform') ?? null,
              filters: readObject(raw, 'filters'),
            },
    });
  }

  return paint;
}

function paintsOf(
  raw: JsonObject,
  key: string,
  evidence: ProjectionEvidenceInput[],
): readonly PaintInput[] {
  const seen = new Map<string, number>();
  return readObjects(raw, key).map((paint) => {
    // canonicalProjectionEvidence sorts the digests of one feature, so the
    // paint list and the place of each paint must be in its own input: else
    // a swap of the settings of two images gives the same fingerprint. The
    // place counts only paints of the same type, so a paint of another type
    // added in front is not a change of this one.
    const type = String(field(paint, 'type'));
    const index = seen.get(type) ?? 0;
    seen.set(type, index + 1);
    const own: ProjectionEvidenceInput[] = [];
    const result = paintOf(paint, own);
    for (const entry of own) evidence.push({ feature: entry.feature, input: { paints: key, index, input: entry.input } });
    return result;
  });
}

function effectsOf(
  raw: JsonObject,
  evidence: ProjectionEvidenceInput[],
): readonly EffectInput[] {
  const effects: EffectInput[] = [];
  // Noise, texture and glass have no CSS and carry parameters `EffectInput`
  // has no room for; Figma draws the visible effects in list order. So one
  // record holds every field of each visible one, in order (their place among
  // the visible layer blurs: inspect/diff.ts effectOrderChanged).
  // Rule 1(a): a hidden effect draws
  // nothing, so it is not in the record; showing it again changes the record.
  const unprojected: unknown[] = [];
  for (const entry of readObjects(raw, 'effects')) {
    const kind = readEnum(entry, 'type', EFFECT_KINDS);
    if (kind === null) unsupported('an effect states no type');
    const visible = readBoolean(entry, 'visible') ?? true;
    const progressive = readString(entry, 'blurType') === 'PROGRESSIVE';
    effects.push({
      kind,
      visible,
      radius: readNumber(entry, 'radius'),
      // REST leaves out a shadow spread of 0 (the Plugin API states it): the default is stated here, so every
      // comparison of a shadow sees one value.
      spread: readNumber(entry, 'spread') ?? (kind === 'drop-shadow' || kind === 'inner-shadow' ? 0 : null),
      offset: vectorOf(readObject(entry, 'offset')),
      color: colorOf(readObject(entry, 'color')),
      blendMode: readEnum(entry, 'blendMode', BLEND_MODES),
      // The flag is compared per matched shadow (inspect/diff.ts shadowFlagChange).
      ...(kind === 'drop-shadow' && readBoolean(entry, 'showShadowBehindNode') === true ? { showBehind: true } : {}),
      ...(progressive ? { progressive: {
        startRadius: readNumber(entry, 'startRadius'),
        startOffset: vectorOf(readObject(entry, 'startOffset')),
        endOffset: vectorOf(readObject(entry, 'endOffset')),
      } } : {}),
    });
    if (kind === 'noise' || kind === 'texture' || kind === 'glass') {
      const item = { kind, parameters: Object.fromEntries(Object.entries(entry).filter(([key]) => key !== 'type')) };
      if (visible) unprojected.push(item);
    }
  }
  // The place among the visible layer blurs is compared in the diff (projection effectOrder).
  if (unprojected.length > 0) evidence.push({ feature: 'effects', input: { unprojected } });
  return effects;
}

function lineHeightOf(style: JsonObject): TextMeasure {
  const unit = readEnum(style, 'lineHeightUnit', LINE_HEIGHT_UNITS);
  if (unit === null || unit === 'auto') return { unit: 'auto', value: null };
  if (unit === 'pixels') {
    return { unit: 'pixels', value: readNumber(style, 'lineHeightPx') };
  }
  return { unit: 'percent', value: readNumber(style, 'lineHeightPercentFontSize') };
}

/**
 * Text whose segments differ. REST keeps one style per node plus a table of
 * overrides addressed per character, so a non-empty table is the proof that
 * styles are mixed — and spec-v2 §4.2 forbids collapsing them into one invented
 * value, so the flag is stated and the node's own style stays as it is.
 */
function hasMixedTextStyles(raw: JsonObject): boolean {
  const table = readObject(raw, 'styleOverrideTable');
  return table !== null && Object.keys(table).length > 0;
}

function hasMixedTypography(raw: JsonObject): boolean {
  return Object.values(readObject(raw, 'styleOverrideTable') ?? {}).some((override) =>
    !isJsonObject(override) || Object.keys(override).some((key) => key !== 'fills'));
}

function hasMixedTextFills(raw: JsonObject): boolean {
  return Object.values(readObject(raw, 'styleOverrideTable') ?? {})
    .some((override) => isJsonObject(override) && 'fills' in override);
}

function fontFeaturesOf(style: JsonObject): NonNullable<TypographyInput['fontFeatures']> {
  const flags = readObject(style, 'opentypeFlags');
  if (flags === null) return NOT_IN_SOURCE_FORMAT;
  const features = new Map<string, boolean>();
  for (const [key, setting] of Object.entries(flags)) {
    if (!/^[a-zA-Z0-9]{4}$/u.test(key) || (setting !== 0 && setting !== 1)) return unavailableValue('unsupported-projection');
    const tag = key.toLowerCase();
    const enabled = setting === 1;
    if (features.has(tag) && features.get(tag) !== enabled) return unavailableValue('unsupported-projection');
    features.set(tag, enabled);
  }
  // REST documents that some flags are omitted. The captured Plugin map
  // states both disabled ligatures where REST states only LIGA=0, so one
  // member of this pair cannot establish the complete CSS declaration.
  // Keep the original flags in typography-detail evidence; never invent its
  // missing partner or apply Plugin defaults to a partial REST table.
  if (features.has('liga') !== features.has('clig')) return NOT_IN_SOURCE_FORMAT;
  return availableValue([...features].sort(([left], [right]) => compareCodePoints(left, right))
    .map(([tag, enabled]) => ({ tag, enabled })));
}

function weightTokenBound(raw: JsonObject): boolean {
  // A text node states its weight binding on the node or inside its style
  // (boundVariablesOf reads both); either one makes the stored number unproven.
  const style = readObject(raw, 'style');
  return [readObject(raw, 'boundVariables'), style === null ? null : readObject(style, 'boundVariables')]
    .some((bound) => bound?.['fontWeight'] !== undefined && bound['fontWeight'] !== null);
}

function typographyOf(raw: JsonObject): AvailableValue<TypographyInput> {
  const style = readObject(raw, 'style');
  if (style === null) return NOT_IN_SOURCE_FORMAT;

  const fontFamily = readString(style, 'fontFamily');
  const fontStyle = readString(style, 'fontStyle');
  const fontSize = readNumber(style, 'fontSize');
  if (fontFamily === null || fontStyle === null || fontSize === null) {
    return NOT_IN_SOURCE_FORMAT;
  }

  const letterSpacing = readNumber(style, 'letterSpacing');
  return availableValue({
    fontFamily,
    fontStyle,
    fontSize,
    // Unlike the file format, REST states the numeric weight of the font file.
    // Under a weight token that stored number can be stale: one revision
    // answered 400 over REST while the Plugin resolved the same binding to 500
    // (2026-11-10). The binding stays; the unresolved number is not asserted.
    fontWeight: weightTokenBound(raw) ? null : readNumber(style, 'fontWeight'),
    lineHeight: lineHeightOf(style),
    letterSpacing:
      letterSpacing === null
        ? { unit: 'auto', value: null }
        : { unit: 'pixels', value: letterSpacing },
    textCase: readEnum(style, 'textCase', TEXT_CASES) ?? 'original',
    textDecoration: readEnum(style, 'textDecoration', TEXT_DECORATIONS) ?? 'none',
    alignHorizontal:
      readEnum(style, 'textAlignHorizontal', TEXT_ALIGNS_HORIZONTAL) ?? 'left',
    alignVertical:
      readEnum(style, 'textAlignVertical', TEXT_ALIGNS_VERTICAL) ?? 'top',
    autoResize: readEnum(style, 'textAutoResize', TEXT_AUTO_RESIZES) ?? 'none',
    ...(stated(style, ['opentypeFlags']) ? { fontFeatures: fontFeaturesOf(style) } : {}),
    mixed: hasMixedTypography(raw),
  });
}

// --- layout, sizing, strokes and bound variables ---------------------------

function layoutModeOf(raw: JsonObject): LayoutMode {
  return readEnum(raw, 'layoutMode', LAYOUT_MODES) ?? 'none';
}

function layoutOf(raw: JsonObject, mode: LayoutMode): LayoutInput {
  const wrap = readEnum(raw, 'layoutWrap', LAYOUT_WRAPS) ?? 'no-wrap';
  const content = field(raw, 'counterAxisAlignContent');
  return {
    mode,
    wrap,
    itemSpacing: readNumber(raw, 'itemSpacing') ?? 0,
    counterAxisSpacing: readNumber(raw, 'counterAxisSpacing'),
    padding: {
      top: readNumber(raw, 'paddingTop') ?? 0,
      right: readNumber(raw, 'paddingRight') ?? 0,
      bottom: readNumber(raw, 'paddingBottom') ?? 0,
      left: readNumber(raw, 'paddingLeft') ?? 0,
    },
    primaryAxisAlign: readEnum(raw, 'primaryAxisAlignItems', PRIMARY_ALIGNS) ?? 'min',
    counterAxisAlign: readEnum(raw, 'counterAxisAlignItems', COUNTER_ALIGNS) ?? 'min',
    // REST documents AUTO as the default; explicit null is not that default.
    ...(wrap === 'wrap' || content !== undefined ? { counterAxisAlignContent:
      content === undefined || content === 'AUTO' ? availableValue('auto' as const)
        : content === 'SPACE_BETWEEN' ? availableValue('space-between' as const)
        : unavailableValue('unsupported-projection') } : {}),
  };
}

/**
 * What the node states about its own size. REST resolves `fill` itself, so the
 * newer `layoutSizing*` fields are read first and the older per-axis modes only
 * fill a gap they leave — those name the primary and counter axis of the node's
 * own layout, which is what maps them onto width and height.
 */
function sizingOf(
  raw: JsonObject,
  type: string,
  mode: LayoutMode,
  parentMode: LayoutMode,
): SizingInput {
  const primary = readEnum(raw, 'primaryAxisSizingMode', AXIS_SIZING_MODES);
  const counter = readEnum(raw, 'counterAxisSizingMode', AXIS_SIZING_MODES);

  // `layoutSizing*` is documented as stated "on this auto-layout frame or frame
  // child", and the legacy pair names the axes of the node's *own* layout, so a
  // text layer that is neither hits neither. `style.textAutoResize` is where this
  // format says on which axes such a layer hugs — the same evidence the local
  // adapter reads from the node itself — and defaulting to `fixed` without it
  // would report an auto-height text layer as fixed and disagree with the `.fig`
  // adapter about the same document.
  let autoHorizontal: SizingMode | null = null;
  let autoVertical: SizingMode | null = null;
  if (type === 'TEXT' || type === 'TEXT_PATH') {
    const style = readObject(raw, 'style');
    const autoResize =
      style === null ? null : readEnum(style, 'textAutoResize', TEXT_AUTO_RESIZES);
    if (autoResize !== null) {
      autoHorizontal = autoResize === 'width-and-height' ? 'hug' : 'fixed';
      autoVertical =
        autoResize === 'width-and-height' || autoResize === 'height' ? 'hug' : 'fixed';
    }
  }

  let legacyHorizontal: SizingMode | null = null;
  let legacyVertical: SizingMode | null = null;
  if (mode === 'vertical') {
    legacyVertical = primary;
    legacyHorizontal = counter;
  } else if (mode === 'horizontal' || mode === 'grid') {
    legacyHorizontal = primary;
    legacyVertical = counter;
  }

  // `layoutGrow` and `layoutAlign` state something only about a child of a
  // stack, and the two formats state their default in opposite ways: REST
  // reports `0` and `INHERIT` on every direct child of an auto-layout frame, the
  // file omits the field entirely. Resolving the default here — and stating
  // nothing outside a stack, which is what REST means by "ignored otherwise" —
  // is what keeps the two adapters from disagreeing about the ordinary
  // auto-layout child. The local adapter carries the matching comment.
  const inStack = parentMode === 'horizontal' || parentMode === 'vertical';
  const grow = readNumber(raw, 'layoutGrow');
  const align = readEnum(raw, 'layoutAlign', LAYOUT_ALIGNS);
  const statedVertical = readEnum(raw, 'layoutSizingVertical', SIZING_MODES);
  // Directly hidden auto-height text is reported FIXED by REST even though
  // getCSSAsync still omits its height (captured Description 1:121). Its text
  // auto-resize setting remains effective. This does not apply to a visible
  // child of a hidden ancestor, or override an explicitly stated fill mode.
  const hiddenAutoHeight = readBoolean(raw, 'visible') === false &&
    autoHorizontal === 'fixed' && autoVertical === 'hug';
  // Without `layoutSizing*`, the older child fields of a stack still state a
  // fill: `layoutGrow` 1 on the main axis of the parent and `layoutAlign`
  // STRETCH on its counter axis (REST LayoutAlign / layoutGrow).
  const growFill: SizingMode | null = inStack && grow !== null && grow > 0 ? 'fill' : null;
  const stretchFill: SizingMode | null = inStack && align === 'stretch' ? 'fill' : null;
  const parentHorizontal = parentMode === 'horizontal' ? growFill : stretchFill;
  const parentVertical = parentMode === 'vertical' ? growFill : stretchFill;

  return {
    horizontal:
      readEnum(raw, 'layoutSizingHorizontal', SIZING_MODES) ??
      parentHorizontal ??
      legacyHorizontal ??
      autoHorizontal ??
      'fixed',
    vertical:
      (hiddenAutoHeight && statedVertical === 'fixed' ? 'hug' : statedVertical) ??
      parentVertical ??
      legacyVertical ??
      autoVertical ??
      'fixed',
    grow: inStack ? (grow ?? 0) : null,
    align: inStack ? (align ?? 'inherit') : null,
    positioning: readEnum(raw, 'layoutPositioning', POSITIONINGS) ?? 'auto',
  };
}

function constraintsOf(raw: JsonObject): ConstraintsInput {
  const constraints = readObject(raw, 'constraints');
  if (constraints === null) return { horizontal: 'min', vertical: 'min' };
  return {
    horizontal: readEnum(constraints, 'horizontal', HORIZONTAL_CONSTRAINTS) ?? 'min',
    vertical: readEnum(constraints, 'vertical', VERTICAL_CONSTRAINTS) ?? 'min',
  };
}

function strokesOf(
  raw: JsonObject,
  evidence: ProjectionEvidenceInput[],
): AvailableValue<StrokesInput> {
  const paints = paintsOf(raw, 'strokes', evidence);
  // No stroke paint is no border, whichever way the response said so.
  if (paints.length === 0) return ABSENT;

  const weight = readNumber(raw, 'strokeWeight');
  const individual = readObject(raw, 'individualStrokeWeights');
  const dashes = (readArray(raw, 'strokeDashes') ?? []).map((value, index) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      parseError(`field "strokeDashes" has a non-numeric item at index ${index}`);
    }
    return value;
  });

  return availableValue({
    paints,
    weight,
    individualWeights:
      individual === null
        ? null
        : {
            top: readNumber(individual, 'top') ?? weight ?? 0,
            right: readNumber(individual, 'right') ?? weight ?? 0,
            bottom: readNumber(individual, 'bottom') ?? weight ?? 0,
            left: readNumber(individual, 'left') ?? weight ?? 0,
          },
    align: readEnum(raw, 'strokeAlign', STROKE_ALIGNS),
    dashPattern: dashes.length === 0 ? null : dashes,
  });
}

/**
 * The four corners. A radius the response states nowhere is not a radius of zero
 * to report: the node simply has no rounded corners, which is `absent`.
 * `rectangleCornerRadii` is documented as top-left, top-right, bottom-right,
 * bottom-left and wins over the uniform value when it is present.
 */
function cornerRadiiOf(raw: JsonObject): AvailableValue<CornerRadiiInput> {
  const uniform = readNumber(raw, 'cornerRadius');
  const statedCorners = readArray(raw, 'rectangleCornerRadii');
  const corners = (statedCorners ?? []).map((value, index) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      parseError(
        `field "rectangleCornerRadii" has a non-numeric item at index ${index}`,
      );
    }
    return value;
  });
  if (statedCorners !== null && corners.length !== 4) {
    parseError('field "rectangleCornerRadii" does not contain four numbers');
  }
  // All four entries or none of them: a malformed partial array was rejected
  // above rather than fabricating zero-valued corners or becoming an absence.
  const perCorner = corners.length === 4 ? corners : null;
  if (uniform === null && perCorner === null) {
    return ABSENT;
  }

  const at = (index: number): number => perCorner?.[index] ?? uniform ?? 0;
  return availableValue({
    topLeft: at(0),
    topRight: at(1),
    bottomRight: at(2),
    bottomLeft: at(3),
    smoothing: readNumber(raw, 'cornerSmoothing'),
  });
}

/**
 * Every `{ type: 'VARIABLE_ALIAS', id }` under one key of `boundVariables`. REST
 * nests them differently per field — one alias, an array of them, an object of
 * them — so the shape is walked rather than enumerated.
 */
type AliasPathSegment = string | number;

interface CollectedAlias {
  readonly path: readonly AliasPathSegment[];
  readonly variableId: string;
}

function collectAliases(
  value: JsonValue | undefined,
  path: readonly AliasPathSegment[],
  into: CollectedAlias[],
): void {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      collectAliases(item, [...path, index], into);
    }
    return;
  }
  if (!isJsonObject(value)) return;
  if (readString(value, 'type') === 'VARIABLE_ALIAS') {
    const id = readString(value, 'id');
    if (id !== null && id !== '') into.push({ path, variableId: id });
    return;
  }
  for (const [key, nested] of Object.entries(value)) {
    collectAliases(nested, [...path, key], into);
  }
}

function appendAliasPath(target: string, path: readonly AliasPathSegment[]): string {
  return path.reduce<string>(
    (result, segment) =>
      typeof segment === 'number' ? `${result}[${segment}]` : `${result}.${segment}`,
    target,
  );
}

function canonicalBindingTarget(
  target: BoundVariableTarget,
  path: readonly AliasPathSegment[],
): string {
  const [first, ...rest] = path;
  if (typeof first === 'string') {
    const child = tableEntry(target.childTargets ?? {}, first);
    if (child !== undefined) return appendAliasPath(child, rest);
  }
  return appendAliasPath(target.target, path);
}

/**
 * The variables a node's fields are bound to. Spec-v2 §2.4: the WEB code syntax
 * of a variable is not available without reading the variable itself, so `name`
 * stays `null` instead of becoming a plausible CSS custom property.
 */
function boundVariablesOf(
  raw: JsonObject,
  evidence: ProjectionEvidenceInput[],
): AvailableValue<readonly BoundVariableRef[]> {
  const bound = readObject(raw, 'boundVariables');
  const refs: BoundVariableRef[] = [];
  const unsupportedBindings: { readonly field: string; readonly variableId: string }[] = [];

  // Paint-level aliases may be present without the aggregate node binding.
  // Gradient stop identities also need their own target within the paint.
  for (const field of ['fills', 'strokes'] as const) {
    for (const [index, paint] of readObjects(raw, field).entries()) {
      const bind = (value: JsonObject, target: string): void => {
        const aliases: CollectedAlias[] = [];
        collectAliases(readObject(value, 'boundVariables')?.['color'], [], aliases);
        for (const alias of aliases) refs.push({ field, target: appendAliasPath(target, alias.path), variableId: alias.variableId, name: null });
      };
      bind(paint, `paint[${index}]`);
      for (const [stopIndex, stop] of readObjects(paint, 'gradientStops').entries()) bind(stop, `paint[${index}].stop[${stopIndex}]`);
    }
  }
  const effectAliases = new Set<string>();
  for (const [index, effect] of readObjects(raw, 'effects').entries()) {
    for (const [member, value] of Object.entries(readObject(effect, 'boundVariables') ?? {})) {
      const aliases: CollectedAlias[] = [];
      collectAliases(value, [], aliases);
      for (const alias of aliases) {
        refs.push({ field: 'effects', target: appendAliasPath(`effect[${index}].${member}`, alias.path), variableId: alias.variableId, name: null });
        effectAliases.add(alias.variableId);
      }
    }
  }

  for (const [key, value] of Object.entries(bound ?? {})) {
    const aliases: CollectedAlias[] = [];
    collectAliases(value, [], aliases);
    if (aliases.length === 0) continue;
    const target = tableEntry(BOUND_VARIABLE_FIELDS, key);
    if (target === undefined) {
      for (const alias of aliases) {
        unsupportedBindings.push({
          field: appendAliasPath(key.toLowerCase(), alias.path),
          variableId: alias.variableId,
        });
      }
      continue;
    }
    for (const alias of aliases) {
      // The node-level effects array aggregates aliases, without identifying
      // their effect or member. Prefer precise nested observations when present.
      if (key === 'effects' && effectAliases.has(alias.variableId)) continue;
      // A text node states one typography binding as `[alias]` here and as
      // `alias` in its style: one binding gets one target (`fontWeight`).
      const single = target.field === 'typography' && aliases.length === 1 &&
        alias.path.length === 1 && alias.path[0] === 0;
      refs.push({
        field: target.field,
        target: key === 'effects' ? 'effect' : canonicalBindingTarget(target, single ? [] : alias.path),
        variableId: alias.variableId,
        name: null,
      });
    }
  }

  // The typography bindings a text node states inside its own style.
  const styleBound = readObject(readObject(raw, 'style') ?? {}, 'boundVariables');
  for (const [key, value] of Object.entries(styleBound ?? {})) {
    const aliases: CollectedAlias[] = [];
    collectAliases(value, [], aliases);
    if (aliases.length === 0) continue;
    const target = tableEntry(BOUND_VARIABLE_FIELDS, key);
    if (target === undefined) {
      for (const alias of aliases) {
        unsupportedBindings.push({
          field: appendAliasPath(key.toLowerCase(), alias.path),
          variableId: alias.variableId,
        });
      }
      continue;
    }
    for (const alias of aliases) {
      const canonical = canonicalBindingTarget(target, alias.path);
      // The same single binding stated on the node too is one binding, not two.
      if (refs.some((ref) => ref.field === target.field && ref.variableId === alias.variableId &&
          ref.target === canonical)) continue;
      refs.push({
        field: target.field,
        target: canonical,
        variableId: alias.variableId,
        name: null,
      });
    }
  }

  // Which mode of a variable collection applies is part of resolving a value,
  // and this build resolves none of them.
  const modes = Object.entries(readObject(raw, 'explicitVariableModes') ?? {})
    .flatMap(([collectionId, value]) => {
      if (value === null || value === undefined) return [];
      if (typeof value !== 'string') {
        parseError(
          `field "explicitVariableModes" has a non-string mode for ${quoteSingleLine(collectionId)}`,
        );
      }
      return [{ collectionId, modeId: value }];
    })
    .sort(
      (left, right) =>
        compareCodePoints(left.collectionId, right.collectionId) ||
        compareCodePoints(left.modeId, right.modeId),
    );

  if (unsupportedBindings.length > 0 || modes.length > 0) {
    const bindings = [...unsupportedBindings]
      .sort(
        (left, right) =>
          compareCodePoints(left.field, right.field) ||
          compareCodePoints(left.variableId, right.variableId),
      )
      .filter(
        (entry, index, entries) =>
          index === 0 ||
          entry.field !== entries[index - 1]?.field ||
          entry.variableId !== entries[index - 1]?.variableId,
      );
    evidence.push({
      feature: 'variable-binding',
      input: { bindings, modes },
    });
  }

  if (refs.length === 0) return ABSENT;
  return availableValue(
    [...refs].sort(
      (left, right) =>
        compareCodePoints(left.field, right.field) ||
        compareCodePoints(left.target, right.target) ||
        compareCodePoints(left.variableId, right.variableId),
    ).filter((entry, index, sorted) => index === 0 || entry.field !== sorted[index - 1]?.field ||
      entry.target !== sorted[index - 1]?.target || entry.variableId !== sorted[index - 1]?.variableId),
  );
}

// --- evidence for what InspectInput cannot carry ---------------------------

function gridEvidence(raw: JsonObject, mode: LayoutMode): ProjectionEvidenceInput {
  return {
    feature: 'grid-layout',
    input: {
      mode,
      columns: readNumber(raw, 'gridColumnCount'),
      rows: readNumber(raw, 'gridRowCount'),
      columnGap: readNumber(raw, 'gridColumnGap'),
      rowGap: readNumber(raw, 'gridRowGap'),
      columnsSizing: readString(raw, 'gridColumnsSizing'),
      rowsSizing: readString(raw, 'gridRowsSizing'),
      columnSpan: readNumber(raw, 'gridColumnSpan'),
      rowSpan: readNumber(raw, 'gridRowSpan'),
      // Preserve the actual track positions. A presence bit would make moves
      // between two existing cells indistinguishable.
      columnAnchorIndex: readNumber(raw, 'gridColumnAnchorIndex'),
      rowAnchorIndex: readNumber(raw, 'gridRowAnchorIndex'),
      childHorizontalAlign: evidenceName(raw, 'gridChildHorizontalAlign'),
      childVerticalAlign: evidenceName(raw, 'gridChildVerticalAlign'),
    },
  };
}

function typographyDetailEvidence(style: JsonObject, raw: JsonObject): ProjectionEvidenceInput {
  return {
    feature: 'typography-detail',
    input: {
      // The unasserted stored number still distinguishes two REST revisions.
      ...(weightTokenBound(raw) ? { tokenBoundWeight: readNumber(style, 'fontWeight') } : {}),
      paragraphSpacing: readNumber(style, 'paragraphSpacing'),
      paragraphIndent: readNumber(style, 'paragraphIndent'),
      listSpacing: readNumber(style, 'listSpacing'),
      italic: readBoolean(style, 'italic'),
      semanticWeight: evidenceName(style, 'semanticWeight'),
      semanticItalic: evidenceName(style, 'semanticItalic'),
      // A line height stated as a percentage of the intrinsic one, which the
      // Plugin API expresses as `AUTO` and therefore without a value.
      intrinsicLineHeight: readNumber(style, 'lineHeightPercent'),
      openTypeFlags: typographyOf({ style }).state === 'value' && fontFeaturesOf(style).state === 'value'
        ? {} : readObject(style, 'opentypeFlags') ?? {},
      hyperlink: readObject(style, 'hyperlink'),
    },
  };
}

// --- Inspect input ---------------------------------------------------------

interface InspectReading {
  readonly input: InspectInput;
  readonly evidence: readonly InspectProjectionEvidence[];
}

/**
 * The whole Inspect input of one layer, plus the evidence of what this build
 * recognised and cannot yet project. A field the node provably cannot have is
 * `absent`; a field the response states nowhere for a node that could have it
 * stays `unavailable`, so the two claims never trade places.
 */
function inspectReadingOf(node: WalkedNode): InspectReading {
  const raw = node.raw;
  const type = node.type;
  const evidence: ProjectionEvidenceInput[] = [];
  const geometric = !NON_GEOMETRIC_TYPES.has(type);
  const mode = layoutModeOf(raw);

  // Read behind the same gate the fields are published behind, or a page
  // background would still push paint evidence for a layer that does not exist.
  const fills = geometric ? paintsOf(raw, 'fills', evidence) : [];
  const effects = geometric ? effectsOf(raw, evidence) : [];
  const bounds = rectOf(readObject(raw, 'absoluteBoundingBox'));
  const rotation = readNumber(raw, 'rotation') ?? 0;
  const transform = transformOf(field(raw, 'relativeTransform'));
  // `size` and `relativeTransform` arrive only with `geometry=paths`, which
  // spec-v2 §2.3 does not request. The bounding box states the same width and
  // height only through an unrotated ancestor chain: an ancestor's rotation
  // changes this world-space box even when the child's own rotation is zero.
  const unrotated = rotation === 0 && node.unrotatedAncestors &&
    (transform === null || transform.m01 === 0 && transform.m10 === 0 &&
      Math.abs(transform.m00) === 1 && Math.abs(transform.m11) === 1);
  const size = vectorOf(readObject(raw, 'size')) ??
    (bounds !== null && unrotated ? { x: bounds.width, y: bounds.height } : null);
  const clipsContent = readBoolean(raw, 'clipsContent');
  const style = readObject(raw, 'style');

  // The local adapter carries the matching helper and the same reason: a
  // non-geometric node has no geometry to state, so a stated value there is as
  // absent as silence. Keeping the two identical is what stops the root and the
  // pages of one document from being compared as though one format gave them a
  // size or a transform and the other did not.
  const unstated = <T,>(value: T | null): AvailableValue<T> =>
    !geometric
      ? ABSENT
      : value === null
        ? NOT_IN_SOURCE_FORMAT
        : availableValue(value);

  if (mode === 'grid' || stated(raw, GRID_FIELDS)) {
    evidence.push(gridEvidence(raw, mode));
  }
  if (rotation !== 0) {
    // A rotated layer needs a CSS transform, which the projection does not build
    // yet; REST states the angle rather than the matrix the file format keeps.
    evidence.push({ feature: 'rotation', input: { radians: rotation } });
  }
  if (stated(raw, ['isMask', 'maskType', 'isMaskOutline'])) {
    evidence.push({
      feature: 'mask',
      input: {
        mask: readBoolean(raw, 'isMask'),
        type: evidenceName(raw, 'maskType'),
        // `isMaskOutline` triggers this record, so it belongs in the fingerprint
        // too: reading only the other two would make turning it on produce a
        // byte-identical record and lose the change §3.2 keeps visible here.
        outline: readBoolean(raw, 'isMaskOutline'),
      },
    });
  }
  if (stated(raw, ['minWidth', 'maxWidth', 'minHeight', 'maxHeight'])) {
    evidence.push({
      feature: 'min-max-size',
      input: {
        min: { x: readNumber(raw, 'minWidth'), y: readNumber(raw, 'minHeight') },
        max: { x: readNumber(raw, 'maxWidth'), y: readNumber(raw, 'maxHeight') },
      },
    });
  }
  if (stated(raw, ['counterAxisAlignContent'])) {
    evidence.push({
      feature: 'wrap-alignment',
      input: { align: field(raw, 'counterAxisAlignContent') },
    });
  }
  if (style !== null && stated(style, ['textTruncation', 'maxLines'])) {
    evidence.push({
      feature: 'text-truncation',
      input: {
        truncation: evidenceName(style, 'textTruncation'),
        maxLines: readNumber(style, 'maxLines'),
      },
    });
  }
  const boundVariables = boundVariablesOf(raw, evidence);
  if (hasMixedTextStyles(raw)) {
    evidence.push({
      feature: 'text-mixed-styles',
      input: {
        overrides: readObject(raw, 'styleOverrideTable') ?? {},
        // Which characters each override applies to. Counting the table alone
        // would give the same fingerprint to two nodes whose overrides sit on
        // different words, so moving an override would be silently lost — and
        // `characterStyleOverrides` is filed as evidence for this feature, so
        // leaving it unread would make that classification untrue.
        assignments: readArray(raw, 'characterStyleOverrides') ?? [],
        ...(hasMixedTypography(raw) ? {
          baseTypography: typographyOf(raw),
          baseTypographyBindings: boundVariables.state === 'value'
            ? boundVariables.value.filter((binding) => binding.field === 'typography') : boundVariables,
        } : {}),
        // Base paint changes still affect characters using the node's style.
        ...(hasMixedTextFills(raw) ? {
          baseFills: fills,
          baseFillBindings: boundVariables.state === 'value'
            ? boundVariables.value.filter((binding) => binding.field === 'fills') : boundVariables,
        } : {}),
      },
    });
  }
  if (style !== null && stated(style, TYPOGRAPHY_DETAIL_FIELDS)) {
    evidence.push(typographyDetailEvidence(style, raw));
  }
  const undescribedWidget = type === 'WIDGET' && !stated(raw, [
    'layoutMode', 'layoutSizingHorizontal', 'layoutSizingVertical', 'layoutPositioning', 'layoutAlign', 'layoutGrow',
  ]);

  return {
    input: createInspectInput({
      // REST describes a widget by its identity and children only. That
      // silence could not say how the widget is laid out or placed, so it is
      // `not-in-source-format` rather than a default layout and position.
      layout: undescribedWidget
        ? NOT_IN_SOURCE_FORMAT
        : LAYOUT_CONTAINERS.has(type)
          ? availableValue(layoutOf(raw, mode))
          : ABSENT,
      sizing: undescribedWidget
        ? NOT_IN_SOURCE_FORMAT
        : geometric
          ? availableValue(sizingOf(raw, type, mode, node.parentMode))
          : ABSENT,
      constraints: geometric ? availableValue(constraintsOf(raw)) : ABSENT,
      size: unstated(size),
      aspectRatio: geometric ? aspectRatioOf(raw) : ABSENT,
      absoluteBounds: unstated(bounds),
      transform: unstated(transform),
      // Gated the same way: `NON_GEOMETRIC_TYPES` states that these two types
      // have no paint of their own — a canvas states a `backgroundColor`, which
      // is the page, not a layer on it. The local adapter carries the same gate,
      // where the file does keep a `fillPaints` on a canvas.
      fills: geometric && hasMixedTextFills(raw)
        ? unavailableValue('unsupported-projection')
        : geometric && fills.length > 0 ? availableValue(fills) : ABSENT,
      strokes: geometric ? strokesOf(raw, evidence) : ABSENT,
      cornerRadii: geometric ? cornerRadiiOf(raw) : ABSENT,
      effects: geometric && effects.length > 0 ? availableValue(effects) : ABSENT,
      // HasBlendModeAndOpacityTrait makes this field required wherever REST
      // exposes it. Silence is therefore an unavailable source statement, not
      // permission to guess a local-format default.
      blendMode: geometric
        ? (() => {
            const blendMode = readEnum(raw, 'blendMode', BLEND_MODES);
            return blendMode === null ? NOT_IN_SOURCE_FORMAT : availableValue(blendMode);
          })()
        : ABSENT,
      opacity: geometric ? availableValue(readNumber(raw, 'opacity') ?? 1) : ABSENT,
      visible: geometric ? availableValue(readBoolean(raw, 'visible') ?? true) : ABSENT,
      // Only a container states whether it clips.
      clipsContent: CLIPPING_TYPES.has(type)
        ? clipsContent === null
          ? NOT_IN_SOURCE_FORMAT
          : availableValue(clipsContent)
        : ABSENT,
      typography: TYPOGRAPHY_TYPES.has(type) ? typographyOf(raw) : ABSENT,
      boundVariables,
    }),
    evidence: canonicalProjectionEvidence(evidence),
  };
}

// --- the coverage obligation of §3.2 --------------------------------------

/**
 * The internal categories a REST field can be filed under. Each one is a reason
 * the field is not Inspect data at all, so that “internal” is an argument rather
 * than a place to put whatever is left over.
 */
export const REMOTE_INTERNAL_CATEGORIES = [
  // Comments, measurements and handoff status.
  'collaboration',
  // Values Figma recomputes from the ones above, or a superseded encoding of
  // them that the response still carries.
  'derived-cache',
  // Editor affordances: locks, guides, scroll behaviour, stacking order.
  'editor-state',
  'export',
  // FigJam-only geometry and behaviour.
  'figjam',
  // How an instance is wired to its main component and to its overrides.
  'instance-plumbing',
  // Publishing, library and shared style identity.
  'library-metadata',
  // Page and document level canvas settings.
  'page-canvas',
  'plugin-or-widget',
  'prototyping',
  // How the characters of a text node are broken into lines and lists, which
  // Inspect CSS does not express.
  'text-structure',
  // Vector and shape geometry, which Inspect CSS does not express.
  'vector-geometry',
] as const;

export type RemoteInternalCategory = (typeof REMOTE_INTERNAL_CATEGORIES)[number];

/**
 * One of the three proofs spec-v2 §3.2 demands for a raw field: it becomes a
 * typed `InspectInput` field or another public member of `NormalizedNode`, it is
 * internal, or it becomes evidence under a registry feature.
 */
export type RemoteRawFieldClassification =
  | {
      readonly status: 'supported';
      readonly target: InspectInputField | NormalizedNodeMember;
    }
  | { readonly status: 'internal'; readonly target: RemoteInternalCategory }
  | { readonly status: 'evidence'; readonly target: InspectProjectionFeature };

/**
 * Every field of the pinned REST node union, and what this adapter proves about
 * it. Nested members are outside this table: it states what the adapter does with
 * a field of a node, and how far into `fills` or `style` the typed input reaches
 * is decided by the converters above.
 */
export const REMOTE_RAW_FIELDS = {
  // --- structure and the other public members -------------------------------
  id: { status: 'supported', target: 'id' },
  type: { status: 'supported', target: 'type' },
  name: { status: 'supported', target: 'name' },
  children: { status: 'supported', target: 'childIndex' },
  characters: { status: 'supported', target: 'text' },
  componentPropertyDefinitions: {
    status: 'supported',
    target: 'componentProperties',
  },
  componentProperties: { status: 'supported', target: 'componentProperties' },
  // Provenance of an instance: it names the main component whose definitions
  // apply, and never becomes the `definitionKey` of the instance itself.
  componentId: { status: 'supported', target: 'componentProperties' },

  // --- typed InspectInput ---------------------------------------------------
  absoluteBoundingBox: { status: 'supported', target: 'absoluteBounds' },
  relativeTransform: { status: 'supported', target: 'transform' },
  size: { status: 'supported', target: 'size' },
  targetAspectRatio: { status: 'supported', target: 'aspectRatio' },
  constraints: { status: 'supported', target: 'constraints' },
  layoutMode: { status: 'supported', target: 'layout' },
  layoutWrap: { status: 'supported', target: 'layout' },
  itemSpacing: { status: 'supported', target: 'layout' },
  counterAxisSpacing: { status: 'supported', target: 'layout' },
  paddingLeft: { status: 'supported', target: 'layout' },
  paddingRight: { status: 'supported', target: 'layout' },
  paddingTop: { status: 'supported', target: 'layout' },
  paddingBottom: { status: 'supported', target: 'layout' },
  primaryAxisAlignItems: { status: 'supported', target: 'layout' },
  counterAxisAlignItems: { status: 'supported', target: 'layout' },
  layoutSizingHorizontal: { status: 'supported', target: 'sizing' },
  layoutSizingVertical: { status: 'supported', target: 'sizing' },
  primaryAxisSizingMode: { status: 'supported', target: 'sizing' },
  counterAxisSizingMode: { status: 'supported', target: 'sizing' },
  layoutGrow: { status: 'supported', target: 'sizing' },
  layoutAlign: { status: 'supported', target: 'sizing' },
  layoutPositioning: { status: 'supported', target: 'sizing' },
  fills: { status: 'supported', target: 'fills' },
  strokes: { status: 'supported', target: 'strokes' },
  strokeWeight: { status: 'supported', target: 'strokes' },
  strokeAlign: { status: 'supported', target: 'strokes' },
  strokeDashes: { status: 'supported', target: 'strokes' },
  individualStrokeWeights: { status: 'supported', target: 'strokes' },
  cornerRadius: { status: 'supported', target: 'cornerRadii' },
  cornerSmoothing: { status: 'supported', target: 'cornerRadii' },
  rectangleCornerRadii: { status: 'supported', target: 'cornerRadii' },
  effects: { status: 'supported', target: 'effects' },
  opacity: { status: 'supported', target: 'opacity' },
  blendMode: { status: 'supported', target: 'blendMode' },

  visible: { status: 'supported', target: 'visible' },
  clipsContent: { status: 'supported', target: 'clipsContent' },
  style: { status: 'supported', target: 'typography' },
  // The proof that the segments of a text node differ, which `mixed` states.
  styleOverrideTable: { status: 'supported', target: 'typography' },
  boundVariables: { status: 'supported', target: 'boundVariables' },

  // --- recognised, not projectable ------------------------------------------
  rotation: { status: 'evidence', target: 'rotation' },
  isMask: { status: 'evidence', target: 'mask' },
  maskType: { status: 'evidence', target: 'mask' },
  isMaskOutline: { status: 'evidence', target: 'mask' },
  minWidth: { status: 'evidence', target: 'min-max-size' },
  maxWidth: { status: 'evidence', target: 'min-max-size' },
  minHeight: { status: 'evidence', target: 'min-max-size' },
  maxHeight: { status: 'evidence', target: 'min-max-size' },
  counterAxisAlignContent: { status: 'supported', target: 'layout' },
  characterStyleOverrides: { status: 'evidence', target: 'text-mixed-styles' },
  explicitVariableModes: { status: 'evidence', target: 'variable-binding' },
  gridChildHorizontalAlign: { status: 'evidence', target: 'grid-layout' },
  gridChildVerticalAlign: { status: 'evidence', target: 'grid-layout' },
  gridColumnAnchorIndex: { status: 'evidence', target: 'grid-layout' },
  gridColumnCount: { status: 'evidence', target: 'grid-layout' },
  gridColumnGap: { status: 'evidence', target: 'grid-layout' },
  gridColumnSpan: { status: 'evidence', target: 'grid-layout' },
  gridColumnsSizing: { status: 'evidence', target: 'grid-layout' },
  gridRowAnchorIndex: { status: 'evidence', target: 'grid-layout' },
  gridRowCount: { status: 'evidence', target: 'grid-layout' },
  gridRowGap: { status: 'evidence', target: 'grid-layout' },
  gridRowSpan: { status: 'evidence', target: 'grid-layout' },
  gridRowsSizing: { status: 'evidence', target: 'grid-layout' },

  // --- internal -------------------------------------------------------------
  devStatus: { status: 'internal', target: 'collaboration' },
  measurements: { status: 'internal', target: 'collaboration' },

  // The bounds including shadows and thick strokes, recomputed from the fields
  // that produce them.
  absoluteRenderBounds: { status: 'internal', target: 'derived-cache' },
  fillOverrideTable: { status: 'internal', target: 'derived-cache' },
  layoutVersion: { status: 'internal', target: 'derived-cache' },

  isFixed: { status: 'internal', target: 'editor-state' },
  itemReverseZIndex: { status: 'internal', target: 'editor-state' },
  layoutGrids: { status: 'internal', target: 'editor-state' },
  locked: { status: 'internal', target: 'editor-state' },
  overflowDirection: { status: 'internal', target: 'editor-state' },
  preserveRatio: { status: 'internal', target: 'editor-state' },
  scrollBehavior: { status: 'internal', target: 'editor-state' },
  sectionContentsHidden: { status: 'internal', target: 'editor-state' },
  // Whether a stroke takes part in auto-layout sizing. The projection reads a
  // resolved size rather than recomputing one, so this changes nothing it emits.
  strokesIncludedInLayout: { status: 'internal', target: 'editor-state' },

  exportSettings: { status: 'internal', target: 'export' },

  authorVisible: { status: 'internal', target: 'figjam' },
  connectorEnd: { status: 'internal', target: 'figjam' },
  connectorEndStrokeCap: { status: 'internal', target: 'figjam' },
  connectorLineType: { status: 'internal', target: 'figjam' },
  connectorStart: { status: 'internal', target: 'figjam' },
  connectorStartStrokeCap: { status: 'internal', target: 'figjam' },
  shapeType: { status: 'internal', target: 'figjam' },
  textBackground: { status: 'internal', target: 'figjam' },

  componentPropertyReferences: { status: 'internal', target: 'instance-plumbing' },
  exposedInstances: { status: 'internal', target: 'instance-plumbing' },
  isExposedInstance: { status: 'internal', target: 'instance-plumbing' },
  overrides: { status: 'internal', target: 'instance-plumbing' },

  // A style reference names a library asset. Spec-v2 §2.4 resolves developer
  // values through variables, and a style id is not one of them.
  styles: { status: 'internal', target: 'library-metadata' },

  // `background` and `backgroundColor` are the page background on a canvas and a
  // superseded copy of `fills` on a frame.
  background: { status: 'internal', target: 'page-canvas' },
  backgroundColor: { status: 'internal', target: 'page-canvas' },

  pluginData: { status: 'internal', target: 'plugin-or-widget' },
  sharedPluginData: { status: 'internal', target: 'plugin-or-widget' },

  flowStartingPoints: { status: 'internal', target: 'prototyping' },
  interactions: { status: 'internal', target: 'prototyping' },
  prototypeBackgrounds: { status: 'internal', target: 'prototyping' },
  prototypeDevice: { status: 'internal', target: 'prototyping' },
  prototypeStartNodeID: { status: 'internal', target: 'prototyping' },
  transitionDuration: { status: 'internal', target: 'prototyping' },
  transitionEasing: { status: 'internal', target: 'prototyping' },
  transitionNodeID: { status: 'internal', target: 'prototyping' },

  lineIndentations: { status: 'internal', target: 'text-structure' },
  lineTypes: { status: 'internal', target: 'text-structure' },

  arcData: { status: 'internal', target: 'vector-geometry' },
  booleanOperation: { status: 'internal', target: 'vector-geometry' },
  fillGeometry: { status: 'internal', target: 'vector-geometry' },
  strokeCap: { status: 'internal', target: 'vector-geometry' },
  strokeGeometry: { status: 'internal', target: 'vector-geometry' },
  strokeJoin: { status: 'internal', target: 'vector-geometry' },
  strokeMiterAngle: { status: 'internal', target: 'vector-geometry' },
} as const satisfies Readonly<Record<string, RemoteRawFieldClassification>>;

const RAW_FIELD_INDEX: ReadonlyMap<string, RemoteRawFieldClassification> = new Map(
  Object.entries(REMOTE_RAW_FIELDS),
);

/**
 * What the adapter proves about one raw field, or `null` when the table says
 * nothing about it. `null` is not a fourth state of the contract: it means this
 * build has not seen the field.
 */
export function classifyRemoteRawField(
  name: string,
): RemoteRawFieldClassification | null {
  return RAW_FIELD_INDEX.get(name) ?? null;
}

export interface RemoteRawFieldCoverage {
  readonly field: string;
  readonly classification: RemoteRawFieldClassification | null;
  /** Layers of this document carrying the field. */
  readonly nodes: number;
}

/**
 * Every top-level raw field of every layer of one response, together with the
 * proof the table states about it. The measurement lives next to the adapter so
 * that it walks exactly the layers the adapter normalizes.
 */
export function remoteRawFieldCoverage(
  response: RemoteFileResponse,
): readonly RemoteRawFieldCoverage[] {
  const counts = new Map<string, number>();
  for (const node of walkLayers(documentOf(response))) {
    for (const key of Object.keys(node.raw)) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }

  return [...counts.entries()]
    .sort(([left], [right]) => compareCodePoints(left, right))
    .map(([field, nodes]) => ({
      field,
      classification: classifyRemoteRawField(field),
      nodes,
    }));
}

// --- snapshot --------------------------------------------------------------

function documentOf(response: RemoteFileResponse): JsonObject {
  const document = readObject(response.body, 'document');
  if (document === null) parseError('has no "document" object');
  return document;
}

/**
 * The canonical URL of the file the response describes, for a caller that has a
 * response but not the `SourceRef` it came from. It carries no `version-id`: the
 * version this response actually is stays in `revision`, and `describeSource`
 * reports a `versionId` only for a comparison a person pinned.
 */
function canonicalSource(fileKey: string): RemoteSourceRef {
  return parseRemoteSource(`https://www.figma.com/design/${fileKey}`);
}

/**
 * The stable identity of a remote document: the main file key the request was
 * addressed by, in the namespace of spec-v2 §3.1. It is never equated with the
 * origin key of a local `.fig`, however similar the two values look.
 */
function remoteIdentity(fileKey: string): SourceIdentity {
  return stableSourceIdentity('figma-main-file', fileKey);
}

/**
 * One REST file response as a normalized snapshot. `source` is the `SourceRef`
 * the response was fetched for when the caller states one — that is where a
 * pinned `version-id` lives — and the canonical URL of the file otherwise.
 */
export function normalizeRemoteDocument(
  response: RemoteFileResponse,
  source?: RemoteSourceRef,
  options: { readonly colorProfile?: ColorProfile | undefined } = {},
): SourceSnapshot {
  if (options.colorProfile !== undefined && options.colorProfile !== 'srgb' && options.colorProfile !== 'display-p3') {
    throw new FigDiffError('E_USAGE', 'color profile must be srgb or display-p3');
  }
  // The key is what `identity` is built from and what `canonicalSource`
  // interpolates into a URL, so a response naming something that cannot be a
  // file key is refused here rather than being split by the URL parser into a
  // `source.fileKey` and an `identity` that name different files — or reported
  // as `E_REMOTE_URL`, which would blame a URL for a response.
  if (!isFileKey(response.fileKey)) {
    throw new FigDiffError(
      'E_PARSE',
      `the response names ${quoteSingleLine(response.fileKey)}, which cannot be a Figma main file key`,
    );
  }
  if (source !== undefined && source.fileKey !== response.fileKey) {
    throw new FigDiffError(
      'E_USAGE',
      `the source names file ${quoteSingleLine(source.fileKey)} and the response is of ${quoteSingleLine(response.fileKey)}`,
    );
  }
  const branchOfFileKey = response.branchOfFileKey ?? null;
  if (branchOfFileKey !== null && !isFileKey(branchOfFileKey)) {
    throw new FigDiffError(
      'E_PARSE',
      `the response names invalid main file ${quoteSingleLine(branchOfFileKey)}`,
    );
  }
  if (
    source?.claimedMainFileKey !== undefined &&
    source.claimedMainFileKey !== branchOfFileKey
  ) {
    throw new FigDiffError(
      'E_REMOTE_URL',
      `branch URL claims main file ${quoteSingleLine(source.claimedMainFileKey)}, but the response names ${branchOfFileKey === null ? 'no main file' : quoteSingleLine(branchOfFileKey)}`,
    );
  }
  // The same guard on the other half of what a `SourceRef` identifies. A pinned
  // ref names one immutable version, and §3.1 makes `describeSource` publish
  // `versionId` from the ref while `revision` comes from the response — so
  // pairing a pinned ref with a response of another version would publish a
  // descriptor contradicting itself, naming a version the snapshot is not. It
  // is the reachable mistake, not a theoretical one: `resolveVersionRange` on a
  // pinned URL returns a `before` the pin does not name, and a caller reusing
  // one `source` for both sides of that range would mislabel the `before`
  // snapshot. An unpinned ref names no version and pairs with any response.
  if (
    source?.versionId !== undefined &&
    source.versionId !== response.versionId
  ) {
    throw new FigDiffError(
      'E_USAGE',
      `the source is pinned to version ${quoteSingleLine(source.versionId)} and the response is of version ${quoteSingleLine(response.versionId)}`,
    );
  }

  const body = response.body;

  // The walk is materialized before any node is normalized: slot content is a
  // node below the instance that names it, so resolving its name needs the
  // whole tree first (see `RemoteContext.nodeNames`).
  const walked = [...walkLayers(documentOf(response))];
  const nodeNames = new Map<string, string>();
  for (const node of walked) {
    if (node.name !== null) nodeNames.set(node.id, node.name);
  }

  const context: RemoteContext = {
    components: definitionRecords(body, 'components'),
    componentSets: definitionRecords(body, 'componentSets'),
    nodeNames,
  };

  const nodes: NormalizedNode[] = [];
  for (const node of walked) {
    const inspect = inspectReadingOf(node);
    nodes.push({
      id: node.id,
      parentId: node.parentId,
      childIndex: node.childIndex,
      type: node.type,
      name: node.name,
      breadcrumb: node.breadcrumb,
      definitionKey: definitionKeyOf(context, node),
      componentProperties: componentPropertiesOf(context, node),
      text: textOf(node),
      inspectInput: inspect.input,
      projectionEvidence: inspect.evidence,
    });
  }

  return {
    source: source ?? canonicalSource(response.fileKey),
    identity: remoteIdentity(response.fileKey),
    revision: response.versionId,
    name: response.name,
    branchOfFileKey,
    // REST does not state the document profile. A caller may supply separately
    // verified metadata; absence is never permission to assume sRGB.
    colorProfile: options.colorProfile === undefined
      ? unavailableValue('unknown-color-profile') : availableValue(options.colorProfile),
    nodes,
  };
}
