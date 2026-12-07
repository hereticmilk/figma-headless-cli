import assert from 'node:assert/strict';
import test from 'node:test';

import { createInspectDiff } from '../src/inspect/diff.ts';
import { renderInspectDiff } from '../src/inspect/render.ts';
import { renderInspectChangelog } from '../src/inspect/changelog.ts';
import { availableValue, ABSENT, createInspectInput, INSPECT_INPUT_FIELDS, unavailableValue } from '../src/normalize/model.ts';
import { stableSourceIdentity } from '../src/sources/ref.ts';

const gridLayout = availableValue({ mode: 'grid', wrap: 'no-wrap', itemSpacing: null, counterAxisSpacing: null,
  primaryAxisAlign: 'min', counterAxisAlign: 'min', padding: { top: 0, right: 0, bottom: 0, left: 0 } });

function node(id, parentId, childIndex, name, type = 'FRAME', input = {}, extra = {}) {
  const parent = extra.parentName ?? null;
  const provedAbsentInput = Object.fromEntries(
    INSPECT_INPUT_FIELDS.map((field) => [field, ABSENT]),
  );
  return {
    id, parentId, childIndex, name, type,
    breadcrumb: parent === null ? [name] : [...parent, name],
    definitionKey: ABSENT,
    componentProperties: ABSENT,
    text: ABSENT,
    inspectInput: createInspectInput({ ...provedAbsentInput, ...input }),
    projectionEvidence: [],
    ...extra,
  };
}

function tree(entries) {
  const paths = new Map();
  return entries.map((entry) => {
    const parentName = entry.parentId === null ? null : paths.get(entry.parentId);
    const result = node(entry.id, entry.parentId, entry.childIndex, entry.name, entry.type, entry.input, { ...entry, parentName });
    paths.set(entry.id, result.breadcrumb);
    return result;
  });
}

function snapshot(nodes, kind = 'remote') {
  const key = 'SameFile';
  return {
    source: kind === 'remote' ? { kind, url: `https://www.figma.com/design/${key}`, fileKey: key } : { kind, path: '/tmp/same.fig' },
    identity: kind === 'remote' ? stableSourceIdentity('figma-main-file', key) : { kind: 'none' },
    revision: 'v1', name: 'Example', branchOfFileKey: null, colorProfile: availableValue('srgb'), nodes,
  };
}

function base(extra = []) {
  return tree([
    { id: 'doc', parentId: null, childIndex: 0, name: 'Document', type: 'DOCUMENT' },
    { id: 'page', parentId: 'doc', childIndex: 0, name: 'Page', type: 'PAGE' },
    { id: 'card', parentId: 'page', childIndex: 0, name: 'Card', type: 'COMPONENT' },
    ...extra,
  ]);
}

test('sibling reordering is a structural parent change in diffs and changelogs', () => {
  const ordered = ids => snapshot(base(ids.map((id, childIndex) => ({
    id, parentId: 'card', childIndex, name: id.toUpperCase(),
  }))));
  const result = createInspectDiff(ordered(['a', 'b', 'c']), ordered(['c', 'a', 'b']));
  assert.deepEqual(result.summary, { added: 0, removed: 0, changed: 1, indeterminate: 0, propertiesChanged: 1 });
  const changes = result.scopes.flatMap(scope => scope.layers);
  assert.equal(changes[0].after.id, 'card');
  assert.deepEqual(changes[0].properties, [{
    kind: 'changed', group: 'structure', property: 'child order', propertyKey: null,
    occurrence: null, order: 0, valueSyntax: 'order',
    before: availableValue(JSON.stringify(['A', 'B', 'C'].map(name => ({ name, occurrence: null })))),
    after: availableValue(JSON.stringify(['C', 'A', 'B'].map(name => ({ name, occurrence: null })))),
  }]);
  assert.match(renderInspectDiff(result), /@@ structure @@\n- child order: "A" -> "B" -> "C"\n\+ child order: "C" -> "A" -> "B"/);
  assert.match(renderInspectChangelog(result), /child order: \["A" -> "B" -> "C"\] -> \["C" -> "A" -> "B"\]/);
  assert.equal(renderInspectDiff(structuredClone(result)), renderInspectDiff(result));
  assert.equal(renderInspectChangelog(structuredClone(result)), renderInspectChangelog(result));
  for (const ids of [['x', 'a', 'b', 'c'], ['a', 'x', 'b', 'c'], ['a', 'c']]) {
    const inserted = createInspectDiff(ordered(['a', 'b', 'c']), ordered(ids));
    assert.equal(inserted.scopes.flatMap(scope => scope.layers).some(change => change.after?.id === 'card'), false);
    assert.doesNotMatch(renderInspectDiff(inserted), /child order/);
  }
});

test('order comparisons preserve duplicate identities and match published replacements', () => {
  const duplicate = ids => snapshot(base(ids.map((id, childIndex) => ({
    id, parentId: 'card', childIndex, name: 'Item\n\u202e',
  }))));
  const result = createInspectDiff(duplicate(['secret-a', 'secret-b']), duplicate(['secret-b', 'secret-a']));
  const property = result.scopes.flatMap(scope => scope.layers)[0].properties[0];
  assert.deepEqual(JSON.parse(property.before.value).map(label => label.occurrence), [{ index: 1, total: 2 }, { index: 2, total: 2 }]);
  assert.deepEqual(JSON.parse(property.after.value).map(label => label.occurrence), [{ index: 2, total: 2 }, { index: 1, total: 2 }]);
  assert.doesNotMatch(renderInspectDiff(result), /secret-|\u202e/);
  assert.ok(renderInspectDiff(result).includes('Item\\n\\u202E'));
  const removedDuplicate = createInspectDiff(duplicate(['a', 'b', 'c']), duplicate(['c', 'a']));
  const retainedOrder = removedDuplicate.scopes.flatMap(scope => scope.layers).find(change => change.after?.id === 'card').properties[0];
  assert.deepEqual(JSON.parse(retainedOrder.before.value).map(label => label.occurrence), [{ index: 1, total: 3 }, { index: 3, total: 3 }]);
  assert.deepEqual(JSON.parse(retainedOrder.after.value).map(label => label.occurrence), [{ index: 3, total: 3 }, { index: 1, total: 3 }]);

  const published = (ids, prefix) => snapshot(base(ids.map((key, childIndex) => ({
    id: `${prefix}-${key}`, parentId: 'card', childIndex, name: key.toUpperCase(), type: 'COMPONENT',
    definitionKey: availableValue(`published-${key}`),
  }))));
  const replaced = createInspectDiff(published(['a', 'b'], 'before'), published(['b', 'a'], 'after'));
  assert.equal(replaced.summary.added, 0);
  assert.equal(replaced.summary.removed, 0);
  const order = replaced.scopes.flatMap(scope => scope.layers).find(change => change.after.id === 'card').properties[0];
  assert.deepEqual(JSON.parse(order.before.value).map(label => label.name), ['A', 'B']);
  assert.deepEqual(JSON.parse(order.after.value).map(label => label.name), ['B', 'A']);
});

