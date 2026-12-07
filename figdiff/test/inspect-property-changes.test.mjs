// Each test
// states the change of one Figma property between two REST-shaped page reads
// (the shape that figma-headless-cli gives to the engine) and requires the diff
// to show it: a changed record or an indeterminate record, never an empty diff.
import assert from 'node:assert/strict';
import test from 'node:test';

import { createInspectDiff } from '../src/inspect/diff.ts';
import { renderInspectDiff } from '../src/inspect/render.ts';
import { renderInspectChangelog } from '../src/inspect/changelog.ts';
import { normalizeRemoteDocument } from '../src/normalize/remote.ts';

function remote(children, body = {}, options = {}) {
  return normalizeRemoteDocument({
    fileKey: 'FixtureFile', branchOfFileKey: null, versionId: '1', name: 'Review', schemaVersion: 0,
    lastModified: null, editorType: 'figma', requestShape: 'v1/files/:key', sha256: 'a'.repeat(64),
    body: { name: 'Review', version: '1', components: {}, componentSets: {}, styles: {}, ...body, document: {
      id: '0:0', type: 'DOCUMENT', name: 'Document',
      children: [{ id: '0:1', type: 'CANVAS', name: 'Page', children }],
    } },
  }, undefined, options);
}

const box = { x: 0, y: 0, width: 40, height: 30 };
function rect(extra = {}) {
  return { id: '1:1', type: 'RECTANGLE', name: 'Box', absoluteBoundingBox: box, size: { x: 40, y: 30 }, ...extra };
}

function compare(before, after) {
  const diff = createInspectDiff(before, after);
  return { diff, text: renderInspectDiff(diff), changelog: renderInspectChangelog(diff), properties: diff.scopes.flatMap(s => s.layers).flatMap(l => l.properties) };
}

function assertSeen(result, label) {
  const { summary } = result.diff;
  assert.ok(summary.changed + summary.added + summary.removed + summary.indeterminate > 0,
    `${label}: the diff is empty: ${JSON.stringify(summary)}`);
  assert.notEqual(result.text, '', `${label}: the diff text is empty`);
  assert.notEqual(result.changelog, '', `${label}: the changelog text is empty`);
}

const alias = (id) => ({ type: 'VARIABLE_ALIAS', id });

test('a swap of the font-weight variable at the same stored weight is not lost', () => {
  const text = (bound, styleBound) => remote([{ id: '1:1', type: 'TEXT', name: 'Label', characters: 'Hi',
    absoluteBoundingBox: box,
    ...(bound ? { boundVariables: { fontWeight: [alias(bound)] } } : {}),
    style: { fontFamily: 'Inter', fontStyle: 'Regular', fontSize: 16, fontWeight: 400,
      ...(styleBound ? { boundVariables: { fontWeight: alias(styleBound) } } : {}) } }]);
  const node = compare(text('VariableID:1:2'), text('VariableID:1:3'));
  assertSeen(node, 'node-level binding');
  const weight = node.properties.find(p => p.property === 'font-weight');
  assert.equal(weight?.kind, 'indeterminate');
  // The same binding stated only in style.boundVariables: the stored number is not asserted as CSS.
  const style = compare(text(null, 'VariableID:1:2'), text(null, 'VariableID:1:3'));
  assertSeen(style, 'style-level binding');
  const numberOnly = compare(text(null, 'VariableID:1:2'), text(null, 'VariableID:1:2'));
  assert.equal(numberOnly.diff.summary.indeterminate + numberOnly.diff.summary.changed, 0);
  const styleWeight = (n) => remote([{ id: '1:1', type: 'TEXT', name: 'Label', characters: 'Hi', absoluteBoundingBox: box,
    style: { fontFamily: 'Inter', fontStyle: 'Regular', fontSize: 16, fontWeight: n, boundVariables: { fontWeight: alias('VariableID:1:2') } } }]);
  const stale = compare(styleWeight(400), styleWeight(700));
  assert.ok(!stale.properties.some(p => p.property === 'font-weight' && p.kind === 'changed'),
    'a stored number under a style-level weight token is not a proven CSS change');
});

const red = { r: 1, g: 0, b: 0, a: 1 }, blue = { r: 0, g: 0, b: 1, a: 1 }, white = { r: 1, g: 1, b: 1, a: 1 };
const horizontal = [{ x: 0, y: 0.5 }, { x: 1, y: 0.5 }, { x: 0, y: 1 }];
const vertical = [{ x: 0.5, y: 0 }, { x: 0.5, y: 1 }, { x: 1, y: 0 }];
const gradient = (color, handles) => ({ type: 'GRADIENT_LINEAR', opacity: 0.5, blendMode: 'NORMAL',
  gradientHandlePositions: handles, gradientStops: [{ position: 0, color }, { position: 1, color: white }] });

