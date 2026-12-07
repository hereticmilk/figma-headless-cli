// Comparison-only CSS family reconciliation. The captured projection keeps
// its original declaration grouping; equivalent sides acquire common keys
// only when grouping differs between the observations being compared.

import { ABSENT, availableValue, compareCodePoints, type AvailableValue, type BoundVariableRef, type NormalizedNode } from '../normalize/model.ts';
import { formatCssNumber } from './format.ts';
import { inspectPropertyDefinition } from './project-registry.ts';
import { gapValue, type InspectNodeProjection, type InspectProperty } from './project.ts';

export interface PropertyObservation {
  readonly node: NormalizedNode | null;
  readonly projection: InspectNodeProjection | null;
}

const families = [
  { shorthand: 'gap', field: 'layout', members: [
    ['row-gap', 'row', 'row'], ['column-gap', 'column', 'column'],
  ] },
  { shorthand: 'padding', field: 'layout', members: [
    ['padding-top', 'paddingTop', 'top'], ['padding-right', 'paddingRight', 'right'],
    ['padding-bottom', 'paddingBottom', 'bottom'], ['padding-left', 'paddingLeft', 'left'],
  ] },
  { shorthand: 'border-radius', field: 'cornerRadii', members: [
    ['border-top-left-radius', 'topLeft', 'topLeft'], ['border-top-right-radius', 'topRight', 'topRight'],
    ['border-bottom-right-radius', 'bottomRight', 'bottomRight'], ['border-bottom-left-radius', 'bottomLeft', 'bottomLeft'],
  ] },
  { shorthand: 'border', field: 'strokes', members: [
    ['border-top', 'weight.top', 'top'], ['border-right', 'weight.right', 'right'],
    ['border-bottom', 'weight.bottom', 'bottom'], ['border-left', 'weight.left', 'left'],
  ] },
] as const;
type Family = typeof families[number];
type Member = Family['members'][number];

function gapTarget(node: NormalizedNode, axis: string): 'itemSpacing' | 'counterAxisSpacing' | null {
  const input = node.inspectInput.layout;
  if (input.state !== 'value' || input.value.mode !== 'horizontal' && input.value.mode !== 'vertical') return null;
  const main = axis === (input.value.mode === 'horizontal' ? 'column' : 'row');
  if (main) return input.value.primaryAxisAlign === 'space-between' ? null : 'itemSpacing';
  const content = input.value.counterAxisAlignContent;
  return input.value.wrap === 'wrap' && !(content?.state === 'value' && content.value === 'space-between') ? 'counterAxisSpacing' : null;
}

function gapAxesComparable(node: NormalizedNode, projection: InspectNodeProjection): boolean {
  const input = node.inspectInput.layout;
  if (input.state !== 'value' || input.value.mode !== 'horizontal' && input.value.mode !== 'vertical') return true;
  const content = input.value.counterAxisAlignContent;
  const mainKnown = input.value.primaryAxisAlign === 'space-between' || input.value.itemSpacing !== null;
  if (input.value.wrap === 'wrap' && content !== undefined && content.state !== 'value') {
    // Unknown track distribution still leaves main-axis spacing known. The
    // projector records the cross axis as unavailable, which memberProperty
    // preserves while reconciling a gap shorthand on the other observation.
    const cross = input.value.mode === 'horizontal' ? 'row-gap' : 'column-gap';
    return mainKnown && (projection.unavailableProperties.has(cross) ||
      projection.properties.get(cross)?.value.state === 'unavailable');
  }
  // A missing wrapped cross spacing cannot be guessed from the shorthand's
  // main spacing. Reconcile only when every active axis is actually stated.
  return mainKnown &&
    (input.value.wrap !== 'wrap' || content?.state === 'value' && content.value === 'space-between' || input.value.counterAxisSpacing !== null);
}