test('literal suffixes and arrows cannot impersonate order labels in either text view', () => {
  const names = { a: 'A', b: 'A', c: 'A [1/2]', d: 'A -> B', e: 'B" -> "A' };
  const ordered = ids => snapshot(base(ids.map((id, childIndex) => ({ id, parentId: 'card', childIndex, name: names[id] }))));
  const result = createInspectDiff(ordered(['a', 'b', 'c', 'd', 'e']), ordered(['c', 'b', 'a', 'e', 'd']));
  const rendered = renderInspectDiff(result);
  assert.ok(rendered.includes('- child order: "A" [1/2] -> "A" [2/2] -> "A [1/2]" -> "A -> B" -> "B\\" -> \\"A"'));
  assert.ok(rendered.includes('+ child order: "A [1/2]" -> "A" [2/2] -> "A" [1/2] -> "B\\" -> \\"A" -> "A -> B"'));
  const changelog = renderInspectChangelog(result);
  assert.ok(changelog.includes('child order: ["A" [1/2]'));
  assert.ok(changelog.includes('] -> ["A [1/2]"'));
  assert.doesNotMatch(rendered + changelog, /"occurrence"|"name":/);
});

test('builds semantic added, removed and changed layers with full subtree counts and summary invariants', () => {
  const before = snapshot(base([
    { id: 'gone', parentId: 'card', childIndex: 0, name: 'Gone', input: { opacity: availableValue(0.5) } },
    { id: 'changed', parentId: 'card', childIndex: 1, name: 'Changed', input: { opacity: availableValue(0.5) } },
  ]));
  const after = snapshot(base([
    { id: 'changed', parentId: 'card', childIndex: 0, name: 'Changed', input: { opacity: availableValue(0.75) } },
    { id: 'added', parentId: 'card', childIndex: 1, name: 'Added' },
    { id: 'added-child', parentId: 'added', childIndex: 0, name: 'Child' },
  ]));
  const result = createInspectDiff(before, after);
  const layers = result.scopes.flatMap((scope) => scope.layers);
  assert.deepEqual(result.summary, { added: 2, removed: 1, changed: 1, indeterminate: 0, propertiesChanged: 2 });
  assert.equal(result.complete, true);
  assert.deepEqual(layers.find((layer) => layer.before?.id === 'gone'), {
    kind: 'removed', before: layers.find((layer) => layer.before?.id === 'gone').before,
    after: null, beforeScope: layers.find((layer) => layer.before?.id === 'gone').beforeScope,
    afterScope: null, matchedBy: null, descendantsBefore: 0, descendantsAfter: 0, properties: [{
      kind: 'changed', group: 'style', property: 'opacity', propertyKey: null, occurrence: null, order: 53, valueSyntax: 'css', before: { state: 'value', value: '0.5' }, after: { state: 'absent' },
    }],
  });
  assert.equal(layers.find((layer) => layer.after?.id === 'added').descendantsAfter, 1);
  assert.equal(layers.find((layer) => layer.after?.id === 'changed').properties[0].property, 'opacity');
});

test('derives scopes independently and groups a cross-scope move under the after scope', () => {
  const before = snapshot(tree([
    { id: 'doc', parentId: null, childIndex: 0, name: 'Document', type: 'DOCUMENT' },
    { id: 'page', parentId: 'doc', childIndex: 0, name: 'Page', type: 'PAGE' },
    { id: 'left', parentId: 'page', childIndex: 0, name: 'Left', type: 'COMPONENT' },
    { id: 'right', parentId: 'page', childIndex: 1, name: 'Right', type: 'COMPONENT' },
    { id: 'moving', parentId: 'left', childIndex: 0, name: 'Moving' },
  ]));
  const after = snapshot(tree([
    { id: 'doc', parentId: null, childIndex: 0, name: 'Document', type: 'DOCUMENT' },
    { id: 'page', parentId: 'doc', childIndex: 0, name: 'Page', type: 'PAGE' },
    { id: 'left', parentId: 'page', childIndex: 0, name: 'Left', type: 'COMPONENT' },
    { id: 'right', parentId: 'page', childIndex: 1, name: 'Right', type: 'COMPONENT' },
    { id: 'moving', parentId: 'right', childIndex: 0, name: 'Moving' },
  ]));
  const result = createInspectDiff(before, after);
  assert.equal(result.scopes.length, 1);
  const scope = result.scopes[0];
  assert.equal(scope.before.name, 'Right');
  assert.equal(scope.after.name, 'Right');
  const move = scope.layers[0];
  assert.equal(move.beforeScope.name, 'Left');
  assert.equal(move.afterScope.name, 'Right');
  assert.deepEqual(move.before.path, ['Document', 'Page', 'Left', 'Moving']);
  assert.deepEqual(move.after.path, ['Document', 'Page', 'Right', 'Moving']);
});

test('keeps rename on its own matched scope and computes occurrences from the complete snapshot', () => {
  const before = snapshot(base([
    { id: 'duplicate-a', parentId: 'card', childIndex: 0, name: 'Duplicate', input: { opacity: availableValue(0.5) } },
    { id: 'duplicate-b', parentId: 'card', childIndex: 1, name: 'Duplicate', input: { opacity: availableValue(0.5) } },
  ]));
  const after = snapshot(tree([
    { id: 'doc', parentId: null, childIndex: 0, name: 'Document', type: 'DOCUMENT' },
    { id: 'page', parentId: 'doc', childIndex: 0, name: 'Page', type: 'PAGE' },
    { id: 'card', parentId: 'page', childIndex: 0, name: 'Renamed card', type: 'COMPONENT' },
    { id: 'duplicate-a', parentId: 'card', childIndex: 0, name: 'Duplicate', input: { opacity: availableValue(0.75) } },
    { id: 'duplicate-b', parentId: 'card', childIndex: 1, name: 'Duplicate', input: { opacity: availableValue(0.5) } },
  ]));
  const result = createInspectDiff(before, after);
  assert.equal(result.scopes.length, 1);
  const scope = result.scopes[0];
  assert.equal(scope.before.name, 'Card');
  assert.equal(scope.after.name, 'Renamed card');
  const duplicate = scope.layers.find((layer) => layer.after?.id === 'duplicate-a');
  assert.deepEqual(duplicate.after.occurrence, { index: 1, total: 2 });
  assert.equal(scope.layers.some((layer) => layer.after?.id === 'duplicate-b'), false, 'unchanged duplicate stays out of semantic changes');
});

