// Pure semantic comparison of two complete snapshots (spec-v2 §§4–6).

import { FigDiffError } from '../errors.ts';
import type { LineageEvidence } from '../match/lineage.ts';
import { matchNodes, type NodeMatch } from '../match/nodes.ts';
import { compareCodePoints, isWebVariableSyntax, type AvailableValue, type NormalizedComponentProperty, type NormalizedNode } from '../normalize/model.ts';
import { describeSource, type SourceSnapshot } from '../sources/snapshot.ts';
import { projectSnapshot, propertyMapKey, type InspectNodeProjection, type InspectProperty } from './project.ts';
import { inspectPropertyDefinition } from './project-registry.ts';
import { reconcilePropertyFamilies } from './compare-properties.ts';
import { renderTokenValue } from './effect-variables.ts';
import type {
  DisplayOccurrence,
  InspectDiff,
  InspectKnownGroup,
  InspectKnownPropertyChange,
  InspectLayerDescriptor,
  InspectNodeChange,
  InspectProjectionChange,
  InspectScopeChange,
} from './model.ts';
import { INSPECT_KNOWN_GROUPS, childOrderLabels, childOrderValue, compareArrays, compareDescriptor } from './model.ts';

interface SnapshotIndex {
  readonly nodes: ReadonlyMap<string, NormalizedNode>;
  readonly children: ReadonlyMap<string | null, readonly NormalizedNode[]>;
  readonly order: ReadonlyMap<string, readonly number[]>;
  readonly descendants: ReadonlyMap<string, number>;
  readonly scopes: ReadonlyMap<string, string | null>;
  readonly scopeOccurrences: ReadonlyMap<string, DisplayOccurrence | null>;
  readonly layerOccurrences: ReadonlyMap<string, DisplayOccurrence | null>;
}

function invariant(detail: string): never {
  throw new FigDiffError('E_PROJECT', `Inspect diff invariant: ${detail}`);
}

function compareNodeOrder(
  index: Pick<SnapshotIndex, 'order'>,
  left: NormalizedNode,
  right: NormalizedNode,
): number {
  return compareArrays(index.order.get(left.id)!, index.order.get(right.id)!) || compareCodePoints(left.id, right.id);
}

function isScopeNode(node: NormalizedNode): boolean {
  return node.type === 'COMPONENT' || node.type === 'COMPONENT_SET' || node.type === 'INSTANCE';
}

function isFrame(node: NormalizedNode): boolean {
  return node.type === 'FRAME';
}

function buildIndex(snapshot: SourceSnapshot): SnapshotIndex {
  const nodes = new Map<string, NormalizedNode>();
  const children = new Map<string | null, NormalizedNode[]>();
  for (const node of snapshot.nodes) {
    if (nodes.has(node.id)) invariant(`snapshot has duplicate node id ${JSON.stringify(node.id)}`);
    nodes.set(node.id, node);
    const entries = children.get(node.parentId) ?? [];
    entries.push(node);
    children.set(node.parentId, entries);
  }
  for (const node of snapshot.nodes) {
    if (node.parentId !== null && !nodes.has(node.parentId)) {
      invariant(`node ${JSON.stringify(node.id)} names absent parent ${JSON.stringify(node.parentId)}`);
    }
  }
  for (const entries of children.values()) {
    entries.sort((left, right) => left.childIndex - right.childIndex || compareCodePoints(left.id, right.id));
  }

  const order = new Map<string, readonly number[]>();
  const descendants = new Map<string, number>();
  const visiting = new Set<string>();
  const visit = (node: NormalizedNode, path: readonly number[]): number => {
    if (visiting.has(node.id)) invariant(`snapshot contains a parent cycle at ${JSON.stringify(node.id)}`);
    if (order.has(node.id)) invariant(`node ${JSON.stringify(node.id)} is reachable by more than one parent`);
    visiting.add(node.id);
    order.set(node.id, path);
    let count = 0;
    for (const child of children.get(node.id) ?? []) {
      count += 1 + visit(child, [...path, child.childIndex]);
    }
    visiting.delete(node.id);
    descendants.set(node.id, count);
    return count;
  };
  const roots = children.get(null) ?? [];
  for (const root of roots) {
    visit(root, root.type === 'DOCUMENT' ? [] : [root.childIndex]);
  }
  if (order.size !== nodes.size) invariant('snapshot has no document-rooted tree');

  const scopes = new Map<string, string | null>();
  const scopeFor = (node: NormalizedNode): string | null => {
    const cached = scopes.get(node.id);
    if (cached !== undefined) return cached;
    const ancestors: NormalizedNode[] = [];
    let current: NormalizedNode | null = node;
    while (current !== null) {
      ancestors.push(current);
      current = current.parentId === null ? null : nodes.get(current.parentId)!;
    }
    const nearestDeveloperScope = ancestors.find(isScopeNode);
    if (nearestDeveloperScope !== undefined) {
      scopes.set(node.id, nearestDeveloperScope.id);
      return nearestDeveloperScope.id;
    }
    const rootToNode = [...ancestors].reverse();
    const pageIndex = rootToNode.findIndex((entry) => entry.type === 'PAGE');
    if (pageIndex !== -1) {
      const topFrame = rootToNode.slice(pageIndex + 1).find(isFrame);
      const resolved = topFrame?.id ?? rootToNode[pageIndex]!.id;
      scopes.set(node.id, resolved);
      return resolved;
    }
    // DOCUMENT itself has no PAGE ancestor. Retaining the root as its scope
    // keeps the complete snapshot indexed without inventing a synthetic node.
    scopes.set(node.id, rootToNode[0]?.id ?? node.id);
    return rootToNode[0]?.id ?? node.id;
  };
  for (const node of snapshot.nodes) scopeFor(node);

  const scopeOccurrences = occurrences(
    snapshot.nodes.filter((node) => scopes.get(node.id) === node.id),
    (node) => node.breadcrumb.join('\u0000'),
    { nodes, order },
  );
  const layerOccurrences = occurrences(
    snapshot.nodes,
    (node) => {
      const scopeId = scopes.get(node.id) ?? '';
      const scope = nodes.get(scopeId);
      const relativePath = scope === undefined
        ? node.breadcrumb
        : node.breadcrumb.slice(scope.breadcrumb.length);
      return `${scopeId}\u0000${node.type}\u0000${relativePath.join('\u0000')}`;
    },
    { nodes, order },
  );
  return { nodes, children, order, descendants, scopes, scopeOccurrences, layerOccurrences };
}