function bindings(node: NormalizedNode, family: Family, target: string): InspectProperty['variable'] {
  if (family.shorthand === 'gap') {
    const layout = node.inspectInput.layout;
    if (layout.state !== 'value') return layout;
    const axisTarget = gapTarget(node, target);
    if (axisTarget === null) return ABSENT;
    target = axisTarget;
  }
  const input = node.inspectInput.boundVariables;
  if (input.state !== 'value') return input;
  const matching = (candidate: string) => input.value.filter(binding => binding.field === family.field &&
    (binding.target === candidate || binding.target.startsWith(`${candidate}[`)));
  let selected: readonly BoundVariableRef[] = matching(target);
  if (family.field === 'cornerRadii' && selected.length === 0) selected = matching('uniform');
  if (family.field === 'strokes') {
    if (selected.length === 0) selected = matching('weight');
    selected = [...selected, ...matching('paint')];
  }
  if (selected.length === 0) return ABSENT;
  return availableValue(selected.map(binding => ({
    target: family.field === 'strokes' && binding.target.startsWith('paint') ? binding.target
      : family.field === 'strokes' ? 'weight' : family.shorthand,
    variableId: binding.variableId, webSyntax: binding.name,
  })).sort((left, right) => compareCodePoints(left.target, right.target) || compareCodePoints(left.variableId, right.variableId)));
}

function amount(node: NormalizedNode, family: Family, member: Member): AvailableValue<number> {
  if (family.field === 'layout') {
    const input = node.inspectInput.layout;
    if (input.state !== 'value') return input;
    if (input.value.mode !== 'horizontal' && input.value.mode !== 'vertical') return ABSENT;
    if (family.shorthand === 'gap') {
      const target = gapTarget(node, member[1]);
      if (target === null) return ABSENT;
      const spacing = input.value[target];
      return spacing === null ? ABSENT : availableValue(spacing);
    }
    return availableValue(input.value.padding[member[2] as 'top' | 'right' | 'bottom' | 'left']);
  }
  if (family.field === 'cornerRadii') {
    const input = node.inspectInput.cornerRadii;
    if (input.state !== 'value') return input;
    return availableValue(input.value[member[2] as 'topLeft' | 'topRight' | 'bottomRight' | 'bottomLeft']);
  }
  const input = node.inspectInput.strokes;
  if (input.state !== 'value') return input;
  const weight = input.value.individualWeights?.[member[2] as 'top' | 'right' | 'bottom' | 'left'] ?? input.value.weight;
  return weight === null ? { state: 'unavailable', reason: 'unsupported-projection' } : availableValue(weight);
}

function memberProperty(node: NormalizedNode, projection: InspectNodeProjection, family: Family, member: Member): InspectProperty {
  const [key, target] = member;
  const own = projection.properties.get(key);
  const numeric = amount(node, family, member);
  // A gap shorthand states only the main axis when it is unavailable (a
  // negative spacing): its value and evidence belong to that axis, not to an
  // axis whose spacing is not in effect or is stated by its own number.
  const shorthandIsOtherAxis = family.shorthand === 'gap' && own === undefined && numeric.state !== 'unavailable';
  const original = own ?? (shorthandIsOtherAxis && projection.properties.get(family.shorthand)?.value.state === 'unavailable'
    ? undefined : projection.properties.get(family.shorthand));
  const reason = projection.unavailableProperties.get(key) ?? projection.unavailableProperties.get(family.shorthand);
  let value: AvailableValue<string>;
  if (original?.value.state === 'unavailable') value = original.value;
  else if (reason !== undefined) value = { state: 'unavailable', reason };
  else if (numeric.state !== 'value') value = numeric;
  else if (family.shorthand === 'gap' && numeric.value < 0) value = gapValue(numeric.value).value;
  else if (family.field !== 'strokes') value = availableValue(`${formatCssNumber(numeric.value)}px`);
  else if (original !== undefined) value = original.value;
  else if (numeric.value === 0) {
    // An omitted zero edge shares the same stroke paint/style as its visible
    // siblings. Do not invent paint when the entire border is absent.
    const sibling = family.members.map(([key]) => projection.properties.get(key))
      .find(property => property?.value.state === 'value');
    value = sibling?.value.state === 'value'
      ? availableValue(sibling.value.value.replace(/^\S+(?= (?:solid|dashed) )/u, '0px')) : ABSENT;
  } else value = ABSENT;
  const definition = inspectPropertyDefinition(key)!;
  return {
    key, displayName: key, group: definition.group, order: definition.order,
    value, variable: bindings(node, family, target),
    comparisonFingerprint: original?.comparisonFingerprint ??
      (family.shorthand === 'gap' && numeric.state === 'value' ? gapValue(numeric.value).comparisonFingerprint : null),
    comparisonIdentity: original?.comparisonIdentity ?? ABSENT,
  };
}

