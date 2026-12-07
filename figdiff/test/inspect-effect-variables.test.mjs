import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { normalizeRemoteDocument } from '../src/normalize/remote.ts';
import { createInspectDiff } from '../src/inspect/diff.ts';
import { createMergeReview } from '../src/inspect/merge.ts';
import { projectSnapshot } from '../src/inspect/project.ts';
import { renderEffectVariables } from '../src/inspect/effect-variables.ts';
import { parseRemoteSource } from '../src/sources/ref.ts';
import { restDocument } from '../src/sources/rest-json.ts';

const changes = diff => diff.scopes.flatMap(scope => scope.layers).flatMap(layer => layer.properties);
const alias = id => ({ type: 'VARIABLE_ALIAS', id });
const shadow = (extra = {}) => ({ type: 'DROP_SHADOW', visible: true, offset: { x: 1, y: 2 },
  radius: 4, spread: 0, color: { r: 0, g: 0, b: 0, a: 0.5 }, blendMode: 'NORMAL', ...extra });
async function remote(effects, aggregate, profile = 'srgb') {
  const document = { id: '0:0', type: 'DOCUMENT', name: 'Document', children: [
    { id: '0:1', type: 'CANVAS', name: 'Page', children: [
      { id: '1:1', type: 'FRAME', name: 'Card', effects,
        ...(aggregate === undefined ? {} : { boundVariables: { effects: aggregate } }) },
    ] },
  ] };
  const response = restDocument(JSON.parse(JSON.stringify({ name: 'Effects', version: 'v1', document })), { fileKey: 'EffectsFile', versionId: 'v1' });
  return normalizeRemoteDocument(response, parseRemoteSource('https://www.figma.com/design/EffectsFile/Effects?version-id=v1'), profile === null ? {} : { colorProfile: profile });
}
const card = snapshot => snapshot.nodes.find(node => node.id === '1:1');
const named = snapshot => ({ ...snapshot, nodes: snapshot.nodes.map(node => node.id !== '1:1' ? node : {
  ...node, inspectInput: { ...node.inspectInput, boundVariables: { state: 'value', value:
    node.inspectInput.boundVariables.value.map(binding => ({ ...binding, name: `--${binding.variableId}` })),
  } },
}) });

test('recorded shadow variables reproduce selected-mode values and exact effect member targets', async () => {
  const root = new URL('fixtures/instance-tree/', import.meta.url);
  const capture = JSON.parse(readFileSync(new URL('effect-variables-remote.json', root), 'utf8'));
  const rest = card(await remote(capture.node.effects, capture.node.boundVariables.effects, 'display-p3'));
  for (const node of [rest]) {
    assert.deepEqual(node.inspectInput.boundVariables.value.filter(binding => binding.field === 'effects')
      .map(binding => binding.target), ['effect[0].color', 'effect[0].radius']);
  }
});

test('nested shadow aliases retain same-color retargets without requiring node aggregate metadata', async () => {
  const make = id => remote([shadow({ boundVariables: { color: alias(id) } })]);
  const diff = createInspectDiff(await make('first'), await make('second'));
  assert.deepEqual(changes(diff).map(change => [change.property, change.kind]), [['box-shadow', 'indeterminate']]);
});

test('shadow and blur token edits stay on their own visible effect and member', async () => {
  const make = (color, radius, backdrop = 'backdrop') => remote([
    shadow({ visible: false, boundVariables: { color: alias('hidden') } }),
    { type: 'LAYER_BLUR', visible: true, radius: 8, boundVariables: { radius: alias(radius) } },
    shadow({ type: 'INNER_SHADOW', spread: -2, boundVariables: { color: alias(color), offsetY: alias('y'), spread: alias('spread') } }),
    { type: 'BACKGROUND_BLUR', visible: true, radius: 16, boundVariables: { radius: alias(backdrop) } },
    shadow({ radius: 6, color: { r: 1, g: 1, b: 1, a: 1 }, boundVariables: { radius: alias('shadow-radius') } }),
  ]);
  const before = named(await make('ink-a', 'blur'));
  const after = named(await make('ink-b', 'blur'));
  const projected = projectSnapshot(before).get('1:1');
  assert.deepEqual(projected.properties.get('filter').variable.value.map(ref => ref.variableId), ['blur']);
  assert.deepEqual(projected.properties.get('backdrop-filter').variable.value.map(ref => ref.variableId), ['backdrop']);
  const edits = changes(createInspectDiff(before, after));
  assert.deepEqual(edits.map(edit => edit.property), ['box-shadow']);
  assert.equal(edits[0].after.value,
    'inset 1px var(--y, 2px) 4px var(--spread, -2px) var(--ink-b, rgba(0, 0, 0, 0.5)), 1px 2px var(--shadow-radius, 6px) 0 #ffffff');
  const blur = changes(createInspectDiff(before, named(await make('ink-a', 'blur-new'))));
  assert.deepEqual(blur.map(edit => [edit.property, edit.kind, edit.after]), [['filter', 'indeterminate', { state: 'unavailable', reason: 'unsupported-projection' }]]);
  const backdrop = changes(createInspectDiff(before, named(await make('ink-a', 'blur', 'backdrop-new'))));
  assert.deepEqual(backdrop.map(edit => [edit.property, edit.kind, edit.after]), [['backdrop-filter', 'indeterminate', { state: 'unavailable', reason: 'unsupported-projection' }]]);
});

