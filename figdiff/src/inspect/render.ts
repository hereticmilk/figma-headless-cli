// Pure git-style Inspect renderer (spec-v2 §7). It receives the intentionally
// render-complete InspectDiff and never reopens a snapshot or follows a node ID
// back into source data.

import { compareCodePoints } from '../normalize/model.ts';
import { escapeSingleLine, quoteBreadcrumbPathWithPlaces, quoteSingleLine } from './escape.ts';
import type {
  DisplayOccurrence,
  InspectDiff,
  InspectKnownGroup,
  InspectLayerDescriptor,
  InspectNodeChange,
  InspectProjectionChange,
  InspectPropertyChange,
  InspectScopeChange,
} from './model.ts';
import { INSPECT_KNOWN_GROUPS, compareArrays, compareDescriptor } from './model.ts';
import { formatInspectValue as value } from './format.ts';

type Side = 'before' | 'after';

function compareDescriptorPosition(left: InspectLayerDescriptor, right: InspectLayerDescriptor): number {
  return compareArrays(left.path, right.path)
    || compareArrays(left.documentOrder, right.documentOrder);
}

function occurrence(value: DisplayOccurrence | null): string {
  return value === null ? '' : ` [${value.index}/${value.total}]`;
}

function path(descriptor: InspectLayerDescriptor, root: InspectLayerDescriptor | null): string {
  if (root !== null && descriptor.id === root.id) return '<root>';
  const inside = root !== null && descriptor.path.length >= root.path.length && root.path.every(
    (segment, index) => descriptor.path[index] === segment,
  );
  const from = inside ? root.path.length : 0;
  return quoteBreadcrumbPathWithPlaces(descriptor.path.slice(from), descriptor.pathOccurrences?.slice(from));
}

function layerSide(descriptor: InspectLayerDescriptor, root: InspectLayerDescriptor | null): string {
  return `${escapeSingleLine(descriptor.type)} ${path(descriptor, root)}${occurrence(descriptor.occurrence)}`;
}

function sameDescriptor(left: InspectLayerDescriptor | null, right: InspectLayerDescriptor | null): boolean {
  return left !== null && right !== null && left.id === right.id;
}

function sideRoot(change: InspectNodeChange, scope: InspectScopeChange, side: Side): InspectLayerDescriptor | null {
  const scopeRoot = scope[side];
  const layerScope = change[`${side}Scope`];
  // A cross-scope move uses full file-root paths on both sides. An add/remove
  // has one side only and remains relative to that side's scope.
  if (change.before !== null && change.after !== null && (
    !sameDescriptor(scope.before, change.beforeScope) || !sameDescriptor(scope.after, change.afterScope)
  )) return null;
  return scopeRoot !== null && sameDescriptor(scopeRoot, layerScope) ? scopeRoot : null;
}

function layerHeader(change: InspectNodeChange, scope: InspectScopeChange): string {
  const before = change.before;
  const after = change.after;
  if (before === null) return `layer /dev/null -> ${layerSide(after!, sideRoot(change, scope, 'after'))}`;
  if (after === null) return `layer ${layerSide(before, sideRoot(change, scope, 'before'))} -> /dev/null`;
  const beforeSide = layerSide(before, sideRoot(change, scope, 'before'));
  const afterSide = layerSide(after, sideRoot(change, scope, 'after'));
  return beforeSide === afterSide ? `layer ${afterSide}` : `layer ${beforeSide} -> ${afterSide}`;
}

function propertyName(property: Extract<InspectPropertyChange, { group: InspectKnownGroup }>): string {
  if (property.group === 'component-properties') {
    return `${quoteSingleLine(property.property)}${occurrence(property.occurrence)}`;
  }
  return escapeSingleLine(property.property);
}

function declaration(property: Extract<InspectPropertyChange, { group: InspectKnownGroup }>, side: Side): string {
  const rendered = `${propertyName(property)}: ${value(property[side], property.valueSyntax)}`;
  return property.group === 'structure' || property.group === 'content' || property.group === 'component-properties'
    ? rendered
    : `${rendered};`;
}

