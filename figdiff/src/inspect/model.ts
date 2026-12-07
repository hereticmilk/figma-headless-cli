// Public semantic result of an Inspect comparison (spec-v2 §6). This model is
// deliberately independent from snapshots so a renderer can consume one result
// without reopening a file or reconstructing parent/layout context.

import { compareCodePoints, type AvailableValue } from '../normalize/model.ts';
import type { LineageEvidence } from '../match/lineage.ts';
import type { InspectSourceDescriptor } from '../sources/snapshot.ts';

export const INSPECT_KNOWN_GROUPS = [
  'structure',
  'layout',
  'position',
  'typography',
  'style',
  'content',
  'component-properties',
] as const;

export type InspectKnownGroup = (typeof INSPECT_KNOWN_GROUPS)[number];

export interface DisplayOccurrence {
  readonly index: number;
  readonly total: number;
}

export interface InspectLayerDescriptor {
  /** Programmatic node identity. The text renderer must never print it. */
  readonly id: string;
  readonly parentId: string | null;
  readonly type: string;
  readonly name: string | null;
  readonly path: readonly string[];
  /**
   * For text output, one entry for each segment of `path`: the place of an ancestor among its siblings with the same
   * name, or null (figma-headless-cli figdiff a move between two same-name frames showed the same path on both
   * sides). It is kept apart from the names and printed outside the quotes, so a layer whose name itself ends in
   * "[1 of 2]" cannot give the same text. Matching and sorting use `path`.
   */
  readonly pathOccurrences?: readonly (DisplayOccurrence | null)[];
  /** Child-index path from the document root. */
  readonly documentOrder: readonly number[];
  readonly occurrence: DisplayOccurrence | null;
}

export interface InspectKnownPropertyChange {
  readonly kind: 'changed' | 'indeterminate';
  readonly group: InspectKnownGroup;
  /** Structural property, CSS name, or developer-facing component property name. */
  readonly property: string;
  /** Internal matching key for component properties only. */
  readonly propertyKey: string | null;
  readonly occurrence: DisplayOccurrence | null;
  readonly order: number;
  /** `order` values encode arrays of semantic name/occurrence labels as JSON. */
  readonly valueSyntax: 'css' | 'quoted' | 'boolean' | 'order';
  readonly before: AvailableValue<string>;
  readonly after: AvailableValue<string>;
}

export interface InspectProjectionChange {
  readonly kind: 'indeterminate';
  readonly group: 'projection';
  readonly feature: string;
  readonly before: AvailableValue<string>;
  readonly after: AvailableValue<string>;
}

export type InspectPropertyChange =
  | InspectKnownPropertyChange
  | InspectProjectionChange;

export interface InspectNodeChange {
  readonly kind: 'added' | 'removed' | 'changed';
  readonly before: InspectLayerDescriptor | null;
  readonly after: InspectLayerDescriptor | null;
  /** The independently derived scope on each side, not a move endpoint pair. */
  readonly beforeScope: InspectLayerDescriptor | null;
  readonly afterScope: InspectLayerDescriptor | null;
  readonly matchedBy: 'id' | 'definition-key' | null;
  /** Full subtree sizes, excluding the layer itself. */
  readonly descendantsBefore: number;
  readonly descendantsAfter: number;
  readonly properties: readonly InspectPropertyChange[];
}

export interface InspectScopeChange {
  /** A matched scope pair, or one side of an added/removed scope. */
  readonly before: InspectLayerDescriptor | null;
  readonly after: InspectLayerDescriptor | null;
  readonly layers: readonly InspectNodeChange[];
}

export interface InspectDiffSummary {
  readonly added: number;
  readonly removed: number;
  readonly changed: number;
  readonly indeterminate: number;
  readonly propertiesChanged: number;
}

export interface InspectDiff {
  readonly before: InspectSourceDescriptor;
  readonly after: InspectSourceDescriptor;
  readonly lineage: LineageEvidence;
  readonly complete: boolean;
  readonly scopes: readonly InspectScopeChange[];
  readonly summary: InspectDiffSummary;
}

export interface InspectOrderLabel {
  readonly name: string | null;
  readonly occurrence: DisplayOccurrence | null;
}

/** Stable names for an order comparison, anchored to one side's child order. */
export function childOrderLabels(children: readonly { readonly id: string; readonly name: string | null }[]): ReadonlyMap<string, InspectOrderLabel> {
  const counts = new Map<string | null, number>();
  for (const child of children) {
    const name = child.name;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const seen = new Map<string | null, number>();
  return new Map(children.map(child => {
    const name = child.name, total = counts.get(name)!;
    const index = (seen.get(name) ?? 0) + 1;
    seen.set(name, index);
    return [child.id, { name, occurrence: total > 1 ? { index, total } : null }];
  }));
}

/** The semantic payload contains display labels only, never source node IDs. */
export function childOrderValue(labels: readonly InspectOrderLabel[]): AvailableValue<string> {
  return { state: 'value', value: JSON.stringify(labels) };
}

/** Element-wise array comparison shared by the semantic diff and renderer. */
export function compareArrays(left: readonly string[] | readonly number[], right: readonly string[] | readonly number[]): number {
  const size = Math.min(left.length, right.length);
  for (let index = 0; index < size; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    const compared = typeof a === 'string' && typeof b === 'string'
      ? compareCodePoints(a, b)
      : Number(a) - Number(b);
    if (compared !== 0) return compared < 0 ? -1 : 1;
  }
  return left.length - right.length;
}

/** Deterministic descriptor order: path, document order, then invisible id. */
export function compareDescriptor(left: InspectLayerDescriptor | null, right: InspectLayerDescriptor | null): number {
  if (left === null) return right === null ? 0 : 1;
  if (right === null) return -1;
  return compareArrays(left.path, right.path)
    || compareArrays(left.documentOrder, right.documentOrder)
    || compareCodePoints(left.id, right.id);
}
