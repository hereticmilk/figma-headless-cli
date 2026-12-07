import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createInspectDiff } from '../src/inspect/diff.ts';
import { projectSnapshot } from '../src/inspect/project.ts';
import { normalizeRemoteDocument } from '../src/normalize/remote.ts';
import { restDocument } from '../src/sources/rest-json.ts';

const root = new URL('./fixtures/inspect-captures/', import.meta.url);

test('four fresh Plugin observations confirm the local legacy and explicit-list ligature union', () => {
  const provenance = JSON.parse(readFileSync(new URL('font-features-20261009-local-provenance.json', root), 'utf8'));
  const capture = JSON.parse(readFileSync(new URL(provenance.pluginCaptureFile, root), 'utf8'));
  assert.equal(capture.captureSchemaVersion, 2);
  assert.equal(capture.captures.length, 4);
  for (const observation of capture.captures) {
    assert.deepEqual(observation.properties.openTypeFeatures, { LIGA: false, CLIG: false });
  }
});

test('current pinned REST flags remain partial where the Plugin explicitly records both disabled ligatures', async () => {
  const provenance = JSON.parse(readFileSync(new URL('font-features-20261009-remote-provenance.json', root), 'utf8'));
  const capture = JSON.parse(readFileSync(new URL(provenance.pluginCaptureFile, root), 'utf8'));
  const text = readFileSync(new URL(provenance.file, root), 'utf8');
  assert.equal(createHash('sha256').update(text).digest('hex'), provenance.archiveSha256);
  const body = JSON.parse(text);
  assert.equal(body.version, provenance.versionId);
  assert.equal(body.lastModified, provenance.lastModified);
  assert.equal(capture.provenance.css.capturedAt, provenance.pluginCapturedAt);
  const snapshot = normalizeRemoteDocument(restDocument(JSON.parse(text), {
    fileKey: provenance.fileKey, versionId: provenance.versionId,
  }));
  const originalNodes = new Map();
  const visit = node => { originalNodes.set(node.id, node); node.children?.forEach(visit); };
  visit(body.document);
  const projected = projectSnapshot(snapshot);
  for (const observation of capture.captures) {
    const id = observation.capturedNodeId, node = snapshot.nodes.find(node => node.id === id);
    assert.deepEqual(originalNodes.get(id).style.opentypeFlags, { LIGA: 0 });
    assert.deepEqual(observation.properties.openTypeFeatures, { LIGA: false, CLIG: false });
    assert.deepEqual(node.inspectInput.typography.value.fontFeatures,
      { state: 'unavailable', reason: 'not-in-source-format' });
    assert.equal(projected.get(id).properties.has('font-feature-settings'), false);
    assert.equal(projected.get(id).unavailableProperties.get('font-feature-settings'), 'not-in-source-format');
    assert.ok(node.projectionEvidence.some(evidence => evidence.feature === 'typography-detail'));
  }
});

test('captured disabled ligatures reproduce exact local CSS while missing REST settings stay unknown', async () => {
  const capture = JSON.parse(readFileSync(new URL('spacing-20261008.json', root), 'utf8'));
  const body = readFileSync(new URL(capture.provenance.rest.snapshotFile, root), 'utf8');
  const { fileKey, versionId } = capture.provenance.rest;
  const remote = projectSnapshot(normalizeRemoteDocument(restDocument(JSON.parse(body), { fileKey, versionId })));
  for (const recorded of capture.captures) {
    if (capture.provenance.rest.unrepresentedNodeIds?.includes(recorded.id)) {
      assert.equal(remote.has(recorded.id), false);
      continue;
    }
    if (remote.has(recorded.id)) {
      assert.equal(remote.get(recorded.id).properties.has('font-feature-settings'), false);
      assert.equal(remote.get(recorded.id).unavailableProperties.get('font-feature-settings'), 'not-in-source-format');
    }
  }
});

