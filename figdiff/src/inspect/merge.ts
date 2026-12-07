// Read-only three-way review. Identity is proved before node IDs are used;
// the caller supplies the shared base rather than inferring one from timestamps.
import { FigDiffError } from '../errors.ts';
import { inferLineage } from '../match/lineage.ts';
import { ABSENT, availableValue, compareCodePoints, type AvailableValue, type NormalizedNode } from '../normalize/model.ts';
import { describeSource, type InspectSourceDescriptor, type SourceSnapshot } from '../sources/snapshot.ts';
import { createInspectDiffWithProjections } from './diff.ts';
import { reconcilePropertyFamilies } from './compare-properties.ts';
import { projectSnapshot } from './project.ts';
import { childOrderLabels, childOrderValue, compareArrays, compareDescriptor, type InspectDiff, type InspectLayerDescriptor, type InspectNodeChange, type InspectPropertyChange } from './model.ts';

export type MergeChangeStatus = 'incoming' | 'target' | 'matching' | 'conflict' | 'review';

export interface MergeReviewChange {
  readonly status: MergeChangeStatus;
  readonly layer: InspectLayerDescriptor;
  /** Semantic matching key; renderers show `property` only. */
  readonly key: string;
  readonly property: string;
  readonly valueSyntax: 'css' | 'quoted' | 'boolean' | 'order';
  readonly base: AvailableValue<string>;
  readonly target: AvailableValue<string>;
  readonly incoming: AvailableValue<string>;
  readonly reason: string | null;
}

export interface MergeReview {
  readonly base: InspectSourceDescriptor;
  readonly target: InspectSourceDescriptor;
  readonly incoming: InspectSourceDescriptor;
  /** Inspect changes only; never a guarantee that a Figma merge is safe. */
  readonly changes: readonly MergeReviewChange[];
  readonly summary: Readonly<Record<MergeChangeStatus, number>>;
}

type Nodes = ReadonlyMap<string, NormalizedNode>;
type Changes = ReadonlyMap<string, InspectNodeChange>;

function byNode(diff: InspectDiff): Changes {
  return new Map(diff.scopes.flatMap(scope => scope.layers).map(change => [(change.after ?? change.before)!.id, change]));
}

function propertyKey(property: InspectPropertyChange): string {
  return property.group === 'projection' ? `projection:${property.feature}`
    : `${property.group}:${property.propertyKey ?? property.property}`;
}

function properties(change: InspectNodeChange | undefined): ReadonlyMap<string, InspectPropertyChange> {
  // Structural order needs all three child lists, not two independently
  // rendered before/after strings whose duplicate-name labels may differ.
  return new Map(change?.properties.filter(property => property.group !== 'structure' || property.property !== 'child order')
    .map(property => [propertyKey(property), property]) ?? []);
}

function descriptors(snapshot: SourceSnapshot): ReadonlyMap<string, InspectLayerDescriptor> {
  const nodes = new Map(snapshot.nodes.map(node => [node.id, node]));
  const orders = new Map<string, readonly number[]>();
  // createInspectDiff validates hierarchy/cycles before this helper is called.
  for (const node of snapshot.nodes) {
    const pending: NormalizedNode[] = [];
    let current: NormalizedNode | undefined = node;
    while (current !== undefined && !orders.has(current.id)) {
      pending.push(current);
      current = current.parentId === null ? undefined : nodes.get(current.parentId);
    }
    let order = current === undefined ? [] : orders.get(current.id)!;
    for (const ancestor of pending.reverse()) {
      order = [...order, ancestor.childIndex];
      orders.set(ancestor.id, order);
    }
  }
  const groups = new Map<string, NormalizedNode[]>();
  for (const node of snapshot.nodes) {
    const key = JSON.stringify([node.type, node.breadcrumb]);
    const group = groups.get(key) ?? [];
    group.push(node);
    groups.set(key, group);
  }
  const result = new Map<string, InspectLayerDescriptor>();
  for (const group of groups.values()) {
    group.sort((a, b) => compareArrays(orders.get(a.id)!, orders.get(b.id)!) || compareCodePoints(a.id, b.id));
    group.forEach((node, index) => result.set(node.id, {
      id: node.id, parentId: node.parentId, type: node.type, name: node.name, path: node.breadcrumb,
      documentOrder: orders.get(node.id)!, occurrence: group.length === 1 ? null : { index: index + 1, total: group.length },
    }));
  }
  return result;
}

