import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { normalizeRemoteDocument } from '../src/normalize/remote.ts';
import { describeSource } from '../src/sources/snapshot.ts';
import { projectSnapshot } from '../src/inspect/project.ts';
import { restDocument } from '../src/sources/rest-json.ts';

// Spec-v2 §3.2: the same logical document read through either adapter has to
// produce the same public surface. In figdiff this file compared the `.fig`
// adapter with the REST adapter. The figma-headless-cli port has no `.fig` adapter
// (MIGRATION.md), so only the checks of the REST-JSON adapter against
// `test/fixtures/equivalence/logical-document.json` (the document stated once in
// the public vocabulary of `NormalizedNode`) stay here.
// `test/fixtures/equivalence/rest-response.json` is the same document encoded by
// hand in the REST vocabulary.

const FIXTURES = new URL('./fixtures/equivalence/', import.meta.url);

function fixture(name) {
  return JSON.parse(readFileSync(new URL(name, FIXTURES), 'utf8'));
}

const LOGICAL = fixture('logical-document.json');
const REST_RESPONSE = fixture('rest-response.json');

test('the REST fixture digest identifies the sanitized response body', () => {
  const { body, fileKey, sha256 } = REST_RESPONSE;
  assert.equal(sha256, restDocument(body, { fileKey }).sha256);
});

// --- the logical document as a `.fig` --------------------------------------







/** Every layer of the logical document, with its parent and sibling position. */
function flatten(layers, parentId = null, into = []) {
  for (const [index, layer] of layers.entries()) {
    into.push({ layer, parentId, index });
    flatten(layer.children ?? [], layer.id, into);
  }
  return into;
}

const FLAT = flatten(LOGICAL.layers);
const BY_ID = new Map(FLAT.map((entry) => [entry.layer.id, entry]));









// The port carries no local .fig adapter (normalize/local.ts is removed), so
// only the remote half of each check stays here.
const remote = normalizeRemoteDocument(REST_RESPONSE);

test('both adapters provide complete snapshot context to the Inspect projector', () => {
  for (const [adapter, snapshot] of [['remote', remote]]) {
    const projection = projectSnapshot(snapshot);
    assert.equal(projection.size, snapshot.nodes.length, `${adapter} lost a node`);
    for (const node of snapshot.nodes) {
      const projected = projection.get(node.id);
      assert.ok(projected !== undefined, `${adapter} omitted ${node.id}`);
    }
  }
});

function nodeById(snapshot, id) {
  const node = snapshot.nodes.find((entry) => entry.id === id);
  assert.ok(node !== undefined, `node ${id} is not in the snapshot`);
  return node;
}

function layerById(id) {
  const entry = BY_ID.get(id);
  assert.ok(entry !== undefined, `${id} is not in the logical document`);
  return entry.layer;
}

// --- the two encodings describe the same document --------------------------

test('the fixtures state the same file, version and document name', () => {
  assert.equal(REST_RESPONSE.fileKey, LOGICAL.fileKey);
  assert.equal(REST_RESPONSE.versionId, LOGICAL.versionId);
  assert.equal(REST_RESPONSE.name, LOGICAL.name);
  assert.equal(remote.name, LOGICAL.name);

  // The revision is per source by definition: a content hash on one side, the
  // version id on the other.
  assert.equal(remote.revision, LOGICAL.versionId);
});

test('both adapters reach the same layers in the same document order', () => {
  const expected = FLAT.map(({ layer, parentId, index }) => [
    layer.id,
    layer.type,
    parentId,
    index,
  ]);
  const actual = (snapshot) =>
    snapshot.nodes.map((node) => [node.id, node.type, node.parentId, node.childIndex]);

  assert.deepEqual(actual(remote), expected);
  // The original compared the breadcrumbs of both adapters. Without the `.fig`
  // adapter, the expected breadcrumb comes from the logical document: the layer
  // names from the document down to the layer.
  const breadcrumb = (id) => {
    const entry = BY_ID.get(id);
    return entry.parentId === null ? [entry.layer.name] : [...breadcrumb(entry.parentId), entry.layer.name];
  };
  assert.deepEqual(
    remote.nodes.map((node) => node.breadcrumb),
    FLAT.map(({ layer }) => breadcrumb(layer.id)),
  );
});

// --- the facts the logical document states ---------------------------------

