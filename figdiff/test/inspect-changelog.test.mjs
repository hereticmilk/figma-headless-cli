import assert from 'node:assert/strict';
import test from 'node:test';
import { renderInspectChangelog } from '../src/inspect/changelog.ts';

const value = value => ({ state: 'value', value });
const absent = { state: 'absent' };
const unavailable = reason => ({ state: 'unavailable', reason });
const descriptor = (id, path, parentId = null, extra = {}) => ({
  id, parentId, type: 'FRAME', name: path.at(-1), path, documentOrder: [0], occurrence: null, ...extra,
});
const property = (property, before, after, extra = {}) => ({
  kind: 'changed', group: 'layout', property, propertyKey: null, occurrence: null,
  order: 0, valueSyntax: 'css', before, after, ...extra,
});
const change = (before, after, properties = [], extra = {}) => ({
  kind: before === null ? 'added' : after === null ? 'removed' : 'changed',
  before, after, beforeScope: before, afterScope: after, matchedBy: before && after ? 'id' : null,
  descendantsBefore: 0, descendantsAfter: 0, properties, ...extra,
});
function diff(layers) {
  return {
    before: { name: 'Kit', versionId: 'v1' }, after: { name: 'Kit', versionId: 'v2' },
    lineage: { kind: 'source-id' }, complete: true,
    scopes: layers.map(layer => ({ before: layer.beforeScope, after: layer.afterScope, layers: [layer] })),
    summary: {
      added: layers.filter(layer => layer.kind === 'added').length,
      removed: layers.filter(layer => layer.kind === 'removed').length,
      changed: layers.filter(layer => layer.kind === 'changed').length,
      indeterminate: layers.flatMap(layer => layer.properties).filter(p => p.kind === 'indeterminate').length,
    },
  };
}

test('changelog prints ordered design values with readable uncertainty and no internal identifiers', () => {
  const subject = descriptor('secret-node-id', ['Page', 'Card'], 'secret-parent', { occurrence: { index: 2, total: 2 } });
  const result = renderInspectChangelog(diff([change(subject, subject, [
    property('Icon', value('Search'), value('Close'), { group: 'component-properties', propertyKey: 'secret-key', valueSyntax: 'quoted', occurrence: { index: 1, total: 2 } }),
    property('opacity', value('0.5'), value('1'), { group: 'style' }),
    property('text', value('Pay\nnow'), value('Pay "later"'), { group: 'content', valueSyntax: 'quoted' }),
    property('width', value('100px'), value('120px')),
    property('color', unavailable('unresolved-variable'), value('#fff'), { group: 'style', kind: 'indeterminate', order: 1 }),
    { kind: 'indeterminate', group: 'projection', feature: 'grid-layout', before: absent, after: unavailable('unsupported-projection') },
    property('font-size', unavailable('not-in-source-format'), value('12px'), { group: 'typography', kind: 'indeterminate' }),
  ])]));
  assert.equal(result, [
    'Changelog for "Kit"', 'Versions v1 -> v2', '0 added, 0 removed, 1 changed', '3 properties need review', '',
    'Changed FRAME "Page/Card" [2/2]',
    '  width: 100px -> 120px',
    '  ? font-size: not provided by source -> 12px',
    '  opacity: 0.5 -> 1',
    '  ? color: variable name unavailable -> #fff',
    '  text: "Pay\\nnow" -> "Pay \\"later\\""',
    '  "Icon" [1/2]: "Search" -> "Close"',
    '  ? grid-layout: absent -> needs manual review', '',
  ].join('\n'));
  assert.doesNotMatch(result, /secret-|not-in-source-format|unsupported-projection|unresolved-variable/);
});