function children(nodes: Nodes): ReadonlyMap<string, readonly string[]> {
  const groups = new Map<string, NormalizedNode[]>();
  for (const node of nodes.values()) {
    if (node.parentId === null) continue;
    const group = groups.get(node.parentId) ?? [];
    group.push(node);
    groups.set(node.parentId, group);
  }
  return new Map([...groups].map(([id, group]) => [id, group.sort((a, b) => a.childIndex - b.childIndex || compareCodePoints(a.id, b.id)).map(node => node.id)]));
}

/** IDs of containers whose surviving original children changed relative order. */
function reordered(base: Nodes, side: Nodes): ReadonlySet<string> {
  const original = children(base), current = children(side);
  const changed = new Set<string>();
  for (const [parent, ids] of original) {
    if (!side.has(parent)) continue;
    const common = new Set(ids.filter(id => side.get(id)?.parentId === parent));
    if (compareArrays(ids.filter(id => common.has(id)), (current.get(parent) ?? []).filter(id => common.has(id))) !== 0) changed.add(parent);
  }
  return changed;
}

/** Competing placement of a shared addition or a layer moved into one parent. */
function destinationPlacement(
  id: string,
  base: NormalizedNode | undefined,
  target: NormalizedNode | undefined,
  incoming: NormalizedNode | undefined,
  targetNodes: Nodes,
  incomingNodes: Nodes,
  targetOrder: ReadonlyMap<string, readonly string[]>,
  incomingOrder: ReadonlyMap<string, readonly string[]>,
): { readonly target: AvailableValue<string>; readonly incoming: AvailableValue<string> } | null {
  if (target === undefined || incoming === undefined || target.parentId === null ||
      target.parentId !== incoming.parentId || base?.parentId === target.parentId) return null;
  const parent = target.parentId;
  const common = new Set((targetOrder.get(parent) ?? []).filter(child => incomingNodes.get(child)?.parentId === parent));
  const left = (targetOrder.get(parent) ?? []).filter(child => common.has(child));
  const right = (incomingOrder.get(parent) ?? []).filter(child => common.has(child));
  // Compare relations to each shared sibling. Reordering siblings wholly on
  // one side of this layer does not change this layer's placement.
  const predecessors = (order: readonly string[]) => order.slice(0, order.indexOf(id)).sort(compareCodePoints);
  if (compareArrays(predecessors(left), predecessors(right)) === 0) return null;
  const labels = childOrderLabels((targetOrder.get(parent) ?? []).map(child => targetNodes.get(child)!));
  const value = (order: readonly string[]): AvailableValue<string> => {
    const index = order.indexOf(id);
    return childOrderValue(order.slice(Math.max(0, index - 1), index + 2).map(child => labels.get(child)!));
  };
  return { target: value(left), incoming: value(right) };
}

/** Mark ancestors touched by edits, moves, additions, removals, or reorders. */
function touched(changes: Changes, order: ReadonlySet<string>, base: Nodes, side: Nodes): ReadonlySet<string> {
  const result = new Set<string>();
  const presence = [...base.keys(), ...side.keys()].filter(id => base.has(id) !== side.has(id));
  const orderParticipants = new Set<string>();
  const original = children(base), current = children(side);
  for (const parent of order) {
    const retained = (original.get(parent) ?? []).filter(id => side.get(id)?.parentId === parent);
    const ranks = new Map(retained.map((id, index) => [id, index]));
    const ids = (current.get(parent) ?? []).filter(id => ranks.has(id));
    const minimumAfter = new Array<number>(ids.length);
    let minimum = Infinity;
    for (let index = ids.length - 1; index >= 0; index -= 1) {
      minimumAfter[index] = minimum;
      minimum = Math.min(minimum, ranks.get(ids[index]!)!);
    }
    let maximumBefore = -1;
    for (const [index, id] of ids.entries()) {
      const rank = ranks.get(id)!;
      // A changed relative relation touches both participating children. A
      // deletion on the other side must not silently erase that order edit.
      if (maximumBefore > rank || minimumAfter[index]! < rank) orderParticipants.add(id);
      maximumBefore = Math.max(maximumBefore, rank);
    }
  }
  for (const index of [base, side]) {
    const visited = new Set<string>();
    for (const id of new Set([...changes.keys(), ...order, ...orderParticipants, ...presence])) {
      let node = index.get(id);
      while (node !== undefined && !visited.has(node.id)) {
        visited.add(node.id);
        result.add(node.id);
        node = node.parentId === null ? undefined : index.get(node.parentId);
      }
    }
  }
  return result;
}

