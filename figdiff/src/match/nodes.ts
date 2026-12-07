// Deterministic node pairing after pair-level lineage is proved (spec-v2 §5).

import type { NormalizedNode } from '../normalize/model.ts';
import type { SourceSnapshot } from '../sources/snapshot.ts';
import { inferLineage, type LineageEvidence } from './lineage.ts';

export type MatchedBy = 'id' | 'definition-key' | null;

export interface NodeMatch {
  readonly before: NormalizedNode | null;
  readonly after: NormalizedNode | null;
  readonly matchedBy: MatchedBy;
}

export interface NodeMatchResult {
  readonly lineage: LineageEvidence;
  /** Every before node occurs once, followed by added after-only nodes. */
  readonly matches: readonly NodeMatch[];
}

function definitionKey(node: NormalizedNode): string | null {
  if (node.type !== 'COMPONENT' && node.type !== 'COMPONENT_SET') return null;
  return node.definitionKey.state === 'value' ? node.definitionKey.value : null;
}

function uniqueDefinitionNodes(
  nodes: readonly NormalizedNode[],
): ReadonlyMap<string, NormalizedNode> {
  const candidates = new Map<string, NormalizedNode | null>();
  for (const node of nodes) {
    const key = definitionKey(node);
    if (key === null) continue;
    candidates.set(key, candidates.has(key) ? null : node);
  }
  return new Map(
    [...candidates].filter((entry): entry is [string, NormalizedNode] => entry[1] !== null),
  );
}

/**
 * Exact IDs may pair only under established lineage. Remaining definition
 * nodes can use a unique published key; instances never enter that fallback.
 */
export function matchNodes(
  before: SourceSnapshot,
  after: SourceSnapshot,
): NodeMatchResult {
  const lineage = inferLineage(before, after);
  const afterById = new Map(after.nodes.map((node) => [node.id, node]));
  const unmatchedAfter = new Set(after.nodes);
  const matches: NodeMatch[] = [];
  // Branch IDs are trusted because the committed real main/branch capture in
  // test/fixtures/branch-pair satisfies the spec-v2 §5 acceptance gate: every
  // node ID survives branching with its type and parent intact.
  const idAllowed =
    lineage.kind === 'source-id' ||
    lineage.kind === 'branch' ||
    lineage.kind === 'node-graph';

  for (const beforeNode of before.nodes) {
    const afterNode = idAllowed ? afterById.get(beforeNode.id) : undefined;
    if (afterNode !== undefined) {
      unmatchedAfter.delete(afterNode);
      matches.push({ before: beforeNode, after: afterNode, matchedBy: 'id' });
    } else {
      matches.push({ before: beforeNode, after: null, matchedBy: null });
    }
  }

  const unmatchedBefore = matches
    .map((match, index) => ({ match, index }))
    .filter(({ match }) => match.after === null);
  // Uniqueness is a property of the complete snapshots, not of the residue
  // left after ID matching. Otherwise an ID-matched duplicate can make the
  // remaining occurrence look unique and create an ambiguous fallback pair.
  const beforeDefinitions = uniqueDefinitionNodes(before.nodes);
  const afterDefinitions = uniqueDefinitionNodes(after.nodes);
  for (const { match, index } of unmatchedBefore) {
    const key = definitionKey(match.before!);
    const afterNode = key === null ? undefined : afterDefinitions.get(key);
    if (
      key !== null &&
      afterNode !== undefined &&
      unmatchedAfter.has(afterNode) &&
      beforeDefinitions.get(key) === match.before
    ) {
      matches[index] = {
        before: match.before,
        after: afterNode,
        matchedBy: 'definition-key',
      };
      unmatchedAfter.delete(afterNode);
    }
  }
  for (const afterNode of after.nodes) {
    if (unmatchedAfter.has(afterNode)) {
      matches.push({ before: null, after: afterNode, matchedBy: null });
    }
  }
  return { lineage, matches };
}