test('collapses added and removed descendants across scopes without hiding review counts or moved children', () => {
  const root = descriptor('root', ['Page', 'Added']);
  const child = descriptor('child', ['Page', 'Added', 'Child'], 'root');
  const leaf = descriptor('leaf', ['Page', 'Added', 'Child', 'Leaf'], 'child');
  const movedBefore = descriptor('existing', ['Page', 'Existing']);
  const movedAfter = descriptor('existing', ['Page', 'Added', 'Existing'], 'root');
  const removed = descriptor('gone', ['Page', 'Gone']);
  const removedLeaf = descriptor('gone-leaf', ['Page', 'Gone', 'Leaf'], 'gone');
  const review = { kind: 'indeterminate', group: 'projection', feature: 'path', before: absent, after: unavailable('unsupported-projection') };
  const result = renderInspectChangelog(diff([
    change(null, leaf, [review]), change(null, root, [], { descendantsAfter: 3 }),
    change(null, child, [review]), change(movedBefore, movedAfter),
    change(removedLeaf, null), change(removed, null),
  ]));
  assert.match(result, /3 added, 2 removed, 1 changed/);
  assert.match(result, /Added FRAME "Page\/Added" \(2 added descendants; 2 properties need review\)/);
  assert.match(result, /Removed FRAME "Page\/Gone" \(1 removed descendant\)/);
  assert.match(result, /Moved FRAME "Page\/Existing" -> FRAME "Page\/Added\/Existing"/);
  assert.doesNotMatch(result, /Added\/Child|Gone\/Leaf|3 added descendants/);
  const onlyRoot = renderInspectChangelog(diff([change(null, root, [review])]));
  assert.match(onlyRoot, /\(1 property needs review\)/);
});

test('distinguishes renames, moves, type changes, and changes below a renamed ancestor', () => {
  const before = descriptor('root', ['Page', 'Old']);
  const after = descriptor('root', ['Page', 'New']);
  const beforeChild = descriptor('child', ['Page', 'Old', 'Child'], 'root');
  const afterChild = descriptor('child', ['Page', 'New', 'Child'], 'root');
  const result = renderInspectChangelog(diff([
    change(before, after), change(beforeChild, afterChild, [property('width', value('1px'), value('2px'))]),
    change(descriptor('move', ['Page', 'Before']), descriptor('move', ['Other', 'After'], 'other')),
    change(descriptor('type', ['Page', 'Type']), descriptor('type', ['Page', 'Type'], null, { type: 'COMPONENT' })),
  ]));
  assert.match(result, /Renamed FRAME "Page\/Old" -> FRAME "Page\/New"/);
  assert.match(result, /Changed FRAME "Page\/New\/Child"/);
  assert.doesNotMatch(result, /Moved FRAME "Page\/Old\/Child"/);
  assert.match(result, /Moved and renamed FRAME "Page\/Before" -> FRAME "Other\/After"/);
  assert.match(result, /Changed FRAME "Page\/Type" -> COMPONENT "Page\/Type"/);
  const published = change(beforeChild, descriptor('new-child', ['Other', 'Child']), [], { matchedBy: 'definition-key' });
  assert.match(renderInspectChangelog(diff([published])), /Moved FRAME/);
});

test('escapes hostile content, sorts before escaping, and uses kind before invisible identifiers', () => {
  const a = descriptor('z-id', ['Page', 'A\n/B\u202e']);
  const b = descriptor('a-id', a.path);
  const input = diff([change(b, null), change(null, a)]);
  input.after.name = 'Kit\u001b[31m\n';
  input.after.versionId = 'v2\r';
  const result = renderInspectChangelog(input);
  assert.ok(result.indexOf('Added FRAME') < result.indexOf('Removed FRAME'));
  assert.ok(result.includes('A\\n\\/B\\u202E'));
  assert.ok(result.includes('Kit\\u001B[31m\\n'));
  assert.ok(result.includes('v2\\r'));
  assert.doesNotMatch(result, /[\r\u001b\u202e]/u);
  assert.equal(renderInspectChangelog(structuredClone(input)), result);
  assert.equal(renderInspectChangelog(diff([])), '');
  input.before.versionId = null;
  assert.doesNotMatch(renderInspectChangelog(input), /^Versions /m);
});
