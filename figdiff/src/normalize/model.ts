// The one model both adapters produce (spec-v2 §3): a local `.fig` and a Figma
// REST response are normalized into `NormalizedNode`s and are never compared
// directly. Everything here is pure — no filesystem, clock, environment or
// network — and nothing in this module knows which format a node came from.
//
// Two rules of §3.2 shape every type below. First, `InspectInput` carries only
// typed data: no raw Kiwi path, no REST field name and no raw value reaches a
// consumer, because a contextual CSS projection needs layout, sizing, bounds and
// paints, not the encoding one format happened to store them in. Second, the
// tri-state of `AvailableValue` keeps `absent` (proved to have no value) apart
// from `unavailable` (not determinable from this source); the two are never
// interchanged and neither one is ever guessed as a default.

import {
  BinaryPayloadStore,
  compareCodePoints,
  toCanonicalValue,
  sha256Bytes,
} from '../canonical.ts';
import { FigDiffError } from '../errors.ts';
import { quoteSingleLine } from '../inspect/escape.ts';

// The ordering rule of spec-v2 §3.2 and §7.1 lives next to `compareStrings` so
// that `src/remote/versions.ts` can order a version history by it too (§1.2)
// without reaching across into the normalizers.
export { compareCodePoints };

/** Why a value could not be stated (spec-v2 §3.2). */
export type UnavailableReason =
  | 'not-in-source-format'
  | 'unresolved-variable'
  | 'unknown-color-profile'
  | 'unsupported-projection';

export type ColorProfile = 'srgb' | 'display-p3';

export type AvailableValue<T> =
  | { readonly state: 'value'; readonly value: T }
  | { readonly state: 'absent' }
  | { readonly state: 'unavailable'; readonly reason: UnavailableReason };

export function availableValue<T>(value: T): AvailableValue<T> {
  return { state: 'value', value };
}

/**
 * A proved absence. `AvailableValue<never>` is assignable to every
 * `AvailableValue<T>`, so one shared constant serves every field without a cast
 * and without letting a caller invent a value alongside it.
 */
export const ABSENT: AvailableValue<never> = { state: 'absent' };

export function unavailableValue(
  reason: UnavailableReason,
): AvailableValue<never> {
  return { state: 'unavailable', reason };
}

/** The reason an adapter states most: this source format has no such field. */
export const NOT_IN_SOURCE_FORMAT: AvailableValue<never> = unavailableValue(
  'not-in-source-format',
);

export function isAvailable<T>(
  value: AvailableValue<T>,
): value is { readonly state: 'value'; readonly value: T } {
  return value.state === 'value';
}

// --- Typed geometry and paint shapes ---------------------------------------

export interface Vector {
  readonly x: number;
  readonly y: number;
}

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** The 2×3 affine transform both formats state a node transform in. */
export interface Transform2D {
  readonly m00: number;
  readonly m01: number;
  readonly m02: number;
  readonly m10: number;
  readonly m11: number;
  readonly m12: number;
}