/** Insertions and removals do not reorder the children retained in a container. */
function childOrderChange(
  match: NodeMatch,
  before: SnapshotIndex,
  after: SnapshotIndex,
  byBefore: ReadonlyMap<string, NodeMatch>,
): InspectKnownPropertyChange | null {
  if (match.before === null || match.after === null) return null;
  const retained = (before.children.get(match.before.id) ?? []).filter(child =>
    byBefore.get(child.id)?.after?.parentId === match.after!.id);
  if (retained.length < 2) return null;
  const originalIds = retained.map(child => child.id);
  const afterToBefore = new Map(retained.map(child => [byBefore.get(child.id)!.after!.id, child.id]));
  const currentIds = (after.children.get(match.after.id) ?? []).flatMap(child => {
    const id = afterToBefore.get(child.id);
    return id === undefined ? [] : [id];
  });
  if (compareArrays(originalIds, currentIds) === 0) return null;
  // Before-side labels keep identical names distinguishable across the reorder.
  // A simultaneous rename remains independently represented by the child change.
  const labels = childOrderLabels(before.children.get(match.before.id) ?? []);
  const value = (ids: readonly string[]) => childOrderValue(ids.map(id => labels.get(id)!));
  return {
    kind: 'changed', group: 'structure', property: 'child order', propertyKey: null,
    occurrence: null, order: 0, valueSyntax: 'order',
    before: value(originalIds), after: value(currentIds),
  };
}

function occurrences(
  nodes: readonly NormalizedNode[],
  key: (node: NormalizedNode) => string,
  index: Pick<SnapshotIndex, 'nodes' | 'order'>,
): ReadonlyMap<string, DisplayOccurrence | null> {
  const groups = new Map<string, NormalizedNode[]>();
  for (const node of nodes) {
    const group = groups.get(key(node)) ?? [];
    group.push(node);
    groups.set(key(node), group);
  }
  const result = new Map<string, DisplayOccurrence | null>();
  for (const group of groups.values()) {
    group.sort((left, right) => compareNodeOrder(index, left, right));
    if (group.length === 1) result.set(group[0]!.id, null);
    else group.forEach((node, position) => result.set(node.id, { index: position + 1, total: group.length }));
  }
  return result;
}

/** For each breadcrumb segment, the place of that ancestor among its siblings with the same name, or null. */
function pathOccurrences(index: SnapshotIndex, node: NormalizedNode, labels?: SnapshotIndex): readonly (DisplayOccurrence | null)[] | undefined {
  const chain: NormalizedNode[] = [];
  for (let n: NormalizedNode | undefined = node; n !== undefined; n = n.parentId === null ? undefined : index.nodes.get(n.parentId)) {
    chain.unshift(n);
  }
  if (chain.length !== node.breadcrumb.length) return undefined;
  const result = node.breadcrumb.map((_segment, i): DisplayOccurrence | null => {
    const a = chain[i]!;
    if (a.id === node.id) return null;
    // The after side numbers a frame that the before snapshot has by its before place (as childOrderLabels does), so a
    // reorder of same-name frames does not give two equal paths.
    const own = labels?.nodes.get(a.id);
    const src = own !== undefined && labels !== undefined ? labels : index;
    const at = own ?? a;
    const same = (src.children.get(at.parentId) ?? []).filter((c) => c.name === at.name);
    return same.length < 2 ? null : { index: same.findIndex((c) => c.id === at.id) + 1, total: same.length };
  });
  return result.some((item) => item !== null) ? result : undefined;
}

