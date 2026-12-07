import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

import { FigDiffError } from '../src/errors.ts';
import { projectSnapshot } from '../src/inspect/project.ts';
import { renderTokenValue } from '../src/inspect/effect-variables.ts';
import { normalizeRemoteDocument } from '../src/normalize/remote.ts';
import { createInspectInput, availableValue, ABSENT, isWebVariableSyntax, unavailableValue } from '../src/normalize/model.ts';
import { restDocument } from '../src/sources/rest-json.ts';
import { createInspectDiff } from '../src/inspect/diff.ts';

const goldenDirectory = new URL('./fixtures/inspect-golden/', import.meta.url);
const goldenFixtures = readdirSync(goldenDirectory)
  .filter((name) => name.endsWith('.json'))
  .sort()
  .map((name) => [name, JSON.parse(readFileSync(new URL(name, goldenDirectory), 'utf8'))]);

function decodeTriState(encoded) {
  if (encoded.state === 'value') return availableValue(encoded.value);
  if (encoded.state === 'absent') return ABSENT;
  return unavailableValue(encoded.reason);
}

function decodeComponentProperties(encoded) {
  if (encoded === undefined) return ABSENT;
  if (encoded.state !== 'value') return decodeTriState(encoded);
  return availableValue(encoded.value.map((property) => ({
    ...property,
    value: decodeTriState(property.value),
    valueKey: decodeTriState(property.valueKey),
  })));
}

function decodeFixtureNode(record) {
  const input = Object.fromEntries(Object.entries(record.input).map(([field, encoded]) => [field, decodeTriState(encoded)]));
  return {
    id: record.id, parentId: record.parentId, childIndex: 0, type: record.type, name: record.name, breadcrumb: [record.name],
    definitionKey: record.definitionKey === undefined ? ABSENT : decodeTriState(record.definitionKey),
    componentProperties: decodeComponentProperties(record.componentProperties),
    text: record.text === undefined ? ABSENT : decodeTriState(record.text),
    inspectInput: createInspectInput(input),
    projectionEvidence: record.projectionEvidence ?? [],
  };
}

const solid = (r, g, b) => ({ kind: 'solid', visible: true, opacity: 1, blendMode: 'normal', color: { r, g, b, a: 1 }, gradientStops: null, gradientTransform: null, imageRef: null, scaleMode: null });

function node(id, parentId, input = {}, extra = {}) {
  return {
    id, parentId, childIndex: 0, type: 'FRAME', name: id, breadcrumb: [id],
    definitionKey: ABSENT, componentProperties: ABSENT, text: ABSENT,
    inspectInput: createInspectInput(input), projectionEvidence: [], ...extra,
  };
}

function snapshot(nodes) {
  return {
    source: { kind: 'local', path: '/tmp/card.fig' }, identity: { kind: 'none' },
    revision: 'a'.repeat(64), name: 'Card', branchOfFileKey: null, colorProfile: availableValue('srgb'), nodes,
  };
}

function entries(projection, id, cssOnly = false) {
  return [...projection.get(id).properties.values()]
    .filter(property => !cssOnly || !['structure', 'content', 'component-properties'].includes(property.group))
    .map((property) => [
    property.displayName,
    property.value.state === 'value' ? property.value.value : { state: property.value.state, reason: property.value.reason },
  ]);
}

/**
 * Captured declarations as Inspect prints them: a resolved value whose token
 * references all carry proven WEB syntax is wrapped in `var(--name, fallback)`.
 */
function declarations(projection, nodes, id) {
  const node = nodes.find(candidate => candidate.id === id);
  return [...projection.get(id).properties.values()]
    .filter(property => !['structure', 'content', 'component-properties'].includes(property.group))
    .map((property) => {
      if (property.value.state !== 'value') return [property.displayName, { state: property.value.state, reason: property.value.reason }];
      const named = property.variable.state === 'value' && property.variable.value.every(
        reference => reference.webSyntax !== null && isWebVariableSyntax(reference.webSyntax));
      const rendered = named ? renderTokenValue(node, property.key, property.value.value, property.variable.value) : property.value;
      return [property.displayName, rendered.state === 'value' ? rendered.value : { state: rendered.state, reason: rendered.reason }];
    });
}

