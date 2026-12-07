import assert from 'node:assert/strict';
import test from 'node:test';
import { createMergeReview } from '../src/inspect/merge.ts';
import { renderMergeReview } from '../src/inspect/merge-render.ts';
import { ABSENT, availableValue as v, createInspectInput, INSPECT_INPUT_FIELDS } from '../src/normalize/model.ts';

const empty = Object.fromEntries(INSPECT_INPUT_FIELDS.map(field => [field, ABSENT]));
const sizing = v({ horizontal: 'fixed', vertical: 'fixed', grow: null, align: null, positioning: 'auto' });
const gridLayout = v({ mode: 'grid', wrap: 'no-wrap', itemSpacing: null, counterAxisSpacing: null,
  primaryAxisAlign: 'min', counterAxisAlign: 'min', padding: { top: 0, right: 0, bottom: 0, left: 0 } });
function snapshot(entries = [], key = 'Main', version = 'base') {
  const nodes = [
    { id: 'doc', parentId: null, name: 'Document', type: 'DOCUMENT' },
    { id: 'page', parentId: 'doc', name: 'Page', type: 'PAGE' },
    ...entries,
  ];
  const paths = new Map();
  return {
    source: { kind: 'remote', url: `https://www.figma.com/design/${key}?version-id=${version}`, fileKey: key, versionId: version },
    identity: { kind: 'stable', namespace: 'figma-main-file', value: key },
    revision: version, name: key, branchOfFileKey: key === 'Main' ? null : 'Main',
    nodes: nodes.map((entry, index) => {
      const parentId = entry.parentId === undefined ? 'page' : entry.parentId;
      const name = entry.name ?? entry.id;
      const breadcrumb = [...(paths.get(parentId) ?? []), name];
      paths.set(entry.id, breadcrumb);
      return {
        type: 'FRAME', childIndex: index, definitionKey: ABSENT, componentProperties: ABSENT, text: ABSENT,
        projectionEvidence: [], ...entry, parentId, name, breadcrumb,
        inspectInput: createInspectInput({ ...empty, ...entry.input }),
      };
    }),
  };
}
const review = (base, target, incoming) => createMergeReview(snapshot(base), snapshot(target, 'Main', 'target'), snapshot(incoming, 'Branch', 'incoming'));
const item = (id, input = {}, extra = {}) => ({ id, input, ...extra });
const width = n => ({ sizing, size: v({ x: n, y: 10 }) });
const property = (result, name, id = 'card') => result.changes.find(change => change.layer.id === id && change.property === name);

test('three-way review distinguishes independent edits, matching edits, and overlapping conflicts', () => {
  const base = [item('card', { ...width(100), opacity: v(0.5) })];
  const independent = review(base, [item('card', { ...width(120), opacity: v(0.5) })], [item('card', { ...width(100), opacity: v(1) })]);
  assert.equal(property(independent, 'width').status, 'target');
  assert.equal(property(independent, 'opacity').status, 'incoming');
  assert.equal(independent.summary.conflict, 0);
  const identical = review(base, [item('card', { ...width(120), opacity: v(0.5) })], [item('card', { ...width(120), opacity: v(0.5) })]);
  assert.equal(property(identical, 'width').status, 'matching');
  const divergent = review(base, [item('card', { ...width(120), opacity: v(0.5) })], [item('card', { ...width(140), opacity: v(0.5) })]);
  assert.equal(property(divergent, 'width').status, 'conflict');
  assert.deepEqual(['base', 'target', 'incoming'].map(side => property(divergent, 'width')[side]), [v('100px'), v('120px'), v('140px')]);
});

test('explicit WEB syntax renames on the same token identity remain merge decisions', () => {
  const token = name => [item('card', { ...width(20),
    boundVariables: v([{ field: 'size', target: 'width', variableId: 'same-token', name }]),
  })];
  const base = token('--base-width');
  const divergent = property(review(base, token('--target-width'), token('--incoming-width')), 'width');
  assert.equal(divergent.status, 'conflict');
  assert.deepEqual(['base', 'target', 'incoming'].map(side => divergent[side]),
    ['base', 'target', 'incoming'].map(side => v(`var(--${side}-width, 20px)`)));
  assert.equal(property(review(base, token('--new-width'), token('--new-width')), 'width').status, 'matching');
  assert.equal(property(review(base, base, token('--new-width')), 'width').status, 'incoming');
  assert.equal(property(review(base, token('--new-width'), base), 'width').status, 'target');
  assert.deepEqual(review(base, token(null), token('--base-width')).changes, []);
});