function descriptor(
  index: SnapshotIndex,
  node: NormalizedNode | null,
  occurrence: ReadonlyMap<string, DisplayOccurrence | null>,
  labels?: SnapshotIndex,
): InspectLayerDescriptor | null {
  if (node === null) return null;
  return {
    id: node.id,
    parentId: node.parentId,
    type: node.type,
    name: node.name,
    path: node.breadcrumb,
    ...((occurrences) => occurrences === undefined ? {} : { pathOccurrences: occurrences })(pathOccurrences(index, node, labels)),
    documentOrder: index.order.get(node.id)!,
    occurrence: occurrence.get(node.id) ?? null,
  };
}

function unavailable(reason: 'unresolved-variable' | 'unsupported-projection'): AvailableValue<string> {
  return { state: 'unavailable', reason };
}

function valuesEqual(left: AvailableValue<string>, right: AvailableValue<string>): boolean {
  return left.state === right.state && (left.state !== 'value' || left.value === (right as { value: string }).value);
}

function componentProperty(
  node: NormalizedNode | null,
  property: InspectProperty,
): NormalizedComponentProperty | null {
  if (node?.componentProperties.state !== 'value') return null;
  return node.componentProperties.value.find((entry) => entry.sourceKey === property.key) ?? null;
}

function valueSyntax(
  beforeNode: NormalizedNode | null,
  afterNode: NormalizedNode | null,
  before: InspectProperty | null,
  after: InspectProperty | null,
): 'css' | 'quoted' | 'boolean' {
  const property = after ?? before!;
  if (property.group === 'structure' && (property.key === 'visible' || property.key === 'clip content')) return 'boolean';
  if (property.group === 'content') return 'quoted';
  if (property.group !== 'component-properties') return 'css';
  const source = componentProperty(afterNode, property) ?? componentProperty(beforeNode, property);
  return source?.type === 'boolean' ? 'boolean' : 'quoted';
}

function propertyOccurrence(
  projection: InspectNodeProjection | null,
  property: InspectProperty | null,
): DisplayOccurrence | null {
  if (projection === null || property === null || property.group !== 'component-properties') return null;
  const matching = [...projection.properties.values()]
    .filter((candidate) => candidate.group === property.group && candidate.displayName === property.displayName)
    .sort((left, right) => left.order - right.order || compareCodePoints(left.key, right.key));
  if (matching.length < 2) return null;
  const position = matching.findIndex((candidate) => candidate.key === property.key);
  return position === -1 ? null : { index: position + 1, total: matching.length };
}