test('a swap of the directions of two gradient fills is not lost', () => {
  for (const key of ['fills', 'strokes']) {
    const node = (first, second) => remote([rect({ [key]: [gradient(red, first), gradient(blue, second)],
      ...(key === 'strokes' ? { strokeWeight: 1, strokeAlign: 'INSIDE' } : {}) })]);
    assertSeen(compare(node(horizontal, vertical), node(vertical, horizontal)), key);
    const same = compare(node(horizontal, vertical), node(horizontal, vertical));
    assert.equal(same.diff.summary.indeterminate + same.diff.summary.changed, 0, `${key}: no change, no record`);
  }
});

test('noise and texture effect changes are not lost', () => {
  const noise = (extra) => ({ type: 'NOISE', visible: true, blendMode: 'NORMAL', noiseType: 'MONOTONE', noiseSize: 1, density: 0.5, color: { r: 0, g: 0, b: 0, a: 0.2 }, ...extra });
  const texture = (extra) => ({ type: 'TEXTURE', visible: true, noiseSize: 2, radius: 8, clipToShape: true, ...extra });
  const node = (effect) => remote([rect({ fills: [{ type: 'SOLID', color: white }], effects: [effect] })]);
  assertSeen(compare(node(noise()), node(noise({ visible: false }))), 'noise visible');
  assertSeen(compare(node(noise()), node(noise({ color: { r: 1, g: 0, b: 0, a: 0.2 } }))), 'noise color');
  assertSeen(compare(node(texture()), node(texture({ radius: 16 }))), 'texture radius');
  const same = compare(node(noise()), node(noise()));
  assert.equal(same.diff.summary.indeterminate + same.diff.summary.changed, 0);
});