/** The resolved fallbacks of `var(--name, fallback)` wrappers, nested functions intact. */
function tokenFallbacks(css) {
  let output = css;
  for (;;) {
    const match = /var\(--[A-Za-z_-][A-Za-z0-9_-]*, /u.exec(output);
    if (match === null) return output;
    let depth = 1, index = match.index + match[0].length;
    for (; index < output.length && depth > 0; index++) {
      if (output[index] === '(') depth++;
      else if (output[index] === ')') depth--;
    }
    assert.equal(depth, 0, `unbalanced token wrapper in ${css}`);
    output = output.slice(0, match.index) + output.slice(match.index + match[0].length, index - 1) + output.slice(index);
  }
}

test('golden corpus fixtures are versioned with capture provenance for css and both adapters', () => {
  assert.ok(goldenFixtures.length >= 5, 'the golden corpus keeps its minimum coverage');
  for (const [file, fixture] of goldenFixtures) {
    assert.equal(fixture.fixtureVersion, 2, file);
    assert.ok(['synthetic-reference', 'captured'].includes(fixture.captureStatus), file);
    for (const field of ['editorVersion', 'pluginApiVersion', 'description']) {
      assert.ok(typeof fixture[field] === 'string' && fixture[field].length > 0, `${file} ${field}`);
    }
    for (const surface of ['css', 'localAdapter', 'remoteAdapter']) {
      assert.ok(typeof fixture.provenance?.[surface]?.method === 'string', `${file} records ${surface} provenance`);
    }
    assert.ok(Array.isArray(fixture.nodes) && fixture.nodes.length > 0, file);
    assert.ok(Array.isArray(fixture.expectations) && fixture.expectations.length > 0, file);
    const ids = new Set(fixture.nodes.map((record) => record.id));
    for (const expectation of fixture.expectations) assert.ok(ids.has(expectation.node), `${file} expectation ${expectation.node}`);
    if (fixture.captureStatus === 'captured') {
      assert.equal(fixture.provenance.css.method, 'plugin-getcssasync', file);
      for (const field of ['fileKey', 'capturedAt']) assert.equal(typeof fixture.provenance.css[field], 'string', `${file} ${field}`);
      for (const expectation of fixture.expectations) {
        assert.equal(typeof expectation.capturedNodeId, 'string', `${file} captured expectation names its source node id`);
        for (const [name, value] of expectation.css) assert.equal(typeof value, 'string', `${file} captured ${name} must be an exact getCSSAsync string`);
      }
    } else {
      assert.equal(fixture.provenance.css.method, 'synthetic-reference', file);
    }
  }
});

test('projects every golden fixture from its stored normalized node input', () => {
  for (const [file, fixture] of goldenFixtures) {
    const projection = projectSnapshot({ ...snapshot(fixture.nodes.map(decodeFixtureNode)),
      colorProfile: availableValue(fixture.provenance.css.documentColorProfile === 'DISPLAY_P3' ? 'display-p3' : 'srgb') });
    for (const expectation of fixture.expectations) {
      const label = `${file}#${expectation.node}`;
      const projected = projection.get(expectation.node);
      assert.deepEqual(fixture.captureStatus === 'captured'
        ? declarations(projection, fixture.nodes.map(decodeFixtureNode), expectation.node)
        : entries(projection, expectation.node), expectation.css, label);
      for (const [property, webSyntax] of Object.entries(expectation.variables ?? {})) {
        assert.deepEqual(projected.properties.get(property).variable.value.map((item) => item.webSyntax), webSyntax, `${label} ${property}`);
      }
      for (const [key, displayName, order] of expectation.internalKeys ?? []) {
        const property = [...projected.properties.values()].find((item) => item.key === key);
        assert.equal(property?.displayName, displayName, `${label} ${key}`);
        assert.equal(property?.order, order, `${label} ${key}`);
      }
      for (const name of expectation.absentProperties ?? []) {
        assert.equal(projected.properties.has(name), false, `${label} does not invent ${name}`);
      }
      if (expectation.unsupportedFeatures) {
        assert.deepEqual(projected.unsupported.map((item) => item.feature), expectation.unsupportedFeatures, label);
      }
    }
  }
});

/**
 * Each projected token must be the one the Plugin observed for the same Figma field, and that field must belong to the
 * CSS property. A width token can move to height on the same layer, and paddingTop and paddingLeft can swap.
 */
function bindingPairFailures(projection, observedBindings) {
  // The Plugin boundVariables keys that state the field of a projected token target.
  const pluginKeys = (property, target) => {
    const field = target.replace(/\[.*$/u, '');
    if (field === 'paint') return [property.key.startsWith('border') ? 'strokes' : 'fills'];
    if (['topLeft', 'topRight', 'bottomRight', 'bottomLeft'].includes(field)) return [`${field}Radius`];
    if (field === 'uniform') return ['topLeftRadius', 'topRightRadius', 'bottomRightRadius', 'bottomLeftRadius'];
    const edge = /^weight\.(top|right|bottom|left)$/u.exec(field);
    if (edge) return [`stroke${edge[1][0].toUpperCase()}${edge[1].slice(1)}Weight`];
    if (field === 'weight') return ['strokeTopWeight', 'strokeRightWeight', 'strokeBottomWeight', 'strokeLeftWeight'];
    return [field];
  };
  // The CSS property of each Plugin field: a token on the wrong property fails even with the right id.
  const cssOf = (key) => /Radius$/u.test(key) ? /radius/u : /^stroke/u.test(key) ? /^border/u
    : key.startsWith('padding') ? new RegExp(`^padding(-${key.slice(7).toLowerCase()})?$`, 'u')
    : key === 'itemSpacing' || key === 'counterAxisSpacing' ? /(^|-)gap$/u
    : key === 'fills' ? /^(background|fill|color)$/u
    : new RegExp(`^${key.replace(/[A-Z]/gu, (c) => `-${c.toLowerCase()}`)}$`, 'u');
  const failures = [];
  for (const property of projection.properties.values()) {
    if (property.variable.state !== 'value') continue;
    for (const reference of property.variable.value) {
      const keys = pluginKeys(property, reference.target);
      const ok = keys.every((key) => cssOf(key).test(property.key) &&
        (JSON.stringify(observedBindings?.[key] ?? null).match(/VariableID:[^"]+/gu) ?? []).includes(reference.variableId));
      if (!ok) failures.push(`${property.key} ${reference.target} ${reference.variableId}`);
    }
  }
  return failures;
}

test('the token pair check finds a token moved from width to height', () => {
  const fixture = JSON.parse(readFileSync(new URL('absolute-loader-token-captured.json', goldenDirectory), 'utf8'));
  const { remoteAdapter } = fixture.provenance;
  const body = JSON.parse(readFileSync(new URL(remoteAdapter.snapshotFile, goldenDirectory), 'utf8'));
  const observation = JSON.parse(readFileSync(new URL(fixture.provenance.css.sourceFile, goldenDirectory), 'utf8'))
    .captures.find((capture) => capture.capturedNodeId === '6148:7000');
  const moved = JSON.parse(JSON.stringify(body), (key, value) =>
    value !== null && typeof value === 'object' && value.id === '6148:7000' && value.boundVariables?.size?.x !== undefined
      ? { ...value, boundVariables: { ...value.boundVariables, size: { y: value.boundVariables.size.x } } } : value);
  const project = (json) => projectSnapshot(normalizeRemoteDocument(restDocument(json, remoteAdapter), undefined,
    { colorProfile: remoteAdapter.colorProfile })).get('6148:7000');
  assert.deepEqual(bindingPairFailures(project(body), observation.properties.boundVariables), []);
  assert.notDeepEqual(bindingPairFailures(project(moved), observation.properties.boundVariables), []);
  // a swap of two tokens inside one family (paddingTop <-> paddingLeft) must fail too.
  const padded = JSON.parse(readFileSync(new URL(fixture.provenance.css.sourceFile, goldenDirectory), 'utf8'))
    .captures.find((capture) => capture.capturedNodeId === '4426:2816');
  const projectPadded = (json) => projectSnapshot(normalizeRemoteDocument(restDocument(json, remoteAdapter), undefined,
    { colorProfile: remoteAdapter.colorProfile })).get('4426:2816');
  const swapped = JSON.parse(JSON.stringify(body), (key, value) =>
    value !== null && typeof value === 'object' && value.id === '4426:2816' && value.boundVariables?.paddingTop !== undefined
      ? { ...value, boundVariables: { ...value.boundVariables, paddingTop: value.boundVariables.paddingLeft, paddingLeft: value.boundVariables.paddingTop } }
      : value);
  assert.deepEqual(bindingPairFailures(projectPadded(body), padded.properties.boundVariables), []);
  assert.notDeepEqual(bindingPairFailures(projectPadded(swapped), padded.properties.boundVariables), []);
});

test('real golden CSS replays both original source adapters against the full captured declarations', async () => {
  const captured = goldenFixtures.filter(([, fixture]) => fixture.captureStatus === 'captured');
  assert.ok(captured.length > 0, 'at least one real full-declaration fixture is required');
  for (const [file, fixture] of captured) {
    const sourceFile = fixture.provenance.css.sourceFile;
    if (sourceFile !== undefined) {
      const observation = JSON.parse(readFileSync(new URL(sourceFile, goldenDirectory), 'utf8'));
      for (const expectation of fixture.expectations) {
        const original = observation.captures.find((capture) => capture.capturedNodeId === expectation.capturedNodeId);
        assert.ok(original, `${file} retains its original CSS observation`);
        assert.deepEqual(Object.fromEntries(expectation.css), Object.fromEntries(original.css),
          `${file} preserves every original CSS declaration and value`);
      }
    }
    const { remoteAdapter } = fixture.provenance;
    const body = readFileSync(new URL(remoteAdapter.snapshotFile, goldenDirectory), 'utf8');
    const { fileKey, versionId } = remoteAdapter;
    if (remoteAdapter.colorProfile !== undefined) {
      assert.equal(remoteAdapter.colorProfile, fixture.provenance.css.documentColorProfile === 'DISPLAY_P3' ? 'display-p3' : 'srgb');
      assert.equal(remoteAdapter.colorProfileProvenance.method, 'plugin-document-color-profile');
      assert.equal(remoteAdapter.colorProfileProvenance.fileKey, fileKey);
    }
    const remote = normalizeRemoteDocument(restDocument(JSON.parse(body), { fileKey, versionId }), undefined,
      { colorProfile: remoteAdapter.colorProfile });
    for (const [source, snapshot] of [['remote', remote]]) {
      const projected = projectSnapshot(snapshot);
      for (const expectation of fixture.expectations) {
        const label = `${file} ${source} ${expectation.capturedNodeId}`;
        // A REST file response states no token names (spec-v2 §2.4). Where the
        // fixture declares that limit, the remote adapter must still reproduce
        // every resolved fallback and the Plugin-observed binding identity.
        const unnamed = source === 'remote' && remoteAdapter.tokenNames === 'not-in-source-format';
        assert.deepEqual(declarations(projected, snapshot.nodes, expectation.capturedNodeId),
          unnamed ? expectation.css.map(([name, value]) => [name, tokenFallbacks(value)]) : expectation.css, label);
        if (!unnamed) continue;
        const observation = JSON.parse(readFileSync(new URL(sourceFile, goldenDirectory), 'utf8'))
          .captures.find((capture) => capture.capturedNodeId === expectation.capturedNodeId);
        const bound = [...projected.get(expectation.capturedNodeId).properties.values()]
          .flatMap(property => property.variable.state === 'value' ? property.variable.value : []);
        assert.ok(bound.length > 0 && expectation.css.some(([, value]) => value !== tokenFallbacks(value)), `${label} states a token`);
        for (const reference of bound) assert.equal(reference.webSyntax, null, `${label} invents no token name`);
        assert.deepEqual(bindingPairFailures(projected.get(expectation.capturedNodeId), observation.properties.boundVariables), [], label);
      }
    }
  }
});

test('uses contextual sizing and parent-relative transforms for absolute position', () => {
  const parent = node('parent', null, {
    absoluteBounds: availableValue({ x: 10, y: 20, width: 400, height: 300 }),
    size: availableValue({ x: 400, y: 300 }),
    transform: availableValue({ m00: 0, m01: -1, m02: 10, m10: 1, m11: 0, m12: 20 }),
    layout: availableValue({ mode: 'horizontal', wrap: 'no-wrap', itemSpacing: null, counterAxisSpacing: null, padding: { top: 0, right: 0, bottom: 0, left: 0 }, primaryAxisAlign: 'min', counterAxisAlign: 'min' }),
  });
  const child = node('child', 'parent', {
    absoluteBounds: availableValue({ x: 30, y: 55, width: 10, height: 20 }), size: availableValue({ x: 10, y: 20 }),
    transform: availableValue({ m00: 1, m01: 0, m02: 20, m10: 0, m11: 1, m12: 35 }),
    constraints: availableValue({ horizontal: 'min', vertical: 'min' }),
    sizing: availableValue({ horizontal: 'fixed', vertical: 'fixed', grow: 1, align: 'stretch', positioning: 'absolute' }),
  });
  assert.deepEqual(entries(projectSnapshot(snapshot([parent, child])), 'child'), [
    ['width', '10px'], ['height', '20px'], ['position', 'absolute'], ['left', '20px'], ['top', '35px'],
  ]);

  const nonLayoutParent = node('parent', null, {
    size: availableValue({ x: 400, y: 300 }),
    layout: availableValue({ mode: 'none', wrap: 'no-wrap', itemSpacing: null, counterAxisSpacing: null, padding: { top: 0, right: 0, bottom: 0, left: 0 }, primaryAxisAlign: 'min', counterAxisAlign: 'min' }),
  });
  child.inspectInput = createInspectInput({ ...child.inspectInput, sizing: availableValue({ horizontal: 'fill', vertical: 'fixed', grow: 1, align: 'inherit', positioning: 'auto' }) });
  assert.deepEqual(projectSnapshot(snapshot([nonLayoutParent, child])).get('child').properties.get('width').value, {
    state: 'unavailable', reason: 'unsupported-projection',
  });
});

test('absolute offsets follow resolved geometry rather than resize constraints', () => {
  const parent = node('parent', null, { size: availableValue({ x: 400, y: 300 }) });
  const pinned = node('pinned', 'parent', {
    size: availableValue({ x: 40, y: 30 }),
    transform: availableValue({ m00: 1, m01: 0, m02: 310, m10: 0, m11: 1, m12: 250 }),
    constraints: availableValue({ horizontal: 'max', vertical: 'max' }),
    sizing: availableValue({ horizontal: 'fixed', vertical: 'fixed', grow: null, align: null, positioning: 'absolute' }),
  });
  const centered = node('centered', 'parent', {
    size: availableValue({ x: 40, y: 30 }),
    transform: availableValue({ m00: 1, m01: 0, m02: 180, m10: 0, m11: 1, m12: 135 }),
    constraints: availableValue({ horizontal: 'center', vertical: 'scale' }),
    sizing: availableValue({ horizontal: 'fixed', vertical: 'fixed', grow: null, align: null, positioning: 'absolute' }),
  });
  const projection = projectSnapshot(snapshot([parent, pinned, centered]));
  assert.deepEqual(entries(projection, 'pinned'), [
    ['width', '40px'], ['height', '30px'], ['position', 'absolute'], ['right', '50px'], ['bottom', '20px'],
  ]);
  assert.deepEqual(projection.get('centered').properties.get('left').value, availableValue('180px'));
  assert.deepEqual(projection.get('centered').properties.get('top').value, availableValue('135px'));
  pinned.inspectInput = createInspectInput({ ...pinned.inspectInput, constraints: unavailableValue('not-in-source-format') });
  assert.deepEqual(entries(projectSnapshot(snapshot([parent, pinned])), 'pinned'), entries(projection, 'pinned'));
});

test('fill follows the parent axis and hug omits dimensions without depending on measured size', () => {
  const layout = (mode) => availableValue({ mode, wrap: 'no-wrap', itemSpacing: 8, counterAxisSpacing: null, padding: { top: 8, right: 8, bottom: 8, left: 8 }, primaryAxisAlign: 'min', counterAxisAlign: 'min' });
  for (const mode of ['horizontal', 'vertical']) {
    const parent = node('parent', null, { layout: layout(mode) });
    const child = node('child', 'parent', {
      size: unavailableValue('not-in-source-format'),
      sizing: availableValue({ horizontal: 'fill', vertical: 'fill', grow: 0, align: 'inherit', positioning: 'auto' }),
    });
    let projected = projectSnapshot(snapshot([parent, child])).get('child');
    assert.deepEqual(entries(projectSnapshot(snapshot([parent, child])), 'child'), [['flex', '1 0 0'], ['align-self', 'stretch']]);
    assert.equal(projected.unavailableProperties.has('width'), false);
    assert.equal(projected.unavailableProperties.has('height'), false);

    child.inspectInput = createInspectInput({ ...child.inspectInput, sizing: availableValue({ horizontal: 'hug', vertical: 'hug', grow: null, align: null, positioning: 'auto' }) });
    projected = projectSnapshot(snapshot([parent, child])).get('child');
    assert.equal(projected.properties.size, 0);
    assert.equal(projected.unavailableProperties.has('width'), false);
    assert.equal(projected.unavailableProperties.has('height'), false);
  }
});

test('fill retains uncertainty when parent layout is unavailable or does not support flex', () => {
  const child = node('child', 'parent', {
    size: availableValue({ x: 100, y: 20 }),
    sizing: availableValue({ horizontal: 'fill', vertical: 'hug', grow: 1, align: 'inherit', positioning: 'auto' }),
  });
  const parent = node('parent', null, { layout: unavailableValue('not-in-source-format') });
  const projected = projectSnapshot(snapshot([parent, child])).get('child');
  assert.deepEqual(projected.properties.get('width').value, { state: 'unavailable', reason: 'not-in-source-format' });
  assert.equal(projected.properties.has('flex'), false);
  assert.equal(projected.unavailableProperties.get('flex'), 'not-in-source-format');
});

test('missing REST position geometry preserves uncertainty about either edge only for absolute children', () => {
  const child = node('child', null, {
    sizing: availableValue({ horizontal: 'fixed', vertical: 'fixed', grow: null, align: null, positioning: 'absolute' }),
    size: availableValue({ x: 10, y: 10 }),
    constraints: availableValue({ horizontal: 'max', vertical: 'max' }),
    transform: unavailableValue('not-in-source-format'),
  });
  const projected = projectSnapshot(snapshot([child])).get('child');
  for (const key of ['left', 'top']) assert.deepEqual(projected.properties.get(key).value, { state: 'unavailable', reason: 'not-in-source-format' });
  for (const key of ['right', 'bottom']) {
    assert.equal(projected.properties.has(key), false);
    assert.equal(projected.unavailableProperties.get(key), 'not-in-source-format');
  }
  child.inspectInput = createInspectInput({ ...child.inspectInput, sizing: availableValue({ ...child.inspectInput.sizing.value, positioning: 'auto' }) });
  const auto = projectSnapshot(snapshot([child])).get('child');
  for (const key of ['left', 'right', 'top', 'bottom']) {
    assert.equal(auto.properties.has(key), false);
    assert.equal(auto.unavailableProperties.has(key), false);
  }
});

test('absolute positions omit exact zero, choose signed nearer edges, and retain unsupported transform evidence', () => {
  const parent = node('parent', null, { size: availableValue({ x: 80, y: 80 }) });
  const child = node('child', 'parent', {
    size: availableValue({ x: 94, y: 20 }),
    sizing: availableValue({ horizontal: 'fixed', vertical: 'fixed', grow: 0, align: 'inherit', positioning: 'absolute' }),
    transform: availableValue({ m00: 1, m01: 0, m02: 12, m10: 0, m11: 1, m12: 70 }),
  });
  let projected = projectSnapshot(snapshot([parent, child])).get('child');
  assert.deepEqual(projected.properties.get('right').value, availableValue('-26px'));
  assert.deepEqual(projected.properties.get('bottom').value, availableValue('-10px'));
  assert.equal(projected.properties.has('left'), false);
  assert.equal(projected.properties.has('top'), false);
  child.inspectInput = createInspectInput({ ...child.inspectInput,
    size: availableValue({ x: 20, y: 20 }),
    transform: availableValue({ m00: 1, m01: 0, m02: 60, m10: 0, m11: 1, m12: 0 }),
  });
  projected = projectSnapshot(snapshot([parent, child])).get('child');
  assert.deepEqual(projected.properties.get('right').value, availableValue('0'));
  assert.equal(projected.properties.has('top'), false);
  assert.equal(projected.unavailableProperties.has('top'), false);
  for (const transform of [
    { m00: 0, m01: -1, m02: 20, m10: 1, m11: 0, m12: 20 },
    { m00: 1, m01: 0.5, m02: 20, m10: 0, m11: 1, m12: 20 },
    { m00: -1, m01: 0, m02: 20, m10: 0, m11: 1, m12: 20 },
  ]) {
    child.inspectInput = createInspectInput({ ...child.inspectInput, transform: availableValue(transform) });
    projected = projectSnapshot(snapshot([parent, child])).get('child');
    assert.deepEqual(projected.properties.get('left').value, unavailableValue('unsupported-projection'));
    assert.ok(projected.properties.get('left').comparisonFingerprint);
    assert.equal(projected.unavailableProperties.get('right'), 'unsupported-projection');
  }
});

test('default remote geometry preserves movement evidence without fabricating CSS or ancestor translation noise', () => {
  const remote = (parentX, childX, childY) => normalizeRemoteDocument({
    fileKey: 'PositionFixture', versionId: 'v1', name: 'Fixture', mainFileKey: null, lastModified: null,
    body: { name: 'Fixture', version: 'v1', components: {}, componentSets: {}, styles: {}, document: {
      id: 'doc', name: 'Document', type: 'DOCUMENT', children: [{ id: 'page', name: 'Page', type: 'CANVAS', children: [{
        id: 'parent', name: 'Parent', type: 'FRAME', layoutMode: 'HORIZONTAL',
        absoluteBoundingBox: { x: parentX, y: 100, width: 100, height: 100 }, children: [{
          id: 'child', name: 'Child', type: 'RECTANGLE', layoutPositioning: 'ABSOLUTE',
          absoluteBoundingBox: { x: childX, y: childY, width: 20, height: 20 },
        }],
      }] }],
    } },
  });
  const before = remote(100, 110, 110), moved = remote(100, 120, 110);
  const projected = projectSnapshot(before).get('child');
  assert.deepEqual(projected.properties.get('left').value, unavailableValue('not-in-source-format'));
  const changed = createInspectDiff(before, moved);
  const changes = changed.scopes.flatMap(scope => scope.layers).find(change => change.after?.id === 'child').properties;
  assert.deepEqual(changes.map(property => [property.property, property.kind]), [['left', 'indeterminate']]);
  assert.equal(changed.complete, false);
  assert.equal(createInspectDiff(before, remote(200, 210, 110)).summary.indeterminate, 0);
});

test('does not claim flex declarations for unsupported grid layout', () => {
  const grid = node('grid', null, {
    layout: availableValue({
      mode: 'grid', wrap: 'wrap', itemSpacing: 8, counterAxisSpacing: 12,
      padding: { top: 4, right: 4, bottom: 4, left: 4 },
      primaryAxisAlign: 'center', counterAxisAlign: 'max',
    }),
  }, { projectionEvidence: [{ feature: 'grid-layout', fingerprint: 'sha256:grid' }] });
  const result = projectSnapshot(snapshot([grid])).get('grid');
  assert.equal(result.properties.has('display'), false);
  assert.equal(result.properties.has('justify-content'), false);
  assert.deepEqual(result.unsupported.map((item) => item.feature), ['grid-layout']);
});

test('keeps value, absent and unavailable separate and attaches variable identity to resolved CSS', () => {
  const known = node('known', null, {
    size: availableValue({ x: 20, y: 10 }),
    sizing: availableValue({ horizontal: 'fixed', vertical: 'fixed', grow: null, align: null, positioning: 'auto' }),
    boundVariables: availableValue([{ field: 'size', target: 'width', variableId: 'opaque-id', name: '--surface-width' }]),
  });
  const unknown = node('unknown', null, {
    sizing: availableValue({ horizontal: 'fixed', vertical: 'fixed', grow: null, align: null, positioning: 'auto' }),
    size: unavailableValue('not-in-source-format'),
  });
  const result = projectSnapshot(snapshot([known, unknown]));
  const width = result.get('known').properties.get('width');
  assert.deepEqual(width.value, { state: 'value', value: '20px' });
  assert.deepEqual(width.variable, { state: 'value', value: [{ target: 'width', variableId: 'opaque-id', webSyntax: '--surface-width' }] });
  assert.deepEqual(result.get('unknown').properties.get('width').value, { state: 'unavailable', reason: 'not-in-source-format' });
  assert.equal(result.get('unknown').properties.has('opacity'), false, 'an absent property is not invented');
  const sameResolved = node('same', null, { size: availableValue({ x: 20, y: 10 }), sizing: availableValue({ horizontal: 'fixed', vertical: 'fixed', grow: null, align: null, positioning: 'auto' }), boundVariables: availableValue([{ field: 'size', target: 'width', variableId: 'another-opaque-id', name: null }]) });
  const sameWidth = projectSnapshot(snapshot([sameResolved])).get('same').properties.get('width');
  assert.equal(sameWidth.value.value, '20px', 'unresolved token metadata must not rewrite the resolved CSS value');
  assert.notEqual(sameWidth.variable.value[0].variableId, width.variable.value[0].variableId);
});

test('keeps component source identity/order separate from its display value and never parses a node name', () => {
  const component = node('component', null, {}, {
    name: 'Size=Large, Icon=true',
    componentProperties: availableValue([
      { sourceKey: 'Icon#5:2', displayName: 'Icon', type: 'boolean', order: 1, value: availableValue(true), valueKey: ABSENT },
      { sourceKey: 'Size', displayName: 'Size', type: 'variant', order: 0, value: availableValue('Large'), valueKey: ABSENT },
    ]),
  });
  const properties = [...projectSnapshot(snapshot([component])).get('component').properties.values()];
  assert.deepEqual(properties.map((property) => [property.key, property.displayName, property.order, property.value]), [
    ['Size', 'Size', 0, { state: 'value', value: 'Large' }],
    ['Icon#5:2', 'Icon', 1, { state: 'value', value: 'true' }],
  ]);
});

test('turns unsupported evidence into typed projection records and never uses a raw fingerprint as a property', () => {
  const unsupported = node('unsupported', null, {}, {
    projectionEvidence: [{ feature: 'grid-layout', fingerprint: 'sha256:' + '1'.repeat(64) }],
  });
  const result = projectSnapshot(snapshot([unsupported])).get('unsupported');
  assert.deepEqual(result.unsupported, [{ feature: 'grid-layout', fingerprint: 'sha256:' + '1'.repeat(64) }]);
  assert.equal(result.properties.has('grid-layout'), false);
});

test('does not invent a directionless linear gradient for unsupported kind and geometry', () => {
  const gradient = node('gradient', null, {
    fills: availableValue([{
      kind: 'gradient-radial', visible: true, opacity: 1, blendMode: 'normal', color: null,
      gradientStops: [{ position: 0, color: { r: 1, g: 0, b: 0, a: 1 } }],
      gradientTransform: { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 },
      imageRef: null, scaleMode: null,
    }]),
  }, { projectionEvidence: [{ feature: 'gradient-paint', fingerprint: 'sha256:gradient' }] });
  const result = projectSnapshot(snapshot([gradient])).get('gradient');
  assert.deepEqual(result.properties.get('background').value, { state: 'unavailable', reason: 'unsupported-projection' });
  assert.equal(JSON.stringify([...result.properties.values()]).includes('linear-gradient'), false);
});

test('keeps variable bindings scoped by normalized field and projects shorthand constituents', () => {
  const bound = node('bound', null, {
    layout: availableValue({
      mode: 'horizontal', wrap: 'no-wrap', itemSpacing: null, counterAxisSpacing: null,
      padding: { top: 4, right: 8, bottom: 12, left: 16 },
      primaryAxisAlign: 'min', counterAxisAlign: 'min',
    }),
    fills: availableValue([solid(1, 0, 0)]),
    strokes: availableValue({ paints: [solid(0, 0, 0)], weight: 1, individualWeights: null, align: 'inside', dashPattern: null }),
    typography: availableValue({
      fontFamily: 'Inter', fontStyle: 'Regular', fontSize: 16, fontWeight: 400,
      lineHeight: { unit: 'auto', value: null }, letterSpacing: { unit: 'pixels', value: 0 },
      textCase: 'original', textDecoration: 'none', alignHorizontal: 'left',
      alignVertical: 'top', autoResize: 'none', mixed: false,
    }),
    boundVariables: availableValue([
      { field: 'fills', target: 'paint[0]', variableId: 'fill-token', name: '--fill' },
      { field: 'strokes', target: 'paint[0]', variableId: 'stroke-token', name: '--stroke' },
      { field: 'typography', target: 'fontSize[0]', variableId: 'font-token', name: '--font-size' },
      { field: 'layout', target: 'paddingRight', variableId: 'padding-token', name: '--space-right' },
    ]),
  }, { type: 'TEXT' });
  const properties = projectSnapshot(snapshot([bound])).get('bound').properties;
  assert.deepEqual(properties.get('color').variable.value.map((item) => item.variableId), ['fill-token']);
  assert.deepEqual(properties.get('border').variable.value.map((item) => item.variableId), ['stroke-token']);
  assert.deepEqual(properties.get('font-size').variable.value.map((item) => item.variableId), ['font-token']);
  assert.deepEqual(properties.get('color').variable.value.map((item) => item.target), ['paint[0]']);
  assert.equal(properties.has('padding'), false);
  assert.deepEqual(properties.get('padding-right').variable.value.map((item) => item.variableId), ['padding-token']);
});

test('retains bindings on default opacity and zero padding values', () => {
  const defaults = node('defaults', null, {
    layout: availableValue({
      mode: 'horizontal', wrap: 'no-wrap', itemSpacing: null, counterAxisSpacing: null,
      padding: { top: 0, right: 0, bottom: 0, left: 0 },
      primaryAxisAlign: 'min', counterAxisAlign: 'min',
    }),
    opacity: availableValue(1),
    boundVariables: availableValue([
      { field: 'layout', target: 'paddingRight', variableId: 'zero-padding', name: '--zero-padding' },
      { field: 'opacity', target: 'opacity', variableId: 'full-opacity', name: '--full-opacity' },
    ]),
  });
  const properties = projectSnapshot(snapshot([defaults])).get('defaults').properties;
  assert.equal(properties.get('padding-right').value.value, '0px');
  assert.equal(properties.get('opacity').value.value, '1');
  assert.deepEqual(properties.get('padding-right').variable.value.map((item) => item.variableId), ['zero-padding']);
  assert.deepEqual(properties.get('opacity').variable.value.map((item) => item.variableId), ['full-opacity']);
});

test('retains bindings on default visibility, zero letter-spacing, and zero border weight', () => {
  const defaults = node('bound-defaults', null, {
    visible: availableValue(true),
    strokes: availableValue({ paints: [solid(0, 0, 0)], weight: 0, individualWeights: null, align: 'inside', dashPattern: null }),
    typography: availableValue({
      fontFamily: 'Inter', fontStyle: 'Regular', fontSize: 16, fontWeight: 400,
      lineHeight: { unit: 'auto', value: null }, letterSpacing: { unit: 'pixels', value: 0 },
      textCase: 'original', textDecoration: 'none', alignHorizontal: 'left',
      alignVertical: 'top', autoResize: 'none', mixed: false,
    }),
    boundVariables: availableValue([
      { field: 'visible', target: 'visible', variableId: 'visible-token', name: '--visible' },
      { field: 'strokes', target: 'weight', variableId: 'weight-token', name: '--weight' },
      { field: 'typography', target: 'letterSpacing', variableId: 'tracking-token', name: '--tracking' },
    ]),
  }, { type: 'TEXT' });
  const properties = projectSnapshot(snapshot([defaults])).get('bound-defaults').properties;
  assert.equal(properties.get('visible').value.value, 'true');
  assert.equal(properties.get('visible').group, 'structure');
  assert.deepEqual(properties.get('visible').variable.value.map((item) => item.variableId), ['visible-token']);
  assert.equal(properties.get('border').value.value, '0px solid #000000');
  assert.deepEqual(properties.get('border').variable.value.map((item) => item.variableId), ['weight-token']);
  assert.equal(properties.get('letter-spacing').value.value, '0px');
  assert.deepEqual(properties.get('letter-spacing').variable.value.map((item) => item.variableId), ['tracking-token']);
  const percent = { ...defaults, inspectInput: { ...defaults.inspectInput, boundVariables: ABSENT,
    typography: availableValue({ ...defaults.inspectInput.typography.value, letterSpacing: { unit: 'percent', value: 0 } }),
  } };
  assert.equal(projectSnapshot(snapshot([percent])).get('bound-defaults').properties.has('letter-spacing'), false);

  const unbound = node('plain-defaults', null, {
    visible: availableValue(true),
    strokes: availableValue({ paints: [solid(0, 0, 0)], weight: 0, individualWeights: null, align: 'inside', dashPattern: null }),
  });
  const plain = projectSnapshot(snapshot([unbound])).get('plain-defaults').properties;
  assert.equal(plain.has('visible'), false);
  assert.equal(plain.has('border'), false);
});

test('clamps out-of-range color channels identically in hex and rgba renderings', () => {
  const overdriven = node('overdriven', null, {
    fills: availableValue([{
      kind: 'solid', visible: true, opacity: 1, blendMode: 'normal',
      color: { r: 1.2, g: -0.1, b: 0.5, a: 1 }, gradientStops: null, gradientTransform: null, imageRef: null, scaleMode: null,
    }]),
    strokes: availableValue({
      paints: [{
        kind: 'solid', visible: true, opacity: 0.5, blendMode: 'normal',
        color: { r: 1.2, g: -0.1, b: 0.5, a: 1 }, gradientStops: null, gradientTransform: null, imageRef: null, scaleMode: null,
      }],
      weight: 1, individualWeights: null, align: 'inside', dashPattern: null,
    }),
  });
  const properties = projectSnapshot(snapshot([overdriven])).get('overdriven').properties;
  assert.equal(properties.get('background').value.value, '#ff0080');
  assert.equal(properties.get('border').value.value, '1px solid rgba(255, 0, 128, 0.5)');
});

test('projects individual stroke weights and keeps unsupported stroke alignment visible', () => {
  const perEdge = node('edges', null, {
    strokes: availableValue({
      paints: [solid(0, 0, 0)], weight: null,
      individualWeights: { top: 1, right: 2, bottom: 3, left: 4 },
      align: 'inside', dashPattern: null,
    }),
  });
  const edgeProperties = projectSnapshot(snapshot([perEdge])).get('edges').properties;
  assert.deepEqual(
    ['border-top', 'border-right', 'border-bottom', 'border-left'].map((key) => edgeProperties.get(key).value.value),
    ['1px solid #000000', '2px solid #000000', '3px solid #000000', '4px solid #000000'],
  );

  const outside = node('outside', null, {
    strokes: availableValue({ paints: [solid(0, 0, 0)], weight: 2, individualWeights: null, align: 'outside', dashPattern: null }),
  });
  assert.deepEqual(projectSnapshot(snapshot([outside])).get('outside').properties.get('border').value, {
    state: 'unavailable', reason: 'unsupported-projection',
  });
});

test('canonicalizes equal stroke edges while preserving distinct bindings and zero edges', () => {
  const stroke = { paints: [solid(0, 0, 0)], weight: 2,
    individualWeights: { top: 1, right: 1, bottom: 1, left: 1 }, align: 'inside', dashPattern: null };
  const binding = (target, variableId = 'same') => ({ field: 'strokes', target, variableId, name: null });
  const edges = ['top', 'right', 'bottom', 'left'];
  const project = (strokes, bindings = []) => projectSnapshot(snapshot([node('border', null, {
    strokes: availableValue(strokes), boundVariables: bindings.length ? availableValue(bindings) : ABSENT,
  })])).get('border').properties;
  const plain = project(stroke);
  assert.deepEqual([...plain.keys()], ['border']);
  assert.equal(plain.get('border').value.value, '1px solid #000000');

  const uniformBindings = edges.map(edge => binding(`weight.${edge}`));
  const same = project(stroke, uniformBindings);
  assert.deepEqual([...same.keys()], ['border']);
  assert.deepEqual(same.get('border').variable.value, [{ target: 'weight', variableId: 'same', webSyntax: null }]);
  const remoteUniform = project({ ...stroke, weight: 1, individualWeights: null }, [binding('weight')]);
  assert.deepEqual(same.get('border'), remoteUniform.get('border'));

  // REST can omit equal individual widths while retaining per-edge aliases.
  const different = project({ ...stroke, weight: 1, individualWeights: null }, [
    ...uniformBindings.slice(0, 3), binding('weight.left', 'changed'),
  ]);
  assert.deepEqual([...different.keys()], edges.map(edge => `border-${edge}`));
  assert.equal(different.get('border-left').variable.value[0].variableId, 'changed');
  assert.equal(different.get('border-top').variable.value[0].variableId, 'same');

  const dashed = project({ ...stroke, individualWeights: { top: 0, right: 1, bottom: 1, left: 0 }, dashPattern: [10, 5] });
  assert.deepEqual([...dashed.keys()], ['border-right', 'border-bottom']);
});

test('keeps image configuration and blur kinds semantically distinct', () => {
  const configuredImage = node('image-fit', null, {
    fills: availableValue([{
      kind: 'image', visible: true, opacity: 0.5, blendMode: 'multiply', color: null,
      gradientStops: null, gradientTransform: null, imageRef: 'sha256:image', scaleMode: 'fit',
    }]),
    effects: availableValue([
      { kind: 'layer-blur', visible: true, radius: 4, spread: null, offset: null, color: null, blendMode: null },
      { kind: 'background-blur', visible: true, radius: 8, spread: null, offset: null, color: null, blendMode: null },
    ]),
  });
  const properties = projectSnapshot(snapshot([configuredImage])).get('image-fit').properties;
  assert.deepEqual(properties.get('background').value, { state: 'unavailable', reason: 'unsupported-projection' });
  assert.equal(properties.get('filter').value.value, 'blur(2px)');
  assert.equal(properties.get('backdrop-filter').value.value, 'blur(4px)');
});

test('recorded effect CSS preserves shadow zeros, group filter syntax, and exact half-radius blurs', () => {
  for (const file of ['candidates', 'supplement', 'layer-blur']) {
    const capture = JSON.parse(readFileSync(new URL(`fixtures/inspect-captures/design-kit-20261009-${file}.json`, import.meta.url), 'utf8'));
    for (const record of capture.captures) {
      const expected = record.css.filter(([property]) => ['box-shadow', 'filter', 'backdrop-filter'].includes(property));
      if (expected.length === 0) continue;
      const effects = record.properties.effects.map(effect => ({
        kind: effect.type.toLowerCase().replaceAll('_', '-'), visible: effect.visible, radius: effect.radius ?? null,
        spread: effect.spread ?? null, offset: effect.offset ?? null, color: effect.color ?? null,
        blendMode: effect.blendMode?.toLowerCase().replaceAll('_', '-') ?? null,
      }));
      const normalized = node(record.capturedNodeId, null, { effects: availableValue(effects) }, { type: record.type });
      const projected = projectSnapshot({ ...snapshot([normalized]), colorProfile: availableValue('display-p3') }).get(normalized.id);
      assert.deepEqual([...projected.properties.values()].map(property => [property.key, property.value.value]), expected,
        `${file} ${record.capturedNodeId} effect declarations`);
    }
  }
});

test('unrepresentable group shadows stay unavailable without leaking a partial filter', () => {
  const shadow = { kind: 'drop-shadow', visible: true, radius: 2, spread: 0,
    offset: { x: 0, y: 1 }, color: { r: 0, g: 0, b: 0, a: 0.4 }, blendMode: 'normal' };
  for (const change of [{ kind: 'inner-shadow' }, { spread: 1 }, { spread: -1 }, { blendMode: 'multiply' }, { color: null }, { offset: null }, { radius: null }]) {
    const group = node('group', null, { effects: availableValue([
      { ...shadow, ...change },
      { kind: 'layer-blur', visible: true, radius: 8, spread: null, offset: null, color: null, blendMode: null },
    ]) }, { type: 'GROUP' });
    const properties = projectSnapshot(snapshot([group])).get('group').properties;
    assert.deepEqual(properties.get('filter').value, { state: 'unavailable', reason: 'unsupported-projection' });
    assert.match(properties.get('filter').comparisonFingerprint, /^sha256:/u);
    assert.equal(properties.has('box-shadow'), false);
  }
  const group = node('group', null, { effects: availableValue([shadow]) }, { type: 'GROUP' });
  const projected = projectSnapshot({ ...snapshot([group]), colorProfile: unavailableValue('unknown-color-profile') }).get('group');
  assert.deepEqual(projected.properties.get('filter').value, { state: 'unavailable', reason: 'unknown-color-profile' });
  assert.equal(projected.properties.has('box-shadow'), false);
});

test('font families use captured multiword quoting and escape CSS strings safely', () => {
  const cases = [
    ['Inter', 'Inter'], ['Roboto', 'Roboto'], ['SF Pro Text', '"SF Pro Text"'],
    ['serif', '"serif"'], ['A" B\\C\nD', '"A\\" B\\\\C\\a D"'],
  ];
  for (const [fontFamily, expected] of cases) {
    const text = node('text', null, { typography: availableValue({
      fontFamily, fontStyle: 'Regular', fontSize: 16, fontWeight: 400,
      lineHeight: { unit: 'auto', value: null }, letterSpacing: { unit: 'pixels', value: 0 },
      textCase: 'original', textDecoration: 'none', alignHorizontal: 'left',
      alignVertical: 'top', autoResize: 'none', mixed: false,
    }) }, { type: 'TEXT' });
    assert.equal(projectSnapshot(snapshot([text])).get('text').properties.get('font-family').value.value, expected);
  }
});

test('keeps unsupported paint stacks, dash patterns, smoothing, and shadow blends indeterminate', () => {
  const complex = node('complex', null, {
    fills: availableValue([solid(1, 0, 0), solid(0, 0, 1)]),
    strokes: availableValue({
      paints: [solid(0, 0, 0)], weight: 2, individualWeights: null,
      align: 'inside', dashPattern: [1, 2, 3, 4],
    }),
    cornerRadii: availableValue({
      topLeft: 8, topRight: 8, bottomRight: 8, bottomLeft: 8, smoothing: 0.6,
    }),
    effects: availableValue([{
      kind: 'drop-shadow', visible: true, radius: 4, spread: 0,
      offset: { x: 0, y: 2 }, color: { r: 0, g: 0, b: 0, a: 1 }, blendMode: 'multiply',
    }]),
  });
  const properties = projectSnapshot(snapshot([complex])).get('complex').properties;
  for (const key of ['background', 'border', 'border-radius', 'box-shadow']) {
    assert.deepEqual(properties.get(key).value, {
      state: 'unavailable', reason: 'unsupported-projection',
    }, key);
    assert.match(properties.get(key).comparisonFingerprint, /^sha256:/u, key);
  }
});

test('maps normalized layout and typography vocabulary to valid CSS', () => {
  const parent = node('parent', null, { layout: availableValue({ mode: 'horizontal', wrap: 'no-wrap', itemSpacing: null, counterAxisSpacing: null, padding: { top: 0, right: 0, bottom: 0, left: 0 }, primaryAxisAlign: 'min', counterAxisAlign: 'min' }) });
  const styled = node('styled', 'parent', {
    layout: availableValue({
      mode: 'horizontal', wrap: 'no-wrap', itemSpacing: null, counterAxisSpacing: null,
      padding: { top: 0, right: 0, bottom: 0, left: 0 },
      primaryAxisAlign: 'max', counterAxisAlign: 'max',
    }),
    sizing: availableValue({ horizontal: 'fixed', vertical: 'fixed', grow: null, align: 'max', positioning: 'auto' }),
    size: availableValue({ x: 10, y: 10 }),
    typography: availableValue({
      fontFamily: 'Inter', fontStyle: 'Semi Bold', fontSize: 16, fontWeight: 600,
      lineHeight: { unit: 'auto', value: null }, letterSpacing: { unit: 'pixels', value: 0 },
      textCase: 'small-caps-forced', textDecoration: 'strikethrough', alignHorizontal: 'justified',
      alignVertical: 'top', autoResize: 'none', mixed: false,
    }),
  }, { type: 'TEXT' });
  const properties = projectSnapshot(snapshot([parent, styled])).get('styled').properties;
  assert.equal(properties.get('justify-content').value.value, 'flex-end');
  assert.equal(properties.get('align-items').value.value, 'flex-end');
  assert.equal(properties.get('align-self').value.value, 'flex-end');
  assert.deepEqual(properties.get('font-style').value, { state: 'value', value: 'normal' });
  assert.equal(properties.get('font-variant-caps').value.value, 'all-small-caps');
  assert.equal(properties.get('text-decoration').value.value, 'line-through');
  assert.equal(properties.get('text-align').value.value, 'justify');
  const unknownStyle = { ...styled, inspectInput: { ...styled.inspectInput,
    typography: availableValue({ ...styled.inspectInput.typography.value, fontStyle: 'Custom Display' }),
  } };
  assert.deepEqual(projectSnapshot(snapshot([parent, unknownStyle])).get('styled').properties.get('font-style').value,
    { state: 'unavailable', reason: 'unsupported-projection' });
});

test('both normalized adapters feed the same projector and projection invariants are explicit', () => {
  const remote = normalizeRemoteDocument({
    fileKey: 'AbC123fileKey', branchOfFileKey: null, versionId: '1', name: 'Card', schemaVersion: 0, lastModified: '2026-08-14T00:00:00Z', editorType: 'figma', requestShape: 'v1/files/:key', sha256: 'a'.repeat(64),
    body: { name: 'Card', version: '1', components: {}, componentSets: {}, styles: {}, document: { id: '0:0', name: 'Document', type: 'DOCUMENT', children: [{ id: '0:1', name: 'Page', type: 'CANVAS', children: [{ id: '1:1', name: 'Card', type: 'FRAME', absoluteBoundingBox: { x: 0, y: 0, width: 10, height: 10 }, layoutSizingHorizontal: 'FIXED', layoutSizingVertical: 'FIXED' }] }] } },
  });
  assert.doesNotThrow(() => projectSnapshot(remote));
  assert.throws(() => projectSnapshot(snapshot([node('orphan', 'missing')])), (error) => error instanceof FigDiffError && error.code === 'E_PROJECT');
});