export interface EdgeInsets {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

/** Channels in the `0`–`1` range both formats use, not CSS bytes. */
export interface Rgba {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

export interface ColorStop {
  readonly position: number;
  readonly color: Rgba;
}

/**
 * Public blend modes, spelled the way the projection will render them rather
 * than in either format's `SCREAMING_SNAKE` encoding, so the two adapters cannot
 * disagree about the string.
 */
export type BlendMode =
  | 'pass-through'
  | 'normal'
  | 'darken'
  | 'multiply'
  | 'linear-burn'
  | 'color-burn'
  | 'lighten'
  | 'screen'
  | 'linear-dodge'
  | 'color-dodge'
  | 'overlay'
  | 'soft-light'
  | 'hard-light'
  | 'difference'
  | 'exclusion'
  | 'hue'
  | 'saturation'
  | 'color'
  | 'luminosity';

export type PaintKind =
  | 'solid'
  | 'gradient-linear'
  | 'gradient-radial'
  | 'gradient-angular'
  | 'gradient-diamond'
  | 'image'
  | 'video'
  | 'pattern';

export type ImageScaleMode = 'fill' | 'fit' | 'crop' | 'tile';

export interface PaintInput {
  readonly kind: PaintKind;
  readonly visible: boolean;
  readonly opacity: number;
  readonly blendMode: BlendMode;
  /** Solid paints only; a gradient states its stops instead. */
  readonly color: Rgba | null;
  readonly gradientStops: readonly ColorStop[] | null;
  readonly gradientTransform: Transform2D | null;
  /**
   * The gradient handle positions of this paint, as the source states them
   * (REST gives handles, not a matrix). Kept with its own paint, so a swap of
   * two directions, or a change of another paint list, is not mixed up.
   * Left out when the source states no handles.
   */
  readonly gradientHandles?: readonly Vector[];
  /**
   * A stable image reference or content hash. Spec-v2 §4.2: image identity is
   * compared by this, never by the temporary signed URL a REST response carries.
   */
  readonly imageRef: string | null;
  readonly scaleMode: ImageScaleMode | null;
}

export type StrokeAlign = 'inside' | 'outside' | 'center';

export interface StrokesInput {
  readonly paints: readonly PaintInput[];
  readonly weight: number | null;
  readonly individualWeights: EdgeInsets | null;
  readonly align: StrokeAlign | null;
  readonly dashPattern: readonly number[] | null;
}

export interface CornerRadiiInput {
  readonly topLeft: number;
  readonly topRight: number;
  readonly bottomRight: number;
  readonly bottomLeft: number;
  readonly smoothing: number | null;
}

export type EffectKind =
  | 'drop-shadow'
  | 'inner-shadow'
  | 'layer-blur'
  | 'background-blur'
  | 'noise'
  | 'texture'
  | 'glass';

export interface EffectInput {
  readonly kind: EffectKind;
  readonly visible: boolean;
  readonly radius: number | null;
  readonly spread: number | null;
  readonly offset: Vector | null;
  readonly color: Rgba | null;
  readonly blendMode: BlendMode | null;
  /**
   * A drop shadow shown behind the transparent areas of the layer (REST
   * showShadowBehindNode true); left out otherwise. Figma Inspect prints the
   * same box-shadow either way (captures 11948:16994, 11948:16995).
   */
  readonly showBehind?: boolean;
  /** A blur with a start and an end radius (REST blurType PROGRESSIVE); it has no CSS form. */
  readonly progressive?: {
    readonly startRadius: number | null;
    readonly startOffset: Vector | null;
    readonly endOffset: Vector | null;
  };
}

// --- Typed layout, sizing and typography ----------------------------------

export type LayoutMode = 'none' | 'horizontal' | 'vertical' | 'grid';
export type LayoutWrap = 'no-wrap' | 'wrap';
export type PrimaryAxisAlign = 'min' | 'center' | 'max' | 'space-between';
export type CounterAxisAlign = 'min' | 'center' | 'max' | 'baseline';

export interface LayoutInput {
  readonly mode: LayoutMode;
  readonly wrap: LayoutWrap;
  readonly itemSpacing: number | null;
  readonly counterAxisSpacing: number | null;
  readonly padding: EdgeInsets;
  readonly primaryAxisAlign: PrimaryAxisAlign;
  readonly counterAxisAlign: CounterAxisAlign;
  /** Wrapped-track mode, independent of item alignment. Omitted by older callers. */
  readonly counterAxisAlignContent?: AvailableValue<'auto' | 'space-between'>;
}

export type SizingMode = 'fixed' | 'hug' | 'fill';
export type LayoutAlign = 'inherit' | 'stretch' | 'min' | 'center' | 'max';
export type LayoutPositioning = 'auto' | 'absolute';

/**
 * What only the child states about its own size and place in a parent's layout.
 * Spec-v2 §4.2: `width` follows from these plus the parent's `LayoutInput`, and
 * the parent is reachable through `NormalizedNode.parentId`, so the parent's
 * layout is not copied here and cannot drift from it.
 */
export interface SizingInput {
  readonly horizontal: SizingMode;
  readonly vertical: SizingMode;
  readonly grow: number | null;
  readonly align: LayoutAlign | null;
  readonly positioning: LayoutPositioning;
}

export type ConstraintType = 'min' | 'center' | 'max' | 'stretch' | 'scale';

export interface ConstraintsInput {
  readonly horizontal: ConstraintType;
  readonly vertical: ConstraintType;
}

export type TextCase =
  | 'original'
  | 'upper'
  | 'lower'
  | 'title'
  | 'small-caps'
  | 'small-caps-forced';
export type TextDecoration = 'none' | 'underline' | 'strikethrough';
export type TextAlignHorizontal = 'left' | 'center' | 'right' | 'justified';
export type TextAlignVertical = 'top' | 'center' | 'bottom';
export type TextAutoResize = 'none' | 'width-and-height' | 'height' | 'truncate';

/** A length either format states as pixels, as a percentage or as automatic. */
export interface TextMeasure {
  readonly unit: 'pixels' | 'percent' | 'auto';
  readonly value: number | null;
}

export interface TypographyInput {
  readonly fontFamily: string;
  readonly fontStyle: string;
  readonly fontSize: number;
  readonly fontWeight: number | null;
  readonly lineHeight: TextMeasure;
  readonly letterSpacing: TextMeasure;
  readonly textCase: TextCase;
  readonly textDecoration: TextDecoration;
  readonly alignHorizontal: TextAlignHorizontal;
  readonly alignVertical: TextAlignVertical;
  readonly autoResize: TextAutoResize;
  /** Explicit OpenType settings; omission by a source does not prove defaults. */
  readonly fontFeatures?: AvailableValue<readonly {
    readonly tag: string;
    readonly enabled: boolean;
  }[]>;
  /**
   * Spec-v2 §4.2: mixed typography is stated, never collapsed into one invented
   * value. Fill-only overrides do not mix typography. When true, the fields
   * above describe only the style the node itself carries.
   */
  readonly mixed: boolean;
}

/**
 * One variable binding, tied to the typed field it applies to. Spec-v2 §2.4: an
 * unresolved id never becomes an invented CSS variable name, so `name` is `null`
 * until the WEB code syntax is actually known.
 */
export interface BoundVariableRef {
  readonly field: InspectInputField;
  /**
   * The canonical member inside `field` that is bound. A coarse field alone is
   * insufficient: moving one alias from left padding to right padding, or from
   * width to height, must change the normalized input even when the variable id
   * is unchanged.
   */
  readonly target: string;
  readonly variableId: string;
  readonly name: string | null;
  /** Authored Figma names are display text, not inferred CSS custom properties. */
  readonly humanName?: string | null;
  readonly collectionName?: string | null;
}

/**
 * A variable name can be rendered as WEB syntax only after an adapter resolved
 * its metadata. This conservative lexical check is a final invariant at the
 * projection boundary; it does not turn an opaque id into a plausible name.
 */
export function isWebVariableSyntax(name: string): boolean {
  return /^--[A-Za-z_-][A-Za-z0-9_-]*$/u.test(name);
}

// --- InspectInput ----------------------------------------------------------

/**
 * Everything a contextual Inspect projection reads from one node (spec-v2 §3.2).
 * Every field is tri-state: a format that cannot state a field says
 * `unavailable('not-in-source-format')`, and a node the field does not apply to
 * says `absent`.
 */
export interface InspectInput {
  readonly layout: AvailableValue<LayoutInput>;
  readonly sizing: AvailableValue<SizingInput>;
  readonly constraints: AvailableValue<ConstraintsInput>;
  readonly size: AvailableValue<Vector>;
  /** Explicit width/height proportion, independent of current rendered size. */
  readonly aspectRatio: AvailableValue<Vector>;
  readonly absoluteBounds: AvailableValue<Rect>;
  readonly transform: AvailableValue<Transform2D>;
  readonly fills: AvailableValue<readonly PaintInput[]>;
  readonly strokes: AvailableValue<StrokesInput>;
  readonly cornerRadii: AvailableValue<CornerRadiiInput>;
  readonly effects: AvailableValue<readonly EffectInput[]>;
  readonly blendMode: AvailableValue<BlendMode>;
  readonly opacity: AvailableValue<number>;
  readonly visible: AvailableValue<boolean>;
  readonly clipsContent: AvailableValue<boolean>;
  readonly typography: AvailableValue<TypographyInput>;
  readonly boundVariables: AvailableValue<readonly BoundVariableRef[]>;
}

/** The closed set of typed fields, in canonical order. */
export const INSPECT_INPUT_FIELDS = [
  'absoluteBounds',
  'aspectRatio',
  'blendMode',
  'boundVariables',
  'clipsContent',
  'constraints',
  'cornerRadii',
  'effects',
  'fills',
  'layout',
  'opacity',
  'size',
  'sizing',
  'strokes',
  'transform',
  'typography',
  'visible',
] as const satisfies readonly (keyof InspectInput)[];

export type InspectInputField = (typeof INSPECT_INPUT_FIELDS)[number];

type UnlistedInspectInputField = Exclude<keyof InspectInput, InspectInputField>;

/**
 * Fails to compile when a field is added to `InspectInput` without being listed
 * in `INSPECT_INPUT_FIELDS`, which a `satisfies` clause alone cannot catch: a
 * `BoundVariableRef` names one of these fields, so an unlisted one would be
 * unreferenceable.
 */
const _everyInspectInputFieldIsListed: [UnlistedInspectInputField] extends [
  never,
]
  ? true
  : false = true;
void _everyInspectInputFieldIsListed;

/**
 * One `InspectInput` from the fields an adapter proved. Anything it did not
 * state becomes `unavailable('not-in-source-format')`, which is a statement
 * about the source rather than a guess about the value: a field the node
 * provably does not have has to be passed as `ABSENT` explicitly.
 */
export function createInspectInput(
  fields: Partial<InspectInput> = {},
): InspectInput {
  return {
    layout: fields.layout ?? NOT_IN_SOURCE_FORMAT,
    sizing: fields.sizing ?? NOT_IN_SOURCE_FORMAT,
    constraints: fields.constraints ?? NOT_IN_SOURCE_FORMAT,
    size: fields.size ?? NOT_IN_SOURCE_FORMAT,
    aspectRatio: fields.aspectRatio ?? NOT_IN_SOURCE_FORMAT,
    absoluteBounds: fields.absoluteBounds ?? NOT_IN_SOURCE_FORMAT,
    transform: fields.transform ?? NOT_IN_SOURCE_FORMAT,
    fills: fields.fills ?? NOT_IN_SOURCE_FORMAT,
    strokes: fields.strokes ?? NOT_IN_SOURCE_FORMAT,
    cornerRadii: fields.cornerRadii ?? NOT_IN_SOURCE_FORMAT,
    effects: fields.effects ?? NOT_IN_SOURCE_FORMAT,
    blendMode: fields.blendMode ?? NOT_IN_SOURCE_FORMAT,
    opacity: fields.opacity ?? NOT_IN_SOURCE_FORMAT,
    visible: fields.visible ?? NOT_IN_SOURCE_FORMAT,
    clipsContent: fields.clipsContent ?? NOT_IN_SOURCE_FORMAT,
    typography: fields.typography ?? NOT_IN_SOURCE_FORMAT,
    boundVariables: fields.boundVariables ?? NOT_IN_SOURCE_FORMAT,
  };
}

// --- Component properties -------------------------------------------------

export type NormalizedComponentPropertyType =
  | 'variant'
  | 'boolean'
  | 'text'
  | 'instance-swap'
  | 'slot';

export interface NormalizedComponentProperty {
  /**
   * The full Figma property key, generated suffix included. Spec-v2 §3.2 keeps
   * it for matching and the programmatic API only; it is never rendered.
   */
  readonly sourceKey: string;
  readonly displayName: string;
  readonly type: NormalizedComponentPropertyType;
  readonly order: number;
  readonly value: AvailableValue<string | boolean>;
  readonly valueKey: AvailableValue<string>;
  /**
   * Comparison-only digest of an instance-swap target that the response does
   * not describe (no name, no key). Never rendered, and never the raw node id.
   */
  readonly targetFingerprint?: string;
}

/**
 * What an adapter proved about one property before the canonical `order` is
 * assigned. `definitionOrder` is the explicit definition order of the source
 * format when it states one — for example, a `sortPosition` string in the file
 * format — and is left out otherwise. Map member order is not definition-order
 * evidence.
 */
export interface NormalizedComponentPropertyInput {
  readonly sourceKey: string;
  readonly displayName: string;
  readonly type: NormalizedComponentPropertyType;
  readonly value: AvailableValue<string | boolean>;
  readonly valueKey: AvailableValue<string>;
  readonly targetFingerprint?: string;
  readonly definitionOrder?: string | number | undefined;
}

function parseError(message: string): never {
  throw new FigDiffError('E_PARSE', message);
}

/**
 * Spec-v2 §3.2, the canonical order of one node's component properties. When
 * every entry carries a comparable explicit definition order, that order wins;
 * otherwise the entries are sorted by `displayName`, then `type`, then
 * `sourceKey` by code points. A partially explicit order is not an order, so it
 * falls back as a whole rather than interleaving two rules.
 *
 * `order` is the dense 0-based position rather than the source value itself:
 * a `.fig` fractional index and another format's explicit order metadata may be
 * different encodings of the same sequence, and both adapters have to produce
 * the same `order` when they have equivalent order evidence.
 *
 * Properties sharing a `displayName` are not merged — `sourceKey`, `type` and
 * `order` stay distinct. The same `sourceKey` twice is a contradiction in the
 * source rather than a duplicate to drop, so it is reported.
 */
export function canonicalComponentProperties(
  entries: readonly NormalizedComponentPropertyInput[],
): readonly NormalizedComponentProperty[] {
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.sourceKey === '') {
      parseError('a component property has an empty source key');
    }
    if (seen.has(entry.sourceKey)) {
      parseError(
        `component property key ${quoteSingleLine(entry.sourceKey)} occurs twice on one node`,
      );
    }
    seen.add(entry.sourceKey);
    if (
      typeof entry.definitionOrder === 'number' &&
      !Number.isFinite(entry.definitionOrder)
    ) {
      parseError(
        `component property ${quoteSingleLine(entry.sourceKey)} has a definition order that is not a finite number`,
      );
    }
  }