test('a progressive blur is not shown as a uniform CSS blur', () => {
  for (const type of ['LAYER_BLUR', 'BACKGROUND_BLUR']) {
    const blur = (radius) => remote([rect({ fills: [{ type: 'SOLID', color: white }], effects: [{ type, visible: true, radius,
      blurType: 'PROGRESSIVE', startRadius: 0, startOffset: { x: 0.5, y: 0 }, endOffset: { x: 0.5, y: 1 } }] })]);
    const result = compare(blur(12), blur(16));
    assertSeen(result, type);
    assert.equal(result.diff.summary.propertiesChanged, 0, `${type}: no proven CSS change`);
    assert.doesNotMatch(result.text, /blur\(/u, `${type}: no uniform blur() text`);
    const uniform = (radius) => remote([rect({ fills: [{ type: 'SOLID', color: white }], effects: [{ type, visible: true, radius }] })]);
    assert.match(compare(uniform(12), uniform(16)).text, /blur\(8px\)/u, `${type}: a uniform blur stays CSS`);
  }
});

test('a toggle of showShadowBehindNode on a drop shadow is not lost', () => {
  const node = (behind) => remote([rect({ fills: [{ type: 'SOLID', color: { ...white, a: 0.4 } }], effects: [{ type: 'DROP_SHADOW', visible: true,
    radius: 4, spread: 0, offset: { x: 0, y: 2 }, color: { r: 0, g: 0, b: 0, a: 0.25 }, blendMode: 'NORMAL', showShadowBehindNode: behind }] })]);
  assertSeen(compare(node(false), node(true)), 'showShadowBehindNode');
  const same = compare(node(true), node(true));
  assert.equal(same.diff.summary.indeterminate + same.diff.summary.changed, 0);
});

test('a negative auto layout gap is not printed as invalid CSS', () => {
  const frame = (itemSpacing, extra = {}) => remote([{ id: '1:1', type: 'FRAME', name: 'Row', absoluteBoundingBox: box, size: { x: 40, y: 30 },
    layoutMode: 'HORIZONTAL', primaryAxisSizingMode: 'FIXED', counterAxisSizingMode: 'FIXED', itemSpacing, ...extra, children: [
      { id: '1:2', type: 'RECTANGLE', name: 'A', absoluteBoundingBox: box, size: { x: 10, y: 10 } },
      { id: '1:3', type: 'RECTANGLE', name: 'B', absoluteBoundingBox: box, size: { x: 10, y: 10 } }] }]);
  for (const [before, after, extra] of [[8, -8, {}], [-8, -12, {}], [8, -8, { layoutWrap: 'WRAP', counterAxisSpacing: 4 }]]) {
    const result = compare(frame(before, extra), frame(after, extra));
    assertSeen(result, `${before} -> ${after}`);
    assert.doesNotMatch(result.text, /-\d+px/u, `${before} -> ${after}: no negative CSS gap`);
    assert.ok(result.diff.summary.indeterminate > 0, `${before} -> ${after}: indeterminate`);
  }
});

test('a swap of a corner radius variable at 0px is not lost', () => {
  const node = (bound) => remote([rect({ cornerRadius: 0, rectangleCornerRadii: [0, 0, 0, 0], boundVariables: bound })]);
  assertSeen(compare(node({ topRightRadius: alias('VariableID:9:1') }), node({ topRightRadius: alias('VariableID:9:2') })), 'one corner');
  assertSeen(compare(node({ topLeftRadius: alias('VariableID:9:1'), topRightRadius: alias('VariableID:9:1'), bottomLeftRadius: alias('VariableID:9:1'), bottomRightRadius: alias('VariableID:9:1') }),
    node({ topLeftRadius: alias('VariableID:9:2'), topRightRadius: alias('VariableID:9:2'), bottomLeftRadius: alias('VariableID:9:2'), bottomRightRadius: alias('VariableID:9:2') })), 'four corners');
  const same = compare(node({ topRightRadius: alias('VariableID:9:1') }), node({ topRightRadius: alias('VariableID:9:1') }));
  assert.equal(same.diff.summary.indeterminate + same.diff.summary.changed, 0);
});

test('legacy layoutGrow and layoutAlign give fill sizing when layoutSizing is not stated', () => {
  const frame = (child) => remote([{ id: '1:1', type: 'FRAME', name: 'Row', absoluteBoundingBox: box, size: { x: 200, y: 30 },
    layoutMode: 'HORIZONTAL', primaryAxisSizingMode: 'FIXED', counterAxisSizingMode: 'FIXED', itemSpacing: 0,
    children: [{ id: '1:2', type: 'RECTANGLE', name: 'Child', absoluteBoundingBox: box, size: { x: 40, y: 30 }, ...child }] }]);
  const legacy = frame({ layoutGrow: 1, layoutAlign: 'STRETCH' });
  const stated = frame({ layoutGrow: 1, layoutAlign: 'STRETCH', layoutSizingHorizontal: 'FILL', layoutSizingVertical: 'FILL' });
  const child = (snapshot) => snapshot.nodes.find(n => n.id === '1:2').inspectInput.sizing;
  assert.deepEqual(child(legacy), child(stated));
  assert.equal(child(legacy).value.horizontal, 'fill');
  assert.equal(child(legacy).value.vertical, 'fill');
  const fixed = frame({ layoutGrow: 0, layoutAlign: 'INHERIT' });
  assert.equal(child(fixed).value.horizontal, 'fixed');
  assert.equal(child(fixed).value.vertical, 'fixed');
});

test('an instance swap to another component without metadata is not lost', () => {
  const instance = (target) => remote([{ id: '1:1', type: 'INSTANCE', name: 'Button', componentId: '5:5', absoluteBoundingBox: box,
    componentProperties: { 'Icon#1:0': { type: 'INSTANCE_SWAP', value: target } }, children: [] }]);
  const result = compare(instance('2066:11'), instance('11948:17212'));
  assertSeen(result, 'swap target');
  assert.ok(result.diff.summary.indeterminate > 0);
  assert.doesNotMatch(result.text, /2066:11|11948:17212/u, 'node ids are not printed');
  const same = compare(instance('2066:11'), instance('2066:11'));
  assert.equal(same.diff.summary.indeterminate + same.diff.summary.changed, 0);
});

test('two different layers never get the same path text', () => {
  const label = (id, opacity) => ({ id, type: 'RECTANGLE', name: 'Label', absoluteBoundingBox: box, size: { x: 40, y: 30 }, opacity });
  const card = (id, name, children) => ({ id, type: 'FRAME', name, absoluteBoundingBox: box, size: { x: 40, y: 30 }, children });
  const screen = (first, third) => remote([card('1:1', 'Screen', [
    card('1:2', 'Card', [label('1:5', first)]), card('1:3', 'Card', []), card('1:4', 'Card [1 of 2]', [label('1:6', third)])])]);
  const base = screen(0.5, 0.5);
  const one = compare(base, screen(0.75, 0.5));
  const three = compare(base, screen(0.5, 0.75));
  assertSeen(one, 'first'); assertSeen(three, 'third');
  assert.notEqual(one.text, three.text);
  assert.notEqual(one.changelog, three.changelog);
});

test('a corner token swap at 0px with corner smoothing is not lost', () => {
  const node = (id) => remote([rect({ rectangleCornerRadii: [8, 0, 8, 8], cornerSmoothing: 0.6,
    boundVariables: { topRightRadius: alias(id) } })]);
  assertSeen(compare(node('VariableID:9:1'), node('VariableID:9:2')), 'smoothing corner token');
  const same = compare(node('VariableID:9:1'), node('VariableID:9:1'));
  assert.equal(same.diff.summary.indeterminate + same.diff.summary.changed, 0);
});

test('a new fill does not give a false record of an unchanged gradient stroke', () => {
  const node = (fills) => remote([rect({ fills, strokes: [gradient(blue, vertical)], strokeWeight: 1, strokeAlign: 'INSIDE' })]);
  const result = compare(node([gradient(red, horizontal)]), node([{ type: 'SOLID', color: white }, gradient(red, horizontal)]));
  assertSeen(result, 'fill added');
  assert.deepEqual(result.properties.filter(p => p.property?.startsWith('border')), [], 'the stroke did not change');
});

test('a uniform blur that becomes progressive is not a proven removal', () => {
  for (const [type, key] of [['LAYER_BLUR', 'filter'], ['BACKGROUND_BLUR', 'backdrop-filter']]) {
    const node = (extra) => remote([rect({ fills: [{ type: 'SOLID', color: white }], effects: [{ type, visible: true, radius: 12, ...extra }] })]);
    const result = compare(node({}), node({ blurType: 'PROGRESSIVE', startRadius: 0, startOffset: { x: 0.5, y: 0 }, endOffset: { x: 0.5, y: 1 } }));
    const property = result.properties.find(p => p.property === key);
    assert.equal(property?.kind, 'indeterminate', `${type}: ${JSON.stringify(property)}`);
    assert.equal(property.after.state, 'unavailable', type);
    assert.equal(result.diff.summary.propertiesChanged, 0, type);
  }
});

test('a negative main gap is not moved to an inactive cross axis', () => {
  const frame = (extra) => remote([{ id: '1:1', type: 'FRAME', name: 'Row', absoluteBoundingBox: box, size: { x: 40, y: 30 },
    layoutMode: 'HORIZONTAL', primaryAxisSizingMode: 'FIXED', counterAxisSizingMode: 'FIXED', itemSpacing: -8, ...extra, children: [
      { id: '1:2', type: 'RECTANGLE', name: 'A', absoluteBoundingBox: box, size: { x: 10, y: 10 } }] }]);
  const result = compare(frame({}), frame({ layoutWrap: 'WRAP', counterAxisAlignContent: 'SPACE_BETWEEN', counterAxisSpacing: 4 }));
  assert.deepEqual(result.properties.filter(p => p.property === 'row-gap'), [], result.text);
});

test('a hidden shadow inserted before an unchanged noise effect gives no record', () => {
  const noise = { type: 'NOISE', visible: true, blendMode: 'NORMAL', noiseType: 'MONOTONE', noiseSize: 1, density: 0.5, color: { r: 0, g: 0, b: 0, a: 0.2 } };
  const shadow = { type: 'DROP_SHADOW', visible: false, radius: 4, spread: 0, offset: { x: 0, y: 2 }, color: { r: 0, g: 0, b: 0, a: 0.25 }, blendMode: 'NORMAL', showShadowBehindNode: false };
  const node = (effects) => remote([rect({ fills: [{ type: 'SOLID', color: white }], effects })]);
  const result = compare(node([noise]), node([shadow, noise]));
  assert.equal(result.diff.summary.indeterminate + result.diff.summary.changed, 0, result.text);
  // An image fill keeps its evidence when a solid fill is inserted in front of it: only the fill list record.
  const image = { type: 'IMAGE', imageRef: 'abc', scaleMode: 'FILL', rotation: 90 };
  const fills = compare(remote([rect({ fills: [image] })]), remote([rect({ fills: [{ type: 'SOLID', color: white }, image] })]));
  assert.deepEqual(fills.properties.filter(p => p.group === 'projection'), [], fills.text);
});

test('one progressive blur change gives exactly one record', () => {
  for (const [type, key] of [['LAYER_BLUR', 'filter'], ['BACKGROUND_BLUR', 'backdrop-filter']]) {
    const node = (extra) => remote([rect({ fills: [{ type: 'SOLID', color: white }], effects: [{ type, visible: true, radius: 12, ...extra }] })]);
    const progressive = { blurType: 'PROGRESSIVE', startRadius: 0, startOffset: { x: 0.5, y: 0 }, endOffset: { x: 0.5, y: 1 } };
    for (const [before, after] of [[{}, progressive], [progressive, { ...progressive, startRadius: 4 }], [progressive, { ...progressive, endOffset: { x: 0.5, y: 0.8 } }]]) {
      const result = compare(node(before), node(after));
      assert.deepEqual(result.properties.map(p => [p.kind, p.property ?? p.feature]), [['indeterminate', key]], `${type}: ${result.text}`);
    }
  }
});

test('the same weight binding stated also in the style is not a token change', () => {
  const text = (styleToo) => remote([{ id: '1:1', type: 'TEXT', name: 'Label', characters: 'Hi', absoluteBoundingBox: box,
    boundVariables: { fontWeight: [alias('VariableID:1:2')] },
    style: { fontFamily: 'Inter', fontStyle: 'Regular', fontSize: 16, fontWeight: 400,
      ...(styleToo ? { boundVariables: { fontWeight: alias('VariableID:1:2') } } : {}) } }]);
  const result = compare(text(false), text(true));
  assert.equal(result.diff.summary.indeterminate + result.diff.summary.changed, 0, result.text);
});

test('a hidden shadow inserted before a shadow shown behind the node gives no record', () => {
  const shadow = (extra) => ({ type: 'DROP_SHADOW', visible: true, radius: 10, spread: 0, offset: { x: 0, y: 10 },
    color: { r: 0, g: 0, b: 0, a: 0.2 }, blendMode: 'NORMAL', showShadowBehindNode: true, ...extra });
  const node = (effects) => remote([rect({ fills: [{ type: 'SOLID', color: { ...white, a: 0.7 } }], effects })]);
  for (const hidden of [shadow({ visible: false, showShadowBehindNode: false }), shadow({ visible: false })]) {
    const result = compare(node([shadow()]), node([hidden, shadow()]));
    assert.equal(result.diff.summary.indeterminate + result.diff.summary.changed, 0, result.text);
  }
  // Two visible shadows that swap the flag: a change.
  const a = shadow({ radius: 4 }), b = shadow({ radius: 8, showShadowBehindNode: false });
  assertSeen(compare(node([a, b]), node([{ ...a, showShadowBehindNode: false }, { ...b, showShadowBehindNode: true }])), 'flag swap');
});

test('a swap of a group shadow and a progressive blur gives one filter record', () => {
  const shadow = { type: 'DROP_SHADOW', visible: true, radius: 4, spread: 0, offset: { x: 0, y: 2 }, color: { r: 0, g: 0, b: 0, a: 0.25 }, blendMode: 'NORMAL' };
  const blur = { type: 'LAYER_BLUR', visible: true, radius: 12, blurType: 'PROGRESSIVE', startRadius: 0, startOffset: { x: 0.5, y: 0 }, endOffset: { x: 0.5, y: 1 } };
  const group = (effects) => remote([{ id: '1:1', type: 'GROUP', name: 'G', absoluteBoundingBox: box, effects, children: [rect({ id: '1:2' })] }], {}, { colorProfile: 'srgb' });
  const result = compare(group([shadow, blur]), group([blur, shadow]));
  assert.deepEqual(result.properties.map(p => [p.kind, p.property ?? p.feature]), [['indeterminate', 'filter']], result.text);
});

test('a style weight binding stated also on the node is one binding', () => {
  const text = (nodeToo) => remote([{ id: '1:1', type: 'TEXT', name: 'Label', characters: 'Hi', absoluteBoundingBox: box,
    ...(nodeToo ? { boundVariables: { fontWeight: [alias('VariableID:1:2')] } } : {}),
    style: { fontFamily: 'Inter', fontStyle: 'Regular', fontSize: 16, fontWeight: 400, boundVariables: { fontWeight: alias('VariableID:1:2') } } }]);
  const result = compare(text(false), text(true));
  assert.equal(result.diff.summary.indeterminate + result.diff.summary.changed, 0, result.text);
});

test('a swap of noise and texture (and of a blur and noise) is a change', () => {
  const noise = { type: 'NOISE', visible: true, blendMode: 'NORMAL', noiseType: 'MONOTONE', noiseSize: 1, density: 0.5, color: { r: 0, g: 0, b: 0, a: 0.2 } };
  const texture = { type: 'TEXTURE', visible: true, noiseSize: 2, radius: 8, clipToShape: true };
  const blur = { type: 'LAYER_BLUR', visible: true, radius: 4 };
  const node = (effects) => remote([rect({ fills: [{ type: 'SOLID', color: white }], effects })]);
  assertSeen(compare(node([noise, texture]), node([texture, noise])), 'noise/texture swap');
  assertSeen(compare(node([blur, noise]), node([noise, blur])), 'blur/noise swap');
  // A blur radius change next to a noise effect is one filter record only.
  const radius = compare(node([blur, noise]), node([{ ...blur, radius: 8 }, noise]));
  assert.deepEqual(radius.properties.map(p => [p.kind, p.property ?? p.feature]), [['changed', 'filter']], radius.text);
});

test('a radius change of a shadow shown behind the node is one box-shadow record', () => {
  const shadow = (extra) => ({ type: 'DROP_SHADOW', visible: true, radius: 8, spread: 0, offset: { x: 0, y: 10 },
    color: { r: 0, g: 0, b: 0, a: 0.2 }, blendMode: 'NORMAL', showShadowBehindNode: true, ...extra });
  const node = (effects) => remote([rect({ fills: [{ type: 'SOLID', color: { ...white, a: 0.7 } }], effects })], {}, { colorProfile: 'srgb' });
  // Rule 2(b): with a flagged shadow, any change of the ordered list of CSS fields and
  // flags is one '? box-shadow' for review.
  const result = compare(node([shadow()]), node([shadow({ radius: 10 })]));
  assert.deepEqual(result.properties.map(p => [p.kind, p.property ?? p.feature]), [['indeterminate', 'box-shadow']], result.text);
  assertSeen(compare(node([shadow()]), node([shadow({ showShadowBehindNode: false })])), 'flag toggle');
});

test('a color profile change gives no progressive filter record without a colored effect', () => {
  const blur = { type: 'LAYER_BLUR', visible: true, radius: 12, blurType: 'PROGRESSIVE', startRadius: 0, startOffset: { x: 0.5, y: 0 }, endOffset: { x: 0.5, y: 1 } };
  const node = (colorProfile) => remote([rect({ effects: [blur] })], {}, { colorProfile });
  const result = compare(node('srgb'), node('display-p3'));
  assert.equal(result.diff.summary.indeterminate + result.diff.summary.changed, 0, result.text);
});

// the flags of several shadows were an
// ordered list. Shadows are now matched by their CSS fields (then by order among the rest), and the flag is compared
// per matched shadow.
test('shadows are matched before their showShadowBehindNode flags are compared', () => {
  const shadow = (extra) => ({ type: 'DROP_SHADOW', visible: true, radius: 8, spread: 0, offset: { x: 0, y: 10 },
    color: { r: 0, g: 0, b: 0, a: 0.2 }, blendMode: 'NORMAL', showShadowBehindNode: true, ...extra });
  const node = (effects, type = 'RECTANGLE') => remote([type === 'GROUP'
    ? { id: '1:1', type: 'GROUP', name: 'G', absoluteBoundingBox: box, effects, children: [rect({ id: '1:2' })] }
    : rect({ fills: [{ type: 'SOLID', color: { ...white, a: 0.7 } }], effects })], {}, { colorProfile: 'srgb' });
  const kinds = (result) => result.properties.map(p => [p.kind, p.property ?? p.feature]);
  for (const [type, key] of [['RECTANGLE', 'box-shadow'], ['GROUP', 'filter']]) {
    const s1 = shadow(), s2 = shadow({ radius: 14, showShadowBehindNode: false });
    // Rule 2(b): with a flagged shadow, every change of the shadow list is one record for review.
    const added = compare(node([s1], type), node([s1, s2], type));
    assert.deepEqual(kinds(added), [['indeterminate', key]], `${type} added: ${added.text}`);
    // A swap of the two shadows with a swap of their flags: the flag change shows (one record, for review).
    const swapped = compare(node([s1, s2], type), node([{ ...s2, showShadowBehindNode: true }, { ...s1, showShadowBehindNode: false }], type));
    assert.deepEqual(kinds(swapped), [['indeterminate', key]], `${type} swap: ${swapped.text}`);
    const plain = compare(node([s1, s2], type), node([s2, s1], type));
    assert.deepEqual(kinds(plain), [['indeterminate', key]], `${type} plain swap: ${plain.text}`);
    const radius = compare(node([s1, s2], type), node([shadow({ radius: 10 }), s2], type));
    assert.deepEqual(kinds(radius), [['indeterminate', key]], `${type} radius: ${radius.text}`);
    // Without a flagged shadow the rule does not apply: a proven CSS change.
    const unflagged = compare(node([{ ...s1, showShadowBehindNode: false }, s2], type), node([s2, { ...s1, showShadowBehindNode: false }], type));
    assert.deepEqual(kinds(unflagged), [['changed', key]], `${type} unflagged swap: ${unflagged.text}`);
    // No change: no record.
    assert.deepEqual(kinds(compare(node([s1, s2], type), node([s1, s2], type))), [], `${type} same`);
    // A flag toggle without a CSS change: one record for review.
    const toggle = compare(node([s1, s2], type), node([s1, { ...s2, showShadowBehindNode: true }], type));
    assert.deepEqual(kinds(toggle), [['indeterminate', key]], `${type} toggle: ${toggle.text}`);
  }
});

// shadows with equal CSS fields.
test('equal shadows are matched with the same flag first', () => {
  const shadow = (extra) => ({ type: 'DROP_SHADOW', visible: true, radius: 10, spread: 0, offset: { x: 0, y: 10 },
    color: { r: 0, g: 0, b: 0, a: 0.2 }, blendMode: 'NORMAL', showShadowBehindNode: true, ...extra });
  const node = (effects) => remote([rect({ fills: [{ type: 'SOLID', color: { ...white, a: 0.7 } }], effects })], {}, { colorProfile: 'srgb' });
  const kinds = (result) => result.properties.map(p => [p.kind, p.property ?? p.feature]);
  const s = shadow(), copy = shadow({ showShadowBehindNode: false });
  // Rule 2(b): one record for review, never a second one.
  const inserted = compare(node([s]), node([copy, s]));
  assert.deepEqual(kinds(inserted), [['indeterminate', 'box-shadow']], inserted.text);
  const radius = compare(node([shadow({ radius: 14, showShadowBehindNode: false }), s]), node([copy, s]));
  assert.deepEqual(kinds(radius), [['indeterminate', 'box-shadow']], radius.text);
  // A real toggle among equal shadows still shows.
  const toggle = compare(node([copy, s]), node([copy, copy]));
  assert.deepEqual(kinds(toggle), [['indeterminate', 'box-shadow']], toggle.text);
});

test('with the same CSS list, flags are compared by place', () => {
  const shadow = (extra) => ({ type: 'DROP_SHADOW', visible: true, radius: 10, spread: 0, offset: { x: 0, y: 10 },
    color: { r: 0, g: 0, b: 0, a: 0.2 }, blendMode: 'NORMAL', showShadowBehindNode: true, ...extra });
  const node = (effects) => remote([rect({ fills: [{ type: 'SOLID', color: { ...white, a: 0.7 } }], effects })], {}, { colorProfile: 'srgb' });
  const black = shadow(), blue = shadow({ color: { r: 0, g: 0, b: 1, a: 0.2 } }), blackCopy = shadow({ showShadowBehindNode: false });
  const result = compare(node([black, blue, blackCopy]), node([blackCopy, blue, black]));
  assert.deepEqual(result.properties.map(p => [p.kind, p.property]), [['indeterminate', 'box-shadow']], result.text);
});

test('only visible effects have an order; a hidden noise edit gives no record (rule 1(a))', () => {
  const noise = (extra) => ({ type: 'NOISE', visible: false, blendMode: 'NORMAL', noiseType: 'MONOTONE', noiseSize: 1, density: 0.5, color: { r: 0, g: 0, b: 0, a: 0.2 }, ...extra });
  const blur = { type: 'LAYER_BLUR', visible: true, radius: 4 };
  const node = (effects) => remote([rect({ fills: [{ type: 'SOLID', color: white }], effects })]);
  const kinds = (result) => result.properties.map(p => [p.kind, p.property ?? p.feature]);
  const added = compare(node([noise()]), node([noise(), blur]));
  assert.deepEqual(kinds(added), [['changed', 'filter']], added.text);
  const moved = compare(node([noise(), blur]), node([blur, noise()]));
  assert.deepEqual(kinds(moved), [], moved.text);
  assertSeen(compare(node([noise(), blur]), node([noise({ visible: true }), blur])), 'noise shown');
  assert.deepEqual(kinds(compare(node([noise(), blur]), node([noise({ density: 0.9 }), blur]))), [], 'hidden noise edit');
});

test('shadows keep their places when only another shadow changed', () => {
  const shadow = (extra) => ({ type: 'DROP_SHADOW', visible: true, radius: 10, spread: 0, offset: { x: 0, y: 10 },
    color: { r: 0, g: 0, b: 0, a: 0.2 }, blendMode: 'NORMAL', showShadowBehindNode: true, ...extra });
  const node = (effects) => remote([rect({ fills: [{ type: 'SOLID', color: { ...white, a: 0.7 } }], effects })], {}, { colorProfile: 'srgb' });
  const black = shadow(), blue = shadow({ color: { r: 0, g: 0, b: 1, a: 0.2 } }), blackCopy = shadow({ showShadowBehindNode: false });
  const result = compare(node([black, blue, blackCopy]), node([blackCopy, { ...blue, radius: 12 }, black]));
  assert.deepEqual(result.properties.map(p => [p.kind, p.property]), [['indeterminate', 'box-shadow']], result.text);
});

// Rule 1(a): hidden effects draw nothing, so their edits give no record, as for hidden
// shadows and uniform blurs; a visibility toggle gives one record.
test('a hidden progressive blur edit gives no record, and a toggle is one record', () => {
  for (const [type, key] of [['LAYER_BLUR', 'filter'], ['BACKGROUND_BLUR', 'backdrop-filter']]) {
    const blur = (extra) => ({ type, visible: false, radius: 12, blurType: 'PROGRESSIVE', startRadius: 0,
      startOffset: { x: 0.5, y: 0 }, endOffset: { x: 0.5, y: 1 }, ...extra });
    const node = (effect) => remote([rect({ fills: [{ type: 'SOLID', color: white }], effects: [effect] })]);
    const kinds = (result) => result.properties.map(p => [p.kind, p.property ?? p.feature]);
    assert.deepEqual(kinds(compare(node(blur()), node(blur({ startRadius: 4 })))), [], `${type} hidden edit`);
    assert.deepEqual(kinds(compare(node(blur()), node(blur({ visible: true })))), [['indeterminate', key]], `${type} toggle`);
    assert.deepEqual(kinds(compare(node(blur()), node(blur()))), [], `${type} same`);
  }
});

test('rule 2 covers inner shadows; rule 1: a toggle is one record; a hidden shadow move gives none', () => {
  const kinds = (result) => result.properties.map(p => [p.kind, p.property ?? p.feature]);
  const drop = { type: 'DROP_SHADOW', visible: true, radius: 10, spread: 0, offset: { x: 0, y: 10 },
    color: { r: 0, g: 0, b: 0, a: 0.2 }, blendMode: 'NORMAL', showShadowBehindNode: true };
  const inner = (radius) => ({ type: 'INNER_SHADOW', visible: true, radius, spread: 0, offset: { x: 0, y: 2 }, color: { r: 0, g: 0, b: 0, a: 0.2 }, blendMode: 'NORMAL' });
  const node = (effects, extra = {}) => remote([rect({ fills: [{ type: 'SOLID', color: { ...white, a: 0.7 } }], effects, ...extra })], {}, { colorProfile: 'srgb' });
  assert.deepEqual(kinds(compare(node([drop, inner(8)]), node([drop, inner(12)]))), [['indeterminate', 'box-shadow']], 'inner shadow');
  // A blur shown or hidden next to a visible noise: one record of the CSS property.
  const noise = { type: 'NOISE', visible: true, blendMode: 'NORMAL', noiseType: 'MONOTONE', noiseSize: 1, density: 0.5, color: { r: 0, g: 0, b: 0, a: 0.2 } };
  for (const blur of [{ type: 'LAYER_BLUR', radius: 12 }, { type: 'LAYER_BLUR', radius: 12, blurType: 'PROGRESSIVE', startRadius: 0, startOffset: { x: 0.5, y: 0 }, endOffset: { x: 0.5, y: 1 } }]) {
    const shown = compare(node([noise, { ...blur, visible: false }]), node([noise, { ...blur, visible: true }]));
    assert.equal(shown.properties.length, 1, shown.text);
    assert.equal(shown.properties[0].property, 'filter', shown.text);
    const hidden = compare(node([noise, { ...blur, visible: true }]), node([noise, { ...blur, visible: false }]));
    assert.equal(hidden.properties.length, 1, hidden.text);
  }
  // A blur and a noise that swap places: still a change.
  assertSeen(compare(node([{ type: 'LAYER_BLUR', visible: true, radius: 4 }, noise]), node([noise, { type: 'LAYER_BLUR', visible: true, radius: 4 }])), 'blur/noise swap');
  // A hidden shadow moved from the first to the last place, with a color token on the visible shadow: no record.
  const hiddenShadow = { ...drop, visible: false, showShadowBehindNode: false };
  const bound = { ...drop, boundVariables: { color: alias('VariableID:5:1') } };
  const moved = compare(node([hiddenShadow, bound]), node([bound, hiddenShadow]));
  assert.deepEqual(kinds(moved), [], moved.text);
});

// rule 2 compares the CSS fields with
// their CSS defaults (REST leaves out spread 0; the Plugin API states it).
test('a shadow with spread left out equals the same shadow with spread 0', () => {
  const shadow = (extra) => ({ type: 'DROP_SHADOW', visible: true, radius: 10, offset: { x: 0, y: 10 },
    color: { r: 0, g: 0, b: 0, a: 0.2 }, blendMode: 'NORMAL', showShadowBehindNode: true, ...extra });
  const node = (effects) => remote([rect({ fills: [{ type: 'SOLID', color: { ...white, a: 0.7 } }], effects })], {}, { colorProfile: 'srgb' });
  const result = compare(node([shadow()]), node([shadow({ spread: 0 })]));
  assert.equal(result.diff.summary.indeterminate + result.diff.summary.changed, 0, result.text);
  assertSeen(compare(node([shadow()]), node([shadow({ spread: 2 })])), 'spread 2');
});

// every shadow comparison uses the
// same default (REST: spread 0 when left out), also with an unknown color profile and in a group filter.
test('spread left out equals spread 0 in every shadow comparison', () => {
  const shadow = (extra) => ({ type: 'DROP_SHADOW', visible: true, radius: 10, offset: { x: 0, y: 10 },
    color: { r: 0, g: 0, b: 0, a: 0.2 }, blendMode: 'NORMAL', showShadowBehindNode: true, ...extra });
  const blur = { type: 'LAYER_BLUR', visible: true, radius: 12, blurType: 'PROGRESSIVE', startRadius: 0, startOffset: { x: 0.5, y: 0 }, endOffset: { x: 0.5, y: 1 } };
  const rectNode = (effects, options) => remote([rect({ fills: [{ type: 'SOLID', color: { ...white, a: 0.7 } }], effects })], {}, options);
  const groupNode = (effects) => remote([{ id: '1:1', type: 'GROUP', name: 'G', absoluteBoundingBox: box, effects, children: [rect({ id: '1:2' })] }], {}, { colorProfile: 'srgb' });
  for (const [label, before, after] of [
    ['unknown profile', rectNode([shadow()], {}), rectNode([shadow({ spread: 0 })], {})],
    ['group filter', groupNode([shadow(), blur]), groupNode([shadow({ spread: 0 }), blur])],
  ]) {
    const result = compare(before, after);
    assert.equal(result.diff.summary.indeterminate + result.diff.summary.changed, 0, `${label}: ${result.text}`);
  }
  assertSeen(compare(rectNode([shadow()], {}), rectNode([shadow({ spread: 2 })], {})), 'spread 2, unknown profile');
});
