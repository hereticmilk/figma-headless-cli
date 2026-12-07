import assert from 'node:assert/strict';
import test from 'node:test';
import { createInspectDiff } from '../src/inspect/diff.ts';
import { createMergeReview } from '../src/inspect/merge.ts';
import { projectSnapshot } from '../src/inspect/project.ts';
import { renderInspectDiff } from '../src/inspect/render.ts';
import { ABSENT, availableValue as v, createInspectInput, INSPECT_INPUT_FIELDS, unavailableValue } from '../src/normalize/model.ts';

const empty = Object.fromEntries(INSPECT_INPUT_FIELDS.map(field => [field, ABSENT]));
const corners = ['topLeft', 'topRight', 'bottomRight', 'bottomLeft'];
const cornerKeys = ['border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius'];
const padding = (top, right = top, bottom = top, left = right) => ({ layout: v({
  mode: 'horizontal', wrap: 'no-wrap', itemSpacing: 0, counterAxisSpacing: null,
  padding: { top, right, bottom, left }, primaryAxisAlign: 'min', counterAxisAlign: 'min',
}) });
const radius = value => ({ cornerRadii: v({ topLeft: value, topRight: value, bottomRight: value, bottomLeft: value, smoothing: 0 }) });
const binding = (field, target, variableId, name = null) => ({ field, target, variableId, name });
const aliases = entries => ({ boundVariables: v(entries) });
const radiusAliases = (ids, names = []) => aliases(corners.map((corner, index) =>
  binding('cornerRadii', corner, ids[index] ?? ids[0], names[index] ?? names[0] ?? null)));
const changes = diff => diff.scopes.flatMap(scope => scope.layers).flatMap(layer => layer.properties);

function snapshot(input = {}, kind = 'remote', revision = 'base') {
  const entries = [['doc', null, 'DOCUMENT'], ['page', 'doc', 'PAGE'], ['card', 'page', 'FRAME'],
    ['anchor1', 'page', 'FRAME'], ['anchor2', 'page', 'FRAME']];
  return {
    source: kind === 'remote'
      ? { kind, url: `https://www.figma.com/design/Main?version-id=${revision}`, fileKey: 'Main', versionId: revision }
      : { kind, path: '/fixture.fig' },
    identity: { kind: 'stable', namespace: kind === 'remote' ? 'figma-main-file' : 'local-origin-file', value: 'Main' },
    revision, name: 'Example', branchOfFileKey: null, colorProfile: v('srgb'),
    nodes: entries.map(([id, parentId, type], childIndex) => ({
      id, parentId, type, childIndex, name: id, breadcrumb: parentId === null ? [id] : ['Document', 'Page', id],
      definitionKey: ABSENT, componentProperties: ABSENT, text: ABSENT, projectionEvidence: [],
      inspectInput: createInspectInput({ ...empty, ...(id === 'card' ? input : {}) }),
    })),
  };
}

test('recorded Badge Profile grouping is a cross-format no-op without discarding token evidence', () => {
  // The observed values and binding shapes of I12422:88121;9338:94218 in the
  // October archive/REST revision: local 0 16px + 1000px shorthand, remote
  // left/right padding aliases and four corner aliases with the same values.
  const input = { ...padding(0, 16), ...radius(1000) };
  const local = snapshot(input, 'local');
  const remote = snapshot({ ...input, ...aliases([
    binding('layout', 'paddingLeft', 'RemoteSpace'), binding('layout', 'paddingRight', 'RemoteSpace'),
    ...corners.map(corner => binding('cornerRadii', corner, 'RemoteRadius')),
  ]) });
  const before = projectSnapshot(local).get('card');
  const after = projectSnapshot(remote).get('card');
  assert.ok(before.properties.has('padding'));
  assert.ok(after.properties.has('padding-left'));
  const diff = createInspectDiff(local, remote);
  assert.equal(diff.lineage.kind, 'node-graph');
  assert.deepEqual(diff.summary, { added: 0, removed: 0, changed: 0, indeterminate: 0, propertiesChanged: 0 });
  assert.deepEqual(projectSnapshot(local).get('card'), before, 'comparison does not rewrite the CSS projection');
  assert.deepEqual(projectSnapshot(remote).get('card'), after);
});