function compareProperties(left: InspectPropertyChange, right: InspectPropertyChange): number {
  if (left.group === 'projection') {
    if (right.group !== 'projection') return 1;
    return compareCodePoints(left.feature, right.feature);
  }
  if (right.group === 'projection') {
    return -1;
  }
  return left.order - right.order
    || compareCodePoints(left.property, right.property)
    || (left.occurrence?.index ?? 0) - (right.occurrence?.index ?? 0)
    || compareCodePoints(left.propertyKey ?? '', right.propertyKey ?? '');
}

function renderKnownGroup(group: InspectKnownGroup, properties: readonly InspectPropertyChange[]): readonly string[] {
  const lines: string[] = [];
  for (const property of properties) {
    if (property.group !== group) continue;
    if (property.kind === 'indeterminate') {
      lines.push(`? ${propertyName(property)}: ${value(property.before, property.valueSyntax)} -> ${value(property.after, property.valueSyntax)}`);
    } else {
      if (property.before.state === 'value') lines.push(`- ${declaration(property, 'before')}`);
      if (property.after.state === 'value') lines.push(`+ ${declaration(property, 'after')}`);
    }
  }
  return lines.length === 0 ? [] : [`@@ ${group} @@`, ...lines];
}

function renderProjection(properties: readonly InspectPropertyChange[]): readonly string[] {
  const changes = properties.filter((property): property is InspectProjectionChange => property.group === 'projection');
  if (changes.length === 0) return [];
  return [
    '@@ projection @@',
    ...changes.map((change) => `? ${escapeSingleLine(change.feature)}: ${value(change.before, 'css')} -> ${value(change.after, 'css')}`),
  ];
}

interface RenderSubtrees {
  readonly roots: ReadonlySet<InspectNodeChange>;
  readonly descendants: ReadonlySet<InspectNodeChange>;
}

function subtreeRoots(scopes: readonly InspectScopeChange[]): RenderSubtrees {
  const candidates = scopes.flatMap((scope) => scope.layers)
    .filter((change) => change.kind === 'added' || change.kind === 'removed');
  const roots = new Set<InspectNodeChange>();
  const descendants = new Set<InspectNodeChange>();
  const byKey = new Map<string, InspectNodeChange>();
  const key = (change: InspectNodeChange) => {
    const descriptor = change.after ?? change.before;
    return `${change.kind}:${descriptor?.id ?? ''}`;
  };
  for (const change of candidates) {
    if (!byKey.has(key(change))) byKey.set(key(change), change);
  }
  const children = new Map<InspectNodeChange, InspectNodeChange[]>();
  for (const change of byKey.values()) {
    const descriptor = change.after ?? change.before;
    if (descriptor === null) continue;
    const parent = descriptor.parentId === null ? undefined : byKey.get(`${change.kind}:${descriptor.parentId}`);
    if (parent !== undefined) {
      const entries = children.get(parent) ?? [];
      entries.push(change);
      children.set(parent, entries);
    }
  }
  for (const change of byKey.values()) {
    const descriptor = change.after ?? change.before;
    const parent = descriptor?.parentId === null ? undefined : byKey.get(`${change.kind}:${descriptor?.parentId ?? ''}`);
    if (parent !== undefined) continue;
    const nested: InspectNodeChange[] = [];
    const visit = (entry: InspectNodeChange) => {
      for (const child of children.get(entry) ?? []) {
        nested.push(child);
        visit(child);
      }
    };
    visit(change);
    const hidesIndeterminate = nested.some((entry) =>
      entry.properties.some((property) => property.kind === 'indeterminate'),
    );
    if (nested.length === subtreeCount(change) && !hidesIndeterminate) {
      roots.add(change);
      nested.forEach((entry) => descendants.add(entry));
    }
  }
  return { roots, descendants };
}

function collapsed(change: InspectNodeChange, subtrees: RenderSubtrees): boolean {
  return subtrees.descendants.has(change);
}

function subtreeCount(change: InspectNodeChange): number {
  return change.kind === 'added' ? change.descendantsAfter : change.descendantsBefore;
}

