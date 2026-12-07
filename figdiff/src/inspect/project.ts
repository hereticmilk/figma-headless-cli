// Pure contextual projection of normalized snapshots into developer properties.
// It deliberately receives a complete SourceSnapshot: sizing and positioning
// are facts about a node *in its parent*, never a raw-field lookup.

import { compareCodePoints, evidenceFingerprint, type AvailableValue, type ColorProfile, type EffectInput, type InspectInputField, type NormalizedComponentProperty, type PaintInput, type SizingMode, type TextMeasure, type UnavailableReason } from '../normalize/model.ts';
import type { NormalizedNode } from '../normalize/model.ts';
import { isProjectionFeature } from '../normalize/registry.ts';
import type { SourceSnapshot } from '../sources/snapshot.ts';
import { FigDiffError } from '../errors.ts';
import { INSPECT_KNOWN_GROUPS, type InspectKnownGroup } from './model.ts';
import { inspectPropertyDefinition } from './project-registry.ts';
import { formatCssNumber, formatCssPercentage, formatCssTracking } from './format.ts';
import { cssColor } from './color.ts';
import { effectVariables } from './effect-variables.ts';

export interface ProjectedVariable {
  /** Canonical member within the normalized field, used for stable ordering. */
  readonly target: string;
  /** Stable identity used by semantic comparison; never required for display. */
  readonly variableId: string;
  /** Proven Figma WEB code syntax, for example `--surface-default`, or null. */
  readonly webSyntax: string | null;
}

export interface InspectProperty {
  /** CSS/developer property identity; component properties use their source key. */
  readonly key: string;
  readonly displayName: string;
  readonly group: InspectKnownGroup;
  readonly order: number;
  readonly value: AvailableValue<string>;
  /** Token identity stays attached to the resolved property value. */
  readonly variable: AvailableValue<readonly ProjectedVariable[]>;
  /** Comparison-only evidence for a named property that cannot be rendered. */
  readonly comparisonFingerprint: string | null;
  /** Typed identity used for comparison but intentionally omitted from output. */
  readonly comparisonIdentity: AvailableValue<string>;
}

export interface InspectUnsupportedProjection {
  readonly feature: string;
  /** Comparison-only evidence. A renderer must never print this fingerprint. */
  readonly fingerprint: string;
  /** Optional format-neutral identity for evidence otherwise specific to an adapter. */
  readonly comparisonIdentity?: AvailableValue<string>;
}

/** One visible drop shadow: a digest of its CSS fields (for matching) and its showShadowBehindNode flag. */
export interface ShadowFlag {
  readonly key: string;
  readonly behind: boolean;
}

export interface InspectNodeProjection {
  readonly properties: ReadonlyMap<string, InspectProperty>;
  /**
   * The visible drop shadows in order, and the property that prints them (box-shadow, or filter for a group). The
   * diff matches the shadows of the two sides and compares the flag per shadow (CSS does not state the flag).
   */
  readonly shadows?: { readonly property: 'box-shadow' | 'filter'; readonly flags: readonly ShadowFlag[] };
  /** The kinds of the visible noise, texture, glass and layer blur effects in order, when one without CSS is there. */
  readonly effectOrder?: readonly string[];
  /** Property observations hidden by an unavailable normalized input family. */
  readonly unavailableProperties: ReadonlyMap<string, UnavailableReason>;
  readonly unsupported: readonly InspectUnsupportedProjection[];
}

type Context = { readonly node: NormalizedNode; readonly parent: NormalizedNode | null; readonly children: readonly NormalizedNode[]; readonly colorProfile: AvailableValue<ColorProfile> };

function projectError(message: string): never {
  throw new FigDiffError('E_PROJECT', `Inspect projection invariant: ${message}`);
}

function value<T>(input: AvailableValue<T>, render: (item: T) => string): AvailableValue<string> {
  if (input.state !== 'value') return input;
  return { state: 'value', value: render(input.value) };
}

function px(number: number): string { return `${formatCssNumber(number)}px`; }
/**
 * Figma allows a negative auto layout spacing (the items overlap); CSS refuses
 * a negative gap, so it has no CSS form. The number stays comparison evidence.
 */
export function gapValue(number: number): { readonly value: AvailableValue<string>; readonly comparisonFingerprint: string | null } {
  return number < 0
    ? { value: { state: 'unavailable', reason: 'unsupported-projection' }, comparisonFingerprint: evidenceFingerprint({ gap: number }) }
    : { value: { state: 'value', value: px(number) }, comparisonFingerprint: null };
}
function shadowLength(number: number): string { return number === 0 ? '0' : px(number); }
function numberCss(number: number): string { return formatCssNumber(number); }
function fontFamilyCss(family: string): string {
  if (/^[A-Za-z_][A-Za-z0-9_-]*$/u.test(family) &&
      !/^(?:inherit|initial|unset|revert|revert-layer|serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-serif|ui-sans-serif|ui-monospace|ui-rounded|emoji|math|fangsong)$/iu.test(family)) return family;
  return `"${family.replace(/["\\\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, character =>
    character === '"' || character === '\\' ? `\\${character}` : `\\${character.codePointAt(0)!.toString(16)} `)}"`;
}
function aspectRatioCss(ratio: { readonly x: number; readonly y: number }): string {
  if (!Number.isFinite(ratio.x) || !Number.isFinite(ratio.y) || ratio.x <= 0 || ratio.y <= 0) {
    projectError('aspect ratio must contain two positive finite dimensions');
  }
  if (ratio.x === ratio.y) return '1/1';
  // Reduce the stated decimal values exactly. Dividing floats first would
  // distinguish equivalent 4.5/3 and 3/2 targets or overflow extreme ratios.
  const decimal = (number: number): { digits: bigint; exponent: number } => {
    const [mantissa, exponent = '0'] = String(number).split('e');
    const [whole, fraction = ''] = mantissa!.split('.');
    return { digits: BigInt(`${whole}${fraction}`), exponent: Number(exponent) - fraction.length };
  };
  const x = decimal(ratio.x), y = decimal(ratio.y);
  const difference = x.exponent - y.exponent;
  const numerator = x.digits * 10n ** BigInt(Math.max(0, difference));
  const denominator = y.digits * 10n ** BigInt(Math.max(0, -difference));
  let a = numerator, b = denominator;
  while (b !== 0n) [a, b] = [b, a % b];
  const width = numerator / a, height = denominator / a;
  // A reduced numerator or denominator can exceed finite CSS-number range
  // even though both original dimensions are finite. Preserve their explicit
  // ratio rather than producing an Infinity/zero quotient.
  return Number.isFinite(Number(width)) && Number.isFinite(Number(height))
    ? `${width}/${height}` : `${numberCss(ratio.x)}/${numberCss(ratio.y)}`;
}
function edge(top: number, right: number, bottom: number, left: number): string {
  const sides = [top, right, bottom, left].map(value => value === 0 ? '0' : px(value));
  if (sides[3] === sides[1]) {
    sides.pop();
    if (sides[2] === sides[0]) {
      sides.pop();
      if (sides[1] === sides[0]) sides.pop();
    }
  }
  return sides.join(' ');
}
function measure(input: TextMeasure): string | null {
  if (input.unit === 'auto') return 'normal';
  if (input.value === null) return null;
  return input.unit === 'percent' ? `${formatCssPercentage(input.value)}%` : px(input.value);
}

