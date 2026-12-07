// A ?version-id= page shows the live document, so figma-headless-cli
// keeps the "before" of a change as a snapshot. The fixtures contain a capture on a test file: s1 and s2 (snapshots taken by version.save --snapshot right after versions v1 and v2), live-at-v2
// (a live read right after s2) and live-after (a live read after a second edit). They hold the page of the gate
// frame. The expected values come from the edit plan (provenance.editPlan), not from the output.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { createInspectDiff } from '../src/inspect/diff.ts';
import { renderInspectDiff } from '../src/inspect/render.ts';
import { normalizeRemoteDocument } from '../src/normalize/remote.ts';
import { restDocument } from '../src/sources/rest-json.ts';
import { gateFailures } from './support/gate-check.ts';

const root = new URL('./fixtures/figma-headless-cli-gate/', import.meta.url);
const json = (name) => JSON.parse(readFileSync(new URL(name, root), 'utf8'));
const provenance = json('provenance.json');
const profile = provenance.colorProfile === 'DISPLAY_P3' ? 'display-p3' : 'srgb';
const snapshot = (name) =>
  normalizeRemoteDocument(restDocument(json(`${name}.json`), { fileKey: provenance.fileKey }), undefined, {
    colorProfile: profile,
  });
const s1 = snapshot('s1');
const s2 = snapshot('s2');
const liveAtV2 = snapshot('live-at-v2');
const liveAfter = snapshot('live-after');
const plan = provenance.editPlan;
const records = (diff) => diff.scopes.flatMap((scope) => scope.layers);
const changedProperties = (diff) => records(diff).flatMap((layer) => layer.properties)
  .map((property) => [property.property, property.before?.value ?? null, property.after?.value ?? null]);

test('the snapshots belong to the two versions that the gate saved', () => {
  assert.notEqual(provenance.versions.v1, provenance.versions.v2);
  assert.notEqual(provenance.snapshots.s1, provenance.snapshots.s2);
  assert.equal(json('s1.json').version, provenance.snapshots.s1);
  assert.equal(json('s2.json').version, provenance.snapshots.s2);
});

test('live fixture revisions identify the sanitized content', () => {
  for (const name of ['live-at-v2.json', 'live-after.json']) {
    const { version, ...body } = json(name);
    const digest = createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 16);
    assert.equal(version, `live-${digest}`, name);
  }
});

test('a snapshot and a live read of one state give one projection', () => {
  const diff = createInspectDiff(s2, liveAtV2);
  // No layer on one side only, no value differs, nothing unknown (spec-v2 §10.1).
  assert.deepEqual(
    [diff.summary.added, diff.summary.removed, diff.summary.changed, diff.summary.indeterminate],
    [0, 0, 0, 0],
  );
  assert.equal(records(diff).length, 0);
  assert.ok(s2.nodes.length > 2, 'the gate reads the page of the frame');
  const ids = (s) => s.nodes.map((node) => `${node.id} ${node.type} ${node.parentId} ${node.childIndex}`);
  assert.deepEqual(ids(s2), ids(liveAtV2));
});

const exactEdit = (diff, from, to) => {
  assert.deepEqual([diff.summary.added, diff.summary.removed, diff.summary.changed, diff.summary.indeterminate], [0, 0, 1, 0]);
  const [layer] = records(diff);
  assert.equal(layer.after.name, provenance.frame);
  assert.equal(layer.after.id, provenance.frameId);
  const text = renderInspectDiff(diff);
  assert.match(text, new RegExp(`^- border-radius: ${from.cornerRadius}px;$`, 'mu'));
  assert.match(text, new RegExp(`^\\+ border-radius: ${to.cornerRadius}px;$`, 'mu'));
  assert.match(text, new RegExp(`^- width: ${from.width}px;$`, 'mu'));
  assert.match(text, new RegExp(`^\\+ width: ${to.width}px;$`, 'mu'));
  assert.deepEqual(changedProperties(diff).map(([property]) => property).sort(), ['border-radius', 'width']);
  // The shared validator of the gate script also requires the same frame: no third edit (type, name, place).
  assert.deepEqual(gateFailures(diff, provenance.frameId, { from, to }), []);
};

test('two snapshots give exactly the known edit (radius and width of the gate frame)', () => {
  exactEdit(createInspectDiff(s1, s2), plan.v1, plan.v2);
});

test('the live file after the second edit differs from snapshot S2 by exactly that edit', () => {
  exactEdit(createInspectDiff(s2, liveAfter), plan.v2, plan.liveAfter);
});

test('the gate comparison refuses a change to the frame type', () => {
  const retyped = { ...s1, nodes: s1.nodes.map((node) => node.id === provenance.frameId ? { ...node, type: 'COMPONENT' } : node) };
  assert.throws(() => exactEdit(createInspectDiff(retyped, s2), plan.v1, plan.v2));
});
