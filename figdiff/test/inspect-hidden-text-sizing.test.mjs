import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { normalizeRemoteDocument } from '../src/normalize/remote.ts';
import { projectSnapshot } from '../src/inspect/project.ts';
import { restDocument } from '../src/sources/rest-json.ts';

const root = new URL('./fixtures/inspect-captures/', import.meta.url);
const capture = JSON.parse(readFileSync(new URL('spacing-20261008.json', root), 'utf8'));
const originalBody = JSON.parse(readFileSync(new URL(capture.provenance.rest.snapshotFile, root), 'utf8'));
const textId = '1:121';
const find = (node, id) => node.id === id ? node : node.children?.map(child => find(child, id)).find(Boolean);

async function remote(body = originalBody) {
  const { fileKey, versionId } = capture.provenance.rest;
  return normalizeRemoteDocument(restDocument(JSON.parse(JSON.stringify(body)), { fileKey, versionId }));
}

test('captured directly hidden auto-height text retains the height omission in original Plugin CSS', async () => {
  const observed = capture.captures.find(node => node.id === textId);
  const raw = find(originalBody.document, textId);
  assert.equal(raw.visible, false);
  assert.equal(raw.style.textAutoResize, 'HEIGHT');
  assert.equal(raw.layoutSizingVertical, 'FIXED');
  assert.equal(observed.css.height, undefined);
  assert.equal(observed.css.width, '1100px');
  for (const snapshot of [await remote()]) {
    const node = snapshot.nodes.find(node => node.id === textId);
    assert.equal(node.inspectInput.visible.value, false);
    assert.equal(node.inspectInput.typography.value.autoResize, 'height');
    assert.equal(node.inspectInput.sizing.value.horizontal, 'fixed');
    assert.equal(node.inspectInput.sizing.value.vertical, 'hug');
    const projection = projectSnapshot(snapshot).get(textId);
    assert.equal(projection.properties.has('height'), false, snapshot.source.kind);
    assert.equal(projection.properties.get('width').value.value, observed.css.width);
    assert.equal(projection.properties.get('visible').value.value, 'false');
  }
});

test('hidden auto-height correction preserves visible, missing, fixed-text and fill observations', async () => {
  for (const [visible, autoResize, vertical, expected] of [
    [false, 'HEIGHT', 'FIXED', 'hug'],
    [true, 'HEIGHT', 'FIXED', 'fixed'],
    [undefined, 'HEIGHT', 'FIXED', 'fixed'],
    [false, 'NONE', 'FIXED', 'fixed'],
    [false, undefined, 'FIXED', 'fixed'],
    [false, 'HEIGHT', 'FILL', 'fill'],
    [false, 'HEIGHT', 'HUG', 'hug'],
    [false, 'HEIGHT', undefined, 'hug'],
  ]) {
    const body = structuredClone(originalBody);
    const node = find(body.document, textId);
    node.visible = visible;
    node.style.textAutoResize = autoResize;
    node.layoutSizingVertical = vertical;
    const normalized = (await remote(body)).nodes.find(node => node.id === textId);
    assert.equal(normalized.inspectInput.sizing.value.vertical, expected, JSON.stringify({ visible, autoResize, vertical }));
  }
});

test('a hidden ancestor never substitutes for directly hidden text', async () => {
  const body = structuredClone(originalBody);
  find(body.document, '1:119').visible = false;
  const text = find(body.document, textId);
  text.visible = true;
  text.layoutSizingVertical = 'FIXED';
  let normalized = (await remote(body)).nodes.find(node => node.id === textId);
  assert.equal(normalized.inspectInput.sizing.value.vertical, 'fixed');
  text.layoutSizingVertical = 'HUG';
  normalized = (await remote(body)).nodes.find(node => node.id === textId);
  assert.equal(normalized.inspectInput.sizing.value.vertical, 'hug');
});