test('hide and show edits remain explicit Boolean decisions in branch reviews', () => {
  const base = [item('card', { visible: v(true) })];
  const hidden = [item('card', { visible: v(false) })];
  for (const [target, incoming, expected] of [[base, hidden, 'incoming'], [hidden, base, 'target'], [hidden, hidden, 'matching']]) {
    const result = review(base, target, incoming);
    const change = property(result, 'visible');
    assert.equal(change.status, expected);
    assert.equal(change.valueSyntax, 'boolean');
    assert.deepEqual(change.base, v('true'));
    assert.match(renderMergeReview(result), /visible/);
    assert.doesNotMatch(renderMergeReview(result), /visibility|hidden/);
  }
});

test('deletion conflicts with edits, additions, and moves in a removed subtree', () => {
  const base = [item('card'), item('child', { opacity: v(0.5) }, { parentId: 'card' })];
  const cases = [
    [item('card'), item('child', { opacity: v(1) }, { parentId: 'card' })],
    [...base, item('new', {}, { parentId: 'card' })],
    [item('card'), item('child', { opacity: v(0.5) })],
  ];
  for (const incoming of cases) {
    const result = review(base, [], incoming);
    assert.equal(property(result, 'layer').status, 'conflict');
    assert.match(property(result, 'layer').reason, /removes.*other side edits/);
    const reversed = review(base, incoming, []);
    assert.equal(property(reversed, 'layer').status, 'conflict');
  }
  assert.equal(property(review(base, [], base), 'layer').status, 'target');
  assert.equal(property(review(base, base, []), 'layer').status, 'incoming');
  assert.equal(property(review(base, [], []), 'layer').status, 'matching');
});

test('presence handles independent additions, identical additions, and conflicting additions', () => {
  const added = [item('card', width(120))];
  assert.equal(property(review([], [], added), 'layer').status, 'incoming');
  assert.equal(property(review([], added, []), 'layer').status, 'target');
  assert.equal(property(review([], added, added), 'layer').status, 'matching');
  assert.equal(property(review([], added, [item('card', width(140))]), 'layer').status, 'conflict');
  const uncertain = [item('card', { layout: gridLayout }, { projectionEvidence: [{ feature: 'grid-layout', fingerprint: 'a' }] })];
  assert.equal(property(review([], [], uncertain), 'layer').status, 'review');
  assert.equal(property(review([], uncertain, uncertain), 'layer').status, 'review');
});

test('published definition matching cannot hide a replacement layer from merge review', () => {
  const component = id => item(id, {}, { type: 'COMPONENT', name: 'Card', definitionKey: v('published-key') });
  const base = [component('old')], target = [component('replacement')];
  const unchangedIncoming = review(base, target, base);
  assert.equal(property(unchangedIncoming, 'layer', 'old').status, 'target');
  assert.equal(property(unchangedIncoming, 'layer', 'replacement').status, 'target');
  const editedIncoming = review(base, target, [{ ...component('old'), input: { opacity: v(0.5) } }]);
  assert.equal(property(editedIncoming, 'layer', 'old').status, 'conflict');
});

test('renames, moves, type changes, and reordering are explicit decisions', () => {
  const base = [item('left'), item('right'), item('card', {}, { parentId: 'left' })];
  const target = [item('left'), item('right'), item('card', {}, { parentId: 'left', name: 'Target name' })];
  const incoming = [item('left'), item('right'), item('card', {}, { parentId: 'right', name: 'Incoming name' })];
  const result = review(base, target, incoming);
  assert.equal(property(result, 'name').status, 'conflict');
  assert.equal(property(result, 'parent').status, 'incoming');
  const typed = review([item('card')], [item('card', {}, { type: 'COMPONENT' })], [item('card', { opacity: v(0.5) })]);
  assert.equal(property(typed, 'type').status, 'conflict');

  const order = ids => [item('card'), ...ids.map((id, childIndex) => item(id, {}, { parentId: 'card', childIndex }))];
  assert.equal(property(review(order(['a', 'b', 'c']), order(['b', 'a', 'c']), order(['a', 'c', 'b'])), 'child order').status, 'conflict');
  assert.equal(property(review(order(['a', 'b', 'c']), order(['b', 'a', 'c']), order(['b', 'a', 'c'])), 'child order').status, 'matching');
  assert.equal(property(review(order(['a', 'b']), order(['b', 'a']), order(['a', 'b'])), 'child order').status, 'target');
  // Inserting a sibling shifts numeric childIndex, but does not reorder survivors.
  assert.equal(property(review(order(['a', 'b']), order(['x', 'a', 'b']), order(['a', 'b'])), 'child order'), undefined);
  assert.equal(property(review(order(['a', 'b']), [], order(['b', 'a'])), 'layer').status, 'conflict');
});