function paintCss(paint: PaintInput, profile: AvailableValue<ColorProfile>): AvailableValue<string> | null {
  if (!paint.visible) return null;
  if (paint.kind === 'solid') {
    if (paint.color === null) return null;
    if (paint.blendMode !== 'normal') {
      return { state: 'unavailable', reason: 'unsupported-projection' };
    }
    return cssColor({ ...paint.color, a: paint.color.a * paint.opacity }, profile);
  }
  if (paint.kind === 'image') {
    if (paint.imageRef === null) return null;
    // Stable identity is enough only for the default fill treatment. Other
    // scale modes and paint-local opacity/blending need additional CSS
    // declarations that this projection cannot state faithfully yet.
    if (
      (paint.scaleMode !== null && paint.scaleMode !== 'fill') ||
      paint.opacity !== 1 ||
      paint.blendMode !== 'normal'
    ) {
      return { state: 'unavailable', reason: 'unsupported-projection' };
    }
    return { state: 'value', value: `url("figma-image:${paint.imageRef}")` };
  }
  // Gradient kind and geometry are developer-visible. The two adapters do not
  // yet share a format-neutral geometry, so a directionless linear-gradient
  // would be a false statement (and would hide transform-only changes).
  return { state: 'unavailable', reason: 'unsupported-projection' };
}

function bindingTargetIndex(target: string, candidates: readonly string[]): number {
  return candidates.findIndex(
    (candidate) => target === candidate || target.startsWith(`${candidate}[`),
  );
}

function variableFor(
  node: NormalizedNode,
  field: InspectInputField | undefined,
  targets: readonly string[],
): AvailableValue<readonly ProjectedVariable[]> {
  if (field === undefined) return { state: 'absent' };
  const bindings = node.inspectInput.boundVariables;
  if (bindings.state !== 'value') return bindings;
  const selected = bindings.value
    .filter((entry) => entry.field === field && bindingTargetIndex(entry.target, targets) !== -1)
    .sort((left, right) => {
      const targetOrder = bindingTargetIndex(left.target, targets)
        - bindingTargetIndex(right.target, targets);
      return targetOrder
        || compareCodePoints(left.target, right.target)
        || compareCodePoints(left.variableId, right.variableId);
    })
    .map((binding) => ({
      target: binding.target,
      variableId: binding.variableId,
      webSyntax: binding.name,
    }));
  return selected.length === 0
    ? { state: 'absent' }
    : { state: 'value', value: selected };
}

