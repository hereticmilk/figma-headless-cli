import { escapeSingleLine, quoteBreadcrumbPath, quoteSingleLine } from './escape.ts';
import type { MergeReview } from './merge.ts';
import { formatInspectValue as value } from './format.ts';

/** Deterministic plain text; no raw node IDs, source JSON, or automatic writes. */
export function renderMergeReview(review: MergeReview): string {
  const { summary } = review;
  const lines = [
    `Merge review: ${quoteSingleLine(review.incoming.name)} -> ${quoteSingleLine(review.target.name)}`,
    `Versions: base ${escapeSingleLine(review.base.revision)}, target ${escapeSingleLine(review.target.revision)}, incoming ${escapeSingleLine(review.incoming.revision)}`,
    `${summary.incoming} incoming, ${summary.target} target, ${summary.matching} matching, ${summary.conflict} conflicts, ${summary.review} need review`,
    'Compares Inspect changes against the selected base. Resolve choices in Figma.',
  ];
  const labels = { incoming: 'Incoming', target: 'Target', matching: 'Matching', conflict: 'Conflict', review: 'Needs review' };
  for (const change of review.changes) {
    const occurrence = change.layer.occurrence;
    lines.push('', `${labels[change.status]}: ${escapeSingleLine(change.layer.type)} ${quoteBreadcrumbPath(change.layer.path)}${occurrence === null ? '' : ` [${occurrence.index}/${occurrence.total}]`} / ${quoteSingleLine(change.property)}`);
    lines.push(`  base: ${value(change.base, change.valueSyntax)}`,
      `  target: ${value(change.target, change.valueSyntax)}`,
      `  incoming: ${value(change.incoming, change.valueSyntax)}`);
    if (change.reason !== null) lines.push(`  ${escapeSingleLine(change.reason)}`);
  }
  return `${lines.join('\n')}\n`;
}