test('unprojectable edits always need review even when display placeholders match', () => {
  const entry = fingerprint => item('card', { layout: gridLayout }, { projectionEvidence: [{ feature: 'grid-layout', fingerprint }] });
  const result = review([entry('base')], [entry('target')], [entry('incoming')]);
  assert.equal(property(result, 'grid-layout').status, 'review');
  assert.equal(result.summary.matching, 0);
});

test('concurrent moves into one parent conflict when their destination positions differ', () => {
  const layout = (left, right) => [item('left'), item('right'),
    ...left.map((id, childIndex) => item(id, {}, { parentId: 'left', childIndex })),
    ...right.map((id, childIndex) => item(id, {}, { parentId: 'right', childIndex })),
  ];
  const base = layout(['card'], ['a', 'b']);
  const target = layout([], ['a', 'card', 'b']);
  const incoming = layout([], ['card', 'a', 'b']);
  const result = review(base, target, incoming);
  assert.equal(property(result, 'parent').status, 'matching');
  const position = property(result, 'destination position');
  assert.equal(position.status, 'conflict');
  assert.deepEqual(position.base, ABSENT);
  assert.deepEqual(JSON.parse(position.target.value).map(label => label.name), ['a', 'card', 'b']);
  assert.deepEqual(JSON.parse(position.incoming.value).map(label => label.name), ['card', 'a']);
  assert.match(renderMergeReview(result), /target: "a" -> "card" -> "b"\n  incoming: "card" -> "a"/);
  assert.match(renderMergeReview(result), /same parent at different positions/);
  assert.equal(property(review(base, incoming, target), 'destination position').status, 'conflict');

  // Inserting an unrelated sibling changes numeric positions, not the shared
  // layer's placement relative to siblings that exist on both branches.
  const inserted = review(base, layout([], ['new', 'a', 'card', 'b']), target);
  assert.equal(property(inserted, 'destination position'), undefined);
  assert.equal(inserted.summary.conflict, 0);

  // Reordering siblings wholly before a moved layer is a parent order change,
  // but does not disagree about the moved layer's destination position.
  const reordered = review(base, layout([], ['b', 'a', 'card']), layout([], ['a', 'b', 'card']));
  assert.equal(property(reordered, 'destination position'), undefined);
  assert.equal(property(reordered, 'child order', 'right').status, 'target');
});

test('shared additions at different positions conflict and duplicate order labels stay stable', () => {
  const ordered = (ids, duplicate = false) => [item('card'), ...ids.map((id, childIndex) => item(id, {}, {
    parentId: 'card', childIndex, name: duplicate ? 'Item' : id,
  }))];
  const added = review(ordered(['a', 'b']), ordered(['a', 'new', 'b']), ordered(['new', 'a', 'b']));
  assert.equal(property(added, 'layer', 'new').status, 'conflict');
  assert.equal(property(added, 'destination position', 'new').status, 'conflict');
  const same = review(ordered(['a', 'b']), ordered(['a', 'new', 'b']), ordered(['a', 'new', 'b']));
  assert.equal(property(same, 'layer', 'new').status, 'matching');
  assert.equal(property(same, 'destination position', 'new'), undefined);

  const reordered = review(ordered(['a', 'b'], true), ordered(['b', 'a'], true), ordered(['b', 'a'], true));
  const order = property(reordered, 'child order');
  assert.deepEqual(JSON.parse(order.base.value).map(label => label.occurrence.index), [1, 2]);
  assert.deepEqual(JSON.parse(order.target.value).map(label => label.occurrence.index), [2, 1]);
  assert.match(renderMergeReview(reordered), /base: "Item" \[1\/2\] -> "Item" \[2\/2\]\n  target: "Item" \[2\/2\] -> "Item" \[1\/2\]/);
  assert.equal(order.status, 'matching');
  assert.equal(reordered.changes.filter(change => change.property === 'child order').length, 1);
});