function strokeVariable(node: NormalizedNode, weightTarget: string): AvailableValue<readonly ProjectedVariable[]> {
  let weights = variableFor(node, 'strokes', [weightTarget]);
  if (weights.state === 'absent' && weightTarget !== 'weight') weights = variableFor(node, 'strokes', ['weight']);
  const paints = variableFor(node, 'strokes', ['paint']);
  if (weights.state === 'unavailable') return weights;
  if (paints.state === 'unavailable') return paints;
  const bindings = [
    ...(weights.state === 'value' ? weights.value.map(binding => ({
      ...binding, target: binding.target.replace(/^weight\.(?:top|right|bottom|left)(?=\[|$)/u, 'weight'),
    })) : []),
    ...(paints.state === 'value' ? paints.value : []),
  ];
  return bindings.length === 0 ? { state: 'absent' } : { state: 'value', value: bindings };
}

export function propertyMapKey(property: Pick<InspectProperty, 'group' | 'key'>): string {
  return property.group === 'component-properties'
    ? `component-properties:${property.key}`
    : property.key;
}

function add(
  properties: InspectProperty[],
  node: NormalizedNode,
  key: string,
  rendered: AvailableValue<string>,
  options: {
    readonly target?: string;
    readonly bindingField?: InspectInputField;
    readonly bindingTargets?: readonly string[];
    readonly variable?: AvailableValue<readonly ProjectedVariable[]>;
    readonly comparisonFingerprint?: string | null;
    readonly comparisonIdentity?: AvailableValue<string>;
  } = {},
): void {
  const target = options.target ?? key;
  const definition = inspectPropertyDefinition(key);
  if (definition === undefined) projectError(`unregistered property ${JSON.stringify(key)}`);
  properties.push({
    key,
    displayName: key,
    group: definition.group,
    order: definition.order,
    value: rendered,
    variable: options.variable ?? variableFor(node, options.bindingField, options.bindingTargets ?? [target]),
    comparisonFingerprint: options.comparisonFingerprint ?? null,
    comparisonIdentity: options.comparisonIdentity ?? { state: 'absent' },
  });
}

/**
 * The node-level gradient evidence covers the fills and the strokes together,
 * so it is used only for a gradient whose handles are not typed: the typed
 * handles keep the geometry with its own paint.
 */
function gradientEvidence(paints: readonly PaintInput[]): string | undefined {
  return paints.some((paint) => paint.kind.startsWith('gradient-') && paint.gradientHandles === undefined)
    ? 'gradient-paint' : undefined;
}

function propertyFingerprint(
  node: NormalizedNode,
  input: unknown,
  feature?: string,
): string {
  const evidence = feature === undefined
    ? null
    : node.projectionEvidence.find((item) => item.feature === feature)?.fingerprint ?? null;
  return evidenceFingerprint({ input, evidence });
}

function componentComparisonIdentity(
  property: NormalizedComponentProperty,
): AvailableValue<string> {
  if (property.valueKey.state === 'unavailable') {
    // A swap target without a key: its digest still tells two targets apart.
    return property.targetFingerprint === undefined ? property.valueKey
      : { state: 'value', value: `${property.type}\u0000target:${property.targetFingerprint}` };
  }
  return {
    state: 'value',
    value: `${property.type}\u0000${property.valueKey.state === 'value' ? property.valueKey.value : ''}`,
  };
}

function addComponentProperty(
  properties: InspectProperty[],
  key: string,
  displayName: string,
  order: number,
  rendered: AvailableValue<string>,
  comparisonIdentity: AvailableValue<string>,
): void {
  properties.push({
    key,
    displayName,
    group: 'component-properties',
    order,
    value: rendered,
    variable: { state: 'absent' },
    comparisonFingerprint: null,
    comparisonIdentity,
  });
}

function dimension(
  mode: SizingMode,
  size: AvailableValue<{ readonly x: number; readonly y: number }>,
  axis: 'x' | 'y',
  parent: NormalizedNode | null,
): AvailableValue<string> {
  // Inspect leaves a hug axis to its content rather than declaring fit-content.
  if (mode === 'hug') return { state: 'absent' };
  if (mode === 'fill') {
    const layout = parent?.inspectInput.layout;
    if (layout === undefined || layout.state === 'absent') {
      return { state: 'unavailable', reason: 'unsupported-projection' };
    }
    if (layout.state === 'unavailable') return layout;
    if (layout.value.mode === 'none' || layout.value.mode === 'grid') {
      return { state: 'unavailable', reason: 'unsupported-projection' };
    }
    // Fill is expressed on the flex item (flex / align-self), not as a
    // percentage of the parent. 100% would ignore siblings, gaps and padding.
    return { state: 'absent' };
  }
  return value(size, (item) => px(item[axis]));
}

function effects(value: readonly EffectInput[], profile: AvailableValue<ColorProfile>, group: boolean): { readonly shadows: string[]; readonly filters: string[]; readonly backdropFilters: string[]; readonly unknownColor: boolean; readonly progressiveFilter: boolean; readonly progressiveBackdrop: boolean } {
  const shadows: string[] = [];
  const filters: string[] = [];
  const backdropFilters: string[] = [];
  let unknownColor = false;
  // A visible progressive blur has no CSS form: its property is unavailable.
  // A hidden progressive blur draws nothing and gives no record. Toggling its visibility gives one record.
  const progressiveFilter = value.some(effect => effect.visible && effect.progressive !== undefined && effect.kind === 'layer-blur');
  const progressiveBackdrop = value.some(effect => effect.visible && effect.progressive !== undefined && effect.kind === 'background-blur');
  for (const effect of value) {
    if (!effect.visible) continue;
    if (effect.kind === 'drop-shadow' || effect.kind === 'inner-shadow') {
      const offset = effect.offset ?? { x: 0, y: 0 };
      const color = cssColor(effect.color ?? { r: 0, g: 0, b: 0, a: 1 }, profile);
      if (color.state !== 'value') unknownColor = true;
      else if (group) filters.push(`drop-shadow(${shadowLength(offset.x)} ${shadowLength(offset.y)} ${shadowLength(effect.radius ?? 0)} ${color.value})`);
      else shadows.push(`${effect.kind === 'inner-shadow' ? 'inset ' : ''}${shadowLength(offset.x)} ${shadowLength(offset.y)} ${shadowLength(effect.radius ?? 0)} ${shadowLength(effect.spread ?? 0)} ${color.value}`);
    } else if (effect.progressive !== undefined) {
      // A progressive blur has no CSS form: blur() would blur the whole layer
      // evenly. The projector marks its CSS property unavailable (spec-v2 §6).
      continue;
    } else if (effect.kind === 'layer-blur') {
      // Real Plugin CSS halves the authored uniform blur radius and retains
      // the exact division digits, rather than float32 display rounding.
      filters.push(`blur(${(effect.radius ?? 0) / 2}px)`);
    } else if (effect.kind === 'background-blur') {
      backdropFilters.push(`blur(${(effect.radius ?? 0) / 2}px)`);
    }
  }
  return { shadows, filters, backdropFilters, unknownColor, progressiveFilter, progressiveBackdrop };
}

function flexAlignment(value: 'center' | 'max'): string {
  return value === 'max' ? 'flex-end' : value;
}

function selfAlignment(value: 'stretch' | 'min' | 'center' | 'max'): string {
  if (value === 'min') return 'flex-start';
  return value === 'max' ? 'flex-end' : value;
}

function projectNode(context: Context): InspectNodeProjection {
  const { node } = context;
  const input = node.inspectInput;
  const parent = context.parent;
  const properties: InspectProperty[] = [];
  const handledFeatures = new Set<string>();
  const projectedEvidence: InspectUnsupportedProjection[] = [];
  const unavailableProperties = new Map<string, UnavailableReason>();
  const markUnavailable = <T>(input: AvailableValue<T>, keys: readonly string[]): void => {
    if (input.state !== 'unavailable') return;
    keys.forEach((key) => unavailableProperties.set(key, input.reason));
  };

  // Figma's captured CSS describes hidden nodes without inventing CSS
  // visibility. Preserve the authored hide/show flag as a structural Boolean.
  markUnavailable(input.visible, ['visible']);
  const visibleBound = input.boundVariables.state === 'value' && input.boundVariables.value.some(
    binding => binding.field === 'visible' && binding.target === 'visible',
  );
  if (input.visible.state === 'value' && (!input.visible.value || visibleBound)) {
    add(properties, node, 'visible', { state: 'value', value: String(input.visible.value) },
      { target: 'visible', bindingField: 'visible' });
  }
  // Sections organize the canvas. Their own paint and dimensions are not CSS,
  // while their authored visibility remains a meaningful layer change.
  if (node.type === 'SECTION') return {
    properties: new Map(properties.map(property => [propertyMapKey(property), property])),
    unavailableProperties, unsupported: [],
  };

  // Sources retain remembered grid tracks and child placement after switching
  // layout modes. This aggregate evidence is inactive only when neither the
  // node nor its parent can currently use grid. Final typed inputs preserve
  // uncertainty from unresolved instance values that raw layout modes cannot.
  const ownGridInactive = input.layout.state === 'absent' ||
    input.layout.state === 'value' && input.layout.value.mode !== 'grid';
  const parentGridInactive = parent === null || parent.inspectInput.layout.state === 'absent' ||
    parent.inspectInput.layout.state === 'value' && parent.inspectInput.layout.value.mode !== 'grid';
  if (ownGridInactive && parentGridInactive) handledFeatures.add('grid-layout');

  markUnavailable(input.layout, ['display', 'flex-direction', 'flex-wrap', 'justify-content', 'align-items', 'align-content', 'gap', 'row-gap', 'column-gap', 'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left']);
  markUnavailable(input.sizing, ['width', 'height', 'flex', 'align-self', 'position', 'left', 'top', 'right', 'bottom']);
  markUnavailable(input.size, ['width', 'height']);
  // Position inputs have no CSS effect on a child in normal layout flow.
  // Marking them unknown on every REST node fabricates four uncertainties for
  // every addition when the response omits relativeTransform.
  if (input.sizing.state === 'unavailable') {
    markUnavailable(input.transform, ['left', 'top', 'right', 'bottom']);
  }
  const parentLayout = parent?.inspectInput.layout;
  const parentMode = parentLayout?.state === 'value' ? parentLayout.value.mode : null;
  const flexParent = parentMode === 'horizontal' || parentMode === 'vertical';

  if (input.layout.state === 'value') {
    const layout = input.layout.value;
    if (layout.mode !== 'none' && layout.mode !== 'grid') {
      const hugsWidth = input.sizing.state === 'value' && input.sizing.value.horizontal === 'hug';
      // A flex parent proves block-level flex even when child sizing is
      // unavailable. Otherwise choosing inline-flex needs both the child's
      // width sizing and whether its parent participates in flex layout.
      const display: AvailableValue<string> = flexParent ? { state: 'value', value: 'flex' }
        : input.sizing.state === 'unavailable' ? input.sizing
        : hugsWidth && parentLayout?.state === 'unavailable' ? parentLayout
        : { state: 'value', value: hugsWidth ? 'inline-flex' : 'flex' };
      add(properties, node, 'display', display);
      if (layout.mode === 'vertical') add(properties, node, 'flex-direction', { state: 'value', value: 'column' });
      if (layout.wrap === 'wrap') add(properties, node, 'flex-wrap', { state: 'value', value: 'wrap' });
      if (layout.primaryAxisAlign !== 'min') {
        add(properties, node, 'justify-content', { state: 'value', value: layout.primaryAxisAlign === 'space-between' ? 'space-between' : flexAlignment(layout.primaryAxisAlign) });
      }
      // The CSS default is stretch, so Figma's MIN alignment must be explicit.
      add(properties, node, 'align-items', { state: 'value', value: layout.counterAxisAlign === 'min' ? 'flex-start' : layout.counterAxisAlign === 'baseline' ? 'baseline' : flexAlignment(layout.counterAxisAlign) });
      const content = layout.counterAxisAlignContent;
      const distributedTracks = layout.wrap === 'wrap' && content?.state === 'value' && content.value === 'space-between';
      const unknownTracks = layout.wrap === 'wrap' && content !== undefined && content.state !== 'value';
      if (layout.wrap === 'wrap') {
        // AUTO stretches tracks only when every relevant child stretches.
        // One visible in-flow non-stretch child disproves that condition even
        // if another branch is unresolved. An empty/trimmed list proves nothing.
        const nonStretchChild = context.children.some(child => {
          const { visible, sizing } = child.inspectInput;
          return visible.state === 'value' && visible.value && sizing.state === 'value' &&
            sizing.value.positioning === 'auto' && sizing.value.align !== null &&
            sizing.value.align !== 'stretch' &&
            (layout.mode === 'horizontal' ? sizing.value.vertical : sizing.value.horizontal) !== 'fill';
        });
        if (distributedTracks) {
          add(properties, node, 'align-content', { state: 'value', value: 'space-between' });
          handledFeatures.add('wrap-alignment');
        } else if (content?.state === 'value' && content.value === 'auto' && nonStretchChild && layout.counterAxisAlign !== 'baseline') {
          add(properties, node, 'align-content', { state: 'value', value: selfAlignment(layout.counterAxisAlign) });
          handledFeatures.add('wrap-alignment');
        } else {
          unavailableProperties.set('align-content', content?.state === 'unavailable' ? content.reason : 'unsupported-projection');
        }
      }
      const mainGapVariable = variableFor(node, 'layout', ['itemSpacing']);
      const crossGapVariable = variableFor(node, 'layout', ['counterAxisSpacing']);
      const mainGap = layout.primaryAxisAlign !== 'space-between' && layout.itemSpacing !== null &&
        (layout.itemSpacing !== 0 || mainGapVariable.state === 'value');
      // SPACE_BETWEEN ignores counter spacing. A gap shorthand would still
      // impose the main gap as a cross-axis minimum, so keep its axis explicit.
      if (mainGap) add(properties, node, distributedTracks || unknownTracks
        ? layout.mode === 'horizontal' ? 'column-gap' : 'row-gap' : 'gap',
      gapValue(layout.itemSpacing!).value, { variable: mainGapVariable, comparisonFingerprint: gapValue(layout.itemSpacing!).comparisonFingerprint });
      if (unknownTracks) unavailableProperties.set(layout.mode === 'horizontal' ? 'row-gap' : 'column-gap',
        content.state === 'unavailable' ? content.reason : 'unsupported-projection');
      // Counter spacing has no effect without wrapping. Equal unbound axes
      // share the single gap declaration; distinct token targets stay separate.
      if (layout.wrap === 'wrap' && !distributedTracks && !unknownTracks && layout.counterAxisSpacing !== null &&
          (layout.counterAxisSpacing !== 0 || crossGapVariable.state === 'value' || mainGap) &&
          !(mainGap && layout.counterAxisSpacing === layout.itemSpacing &&
            mainGapVariable.state === 'absent' && crossGapVariable.state === 'absent')) {
        add(properties, node, layout.mode === 'horizontal' ? 'row-gap' : 'column-gap', gapValue(layout.counterAxisSpacing).value, { variable: crossGapVariable, comparisonFingerprint: gapValue(layout.counterAxisSpacing).comparisonFingerprint });
      }
      const paddingTargets = ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'] as const;
      const hasEdgeBinding = input.boundVariables.state === 'value' && input.boundVariables.value.some(
        (binding) => binding.field === 'layout' && paddingTargets.includes(binding.target as typeof paddingTargets[number]),
      );
      if (layout.padding.top !== 0 || layout.padding.right !== 0 || layout.padding.bottom !== 0 || layout.padding.left !== 0 || hasEdgeBinding) {
        if (hasEdgeBinding) {
          const edges = [
            ['padding-top', 'paddingTop', layout.padding.top],
            ['padding-right', 'paddingRight', layout.padding.right],
            ['padding-bottom', 'paddingBottom', layout.padding.bottom],
            ['padding-left', 'paddingLeft', layout.padding.left],
          ] as const;
          for (const [key, target, amount] of edges) {
            if (amount !== 0 || input.boundVariables.value.some((binding) => binding.field === 'layout' && binding.target === target)) {
              add(properties, node, key, { state: 'value', value: px(amount) }, { target, bindingField: 'layout' });
            }
          }
        } else {
          add(properties, node, 'padding', { state: 'value', value: edge(layout.padding.top, layout.padding.right, layout.padding.bottom, layout.padding.left) });
        }
      }
    }
  }

  if (input.aspectRatio !== undefined) {
    markUnavailable(input.aspectRatio, ['aspect-ratio']);
    if (input.aspectRatio.state === 'value') add(properties, node, 'aspect-ratio', value(input.aspectRatio, aspectRatioCss));
  }

  if (input.sizing.state === 'value') {
    const sizing = input.sizing.value;
    for (const [key, axis, mode] of [['width', 'x', sizing.horizontal], ['height', 'y', sizing.vertical]] as const) {
      const rendered = sizing.positioning === 'absolute' && mode === 'fill'
        ? { state: 'unavailable', reason: 'unsupported-projection' } as const
        : dimension(mode, input.size, axis, parent);
      if (rendered.state !== 'absent') add(properties, node, key, rendered, { bindingField: 'size' });
      else unavailableProperties.delete(key);
    }
    if (flexParent && sizing.positioning === 'auto') {
      const main = parentMode === 'horizontal' ? sizing.horizontal : sizing.vertical;
      const cross = parentMode === 'horizontal' ? sizing.vertical : sizing.horizontal;
      if (main === 'fill') add(properties, node, 'flex', { state: 'value', value: '1 0 0' });
      if (cross === 'fill') {
        add(properties, node, 'align-self', { state: 'value', value: 'stretch' });
      } else if (sizing.align !== null && sizing.align !== 'inherit' && sizing.align !== 'stretch') {
        add(properties, node, 'align-self', { state: 'value', value: selfAlignment(sizing.align) });
      }
    } else if (sizing.positioning === 'auto' && parentLayout?.state === 'unavailable') {
      markUnavailable(parentLayout, ['flex', 'align-self']);
    }
    if (sizing.positioning === 'absolute') {
      add(properties, node, 'position', { state: 'value', value: 'absolute' });
      const transform = input.transform.state === 'value' ? input.transform.value : null;
      const simpleTransform = transform !== null && transform.m00 === 1 && transform.m11 === 1 &&
        transform.m01 === 0 && transform.m10 === 0;
      const parentSize = parent?.inspectInput.size;
      const directContainer = parent?.type !== 'GROUP' && parent?.type !== 'BOOLEAN_OPERATION';
      const positionAxis = (startKey: 'left' | 'top', endKey: 'right' | 'bottom', axis: 'x' | 'y'): void => {
        const translation = transform === null ? null : axis === 'x' ? transform.m02 : transform.m12;
        // Real Inspect captures omit an axis at exactly zero translation. CSS
        // edge selection follows the resolved geometry, not resize constraints:
        // CENTER/STRETCH/SCALE captures still choose ordinary pixel offsets.
        if (simpleTransform && directContainer && translation === 0) return;
        if (simpleTransform && input.size.state === 'value' && parentSize?.state === 'value' &&
            directContainer) {
          const opposite = parentSize.value[axis] - translation! - input.size.value[axis];
          const useEnd = opposite < translation!;
          const offset = useEnd ? opposite : translation!;
          add(properties, node, useEnd ? endKey : startKey, { state: 'value', value: offset === 0 ? '0' : px(offset) });
          return;
        }
        const reason = input.transform.state === 'unavailable' ? input.transform.reason : 'unsupported-projection';
        unavailableProperties.set(startKey, reason);
        unavailableProperties.set(endKey, reason);
        const bounds = input.absoluteBounds;
        const parentBounds = parent?.inspectInput.absoluteBounds;
        const dimension = axis === 'x' ? 'width' : 'height';
        // AABBs cannot prove a local transform (rotation, skew, and reflection
        // matter), but changes in observed geometry must not silently disappear
        // when the default REST request omits relativeTransform. Parent-relative
        // AABB evidence avoids reporting a shared world-space translation.
        const observedBounds = bounds.state !== 'value' ? bounds : {
          offset: parentBounds?.state === 'value' ? bounds.value[axis] - parentBounds.value[axis] : bounds.value[axis],
          extent: bounds.value[dimension],
          parentExtent: parentBounds?.state === 'value' ? parentBounds.value[dimension] : null,
        };
        add(properties, node, startKey, { state: 'unavailable', reason }, {
          comparisonFingerprint: evidenceFingerprint({
            translation,
            orientation: transform === null ? null : [transform.m00, transform.m01, transform.m10, transform.m11],
            size: input.size.state === 'value' ? input.size.value[axis] : input.size,
            parentSize: parentSize?.state === 'value' ? parentSize.value[axis] : parentSize ?? null,
            bounds: transform === null ? observedBounds : null,
          }),
        });
      };
      positionAxis('left', 'right', 'x');
      positionAxis('top', 'bottom', 'y');
    }
  }

  const fillKey = node.type === 'TEXT' ? 'color' : ['VECTOR', 'LINE', 'STAR', 'ELLIPSE', 'POLYGON'].includes(node.type) ? 'fill' : 'background';
  markUnavailable(input.fills, [fillKey]);
  if (input.fills.state === 'value') {
    const paints = input.fills.value.map(paint => paintCss(paint, context.colorProfile)).filter((item): item is AvailableValue<string> => item !== null);
    const unknown = paints.find((item) => item.state === 'unavailable');
    const known = paints.filter((item): item is { readonly state: 'value'; readonly value: string } => item.state === 'value');
    const hasGradient = input.fills.value.some((paint) => paint.kind.startsWith('gradient-'));
    const colorIdentity = input.fills.value.some(paint => paint.kind === 'solid' || paint.kind.startsWith('gradient-'))
      ? context.colorProfile : { state: 'absent' as const };
    if (hasGradient) handledFeatures.add('gradient-paint');
    const fingerprint = propertyFingerprint(node, {
      paints: input.fills.value,
      ...(input.fills.value.some(paint => paint.kind === 'solid' || paint.kind.startsWith('gradient-'))
        ? { colorProfile: context.colorProfile } : {}),
    }, gradientEvidence(input.fills.value));
    if (paints.length > 1) {
      add(properties, node, fillKey, { state: 'unavailable', reason: 'unsupported-projection' }, { target: 'paint', bindingField: 'fills', bindingTargets: ['paint'], comparisonFingerprint: fingerprint, comparisonIdentity: colorIdentity });
    } else if (unknown?.state === 'unavailable') {
      add(properties, node, fillKey, unknown, { target: 'paint', bindingField: 'fills', bindingTargets: ['paint'], comparisonFingerprint: fingerprint, comparisonIdentity: colorIdentity });
    } else if (known.length > 0) {
      add(properties, node, fillKey, { state: 'value', value: known.map((item) => item.value).join(', ') }, { target: 'paint', bindingField: 'fills' });
    }
  }
  markUnavailable(input.strokes, ['border', 'border-top', 'border-right', 'border-bottom', 'border-left']);
  if (input.strokes.state === 'value') {
    const stroke = input.strokes.value;
    const paints = stroke.paints.map(paint => paintCss(paint, context.colorProfile)).filter((item): item is AvailableValue<string> => item !== null);
    const first = paints[0];
    const hasGradient = stroke.paints.some((paint) => paint.kind.startsWith('gradient-'));
    if (hasGradient) handledFeatures.add('gradient-paint');
    // The captured two-part dash/gap pattern becomes a CSS dashed border.
    // CSS does not encode its lengths, so keep those as residual evidence.
    const dashed = stroke.dashPattern?.length === 2 &&
      stroke.dashPattern.every(length => Number.isFinite(length) && length > 0);
    const unsupported =
      (stroke.align !== null && stroke.align !== 'inside') ||
      (stroke.dashPattern !== null && stroke.dashPattern.length > 0 && !dashed) ||
      paints.length > 1;
    const fingerprint = propertyFingerprint(node, {
      stroke,
      ...(stroke.paints.some(paint => paint.kind === 'solid' || paint.kind.startsWith('gradient-'))
        ? { colorProfile: context.colorProfile } : {}),
    }, gradientEvidence(stroke.paints));
    const addBorder = (key: string, weight: number, variable: AvailableValue<readonly ProjectedVariable[]>): void => {
      if (weight === 0 && variable.state !== 'value') return;
      if (dashed && first !== undefined && !projectedEvidence.some(item => item.feature === 'stroke-dash-pattern')) {
        const fingerprint = evidenceFingerprint(stroke.dashPattern);
        projectedEvidence.push({ feature: 'stroke-dash-pattern', fingerprint,
          comparisonIdentity: { state: 'value', value: fingerprint } });
      }
      if (unsupported || first?.state === 'unavailable') {
        add(properties, node, key, { state: 'unavailable', reason: unsupported ? 'unsupported-projection' : first?.state === 'unavailable' ? first.reason : 'unsupported-projection' }, { variable, comparisonFingerprint: fingerprint,
          comparisonIdentity: stroke.paints.some(paint => paint.kind === 'solid' || paint.kind.startsWith('gradient-')) ? context.colorProfile : { state: 'absent' } });
      } else if (first?.state === 'value') {
        add(properties, node, key, { state: 'value', value: `${px(weight)} ${dashed ? 'dashed' : 'solid'} ${first.value}` }, { variable });
      }
    };
    if (stroke.individualWeights !== null || stroke.weight !== null) {
      const edges = ['top', 'right', 'bottom', 'left'] as const;
      const weights = edges.map(edge => stroke.individualWeights?.[edge] ?? stroke.weight!);
      const variables = edges.map(edge => strokeVariable(node, `weight.${edge}`));
      // Figma emits one border when all effective edges agree, even if the
      // archive stores independent widths. Token identities must agree too:
      // equal fallback numbers alone do not prove equal design bindings.
      const variableFingerprint = evidenceFingerprint(variables[0]);
      const uniform = weights.every(weight => weight === weights[0]) &&
        variables.slice(1).every(variable => evidenceFingerprint(variable) === variableFingerprint);
      if (uniform) addBorder('border', weights[0]!, variables[0]!);
      else edges.forEach((edge, index) => addBorder(`border-${edge}`, weights[index]!, variables[index]!));
    } else if (stroke.paints.length > 0) {
      add(properties, node, 'border', { state: 'unavailable', reason: 'unsupported-projection' }, { target: 'weight', bindingField: 'strokes', bindingTargets: ['weight', 'paint'], comparisonFingerprint: fingerprint });
    }
  }
  markUnavailable(input.cornerRadii, ['border-radius', 'border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius']);
  if (input.cornerRadii.state === 'value') {
    const radii = input.cornerRadii.value;
    // A corner token that resolves to 0px is still a binding: a swap of it
    // must reach the comparison, as for a bound zero padding or gap.
    const radiusBound = input.boundVariables.state === 'value' &&
      input.boundVariables.value.some((binding) => binding.field === 'cornerRadii');
    if (radii.topLeft || radii.topRight || radii.bottomRight || radii.bottomLeft || radiusBound) {
      if (radii.smoothing !== null && radii.smoothing !== 0) {
        // Every corner token stays attached: a swap of one corner token at the
        // same radius is a change even when the shape has no CSS form.
        add(properties, node, 'border-radius', { state: 'unavailable', reason: 'unsupported-projection' }, { target: 'uniform', bindingField: 'cornerRadii', bindingTargets: ['uniform', 'topLeft', 'topRight', 'bottomRight', 'bottomLeft'], comparisonFingerprint: evidenceFingerprint(radii) });
      } else {
        const radiusTargets = ['topLeft', 'topRight', 'bottomRight', 'bottomLeft'] as const;
        const hasEdgeBinding = input.boundVariables.state === 'value' && input.boundVariables.value.some(
          (binding) => binding.field === 'cornerRadii' && radiusTargets.includes(binding.target as typeof radiusTargets[number]),
        );
        if (hasEdgeBinding) {
          const corners = [
            ['border-top-left-radius', 'topLeft', radii.topLeft],
            ['border-top-right-radius', 'topRight', radii.topRight],
            ['border-bottom-right-radius', 'bottomRight', radii.bottomRight],
            ['border-bottom-left-radius', 'bottomLeft', radii.bottomLeft],
          ] as const;
          for (const [key, target, amount] of corners) {
            if (amount !== 0 || input.boundVariables.value.some((binding) => binding.field === 'cornerRadii' && binding.target === target)) {
              add(properties, node, key, { state: 'value', value: px(amount) }, { target, bindingField: 'cornerRadii' });
            }
          }
        } else {
          const corners = [radii.topLeft, radii.topRight, radii.bottomRight, radii.bottomLeft];
          const css = corners.every(corner => corner === corners[0]) ? px(corners[0]!)
            : corners.map(corner => corner === 0 ? '0' : px(corner)).join(' ');
          add(properties, node, 'border-radius', { state: 'value', value: css }, { target: 'uniform', bindingField: 'cornerRadii' });
        }
      }
    }
  }
  markUnavailable(input.effects, ['box-shadow', 'filter', 'backdrop-filter']);
  if (input.effects.state === 'value') {
    const group = node.type === 'GROUP';
    const rendered = effects(input.effects.value, context.colorProfile, group);
    const unsupportedShadow = input.effects.value.some((effect) =>
      effect.visible &&
      (effect.kind === 'drop-shadow' || effect.kind === 'inner-shadow') &&
      ((effect.blendMode !== null && effect.blendMode !== 'normal') ||
        // A filter drop-shadow has neither an inset nor a spread argument.
        // Incomplete group shadows cannot prove a default geometry or color.
        (group && (effect.kind === 'inner-shadow' || (effect.spread ?? 0) !== 0 ||
          effect.offset === null || effect.radius === null || effect.color === null))),
    );
    if (unsupportedShadow || rendered.unknownColor) {
      const property = group ? 'filter' : 'box-shadow';
      add(properties, node, property, { state: 'unavailable', reason: unsupportedShadow ? 'unsupported-projection' : 'unknown-color-profile' }, { variable: effectVariables(node, property), comparisonFingerprint: evidenceFingerprint({ effects: input.effects.value.filter(effect => effect.visible && (effect.kind === 'drop-shadow' || effect.kind === 'inner-shadow' || group && effect.kind === 'layer-blur')), colorProfile: context.colorProfile }), comparisonIdentity: context.colorProfile });
    } else if (rendered.shadows.length > 0) add(properties, node, 'box-shadow', { state: 'value', value: rendered.shadows.join(', ') }, { variable: effectVariables(node, 'box-shadow') });
    const groupFilterUnavailable = group && (unsupportedShadow || rendered.unknownColor);
    // A visible progressive blur makes the whole declaration unavailable; the
    // visible blurs (start radius, offsets) are its comparison evidence.
    const blurEvidence = (kind: EffectInput['kind']): string => evidenceFingerprint(input.effects.state === 'value'
      ? input.effects.value.filter(effect => effect.visible && effect.kind === kind) : null);
    // The filter functions keep their order: the ordered visible effects that
    // make the filter (a group's shadows too) are the evidence.
    const filterEffects = input.effects.value.filter(effect => effect.visible && (effect.kind === 'layer-blur' ||
      group && (effect.kind === 'drop-shadow' || effect.kind === 'inner-shadow')));
    if (rendered.progressiveFilter && !groupFilterUnavailable) add(properties, node, 'filter', { state: 'unavailable', reason: 'unsupported-projection' }, { variable: effectVariables(node, 'filter'), comparisonFingerprint: evidenceFingerprint({ effects: filterEffects,
      // Only a shadow in the filter uses a color.
      ...(filterEffects.some(effect => effect.kind !== 'layer-blur') ? { colorProfile: context.colorProfile } : {}) }) });
    else if (rendered.filters.length > 0 && !groupFilterUnavailable) add(properties, node, 'filter', { state: 'value', value: rendered.filters.join(' ') }, { variable: effectVariables(node, 'filter') });
    if (rendered.progressiveBackdrop) add(properties, node, 'backdrop-filter', { state: 'unavailable', reason: 'unsupported-projection' }, { variable: effectVariables(node, 'backdrop-filter'), comparisonFingerprint: evidenceFingerprint({ blur: blurEvidence('background-blur') }) });
    else if (rendered.backdropFilters.length > 0) add(properties, node, 'backdrop-filter', { state: 'value', value: rendered.backdropFilters.join(' ') }, { variable: effectVariables(node, 'backdrop-filter') });
  }
  markUnavailable(input.opacity, ['opacity']);
  const opacityBound = input.boundVariables.state === 'value' && input.boundVariables.value.some(
    (binding) => binding.field === 'opacity' && binding.target === 'opacity',
  );
  if (input.opacity.state === 'value' && (input.opacity.value !== 1 || opacityBound)) add(properties, node, 'opacity', { state: 'value', value: numberCss(input.opacity.value) }, { bindingField: 'opacity' });
  markUnavailable(input.blendMode, ['mix-blend-mode']);
  if (input.blendMode.state === 'value' && input.blendMode.value !== 'normal' && input.blendMode.value !== 'pass-through') add(properties, node, 'mix-blend-mode', { state: 'value', value: input.blendMode.value });
  // Real Inspect CSS never states `overflow: hidden` for a clipping frame, with
  // or without overflowing children (22 live observations, 2026-11-10); it is
  // emitted only for truncated text. The authored clip flag therefore stays a
  // structural Boolean, like hide/show, so toggling it remains a visible change.
  markUnavailable(input.clipsContent, ['clip content']);
  if (input.clipsContent.state === 'value' && input.clipsContent.value) add(properties, node, 'clip content', { state: 'value', value: 'true' });

  const typographyKeys = ['font-family', 'font-style', 'font-size', 'font-weight', 'font-variant-caps', 'font-variant-numeric', 'font-feature-settings', 'line-height', 'letter-spacing', 'text-transform', 'text-decoration', 'text-align'] as const;
  markUnavailable(input.typography, typographyKeys);
  if (input.typography.state === 'value' && input.typography.value.mixed) {
    typographyKeys.forEach((key) => unavailableProperties.set(key, 'unsupported-projection'));
  } else if (input.typography.state === 'value') {
    const typography = input.typography.value;
    const fontFeatures = typography.fontFeatures;
    if (fontFeatures === undefined || fontFeatures.state === 'unavailable') {
      const reason = fontFeatures?.reason ?? 'not-in-source-format';
      unavailableProperties.set('font-feature-settings', reason);
      unavailableProperties.set('font-variant-numeric', reason);
    } else if (fontFeatures.state === 'value' && fontFeatures.value.length > 0) {
      // Real Inspect CSS states enabled lining and tabular numerals as
      // `font-variant-numeric` keywords in this order, not as feature settings
      // (captured 2026-11-10). Other numeric figures have no captured form.
      const numericKeywords: Readonly<Record<string, string>> = { lnum: 'lining-nums', tnum: 'tabular-nums' };
      const unprovenNumeric = new Set(['onum', 'pnum', 'frac', 'afrc', 'ordn', 'zero']);
      const numeric = fontFeatures.value.filter(feature => Object.hasOwn(numericKeywords, feature.tag) || unprovenNumeric.has(feature.tag));
      if (numeric.length > 0) {
        if (numeric.every(feature => feature.enabled && Object.hasOwn(numericKeywords, feature.tag))) {
          add(properties, node, 'font-variant-numeric', { state: 'value', value: Object.keys(numericKeywords)
            .filter(tag => numeric.some(feature => feature.tag === tag)).map(tag => numericKeywords[tag]!).join(' ') });
        } else {
          add(properties, node, 'font-variant-numeric', { state: 'unavailable', reason: 'unsupported-projection' },
            { comparisonFingerprint: evidenceFingerprint([...numeric].sort((a, b) => compareCodePoints(a.tag, b.tag))) });
        }
      }
      const priority = (tag: string): number => tag === 'liga' ? 0 : tag === 'clig' ? 1 : 2;
      const features = fontFeatures.value.filter(feature => !numeric.includes(feature))
        .sort((a, b) => priority(a.tag) - priority(b.tag) || compareCodePoints(a.tag, b.tag));
      if (features.length === 0) {
        // Only numeric variants were stated.
      } else if (features.every(feature => /^[a-z0-9]{4}$/u.test(feature.tag))) {
        add(properties, node, 'font-feature-settings', { state: 'value', value: features.map(feature => `'${feature.tag}' ${feature.enabled ? 'on' : 'off'}`).join(', ') });
      } else {
        add(properties, node, 'font-feature-settings', { state: 'unavailable', reason: 'unsupported-projection' }, { comparisonFingerprint: evidenceFingerprint(features) });
      }
    }
    add(properties, node, 'font-family', { state: 'value', value: fontFamilyCss(typography.fontFamily) }, { target: 'fontFamily', bindingField: 'typography' });
    {
      const normalizedStyle = typography.fontStyle.toLowerCase();
      const cssStyle = normalizedStyle.includes('italic')
        ? 'italic'
        : normalizedStyle.includes('oblique')
          ? 'oblique'
          : /^(regular|normal|book|thin|extra ?light|ultra ?light|light|medium|semi ?bold|demi ?bold|bold|extra ?bold|ultra ?bold|black|heavy)$/u.test(normalizedStyle)
            ? 'normal' : null;
      add(
        properties,
        node,
        'font-style',
        cssStyle === null
          ? { state: 'unavailable', reason: 'unsupported-projection' }
          : { state: 'value', value: cssStyle },
        {
          target: 'fontStyle',
          bindingField: 'typography',
          bindingTargets: ['fontStyle'],
          comparisonFingerprint: cssStyle === null ? evidenceFingerprint(typography.fontStyle) : null,
        },
      );
    }
    add(properties, node, 'font-size', { state: 'value', value: px(typography.fontSize) }, { target: 'fontSize', bindingField: 'typography' });
    if (typography.fontWeight !== null) add(properties, node, 'font-weight', { state: 'value', value: numberCss(typography.fontWeight) }, { target: 'fontWeight', bindingField: 'typography' });
    else {
      // A weight token hides the number (the stored REST weight can be stale),
      // but its variable identity is evidence: a swap of the token at the same
      // stored weight must stay a visible (indeterminate) change.
      const weightVariable = variableFor(node, 'typography', ['fontWeight']);
      if (weightVariable.state === 'value') {
        add(properties, node, 'font-weight', { state: 'unavailable', reason: 'not-in-source-format' }, { variable: weightVariable });
      } else unavailableProperties.set('font-weight', 'not-in-source-format');
    }
    const lineHeight = measure(typography.lineHeight); if (lineHeight !== null) add(properties, node, 'line-height', { state: 'value', value: lineHeight }, { target: 'lineHeight', bindingField: 'typography' });
    const letterSpacingBound = input.boundVariables.state === 'value' && input.boundVariables.value.some(
      (binding) => binding.field === 'typography' && binding.target === 'letterSpacing',
    );
    const tracking = typography.letterSpacing;
    const letterSpacing = tracking.unit === 'auto' ? 'normal' : tracking.value === null ? null
      : `${formatCssTracking(tracking.unit === 'percent' ? tracking.value / 100 * typography.fontSize : tracking.value, typography.fontSize)}px`;
    if (letterSpacing !== null && (tracking.value !== 0 || letterSpacingBound)) add(properties, node, 'letter-spacing', { state: 'value', value: letterSpacing }, { target: 'letterSpacing', bindingField: 'typography' });
    if (typography.textCase === 'upper' || typography.textCase === 'lower' || typography.textCase === 'title') {
      add(properties, node, 'text-transform', { state: 'value', value: typography.textCase === 'upper' ? 'uppercase' : typography.textCase === 'lower' ? 'lowercase' : 'capitalize' });
    } else if (typography.textCase === 'small-caps' || typography.textCase === 'small-caps-forced') {
      add(properties, node, 'font-variant-caps', { state: 'value', value: typography.textCase === 'small-caps' ? 'small-caps' : 'all-small-caps' });
    }
    if (typography.textDecoration !== 'none') add(properties, node, 'text-decoration', { state: 'value', value: typography.textDecoration === 'strikethrough' ? 'line-through' : typography.textDecoration });
    if (typography.alignHorizontal !== 'left') add(properties, node, 'text-align', { state: 'value', value: typography.alignHorizontal === 'justified' ? 'justify' : typography.alignHorizontal });
  }
  if (node.text.state === 'value') add(properties, node, 'text', node.text);
  if (node.componentProperties.state === 'value') {
    for (const property of node.componentProperties.value) {
      const rendered: AvailableValue<string> = property.value.state === 'value' ? { state: 'value', value: String(property.value.value) } : property.value;
      addComponentProperty(
        properties,
        property.sourceKey,
        property.displayName,
        property.order,
        rendered,
        componentComparisonIdentity(property),
      );
    }
  }

  properties.sort((left, right) => INSPECT_KNOWN_GROUPS.indexOf(left.group) - INSPECT_KNOWN_GROUPS.indexOf(right.group) || left.order - right.order || compareCodePoints(left.displayName, right.displayName) || compareCodePoints(left.key, right.key));
  const map = new Map<string, InspectProperty>();
  for (const property of properties) {
    const mapKey = propertyMapKey(property);
    if (map.has(mapKey)) projectError(`node ${JSON.stringify(node.id)} has duplicate projected property ${JSON.stringify(mapKey)}`);
    map.set(mapKey, property);
  }
  const evidence: readonly InspectUnsupportedProjection[] = [...node.projectionEvidence, ...projectedEvidence];
  // Rule 2 lists all visible shadows (drop and inner); only a drop shadow can carry the flag.
  const visibleShadows = input.effects.state === 'value'
    ? input.effects.value.filter(effect => effect.visible && (effect.kind === 'drop-shadow' || effect.kind === 'inner-shadow')) : [];
  // The order of the visible effects without CSS (noise, texture, glass) among the visible layer blurs. Their fields
  // are adapter evidence; the diff compares this order only when the number of blurs is the same (rule 1: showing or
  // hiding a blur is one record of its CSS property).
  const orderKinds = input.effects.state === 'value'
    ? input.effects.value.filter(effect => effect.visible && ['noise', 'texture', 'glass', 'layer-blur'].includes(effect.kind)).map(effect => effect.kind) : [];
  const effectOrder = orderKinds.some(kind => kind !== 'layer-blur') ? { effectOrder: orderKinds } : {};
  const shadows = visibleShadows.length === 0 ? {} : { shadows: {
    property: node.type === 'GROUP' ? 'filter' as const : 'box-shadow' as const,
    // The key holds the CSS fields with the defaults that the CSS projection uses. REST leaves out spread 0.
    flags: visibleShadows.map(effect => ({
      key: evidenceFingerprint({
        kind: effect.kind, offset: effect.offset ?? { x: 0, y: 0 }, radius: effect.radius ?? 0, spread: effect.spread ?? 0,
        color: effect.color ?? { r: 0, g: 0, b: 0, a: 1 }, blendMode: effect.blendMode ?? 'normal',
      }),
      behind: effect.showBehind === true,
    })),
  } };
  return { properties: map, ...shadows, ...effectOrder, unavailableProperties, unsupported: evidence.filter((item) => !handledFeatures.has(item.feature)).sort((left, right) => compareCodePoints(left.feature, right.feature)).map((item) => {
    if (!isProjectionFeature(item.feature)) projectError(`node ${JSON.stringify(node.id)} has unknown projection feature ${JSON.stringify(item.feature)}`);
    const mixedFill = item.feature === 'text-mixed-styles' && input.fills.state === 'unavailable';
    const comparisonIdentity = mixedFill ? context.colorProfile
      : item.comparisonIdentity;
    return { feature: item.feature, fingerprint: mixedFill
      ? evidenceFingerprint({ fingerprint: item.fingerprint, colorProfile: context.colorProfile }) : item.fingerprint,
      ...(comparisonIdentity === undefined ? {} : { comparisonIdentity }) };
  }) };
}

/** Project every node of a complete normalized snapshot in document context. */
export function projectSnapshot(snapshot: SourceSnapshot): ReadonlyMap<string, InspectNodeProjection> {
  const byId = new Map<string, NormalizedNode>();
  const children = new Map<string, NormalizedNode[]>();
  for (const node of snapshot.nodes) {
    if (byId.has(node.id)) projectError(`snapshot has duplicate node id ${JSON.stringify(node.id)}`);
    byId.set(node.id, node);
    if (node.parentId !== null) {
      const siblings = children.get(node.parentId) ?? [];
      siblings.push(node);
      children.set(node.parentId, siblings);
    }
  }
  const nodes = new Map<string, InspectNodeProjection>();
  for (const node of snapshot.nodes) {
    const parent = node.parentId === null ? null : byId.get(node.parentId);
    if (node.parentId !== null && parent === undefined) projectError(`node ${JSON.stringify(node.id)} names absent parent ${JSON.stringify(node.parentId)}`);
    nodes.set(node.id, projectNode({ node, parent: parent ?? null, children: children.get(node.id) ?? [], colorProfile: snapshot.colorProfile }));
  }
  return nodes;
}
