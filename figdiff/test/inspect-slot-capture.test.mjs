import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { projectSnapshot } from '../src/inspect/project.ts';
import { normalizeRemoteDocument } from '../src/normalize/remote.ts';
import { restDocument } from '../src/sources/rest-json.ts';

const root = new URL('./fixtures/inspect-captures/', import.meta.url);
const capture = JSON.parse(readFileSync(new URL('design-kit-20261008.json', root), 'utf8'));
const slotIds = ['9153:16821', '9099:16702'];

test('real slot captures reproduce complete CSS, contextual sizing and frame capabilities in both adapters', async () => {
  const body = readFileSync(new URL(capture.provenance.rest.snapshotFile, root), 'utf8');
  const { fileKey, versionId } = capture.provenance.rest;
  const remote = normalizeRemoteDocument(restDocument(JSON.parse(body), { fileKey, versionId }));
  for (const [index, id] of slotIds.entries()) {
    const recorded = capture.captures.find(node => node.capturedNodeId === id);
    const expected = Object.fromEntries(recorded.css);
    for (const snapshot of [remote]) {
      const node = snapshot.nodes.find(node => node.id === id);
      assert.equal(node.type, 'SLOT');
      assert.equal(node.inspectInput.layout.value.mode, 'vertical');
      assert.equal(node.inspectInput.sizing.value.horizontal, 'fill');
      assert.equal(node.inspectInput.sizing.value.vertical, index === 0 ? 'hug' : 'fill');
      assert.deepEqual(node.inspectInput.clipsContent, { state: 'value', value: false });
      assert.deepEqual(node.inspectInput.fills, { state: 'absent' });
      assert.deepEqual(node.inspectInput.effects, { state: 'absent' });
      const projected = projectSnapshot(snapshot).get(id);
      const actual = Object.fromEntries([...projected.properties.values()]
        .filter(property => !['content', 'component-properties'].includes(property.group))
        .map(property => [property.key, property.value.value]));
      assert.deepEqual(actual, expected, `${snapshot.source.kind} ${id}`);
      assert.deepEqual(projected.unsupported, []);
    }
  }
});