test('keeps duplicate component properties distinct and gives them stable occurrences', () => {
  const properties = (first, second) => availableValue([
    { sourceKey: 'State#1', displayName: 'State', type: 'text', order: 0, value: availableValue(first), valueKey: ABSENT },
    { sourceKey: 'State#2', displayName: 'State', type: 'text', order: 1, value: availableValue(second), valueKey: ABSENT },
  ]);
  const before = snapshot(base([{ id: 'instance', parentId: 'card', childIndex: 0, name: 'Instance', type: 'INSTANCE', componentProperties: properties('A', 'B') }]));
  const after = snapshot(base([{ id: 'instance', parentId: 'card', childIndex: 0, name: 'Instance', type: 'INSTANCE', componentProperties: properties('C', 'B') }]));
  const change = createInspectDiff(before, after).scopes.flatMap((scope) => scope.layers).find((layer) => layer.after?.id === 'instance');
  assert.equal(change.properties.length, 1);
  assert.deepEqual(change.properties[0], {
    kind: 'changed', group: 'component-properties', property: 'State', propertyKey: 'State#1', occurrence: { index: 1, total: 2 }, order: 0, valueSyntax: 'quoted', before: { state: 'value', value: 'A' }, after: { state: 'value', value: 'C' },
  });
});

test('compares component property type and stable instance-swap target identity', () => {
  const property = (type, display, valueKey) => availableValue([{
    sourceKey: 'Target#1', displayName: 'Target', type, order: 0,
    value: availableValue(display), valueKey,
  }]);
  const changed = (beforeProperty, afterProperty) => createInspectDiff(
    snapshot(base([{ id: 'instance', parentId: 'card', childIndex: 0, name: 'Instance', type: 'INSTANCE', componentProperties: beforeProperty }])),
    snapshot(base([{ id: 'instance', parentId: 'card', childIndex: 0, name: 'Instance', type: 'INSTANCE', componentProperties: afterProperty }])),
  ).scopes.flatMap((scope) => scope.layers).find((layer) => layer.after?.id === 'instance').properties;

  const swap = changed(
    property('instance-swap', 'Library / Button', availableValue('component-old')),
    property('instance-swap', 'Library / Button', availableValue('component-new')),
  );
  assert.equal(swap.length, 1);
  assert.equal(swap[0].kind, 'changed');

  const type = changed(
    property('text', 'true', ABSENT),
    property('boolean', true, ABSENT),
  );
  assert.equal(type.length, 1);
  assert.equal(type[0].kind, 'changed');
});

test('records incomplete property and projection evidence instead of hiding it', () => {
  const before = snapshot(base([{ id: 'uncertain', parentId: 'card', childIndex: 0, name: 'Uncertain', input: { layout: gridLayout, sizing: availableValue({ horizontal: 'fixed', vertical: 'fixed', grow: null, align: null, positioning: 'auto' }), size: unavailableValue('not-in-source-format') }, projectionEvidence: [{ feature: 'grid-layout', fingerprint: 'sha256:one' }] }]));
  const after = snapshot(base([{ id: 'uncertain', parentId: 'card', childIndex: 0, name: 'Uncertain', input: { layout: gridLayout, sizing: availableValue({ horizontal: 'fixed', vertical: 'fixed', grow: null, align: null, positioning: 'auto' }), size: availableValue({ x: 20, y: 10 }) }, projectionEvidence: [{ feature: 'grid-layout', fingerprint: 'sha256:two' }] }]));
  const result = createInspectDiff(before, after);
  const changes = result.scopes.flatMap((scope) => scope.layers)[0].properties;
  assert.equal(result.complete, false);
  assert.deepEqual(result.summary, { added: 0, removed: 0, changed: 1, indeterminate: 3, propertiesChanged: 0 });
  assert.deepEqual(changes.map((change) => [change.group, change.kind]), [
    ['layout', 'indeterminate'], ['layout', 'indeterminate'], ['projection', 'indeterminate'],
  ]);
  assert.equal(changes.at(-1).feature, 'grid-layout');
});

test('keeps unavailable-to-absent observations indeterminate', () => {
  const before = snapshot(base([{ id: 'uncertain', parentId: 'card', childIndex: 0, name: 'Uncertain', input: { opacity: unavailableValue('not-in-source-format') } }]));
  const after = snapshot(base([{ id: 'uncertain', parentId: 'card', childIndex: 0, name: 'Uncertain', input: { opacity: ABSENT } }]));
  const result = createInspectDiff(before, after);
  const changes = result.scopes.flatMap((scope) => scope.layers).find((layer) => layer.after?.id === 'uncertain').properties;
  assert.deepEqual(changes.map((change) => [change.property, change.kind, change.before.state, change.after.state]), [
    ['opacity', 'indeterminate', 'unavailable', 'absent'],
  ]);
  assert.equal(result.complete, false);
});

test('keeps one-sided unavailable properties visible on added and removed layers', () => {
  const uncertain = {
    id: 'uncertain', parentId: 'card', childIndex: 0, name: 'Uncertain',
    input: { opacity: unavailableValue('not-in-source-format') },
    text: unavailableValue('not-in-source-format'),
  };
  for (const [before, after, side] of [
    [snapshot(base()), snapshot(base([uncertain])), 'after'],
    [snapshot(base([uncertain])), snapshot(base()), 'before'],
  ]) {
    const result = createInspectDiff(before, after);
    const change = result.scopes.flatMap((scope) => scope.layers)
      .find((layer) => layer[side]?.id === 'uncertain');
    assert.equal(result.complete, false);
    assert.deepEqual(
      change.properties.map((property) => [
        property.property,
        property.before.state,
        property.after.state,
      ]),
      side === 'after'
        ? [['opacity', 'absent', 'unavailable'], ['text', 'absent', 'unavailable']]
        : [['opacity', 'unavailable', 'absent'], ['text', 'unavailable', 'absent']],
    );
  }
});

