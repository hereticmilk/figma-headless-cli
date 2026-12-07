import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { normalizeRemoteDocument } from '../src/normalize/remote.ts';
import { restDocument } from '../src/sources/rest-json.ts';
import { projectSnapshot } from '../src/inspect/project.ts';
import { createInspectDiff } from '../src/inspect/diff.ts';
import { renderInspectChangelog } from '../src/inspect/changelog.ts';
import { renderInspectDiff } from '../src/inspect/render.ts';
import { availableValue, unavailableValue } from '../src/normalize/model.ts';

const captures = new URL('fixtures/inspect-captures/', import.meta.url);
const golden = new URL('fixtures/inspect-golden/', import.meta.url);

test('live clipping layers never state overflow, with or without overflowing children', () => {
  const survey = JSON.parse(readFileSync(new URL('design-kit-20261110-clipping.json', captures), 'utf8'));
  assert.equal(survey.provenance.css.method, 'plugin-getcssasync');
  assert.ok(survey.captures.length >= 16);
  assert.ok(survey.captures.some(node => node.childOverflows) && survey.captures.some(node => !node.childOverflows));
  for (const node of survey.captures) {
    assert.equal(node.clipsContent, true, node.capturedNodeId);
    const names = node.cssProperties ?? node.css.map(([name]) => name);
    assert.ok(names.length > 0, node.capturedNodeId);
    assert.equal(names.includes('overflow'), false, `${node.capturedNodeId} states no overflow`);
  }
});

test('a real clipping frame keeps its clip flag structural in both adapters and reports a toggle', async () => {
  const fixture = JSON.parse(readFileSync(new URL('padding-captured.json', golden), 'utf8'));
  const { remoteAdapter } = fixture.provenance;
  const body = readFileSync(new URL(remoteAdapter.snapshotFile, golden), 'utf8');
  const remote = normalizeRemoteDocument(restDocument(JSON.parse(body), { fileKey: remoteAdapter.fileKey, versionId: remoteAdapter.versionId }), undefined, { colorProfile: remoteAdapter.colorProfile });
  const id = fixture.expectations[0].capturedNodeId;
  assert.equal(fixture.expectations[0].css.some(([name]) => name === 'overflow'), false);
  for (const source of [remote]) {
    const node = source.nodes.find(candidate => candidate.id === id);
    assert.equal(node.inspectInput.clipsContent.value, true);
    const projected = projectSnapshot(source).get(id);
    assert.equal(projected.properties.has('overflow'), false);
    assert.equal(projected.properties.get('clip content').group, 'structure');
    assert.equal(projected.properties.get('clip content').value.value, 'true');
    const withState = state => ({ ...source, nodes: source.nodes.map(entry => entry.id === id
      ? { ...entry, inspectInput: { ...entry.inspectInput, clipsContent: state } } : entry) });
    const open = withState(availableValue(false));
    assert.equal(projectSnapshot(open).get(id).properties.has('clip content'), false, 'the default open state is not printed');
    for (const [before, after, values] of [[source, open, ['true', 'false']], [open, source, ['false', 'true']]]) {
      const diff = createInspectDiff(before, after);
      const properties = diff.scopes.flatMap(scope => scope.layers).flatMap(layer => layer.properties);
      assert.equal(properties.length, 1);
      assert.equal(properties[0].kind, 'changed');
      assert.equal(properties[0].group, 'structure');
      assert.equal(properties[0].property, 'clip content');
      assert.equal(properties[0].valueSyntax, 'boolean');
      assert.deepEqual([properties[0].before.value, properties[0].after.value], values);
      assert.match(renderInspectChangelog(diff), new RegExp(`clip content: ${values[0]} -> ${values[1]}`));
      assert.doesNotMatch(renderInspectDiff(diff), /overflow/u);
    }
    assert.equal(createInspectDiff(source, source).summary.changed, 0);
    const unknown = createInspectDiff(withState(unavailableValue('unsupported-projection')), source);
    assert.ok(unknown.scopes.flatMap(scope => scope.layers).flatMap(layer => layer.properties)
      .some(property => property.property === 'clip content' && property.kind === 'indeterminate'));
  }
});