test('unavailable binding metadata and equivalent uniform/corner aliases cannot invent remote edits', () => {
  const before = snapshot({ ...padding(0, 16), ...radius(1000), boundVariables: unavailableValue('not-in-source-format') });
  const after = snapshot({ ...padding(0, 16), ...radius(1000), ...aliases([
    binding('layout', 'paddingLeft', 'Space'), binding('layout', 'paddingRight', 'Space'),
    ...corners.map(corner => binding('cornerRadii', corner, 'Radius')),
  ]) });
  assert.deepEqual(changes(createInspectDiff(before, after)), []);
  const uniform = snapshot({ ...radius(8), ...aliases([binding('cornerRadii', 'uniform', 'Radius')]) });
  const separate = snapshot({ ...radius(8), ...radiusAliases(['Radius']) });
  assert.deepEqual(changes(createInspectDiff(uniform, separate)), []);
});

test('a real edge change survives grouping differences while unchanged edges disappear', () => {
  const before = snapshot(padding(0, 16), 'local');
  const after = snapshot({ ...padding(0, 20, 0, 16), ...aliases([
    binding('layout', 'paddingLeft', 'Space'), binding('layout', 'paddingRight', 'Space'),
  ]) });
  const diff = createInspectDiff(before, after);
  assert.equal(diff.summary.propertiesChanged, 1);
  assert.equal(diff.summary.indeterminate, 0);
  assert.deepEqual(changes(diff).map(change => [change.property, change.before, change.after]), [
    ['padding-right', v('16px'), v('20px')],
  ]);
});

test('known zero padding reconciles with bound zero without treating absent or unknown layout as zero', () => {
  const boundZero = snapshot({ ...padding(0), ...aliases([binding('layout', 'paddingLeft', 'Zero')]) });
  assert.deepEqual(changes(createInspectDiff(snapshot(padding(0), 'local'), boundZero)), []);
  const retarget = createInspectDiff(snapshot(padding(0)), boundZero);
  assert.deepEqual(changes(retarget).map(change => [change.kind, change.property]), [['indeterminate', 'padding-left']]);
  const absent = changes(createInspectDiff(snapshot({}, 'local'), boundZero)).find(change => change.property === 'padding-left');
  assert.equal(absent.before.state, 'absent');
  const unknown = changes(createInspectDiff(snapshot({ layout: unavailableValue('not-in-source-format') }), boundZero));
  const paddingChanges = unknown.filter(change => change.property?.startsWith('padding-'));
  assert.equal(paddingChanges.length, 4);
  assert.ok(paddingChanges.every(change => change.kind === 'indeterminate' && change.before.state === 'unavailable'));
});

test('only the retargeted corner changes, with readable proven names or explicit uncertainty', () => {
  for (const known of [true, false]) {
    const before = snapshot({ ...radius(8), ...aliases([binding('cornerRadii', 'uniform', 'A', known ? '--a' : null)]) });
    const after = snapshot({ ...radius(8), ...radiusAliases(['A', 'B', 'A', 'A'], known ? ['--a', '--b', '--a', '--a'] : []) });
    const diff = createInspectDiff(before, after);
    assert.equal(changes(diff).length, 1);
    const change = changes(diff)[0];
    assert.equal(change.property, 'border-top-right-radius');
    assert.equal(change.kind, known ? 'changed' : 'indeterminate');
    if (known) {
      assert.deepEqual(change.before, v('var(--a, 8px)'));
      assert.deepEqual(change.after, v('var(--b, 8px)'));
    } else assert.equal(change.after.reason, 'unresolved-variable');
  }
});

test('unsupported corner smoothing remains uncertain through a grouping change', () => {
  const before = snapshot({ cornerRadii: v({ ...radius(8).cornerRadii.value, smoothing: 0.6 }),
    boundVariables: unavailableValue('not-in-source-format') });
  const after = snapshot({ ...radius(8), ...radiusAliases(['Radius']) });
  const actual = changes(createInspectDiff(before, after));
  assert.equal(actual.length, 4);
  assert.ok(actual.every(change => change.kind === 'indeterminate' && change.before.reason === 'unsupported-projection'));
});

