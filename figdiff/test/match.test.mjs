import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { inferLineage } from '../src/match/lineage.ts';
import { matchNodes } from '../src/match/nodes.ts';
import { normalizeRemoteDocument } from '../src/normalize/remote.ts';
import { restDocument } from '../src/sources/rest-json.ts';
import { parseRemoteSource, stableSourceIdentity } from '../src/sources/ref.ts';

function node(id, type = 'RECTANGLE', parentId = 'page', definitionKey = null) {
  return {
    id,
    parentId,
    childIndex: 0,
    type,
    name: id,
    breadcrumb: [id],
    definitionKey:
      definitionKey === null
        ? { state: 'absent' }
        : { state: 'value', value: definitionKey },
    componentProperties: { state: 'absent' },
    text: { state: 'absent' },
    inspectInput: {},
    projectionEvidence: [],
  };
}

function snapshot({
  kind = 'remote',
  key = 'FileKey',
  branchOfFileKey = null,
  nodes = [],
} = {}) {
  const source =
    kind === 'remote'
      ? { kind, url: `https://www.figma.com/design/${key}`, fileKey: key }
      : { kind, path: `${key}.fig` };
  return {
    source,
    identity:
      kind === 'remote'
        ? stableSourceIdentity('figma-main-file', key)
        : { kind: 'none' },
    revision: '1',
    name: key,
    branchOfFileKey,
    nodes,
  };
}

test('lineage matches stable source identity before all other evidence', () => {
  const before = snapshot({ key: 'SameFile', nodes: [node('1')] });
  const after = snapshot({ key: 'SameFile', nodes: [node('1')] });
  assert.deepEqual(inferLineage(before, after), {
    kind: 'source-id',
    namespace: 'figma-main-file',
  });
  assert.equal(matchNodes(before, after).matches[0].matchedBy, 'id');
});

test('response-proven branches establish lineage and enable exact-ID matching', () => {
  const main = snapshot({ key: 'Main', nodes: [node('1')] });
  const branchA = snapshot({ key: 'BranchA', branchOfFileKey: 'Main', nodes: [node('1')] });
  const branchB = snapshot({ key: 'BranchB', branchOfFileKey: 'Main', nodes: [node('1')] });
  for (const [before, after] of [[main, branchA], [branchA, branchB]]) {
    assert.deepEqual(inferLineage(before, after), { kind: 'branch', mainFileKey: 'Main' });
    assert.deepEqual(matchNodes(before, after).matches.map((match) => match.matchedBy), ['id']);
  }
});

// The spec-v2 §5 acceptance gate for branch ID matching: a captured real
// main/branch REST pair must prove that
// Figma preserves node IDs across branching before exact-ID matching is
// trusted under `branch` lineage.
test('acceptance: the committed real main/branch pair proves node-ID stability', async () => {
  const MAIN = 'FFFFFFFFFFFFFF00000001';
  const BRANCH = 'FFFFFFFFFFFFFF00000002';
  const load = (name) =>
    readFileSync(new URL(`./fixtures/branch-pair/${name}`, import.meta.url), 'utf8');

  const mainResponse = restDocument(JSON.parse(load('main.json')), { fileKey: MAIN });
  const branchResponse = restDocument(JSON.parse(load('branch.json')), { fileKey: BRANCH, claimedMainFileKey: MAIN });
  assert.equal(mainResponse.branchOfFileKey, null);
  assert.equal(branchResponse.branchOfFileKey, MAIN);

  const mainSnapshot = normalizeRemoteDocument(
    mainResponse,
    parseRemoteSource(`https://www.figma.com/design/${MAIN}/Design-Kit`),
  );
  const branchSnapshot = normalizeRemoteDocument(
    branchResponse,
    parseRemoteSource(`https://www.figma.com/design/${MAIN}/branch/${BRANCH}/Design-Kit`),
  );
  assert.equal(branchSnapshot.branchOfFileKey, MAIN);

  const widgetExamples = mainSnapshot.nodes.find((node) => node.name === 'Widget Examples');
  assert.ok(widgetExamples);
  assert.equal(branchSnapshot.nodes.find((node) => node.id === widgetExamples.id)?.name, 'Widget Examples');
  const tableExamples = mainSnapshot.nodes.find((node) => node.name === 'Table Examples');
  assert.ok(tableExamples);
  assert.equal(branchSnapshot.nodes.find((node) => node.id === tableExamples.id)?.name, 'Table Examples');

  // Every main node ID survives branching with its type and parent intact.
  assert.equal(mainSnapshot.nodes.length, 173);
  assert.equal(branchSnapshot.nodes.length, 173);
  const branchById = new Map(branchSnapshot.nodes.map((branchNode) => [branchNode.id, branchNode]));
  for (const mainNode of mainSnapshot.nodes) {
    const branchNode = branchById.get(mainNode.id);
    assert.ok(branchNode !== undefined, `branch preserves node ${mainNode.id}`);
    assert.equal(branchNode.type, mainNode.type, `branch preserves the type of ${mainNode.id}`);
    assert.equal(branchNode.parentId, mainNode.parentId, `branch preserves the parent of ${mainNode.id}`);
  }

  const result = matchNodes(mainSnapshot, branchSnapshot);
  assert.deepEqual(result.lineage, { kind: 'branch', mainFileKey: MAIN });
  assert.equal(result.matches.length, 173);
  assert.ok(result.matches.every((match) => match.matchedBy === 'id'));
});

