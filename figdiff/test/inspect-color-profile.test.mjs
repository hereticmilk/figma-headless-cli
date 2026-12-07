import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { normalizeRemoteDocument } from '../src/normalize/remote.ts';
import { restDocument } from '../src/sources/rest-json.ts';
import { createInspectDiff } from '../src/inspect/diff.ts';
import { projectSnapshot } from '../src/inspect/project.ts';
import { renderInspectChangelog } from '../src/inspect/changelog.ts';
import { cssColor } from '../src/inspect/color.ts';

const root = new URL('./fixtures/inspect-captures/', import.meta.url);
const observed = JSON.parse(readFileSync(new URL('design-kit-20261008.json', root), 'utf8'));

async function response(body) {
  return restDocument(JSON.parse(JSON.stringify(body)), { fileKey: observed.provenance.rest.fileKey });
}

test('captured P3 color is reproduced from archive metadata or an explicit remote profile', async () => {
  const body = JSON.parse(readFileSync(new URL(observed.provenance.rest.snapshotFile, root), 'utf8'));
  const remote = await response(body);
  for (const id of ['6148:13910', '6148:13928']) {
    const expected = observed.captures.find(node => node.capturedNodeId === id).css.find(([key]) => key === 'color')[1];
    const known = normalizeRemoteDocument(remote, undefined, { colorProfile: 'display-p3' });
    assert.equal(projectSnapshot(known).get(id).properties.get('color').value.value, expected);
    assert.deepEqual(projectSnapshot(normalizeRemoteDocument(remote)).get(id).properties.get('color').value,
      { state: 'unavailable', reason: 'unknown-color-profile' });
  }
  assert.throws(() => normalizeRemoteDocument(remote, undefined, { colorProfile: 'guessed' }), { code: 'E_USAGE' });
});

const body = (red, token) => ({ name: 'Color test', version: 'v1', document: {
  id: '0:0', name: 'Document', type: 'DOCUMENT', children: [{
    id: '0:1', name: 'Page', type: 'CANVAS', children: [{
      id: '1:1', name: 'Card', type: 'FRAME', blendMode: 'PASS_THROUGH',
      fills: [{ type: 'SOLID', color: { r: red, g: 0, b: 0, a: 1 },
        ...(token ? { boundVariables: { color: { type: 'VARIABLE_ALIAS', id: token } } } : {}) }],
    }],
  }],
} });

test('unknown profiles preserve observed channel changes and token retargets without inventing CSS', async () => {
  const before = normalizeRemoteDocument(await response(body(0.25)));
  assert.deepEqual(createInspectDiff(before, before).summary, { added: 0, removed: 0, changed: 0, propertiesChanged: 0, indeterminate: 0 });
  const diff = createInspectDiff(before, normalizeRemoteDocument(await response(body(0.75))));
  const background = diff.scopes.flatMap(scope => scope.layers).flatMap(layer => layer.properties).find(p => p.property === 'background');
  assert.equal(background.kind, 'indeterminate');
  assert.equal(background.after.reason, 'unknown-color-profile');
  assert.match(renderInspectChangelog(diff), /color profile unavailable/);
  const bound = async token => {
    const snapshot = normalizeRemoteDocument(await response(body(0.25, token)));
    return { ...snapshot, nodes: snapshot.nodes.map(node => node.id !== '1:1' ? node : ({ ...node,
      inspectInput: { ...node.inspectInput, boundVariables: { state: 'value', value:
        node.inspectInput.boundVariables.value.map(binding => ({ ...binding, name: `--${token}` })) } },
    })) };
  };
  assert.ok(createInspectDiff(await bound('old'), await bound('new')).summary.indeterminate > 0,
    'a known token change must not disappear behind identical unknown-profile paints');
});

test('P3 alpha and channel formatting follows captured precision without converting to sRGB', () => {
  assert.throws(() => cssColor({ r: 0, g: 0, b: 0, a: 1 }, { state: 'value', value: 'invalid' }), { code: 'E_PROJECT' });
  assert.deepEqual(cssColor({ r: -1, g: 0.1568627506494522, b: 2, a: 0.5 }, { state: 'value', value: 'display-p3' }),
    { state: 'value', value: 'color(display-p3 0 0.1569 1 / 0.50)' });
  assert.equal(cssColor({ r: 0, g: 0, b: 0, a: 0 }, { state: 'value', value: 'display-p3' }).value,
    'color(display-p3 0 0 0 / 0.00)');
});

test('profile changes remain observable for unsupported colored fills, borders, shadows and text runs', async () => {
  const solid = { type: 'SOLID', color: { r: 0.5, g: 0.25, b: 0.75, a: 1 } };
  const cases = [
    { fills: [solid, solid] },
    { strokes: [solid], strokeWeight: 2, strokeAlign: 'INSIDE', strokeDashes: [2, 2, 3, 3] },
    { effects: [{ type: 'DROP_SHADOW', color: solid.color, offset: { x: 1, y: 1 }, radius: 2, visible: true, blendMode: 'MULTIPLY' }] },
    { type: 'TEXT', characters: 'ab', fills: [solid], characterStyleOverrides: [0, 1],
      style: { fontFamily: 'Inter', fontStyle: 'Regular', fontSize: 16 },
      styleOverrideTable: { 1: { fills: [{ ...solid, opacity: 0.5 }] } } },
  ];
  for (const fields of cases) {
    const input = body(0.5);
    Object.assign(input.document.children[0].children[0], { fills: [], ...fields });
    const remote = await response(input);
    const diff = createInspectDiff(normalizeRemoteDocument(remote, undefined, { colorProfile: 'srgb' }),
      normalizeRemoteDocument(remote, undefined, { colorProfile: 'display-p3' }));
    assert.ok(diff.summary.indeterminate > 0, JSON.stringify(fields));
    const expanded = structuredClone(input);
    expanded.document.children[0].children = [1, 2, 3].map(id => ({ ...input.document.children[0].children[0], id: `1:${id}`, name: `Card ${id}` }));
    const graphResponse = await response(expanded);
    const local = { ...normalizeRemoteDocument(graphResponse, undefined, { colorProfile: 'srgb' }),
      source: { kind: 'local', path: '/fixture.fig' }, identity: { kind: 'none' } };
    const cross = createInspectDiff(local, normalizeRemoteDocument(graphResponse, undefined, { colorProfile: 'display-p3' }));
    assert.ok(cross.summary.indeterminate > 0, 'known cross-format profile changes must remain visible');
    assert.equal(cross.summary.added, 0);
    assert.equal(cross.summary.removed, 0);
  }
});