function isHeaderOnlyScopeRoot(change: InspectNodeChange, scope: InspectScopeChange): boolean {
  return change.properties.length === 0
    && sameDescriptor(change.before, scope.before)
    && sameDescriptor(change.after, scope.after)
    && change.before?.type === change.after?.type
    && change.kind === 'changed';
}

function renderLayer(change: InspectNodeChange, scope: InspectScopeChange, subtrees: RenderSubtrees): string | null {
  if (collapsed(change, subtrees) || isHeaderOnlyScopeRoot(change, scope)) return null;
  const hunks: string[] = [];
  const properties = [...change.properties].sort(compareProperties);
  for (const group of INSPECT_KNOWN_GROUPS) {
    const rendered = renderKnownGroup(group, properties);
    if (rendered.length > 0) hunks.push(rendered.join('\n'));
  }
  const projection = renderProjection(properties);
  if (projection.length > 0) hunks.push(projection.join('\n'));
  const count = subtreeCount(change);
  if (subtrees.roots.has(change) && count > 0) hunks.push(`@@ subtree @@\n${change.kind === 'added' ? '+' : '-'} descendants: ${count}`);
  return [layerHeader(change, scope), ...hunks].join('\n\n');
}

function scopeHeader(scope: InspectScopeChange): string {
  const before = scope.before;
  const after = scope.after;
  // The places of ambiguous ancestors too, as in the layer headers (an
  // instance moved between two same-name frames had one path on both sides).
  const rendered = (descriptor: InspectLayerDescriptor) =>
    `${quoteBreadcrumbPathWithPlaces(descriptor.path, descriptor.pathOccurrences)}${occurrence(descriptor.occurrence)}`;
  if (before === null) return `diff --figma /dev/null -> ${rendered(after!)}`;
  if (after === null) return `diff --figma ${rendered(before)} -> /dev/null`;
  const beforePath = rendered(before);
  const afterPath = rendered(after);
  return beforePath === afterPath ? `diff --figma ${afterPath}` : `diff --figma ${beforePath} -> ${afterPath}`;
}

function compareScopes(left: InspectScopeChange, right: InspectScopeChange): number {
  return compareDescriptor(left.after ?? left.before, right.after ?? right.before);
}

function compareLayers(left: InspectNodeChange, right: InspectNodeChange): number {
  const kindOrder = { added: 0, removed: 1, changed: 2 } as const;
  const leftDescriptor = (left.after ?? left.before)!;
  const rightDescriptor = (right.after ?? right.before)!;
  return compareDescriptorPosition(leftDescriptor, rightDescriptor)
    || kindOrder[left.kind] - kindOrder[right.kind]
    || compareCodePoints(leftDescriptor.id, rightDescriptor.id);
}

/** Render a complete semantic diff deterministically, with no snapshot access. */
export function renderInspectDiff(diff: InspectDiff): string {
  const subtrees = subtreeRoots(diff.scopes);
  const blocks: string[] = [];
  for (const scope of [...diff.scopes].sort(compareScopes)) {
    const renderedLayers = [...scope.layers]
      .sort(compareLayers)
      .map((change) => renderLayer(change, scope, subtrees))
      .filter((layer): layer is string => layer !== null);
    const hasHeaderOnlyRoot = scope.layers.some((change) => isHeaderOnlyScopeRoot(change, scope));
    if (renderedLayers.length > 0 || hasHeaderOnlyRoot) {
      blocks.push([scopeHeader(scope), ...renderedLayers].join('\n\n'));
    }
  }
  if (blocks.length === 0) return '';
  const identity = diff.lineage.kind === 'branch'
    ? `identity branch ${escapeSingleLine(diff.lineage.mainFileKey)}`
    : diff.lineage.kind === 'node-graph'
      ? `identity node-graph ${diff.lineage.anchors}/${diff.lineage.comparableNodes} nodes, ${diff.lineage.parentMatches}/${diff.lineage.parentsCompared} parents`
      : null;
  return [...(identity === null ? [] : [identity]), ...blocks].join('\n\n') + '\n';
}