test('does not turn different or one-sided cross-format evidence into a false diff', () => {
  const entries = (fingerprint) => [
    { id: 'same', parentId: 'card', childIndex: 0, name: 'Same', input: { layout: gridLayout }, projectionEvidence: [{ feature: 'grid-layout', fingerprint }] },
    { id: 'anchor-one', parentId: 'card', childIndex: 1, name: 'Anchor one' },
    { id: 'anchor-two', parentId: 'card', childIndex: 2, name: 'Anchor two' },
  ];
  const before = snapshot(base(entries('sha256:local')), 'local');
  const after = snapshot(base(entries('sha256:remote')));
  const result = createInspectDiff(before, after);
  assert.deepEqual(result.scopes, []);
  assert.deepEqual(result.summary, { added: 0, removed: 0, changed: 0, indeterminate: 0, propertiesChanged: 0 });

  const oneSided = createInspectDiff(
    snapshot(base(entries('sha256:local')), 'local'),
    snapshot(base(entries('sha256:remote').map((entry) => ({ ...entry, projectionEvidence: [] })))),
  );
  assert.deepEqual(oneSided.scopes, []);
});

test('keeps token metadata separate from resolved CSS and renders only proven reference changes', () => {
  const sizing = availableValue({ horizontal: 'fixed', vertical: 'fixed', grow: null, align: null, positioning: 'auto' });
  const tokenNode = (name, variableId = 'same-token') => ({
    id: 'token', parentId: 'card', childIndex: 0, name: 'Token',
    input: {
      sizing,
      size: availableValue({ x: 20, y: 10 }),
      boundVariables: availableValue([{ field: 'size', target: 'width', variableId, name }]),
    },
  });
  const metadataOnly = createInspectDiff(
    snapshot(base([tokenNode('--width')])),
    snapshot(base([tokenNode(null)])),
  );
  assert.deepEqual(metadataOnly.scopes, []);

  const changed = createInspectDiff(
    snapshot(base([tokenNode('--old-width', 'old-token')])),
    snapshot(base([tokenNode('--new-width', 'new-token')])),
  );
  const width = changed.scopes.flatMap((scope) => scope.layers).find((layer) => layer.after?.id === 'token').properties[0];
  assert.equal(width.kind, 'changed');
  assert.deepEqual([width.before.value, width.after.value], [
    'var(--old-width, 20px)',
    'var(--new-width, 20px)',
  ]);
  for (const kind of ['local', 'remote']) {
    const tokenSnapshot = name => ({ ...snapshot(base([tokenNode(name)]), kind),
      identity: stableSourceIdentity(kind === 'local' ? 'local-origin-file' : 'figma-main-file', 'SameFile'),
    });
    const renamed = createInspectDiff(
      tokenSnapshot('--old-width'),
      tokenSnapshot('--new-width'),
    );
    const property = renamed.scopes.flatMap(scope => scope.layers).flatMap(layer => layer.properties)[0];
    assert.equal(property.kind, 'changed', kind);
    assert.deepEqual([property.before.value, property.after.value], ['var(--old-width, 20px)', 'var(--new-width, 20px)']);
    for (const [beforeName, afterName] of [[null, '--width'], ['--width', null], ['var(--width)', '--width'], ['--width', 'var(--width)']]) {
      assert.deepEqual(createInspectDiff(tokenSnapshot(beforeName), tokenSnapshot(afterName)).scopes, [], `${kind}: unknown syntax is not a proven rename`);
    }
  }
});

test('cross-format opaque variable identities do not fabricate retargets, while CSS and resolved names remain observable', () => {
  const entry = (variableId, width = 20, name = null) => ({
    id: 'token', parentId: 'card', childIndex: 0, name: 'Token', input: {
      sizing: availableValue({ horizontal: 'fixed', vertical: 'fixed', grow: null, align: null, positioning: 'auto' }),
      size: availableValue({ x: width, y: 10 }),
      boundVariables: availableValue([{ field: 'size', target: 'width', variableId, name }]),
    },
  });
  const anchor = { id: 'anchor', parentId: 'card', childIndex: 1, name: 'Anchor' };
  const compare = (left, right) => createInspectDiff(snapshot(base([left, anchor]), 'local'), snapshot(base([right, anchor])));
  const equivalent = compare(entry('asset-key'), entry('VariableID:published-key/1:2'));
  assert.equal(equivalent.lineage.kind, 'node-graph');
  assert.deepEqual(equivalent.summary, { added: 0, removed: 0, changed: 0, propertiesChanged: 0, indeterminate: 0 });
  const changed = compare(entry('asset-key'), entry('VariableID:published-key/1:2', 24));
  const property = changed.scopes.flatMap(s => s.layers).find(n => n.after.id === 'token').properties[0];
  assert.equal(property.kind, 'changed');
  assert.deepEqual([property.before.value, property.after.value], ['20px', '24px']);
  const resolved = compare(entry('asset-key', 20, '--old'), entry('VariableID:published-key/1:2', 20, '--new'));
  assert.match(renderInspectDiff(resolved), /var\(--old, 20px\)/);
  assert.match(renderInspectDiff(resolved), /var\(--new, 20px\)/);
});

