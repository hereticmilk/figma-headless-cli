import assert from 'node:assert/strict';
import test from 'node:test';

import { renderInspectDiff } from '../src/inspect/render.ts';

const absent = { state: 'absent' };
const value = (entry) => ({ state: 'value', value: entry });
const unavailable = (reason) => ({ state: 'unavailable', reason });

function descriptor(id, path, order, type = 'FRAME', extra = {}) {
  return { id, parentId: extra.parentId ?? null, type, name: path.at(-1) ?? null, path, documentOrder: order, occurrence: extra.occurrence ?? null };
}

function base(scopes, lineage = { kind: 'source-id', namespace: 'figma-main-file' }) {
  return {
    before: { kind: 'remote', name: 'Before', revision: 'v1', fileKey: 'BeforeKey', versionId: 'v1', branchOfFileKey: null },
    after: { kind: 'remote', name: 'After', revision: 'v2', fileKey: 'AfterKey', versionId: 'v2', branchOfFileKey: null },
    lineage, complete: true, scopes,
    summary: { added: 0, removed: 0, changed: 0, indeterminate: 0, propertiesChanged: 0 },
  };
}

function layer({ kind = 'changed', before = null, after = null, beforeScope = null, afterScope = null, descendantsBefore = 0, descendantsAfter = 0, properties = [] }) {
  return { kind, before, after, beforeScope, afterScope, matchedBy: kind === 'changed' ? 'id' : null, descendantsBefore, descendantsAfter, properties };
}

test('renders known groups, projection fallback, occurrence, and canonical order exactly', () => {
  const scope = descriptor('scope', ['Page', 'Card'], [0, 0], 'COMPONENT');
  const subject = descriptor('text', ['Page', 'Card', 'Title'], [0, 0, 0], 'TEXT', { parentId: 'scope', occurrence: { index: 2, total: 2 } });
  const diff = base([{
    before: scope, after: scope,
    layers: [layer({ before: subject, after: subject, beforeScope: scope, afterScope: scope, properties: [
      { kind: 'changed', group: 'style', property: 'opacity', propertyKey: null, occurrence: null, order: 35, valueSyntax: 'css', before: value('0.5'), after: value('0.75') },
      { kind: 'changed', group: 'content', property: 'text', propertyKey: null, occurrence: null, order: 50, valueSyntax: 'quoted', before: value('Pay'), after: value('Pay €42') },
      { kind: 'changed', group: 'component-properties', property: 'Icon', propertyKey: 'Icon#generated:123', occurrence: { index: 1, total: 2 }, order: 1, valueSyntax: 'quoted', before: value('Search'), after: value('Close') },
      { kind: 'indeterminate', group: 'layout', property: 'width', propertyKey: null, occurrence: null, order: 1, valueSyntax: 'css', before: unavailable('unsupported-projection'), after: value('320px') },
      { kind: 'indeterminate', group: 'projection', feature: 'grid-layout', before: absent, after: unavailable('unsupported-projection') },
    ] })],
  }]);

  assert.equal(renderInspectDiff(diff), [
    'diff --figma "Page/Card"',
    '',
    'layer TEXT "Title" [2/2]',
    '',
    '@@ layout @@',
    '? width: needs manual review -> 320px',
    '',
    '@@ style @@',
    '- opacity: 0.5;',
    '+ opacity: 0.75;',
    '',
    '@@ content @@',
    '- text: "Pay"',
    '+ text: "Pay €42"',
    '',
    '@@ component-properties @@',
    '- "Icon" [1/2]: "Search"',
    '+ "Icon" [1/2]: "Close"',
    '',
    '@@ projection @@',
    '? grid-layout: absent -> needs manual review',
    '',
  ].join('\n'));
  assert.doesNotMatch(renderInspectDiff(diff), /generated:123/u);
});

test('renders empty known diffs as empty stdout and needs no snapshots', () => {
  const diff = base([]);
  assert.equal(renderInspectDiff(diff), '');
  assert.equal(renderInspectDiff(structuredClone(diff)), '');
});