function remote(style) {
  return normalizeRemoteDocument({
    fileKey: 'FixtureFile', branchOfFileKey: null, versionId: '1', name: 'Features', schemaVersion: 0,
    lastModified: null, editorType: 'figma', requestShape: 'v1/files/:key', sha256: 'a'.repeat(64),
    body: { name: 'Features', version: '1', components: {}, componentSets: {}, styles: {}, document: {
      id: '0:0', type: 'DOCUMENT', name: 'Document', children: [
        { id: '0:1', type: 'CANVAS', name: 'Page', children: [
          { id: '1:1', type: 'TEXT', name: 'Text', characters: 'Text',
            style: { fontFamily: 'Inter', fontStyle: 'Regular', fontSize: 16, fontWeight: 400, ...style } },
        ] },
      ],
    } },
  });
}

function features(snapshot) {
  return projectSnapshot(snapshot).get('1:1').properties.get('font-feature-settings');
}

test('explicit feature settings are deterministic, deduplicated and retain enabled or disabled values', () => {
  const fromRemote = remote({ opentypeFlags: { KERN: 0, CLIG: 0, LIGA: 0 } });
  for (const snapshot of [fromRemote]) {
    assert.equal(features(snapshot).value.value, "'liga' off, 'clig' off, 'kern' off");
  }
  assert.equal(features(remote({ opentypeFlags: { SS01: 1 } })).value.value, "'ss01' on");
  assert.equal(features(remote({ opentypeFlags: {} })), undefined);
});

test('malformed, conflicting and unverified features do not become known CSS', () => {
  for (const snapshot of [
    remote({ opentypeFlags: { LIGA: 1, liga: 0 } }),
    remote({ opentypeFlags: { LIGA: 2 } }),
    remote({ opentypeFlags: { "liga'; background:red": 0 } }),
  ]) {
    const node = projectSnapshot(snapshot).get('1:1');
    assert.equal(node.properties.has('font-feature-settings'), false);
    assert.equal(node.unavailableProperties.get('font-feature-settings'), 'unsupported-projection');
    assert.ok(node.unsupported.some(item => item.feature === 'typography-detail'));
  }
});

test('lining and tabular numerals project the captured font-variant-numeric keywords in both adapters', () => {
  const capture = JSON.parse(readFileSync(new URL('design-kit-20261110-numeric.json', root), 'utf8'));
  const observation = capture.captures[0];
  assert.deepEqual(observation.properties.openTypeFeatures, { LNUM: true, TNUM: true });
  const css = Object.fromEntries(observation.css);
  assert.equal(css['font-feature-settings'], undefined, 'Inspect states no feature settings for numeric variants');
  for (const snapshot of [
    remote({ opentypeFlags: { LNUM: 1, TNUM: 1 } }),
    remote({ opentypeFlags: { TNUM: 1, LNUM: 1 } }),
  ]) {
    const projected = projectSnapshot(snapshot).get('1:1');
    assert.equal(projected.properties.get('font-variant-numeric').value.value, css['font-variant-numeric']);
    assert.equal(projected.properties.has('font-feature-settings'), false);
  }
  // Numeric figures without a captured keyword are neither feature settings
  // nor a guessed keyword; a change between them stays reviewable.
  for (const opentypeFlags of [{ ONUM: 1 }, { LNUM: 0 }, { LNUM: 1, PNUM: 1 }]) {
    const projected = projectSnapshot(remote({ opentypeFlags })).get('1:1');
    assert.equal(projected.properties.get('font-variant-numeric').value.state, 'unavailable');
    assert.equal(projected.properties.has('font-feature-settings'), false);
  }
  assert.equal(createInspectDiff(remote({ opentypeFlags: { ONUM: 1 } }), remote({ opentypeFlags: { PNUM: 1 } })).summary.indeterminate, 1);
});

