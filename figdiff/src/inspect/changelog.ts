import { compareCodePoints } from '../normalize/model.ts';
import { escapeSingleLine, quoteBreadcrumbPathWithPlaces, quoteSingleLine } from './escape.ts';
import { compareArrays, INSPECT_KNOWN_GROUPS, type InspectDiff, type InspectLayerDescriptor, type InspectNodeChange, type InspectPropertyChange } from './model.ts';
import { formatInspectValue as value } from './format.ts';

function occurrence(value: { readonly index: number; readonly total: number } | null): string {
  return value === null ? '' : ` [${value.index}/${value.total}]`;
}

function layer(descriptor: InspectLayerDescriptor): string {
  return `${escapeSingleLine(descriptor.type)} ${quoteBreadcrumbPathWithPlaces(descriptor.path, descriptor.pathOccurrences)}${occurrence(descriptor.occurrence)}`;
}

function propertyOrder(left: InspectPropertyChange, right: InspectPropertyChange): number {
  if (left.group === 'projection') return right.group === 'projection' ? compareCodePoints(left.feature, right.feature) : 1;
  if (right.group === 'projection') return -1;
  return INSPECT_KNOWN_GROUPS.indexOf(left.group) - INSPECT_KNOWN_GROUPS.indexOf(right.group)
    || left.order - right.order || compareCodePoints(left.property, right.property)
    || (left.occurrence?.index ?? 0) - (right.occurrence?.index ?? 0)
    || compareCodePoints(left.propertyKey ?? '', right.propertyKey ?? '');
}

function propertyLine(property: InspectPropertyChange): string {
  if (property.group === 'projection') {
    return `  ? ${escapeSingleLine(property.feature)}: ${value(property.before, 'css')} -> ${value(property.after, 'css')}`;
  }
  const name = property.group === 'component-properties' ? quoteSingleLine(property.property) : escapeSingleLine(property.property);
  const rendered = (side: 'before' | 'after') => {
    const result = value(property[side], property.valueSyntax);
    return property.valueSyntax === 'order' && property[side].state === 'value' ? `[${result}]` : result;
  };
  return `  ${property.kind === 'indeterminate' ? '? ' : ''}${name}${occurrence(property.occurrence)}: ${rendered('before')} -> ${rendered('after')}`;
}

/** A concise, deterministic review of the same semantic changes as the diff. */
export function renderInspectChangelog(diff: InspectDiff): string {
  const changes = diff.scopes.flatMap(scope => scope.layers);
  if (changes.length === 0) return '';
  const ordered = [...changes].sort((left, right) => {
    const a = (left.after ?? left.before)!, b = (right.after ?? right.before)!;
    return compareArrays(a.path, b.path) || compareArrays(a.documentOrder, b.documentOrder)
      || compareCodePoints(left.kind, right.kind) || compareCodePoints(a.id, b.id);
  });
  const structural = new Map<string, InspectNodeChange>();
  for (const change of changes) {
    if (change.kind !== 'changed') structural.set(`${change.kind}:${(change.after ?? change.before)!.id}`, change);
  }
  const children = new Map<InspectNodeChange, InspectNodeChange[]>();
  const nested = new Set<InspectNodeChange>();
  for (const change of structural.values()) {
    const descriptor = (change.after ?? change.before)!;
    const parent = descriptor.parentId === null ? undefined : structural.get(`${change.kind}:${descriptor.parentId}`);
    if (parent !== undefined) {
      children.set(parent, [...children.get(parent) ?? [], change]);
      nested.add(change);
    }
  }
  const totals = (root: InspectNodeChange): { descendants: number; review: number } => {
    let descendants = 0, review = 0;
    const pending = [root];
    while (pending.length > 0) {
      const current = pending.pop()!;
      if (current !== root) descendants += 1;
      review += current.properties.filter(property => property.kind === 'indeterminate').length;
      pending.push(...children.get(current) ?? []);
    }
    return { descendants, review };
  };

  const lines = [
    `Changelog for ${quoteSingleLine(diff.after.name)}`,
    `${diff.summary.added} added, ${diff.summary.removed} removed, ${diff.summary.changed} changed`,
  ];
  if (diff.before.versionId !== null && diff.after.versionId !== null) {
    lines.splice(1, 0, `Versions ${escapeSingleLine(diff.before.versionId)} -> ${escapeSingleLine(diff.after.versionId)}`);
  }
  if (diff.summary.indeterminate > 0) lines.push(`${diff.summary.indeterminate} properties need review`);

  for (const change of ordered) {
    if (nested.has(change)) continue;
    lines.push('');
    const before = change.before, after = change.after;
    if (change.kind !== 'changed') {
      const { descendants, review } = totals(change);
      const details: string[] = [];
      if (descendants > 0) details.push(`${descendants} ${change.kind} descendant${descendants === 1 ? '' : 's'}`);
      if (review > 0) details.push(`${review} propert${review === 1 ? 'y needs' : 'ies need'} review`);
      lines.push(`${change.kind === 'added' ? 'Added' : 'Removed'} ${layer((after ?? before)!)}${details.length ? ` (${details.join('; ')})` : ''}`);
      continue;
    }
    const renamed = before !== null && after !== null && before.name !== after.name;
    const moved = before !== null && after !== null && (change.matchedBy === 'id'
      ? before.parentId !== after.parentId
      : compareArrays(before.path.slice(0, -1), after.path.slice(0, -1)) !== 0);
    if (before !== null && after !== null && (renamed || moved)) {
      const action = renamed && moved ? 'Moved and renamed' : renamed ? 'Renamed' : 'Moved';
      lines.push(`${action} ${layer(before)} -> ${layer(after)}`);
    } else if (before !== null && after !== null && before.type !== after.type) {
      lines.push(`Changed ${layer(before)} -> ${layer(after)}`);
    } else {
      lines.push(`Changed ${layer((after ?? before)!)}`);
    }
    lines.push(...[...change.properties].sort(propertyOrder).map(propertyLine));
  }
  return `${lines.join('\n')}\n`;
}