test('renders pure scope rename and a cross-scope move with full paths', () => {
  const oldScope = descriptor('old', ['Page', 'Old'], [0, 0], 'COMPONENT');
  const newScope = descriptor('new', ['Page', 'New'], [0, 0], 'COMPONENT');
  const otherScope = descriptor('other', ['Page', 'Other'], [0, 1], 'COMPONENT');
  const renamedRoot = layer({ kind: 'changed', before: oldScope, after: newScope, beforeScope: oldScope, afterScope: newScope });
  const movingBefore = descriptor('move', ['Page', 'Old', 'Label'], [0, 0, 0], 'TEXT', { parentId: 'old' });
  const movingAfter = descriptor('move', ['Page', 'Other', 'Label'], [0, 1, 0], 'TEXT', { parentId: 'other' });
  const moving = layer({ kind: 'changed', before: movingBefore, after: movingAfter, beforeScope: oldScope, afterScope: otherScope });
  const diff = base([
    { before: oldScope, after: newScope, layers: [renamedRoot] },
    { before: otherScope, after: otherScope, layers: [moving] },
  ]);

  assert.equal(renderInspectDiff(diff), [
    'diff --figma "Page/Old" -> "Page/New"',
    '',
    'diff --figma "Page/Other"',
    '',
    'layer TEXT "Page/Old/Label" -> TEXT "Page/Other/Label"',
    '',
  ].join('\n'));
});

test('renders a type-only scope-root change instead of hiding it behind the scope header', () => {
  const before = descriptor('scope', ['Page', 'Card'], [0, 0], 'COMPONENT');
  const after = descriptor('scope', ['Page', 'Card'], [0, 0], 'INSTANCE');
  const diff = base([{ before, after, layers: [layer({ before, after, beforeScope: before, afterScope: after })] }]);
  assert.equal(renderInspectDiff(diff), [
    'diff --figma "Page/Card"',
    '',
    'layer COMPONENT <root> -> INSTANCE <root>',
    '',
  ].join('\n'));
});

test('collapses maximal added and removed subtrees across nested scopes', () => {
  const addedScope = descriptor('added', ['Page', 'Added'], [0, 0], 'FRAME');
  const addedNested = descriptor('nested', ['Page', 'Added', 'Nested'], [0, 0, 0], 'COMPONENT', { parentId: 'added' });
  const addedLeaf = descriptor('leaf', ['Page', 'Added', 'Nested', 'Leaf'], [0, 0, 0, 0], 'TEXT', { parentId: 'nested' });
  const removedScope = descriptor('removed', ['Page', 'Removed'], [0, 1], 'FRAME');
  const removedLeaf = descriptor('removed-leaf', ['Page', 'Removed', 'Leaf'], [0, 1, 0], 'TEXT', { parentId: 'removed' });
  const diff = base([
    { before: null, after: addedScope, layers: [
      layer({ kind: 'added', after: addedScope, afterScope: addedScope, descendantsAfter: 2 }),
    ] },
    { before: null, after: addedNested, layers: [
      layer({ kind: 'added', after: addedNested, afterScope: addedNested, descendantsAfter: 1 }),
      layer({ kind: 'added', after: addedLeaf, afterScope: addedNested }),
    ] },
    { before: removedScope, after: null, layers: [
      layer({ kind: 'removed', before: removedScope, beforeScope: removedScope, descendantsBefore: 1 }),
      layer({ kind: 'removed', before: removedLeaf, beforeScope: removedScope }),
    ] },
  ]);

  assert.equal(renderInspectDiff(diff), [
    'diff --figma /dev/null -> "Page/Added"',
    '',
    'layer /dev/null -> FRAME <root>',
    '',
    '@@ subtree @@',
    '+ descendants: 2',
    '',
    'diff --figma "Page/Removed" -> /dev/null',
    '',
    'layer FRAME <root> -> /dev/null',
    '',
    '@@ subtree @@',
    '- descendants: 1',
    '',
  ].join('\n'));
});

