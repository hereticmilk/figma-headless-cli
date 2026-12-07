// Pair-level lineage proof (spec-v2 §5). This is deliberately conservative:
// an overlapping node ID is a candidate only after the whole pair establishes
// common provenance, never evidence on its own.

import { FigDiffError } from '../errors.ts';
import type { NormalizedNode } from '../normalize/model.ts';
import type { SourceSnapshot } from '../sources/snapshot.ts';
import { sameSourceIdentity, type SourceIdentityNamespace } from '../sources/ref.ts';

export type LineageEvidence =
  | { readonly kind: 'source-id'; readonly namespace: SourceIdentityNamespace }
  | { readonly kind: 'branch'; readonly mainFileKey: string }
  | {
      readonly kind: 'node-graph';
      readonly anchors: number;
      readonly comparableNodes: number;
      readonly parentMatches: number;
      readonly parentsCompared: number;
    }
  | { readonly kind: 'none' };

const NONE: LineageEvidence = { kind: 'none' };

function assertUniqueNodeIds(snapshot: SourceSnapshot, side: 'before' | 'after'): void {
  const ids = new Set<string>();
  for (const node of snapshot.nodes) {
    if (ids.has(node.id)) {
      throw new FigDiffError(
        'E_INVALID_DOCUMENT',
        `${side} snapshot has duplicate node id ${JSON.stringify(node.id)}`,
      );
    }
    ids.add(node.id);
  }
}

function comparableNodes(snapshot: SourceSnapshot): readonly NormalizedNode[] {
  return snapshot.nodes.filter(
    (node) => node.type !== 'DOCUMENT' && node.type !== 'PAGE',
  );
}

function remoteRoot(snapshot: SourceSnapshot): string | null {
  if (snapshot.source.kind !== 'remote') return null;
  if (
    snapshot.identity.kind !== 'stable' ||
    snapshot.identity.namespace !== 'figma-main-file'
  ) {
    return null;
  }
  return snapshot.branchOfFileKey ?? snapshot.identity.value;
}

function branchLineage(
  before: SourceSnapshot,
  after: SourceSnapshot,
): LineageEvidence | null {
  if (before.source.kind !== 'remote' || after.source.kind !== 'remote') {
    return null;
  }
  if (sameSourceIdentity(before.identity, after.identity)) return null;
  const beforeRoot = remoteRoot(before);
  const afterRoot = remoteRoot(after);
  return beforeRoot !== null && beforeRoot === afterRoot
    ? { kind: 'branch', mainFileKey: beforeRoot }
    : null;
}

function nodeGraphLineage(
  before: SourceSnapshot,
  after: SourceSnapshot,
): LineageEvidence {
  // It is a cross-format inference only, and source identity/branch has already
  // been considered by the caller.
  if (before.source.kind === after.source.kind) return NONE;
  const beforeNodes = comparableNodes(before);
  const afterNodes = comparableNodes(after);
  const smaller = Math.min(beforeNodes.length, afterNodes.length);
  if (smaller < 3) return NONE;

  const afterById = new Map(afterNodes.map((node) => [node.id, node]));
  const anchors = beforeNodes.filter((node) => afterById.get(node.id)?.type === node.type);
  const anchorCount = anchors.length;
  if (smaller <= 20 && anchorCount !== smaller) return NONE;
  if (smaller > 20 && anchorCount < Math.max(20, Math.ceil(smaller * 0.8))) {
    return NONE;
  }

  let parentsCompared = 0;
  let parentMatches = 0;
  for (const beforeNode of anchors) {
    const afterNode = afterById.get(beforeNode.id)!;
    if (beforeNode.parentId !== null && afterNode.parentId !== null) {
      parentsCompared += 1;
      if (beforeNode.parentId === afterNode.parentId) parentMatches += 1;
    }
  }
  if (smaller > 20 && (parentsCompared === 0 || parentMatches / parentsCompared < 0.9)) {
    return NONE;
  }
  return {
    kind: 'node-graph',
    anchors: anchorCount,
    comparableNodes: smaller,
    parentMatches,
    parentsCompared,
  };
}

/** Determine provenance in the exact priority and thresholds of spec-v2 §5. */
export function inferLineage(
  before: SourceSnapshot,
  after: SourceSnapshot,
): LineageEvidence {
  assertUniqueNodeIds(before, 'before');
  assertUniqueNodeIds(after, 'after');
  if (sameSourceIdentity(before.identity, after.identity)) {
    // `sameSourceIdentity` proved both identities stable, so this narrowing is
    // sound and avoids exposing a value in the `none` variant.
    if (before.identity.kind === 'stable') {
      return { kind: 'source-id', namespace: before.identity.namespace };
    }
  }
  return branchLineage(before, after) ?? nodeGraphLineage(before, after);
}
