import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { projectSnapshot } from '../src/inspect/project.ts';
import { normalizeRemoteDocument } from '../src/normalize/remote.ts';
import { restDocument } from '../src/sources/rest-json.ts';
import { parseRemoteSource } from '../src/sources/ref.ts';

const root = new URL('./fixtures/inspect-captures/', import.meta.url);
const capture = JSON.parse(readFileSync(new URL('tab-20261005.json', root), 'utf8'));
const body = readFileSync(new URL(capture.provenance.rest.snapshotFile, root), 'utf8');

test('a real desktop CSS capture pairs with a pinned REST snapshot of the same node', async () => {
  const { fileKey, versionId, lastModified } = capture.provenance.rest;
  assert.equal(capture.provenance.bridgeVerification.fileKey, fileKey);
  assert.equal(capture.provenance.bridgeVerification.capturedNodeId, capture.captures[0].capturedNodeId);
  assert.ok(Date.parse(capture.provenance.bridgeVerification.verifiedAt) >= Date.parse(capture.provenance.css.capturedAt));
  assert.equal(capture.provenance.bridgeVerification.cssAndVariablesMatchedCapture, true);
  const source = parseRemoteSource(`https://www.figma.com/design/${fileKey}/Captured?version-id=${versionId}`);
  const response = restDocument(JSON.parse(body), { fileKey, versionId });
  assert.equal(response.lastModified, lastModified);
  assert.ok(Date.parse(capture.provenance.css.capturedAt) >= Date.parse(lastModified));
  const snapshot = normalizeRemoteDocument(response, source);
  const recorded = capture.captures[0];
  const node = snapshot.nodes.find((item) => item.id === recorded.capturedNodeId);
  assert.equal(node?.type, recorded.type);
  assert.equal(node?.name, recorded.name);
  assert.equal(recorded.css.length, 9);
  assert.equal(recorded.variables.length, 6);
  const cssValues = recorded.css.map(([, value]) => value).join(' ');
  assert.equal(recorded.variables.filter((variable) => cssValues.includes(`--${variable.name}`)).length, 5);

  const projected = projectSnapshot(snapshot).get(recorded.capturedNodeId);
  const exact = recorded.css.filter(([name, value]) => projected.properties.get(name)?.value.value === value);
  const pending = recorded.css.filter(([name, value]) => projected.properties.get(name)?.value.value !== value);
  // Keep the real observation immutable. The pending list is a measured
  // acceptance gap; changes to the projector must deliberately update it.
  assert.deepEqual(exact.map(([name]) => name), ['display', 'justify-content', 'align-items', 'flex']);
  assert.equal(projected.properties.has('width'), false);
  assert.equal(projected.properties.has('flex-grow'), false);
  assert.deepEqual(pending.map(([name]) => name), [
    'height', 'padding', 'gap', 'border-radius', 'background',
  ]);
});

test('the design fixture contains sample annotation text', () => {
  const { document } = JSON.parse(readFileSync(new URL('design-kit-20261008-remote.json', root), 'utf8'));
  const labels = (node) => [
    ...(node.annotations ?? []).map(({ label }) => label),
    ...(node.children ?? []).flatMap(labels),
  ];
  assert.deepEqual(labels(document), [
    'Example annotation about a badge\nExample second line',
    'Example annotation about a placeholder',
    'Example annotation about layout',
  ]);
});

test('remote layout projection reproduces real hug, fixed and fill CSS on both parent axes', async () => {
  const corpus = JSON.parse(readFileSync(new URL('design-kit-20261008.json', root), 'utf8'));
  const body = readFileSync(new URL(corpus.provenance.rest.snapshotFile, root), 'utf8');
  const { fileKey, versionId } = corpus.provenance.rest;
  const response = restDocument(JSON.parse(body), { fileKey, versionId });
  const projected = projectSnapshot(normalizeRemoteDocument(response));
  const fields = new Set(['display', 'width', 'height', 'flex', 'flex-grow', 'flex-direction', 'align-self']);
  const ids = [
    '6148:13468', '6148:13470', '6148:13471', '6148:13472',
    '6148:13909', '6148:13910', '6148:13911', '6148:13927',
    '6148:13928', '6148:13929', '2178:913', '2178:914',
    '8340:14528', 'I8340:14300;8285:6795',
  ];
  for (const id of ids) {
    const recorded = corpus.captures.find((entry) => entry.capturedNodeId === id);
    assert.ok(recorded, id);
    const expected = Object.fromEntries(recorded.css.filter(([name]) => fields.has(name)));
    const actual = Object.fromEntries([...projected.get(id).properties.values()]
      .filter((property) => fields.has(property.key))
      .map((property) => [property.key, property.value.value]));
    assert.deepEqual(actual, expected, id);
  }
});