test('preserves unavailable families, mixed typography, and component-property namespaces', () => {
  const solid = { kind: 'solid', visible: true, opacity: 1, blendMode: 'normal', color: { r: 1, g: 0, b: 0, a: 1 }, gradientStops: null, gradientTransform: null, imageRef: null, scaleMode: null };
  const fillResult = createInspectDiff(
    snapshot(base([{ id: 'fill', parentId: 'card', childIndex: 0, name: 'Fill', input: { fills: unavailableValue('not-in-source-format') } }])),
    snapshot(base([{ id: 'fill', parentId: 'card', childIndex: 0, name: 'Fill', input: { fills: availableValue([solid]) } }])),
  );
  const background = fillResult.scopes.flatMap((scope) => scope.layers).find((layer) => layer.after?.id === 'fill').properties[0];
  assert.deepEqual([background.kind, background.before.state, background.after.state], ['indeterminate', 'unavailable', 'value']);

  const typography = {
    fontFamily: 'Inter', fontStyle: 'Regular', fontSize: 16, fontWeight: 400,
    lineHeight: { unit: 'auto', value: null }, letterSpacing: { unit: 'pixels', value: 0 },
    textCase: 'original', textDecoration: 'none', alignHorizontal: 'left',
    alignVertical: 'top', autoResize: 'none',
  };
  const mixedResult = createInspectDiff(
    snapshot(base([{ id: 'text', parentId: 'card', childIndex: 0, name: 'Text', type: 'TEXT', input: { typography: availableValue({ ...typography, mixed: true }) } }])),
    snapshot(base([{ id: 'text', parentId: 'card', childIndex: 0, name: 'Text', type: 'TEXT', input: { typography: availableValue({ ...typography, mixed: false }) } }])),
  );
  const typographyChanges = mixedResult.scopes.flatMap((scope) => scope.layers).find((layer) => layer.after?.id === 'text').properties;
  assert.ok(typographyChanges.every((change) => change.kind === 'indeterminate'));
  assert.deepEqual(typographyChanges.map((change) => change.property), [
    'font-family', 'font-style', 'font-size', 'font-weight', 'font-variant-caps',
    'line-height', 'letter-spacing', 'text-transform', 'text-decoration', 'text-align',
  ]);

  const componentProperties = availableValue([
    { sourceKey: 'opacity', displayName: 'Opacity choice', type: 'text', order: 0, value: availableValue('A'), valueKey: ABSENT },
  ]);
  const collision = createInspectDiff(
    snapshot(base([{ id: 'instance', parentId: 'card', childIndex: 0, name: 'Instance', type: 'INSTANCE', input: { opacity: availableValue(0.5) }, componentProperties }])),
    snapshot(base([{ id: 'instance', parentId: 'card', childIndex: 0, name: 'Instance', type: 'INSTANCE', input: { opacity: availableValue(1) }, componentProperties }])),
  );
  const collisionChanges = collision.scopes.flatMap((scope) => scope.layers).find((layer) => layer.after?.id === 'instance').properties;
  assert.deepEqual(collisionChanges.map((change) => [change.group, change.property]), [['style', 'opacity']]);
});

test('a changed unresolved token never hides the known CSS fallback or an added declaration', () => {
  const layer = (width, id) => ({ id: 'token', parentId: 'card', childIndex: 0, name: 'Token', input: {
    size: availableValue({ x: width, y: 20 }),
    sizing: availableValue({ horizontal: 'fixed', vertical: 'fixed', grow: null, align: null, positioning: 'auto' }),
    boundVariables: availableValue([{ field: 'size', target: 'width', variableId: id, name: null }]),
  } });
  const changed = createInspectDiff(snapshot(base([layer(1000, 'old')])), snapshot(base([layer(12, 'new')])));
  const width = changed.scopes.flatMap(scope => scope.layers).flatMap(layer => layer.properties).find(property => property.property === 'width');
  assert.equal(width.kind, 'changed');
  assert.deepEqual([width.before.value, width.after.value], ['1000px', '12px']);
  const output = renderInspectDiff(changed);
  assert.match(output, /- width: 1000px;\n\+ width: 12px;/u);
  assert.doesNotMatch(output, /unresolved-variable/u);

  const added = createInspectDiff(snapshot(base()), snapshot(base([layer(12, 'new')])));
  const addedWidth = added.scopes.flatMap(scope => scope.layers).flatMap(layer => layer.properties).find(property => property.property === 'width');
  assert.equal(addedWidth.kind, 'changed');
  assert.equal(addedWidth.after.value, '12px');

  const retarget = createInspectDiff(snapshot(base([layer(12, 'old')])), snapshot(base([layer(12, 'new')])));
  assert.equal(retarget.summary.indeterminate, 1, 'a pure token retarget still preserves its uncertainty');
});

test('does not report document-local parent IDs as a definition-key move', () => {
  const before = snapshot(tree([
    { id: 'doc-before', parentId: null, childIndex: 0, name: 'Document', type: 'DOCUMENT' },
    { id: 'page-before', parentId: 'doc-before', childIndex: 0, name: 'Page', type: 'PAGE' },
    { id: 'component-before', parentId: 'page-before', childIndex: 0, name: 'Card', type: 'COMPONENT', definitionKey: availableValue('published-card') },
  ]));
  const after = {
    ...snapshot(tree([
      { id: 'doc-after', parentId: null, childIndex: 0, name: 'Document', type: 'DOCUMENT' },
      { id: 'page-after', parentId: 'doc-after', childIndex: 0, name: 'Page', type: 'PAGE' },
      { id: 'component-after', parentId: 'page-after', childIndex: 0, name: 'Card', type: 'COMPONENT', definitionKey: availableValue('published-card') },
    ])),
    source: { kind: 'remote', url: 'https://www.figma.com/design/OtherFile', fileKey: 'OtherFile' },
    identity: stableSourceIdentity('figma-main-file', 'OtherFile'),
  };
  const layers = createInspectDiff(before, after).scopes.flatMap((scope) => scope.layers);
  assert.equal(
    layers.some((layer) => layer.before?.id === 'component-before' && layer.after?.id === 'component-after'),
    false,
  );
});