  const orderKinds = new Set(entries.map((entry) => typeof entry.definitionOrder));
  const explicit =
    entries.length > 0 && orderKinds.size === 1 && !orderKinds.has('undefined');

  const byDefinitionOrder = (
    left: NormalizedComponentPropertyInput,
    right: NormalizedComponentPropertyInput,
  ): number => {
    if (
      typeof left.definitionOrder === 'number' &&
      typeof right.definitionOrder === 'number'
    ) {
      const difference = left.definitionOrder - right.definitionOrder;
      return difference === 0 ? 0 : difference < 0 ? -1 : 1;
    }
    return compareCodePoints(
      String(left.definitionOrder),
      String(right.definitionOrder),
    );
  };

  return [...entries]
    .sort(
      (left, right) =>
        (explicit ? byDefinitionOrder(left, right) : 0) ||
        compareCodePoints(left.displayName, right.displayName) ||
        compareCodePoints(left.type, right.type) ||
        compareCodePoints(left.sourceKey, right.sourceKey),
    )
    .map((entry, index) => ({
      sourceKey: entry.sourceKey,
      displayName: entry.displayName,
      type: entry.type,
      order: index,
      value: entry.value,
      valueKey: entry.valueKey,
      ...(entry.targetFingerprint === undefined ? {} : { targetFingerprint: entry.targetFingerprint }),
    }));
}