function equal(a: AvailableValue<string>, b: AvailableValue<string>): boolean {
  return a.state === 'absent' && b.state === 'absent' || a.state === 'value' && b.state === 'value' && a.value === b.value;
}

function status(target: boolean, incoming: boolean, same: boolean): MergeChangeStatus {
  return target && incoming ? same ? 'matching' : 'conflict' : target ? 'target' : 'incoming';
}

function overlaps(left: string, right: string): boolean {
  const shorthands: Readonly<Record<string, readonly string[]>> = {
    'layout:padding': ['layout:padding-top', 'layout:padding-right', 'layout:padding-bottom', 'layout:padding-left'],
    'layout:gap': ['layout:row-gap', 'layout:column-gap'],
    'style:border': ['style:border-top', 'style:border-right', 'style:border-bottom', 'style:border-left'],
    'style:border-radius': ['style:border-top-left-radius', 'style:border-top-right-radius', 'style:border-bottom-left-radius', 'style:border-bottom-right-radius'],
    'style:background': ['style:background-image'],
  };
  return shorthands[left]?.includes(right) === true || shorthands[right]?.includes(left) === true;
}

/** Concurrent individually valid moves can form a cycle when combined. */
function combinedMoveCycles(base: Nodes, target: Nodes, incoming: Nodes): ReadonlySet<string> {
  const parents = new Map<string, string | null>();
  for (const id of new Set([...target.keys(), ...incoming.keys()])) {
    const b = base.get(id), t = target.get(id), i = incoming.get(id);
    if (b !== undefined && (t === undefined || i === undefined)) continue;
    const chosen = t !== undefined && (b === undefined || t.parentId !== b.parentId) ? t : i ?? t!;
    parents.set(id, chosen.parentId);
  }
  const done = new Set<string>(), cycles = new Set<string>();
  for (const id of parents.keys()) {
    const path: string[] = [], positions = new Map<string, number>();
    let current: string | null = id;
    while (current !== null && parents.has(current) && !done.has(current)) {
      const cycleStart = positions.get(current);
      if (cycleStart !== undefined) {
        for (const member of path.slice(cycleStart)) cycles.add(member);
        break;
      }
      positions.set(current, path.length);
      path.push(current);
      current = parents.get(current)!;
    }
    for (const member of path) done.add(member);
  }
  return cycles;
}