function compareProperty(
  beforeNode: NormalizedNode | null,
  afterNode: NormalizedNode | null,
  before: InspectProperty | null,
  after: InspectProperty | null,
  beforeProjection: InspectNodeProjection | null,
  afterProjection: InspectNodeProjection | null,
  crossFormat: boolean,
): InspectKnownPropertyChange | null {
  const sample = after ?? before!;
  const missingValue = (
    node: NormalizedNode | null,
    projection: InspectNodeProjection | null,
    property: InspectProperty,
  ): AvailableValue<string> => {
    const reason = projection?.unavailableProperties.get(propertyMapKey(property));
    if (reason !== undefined) return { state: 'unavailable', reason };
    if (property.group === 'structure' && property.key === 'visible' && node !== null) {
      const visible = node.inspectInput.visible;
      return visible.state === 'value' ? { state: 'value', value: String(visible.value) } : visible;
    }
    if (property.group === 'structure' && property.key === 'clip content' && node !== null) {
      // Only a clipping layer projects the flag; the other side of a toggle
      // states its own known Boolean instead of an absent declaration.
      const clips = node.inspectInput.clipsContent;
      return clips.state === 'value' ? { state: 'value', value: String(clips.value) } : clips;
    }
    if (property.group === 'component-properties' && node?.componentProperties.state === 'unavailable') {
      return node.componentProperties;
    }
    if (property.group === 'content' && property.key === 'text' && node?.text.state === 'unavailable') {
      return node.text;
    }
    return { state: 'absent' };
  };
  const beforeValue = before?.value ?? missingValue(beforeNode, beforeProjection, sample);
  const afterValue = after?.value ?? missingValue(afterNode, afterProjection, sample);
  const beforeVariable = before?.variable ?? { state: 'absent' };
  const afterVariable = after?.variable ?? { state: 'absent' };
  const beforeIdentity = before?.comparisonIdentity ?? { state: 'absent' };
  const afterIdentity = after?.comparisonIdentity ?? { state: 'absent' };
  const variableEvidenceAvailable = beforeVariable.state !== 'unavailable' && afterVariable.state !== 'unavailable';
  const variableIdentity = (variable: InspectProperty['variable']): string | null =>
    variable.state === 'value'
      ? variable.value.map((item) => `${item.target}\u0000${crossFormat ? item.webSyntax : item.variableId}`).join('\u0001')
      : null;
  // Local exports name library assets or local GUIDs; REST names opaque
  // VariableIDs, sometimes after resolving a library alias. Different strings
  // across these namespaces do not prove a binding change. Resolved CSS is
  // still compared below. Fully resolved WEB names are comparable across
  // formats; otherwise only same-format identity changes are observable.
  const comparableVariables = !crossFormat || [beforeVariable, afterVariable].every(variable =>
    variable.state !== 'value' || variable.value.every(item => item.webSyntax !== null && isWebVariableSyntax(item.webSyntax)));
  // A token can keep its source identity while its explicit WEB syntax changes.
  // Missing/invalid syntax on either side is metadata availability, not a rename.
  const knownSyntaxChanged = !crossFormat && beforeVariable.state === 'value' && afterVariable.state === 'value' &&
    beforeVariable.value.some((left, index) => {
      const right = afterVariable.value[index];
      return right !== undefined && left.target === right.target && left.variableId === right.variableId &&
        left.webSyntax !== null && right.webSyntax !== null &&
        isWebVariableSyntax(left.webSyntax) && isWebVariableSyntax(right.webSyntax) && left.webSyntax !== right.webSyntax;
    });
  const variableChanged = comparableVariables && variableEvidenceAvailable &&
    (variableIdentity(beforeVariable) !== variableIdentity(afterVariable) || knownSyntaxChanged);
  const identityChanged =
    beforeIdentity.state !== 'unavailable' &&
    afterIdentity.state !== 'unavailable' &&
    !valuesEqual(beforeIdentity, afterIdentity);
  const variableUnresolved = variableChanged && [beforeVariable, afterVariable].some(
    (variable) => variable.state === 'value' && variable.value.some(
      (item) => item.webSyntax === null || !isWebVariableSyntax(item.webSyntax),
    ),
  );
  // A missing token name cannot erase an observed CSS value change (including
  // an added or removed declaration). Only a pure reference change needs an
  // indeterminate record when its display metadata is unavailable.
  const resolvedChange = beforeValue.state !== 'unavailable' && afterValue.state !== 'unavailable'
    && !valuesEqual(beforeValue, afterValue);
  if (variableUnresolved && !resolvedChange) {
    return {
      kind: 'indeterminate', group: sample.group, property: sample.displayName,
      propertyKey: sample.group === 'component-properties' ? sample.key : null,
      occurrence: propertyOccurrence(afterProjection, after) ?? propertyOccurrence(beforeProjection, before), order: sample.order, valueSyntax: valueSyntax(beforeNode, afterNode, before, after),
      before: unavailable('unresolved-variable'), after: unavailable('unresolved-variable'),
    };
  }
  if (beforeValue.state === 'unavailable' || afterValue.state === 'unavailable') {
    // Two missing observations normally carry no evidence that this named
    // property changed. Typed comparison fingerprints are the exception: they
    // let unsupported gradients/image configuration remain attached to their
    // concrete property without leaking raw values to the renderer.
    if (beforeValue.state === 'unavailable' && afterValue.state === 'unavailable') {
      const leftFingerprint = before?.comparisonFingerprint ?? null;
      const rightFingerprint = after?.comparisonFingerprint ?? null;
      if (!variableChanged && !identityChanged && (
        crossFormat ||
        leftFingerprint === rightFingerprint ||
        (leftFingerprint === null && rightFingerprint === null)
      )) return null;
    }
    return {
      kind: 'indeterminate', group: sample.group, property: sample.displayName,
      propertyKey: sample.group === 'component-properties' ? sample.key : null,
      occurrence: propertyOccurrence(afterProjection, after) ?? propertyOccurrence(beforeProjection, before), order: sample.order, valueSyntax: valueSyntax(beforeNode, afterNode, before, after),
      before: beforeValue, after: afterValue,
    };
  }
  if (!variableChanged && !identityChanged && valuesEqual(beforeValue, afterValue)) return null;
  const tokenValue = (
    node: NormalizedNode | null,
    projected: InspectProperty | null,
    resolved: AvailableValue<string>,
  ): AvailableValue<string> => {
    if (!variableChanged || variableUnresolved || projected?.variable.state !== 'value') return resolved;
    const references = projected.variable.value;
    if (references.length === 0) return resolved;
    if (resolved.state !== 'value') {
      // The resolved value is absent, but the token identity is fully proven.
      // Render the bare references so a pure retarget stays observable.
      const rendered = [...references].reverse().reduce<string | null>(
        (fallback, reference) => fallback === null
          ? `var(${reference.webSyntax!})`
          : `var(${reference.webSyntax!}, ${fallback})`,
        null,
      );
      return { state: 'value', value: rendered! };
    }
    return renderTokenValue(node, projected.key, resolved.value, references);
  };
  const renderedBefore = tokenValue(beforeNode, before, beforeValue);
  const renderedAfter = tokenValue(afterNode, after, afterValue);
  // A change the renderer could not print on either side would silently count
  // toward the summary; keep it visible as an explicit indeterminate record.
  const kind = renderedBefore.state !== 'value' && renderedAfter.state !== 'value'
    ? ('indeterminate' as const)
    : ('changed' as const);
  return {
    kind, group: sample.group, property: sample.displayName,
    propertyKey: sample.group === 'component-properties' ? sample.key : null,
    occurrence: propertyOccurrence(afterProjection, after) ?? propertyOccurrence(beforeProjection, before), order: sample.order, valueSyntax: valueSyntax(beforeNode, afterNode, before, after),
    before: renderedBefore, after: renderedAfter,
  };
}