function reconcileZeroLetterSpacing(observations: readonly PropertyObservation[]): readonly PropertyObservation[] {
  const key = 'letter-spacing';
  // Only reconcile against an observed zero declaration. Other omitted
  // typography defaults are not inferred from an absent property.
  if (!observations.some(({ projection }) => {
    const property = projection!.properties.get(key);
    return property?.value.state === 'value' && property.value.value === '0px';
  })) return observations;
  return observations.map(observation => {
    const { node, projection } = observation;
    if (projection!.properties.has(key) || projection!.unavailableProperties.has(key)) return observation;
    const typography = node!.inspectInput.typography;
    if (typography.state !== 'value' || typography.value.mixed) return observation;
    const tracking = typography.value.letterSpacing;
    if (tracking.value !== 0 || tracking.unit === 'auto' ||
        tracking.unit === 'percent' && !Number.isFinite(typography.value.fontSize)) return observation;
    const bound = node!.inspectInput.boundVariables;
    let variable: InspectProperty['variable'] = bound.state === 'value' ? ABSENT : bound;
    if (bound.state === 'value') {
      const references = bound.value.filter(binding => binding.field === 'typography' &&
        (binding.target === 'letterSpacing' || binding.target.startsWith('letterSpacing[')))
        .map(binding => ({ target: binding.target, variableId: binding.variableId, webSyntax: binding.name }))
        .sort((left, right) => compareCodePoints(left.target, right.target) || compareCodePoints(left.variableId, right.variableId));
      if (references.length > 0) variable = availableValue(references);
    }
    const definition = inspectPropertyDefinition(key)!;
    const property: InspectProperty = {
      key, displayName: key, group: definition.group, order: definition.order,
      value: availableValue('0px'), variable, comparisonFingerprint: null, comparisonIdentity: ABSENT,
    };
    return { node, projection: { ...projection!, properties: new Map([...projection!.properties, [key, property]]) } };
  });
}

/** Reconcile a pair, or the complete base/target/incoming set before merging. */
export function reconcilePropertyFamilies(observations: readonly PropertyObservation[]): readonly PropertyObservation[] {
  // Added/removed layers retain their original declaration presentation.
  if (observations.some(observation => observation.node === null || observation.projection === null)) return observations;
  let result = reconcileZeroLetterSpacing(observations);
  for (const family of families) {
    if (family.shorthand === 'gap' && result.some(({ node, projection }) => !gapAxesComparable(node!, projection!))) continue;
    const keys = [family.shorthand, ...family.members.map(member => member[0])];
    const signatures = result.map(({ projection }) => keys.filter(key =>
      projection!.properties.has(key) || projection!.unavailableProperties.has(key)).join('\0'));
    if (signatures.every(signature => signature === signatures[0])) continue;
    // A normal absent→shorthand change remains one concise declaration.
    const hasMember = result.some(({ projection }) => family.members.some(([key]) =>
      projection!.properties.has(key) || projection!.unavailableProperties.has(key)));
    const boundZeroGap = family.shorthand === 'gap' && result.some(({ projection }) => {
      const gap = projection!.properties.get('gap');
      return gap?.value.state === 'value' && gap.value.value === '0px' && gap.variable.state === 'value';
    });
    if (!hasMember && !boundZeroGap) continue;
    result = result.map(({ node, projection }) => {
      const properties = new Map(projection!.properties);
      const unavailableProperties = new Map(projection!.unavailableProperties);
      keys.forEach(key => { properties.delete(key); unavailableProperties.delete(key); });
      for (const member of family.members) {
        const property = memberProperty(node!, projection!, family, member);
        if (property.value.state !== 'absent' || property.variable.state === 'value') properties.set(property.key, property);
      }
      return { node, projection: { ...projection!, properties, unavailableProperties } };
    });
  }
  return result;
}
