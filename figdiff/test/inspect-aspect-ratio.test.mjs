import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { normalizeRemoteDocument, classifyRemoteRawField } from '../src/normalize/remote.ts';
import { ABSENT, availableValue, unavailableValue } from '../src/normalize/model.ts';
import { projectSnapshot } from '../src/inspect/project.ts';
import { createInspectDiff } from '../src/inspect/diff.ts';
import { restDocument } from '../src/sources/rest-json.ts';

function remote(ratio, extra = {}) {
  return normalizeRemoteDocument({
    fileKey: 'Ratios', branchOfFileKey: null, versionId: 'v1', name: 'Ratios',
    schemaVersion: 0, lastModified: '2026-10-08T10:23:06Z', editorType: 'figma',
    requestShape: 'v1/files/:key', sha256: 'b'.repeat(64), body: {
      name: 'Ratios', version: 'v1', document: { id: '0:0', type: 'DOCUMENT', name: 'Document', children: [
        { id: '0:1', type: 'CANVAS', name: 'Page', children: [
          { id: '1:1', type: 'FRAME', name: 'Ratio', size: { x: 200, y: 100 },
            ...(ratio === undefined ? {} : { targetAspectRatio: ratio }), ...extra },
        ] },
      ] },
    },
  });
}
const field = snapshot => snapshot.nodes.find(node => node.id === '1:1').inspectInput.aspectRatio;
const property = snapshot => projectSnapshot(snapshot).get('1:1').properties.get('aspect-ratio');

test('original captured target ratios produce exact aspect-ratio declarations in both available adapters', async () => {
  const dir = new URL('./fixtures/inspect-captures/', import.meta.url);
  const capture = JSON.parse(readFileSync(new URL('design-kit-20261008.json', dir), 'utf8'));
  const body = readFileSync(new URL(capture.provenance.rest.snapshotFile, dir), 'utf8');
  const remoteSnapshot = normalizeRemoteDocument(restDocument(JSON.parse(body), {
    fileKey: capture.provenance.rest.fileKey, versionId: capture.provenance.rest.versionId,
  }));
  let remoteRatios = 0;
  for (const [kind, snapshot] of [['remote', remoteSnapshot]]) {
    const projected = projectSnapshot(snapshot);
    for (const recorded of capture.captures) {
      if (!projected.has(recorded.capturedNodeId)) continue;
      const expected = recorded.css.find(([key]) => key === 'aspect-ratio')?.[1];
      const actual = projected.get(recorded.capturedNodeId).properties.get('aspect-ratio');
      assert.equal(actual?.value.value, expected, `${kind} ${recorded.capturedNodeId}`);
      if (expected !== undefined) remoteRatios++;
    }
  }
  assert.equal(remoteRatios, 4);
  for (const snapshot of [remoteSnapshot]) {
    const loader = snapshot.nodes.find(node => node.id === '6148:7000');
    assert.deepEqual(loader.inspectInput.aspectRatio, availableValue({ x: 44, y: 44 }));
    assert.deepEqual(loader.inspectInput.size, availableValue({ x: 24, y: 24 }), 'target dimensions are independent of current dimensions');
  }
  // This tests the original aspect-ratio declarations, not a complete Loader
  // golden: its captured width variable still requires proven token metadata.
});

test('adapters preserve explicit ratios and never infer a lock from current dimensions or legacy flags', () => {
  for (const normalize of [remote]) {
    assert.deepEqual(field(normalize({ x: 16, y: 9 })), availableValue({ x: 16, y: 9 }));
    assert.deepEqual(field(normalize()), ABSENT);
    assert.deepEqual(field(normalize(null)), ABSENT);
    assert.equal(property(normalize())?.value.value, undefined);
    for (const id of ['0:0', '0:1']) {
      assert.deepEqual(normalize({ x: 1, y: 1 }).nodes.find(node => node.id === id).inspectInput.aspectRatio, ABSENT);
    }
  }
  assert.deepEqual(field(remote(undefined, { preserveRatio: true })), ABSENT);
  assert.deepEqual(classifyRemoteRawField('targetAspectRatio'), { status: 'supported', target: 'aspectRatio' });
});

test('malformed explicit aspect ratios are refused instead of producing invalid CSS', () => {
  for (const ratio of [{ x: 0, y: 1 }, { x: 1, y: -1 }, { x: 1 }, { y: 1 },
    { x: '1', y: 1 }, { x: NaN, y: 1 }, { x: 1, y: Infinity }, [], '1/1']) {
    for (const normalize of [remote]) assert.throws(() => normalize(ratio), { code: 'E_PARSE' });
  }
});

test('ratio locking and changes remain visible while equivalent target proportions compare equally', () => {
  for (const normalize of [remote]) {
    assert.equal(property(normalize({ x: 44, y: 44 })).value.value, '1/1');
    assert.equal(property(normalize({ x: 160, y: 90 })).value.value, '16/9');
    assert.equal(property(normalize({ x: 0.5, y: 0.25 })).value.value, '2/1');
    const same = createInspectDiff(normalize({ x: 160, y: 90 }), normalize({ x: 16, y: 9 }));
    assert.equal(same.summary.changed, 0);
    assert.equal(property(normalize({ x: 4.5, y: 3 })).value.value, '3/2');
    assert.equal(createInspectDiff(normalize({ x: 4.5, y: 3 }), normalize({ x: 3, y: 2 })).summary.changed, 0);
    for (const ratio of [{ x: 1e300, y: 5e299 }, { x: 1e-300, y: 5e-301 }]) {
      assert.equal(property(normalize(ratio)).value.value, '2/1');
    }
    for (const ratio of [{ x: Number.MAX_VALUE, y: Number.MIN_VALUE }, { x: Number.MIN_VALUE, y: Number.MAX_VALUE }]) {
      const css = property(normalize(ratio)).value.value;
      const dimensions = css.split('/').map(Number);
      assert.ok(dimensions.every(value => Number.isFinite(value) && value > 0), css);
    }
    for (const [before, after] of [[undefined, { x: 16, y: 9 }], [{ x: 16, y: 9 }, null],
      [{ x: 16, y: 9 }, { x: 4, y: 3 }]]) {
      const diff = createInspectDiff(normalize(before), normalize(after));
      const changed = diff.scopes.flatMap(scope => scope.layers).flatMap(layer => layer.properties)
        .find(property => property.property === 'aspect-ratio');
      assert.equal(changed.kind, 'changed');
    }
  }
});

test('projection retains unavailable ratio state and rejects invalid programmatic ratios', () => {
  const withRatio = ratio => {
    const snapshot = remote();
    return { ...snapshot, nodes: snapshot.nodes.map(node => node.id === '1:1'
      ? { ...node, inspectInput: { ...node.inspectInput, aspectRatio: ratio } } : node) };
  };
  const uncertain = projectSnapshot(withRatio(unavailableValue('unsupported-projection'))).get('1:1');
  assert.equal(uncertain.unavailableProperties.get('aspect-ratio'), 'unsupported-projection');
  for (const ratio of [{ x: 0, y: 1 }, { x: Infinity, y: 1 }]) {
    assert.throws(() => projectSnapshot(withRatio(availableValue(ratio))), { code: 'E_PROJECT' });
  }
});
