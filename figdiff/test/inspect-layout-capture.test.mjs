import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { projectSnapshot } from '../src/inspect/project.ts';
import { normalizeRemoteDocument } from '../src/normalize/remote.ts';
import { ABSENT, availableValue, createInspectInput } from '../src/normalize/model.ts';
import { restDocument } from '../src/sources/rest-json.ts';

const root = new URL('./fixtures/inspect-captures/', import.meta.url);
const corpus = JSON.parse(readFileSync(new URL('design-kit-20261008.json', root), 'utf8'));

async function capturedRemote() {
  const body = readFileSync(new URL(corpus.provenance.rest.snapshotFile, root), 'utf8');
  const { fileKey, versionId } = corpus.provenance.rest;
  return projectSnapshot(normalizeRemoteDocument(restDocument(JSON.parse(body), { fileKey, versionId })));
}

function css(node) {
  return Object.fromEntries([...node.properties.values()]
    .filter(property => !['content', 'component-properties'].includes(property.group))
    .map(property => [property.key, property.value.value]));
}

test('a real zero-gap row reproduces all captured CSS through both adapters', async () => {
  const remote = await capturedRemote();
  const id = '6148:13471';
  const expected = Object.fromEntries(corpus.captures.find(capture => capture.capturedNodeId === id).css);
  for (const projection of [remote]) {
    assert.deepEqual(css(projection.get(id)), expected);
    assert.deepEqual(projection.get(id).unsupported, []);
  }
});

test('captured MIN alignments are explicit and equal wrapped gaps use one declaration', async () => {
  const remote = await capturedRemote();
  const captures = corpus.captures.filter(capture =>
    ['HORIZONTAL', 'VERTICAL'].includes(capture.properties.layoutMode) &&
    capture.properties.counterAxisAlignItems === 'MIN');
  assert.equal(captures.length, 19);
  for (const capture of captures) {
    assert.equal(css(remote.get(capture.capturedNodeId))['align-items'],
      Object.fromEntries(capture.css)['align-items'], capture.capturedNodeId);
  }
  const wrapped = css(remote.get('12059:21976'));
  assert.equal(wrapped.gap, '48px');
  assert.equal(wrapped['row-gap'], undefined);
  assert.equal(wrapped['column-gap'], undefined);
});

function projectLayout(changes = {}, bindings = []) {
  const node = {
    id: 'frame', parentId: null, childIndex: 0, type: 'FRAME', name: 'Frame', breadcrumb: ['Frame'],
    definitionKey: ABSENT, componentProperties: ABSENT, text: ABSENT, projectionEvidence: [],
    inspectInput: createInspectInput({
      layout: availableValue({
        mode: 'horizontal', wrap: 'no-wrap', itemSpacing: 0, counterAxisSpacing: 0,
        padding: { top: 0, right: 0, bottom: 0, left: 0 },
        primaryAxisAlign: 'min', counterAxisAlign: 'min', ...changes,
      }),
      boundVariables: availableValue(bindings),
    }),
  };
  return projectSnapshot({
    source: { kind: 'local', path: '/fixture.fig' }, identity: { kind: 'none' },
    revision: 'fixture', name: 'Fixture', branchOfFileKey: null, nodes: [node],
  }).get(node.id);
}

const gapBinding = (target, variableId = 'spacing') => ({
  field: 'layout', target, variableId, name: '--spacing',
});

test('zero gaps retain actual token bindings but omit unbound and inactive spacing', () => {
  assert.equal(projectLayout().properties.has('gap'), false);
  const bound = projectLayout({}, [gapBinding('itemSpacing')]);
  assert.equal(bound.properties.get('gap').value.value, '0px');
  assert.equal(bound.properties.get('gap').variable.value[0].target, 'itemSpacing');
  for (const mode of ['horizontal', 'vertical']) {
    const projected = projectLayout({ mode, counterAxisSpacing: 24 }, [gapBinding('counterAxisSpacing')]);
    assert.equal(projected.properties.has('row-gap'), false);
    assert.equal(projected.properties.has('column-gap'), false);
  }
});

test('space-between does not preserve a stale main-axis gap and keeps wrapped cross spacing', () => {
  for (const mode of ['horizontal', 'vertical']) {
    const projected = projectLayout({
      mode, wrap: 'wrap', primaryAxisAlign: 'space-between', itemSpacing: 12, counterAxisSpacing: 8,
    }, [gapBinding('itemSpacing')]);
    assert.equal(projected.properties.get('justify-content').value.value, 'space-between');
    assert.equal(projected.properties.has('gap'), false);
    assert.equal(projected.properties.get(mode === 'horizontal' ? 'row-gap' : 'column-gap').value.value, '8px');
  }
});

test('wrapped gaps preserve axis direction, zero overrides and distinct token identities', () => {
  for (const mode of ['horizontal', 'vertical']) {
    const crossKey = mode === 'horizontal' ? 'row-gap' : 'column-gap';
    const wrapped = changes => projectLayout({ mode, wrap: 'wrap', itemSpacing: 12, ...changes });
    assert.equal(wrapped({ counterAxisSpacing: 12 }).properties.has(crossKey), false);
    assert.equal(wrapped({ counterAxisSpacing: 8 }).properties.get(crossKey).value.value, '8px');
    assert.equal(wrapped({ counterAxisSpacing: 0 }).properties.get(crossKey).value.value, '0px');
    const bound = projectLayout({ mode, wrap: 'wrap', itemSpacing: 12, counterAxisSpacing: 12 }, [
      gapBinding('itemSpacing', 'horizontal-spacing'), gapBinding('counterAxisSpacing', 'vertical-spacing'),
    ]);
    assert.equal(bound.properties.get('gap').variable.value[0].variableId, 'horizontal-spacing');
    assert.equal(bound.properties.get(crossKey).variable.value[0].variableId, 'vertical-spacing');
    const crossZero = projectLayout({ mode, wrap: 'wrap' }, [gapBinding('counterAxisSpacing')]);
    assert.equal(crossZero.properties.get(crossKey).value.value, '0px');
  }
});
