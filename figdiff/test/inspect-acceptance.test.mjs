import assert from 'node:assert/strict';
import test from 'node:test';

import { createInspectDiff } from '../src/inspect/diff.ts';
import { renderInspectDiff } from '../src/inspect/render.ts';
import { ABSENT, availableValue, createInspectInput } from '../src/normalize/model.ts';
import { stableSourceIdentity } from '../src/sources/ref.ts';

const MAIN = 'AcceptanceMain';
const BRANCH = 'AcceptanceBranch';
const URL = `https://www.figma.com/design/${MAIN}/branch/${BRANCH}/Review`;

function node(id, parentId, childIndex, name, opacity) {
  return {
    id, parentId, childIndex, name, type: id === 'document' ? 'DOCUMENT' : id === 'page' ? 'PAGE' : 'FRAME',
    breadcrumb: parentId === null ? [name] : id === 'page' ? ['Document', name] : ['Document', 'Page', name],
    definitionKey: ABSENT,
    componentProperties: ABSENT,
    text: ABSENT,
    inspectInput: createInspectInput(opacity === undefined ? {} : { opacity: availableValue(opacity) }),
    projectionEvidence: [],
  };
}

function snapshot(version, opacity, label = 'Card', fileKey = BRANCH, branchOfFileKey = MAIN) {
  return {
    source: { kind: 'remote', url: URL, fileKey, versionId: version, ...(branchOfFileKey === null ? {} : { claimedMainFileKey: MAIN }) },
    identity: stableSourceIdentity('figma-main-file', fileKey),
    revision: version,
    name: `Review ${version}`,
    branchOfFileKey,
    nodes: [node('document', null, 0, 'Document'), node('page', 'document', 0, 'Page'), node('card', 'page', 0, label, opacity)],
  };
}

test('acceptance: branch lineage, contextual projection, and pure rendering agree', () => {
  const before = snapshot('v1', 0.5, 'Card', MAIN, null);
  const after = snapshot('v2', 0.75, 'Card\nA/B');
  const diff = createInspectDiff(before, after);
  assert.deepEqual(diff.lineage, { kind: 'branch', mainFileKey: MAIN });
  assert.equal(diff.before.fileKey, MAIN);
  assert.equal(diff.after.branchOfFileKey, MAIN);
  // Exact-ID matching under proven branch lineage: the renamed card is one
  // changed layer, not a removed and an added subtree (spec-v2 §5 gate
  // satisfied by test/fixtures/branch-pair).
  assert.equal(diff.summary.changed, 1);
  assert.equal(diff.summary.removed, 0);
  assert.equal(diff.summary.added, 0);
  assert.equal(diff.summary.propertiesChanged, 1);

  const output = renderInspectDiff(diff);
  assert.equal(output, renderInspectDiff(structuredClone(diff)));
  assert.match(output, new RegExp(`^identity branch ${MAIN}$`, 'mu'));
  assert.match(output, /"Document\/Page\/Card" -> "Document\/Page\/Card\\nA\\\/B"/u);
  assert.match(output, /^- opacity: 0\.5;$/mu);
  assert.match(output, /^\+ opacity: 0\.75;$/mu);
  assert.doesNotMatch(output, /\bcard\b/u, 'raw node IDs stay out of default output');
});
