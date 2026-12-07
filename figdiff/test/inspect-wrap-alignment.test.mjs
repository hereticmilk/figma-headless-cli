import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { projectSnapshot } from '../src/inspect/project.ts';
import { reconcilePropertyFamilies } from '../src/inspect/compare-properties.ts';
import { createInspectDiff } from '../src/inspect/diff.ts';
import { createMergeReview } from '../src/inspect/merge.ts';
import { normalizeRemoteDocument, classifyRemoteRawField } from '../src/normalize/remote.ts';
import { ABSENT, availableValue, createInspectInput, unavailableValue } from '../src/normalize/model.ts';
import { restDocument } from '../src/sources/rest-json.ts';

const goldenRoot = new URL('./fixtures/inspect-golden/', import.meta.url);
const fixture = JSON.parse(readFileSync(new URL('auto-layout-wrap-captured.json', goldenRoot), 'utf8'));
const recorded = JSON.parse(readFileSync(new URL(fixture.provenance.css.sourceFile, goldenRoot), 'utf8'));
const frameId = fixture.expectations[0].capturedNodeId;
const find = (node, id) => node.id === id ? node : node.children?.map(child => find(child, id)).find(Boolean);
const css = projection => [...projection.properties.values()]
  .filter(property => !['structure', 'content', 'component-properties'].includes(property.group))
  .map(property => [property.key, property.value.state === 'value' ? property.value.value : property.value]);

test('the real wrap golden reproduces every original declaration through both adapters with retained child context', async () => {
  const { localAdapter, remoteAdapter } = fixture.provenance;
  const remoteText = readFileSync(new URL(remoteAdapter.snapshotFile, goldenRoot), 'utf8');
  assert.equal(createHash('sha256').update(remoteText).digest('hex'), remoteAdapter.snapshotSha256);
  assert.equal(localAdapter.sourceArchiveSha256, recorded.provenance.localAdapter.sourceArchiveSha256);
  assert.equal(remoteAdapter.versionId, recorded.provenance.rest.versionId);
  assert.equal(remoteAdapter.lastModified, recorded.provenance.rest.lastModified);
  const response = restDocument(JSON.parse(remoteText), { fileKey: remoteAdapter.fileKey, versionId: remoteAdapter.versionId });
  const rawRemote = find(response.body.document, frameId);
  assert.equal(rawRemote.counterAxisAlignContent, 'AUTO');
  assert.equal(rawRemote.children.length, 12, 'the trimmed original capture lost these actual children');
  assert.ok(rawRemote.children.every(child => child.layoutAlign === 'INHERIT'));
  const original = recorded.captures.find(capture => capture.capturedNodeId === frameId);
  assert.equal(original.css.length, 6);
  assert.deepEqual(Object.fromEntries(fixture.expectations[0].css), Object.fromEntries(original.css));
  for (const snapshot of [normalizeRemoteDocument(response)]) {
    const node = snapshot.nodes.find(node => node.id === frameId);
    assert.deepEqual(node.inspectInput.layout.value.counterAxisAlignContent, availableValue('auto'));
    const children = snapshot.nodes.filter(node => node.parentId === frameId);
    assert.equal(children.length, 12);
    assert.ok(children.every(child => child.inspectInput.sizing.value.align === 'inherit'));
    const projection = projectSnapshot(snapshot).get(frameId);
    assert.deepEqual(css(projection), fixture.expectations[0].css, snapshot.source.kind);
    assert.equal(projection.unavailableProperties.has('align-content'), false);
    assert.equal(projection.unsupported.some(evidence => evidence.feature === 'wrap-alignment'), false);
  }
});

function normalized(id, parentId, input, evidence = []) {
  return { id, parentId, childIndex: 0, type: 'FRAME', name: id, breadcrumb: [id],
    text: ABSENT, componentProperties: ABSENT, definitionKey: ABSENT,
    inspectInput: createInspectInput(input), projectionEvidence: evidence };
}
const sizing = extra => availableValue({ horizontal: 'fixed', vertical: 'fixed', grow: 0,
  align: 'inherit', positioning: 'auto', ...extra });