test('unchanged declaration grouping keeps concise shorthand changes', () => {
  const diff = createInspectDiff(snapshot(padding(8)), snapshot(padding(12)));
  assert.deepEqual(changes(diff).map(change => [change.property, change.before, change.after]), [['padding', v('8px'), v('12px')]]);
});

const stroke = (weights = null, dashPattern = null) => ({ strokes: v({
  paints: [{ kind: 'solid', visible: true, opacity: 1, blendMode: 'normal',
    color: { r: 0, g: 0, b: 0, a: 1 }, gradientStops: null, gradientTransform: null, imageRef: null, scaleMode: null }],
  weight: 1, individualWeights: weights, align: 'inside', dashPattern,
}) });

test('border edge reconciliation retains paint and width token constituents including dashed styles', () => {
  const before = snapshot({ ...stroke(), ...aliases([binding('strokes', 'weight', 'A', '--a')]) });
  const after = snapshot({ ...stroke(), ...aliases(['top', 'right', 'bottom', 'left'].map(edge =>
    binding('strokes', `weight.${edge}`, edge === 'right' ? 'B' : 'A', edge === 'right' ? '--b' : '--a'))) });
  const actual = changes(createInspectDiff(before, after));
  assert.equal(actual.length, 1);
  assert.equal(actual[0].property, 'border-right');
  assert.deepEqual(actual[0].after, v('var(--b, 1px) solid #000000'));
  const dashed = id => snapshot({ ...stroke(null, [10, 5]), ...aliases([
    binding('strokes', 'weight', id, `--width-${id}`), binding('strokes', 'paint[0]', id, `--paint-${id}`),
  ]) });
  const diff = createInspectDiff(dashed('a'), dashed('b'));
  assert.deepEqual(changes(diff)[0].after, v('var(--width-b, 1px) dashed var(--paint-b, #000000)'));
  assert.match(renderInspectDiff(diff), /dashed var\(--paint-b, #000000\)/u);
});

test('merge reconciles all three groupings and reports an actual overlapping edge conflict', () => {
  const base = snapshot(padding(8));
  const target = snapshot(padding(12), 'remote', 'target');
  const incoming = snapshot({ ...padding(8), ...aliases([binding('layout', 'paddingRight', 'Space', '--space')]) }, 'remote', 'incoming');
  const review = createMergeReview(base, target, incoming);
  const right = review.changes.find(change => change.property === 'padding-right');
  assert.equal(right.status, 'conflict');
  assert.deepEqual([right.base, right.target, right.incoming], [v('8px'), v('12px'), v('var(--space, 8px)')]);
  assert.deepEqual(review.changes.filter(change => change.property !== 'padding-right').map(change => change.status), ['target', 'target', 'target']);
  assert.equal(review.changes.some(change => change.property === 'padding'), false);
});

test('merge keeps independent changed edges independent and equal changed edges matching', () => {
  const base = snapshot({ ...radius(8), ...aliases([binding('cornerRadii', 'uniform', 'Radius')]) });
  const perCorner = values => snapshot({ cornerRadii: v({ ...radius(8).cornerRadii.value,
    ...Object.fromEntries(corners.map((corner, index) => [corner, values[index]])) }), ...radiusAliases(['Radius']) });
  const target = snapshot({ cornerRadii: v({ ...radius(8).cornerRadii.value, topLeft: 12 }), ...aliases([binding('cornerRadii', 'uniform', 'Radius')]) });
  const independent = createMergeReview(base, target, perCorner([8, 16, 8, 8]));
  assert.deepEqual(independent.changes.map(change => [change.property, change.status]), [
    ['border-top-left-radius', 'target'], ['border-top-right-radius', 'incoming'],
  ]);
  const matching = createMergeReview(base, target, perCorner([12, 8, 8, 8]));
  assert.deepEqual(matching.changes.map(change => [change.property, change.status]), [[cornerKeys[0], 'matching']]);
});

const gapLayout = (mode, itemSpacing, counterAxisSpacing, extra = {}) => ({ layout: v({
  ...padding(0).layout.value, mode, wrap: 'wrap', itemSpacing, counterAxisSpacing, ...extra,
}) });

test('gap shorthand and equal bound axes reconcile in either flex direction', () => {
  for (const mode of ['horizontal', 'vertical']) {
    const input = gapLayout(mode, 8, 8);
    const local = snapshot(input, 'local');
    const remote = snapshot({ ...input, ...aliases([
      binding('layout', 'itemSpacing', 'MainGap'), binding('layout', 'counterAxisSpacing', 'CrossGap'),
    ]) });
    assert.deepEqual(changes(createInspectDiff(local, remote)), []);
    const missingMetadata = snapshot({ ...input, boundVariables: unavailableValue('not-in-source-format') });
    assert.deepEqual(changes(createInspectDiff(missingMetadata, snapshot(input))), []);
    const tokenChange = changes(createInspectDiff(snapshot(input), remote));
    assert.deepEqual(tokenChange.map(change => [change.property, change.kind]), [
      ['row-gap', 'indeterminate'], ['column-gap', 'indeterminate'],
    ]);
  }
});

test('only a genuinely changed gap axis is reported and its variable follows that axis', () => {
  for (const mode of ['horizontal', 'vertical']) {
    const crossKey = mode === 'horizontal' ? 'row-gap' : 'column-gap';
    const before = snapshot(gapLayout(mode, 8, 8));
    const after = snapshot(gapLayout(mode, 8, 12));
    assert.deepEqual(changes(createInspectDiff(before, after)).map(change => [change.property, change.before, change.after]), [
      [crossKey, v('8px'), v('12px')],
    ]);
    const bound = snapshot({ ...gapLayout(mode, 8, 8), ...aliases([binding('layout', 'counterAxisSpacing', 'Cross', '--cross')]) });
    assert.deepEqual(changes(createInspectDiff(before, bound)).map(change => [change.property, change.before, change.after]), [
      [crossKey, v('8px'), v('var(--cross, 8px)')],
    ]);
  }
});

test('gap defaults retain binding review without fabricating inactive axes or zero for absence', () => {
  for (const mode of ['horizontal', 'vertical']) {
    const mainKey = mode === 'horizontal' ? 'column-gap' : 'row-gap';
    const before = snapshot(gapLayout(mode, 0, 0, { wrap: 'no-wrap' }));
    const bound = snapshot({ ...gapLayout(mode, 0, 0, { wrap: 'no-wrap' }), ...aliases([
      binding('layout', 'itemSpacing', 'MainGap'), binding('layout', 'counterAxisSpacing', 'UnusedCrossGap'),
    ]) });
    assert.deepEqual(changes(createInspectDiff(before, bound)).map(change => [change.property, change.kind]), [[mainKey, 'indeterminate']]);
    const absent = changes(createInspectDiff(snapshot({}), bound)).find(change => change.property === mainKey);
    assert.equal(absent.before.state, 'absent');
    const distributed = values => snapshot(gapLayout(mode, values, 8, { primaryAxisAlign: 'space-between' }));
    assert.deepEqual(changes(createInspectDiff(distributed(8), distributed(20))), []);
  }
});

test('unavailable gap families remain unavailable and missing cross spacing is never inferred', () => {
  const before = snapshot({ layout: unavailableValue('not-in-source-format') });
  const after = snapshot(gapLayout('horizontal', 8, 12));
  const unknown = changes(createInspectDiff(before, after)).filter(change => ['row-gap', 'column-gap'].includes(change.property));
  assert.equal(unknown.length, 2);
  assert.ok(unknown.every(change => change.kind === 'indeterminate' && change.before.reason === 'not-in-source-format'));
  const missingCross = snapshot(gapLayout('horizontal', 8, null));
  const changed = changes(createInspectDiff(missingCross, after)).find(change => change.property === 'row-gap');
  assert.equal(changed.before.state, 'absent', 'missing counter spacing does not become the main-axis 8px');
});

test('three-way gap reconciliation separates real changes to different axes', () => {
  const base = snapshot(gapLayout('horizontal', 8, 8));
  const target = snapshot(gapLayout('horizontal', 12, 8));
  const incoming = snapshot(gapLayout('horizontal', 8, 16));
  const review = createMergeReview(base, target, incoming);
  assert.deepEqual(review.changes.map(change => [change.property, change.status]), [
    ['column-gap', 'target'], ['row-gap', 'incoming'],
  ]);
});

const typography = (letterSpacing = { unit: 'pixels', value: 0 }, extra = {}) => ({ typography: v({
  fontFamily: 'Inter', fontStyle: 'Regular', fontSize: 16, fontWeight: 400,
  lineHeight: { unit: 'auto', value: null }, letterSpacing, textCase: 'original', textDecoration: 'none',
  alignHorizontal: 'left', alignVertical: 'top', autoResize: 'none', mixed: false, ...extra,
}) });
const trackingAlias = (variableId, name = null) => aliases([binding('typography', 'letterSpacing', variableId, name)]);

test('proven zero tracking ignores a cross-format binding-only declaration without rewriting captured CSS', () => {
  // Observed on I9608:2348;2446:2276;2446:2163;2469:6093;12239:14185;2086:10:
  // exact local style binding retains 0px, REST explicitly states zero and
  // omits the binding, so its CSS projection has no letter-spacing declaration.
  const local = snapshot({ ...typography(), ...trackingAlias('LocalTracking') }, 'local');
  for (const unit of ['pixels', 'percent']) {
    const remote = snapshot(typography({ unit, value: 0 }));
    assert.equal(projectSnapshot(remote).get('card').properties.has('letter-spacing'), false);
    assert.deepEqual(changes(createInspectDiff(local, remote)), []);
    assert.deepEqual(changes(createInspectDiff(remote, local)), []);
    assert.equal(projectSnapshot(remote).get('card').properties.has('letter-spacing'), false);
  }
});

test('zero tracking keeps remote token changes visible while missing binding metadata remains unknown', () => {
  const bound = snapshot({ ...typography(), ...trackingAlias('Tracking') });
  const unbound = snapshot(typography());
  const retarget = changes(createInspectDiff(bound, unbound));
  assert.deepEqual(retarget.map(change => [change.property, change.kind, change.after.reason]), [
    ['letter-spacing', 'indeterminate', 'unresolved-variable'],
  ]);
  const unknownBindings = snapshot({ ...typography(), boundVariables: unavailableValue('not-in-source-format') });
  assert.deepEqual(changes(createInspectDiff(bound, unknownBindings)), []);
  const named = snapshot({ ...typography(), ...trackingAlias('Tracking', '--tracking') });
  const known = changes(createInspectDiff(named, unbound));
  assert.deepEqual(known.map(change => [change.property, change.before, change.after]), [
    ['letter-spacing', v('var(--tracking, 0px)'), v('0px')],
  ]);
});

test('zero tracking does not overwrite unknown or mixed typography or hide nonzero edits', () => {
  const before = snapshot({ ...typography(), ...trackingAlias('Tracking') });
  for (const input of [
    { typography: unavailableValue('not-in-source-format') }, typography(undefined, { mixed: true }),
  ]) {
    const after = snapshot({ ...input, boundVariables: unavailableValue('not-in-source-format') });
    const change = changes(createInspectDiff(before, after)).find(change => change.property === 'letter-spacing');
    assert.equal(change.kind, 'indeterminate');
    assert.equal(change.after.state, 'unavailable');
  }
  const changed = snapshot(typography({ unit: 'pixels', value: 1 }), 'local');
  const tracking = changes(createInspectDiff(before, changed)).find(change => change.property === 'letter-spacing');
  assert.deepEqual([tracking.kind, tracking.before, tracking.after], ['changed', v('0px'), v('1px')]);
});

test('three-way zero tracking preserves genuine token-versus-value conflicts', () => {
  const base = snapshot(typography());
  const target = snapshot(typography({ unit: 'pixels', value: 1 }));
  const incoming = snapshot({ ...typography(), ...trackingAlias('Tracking', '--tracking') });
  const review = createMergeReview(base, target, incoming);
  const tracking = review.changes.find(change => change.property === 'letter-spacing');
  assert.equal(tracking.status, 'conflict');
  assert.deepEqual([tracking.base, tracking.target, tracking.incoming], [v('0px'), v('1px'), v('var(--tracking, 0px)')]);
});