test('captured absolute positions use resolved geometry and record the remaining tiny-offset precision gap', async () => {
  const corpus = JSON.parse(readFileSync(new URL('design-kit-20261008.json', root), 'utf8'));
  const body = readFileSync(new URL(corpus.provenance.rest.snapshotFile, root), 'utf8');
  const remote = projectSnapshot(normalizeRemoteDocument(restDocument(JSON.parse(body), { fileKey: corpus.provenance.rest.fileKey })));
  const keys = new Set(['position', 'left', 'top', 'right', 'bottom']);
  const precisionGaps = new Map([
    ['4141:11810', '-2.842171e-14px'],
    ['I10478:1104;5424:24737', '-5.684342e-14px'],
  ]);
  let checked = 0;
  for (const recorded of corpus.captures.filter(recorded => recorded.css.some(([key]) => key === 'position'))) {
    const id = recorded.capturedNodeId;
    const expected = Object.fromEntries(recorded.css.filter(([key]) => keys.has(key)));
    const actual = Object.fromEntries([...remote.get(id).properties.values()]
      .filter(property => keys.has(property.key)).map(property => [property.key, property.value.value]));
    if (precisionGaps.has(id)) {
      // getCSSAsync rounds these nonzero arithmetic residuals to "0". The
      // rounding also makes the edges tie and select top. The broader boundary
      // is not captured, so do not invent one here.
      assert.equal(expected.top, '0');
      assert.equal(actual.bottom, precisionGaps.get(id));
      assert.deepEqual(actual, { position: 'absolute', bottom: precisionGaps.get(id) }, id);
    } else assert.deepEqual(actual, expected, id);
    checked += 1;
  }
  assert.equal(checked, 11);
});

test('real CSS captures verify concise radii, font styles, and opacity decimals', async () => {
  const corpus = JSON.parse(readFileSync(new URL('design-kit-20261008.json', root), 'utf8'));
  const body = readFileSync(new URL(corpus.provenance.rest.snapshotFile, root), 'utf8');
  const projected = projectSnapshot(normalizeRemoteDocument(restDocument(JSON.parse(body), { fileKey: corpus.provenance.rest.fileKey })));
  let checked = 0;
  for (const capture of corpus.captures) {
    // Ellipse CSS derives a radius from its geometry, outside cornerRadii.
    if (capture.type === 'ELLIPSE') continue;
    for (const [property, expected] of capture.css) {
      if (!['border-radius', 'font-style', 'opacity'].includes(property) || expected.includes('var(')) continue;
      assert.equal(projected.get(capture.capturedNodeId)?.properties.get(property)?.value.value, expected, `${capture.capturedNodeId} ${property}`);
      checked += 1;
    }
  }
  assert.equal(checked, 8);
});

test('captured brackets retain only the painted independent stroke edges in both adapters', async () => {
  const corpus = JSON.parse(readFileSync(new URL('design-kit-20261008.json', root), 'utf8'));
  const body = readFileSync(new URL(corpus.provenance.rest.snapshotFile, root), 'utf8');
  const remote = projectSnapshot(normalizeRemoteDocument(restDocument(JSON.parse(body), { fileKey: corpus.provenance.rest.fileKey })));
  const edge = name => /^border(?:-(top|right|bottom|left))?$/u.test(name);
  for (const id of ['6148:13911', '6148:13929', '6148:13472', '6148:6995', '6148:11770', '6148:7384']) {
    const expected = corpus.captures.find(capture => capture.capturedNodeId === id).css.map(([name]) => name).filter(edge).sort();
    for (const projected of [remote]) {
      const actual = [...projected.get(id).properties.keys()].filter(edge).sort();
      assert.deepEqual(actual, expected, id);
    }
  }
});