test('represents unsupported paint changes once under the concrete property', () => {
  const paint = (kind, scaleMode = null) => kind === 'image'
    ? { kind, visible: true, opacity: 1, blendMode: 'normal', color: null, gradientStops: null, gradientTransform: null, imageRef: 'sha256:image', scaleMode }
    : { kind, visible: true, opacity: 1, blendMode: 'normal', color: null, gradientStops: [{ position: 0, color: { r: kind === 'gradient-linear' ? 1 : 0, g: 0, b: 0, a: 1 } }], gradientTransform: { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 }, imageRef: null, scaleMode: null };
  const gradientResult = createInspectDiff(
    snapshot(base([{ id: 'paint', parentId: 'card', childIndex: 0, name: 'Paint', input: { fills: availableValue([paint('gradient-linear')]) }, projectionEvidence: [{ feature: 'gradient-paint', fingerprint: 'raw-local-a' }] }])),
    snapshot(base([{ id: 'paint', parentId: 'card', childIndex: 0, name: 'Paint', input: { fills: availableValue([paint('gradient-radial')]) }, projectionEvidence: [{ feature: 'gradient-paint', fingerprint: 'raw-local-b' }] }])),
  );
  const gradientChanges = gradientResult.scopes.flatMap((scope) => scope.layers).find((layer) => layer.after?.id === 'paint').properties;
  assert.deepEqual(gradientChanges.map((change) => [change.group, change.property ?? change.feature]), [['style', 'background']]);
  assert.equal(gradientResult.summary.indeterminate, 1);

  const imageResult = createInspectDiff(
    snapshot(base([{ id: 'image', parentId: 'card', childIndex: 0, name: 'Image', input: { fills: availableValue([paint('image', 'fit')]) } }])),
    snapshot(base([{ id: 'image', parentId: 'card', childIndex: 0, name: 'Image', input: { fills: availableValue([paint('image', 'crop')]) } }])),
  );
  assert.deepEqual(
    imageResult.scopes.flatMap((scope) => scope.layers).find((layer) => layer.after?.id === 'image').properties.map((change) => [change.kind, change.property]),
    [['indeterminate', 'background']],
  );

  const crossFormatEntries = (gradient) => [
    { id: 'paint', parentId: 'card', childIndex: 0, name: 'Paint', input: { fills: availableValue([gradient]) }, projectionEvidence: [{ feature: 'gradient-paint', fingerprint: gradient.kind }] },
    { id: 'anchor-a', parentId: 'card', childIndex: 1, name: 'Anchor A' },
    { id: 'anchor-b', parentId: 'card', childIndex: 2, name: 'Anchor B' },
  ];
  const crossFormat = createInspectDiff(
    snapshot(base(crossFormatEntries(paint('gradient-linear'))), 'local'),
    snapshot(base(crossFormatEntries(paint('gradient-radial')))),
  );
  assert.deepEqual(crossFormat.scopes, []);

  const oneSided = createInspectDiff(
    snapshot(base([
      { id: 'anchor-a', parentId: 'card', childIndex: 0, name: 'Anchor A' },
      { id: 'anchor-b', parentId: 'card', childIndex: 1, name: 'Anchor B' },
      { id: 'anchor-c', parentId: 'card', childIndex: 2, name: 'Anchor C' },
    ]), 'local'),
    snapshot(base([
      { id: 'anchor-a', parentId: 'card', childIndex: 0, name: 'Anchor A' },
      { id: 'anchor-b', parentId: 'card', childIndex: 1, name: 'Anchor B' },
      { id: 'anchor-c', parentId: 'card', childIndex: 2, name: 'Anchor C' },
      { id: 'grid', parentId: 'card', childIndex: 3, name: 'Grid', input: { layout: gridLayout }, projectionEvidence: [{ feature: 'grid-layout', fingerprint: 'remote-grid' }] },
    ])),
  );
  const addedGrid = oneSided.scopes.flatMap((scope) => scope.layers).find((layer) => layer.after?.id === 'grid');
  assert.deepEqual(addedGrid.properties.map((change) => [change.group, change.feature, change.before.state, change.after.state]), [
    ['projection', 'grid-layout', 'absent', 'unavailable'],
  ]);
});

test('detects same-format gradient geometry changes carried by adapter evidence', () => {
  const gradient = {
    kind: 'gradient-linear', visible: true, opacity: 1, blendMode: 'normal', color: null,
    gradientStops: [{ position: 0, color: { r: 1, g: 0, b: 0, a: 1 } }],
    gradientTransform: null, imageRef: null, scaleMode: null,
  };
  const withHandles = (fingerprint) => snapshot(base([{
    id: 'paint', parentId: 'card', childIndex: 0, name: 'Paint',
    input: { fills: availableValue([gradient]) },
    projectionEvidence: [{ feature: 'gradient-paint', fingerprint }],
  }]));
  const result = createInspectDiff(withHandles('handles-before'), withHandles('handles-after'));
  const changes = result.scopes.flatMap((scope) => scope.layers)
    .find((layer) => layer.after?.id === 'paint').properties;
  assert.deepEqual(changes.map((change) => [change.kind, change.property]), [
    ['indeterminate', 'background'],
  ]);
  assert.equal(result.complete, false);
});

test('detects token changes on typography and individual padding targets', () => {
  const input = (fontId, paddingId) => ({
    layout: availableValue({
      mode: 'horizontal', wrap: 'no-wrap', itemSpacing: null, counterAxisSpacing: null,
      padding: { top: 4, right: 8, bottom: 12, left: 16 },
      primaryAxisAlign: 'min', counterAxisAlign: 'min',
    }),
    typography: availableValue({
      fontFamily: 'Inter', fontStyle: 'Regular', fontSize: 16, fontWeight: 400,
      lineHeight: { unit: 'auto', value: null }, letterSpacing: { unit: 'pixels', value: 0 },
      textCase: 'original', textDecoration: 'none', alignHorizontal: 'left', alignVertical: 'top', autoResize: 'none', mixed: false,
    }),
    boundVariables: availableValue([
      { field: 'typography', target: 'fontSize[0]', variableId: fontId, name: `--${fontId}` },
      { field: 'layout', target: 'paddingRight', variableId: paddingId, name: `--${paddingId}` },
    ]),
  });
  const result = createInspectDiff(
    snapshot(base([{ id: 'tokens', parentId: 'card', childIndex: 0, name: 'Tokens', type: 'TEXT', input: input('font-old', 'space-old') }])),
    snapshot(base([{ id: 'tokens', parentId: 'card', childIndex: 0, name: 'Tokens', type: 'TEXT', input: input('font-new', 'space-new') }])),
  );
  const changes = result.scopes.flatMap((scope) => scope.layers).find((layer) => layer.after?.id === 'tokens').properties;
  assert.deepEqual(changes.map((change) => change.property), ['padding-right', 'font-size']);
  assert.ok(changes.every((change) => change.kind === 'changed'));
});