function projectionChanges(
  before: InspectNodeProjection | null,
  after: InspectNodeProjection | null,
  crossFormat: boolean,
): readonly InspectProjectionChange[] {
  const beforeByFeature = new Map(before?.unsupported.map((item) => [item.feature, item]) ?? []);
  const afterByFeature = new Map(after?.unsupported.map((item) => [item.feature, item]) ?? []);
  const features = [...new Set([...beforeByFeature.keys(), ...afterByFeature.keys()])].sort(compareCodePoints);
  return features.flatMap((feature) => {
    const left = beforeByFeature.get(feature);
    const right = afterByFeature.get(feature);
    const identityChanged = left?.comparisonIdentity?.state === 'value' && right?.comparisonIdentity?.state === 'value'
      && left.comparisonIdentity.value !== right.comparisonIdentity.value;
    if (
      !identityChanged && ((crossFormat && before !== null && after !== null) ||
      (left !== undefined && right !== undefined && left.fingerprint === right.fingerprint))
    ) return [];
    return [{
      kind: 'indeterminate' as const,
      group: 'projection' as const,
      feature,
      before: left === undefined ? { state: 'absent' } : unavailable('unsupported-projection'),
      after: right === undefined ? { state: 'absent' } : unavailable('unsupported-projection'),
    }];
  });
}

function unavailableProperty(key: string, reason: Extract<AvailableValue<never>, { state: 'unavailable' }>['reason']): InspectProperty {
  const definition = inspectPropertyDefinition(key);
  if (definition === undefined) invariant(`unavailable projection names unregistered property ${JSON.stringify(key)}`);
  return {
    key,
    displayName: key,
    group: definition.group,
    order: definition.order,
    value: { state: 'unavailable', reason },
    variable: { state: 'absent' },
    comparisonFingerprint: null,
    comparisonIdentity: { state: 'absent' },
  };
}

function properties(
  beforeNode: NormalizedNode | null,
  afterNode: NormalizedNode | null,
  before: InspectNodeProjection | null,
  after: InspectNodeProjection | null,
  crossFormat: boolean,
) {
  const reconciled = reconcilePropertyFamilies([
    { node: beforeNode, projection: before }, { node: afterNode, projection: after },
  ]);
  before = reconciled[0]!.projection;
  after = reconciled[1]!.projection;
  const byKey = new Map<string, { before: InspectProperty | null; after: InspectProperty | null }>();
  for (const [key, property] of before?.properties ?? []) byKey.set(key, { before: property, after: null });
  for (const [key, property] of after?.properties ?? []) {
    const present = byKey.get(key);
    byKey.set(key, { before: present?.before ?? null, after: property });
  }
  for (const [key, reason] of before?.unavailableProperties ?? []) {
    const present = byKey.get(key);
    if (present?.before == null) byKey.set(key, { before: unavailableProperty(key, reason), after: present?.after ?? null });
  }
  for (const [key, reason] of after?.unavailableProperties ?? []) {
    const present = byKey.get(key);
    if (present?.after == null) byKey.set(key, { before: present?.before ?? null, after: unavailableProperty(key, reason) });
  }
  if (beforeNode?.text.state === 'unavailable' && byKey.get('text')?.before == null) {
    const present = byKey.get('text');
    byKey.set('text', { before: unavailableProperty('text', beforeNode.text.reason), after: present?.after ?? null });
  }
  if (afterNode?.text.state === 'unavailable' && byKey.get('text')?.after == null) {
    const present = byKey.get('text');
    byKey.set('text', { before: present?.before ?? null, after: unavailableProperty('text', afterNode.text.reason) });
  }
  const known: InspectKnownPropertyChange[] = [...byKey.values()]
    .map(({ before: left, after: right }) => compareProperty(beforeNode, afterNode, left, right, before, after, crossFormat))
    .filter((item): item is InspectKnownPropertyChange => item !== null)
    .sort((left, right) =>
      groupOrder(left.group) - groupOrder(right.group) || left.order - right.order ||
      compareCodePoints(left.property, right.property) || compareCodePoints(left.propertyKey ?? '', right.propertyKey ?? ''),
    );
  const flagged = shadowFlagChange(before, after);
  if (flagged !== null) {
    // CSS does not state the flag: the property of the shadows becomes one record for review.
    const at = known.findIndex((change) => change.property === flagged && change.propertyKey === null);
    if (at !== -1) known[at] = { ...known[at]!, kind: 'indeterminate' };
    else {
      const definition = inspectPropertyDefinition(flagged)!;
      known.push({
        kind: 'indeterminate', group: definition.group, property: flagged, propertyKey: null, occurrence: null,
        order: definition.order, valueSyntax: 'css',
        before: unavailable('unsupported-projection'), after: unavailable('unsupported-projection'),
      });
      known.sort((left, right) =>
        groupOrder(left.group) - groupOrder(right.group) || left.order - right.order ||
        compareCodePoints(left.property, right.property) || compareCodePoints(left.propertyKey ?? '', right.propertyKey ?? ''));
    }
  }
  const projected = [...projectionChanges(before, after, crossFormat)];
  if (!projected.some((change) => change.feature === 'effects') && effectOrderChanged(before, after)) {
    projected.push({ kind: 'indeterminate', group: 'projection', feature: 'effects',
      before: unavailable('unsupported-projection'), after: unavailable('unsupported-projection') });
    projected.sort((left, right) => compareCodePoints(left.feature, right.feature));
  }
  return [...known, ...projected];
}

