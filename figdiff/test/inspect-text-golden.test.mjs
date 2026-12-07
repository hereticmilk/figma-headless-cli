import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { projectSnapshot } from '../src/inspect/project.ts';
import { normalizeRemoteDocument } from '../src/normalize/remote.ts';
import { restDocument } from '../src/sources/rest-json.ts';

const goldenRoot = new URL('./fixtures/inspect-golden/', import.meta.url);
const fixture = JSON.parse(readFileSync(new URL('text-labels-captured.json', goldenRoot), 'utf8'));

test('complete text goldens retain all captured CSS and substantiate remote profile enrichment', async () => {
  const { remoteAdapter, css } = fixture.provenance;
  const proof = remoteAdapter.colorProfileProvenance;
  const source = JSON.parse(readFileSync(new URL(proof.sourceFile, goldenRoot), 'utf8'));
  assert.equal(proof.method, 'plugin-document-color-profile');
  assert.equal(proof.fileKey, source.provenance.css.fileKey);
  assert.equal(proof.capturedAt, source.provenance.css.capturedAt);
  assert.equal(proof.documentColorProfile, source.provenance.css.documentColorProfile);
  assert.equal(proof.documentColorProfile, css.documentColorProfile);
  assert.equal(remoteAdapter.colorProfile, 'display-p3');

  const body = readFileSync(new URL(remoteAdapter.snapshotFile, goldenRoot), 'utf8');
  const response = restDocument(JSON.parse(body), { fileKey: remoteAdapter.fileKey, versionId: remoteAdapter.versionId });
  assert.equal(response.body.document.documentColorProfile, undefined, 'the captured REST body has no fabricated profile');
  const remote = normalizeRemoteDocument(response, undefined, { colorProfile: remoteAdapter.colorProfile });
  assert.deepEqual(remote.colorProfile, { state: 'value', value: 'display-p3' });
  for (const snapshot of [remote]) {
    const projected = projectSnapshot(snapshot);
    for (const expected of fixture.expectations) {
      const recorded = source.captures.find(capture => capture.capturedNodeId === expected.capturedNodeId);
      assert.deepEqual(Object.fromEntries(expected.css), Object.fromEntries(recorded.css), 'no captured declaration is dropped or changed');
      const node = projected.get(expected.capturedNodeId);
      const actual = [...node.properties.values()]
        .filter(property => !['content', 'component-properties'].includes(property.group))
        .map(property => [property.key, property.value.value]);
      assert.deepEqual(actual, expected.css, `${snapshot.source.kind} ${expected.capturedNodeId}`);
      assert.deepEqual(node.unsupported.map(feature => feature.feature), expected.unsupportedFeatures,
        'full CSS equality must not erase residual unprojected evidence');
    }
  }
});