test('real text captures preserve font weights, Auto and percentage line heights in both adapters', async () => {
  const corpus = JSON.parse(readFileSync(new URL('typography-20261008.json', root), 'utf8'));
  const body = readFileSync(new URL(corpus.provenance.rest.snapshotFile, root), 'utf8');
  const { fileKey, versionId } = corpus.provenance.rest;
  const remote = projectSnapshot(normalizeRemoteDocument(restDocument(JSON.parse(body), { fileKey, versionId })));
  const fields = new Set(['font-family', 'font-size', 'font-style', 'font-weight', 'line-height', 'letter-spacing']);
  for (const recorded of corpus.captures) {
    // The comment is Figma's informational pixel equivalent, not a CSS value.
    const expected = Object.fromEntries(Object.entries(recorded.css)
      .filter(([property]) => fields.has(property))
      .map(([property, value]) => [property, value.replace(/\s*\/\*[^]*?\*\//gu, '')]));
    for (const [source, projected] of [['remote', remote]]) {
      const actual = Object.fromEntries([...projected.get(recorded.id).properties]
        .filter(([property]) => fields.has(property))
        .map(([property, entry]) => [property, entry.value.value]));
      assert.deepEqual(actual, expected, `${source} ${recorded.id}`);
    }
  }
});

test('the sanitized spacing heading keeps its captured fill on the separators', () => {
  const { document } = JSON.parse(readFileSync(new URL('spacing-20261008-remote.json', root), 'utf8'));
  const descend = (node) => [node, ...(node.children ?? []).flatMap(descend)];
  const heading = descend(document).find((node) => node.id === '1:120');
  assert.ok(heading);
  const overridden = heading.characterStyleOverrides
    .map((style, index) => style ? heading.characters[index] : '')
    .join('');
  assert.equal(overridden, '::');
});

for (const name of ['structure', 'spacing']) {
  test(`captured ${name} CSS verifies supported declarations and records unavailable cases`, async () => {
    const corpus = JSON.parse(readFileSync(new URL(`${name}-20261008.json`, root), 'utf8'));
    const body = readFileSync(new URL(corpus.provenance.rest.snapshotFile, root), 'utf8');
    const { fileKey, versionId } = corpus.provenance.rest;
    const remote = projectSnapshot(normalizeRemoteDocument(restDocument(JSON.parse(body), { fileKey, versionId })));
    for (const recorded of corpus.captures) {
      for (const [source, projected] of [['remote', remote]]) {
        if (corpus.provenance.rest.unrepresentedNodeIds?.includes(recorded.id)) {
          assert.equal(projected.has(recorded.id), false, `${source} omits the internal library canvas`);
          continue;
        }
        if (name === 'structure') {
          const actual = Object.fromEntries([...projected.get(recorded.id).properties]
            .map(([key, entry]) => [key, entry.value.value]));
          assert.deepEqual(actual, recorded.css, `${source} ${recorded.id}`);
        } else if (recorded.id === '1:120') {
          // Only fills vary by text run; all captured typography stays uniform.
          for (const key of ['font-family', 'font-size', 'font-style', 'font-weight', 'line-height', 'letter-spacing', 'text-transform']) {
            assert.equal(projected.get(recorded.id).properties.get(key)?.value.value,
              recorded.css[key], `${source} ${recorded.id} ${key}`);
          }
          assert.equal(projected.get(recorded.id).properties.has('color'), false);
          assert.equal(projected.get(recorded.id).unavailableProperties.get('color'), 'unsupported-projection');
        } else {
          assert.equal(projected.get(recorded.id).properties.get('letter-spacing').value.value,
            recorded.css['letter-spacing'], `${source} ${recorded.id}`);
        }
      }
    }
  });
}