test('an ID collision across unrelated remote file keys remains remove/add', () => {
  const result = matchNodes(
    snapshot({ key: 'One', nodes: [node('same')] }),
    snapshot({ key: 'Two', nodes: [node('same')] }),
  );
  assert.deepEqual(result.lineage, { kind: 'none' });
  assert.deepEqual(result.matches.map((match) => match.matchedBy), [null, null]);
});

test('public lineage and matching APIs reject duplicate node IDs', () => {
  const duplicate = snapshot({ key: 'SameFile', nodes: [node('same'), node('same')] });
  const unique = snapshot({ key: 'SameFile', nodes: [node('same')] });
  for (const operation of [
    () => inferLineage(duplicate, unique),
    () => inferLineage(unique, duplicate),
    () => matchNodes(duplicate, unique),
  ]) {
    assert.throws(
      operation,
      (error) => error?.code === 'E_INVALID_DOCUMENT' && /duplicate node id/u.test(error.message),
    );
  }
});

test('node-graph inference applies the exact small and large document thresholds', () => {
  const smallBefore = snapshot({ kind: 'local', nodes: ['a', 'b', 'c'].map((id) => node(id)) });
  const smallAfter = snapshot({ key: 'Remote', nodes: ['a', 'b', 'c'].map((id) => node(id)) });
  assert.equal(inferLineage(smallBefore, smallAfter).kind, 'node-graph');
  assert.equal(
    inferLineage(smallBefore, snapshot({ key: 'Remote', nodes: ['a', 'b', 'x'].map((id) => node(id)) })).kind,
    'none',
  );

  const ids = Array.from({ length: 21 }, (_, index) => String(index));
  const largeBefore = snapshot({ kind: 'local', nodes: ids.map((id) => node(id)) });
  const largeAfter = snapshot({ key: 'Remote', nodes: ids.map((id, index) => node(id, 'RECTANGLE', index < 19 ? 'page' : 'other')) });
  assert.deepEqual(inferLineage(largeBefore, largeAfter), {
    kind: 'node-graph', anchors: 21, comparableNodes: 21, parentMatches: 19, parentsCompared: 21,
  });
  const tooFewParents = snapshot({ key: 'Remote', nodes: ids.map((id, index) => node(id, 'RECTANGLE', index < 18 ? 'page' : 'other')) });
  assert.equal(inferLineage(largeBefore, tooFewParents).kind, 'none');
});

test('definition keys fall back only when unique and only for definitions', () => {
  const unique = matchNodes(
    snapshot({ key: 'One', nodes: [node('before', 'COMPONENT', 'page', 'published')] }),
    snapshot({ key: 'Two', nodes: [node('after', 'COMPONENT_SET', 'page', 'published')] }),
  );
  assert.equal(unique.matches[0].matchedBy, 'definition-key');

  const ambiguous = matchNodes(
    snapshot({ key: 'One', nodes: [node('a', 'COMPONENT', 'page', 'shared'), node('b', 'COMPONENT', 'page', 'shared')] }),
    snapshot({ key: 'Two', nodes: [node('c', 'COMPONENT', 'page', 'shared'), node('d', 'COMPONENT', 'page', 'shared')] }),
  );
  assert.ok(ambiguous.matches.every((match) => match.matchedBy === null));

  const instances = matchNodes(
    snapshot({ key: 'One', nodes: [node('a', 'INSTANCE', 'page', 'published')] }),
    snapshot({ key: 'Two', nodes: [node('b', 'INSTANCE', 'page', 'published')] }),
  );
  assert.ok(instances.matches.every((match) => match.matchedBy === null));
});

test('definition-key uniqueness is computed over the complete snapshots', () => {
  const before = snapshot({
    key: 'SameFile',
    nodes: [
      node('stable', 'COMPONENT', 'page', 'shared'),
      node('before-only', 'COMPONENT', 'page', 'shared'),
    ],
  });
  const after = snapshot({
    key: 'SameFile',
    nodes: [
      node('stable', 'COMPONENT', 'page', 'shared'),
      node('after-only', 'COMPONENT', 'page', 'shared'),
    ],
  });
  const result = matchNodes(before, after);
  assert.equal(result.matches.find((match) => match.before?.id === 'stable').matchedBy, 'id');
  assert.equal(result.matches.find((match) => match.before?.id === 'before-only').matchedBy, null);
  assert.equal(result.matches.find((match) => match.after?.id === 'after-only').matchedBy, null);
});

test('definition-key fallback cannot reuse an after node already consumed by ID', () => {
  const result = matchNodes(
    snapshot({
      key: 'SameFile',
      nodes: [
        node('before-only', 'COMPONENT', 'page', 'shared'),
        node('stable', 'COMPONENT', 'page', 'other'),
      ],
    }),
    snapshot({
      key: 'SameFile',
      nodes: [node('stable', 'COMPONENT', 'page', 'shared')],
    }),
  );
  assert.deepEqual(
    result.matches.map((match) => [match.before?.id ?? null, match.after?.id ?? null, match.matchedBy]),
    [
      ['before-only', null, null],
      ['stable', 'stable', 'id'],
    ],
  );
});