test('renders indexed REST paint bindings in border token changes', () => {
  const input = (paintId) => ({
    strokes: availableValue({
      paints: [{ kind: 'solid', visible: true, opacity: 1, blendMode: 'normal', color: { r: 0, g: 0, b: 0, a: 1 }, gradientStops: null, gradientTransform: null, imageRef: null, scaleMode: null }],
      weight: 1, individualWeights: null, align: 'inside', dashPattern: null,
    }),
    boundVariables: availableValue([
      { field: 'strokes', target: 'paint[0]', variableId: paintId, name: `--${paintId}` },
    ]),
  });
  const result = createInspectDiff(
    snapshot(base([{ id: 'border-token', parentId: 'card', childIndex: 0, name: 'Border', input: input('old-paint') }])),
    snapshot(base([{ id: 'border-token', parentId: 'card', childIndex: 0, name: 'Border', input: input('new-paint') }])),
  );
  const border = result.scopes.flatMap((scope) => scope.layers)
    .find((layer) => layer.after?.id === 'border-token').properties[0];
  assert.deepEqual([border.before.value, border.after.value], [
    '1px solid var(--old-paint, #000000)',
    '1px solid var(--new-paint, #000000)',
  ]);
});

test('detects token changes when resolved values are omitted defaults', () => {
  const input = (opacityId, paddingId) => ({
    layout: availableValue({
      mode: 'horizontal', wrap: 'no-wrap', itemSpacing: null, counterAxisSpacing: null,
      padding: { top: 0, right: 0, bottom: 0, left: 0 },
      primaryAxisAlign: 'min', counterAxisAlign: 'min',
    }),
    opacity: availableValue(1),
    boundVariables: availableValue([
      { field: 'opacity', target: 'opacity', variableId: opacityId, name: `--${opacityId}` },
      { field: 'layout', target: 'paddingRight', variableId: paddingId, name: `--${paddingId}` },
    ]),
  });
  const result = createInspectDiff(
    snapshot(base([{ id: 'defaults', parentId: 'card', childIndex: 0, name: 'Defaults', input: input('opacity-old', 'space-old') }])),
    snapshot(base([{ id: 'defaults', parentId: 'card', childIndex: 0, name: 'Defaults', input: input('opacity-new', 'space-new') }])),
  );
  const changes = result.scopes.flatMap((scope) => scope.layers).find((layer) => layer.after?.id === 'defaults').properties;
  assert.deepEqual(changes.map((change) => change.property), ['padding-right', 'opacity']);
  assert.ok(changes.every((change) => change.kind === 'changed'));
});

test('unknown font weight is indeterminate rather than a false added CSS property', () => {
  const text = (fontWeight) => snapshot(base([{
    id: 'label', parentId: 'card', childIndex: 0, name: 'Label', type: 'TEXT',
    input: { typography: availableValue({
      fontFamily: 'Inter', fontStyle: 'Regular', fontSize: 16, fontWeight,
      lineHeight: { unit: 'auto', value: null }, letterSpacing: { unit: 'pixels', value: 0 },
      textCase: 'original', textDecoration: 'none', alignHorizontal: 'left',
      alignVertical: 'top', autoResize: 'none', mixed: false,
    }) },
  }]));
  const result = createInspectDiff(text(null), text(400));
  const weight = result.scopes.flatMap((scope) => scope.layers)
    .flatMap((layer) => layer.properties).find((property) => property.property === 'font-weight');
  assert.equal(weight.kind, 'indeterminate');
  assert.deepEqual(weight.before, { state: 'unavailable', reason: 'not-in-source-format' });
  assert.deepEqual(weight.after, { state: 'value', value: '400' });
  assert.equal(result.summary.propertiesChanged, 0);
  assert.equal(createInspectDiff(text(400), text(700)).summary.propertiesChanged, 1);
});

test('cross-format instance expansion is one explicit uncertainty, not added layers', () => {
  const shared = [
    { id: 'doc', parentId: null, childIndex: 0, name: 'Document', type: 'DOCUMENT' },
    { id: 'page', parentId: 'doc', childIndex: 0, name: 'Page', type: 'PAGE' },
    { id: 'card', parentId: 'page', childIndex: 0, name: 'Card', type: 'COMPONENT' },
    ...Array.from({ length: 20 }, (_, index) => ({
      id: `anchor-${index}`, parentId: 'card', childIndex: index,
      name: `Anchor ${index}`, type: 'RECTANGLE',
    })),
    { id: 'instance', parentId: 'card', childIndex: 20, name: 'Button', type: 'INSTANCE' },
  ];
  const expansion = [
    { id: 'expanded', parentId: 'instance', childIndex: 0, name: 'Label', type: 'TEXT' },
    { id: 'expanded-child', parentId: 'expanded', childIndex: 0, name: 'Detail', type: 'RECTANGLE' },
  ];
  const local = snapshot(tree(shared), 'local');
  const remote = snapshot(tree([...shared, ...expansion]), 'remote');
  for (const [before, after] of [[local, remote], [remote, local]]) {
    const diff = createInspectDiff(before, after);
    const layers = diff.scopes.flatMap((scope) => scope.layers);
    assert.equal(diff.lineage.kind, 'node-graph');
    assert.equal(diff.summary.added, 0);
    assert.equal(diff.summary.removed, 0);
    assert.equal(diff.complete, false);
    assert.equal(layers.some((layer) => layer.after?.id === 'expanded' || layer.before?.id === 'expanded'), false);
    const instance = layers.find((layer) => layer.after?.id === 'instance');
    const evidence = instance.properties.find((property) => property.group === 'projection' && property.feature === 'instance-subtree');
    assert.ok(evidence);
    const missing = before.source.kind === 'local' ? evidence.before : evidence.after;
    const observed = before.source.kind === 'remote' ? evidence.before : evidence.after;
    assert.deepEqual(missing, { state: 'unavailable', reason: 'not-in-source-format' });
    assert.deepEqual(observed, { state: 'value', value: '2 nodes' });
    const rendered = renderInspectDiff(diff);
    assert.match(rendered, /\? instance-subtree: .*2 nodes/u);
    assert.doesNotMatch(rendered, /layer \/dev\/null -> TEXT/u);
  }
});

test('an instance with local children retains concrete cross-format additions', () => {
  const shared = [
    { id: 'doc', parentId: null, childIndex: 0, name: 'Document', type: 'DOCUMENT' },
    { id: 'page', parentId: 'doc', childIndex: 0, name: 'Page', type: 'PAGE' },
    { id: 'card', parentId: 'page', childIndex: 0, name: 'Card', type: 'COMPONENT' },
    ...Array.from({ length: 20 }, (_, index) => ({ id: `anchor-${index}`, parentId: 'card', childIndex: index, name: `Anchor ${index}`, type: 'RECTANGLE' })),
    { id: 'instance', parentId: 'card', childIndex: 20, name: 'Button', type: 'INSTANCE' },
    { id: 'existing', parentId: 'instance', childIndex: 0, name: 'Existing', type: 'TEXT' },
  ];
  const local = snapshot(tree(shared), 'local');
  const remote = snapshot(tree([...shared, { id: 'added', parentId: 'instance', childIndex: 1, name: 'Added', type: 'TEXT' }]), 'remote');
  const diff = createInspectDiff(local, remote);
  assert.equal(diff.summary.added, 1);
  assert.equal(diff.scopes.flatMap((scope) => scope.layers).some((layer) => layer.after?.id === 'added'), true);
});