test('does not collapse an added subtree that contains indeterminate evidence', () => {
  const root = descriptor('root', ['Page', 'Added'], [0, 0], 'FRAME');
  const child = descriptor('child', ['Page', 'Added', 'Child'], [0, 0, 0], 'TEXT', { parentId: 'root' });
  const diff = base([{ before: null, after: root, layers: [
    layer({ kind: 'added', after: root, afterScope: root, descendantsAfter: 1 }),
    layer({
      kind: 'added', after: child, afterScope: root,
      properties: [{
        kind: 'indeterminate', group: 'content', property: 'text', propertyKey: null,
        occurrence: null, order: 1, valueSyntax: 'quoted', before: absent,
        after: unavailable('not-in-source-format'),
      }],
    }),
  ] }]);
  const rendered = renderInspectDiff(diff);
  assert.match(rendered, /layer \/dev\/null -> TEXT "Child"/u);
  assert.match(rendered, /\? text: absent -> not provided by source/u);
  assert.doesNotMatch(rendered, /descendants: 1/u);
});

test('sorts equal layer positions by change kind before hidden node id', () => {
  const scope = descriptor('scope', ['Page', 'Card'], [0, 0], 'COMPONENT');
  const added = descriptor('z-added-id', ['Page', 'Card', 'Replacement'], [0, 0, 0], 'TEXT', { parentId: 'scope' });
  const removed = descriptor('a-removed-id', ['Page', 'Card', 'Replacement'], [0, 0, 0], 'TEXT', { parentId: 'scope' });
  const rendered = renderInspectDiff(base([{
    before: scope,
    after: scope,
    layers: [
      layer({ kind: 'removed', before: removed, beforeScope: scope }),
      layer({ kind: 'added', after: added, afterScope: scope }),
    ],
  }]));
  assert.ok(
    rendered.indexOf('layer /dev/null -> TEXT "Replacement"')
      < rendered.indexOf('layer TEXT "Replacement" -> /dev/null'),
  );
});

test('escapes hostile source fragments and exposes only allowed lineage evidence', () => {
  const hostile = `Card\nA/B\\${String.fromCodePoint(0x202e)}x`;
  const scope = descriptor('scope-id-never-rendered', ['Page', hostile], [0, 0]);
  const text = descriptor('raw-node-id-never-rendered', ['Page', hostile, 'say "hi"\t'], [0, 0, 0], 'TEXT', { parentId: 'scope-id-never-rendered' });
  const diff = base([{
    before: scope, after: scope,
    layers: [layer({ before: text, after: text, beforeScope: scope, afterScope: scope, properties: [
      { kind: 'changed', group: 'content', property: 'text', propertyKey: null, occurrence: null, order: 1, valueSyntax: 'quoted', before: value('a\nb'), after: value('c\td') },
    ] })],
  }], { kind: 'branch', mainFileKey: 'Main\\Key\n' });
  const rendered = renderInspectDiff(structuredClone(diff));
  assert.match(rendered, /^identity branch Main\\\\Key\\n/mu);
  assert.match(rendered, /"Page\/Card\\nA\\\/B\\\\\\u202Ex"/u);
  assert.match(rendered, /"say \\"hi\\"\\t"/u);
  assert.match(rendered, /- text: "a\\nb"/u);
  assert.equal(rendered.includes('\n'), true);
  assert.equal(rendered.includes('raw-node-id-never-rendered'), false);
  assert.equal(rendered.includes('scope-id-never-rendered'), false);
});

test('prints node-graph evidence only when an actual block is rendered', () => {
  const scope = descriptor('scope', ['Page', 'Card'], [0, 0]);
  const added = descriptor('added', ['Page', 'Card', 'Added'], [0, 0, 0], 'TEXT', { parentId: 'scope' });
  const lineage = { kind: 'node-graph', anchors: 21, comparableNodes: 25, parentMatches: 20, parentsCompared: 21 };
  const diff = base([{ before: scope, after: scope, layers: [layer({ kind: 'added', after: added, afterScope: scope })] }], lineage);
  assert.match(renderInspectDiff(diff), /^identity node-graph 21\/25 nodes, 20\/21 parents\n\ndiff --figma/mu);
});
