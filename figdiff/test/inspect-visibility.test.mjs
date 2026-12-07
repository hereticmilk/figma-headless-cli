import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { normalizeRemoteDocument } from '../src/normalize/remote.ts';
import { restDocument } from '../src/sources/rest-json.ts';
import { projectSnapshot } from '../src/inspect/project.ts';
import { createInspectDiff } from '../src/inspect/diff.ts';
import { renderInspectChangelog } from '../src/inspect/changelog.ts';
import { availableValue, unavailableValue } from '../src/normalize/model.ts';

test('real hidden layers retain authored state without inventing visibility CSS', async () => {
  const root = new URL('fixtures/inspect-captures/', import.meta.url);
  const capture = JSON.parse(readFileSync(new URL('design-kit-20261008.json', root), 'utf8'));
  const recorded = capture.captures.find(node => node.capturedNodeId === '6148:7000');
  assert.equal(recorded.css.some(([key]) => key === 'visibility'), false);
  const body = readFileSync(new URL(capture.provenance.rest.snapshotFile, root), 'utf8');
  const remote = normalizeRemoteDocument(restDocument(JSON.parse(body), { fileKey: capture.provenance.rest.fileKey, versionId: capture.provenance.rest.versionId }));
  for (const source of [remote]) {
    const node = source.nodes.find(node => node.id === recorded.capturedNodeId);
    assert.equal(node.inspectInput.visible.value, false);
    const hidden = projectSnapshot(source).get(node.id);
    assert.equal(hidden.properties.has('visibility'), false);
    assert.equal(hidden.properties.get('visible').group, 'structure');
    assert.equal(hidden.properties.get('visible').value.value, 'false');
    const withState = (state, type = node.type) => ({ ...source, nodes: source.nodes.map(entry => entry.id === node.id
      ? { ...entry, type, inspectInput: { ...entry.inspectInput, visible: state } } : entry) });
    for (const type of [node.type, 'SECTION']) {
      const shown = withState(availableValue(true), type);
      const hidden = withState(availableValue(false), type);
      assert.equal(projectSnapshot(shown).get(node.id).properties.has('visible'), false);
      for (const [before, after, values] of [[shown, hidden, ['true', 'false']], [hidden, shown, ['false', 'true']]]) {
        const diff = createInspectDiff(before, after);
        const property = diff.scopes.flatMap(scope => scope.layers).flatMap(layer => layer.properties)
          .find(property => property.property === 'visible');
        assert.equal(property.kind, 'changed');
        assert.equal(property.group, 'structure');
        assert.equal(property.valueSyntax, 'boolean');
        assert.deepEqual([property.before.value, property.after.value], values);
        assert.match(renderInspectChangelog(diff), new RegExp(`visible: ${values[0]} -> ${values[1]}`));
      }
    }
    const unknown = createInspectDiff(withState(unavailableValue('unsupported-projection')), source);
    assert.ok(unknown.scopes.flatMap(scope => scope.layers).flatMap(layer => layer.properties)
      .some(property => property.property === 'visible' && property.kind === 'indeterminate'));
  }
});