const child = (extra = {}, states = {}) => normalized('child', 'frame', {
  visible: availableValue(true), sizing: sizing(extra), ...states,
});
function wrapped(layout = {}, children = [child()], input = {}, evidence = []) {
  const frame = normalized('frame', null, {
    layout: availableValue({ mode: 'horizontal', wrap: 'wrap', primaryAxisAlign: 'min', counterAxisAlign: 'min',
      counterAxisAlignContent: availableValue('auto'), itemSpacing: 12, counterAxisSpacing: 24,
      padding: { top: 0, right: 0, bottom: 0, left: 0 }, ...layout }),
    sizing: sizing({ align: null }), boundVariables: ABSENT, ...input,
  }, evidence);
  const snapshot = { source: { kind: 'local', path: '/fixture.fig' }, identity: { kind: 'none' }, revision: 'fixture',
    name: 'Fixture', branchOfFileKey: null, colorProfile: availableValue('srgb'), nodes: [frame, ...children] };
  return { node: frame, projection: projectSnapshot(snapshot).get('frame'), snapshot };
}

test('documented AUTO alignment follows the counter axis only with a visible in-flow non-stretch witness', () => {
  for (const mode of ['horizontal', 'vertical']) {
    for (const [counterAxisAlign, expected] of [['min', 'flex-start'], ['center', 'center'], ['max', 'flex-end']]) {
      const result = wrapped({ mode, counterAxisAlign });
      assert.equal(result.projection.properties.get('align-content').value.value, expected);
    }
  }
  const result = wrapped({}, [child(), { ...child({}, { sizing: unavailableValue('not-in-source-format') }), id: 'unresolved' }], {}, [
    { feature: 'instance-subtree', fingerprint: 'sha256:' + 'a'.repeat(64) },
  ]);
  assert.equal(result.projection.properties.get('align-content').value.value, 'flex-start');
  assert.equal(result.projection.unsupported[0].feature, 'instance-subtree');
});

test('empty, all-stretch, hidden, absolute and unknown child contexts cannot prove AUTO alignment', () => {
  for (const children of [[], [child({ align: 'stretch', vertical: 'fill' })],
    [child({}, { visible: availableValue(false) })], [child({ positioning: 'absolute' })],
    [child({}, { visible: unavailableValue('not-in-source-format') })],
    [child({}, { sizing: unavailableValue('not-in-source-format') })],
    [child({ align: null })], [child({ vertical: 'fill' })]]) {
    const { projection } = wrapped({}, children);
    assert.equal(projection.properties.has('align-content'), false);
    assert.equal(projection.unavailableProperties.get('align-content'), 'unsupported-projection');
  }
  assert.equal(wrapped({ counterAxisAlign: 'baseline' }).projection.unavailableProperties.get('align-content'), 'unsupported-projection');
  const noWrap = wrapped({ wrap: 'no-wrap' }).projection;
  assert.equal(noWrap.properties.has('align-content'), false);
  assert.equal(noWrap.unavailableProperties.has('align-content'), false);
});

test('documented SPACE_BETWEEN uses only main-axis spacing and ignores bound counter spacing', () => {
  for (const mode of ['horizontal', 'vertical']) {
    const main = mode === 'horizontal' ? 'column-gap' : 'row-gap';
    const cross = mode === 'horizontal' ? 'row-gap' : 'column-gap';
    const { projection } = wrapped({ mode, counterAxisAlignContent: availableValue('space-between') }, [], {
      boundVariables: availableValue([{ field: 'layout', target: 'counterAxisSpacing', variableId: 'cross', name: '--cross' }]),
    });
    assert.equal(projection.properties.get('align-content').value.value, 'space-between');
    assert.equal(projection.properties.get(main).value.value, '12px');
    assert.equal(projection.properties.has('gap'), false);
    assert.equal(projection.properties.has(cross), false);
    assert.equal(projection.unavailableProperties.has(cross), false);
    const both = wrapped({ mode, primaryAxisAlign: 'space-between', counterAxisAlignContent: availableValue('space-between') }).projection;
    assert.equal(both.properties.has(main), false);
    assert.equal(both.properties.has(cross), false);
  }
});

test('unknown wrapped-track modes keep the cross gap unavailable and preserve the known main gap', () => {
  for (const mode of ['horizontal', 'vertical']) {
    const { projection } = wrapped({ mode, counterAxisAlignContent: unavailableValue('not-in-source-format') });
    assert.equal(projection.unavailableProperties.get('align-content'), 'not-in-source-format');
    assert.equal(projection.properties.has('gap'), false);
    assert.equal(projection.properties.get(mode === 'horizontal' ? 'column-gap' : 'row-gap').value.value, '12px');
    assert.equal(projection.unavailableProperties.get(mode === 'horizontal' ? 'row-gap' : 'column-gap'), 'not-in-source-format');
  }
});