/**
 * The order of the visible effects without CSS among the visible layer blurs changed (for example, a swap of a blur and
 * a noise). Only with the same number of blurs on both sides: showing or hiding a blur is one record of its CSS
 * property (rule 1).
 */
function effectOrderChanged(before: InspectNodeProjection | null, after: InspectNodeProjection | null): boolean {
  const left = before?.effectOrder ?? [];
  const right = after?.effectOrder ?? [];
  if (left.length === 0 || right.length === 0) return false;
  const blurs = (kinds: readonly string[]) => kinds.filter((kind) => kind === 'layer-blur').length;
  if (blurs(left) !== blurs(right)) return false;
  return left.length !== right.length || left.some((kind, i) => kind !== right[i]);
}

/**
 * Rule 2(b): when a visible drop shadow on either side is shown behind the node
 * (showShadowBehindNode, which CSS does not state), any change of the ordered list of the visible shadows (CSS fields
 * and flags) makes their property one record for review. Simple, and it never loses a change. Returns the property.
 */
function shadowFlagChange(before: InspectNodeProjection | null, after: InspectNodeProjection | null): string | null {
  const left = before?.shadows?.flags ?? [];
  const right = after?.shadows?.flags ?? [];
  const property = after?.shadows?.property ?? before?.shadows?.property;
  if (property === undefined || ![...left, ...right].some((shadow) => shadow.behind)) return null;
  const same = left.length === right.length &&
    left.every((shadow, i) => shadow.key === right[i]!.key && shadow.behind === right[i]!.behind);
  return same ? null : property;
}

function groupOrder(group: InspectKnownGroup): number {
  return INSPECT_KNOWN_GROUPS.indexOf(group);
}

function matchedByAfter(matches: readonly NodeMatch[]): ReadonlyMap<string, NodeMatch> {
  return new Map(matches.filter((match) => match.after !== null).map((match) => [match.after!.id, match]));
}

function matchedByBefore(matches: readonly NodeMatch[]): ReadonlyMap<string, NodeMatch> {
  return new Map(matches.filter((match) => match.before !== null).map((match) => [match.before!.id, match]));
}

function scopePair(
  beforeIndex: SnapshotIndex,
  afterIndex: SnapshotIndex,
  beforeScope: NormalizedNode | null,
  afterScope: NormalizedNode | null,
  byBefore: ReadonlyMap<string, NodeMatch>,
  byAfter: ReadonlyMap<string, NodeMatch>,
): { readonly before: InspectLayerDescriptor | null; readonly after: InspectLayerDescriptor | null; readonly key: string } {
  if (afterScope !== null) {
    const match = byAfter.get(afterScope.id);
    const matchingBefore = match?.before ?? null;
    if (matchingBefore !== null && beforeIndex.scopes.get(matchingBefore.id) === matchingBefore.id) {
      return {
        before: descriptor(beforeIndex, matchingBefore, beforeIndex.scopeOccurrences),
        after: descriptor(afterIndex, afterScope, afterIndex.scopeOccurrences, beforeIndex),
        // Node IDs contain ':' themselves, so the compound key needs the same
        // unambiguous separator the other compound keys use.
        key: `matched\u0000${matchingBefore.id}\u0000${afterScope.id}`,
      };
    }
    return { before: null, after: descriptor(afterIndex, afterScope, afterIndex.scopeOccurrences, beforeIndex), key: `after\u0000${afterScope.id}` };
  }
  if (beforeScope !== null) {
    const match = byBefore.get(beforeScope.id);
    const matchingAfter = match?.after ?? null;
    if (matchingAfter !== null && afterIndex.scopes.get(matchingAfter.id) === matchingAfter.id) {
      return {
        before: descriptor(beforeIndex, beforeScope, beforeIndex.scopeOccurrences),
        after: descriptor(afterIndex, matchingAfter, afterIndex.scopeOccurrences, beforeIndex),
        key: `matched\u0000${beforeScope.id}\u0000${matchingAfter.id}`,
      };
    }
    return { before: descriptor(beforeIndex, beforeScope, beforeIndex.scopeOccurrences), after: null, key: `before\u0000${beforeScope.id}` };
  }
  invariant('a changed layer has no scope');
}