test('delete versus reorder conflicts name the affected child and retain only meaningful surviving order', () => {
  const ordered = ids => [item('card'), ...ids.map((id, childIndex) => item(id, {}, { parentId: 'card', childIndex }))];
  const base = ordered(['a', 'b', 'c']), target = ordered(['b', 'a', 'c']);
  const affected = review(base, target, ordered(['b', 'c']));
  assert.equal(property(affected, 'layer', 'a').status, 'conflict');
  assert.equal(property(affected, 'child order'), undefined, 'survivors b and c did not reorder');
  const unrelated = review(base, target, ordered(['a', 'b']));
  assert.equal(property(unrelated, 'layer', 'c').status, 'incoming');
  assert.equal(property(unrelated, 'child order').status, 'target');
  assert.equal(unrelated.summary.conflict, 0);
});

test('combining independent moves cannot silently create a parent cycle', () => {
  const base = [item('a'), item('b')];
  const result = review(base, [item('b'), item('a', {}, { parentId: 'b' })], [item('a'), item('b', {}, { parentId: 'a' })]);
  for (const id of ['a', 'b']) {
    assert.equal(property(result, 'parent', id).status, 'conflict');
    assert.match(property(result, 'parent', id).reason, /own descendant/);
  }
});

test('CSS shorthand and individual property edits are reviewed together', () => {
  const input = n => ({ layout: v({ mode: 'horizontal', wrap: 'no-wrap', itemSpacing: 0, counterAxisSpacing: null,
    padding: { top: n, right: n, bottom: n, left: n }, primaryAxisAlign: 'min', counterAxisAlign: 'min' }) });
  const incoming = { ...input(8), boundVariables: v([{ field: 'layout', target: 'paddingRight', variableId: 'private-token', name: '--space' }]) };
  const result = review([item('card', input(8))], [item('card', input(12))], [item('card', incoming)]);
  assert.equal(property(result, 'padding'), undefined);
  assert.equal(property(result, 'padding-right').status, 'conflict');
  for (const edge of ['top', 'bottom', 'left']) assert.equal(property(result, `padding-${edge}`).status, 'target');
});

test('requires a pinned base and proven remote family rather than coincident node IDs', () => {
  const base = snapshot([item('card')]);
  const unrelated = { ...snapshot([item('card')], 'Unrelated'), branchOfFileKey: null };
  assert.throws(() => createMergeReview(base, base, unrelated), /same response-proven Figma file family/);
  assert.throws(() => createMergeReview({ ...base, source: { ...base.source, versionId: undefined } }, base, base), /pinned/);
  assert.throws(() => createMergeReview(base, base, { ...base, source: { kind: 'local', path: 'a.fig' } }), /remote sources/);
  assert.throws(() => createMergeReview(base, { ...base, nodes: [...base.nodes, base.nodes[0]] }, base), /duplicate node id/);
});

test('renderer gives readable decisions, deterministic duplicate occurrences, and escapes hostile names', () => {
  const name = 'Card\n/\u202e';
  const base = [item('hidden-a', width(100), { name }), item('hidden-b', width(100), { name })];
  const target = [item('hidden-a', width(120), { name }), item('hidden-b', width(100), { name })];
  const incoming = [item('hidden-a', width(140), { name }), item('hidden-b', width(150), { name })];
  const result = review(base, target, incoming);
  const output = renderMergeReview(result);
  assert.match(output, /1 incoming, 0 target, 0 matching, 1 conflicts, 0 need review/);
  assert.match(output, /base: 100px\n  target: 120px\n  incoming: 140px/);
  assert.match(output, /\[1\/2\]/);
  assert.match(output, /\[2\/2\]/);
  assert.ok(output.includes('Card\\n\\/\\u202E'));
  assert.doesNotMatch(output, /hidden-|\u202e|fingerprint|schemaVersion/);
  assert.equal(renderMergeReview(structuredClone(result)), output);
  assert.equal(review([], [], []).changes.length, 0);
  assert.match(renderMergeReview(review([], [], [])), /0 conflicts/);
});