test('gap comparison cannot reintroduce ignored cross spacing when track distribution changes', () => {
  const before = wrapped({ itemSpacing: 12, counterAxisSpacing: 12 });
  const after = wrapped({ itemSpacing: 12, counterAxisSpacing: 99, counterAxisAlignContent: availableValue('space-between') });
  const [a, b] = reconcilePropertyFamilies([before, after]);
  assert.equal(a.projection.properties.get('row-gap').value.value, '12px');
  assert.equal(b.projection.properties.has('row-gap'), false);
  assert.deepEqual(a.projection.properties.get('column-gap').value, b.projection.properties.get('column-gap').value);
  const [c] = reconcilePropertyFamilies([wrapped({ counterAxisSpacing: null, counterAxisAlignContent: availableValue('space-between') }), before]);
  assert.equal(c.projection.properties.has('row-gap'), false);
});

test('unknown-to-AUTO track mode preserves cross-axis review without false known main-gap edits in diff or merge', () => {
  const source = (result, revision) => ({ ...result.snapshot, revision,
    source: { kind: 'remote', url: `https://www.figma.com/design/Main?version-id=${revision}`, fileKey: 'Main', versionId: revision },
    identity: { kind: 'stable', namespace: 'figma-main-file', value: 'Main' },
  });
  const changes = diff => diff.scopes.flatMap(scope => scope.layers).flatMap(layer => layer.properties);
  for (const mode of ['horizontal', 'vertical']) {
    const main = mode === 'horizontal' ? 'column-gap' : 'row-gap';
    const cross = mode === 'horizontal' ? 'row-gap' : 'column-gap';
    const layout = { mode, itemSpacing: 12, counterAxisSpacing: 12 };
    const base = source(wrapped({ ...layout, counterAxisAlignContent: unavailableValue('not-in-source-format') }), 'base');
    const target = source(wrapped(layout), 'target');
    for (const [before, after] of [[base, target], [target, base]]) {
      const observed = changes(createInspectDiff(before, after));
      assert.equal(observed.some(change => change.property === main || change.property === 'gap'), false);
      assert.deepEqual(new Set(observed.map(change => change.property)), new Set(['align-content', cross]));
      assert.ok(observed.every(change => change.kind === 'indeterminate'));
    }
    const incoming = source(wrapped({ ...layout, itemSpacing: 20,
      counterAxisAlignContent: unavailableValue('not-in-source-format') }), 'incoming');
    const review = createMergeReview(base, target, incoming);
    assert.deepEqual(review.changes.filter(change => change.status !== 'review').map(change => [change.property, change.status]),
      [[main, 'incoming']]);
    assert.ok(review.changes.filter(change => change.property !== main).every(change => change.status === 'review'));
  }
});

function remoteLayout(content, include = true) {
  return normalizeRemoteDocument({ fileKey: 'fixture', versionId: '1', name: 'Fixture', body: { name: 'Fixture',
    document: { id: '0:0', name: 'Document', type: 'DOCUMENT', children: [{ id: '0:1', name: 'Page', type: 'CANVAS', children: [
      { id: '1:1', name: 'Wrap', type: 'FRAME', layoutMode: 'HORIZONTAL', layoutWrap: 'WRAP',
        ...(include ? { counterAxisAlignContent: content } : {}), children: [] },
    ] }] }, components: {}, componentSets: {}, styles: {} },
  }).nodes.find(node => node.id === '1:1');
}
test('both adapters distinguish default AUTO, explicit modes and unavailable wrapped-track values', () => {
  for (const adapt of [remoteLayout]) {
    assert.deepEqual(adapt(undefined, false).inspectInput.layout.value.counterAxisAlignContent, availableValue('auto'));
    assert.deepEqual(adapt('AUTO').inspectInput.layout.value.counterAxisAlignContent, availableValue('auto'));
    assert.deepEqual(adapt('SPACE_BETWEEN').inspectInput.layout.value.counterAxisAlignContent, availableValue('space-between'));
    for (const invalid of [null, 'FUTURE_MODE']) {
      assert.deepEqual(adapt(invalid).inspectInput.layout.value.counterAxisAlignContent, unavailableValue('unsupported-projection'));
    }
    assert.notEqual(adapt('FUTURE_MODE').projectionEvidence.find(evidence => evidence.feature === 'wrap-alignment').fingerprint,
      adapt('OTHER_MODE').projectionEvidence.find(evidence => evidence.feature === 'wrap-alignment').fingerprint);
  }
  assert.deepEqual(classifyRemoteRawField('counterAxisAlignContent'), { status: 'supported', target: 'layout' });
});