test('group shadow aliases follow their filter constituent while blur aliases remain scaled and unresolved', async () => {
  const make = async (color, radius = 8, blur = 'blur') => {
    const snapshot = named(await remote([
      shadow({ offset: { x: 0, y: 1 }, radius: 2, boundVariables: { color: alias(color), offsetX: alias('x'), radius: alias('shadow-radius') } }),
      { type: 'LAYER_BLUR', visible: true, radius, boundVariables: { radius: alias(blur) } },
    ]));
    return { ...snapshot, nodes: snapshot.nodes.map(node => node.id === '1:1' ? { ...node, type: 'GROUP' } : node) };
  };
  const before = await make('first');
  const projected = projectSnapshot(before).get('1:1');
  assert.equal(projected.properties.has('box-shadow'), false);
  assert.deepEqual(projected.properties.get('filter').variable.value.map(binding => binding.variableId), ['first', 'x', 'shadow-radius', 'blur']);
  const shadowChange = changes(createInspectDiff(before, await make('second')))[0];
  // The unchanged bound blur still belongs to the filter; no invented scaled
  // token syntax can replace its already known numeric fallback.
  assert.equal(shadowChange.property, 'filter');
  assert.equal(shadowChange.kind, 'indeterminate');
  const numeric = changes(createInspectDiff(before, await make('first', 12)))[0];
  assert.equal(numeric.kind, 'changed');
  assert.equal(numeric.after.value, 'drop-shadow(0 1px 2px rgba(0, 0, 0, 0.5)) blur(6px)');

  const onlyShadow = snapshot => ({ ...snapshot, nodes: snapshot.nodes.map(node => node.id !== '1:1' ? node : {
    ...node, inspectInput: { ...node.inspectInput, effects: { state: 'value', value: node.inspectInput.effects.value.slice(0, 1) } },
  }) });
  const change = changes(createInspectDiff(onlyShadow(before), onlyShadow(await make('second'))))[0];
  assert.equal(change.kind, 'changed');
  assert.equal(change.property, 'filter');
  assert.equal(change.after.value, 'drop-shadow(var(--x, 0) 1px var(--shadow-radius, 2px) var(--second, rgba(0, 0, 0, 0.5)))');
  const unknown = renderEffectVariables(card(onlyShadow(before)), 'filter', 'drop-shadow(0 1px 2px #000000)',
    [{ target: 'effect[0].spread', variableId: 'spread', webSyntax: '--spread' }]);
  assert.equal(unknown.state, 'unavailable');
});

test('aggregate effect aliases and invalid member renderings remain reviewable', async () => {
  const before = named(await remote([shadow()], [alias('first')]));
  const after = named(await remote([shadow()], [alias('second')]));
  const edit = changes(createInspectDiff(before, after))[0];
  assert.equal(edit.property, 'box-shadow');
  assert.equal(edit.kind, 'indeterminate');
  assert.deepEqual(changes(createInspectDiff(
    await remote([shadow()], [alias('first'), alias('second')]),
    await remote([shadow()], [alias('second'), alias('first')]),
  )), [], 'aggregate order does not identify an effect or member');
  const node = card(before);
  for (const value of ['1px 2px 4px 0px rgba(0,0,0,.5', '1px 2px', '1px 2px 4px 0px #000000,']) {
    assert.equal(renderEffectVariables(node, 'box-shadow', value,
      [{ target: 'effect[0].color', variableId: 'ink', webSyntax: '--ink' }]).state, 'unavailable');
  }
});

test('changing a blur does not change an unavailable shadow or conflict with a shadow token edit', async () => {
  const make = async (radius, color, profile) => remote([
    shadow({ boundVariables: { color: alias(color) } }),
    { type: 'LAYER_BLUR', visible: true, radius },
  ], undefined, profile);
  const before = await make(4, 'ink', null), after = await make(8, 'ink', null);
  assert.deepEqual(changes(createInspectDiff(before, after)).map(edit => edit.property), ['filter']);
  const base = named(await make(4, 'ink', 'srgb'));
  const target = named(await make(8, 'ink', 'srgb'));
  const incoming = named(await make(4, 'new-ink', 'srgb'));
  const review = createMergeReview(base, target, incoming);
  assert.deepEqual(review.changes.map(change => [change.property, change.status]), [
    ['box-shadow', 'incoming'], ['filter', 'target'],
  ]);
});
