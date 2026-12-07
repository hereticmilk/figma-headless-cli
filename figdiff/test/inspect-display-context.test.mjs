import assert from 'node:assert/strict';
import test from 'node:test';
import { projectSnapshot } from '../src/inspect/project.ts';
import { createInspectDiff } from '../src/inspect/diff.ts';
import { ABSENT, availableValue as v, createInspectInput, INSPECT_INPUT_FIELDS, unavailableValue } from '../src/normalize/model.ts';

const empty = Object.fromEntries(INSPECT_INPUT_FIELDS.map(field => [field, ABSENT]));
const layout = mode => v({ mode, wrap: 'no-wrap', itemSpacing: 0, counterAxisSpacing: 0,
  padding: { top: 0, right: 0, bottom: 0, left: 0 }, primaryAxisAlign: 'min', counterAxisAlign: 'min' });
const sizing = horizontal => v({ horizontal, vertical: 'fixed', grow: 0, align: 'inherit', positioning: 'auto' });
const parentId = 'I12191:5818;2101:666';
const childId = 'I12191:5818;2780:6293';

function snapshot(parentLayout, childSizing) {
  const node = (id, parentId, input) => ({ id, parentId, type: 'FRAME', childIndex: 0,
    name: parentId === null ? 'Wrapper' : 'Label', breadcrumb: parentId === null ? ['Wrapper'] : ['Wrapper', 'Label'],
    text: ABSENT, definitionKey: ABSENT, componentProperties: ABSENT, projectionEvidence: [],
    inspectInput: createInspectInput({ ...empty, ...input }),
  });
  return {
    source: { kind: 'remote', fileKey: 'Fixture', url: 'https://www.figma.com/design/Fixture' },
    identity: { kind: 'stable', namespace: 'figma-main-file', value: 'Fixture' },
    revision: 'one', name: 'Fixture', branchOfFileKey: null, colorProfile: v('srgb'),
    nodes: [
      ...(parentLayout === null ? [] : [node(parentId, null, { layout: parentLayout, sizing: sizing('fixed') })]),
      node(childId, parentLayout === null ? null : parentId, { layout: layout('horizontal'), sizing: childSizing, size: v({ x: 100, y: 20 }) }),
    ],
  };
}
const projected = (parentLayout, childSizing) => projectSnapshot(snapshot(parentLayout, childSizing)).get(childId);
const display = (parentLayout, childSizing) => projected(parentLayout, childSizing).properties.get('display').value;

test('a hugging child cannot assume inline-flex when its parent layout is unavailable', () => {
  for (const reason of ['not-in-source-format', 'unresolved-variable', 'unsupported-projection']) {
    assert.deepEqual(display(unavailableValue(reason), sizing('hug')), unavailableValue(reason));
  }
});

test('known fixed width and known flex parents retain display facts despite unrelated missing context', () => {
  const unknown = unavailableValue('unresolved-variable');
  for (const horizontal of ['fixed', 'fill']) assert.deepEqual(display(unknown, sizing(horizontal)), v('flex'));
  assert.equal(projected(unknown, sizing('fixed')).properties.get('width').value.value, '100px');
  assert.equal(projected(unknown, sizing('fixed')).properties.get('height').value.value, '20px');
  for (const mode of ['horizontal', 'vertical']) {
    assert.deepEqual(display(layout(mode), unknown), v('flex'));
    assert.deepEqual(display(layout(mode), sizing('hug')), v('flex'));
  }
});

test('unknown child width sizing remains uncertain outside a proven flex parent', () => {
  const unknown = unavailableValue('not-in-source-format');
  for (const parent of [null, ABSENT, layout('none'), layout('grid'), unavailableValue('unresolved-variable')]) {
    assert.deepEqual(display(parent, unknown), unknown);
  }
  for (const parent of [null, ABSENT, layout('none'), layout('grid')]) {
    assert.deepEqual(display(parent, sizing('hug')), v('inline-flex'));
    assert.deepEqual(display(parent, sizing('fixed')), v('flex'));
  }
});

test('resolving parent layout becomes an explicit display uncertainty, not a known inline-to-block edit', () => {
  const before = snapshot(unavailableValue('unresolved-variable'), sizing('hug'));
  const after = snapshot(layout('horizontal'), sizing('hug'));
  const diff = createInspectDiff(before, after);
  const child = diff.scopes.flatMap(scope => scope.layers).find(layer => layer.after?.id === childId);
  const change = child.properties.find(property => property.property === 'display');
  assert.equal(change.kind, 'indeterminate');
  assert.deepEqual(change.before, unavailableValue('unresolved-variable'));
  assert.deepEqual(change.after, v('flex'));
});