function nodeChanged(match: NodeMatch): boolean {
  const before = match.before!;
  const after = match.after!;
  const parentChanged = match.matchedBy === 'definition-key'
    // Definition keys can pair components from unrelated documents, where raw
    // node and parent IDs have different namespaces. Compare their semantic
    // parent paths instead of reporting every such pair as a move.
    ? compareArrays(before.breadcrumb.slice(0, -1), after.breadcrumb.slice(0, -1)) !== 0
    : before.parentId !== after.parentId;
  return before.name !== after.name || parentChanged || before.type !== after.type;
}

interface UnrepresentedSubtree {
  readonly id: string;
  readonly reason: 'not-in-source-format' | 'unsupported-projection';
}

/**
 * An incomplete expansion cannot prove that an unmatched child was absent.
 * Evidence belongs to the precise missing branch parent, so a nearer matched
 * complete container still proves ordinary additions within its own subtree.
 */
function unrepresentedInstance(
  node: NormalizedNode,
  present: SnapshotIndex,
  missing: SnapshotIndex,
  byPresent: ReadonlyMap<string, NodeMatch>,
  missingSide: 'before' | 'after',
  allowImplicitEmptyInstance: boolean,
): UnrepresentedSubtree | null {
  let parentId = node.parentId;
  while (parentId !== null) {
    const parent = present.nodes.get(parentId);
    if (parent === undefined) invariant(`node ${JSON.stringify(node.id)} has absent ancestor`);
    const match = byPresent.get(parentId);
    const missingNode = match?.[missingSide] ?? null;
    if (missingNode !== null) {
      if (missingNode.projectionEvidence.some(item => item.feature === 'instance-subtree')) {
        return { id: parent.id, reason: 'unsupported-projection' };
      }
      // Older local snapshots did not state expansion completeness. Retain
      // their narrow cross-format fallback only for completely empty instances.
      return allowImplicitEmptyInstance && parent.type === 'INSTANCE' && missingNode.type === 'INSTANCE' &&
        missing.descendants.get(missingNode.id) === 0
        ? { id: parent.id, reason: 'not-in-source-format' }
        : null;
    }
    parentId = parent.parentId;
  }
  return null;
}

interface UnrepresentedCount {
  readonly count: number;
  readonly reason: UnrepresentedSubtree['reason'];
}

function instanceSubtreeChange(before: UnrepresentedCount | undefined, after: UnrepresentedCount | undefined): InspectProjectionChange {
  const observed = (count: number): AvailableValue<string> => ({ state: 'value', value: `${count} node${count === 1 ? '' : 's'}` });
  return {
    kind: 'indeterminate', group: 'projection', feature: 'instance-subtree',
    before: after === undefined ? observed(before!.count) : { state: 'unavailable', reason: after.reason },
    after: before === undefined ? observed(after!.count) : { state: 'unavailable', reason: before.reason },
  };
}

/** Build the complete semantic diff from two already-loaded normalized snapshots. */
export function createInspectDiff(before: SourceSnapshot, after: SourceSnapshot): InspectDiff {
  return createInspectDiffWithProjections(before, after, projectSnapshot(before), projectSnapshot(after));
}