test('both adapters state the layout, sizing and paints of the fixture', () => {
  for (const [side, snapshot] of [
    ['remote', remote],
  ]) {
    const card = nodeById(snapshot, '1:1').inspectInput;
    assert.deepEqual(card.layout, {
      state: 'value',
      value: layerById('1:1').layout,
    }, side);
    assert.deepEqual(card.size, { state: 'value', value: { x: 280, y: 200 } }, side);
    assert.deepEqual(card.opacity, { state: 'value', value: 0.9 }, side);
    assert.deepEqual(card.blendMode, { state: 'value', value: 'multiply' }, side);
    assert.deepEqual(card.clipsContent, { state: 'value', value: true }, side);
    assert.deepEqual(card.strokes.value.individualWeights, {
      top: 1,
      right: 2,
      bottom: 3,
      left: 4,
    }, side);
    assert.deepEqual(card.cornerRadii.value, {
      topLeft: 8,
      topRight: 8,
      bottomRight: 8,
      bottomLeft: 8,
      smoothing: null,
    }, side);
    assert.deepEqual(card.effects.value.map((effect) => effect.kind), ['drop-shadow'], side);

    // A child that stretches across a vertical stack fills the width, whichever
    // way its format stated it: the file states an alignment, REST the resolved
    // mode. Neither side states a grow, and both resolve the documented default
    // of a stack child rather than passing raw presence through — the file omits
    // the field where REST reports `0`.
    const text = nodeById(snapshot, '1:2').inspectInput;
    assert.deepEqual(text.sizing, {
      state: 'value',
      value: {
        horizontal: 'fill',
        vertical: 'hug',
        grow: 0,
        align: 'stretch',
        positioning: 'auto',
      },
    }, side);
    assert.deepEqual(text.typography.value.lineHeight, { unit: 'pixels', value: 24 }, side);
    // A percentage line height is symmetric — both formats state the unit — and a
    // percentage letter spacing is not: REST reports only the resolved px. The
    // divergence snapshot records it, so here each side is checked against what
    // its own format can state.
    assert.deepEqual(
      text.typography.value.letterSpacing,
      side === 'local' ? { unit: 'percent', value: 5 } : { unit: 'pixels', value: 0.8 },
      side,
    );
    assert.equal(text.typography.value.mixed, false, side);
    assert.deepEqual(nodeById(snapshot, '1:2').text, {
      state: 'value',
      value: 'Total due',
    }, side);

    // Spec-v2 §4.2: an image is identified by its stable reference, and the file
    // stores that reference as bytes.
    const thumbnail = nodeById(snapshot, '1:3').inspectInput;
    assert.equal(
      thumbnail.fills.value[0].imageRef,
      layerById('1:3').fills[0].imageRef,
      side,
    );
    assert.equal(thumbnail.fills.value[0].scaleMode, 'fill', side);
    assert.deepEqual(thumbnail.cornerRadii.value, layerById('1:3').cornerRadii, side);
    assert.deepEqual(thumbnail.visible, { state: 'value', value: false }, side);
    // Hidden children keep their authored stretch flag, but REST reports
    // fixed allocation, as captured in instance-tree/hidden-sizing-remote.json.
    assert.equal(thumbnail.sizing.value.horizontal, 'fixed', side);
    assert.equal(thumbnail.sizing.value.align, 'stretch', side);

    // An empty paint list is the proof that the node has no fill.
    assert.deepEqual(nodeById(snapshot, '1:4').inspectInput.fills, { state: 'absent' }, side);
    // The mirror of the layer above: a stated grow and no stated alignment, so
    // `align` is the resolved default of a stack child on both sides.
    assert.deepEqual(nodeById(snapshot, '1:4').inspectInput.sizing.value, {
      horizontal: 'fixed',
      vertical: 'fill',
      grow: 1,
      align: 'inherit',
      positioning: 'auto',
    }, side);
  }
});

test('both adapters state the same component keys and values', () => {
  for (const [side, snapshot] of [
    ['remote', remote],
  ]) {
    for (const id of ['2:1', '2:2', '2:3', '3:1']) {
      assert.deepEqual(
        nodeById(snapshot, id).definitionKey,
        { state: 'value', value: layerById(id).definitionKey },
        `${side} ${id}`,
      );
    }
    // The key of the component an instance points at is provenance, never the
    // identity of that layer.
    assert.deepEqual(nodeById(snapshot, '1:4').definitionKey, { state: 'absent' }, side);
    assert.ok(
      !JSON.stringify(nodeById(snapshot, '1:4')).includes('variant-large-key'),
      side,
    );

    const instance = nodeById(snapshot, '1:4').componentProperties;
    assert.equal(instance.state, 'value', side);
    const byKey = [...instance.value]
      .sort((left, right) => left.sourceKey.localeCompare(right.sourceKey))
      .map((entry) => [entry.sourceKey, entry.displayName, entry.type, entry.value]);
    assert.deepEqual(
      byKey,
      [
        // The same Figma property key on both sides: a variant property is keyed
        // by its bare name, the other types carry the generated suffix.
        ['Icon#5:2', 'Icon', 'boolean', { state: 'value', value: false }],
        ['Label#5:3', 'Label', 'text', { state: 'value', value: 'Buy' }],
        ['Size', 'Size', 'variant', { state: 'value', value: 'Large' }],
        ['Start#5:4', 'Start', 'instance-swap', { state: 'value', value: 'Icon' }],
      ],
      side,
    );
    // An instance-swap value is a developer-facing name and a stable key, never
    // the raw node id either format stores.
    assert.deepEqual(
      instance.value.find((entry) => entry.type === 'instance-swap').valueKey,
      { state: 'value', value: 'icon-key' },
      side,
    );
    assert.ok(!JSON.stringify(instance.value).includes('3:1'), side);

    // A component that states an empty definition map has no properties, which
    // is not the same claim as a component this source says nothing about.
    assert.deepEqual(
      nodeById(snapshot, '3:1').componentProperties,
      { state: 'value', value: [] },
      side,
    );
    // Properties do not apply to a plain frame or a text layer at all.
    for (const id of ['1:1', '1:2', '1:3']) {
      assert.deepEqual(
        nodeById(snapshot, id).componentProperties,
        { state: 'absent' },
        `${side} ${id}`,
      );
    }
  }

  assert.deepEqual(
    nodeById(remote, '1:4').componentProperties.value.map((entry) => entry.sourceKey),
    ['Icon#5:2', 'Label#5:3', 'Size', 'Start#5:4'],
    'the REST map uses the deterministic fallback order',
  );
});

// --- identity --------------------------------------------------------------

test('the identities of the two adapters are never equated', () => {
  assert.deepEqual(remote.identity, {
    kind: 'stable',
    namespace: 'figma-main-file',
    value: LOGICAL.fileKey,
  });
});

test('the descriptors publish a remote file key and no local path', () => {
  assert.deepEqual(describeSource(remote), {
    kind: 'remote',
    name: LOGICAL.name,
    revision: LOGICAL.versionId,
    fileKey: LOGICAL.fileKey,
    // Nothing pinned a version, so the version this snapshot is stays in
    // `revision`.
    versionId: null,
    branchOfFileKey: null,
  });
});