/** Compare related remote snapshots against a caller-selected, pinned shared base. */
export function createMergeReview(base: SourceSnapshot, target: SourceSnapshot, incoming: SourceSnapshot): MergeReview {
  if ([base, target, incoming].some(snapshot => snapshot.source.kind !== 'remote') ||
      base.source.kind !== 'remote' || base.source.versionId === undefined) {
    throw new FigDiffError('E_USAGE', 'merge review requires remote sources and a base URL pinned with version-id');
  }
  for (const [a, b] of [[base, target], [base, incoming], [target, incoming]] as const) {
    const lineage = inferLineage(a, b);
    if (lineage.kind !== 'source-id' && lineage.kind !== 'branch') {
      throw new FigDiffError('E_USAGE', 'merge review requires a base, target, and incoming source from the same response-proven Figma file family');
    }
  }
  const bn = new Map(base.nodes.map(node => [node.id, node])), tn = new Map(target.nodes.map(node => [node.id, node])), ins = new Map(incoming.nodes.map(node => [node.id, node]));
  const nodeMaps = [bn, tn, ins];
  const projections = [base, target, incoming].map(snapshot => new Map(projectSnapshot(snapshot)));
  // Every pair must use the same grouping. Reconciling each pair separately
  // can leave one branch's shorthand blind to another branch's changed edge.
  for (const id of new Set([...bn.keys(), ...tn.keys(), ...ins.keys()])) {
    const reconciled = reconcilePropertyFamilies(nodeMaps.map((nodes, index) => ({
      node: nodes.get(id) ?? null, projection: projections[index]!.get(id) ?? null,
    })));
    reconciled.forEach(({ projection }, index) => {
      if (projection !== null) projections[index]!.set(id, projection);
    });
  }
  const targetDiff = createInspectDiffWithProjections(base, target, projections[0]!, projections[1]!);
  const incomingDiff = createInspectDiffWithProjections(base, incoming, projections[0]!, projections[2]!);
  const between = createInspectDiffWithProjections(target, incoming, projections[1]!, projections[2]!);
  const tc = byNode(targetDiff), ic = byNode(incomingDiff), bc = byNode(between);
  const bd = descriptors(base), td = descriptors(target), ind = descriptors(incoming);
  const to = reordered(bn, tn), io = reordered(bn, ins), bo = reordered(tn, ins);
  const tt = touched(tc, to, bn, tn), it = touched(ic, io, bn, ins);
  const moveCycles = combinedMoveCycles(bn, tn, ins);
  const childOrders = [children(bn), children(tn), children(ins)];
  const changes: MergeReviewChange[] = [];
  // A published definition key may match different node IDs in a two-way
  // Inspect diff. Merge review still has to retain their actual lifetimes.
  const presenceIds = [...new Set([...bn.keys(), ...tn.keys(), ...ins.keys()])]
    .filter(id => !bn.has(id) || !tn.has(id) || !ins.has(id));
  const candidateIds = new Set([...tc.keys(), ...ic.keys(), ...to, ...io, ...presenceIds]);
  for (const id of candidateIds) {
    const b = bn.get(id), t = tn.get(id), i = ins.get(id);
    const layer = ind.get(id) ?? td.get(id) ?? bd.get(id)!;
    const record = (key: string, property: string, baseValue: AvailableValue<string>, targetValue: AvailableValue<string>, incomingValue: AvailableValue<string>, state: MergeChangeStatus, reason: string | null = null, valueSyntax: MergeReviewChange['valueSyntax'] = 'quoted'): void => {
      changes.push({ key, property, layer, base: baseValue, target: targetValue, incoming: incomingValue, status: state, reason, valueSyntax });
    };
    const placement = destinationPlacement(id, b, t, i, tn, ins, childOrders[1]!, childOrders[2]!);
    if (placement !== null) {
      record('structure:placement', 'destination position', ABSENT, placement.target, placement.incoming, 'conflict',
        'Both sides put this layer in the same parent at different positions relative to shared siblings.', 'order');
    }
    if (b === undefined || t === undefined || i === undefined) {
      // Presence and delete/edit conflicts are node/subtree decisions; avoid
      // implying that the deleted node's individual properties can be merged.
      const present = (node: NormalizedNode | undefined) => node === undefined ? ABSENT : availableValue('present');
      const targetChanged = b === undefined ? t !== undefined : t === undefined;
      const incomingChanged = b === undefined ? i !== undefined : i === undefined;
      const deleteEdit = b !== undefined && (t === undefined && i !== undefined && it.has(id) || i === undefined && t !== undefined && tt.has(id));
      const bothAdded = b === undefined && t !== undefined && i !== undefined;
      const uncertain = [tc.get(id), ic.get(id)].some(change => change?.properties.some(p => p.kind === 'indeterminate'));
      const state = deleteEdit ? 'conflict' : bothAdded
        ? placement !== null ? 'conflict' : uncertain ? 'review' : bc.has(id) || bo.has(id) ? 'conflict' : 'matching'
        : uncertain && b === undefined ? 'review' : status(targetChanged, incomingChanged, true);
      record('structure:presence', 'layer', present(b), present(t), present(i), state,
        deleteEdit ? 'One side removes a layer or subtree that the other side edits.'
          : bothAdded && state === 'conflict' ? 'Both sides add this layer differently.'
          : state === 'review' ? 'Added content includes properties that cannot be compared completely.' : null);
      continue;
    }
    for (const field of ['name', 'type', 'parentId'] as const) {
      const targetChanged = b[field] !== t[field], incomingChanged = b[field] !== i[field];
      if (!targetChanged && !incomingChanged) continue;
      const displayed = (node: NormalizedNode) => field === 'parentId'
        ? node.parentId === null ? ABSENT : availableValue(node.breadcrumb.slice(0, -1).join(' / '))
        : node[field] === null ? ABSENT : availableValue(node[field]);
      const destructiveType = field === 'type' && (targetChanged && it.has(id) || incomingChanged && tt.has(id));
      const cycle = field === 'parentId' && moveCycles.has(id);
      record(`structure:${field}`, field === 'parentId' ? 'parent' : field, displayed(b), displayed(t), displayed(i),
        cycle || destructiveType && t.type !== i.type ? 'conflict' : status(targetChanged, incomingChanged, t[field] === i[field]),
        cycle ? 'Combining these moves would put a layer inside its own descendant.'
          : destructiveType && t.type !== i.type ? 'A layer type change overlaps edits on the other side.' : null);
    }
    if (to.has(id) || io.has(id)) {
      const common = new Set((childOrders[0]!.get(id) ?? []).filter(child => tn.get(child)?.parentId === id && ins.get(child)?.parentId === id));
      const labels = childOrderLabels((childOrders[0]!.get(id) ?? []).map(child => bn.get(child)!));
      const orders = childOrders.map(children => (children.get(id) ?? []).filter(child => common.has(child)));
      const targetChanged = compareArrays(orders[0]!, orders[1]!) !== 0;
      const incomingChanged = compareArrays(orders[0]!, orders[2]!) !== 0;
      const same = compareArrays(orders[1]!, orders[2]!) === 0;
      if (targetChanged || incomingChanged) {
        const orderValue = (side: number) => childOrderValue(orders[side]!.map(child => labels.get(child)!));
        record('structure:order', 'child order', orderValue(0), orderValue(1), orderValue(2),
          status(targetChanged, incomingChanged, same),
          targetChanged && incomingChanged && !same ? 'Both sides reorder surviving children differently.' : null, 'order');
      }
    }
    const tp = properties(tc.get(id)), ip = properties(ic.get(id)), bp = properties(bc.get(id));
    for (const key of new Set([...tp.keys(), ...ip.keys()])) {
      const left = tp.get(key), right = ip.get(key), sample = right ?? left!;
      const baseValue = left?.before ?? right!.before;
      const targetValue = left?.after ?? baseValue, incomingValue = right?.after ?? baseValue;
      const uncertain = left?.kind === 'indeterminate' || right?.kind === 'indeterminate' || bp.get(key)?.kind === 'indeterminate';
      const overlapping = left !== undefined && [...ip.keys()].some(other => overlaps(key, other)) || right !== undefined && [...tp.keys()].some(other => overlaps(key, other));
      const state = uncertain || overlapping ? 'review' : status(left !== undefined, right !== undefined,
        !bp.has(key) && equal(targetValue, incomingValue));
      const occurrence = sample.group === 'projection' || sample.occurrence === null ? '' : ` [${sample.occurrence.index}/${sample.occurrence.total}]`;
      record(key, sample.group === 'projection' ? sample.feature : `${sample.property}${occurrence}`,
        baseValue, targetValue, incomingValue, state, uncertain ? 'A source value or supported projection is unavailable; review in Figma.'
          : overlapping ? 'These edits overlap a CSS shorthand and one of its individual properties; review together in Figma.' : null,
        sample.group === 'projection' ? 'css' : sample.valueSyntax);
    }
  }
  changes.sort((a, b) => compareDescriptor(a.layer, b.layer) || compareCodePoints(a.property, b.property) || compareCodePoints(a.key, b.key));
  const summary: Record<MergeChangeStatus, number> = { incoming: 0, target: 0, matching: 0, conflict: 0, review: 0 };
  for (const change of changes) summary[change.status] += 1;
  return { base: describeSource(base), target: describeSource(target), incoming: describeSource(incoming), changes, summary };
}