const incompleteSubtree = [{ feature: 'instance-subtree', fingerprint: 'unresolved-branch' }];
function partialExpansion({ kind = 'local', incomplete = true, type = 'SLOT', extra = [], opacity = 0.5 } = {}) {
  const result = snapshot(base([
    ...Array.from({ length: 20 }, (_, index) => ({
      id: `anchor-${index}`, parentId: 'card', childIndex: index,
      name: `Anchor ${index}`, type: 'RECTANGLE',
    })),
    { id: 'boundary', parentId: 'card', childIndex: 20, name: 'Content', type,
      projectionEvidence: incomplete ? incompleteSubtree : [] },
    { id: 'known', parentId: 'boundary', childIndex: 0, name: 'Known', type: 'FRAME', input: { opacity: availableValue(opacity) } },
    ...extra,
  ]), kind);
  if (kind === 'local') result.identity = stableSourceIdentity('local-origin-file', 'same-origin');
  return result;
}
const expandedBranch = [
  { id: 'expanded', parentId: 'boundary', childIndex: 1, name: 'Expanded', type: 'FRAME' },
  { id: 'expanded-child', parentId: 'expanded', childIndex: 0, name: 'Label', type: 'TEXT' },
];

test('explicit partial instance boundaries collapse missing cross-format descendants for any boundary type', () => {
  for (const type of ['INSTANCE', 'SLOT', 'FRAME']) {
    const local = partialExpansion({ type });
    const remote = partialExpansion({ kind: 'remote', incomplete: false, type, extra: expandedBranch, opacity: 1 });
    for (const [before, after] of [[local, remote], [remote, local]]) {
      const diff = createInspectDiff(before, after);
      assert.equal(diff.lineage.kind, 'node-graph');
      assert.equal(diff.summary.added, 0);
      assert.equal(diff.summary.removed, 0);
      assert.equal(diff.summary.indeterminate, 1);
      assert.equal(diff.summary.propertiesChanged, 1, 'observed children retain their property changes');
      const layers = diff.scopes.flatMap(scope => scope.layers);
      assert.deepEqual(new Set(layers.map(layer => layer.after.id)), new Set(['boundary', 'known']));
      const uncertain = layers.find(layer => layer.after.id === 'boundary').properties;
      assert.equal(uncertain.length, 1);
      assert.equal(uncertain[0].feature, 'instance-subtree');
      assert.deepEqual(before.source.kind === 'local' ? uncertain[0].before : uncertain[0].after,
        unavailableValue('unsupported-projection'));
      assert.deepEqual(before.source.kind === 'remote' ? uncertain[0].before : uncertain[0].after,
        availableValue('2 nodes'));
    }
  }
});

test('local expansion becoming available stays uncertain without suppressing genuine additions in complete branches', () => {
  const unresolved = partialExpansion();
  const resolved = partialExpansion({ incomplete: false, extra: [
    ...expandedBranch,
    { id: 'known-added', parentId: 'known', childIndex: 0, name: 'New known child', type: 'TEXT' },
    { id: 'outside-added', parentId: 'card', childIndex: 21, name: 'New outside child', type: 'TEXT' },
  ] });
  for (const [before, after] of [[unresolved, resolved], [resolved, unresolved]]) {
    const diff = createInspectDiff(before, after);
    assert.equal(diff.lineage.kind, 'source-id');
    const forward = before === unresolved;
    assert.equal(diff.summary.added, forward ? 2 : 0);
    assert.equal(diff.summary.removed, forward ? 0 : 2);
    assert.equal(diff.summary.indeterminate, 1, 'existing boundary evidence must not duplicate the counted uncertainty');
    const layers = diff.scopes.flatMap(scope => scope.layers);
    assert.deepEqual(new Set(layers.map(layer => (layer.after ?? layer.before).id)),
      new Set(['boundary', 'known-added', 'outside-added']));
    const uncertainty = layers.find(layer => layer.after?.id === 'boundary').properties[0];
    assert.deepEqual(forward ? uncertainty.before : uncertainty.after, unavailableValue('unsupported-projection'));
    assert.deepEqual(forward ? uncertainty.after : uncertainty.before, availableValue('2 nodes'));
  }
});

test('two partial local expansions produce one uncertainty and preserve complete child additions', () => {
  const before = partialExpansion({ extra: [{ id: 'left', parentId: 'boundary', childIndex: 1, name: 'Left', type: 'FRAME' }] });
  const after = partialExpansion({ extra: [
    { id: 'right', parentId: 'boundary', childIndex: 1, name: 'Right', type: 'FRAME' },
    { id: 'known-added', parentId: 'known', childIndex: 0, name: 'Known addition', type: 'TEXT' },
  ] });
  const diff = createInspectDiff(before, after);
  assert.equal(diff.summary.added, 1);
  assert.equal(diff.summary.removed, 0);
  assert.equal(diff.summary.indeterminate, 1, 'identical boundary fingerprints do not prove unmatched children absent');
  const uncertainty = diff.scopes.flatMap(scope => scope.layers).find(layer => layer.after?.id === 'boundary').properties;
  assert.equal(uncertainty.length, 1);
  assert.deepEqual(uncertainty[0].before, unavailableValue('unsupported-projection'));
  assert.deepEqual(uncertainty[0].after, unavailableValue('unsupported-projection'));
});

test('same-format complete empty instances retain concrete additions', () => {
  const before = partialExpansion({ type: 'INSTANCE', incomplete: false });
  const after = partialExpansion({ type: 'INSTANCE', incomplete: false, extra: expandedBranch });
  before.nodes = before.nodes.filter(node => node.id !== 'known');
  after.nodes = after.nodes.filter(node => node.id !== 'known');
  const diff = createInspectDiff(before, after);
  assert.equal(diff.summary.added, 2);
  assert.equal(diff.summary.indeterminate, 0);
});