// --- Projection evidence --------------------------------------------------

/**
 * An Inspect-relevant feature the adapter recognised but the projector cannot
 * yet name a property for (spec-v2 §3.2). `feature` is a canonical public name
 * from the versioned registry, never a raw path, and `fingerprint` exists only
 * so two sides can be compared for equality — neither it nor any raw value
 * reaches a renderer.
 */
export interface InspectProjectionEvidence {
  readonly feature: string;
  readonly fingerprint: string;
}

/**
 * A stable digest of canonical typed input. `toCanonicalValue` sorts object keys
 * and tags `-0`, `NaN` and `undefined`, so the digest depends on the values and
 * not on the order an adapter happened to build them in; two runs over the same
 * input therefore produce the same fingerprint. Anything that is not canonical
 * typed data — a class instance, a function, a cyclic object — is
 * `E_UNSUPPORTED_VALUE` rather than a digest of something approximated.
 */
export function evidenceFingerprint(input: unknown): string {
  const canonical = toCanonicalValue(input, new BinaryPayloadStore());
  const json = JSON.stringify(canonical);
  return `sha256:${sha256Bytes(Buffer.from(json, 'utf8'))}`;
}

// --- NormalizedNode -------------------------------------------------------

/**
 * One node of a normalized document (spec-v2 §3.2). The same logical file read
 * by either adapter has to produce equivalent nodes for this shared public
 * surface; what one format provably cannot state stays visible as
 * `unavailable`, not as a silent default.
 */
