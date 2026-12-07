import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createInspectDiff } from '../src/inspect/diff.ts';
import { projectSnapshot } from '../src/inspect/project.ts';
import { renderInspectDiff } from '../src/inspect/render.ts';
import { normalizeRemoteDocument } from '../src/normalize/remote.ts';
import { restDocument } from '../src/sources/rest-json.ts';

const goldenRoot = new URL('./fixtures/inspect-golden/', import.meta.url);
const fixture = JSON.parse(readFileSync(new URL('dashed-border-captured.json', goldenRoot), 'utf8'));
const nodeId = '6148:13470';

async function capturedSnapshots() {
  const { remoteAdapter } = fixture.provenance;
  const body = readFileSync(new URL(remoteAdapter.snapshotFile, goldenRoot), 'utf8');
  const response = restDocument(JSON.parse(body), { fileKey: remoteAdapter.fileKey, versionId: remoteAdapter.versionId });
  assert.equal(response.body.document.documentColorProfile, undefined);
  const remote = normalizeRemoteDocument(response, undefined, { colorProfile: remoteAdapter.colorProfile });
  return [remote];
}

const snapshots = await capturedSnapshots();
const projected = snapshot => projectSnapshot(snapshot).get(nodeId);
const withStroke = (snapshot, change) => ({ ...snapshot, nodes: snapshot.nodes.map(node => node.id === nodeId
  ? { ...node, inspectInput: { ...node.inspectInput, strokes: {
    state: 'value', value: { ...node.inspectInput.strokes.value, ...change },
  } } } : node) });

test('complete dashed border golden replays all original CSS with recorded profile provenance', () => {
  const proof = fixture.provenance.remoteAdapter.colorProfileProvenance;
  const source = JSON.parse(readFileSync(new URL(proof.sourceFile, goldenRoot), 'utf8'));
  const capture = source.captures.find(node => node.capturedNodeId === nodeId);
  assert.equal(proof.method, 'plugin-document-color-profile');
  assert.equal(proof.fileKey, source.provenance.css.fileKey);
  assert.equal(proof.capturedAt, source.provenance.css.capturedAt);
  assert.equal(proof.documentColorProfile, source.provenance.css.documentColorProfile);
  assert.deepEqual(Object.fromEntries(fixture.expectations[0].css), Object.fromEntries(capture.css));
  assert.deepEqual(capture.properties.dashPattern, [10, 5]);
  for (const snapshot of snapshots) {
    const node = snapshot.nodes.find(node => node.id === nodeId);
    assert.deepEqual(node.inspectInput.strokes.value.dashPattern, capture.properties.dashPattern);
    const actual = projected(snapshot);
    const css = [...actual.properties.values()]
      .filter(property => !['structure', 'content', 'component-properties'].includes(property.group))
      .map(property => {
        assert.equal(property.value.state, 'value');
        return [property.key, property.value.value];
      });
    assert.deepEqual(css, fixture.expectations[0].css, snapshot.source.kind);
    assert.deepEqual(actual.unsupported.map(item => item.feature), ['stroke-dash-pattern']);
  }
});

test('dash length edits stay reviewable when their CSS is unchanged in either adapter', () => {
  for (const snapshot of snapshots) {
    const changed = withStroke(snapshot, { dashPattern: [12, 6] });
    assert.deepEqual(projected(changed).properties, projected(snapshot).properties);
    const diff = createInspectDiff(snapshot, changed);
    assert.equal(diff.summary.propertiesChanged, 0);
    assert.equal(diff.summary.indeterminate, 1);
    const changes = diff.scopes.flatMap(scope => scope.layers).flatMap(layer => layer.properties);
    assert.deepEqual(changes.map(change => [change.kind, change.group, change.feature]), [
      ['indeterminate', 'projection', 'stroke-dash-pattern'],
    ]);
    const rendered = renderInspectDiff(diff);
    assert.match(rendered, /stroke-dash-pattern/u);
    assert.doesNotMatch(rendered, /sha256:|6148:13470|dashPattern/u);
    assert.equal(createInspectDiff(snapshot, snapshot).summary.indeterminate, 0);
  }
});

test('dashed weight changes remain known and per-edge borders share one residual pattern', () => {
  for (const snapshot of snapshots) {
    const changed = withStroke(snapshot, { weight: 2, individualWeights: null });
    const diff = createInspectDiff(snapshot, changed);
    assert.equal(diff.summary.propertiesChanged, 1);
    assert.equal(diff.summary.indeterminate, 0);
    assert.equal(projected(changed).properties.get('border').value.value,
      '2px dashed color(display-p3 0.5922 0.2784 1)');
    const edges = projected(withStroke(snapshot, { individualWeights: { top: 0, right: 1, bottom: 2, left: 0 } }));
    assert.equal(edges.properties.has('border'), false);
    assert.equal(edges.properties.has('border-top'), false);
    assert.match(edges.properties.get('border-right').value.value, /^1px dashed /u);
    assert.match(edges.properties.get('border-bottom').value.value, /^2px dashed /u);
    assert.deepEqual(edges.unsupported.map(item => item.feature), ['stroke-dash-pattern']);
  }
});

test('unverified dash forms and outside alignment remain unavailable with changing evidence', () => {
  for (const snapshot of snapshots) {
    for (const dashPattern of [[10], [10, 0], [0, 5], [-1, 5], [10, 5, 2, 5]]) {
      const actual = projected(withStroke(snapshot, { dashPattern }));
      assert.deepEqual(actual.properties.get('border').value, { state: 'unavailable', reason: 'unsupported-projection' });
      assert.match(actual.properties.get('border').comparisonFingerprint, /^sha256:/u);
      assert.deepEqual(actual.unsupported, []);
    }
    const outside = projected(withStroke(snapshot, { align: 'outside' }));
    assert.equal(outside.properties.get('border').value.state, 'unavailable');
    const malformedChange = createInspectDiff(
      withStroke(snapshot, { dashPattern: [10, 0] }), withStroke(snapshot, { dashPattern: [12, 0] }),
    );
    assert.equal(malformedChange.summary.indeterminate, 1);
    const solid = projected(withStroke(snapshot, { dashPattern: null }));
    assert.match(solid.properties.get('border').value.value, /^1px solid /u);
    assert.deepEqual(solid.unsupported, []);
  }
});
