import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeRemoteDocument } from '../src/normalize/remote.ts';

const binding = snapshot => snapshot.nodes.find(node => node.id === '1:1').inspectInput.boundVariables.value[0];

test('REST file responses without variable metadata retain unknown display names', () => {
  const remote = normalizeRemoteDocument({ fileKey: 'Fixture', versionId: '1', name: 'Fixture', body: {
    name: 'Fixture', document: { id: '0:0', type: 'DOCUMENT', children: [{ id: '0:1', type: 'CANVAS', children: [
      { id: '1:1', name: 'Frame', type: 'FRAME', boundVariables: { size: { x: { type: 'VARIABLE_ALIAS', id: 'VariableID:2:1' } } } },
    ] }] }, components: {}, componentSets: {}, styles: {},
  } });
  assert.equal(binding(remote).name, null);
});