export interface NormalizedNode {
  readonly id: string;
  readonly parentId: string | null;
  readonly childIndex: number;
  /** Normalized public type, from the versioned table of `normalize/registry.ts`. */
  readonly type: string;
  readonly name: string | null;
  readonly breadcrumb: readonly string[];
  /**
   * Spec-v2 §3.2: definition nodes only. The key of the component an `INSTANCE`
   * points at is the instance's provenance, not the identity of that layer, and
   * is never recorded here.
   */
  readonly definitionKey: AvailableValue<string>;
  readonly componentProperties: AvailableValue<
    readonly NormalizedComponentProperty[]
  >;
  readonly text: AvailableValue<string>;
  readonly inspectInput: InspectInput;
  readonly projectionEvidence: readonly InspectProjectionEvidence[];
}

/**
 * The public members of `NormalizedNode` a raw field can prove, next to
 * `INSPECT_INPUT_FIELDS` because the two together are the "supported" half of
 * the coverage obligation of spec-v2 §3.2. It lives here rather than in an
 * adapter: both adapters answer the same obligation about the same model, and
 * two copies of the list would let a member added below reach one of them only.
 *
 * `inspectInput` and `projectionEvidence` are deliberately absent — a field that
 * proves one of those names the typed field or the feature instead.
 */
export const NORMALIZED_NODE_MEMBERS = [
  'breadcrumb',
  'childIndex',
  'componentProperties',
  'definitionKey',
  'id',
  'name',
  'parentId',
  'text',
  'type',
] as const satisfies readonly (keyof NormalizedNode)[];

export type NormalizedNodeMember = (typeof NORMALIZED_NODE_MEMBERS)[number];

type UnlistedNodeMember = Exclude<
  keyof NormalizedNode,
  NormalizedNodeMember | 'inspectInput' | 'projectionEvidence'
>;

/**
 * Fails to compile when a member is added to `NormalizedNode` and named in
 * neither list, so a new public member cannot quietly escape the obligation.
 */
const _everyNodeMemberIsAccountedFor: [UnlistedNodeMember] extends [never]
  ? true
  : false = true;
void _everyNodeMemberIsAccountedFor;