test('a stored REST weight under a weight token is not asserted and still distinguishes two REST revisions', () => {
  const capture = JSON.parse(readFileSync(new URL('design-kit-20261110-numeric.json', root), 'utf8'));
  const { plugin, rest } = capture.weightTokenObservation;
  assert.equal(plugin.capturedNodeId, rest.nodeId);
  assert.equal(plugin.fontWeight, 500);
  assert.equal(rest.style.fontWeight, 400, 'the same revision answers a stale stored weight over REST');
  assert.deepEqual(rest.boundVariables.fontWeight, plugin.boundVariables.fontWeight);
  const bound = (fontWeight) => normalizeRemoteDocument({
    fileKey: 'FixtureFile', branchOfFileKey: null, versionId: '1', name: 'Features', schemaVersion: 0,
    lastModified: null, editorType: 'figma', requestShape: 'v1/files/:key', sha256: 'a'.repeat(64),
    body: { name: 'Features', version: '1', components: {}, componentSets: {}, styles: {}, document: {
      id: '0:0', type: 'DOCUMENT', name: 'Document', children: [{ id: '0:1', type: 'CANVAS', name: 'Page', children: [
        { id: '1:1', type: 'TEXT', name: 'Text', characters: 'Text', boundVariables: rest.boundVariables,
          style: { ...rest.style, fontWeight } },
      ] }],
    } },
  });
  const projected = projectSnapshot(bound(400)).get('1:1');
  // The weight is not asserted (no CSS number), but its token stays attached
  // as comparison evidence.
  assert.deepEqual(projected.properties.get('font-weight').value, { state: 'unavailable', reason: 'not-in-source-format' });
  assert.equal(projected.properties.get('font-weight').variable.state, 'value');
  assert.equal(projected.properties.get('font-size').value.value, '10px', 'other typography stays stated');
  assert.equal(createInspectDiff(bound(400), bound(400)).summary.indeterminate, 0);
  const changed = createInspectDiff(bound(400), bound(700));
  assert.equal(changed.summary.propertiesChanged, 0);
  assert.ok(changed.summary.indeterminate > 0, 'a stored weight edit remains reviewable');
  assert.equal(projectSnapshot(remote({ fontWeight: 600 })).get('1:1').properties.get('font-weight').value.value, '600',
    'an unbound weight is stated as before');
});

test('projected features produce known diffs while unrelated typography detail remains reviewable', () => {
  for (const [before, after, unrelated] of [
    [remote({ opentypeFlags: { LIGA: 0, CLIG: 0 } }), remote({ opentypeFlags: { LIGA: 1, CLIG: 0 } }), remote({ opentypeFlags: { LIGA: 0, CLIG: 0 }, paragraphSpacing: 12 })],
  ]) {
    const changed = createInspectDiff(before, after);
    assert.equal(changed.summary.propertiesChanged, 1);
    assert.equal(changed.summary.indeterminate, 0);
    assert.ok(createInspectDiff(before, unrelated).summary.indeterminate > 0);
  }
});

test('a partial REST ligature pair remains unavailable and preserves every stated flag change', () => {
  for (const opentypeFlags of [{ LIGA: 0 }, { CLIG: 0 }, { liga: 1 }, { clig: 1, SS01: 1 }]) {
    const snapshot = remote({ opentypeFlags });
    const projected = projectSnapshot(snapshot).get('1:1');
    assert.equal(features(snapshot), undefined);
    assert.equal(projected.unavailableProperties.get('font-feature-settings'), 'not-in-source-format');
    assert.ok(projected.unsupported.some(item => item.feature === 'typography-detail'));
  }
  const before = remote({ opentypeFlags: { LIGA: 0 } });
  const after = remote({ opentypeFlags: { LIGA: 1 } });
  const diff = createInspectDiff(before, after);
  assert.equal(diff.summary.propertiesChanged, 0);
  assert.equal(diff.summary.indeterminate, 1);
  const known = remote({ opentypeFlags: { LIGA: 0, CLIG: 0 } });
  assert.equal(features(known).value.value, "'liga' off, 'clig' off");
});

test('unavailable fonts retain OpenType evidence and feature order cannot fabricate a change', () => {
  for (const [before, after] of [
    [remote({ fontFamily: undefined, opentypeFlags: { LIGA: 0 } }), remote({ fontFamily: undefined, opentypeFlags: { CLIG: 0 } })],
  ]) {
    assert.equal(features(before), undefined);
    assert.ok(createInspectDiff(before, after).summary.indeterminate > 0);
  }
  assert.equal(createInspectDiff(
    remote({ opentypeFlags: { LIGA: 0, CLIG: 0 } }), remote({ opentypeFlags: { CLIG: 0, LIGA: 0 } }),
  ).summary.propertiesChanged, 0);
});