/** Internal seam for a merge's consistently grouped three-way projections. */
export function createInspectDiffWithProjections(
  before: SourceSnapshot,
  after: SourceSnapshot,
  beforeProjection: ReadonlyMap<string, InspectNodeProjection>,
  afterProjection: ReadonlyMap<string, InspectNodeProjection>,
): InspectDiff {
  const beforeIndex = buildIndex(before);
  const afterIndex = buildIndex(after);
  const matching = matchNodes(before, after);
  const byBefore = matchedByBefore(matching.matches);
  const byAfter = matchedByAfter(matching.matches);
  const groups = new Map<string, { pair: ReturnType<typeof scopePair>; layers: InspectNodeChange[] }>();
  const crossFormat = before.source.kind !== after.source.kind;
  const unrepresented = new Set<NodeMatch>();
  const instanceCountsBefore = new Map<string, UnrepresentedCount>();
  const instanceCountsAfter = new Map<string, UnrepresentedCount>();
  for (const match of matching.matches) {
    let boundary: UnrepresentedSubtree | null = null;
    let counts: Map<string, UnrepresentedCount> | null = null;
    if (match.before === null && match.after !== null) {
      boundary = unrepresentedInstance(match.after, afterIndex, beforeIndex, byAfter, 'before', crossFormat && before.source.kind === 'local');
      counts = instanceCountsAfter;
    } else if (match.after === null && match.before !== null) {
      boundary = unrepresentedInstance(match.before, beforeIndex, afterIndex, byBefore, 'after', crossFormat && after.source.kind === 'local');
      counts = instanceCountsBefore;
    }
    if (boundary !== null && counts !== null) {
      unrepresented.add(match);
      counts.set(boundary.id, { count: (counts.get(boundary.id)?.count ?? 0) + 1, reason: boundary.reason });
    }
  }

  for (const match of matching.matches) {
    if (unrepresented.has(match)) continue;
    const beforeNode = match.before;
    const afterNode = match.after;
    const propertyChanges = [...properties(
      beforeNode, afterNode,
      beforeNode === null ? null : beforeProjection.get(beforeNode.id) ?? null,
      afterNode === null ? null : afterProjection.get(afterNode.id) ?? null,
      crossFormat,
    )];
    const orderChange = childOrderChange(match, beforeIndex, afterIndex, byBefore);
    if (orderChange !== null) propertyChanges.unshift(orderChange);
    if (beforeNode !== null && afterNode !== null) {
      const observedBefore = instanceCountsBefore.get(beforeNode.id);
      const observedAfter = instanceCountsAfter.get(afterNode.id);
      if (observedBefore !== undefined || observedAfter !== undefined) {
        const previous = propertyChanges.findIndex(change => change.group === 'projection' && change.feature === 'instance-subtree');
        if (previous !== -1) propertyChanges.splice(previous, 1);
        propertyChanges.push(instanceSubtreeChange(observedBefore, observedAfter));
      }
    }
    const kind = beforeNode === null ? 'added' : afterNode === null ? 'removed' : 'changed';
    if (
      beforeNode !== null && afterNode !== null &&
      !nodeChanged(match) && propertyChanges.length === 0
    ) continue;
    const beforeScopeNode = beforeNode === null ? null : beforeIndex.nodes.get(beforeIndex.scopes.get(beforeNode.id)!)!;
    const afterScopeNode = afterNode === null ? null : afterIndex.nodes.get(afterIndex.scopes.get(afterNode.id)!)!;
    const pair = scopePair(beforeIndex, afterIndex, beforeScopeNode, afterScopeNode, byBefore, byAfter);
    const change: InspectNodeChange = {
      kind,
      before: descriptor(beforeIndex, beforeNode, beforeIndex.layerOccurrences),
      after: descriptor(afterIndex, afterNode, afterIndex.layerOccurrences, beforeIndex),
      beforeScope: descriptor(beforeIndex, beforeScopeNode, beforeIndex.scopeOccurrences),
      afterScope: descriptor(afterIndex, afterScopeNode, afterIndex.scopeOccurrences, beforeIndex),
      matchedBy: match.matchedBy,
      descendantsBefore: beforeNode === null ? 0 : beforeIndex.descendants.get(beforeNode.id)!,
      descendantsAfter: afterNode === null ? 0 : afterIndex.descendants.get(afterNode.id)!,
      properties: propertyChanges,
    };
    const group = groups.get(pair.key) ?? { pair, layers: [] };
    group.layers.push(change);
    groups.set(pair.key, group);
  }

  const scopes: InspectScopeChange[] = [...groups.values()]
    .map(({ pair, layers }) => ({
      before: pair.before,
      after: pair.after,
      layers: layers.sort((left, right) => compareDescriptor(left.after ?? left.before, right.after ?? right.before)),
    }))
    .sort((left, right) => compareDescriptor(left.after ?? left.before, right.after ?? right.before));
  const allLayers = scopes.flatMap((scope) => scope.layers);
  const allProperties = allLayers.flatMap((layer) => layer.properties);
  const summary = {
    added: allLayers.filter((layer) => layer.kind === 'added').length,
    removed: allLayers.filter((layer) => layer.kind === 'removed').length,
    changed: allLayers.filter((layer) => layer.kind === 'changed').length,
    indeterminate: allProperties.filter((property) => property.kind === 'indeterminate').length,
    propertiesChanged: allProperties.filter((property) => property.kind === 'changed').length,
  };
  return {
    before: describeSource(before),
    after: describeSource(after),
    lineage: matching.lineage as LineageEvidence,
    complete: summary.indeterminate === 0,
    scopes,
    summary,
  };
}
