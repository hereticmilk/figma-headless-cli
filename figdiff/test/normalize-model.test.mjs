import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';

import { FigDiffError } from '../src/errors.ts';
import {
  ABSENT,
  INSPECT_INPUT_FIELDS,
  NOT_IN_SOURCE_FORMAT,
  availableValue,
  canonicalComponentProperties,
  compareCodePoints,
  createInspectInput,
  evidenceFingerprint,
  isAvailable,
  unavailableValue,
} from '../src/normalize/model.ts';
import {
  INSPECT_PROJECTION_FEATURES,
  NODE_TYPE_MAPPINGS,
  NORMALIZE_BASELINES,
  NormalizeRegistryError,
  PUBLIC_NODE_TYPES,
  canonicalProjectionEvidence,
  isProjectionFeature,
  publicNodeType,
  resolveNodeType,
  validateNormalizeRegistry,
} from '../src/normalize/registry.ts';
import { describeSource } from '../src/sources/snapshot.ts';
import { parseRemoteSource, stableSourceIdentity } from '../src/sources/ref.ts';

// Spec-v2 §3.1 and §3.2: the format-independent model, the versioned tables the
// adapters are allowed to consult and the descriptor a public result may show.
// Everything here is pure, so nothing in this file touches disk or network.

/**
 * Every raw node type of the reference corpus (`_examples/*.fig`). The fixtures
 * are not committed, so the list is stated here and re-proved against the real
 * files by `test/normalize-corpus.test.mjs` once they are present.
 */
const CORPUS_RAW_TYPES = [
  'DOCUMENT',
  'CANVAS',
  'VARIABLE_SET',
  'VARIABLE',
  'ROUNDED_RECTANGLE',
  'FRAME',
  'SYMBOL',
  'INSTANCE',
  'VECTOR',
  'TEXT',
  'BOOLEAN_OPERATION',
  'SECTION',
  'ELLIPSE',
  'CONNECTOR',
  'LINE',
  'STAR',
  'REGULAR_POLYGON',
  'WIDGET',
  'BRUSH',
  'CODE_LIBRARY',
];

function rejects(operation, code) {
  try {
    operation();
  } catch (error) {
    assert.ok(error instanceof FigDiffError, `not a FigDiffError: ${error}`);
    assert.equal(error.code, code, error.message);
    return error;
  }
  assert.fail(`expected ${code}`);
}

function property(overrides) {
  return {
    sourceKey: 'Icon#1:2',
    displayName: 'Icon',
    type: 'boolean',
    value: availableValue(true),
    valueKey: ABSENT,
    ...overrides,
  };
}

function localSnapshot(overrides = {}) {
  return {
    source: { kind: 'local', path: '/tmp/machine-local/before.fig' },
    identity: stableSourceIdentity('local-origin-file', 'origin-key-1234'),
    revision: 'a'.repeat(64),
    name: 'Checkout',
    branchOfFileKey: null,
    nodes: [],
    ...overrides,
  };
}

// --- the versioned node type table ----------------------------------------

test('the node type table covers every raw type of the corpus', () => {
  for (const rawType of CORPUS_RAW_TYPES) {
    const mapping = resolveNodeType(rawType);
    assert.equal(mapping.rawType, rawType);
    if (mapping.classification === 'scene') {
      assert.equal(publicNodeType(rawType), mapping.publicType);
      assert.ok(
        PUBLIC_NODE_TYPES.includes(mapping.publicType),
        `${rawType} maps to an undeclared public type`,
      );
    } else {
      assert.equal(mapping.publicType, null);
    }
  }
});

test('the renames spec-v2 requires are the ones the table states', () => {
  assert.equal(publicNodeType('SYMBOL'), 'COMPONENT');
  assert.equal(publicNodeType('STATE_GROUP'), 'COMPONENT_SET');
  assert.equal(publicNodeType('CANVAS'), 'PAGE');
  assert.equal(publicNodeType('ROUNDED_RECTANGLE'), 'RECTANGLE');
  assert.equal(publicNodeType('REGULAR_POLYGON'), 'POLYGON');
  // A REST document already speaks the public spelling, so both dialects reach
  // the same public type through one table.
  assert.equal(publicNodeType('COMPONENT'), 'COMPONENT');
  assert.equal(publicNodeType('COMPONENT_SET'), 'COMPONENT_SET');
  assert.equal(publicNodeType('RECTANGLE'), 'RECTANGLE');
});

test('the public node registry covers the complete pinned Plugin API surface', () => {
  for (const rawType of [
    'CODE_BLOCK',
    'HIGHLIGHT',
    'INTERACTIVE_SLIDE_ELEMENT',
    'MEDIA',
    'SLIDE',
    'SLIDE_GRID',
    'SLIDE_ROW',
    'SLOT',
    'STAMP',
  ]) {
    assert.equal(publicNodeType(rawType), rawType);
    assert.ok(PUBLIC_NODE_TYPES.includes(rawType));
  }
});

test('an unknown raw type is an error, not a guessed rename', () => {
  // Close enough to a listed name that a similarity rule would rename it.
  const error = rejects(() => resolveNodeType('ROUNDED_SQUARE'), 'E_UNSUPPORTED_VALUE');
  assert.match(error.message, /ROUNDED_SQUARE/);
  rejects(() => resolveNodeType('symbol'), 'E_UNSUPPORTED_VALUE');
  rejects(() => resolveNodeType(''), 'E_UNSUPPORTED_VALUE');
});

test('a non-scene record has no public node type', () => {
  for (const rawType of ['VARIABLE', 'VARIABLE_SET']) {
    assert.equal(resolveNodeType(rawType).classification, 'non-scene');
    const error = rejects(() => publicNodeType(rawType), 'E_UNSUPPORTED_VALUE');
    assert.match(error.message, /non-scene/);
  }
});

test('the registry satisfies its own invariants', () => {
  assert.doesNotThrow(() => validateNormalizeRegistry());
  assert.deepEqual(NORMALIZE_BASELINES, {
    'plugin-api': '1.132.0',
    'rest-api': '0.41.0',
  });
  assert.ok(NODE_TYPE_MAPPINGS.length > 0);
});

test('the normalize baselines name the pinned and the installed packages', () => {
  // `types/normalize-baseline.ts` compares these constants against literals in
  // its own file, so it cannot notice a devDependency bump. Without this test the
  // registry could claim `0.41.0` while the type-level proof of §3.2 ran against
  // a different `Node` union — the field classifications would still typecheck,
  // and every `rest-baseline` evidence tag in the table would name a version
  // nothing was checked against.
  const packageJson = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  );
  const devDependencies = packageJson.devDependencies ?? {};
  assert.equal(
    devDependencies['@figma/plugin-typings'],
    NORMALIZE_BASELINES['plugin-api'],
  );
  assert.equal(
    devDependencies['@figma/rest-api-spec'],
    NORMALIZE_BASELINES['rest-api'],
  );
  for (const surface of Object.keys(NORMALIZE_BASELINES)) {
    assert.match(NORMALIZE_BASELINES[surface], /^\d+\.\d+\.\d+$/);
  }

  for (const [path, surface] of [
    ['@figma/plugin-typings', 'plugin-api'],
    ['@figma/rest-api-spec', 'rest-api'],
  ]) {
    const manifest = new URL(
      `../node_modules/${path}/package.json`,
      import.meta.url,
    );
    if (!existsSync(manifest)) continue;
    assert.equal(
      JSON.parse(readFileSync(manifest, 'utf8')).version,
      NORMALIZE_BASELINES[surface],
    );
  }
});

test('registry invariants reject a broken table', () => {
  const cases = [
    [
      { rawType: 'lowercase', classification: 'scene', publicType: 'FRAME', rawEvidence: 'rest-baseline', documentation: 'https://developers.figma.com/x' },
      /rawType is not an upper-case/,
    ],
    [
      { rawType: 'FRAME', classification: 'scene', publicType: null, rawEvidence: 'rest-baseline', documentation: 'https://developers.figma.com/x' },
      /requires a publicType/,
    ],
    [
      { rawType: 'FRAME', classification: 'scene', publicType: 'PANEL', rawEvidence: 'rest-baseline', documentation: 'https://developers.figma.com/x' },
      /not a declared public node type/,
    ],
    [
      { rawType: 'VARIABLE', classification: 'non-scene', publicType: 'FRAME', rawEvidence: 'fig-corpus', documentation: 'https://developers.figma.com/x' },
      /must not declare a publicType/,
    ],
    [
      { rawType: 'FRAME', classification: 'scene', publicType: 'FRAME', rawEvidence: 'guessed', documentation: 'https://developers.figma.com/x' },
      /unknown rawEvidence/,
    ],
    [
      { rawType: 'FRAME', classification: 'scene', publicType: 'FRAME', rawEvidence: 'rest-baseline', documentation: 'https://example.test/frames' },
      /must be official/,
    ],
    [
      // A rename without a note leaves the reader to trust the pair.
      { rawType: 'SYMBOL', classification: 'scene', publicType: 'COMPONENT', rawEvidence: 'fig-corpus', documentation: 'https://developers.figma.com/x' },
      /rename requires a note/,
    ],
  ];

  for (const [mapping, expected] of cases) {
    assert.throws(
      () => validateNormalizeRegistry([mapping], INSPECT_PROJECTION_FEATURES),
      (error) => {
        assert.ok(error instanceof NormalizeRegistryError);
        assert.match(error.issues.join('\n'), expected);
        return true;
      },
    );
  }

  // A duplicate raw type would make one of the two rows unreachable.
  assert.throws(
    () =>
      validateNormalizeRegistry(
        [NODE_TYPE_MAPPINGS[0], NODE_TYPE_MAPPINGS[0]],
        INSPECT_PROJECTION_FEATURES,
      ),
    (error) => {
      assert.match(error.issues.join('\n'), /duplicate rawType/);
      return true;
    },
  );

  assert.throws(
    () =>
      validateNormalizeRegistry(NODE_TYPE_MAPPINGS, [
        { feature: 'Blend Mode', description: 'x', documentation: 'https://developers.figma.com/x' },
      ]),
    (error) => {
      assert.match(error.issues.join('\n'), /kebab-case public name/);
      return true;
    },
  );

  assert.throws(
    () =>
      validateNormalizeRegistry(NODE_TYPE_MAPPINGS, [
        { feature: 'mask', description: 'x', documentation: 'https://developers.figma.com/x' },
        { feature: 'effects', description: 'x', documentation: 'https://developers.figma.com/x' },
      ]),
    (error) => {
      assert.match(error.issues.join('\n'), /code point order/);
      return true;
    },
  );

  // The remaining feature invariants, each on its own so a message cannot stand
  // in for another rule's.
  const featureCases = [
    [
      [
        { feature: 'mask', description: 'x', documentation: 'https://developers.figma.com/x' },
        { feature: 'mask', description: 'x', documentation: 'https://developers.figma.com/x' },
      ],
      /duplicate feature/,
    ],
    [
      [{ feature: 'mask', description: '', documentation: 'https://developers.figma.com/x' }],
      /requires a description/,
    ],
    [
      [{ feature: 'mask', description: 'x', documentation: 'https://example.test/mask' }],
      /must be official/,
    ],
  ];
  for (const [features, expected] of featureCases) {
    assert.throws(
      () => validateNormalizeRegistry(NODE_TYPE_MAPPINGS, features),
      (error) => {
        assert.ok(error instanceof NormalizeRegistryError);
        assert.match(error.issues.join('\n'), expected);
        return true;
      },
    );
  }

  // A public node type nothing maps to is a type no document can produce. Only a
  // whole table is asked to reach every one of them, so the rule is stated.
  const withoutPage = NODE_TYPE_MAPPINGS.filter(
    (mapping) => mapping.publicType !== 'PAGE',
  );
  assert.throws(
    () =>
      validateNormalizeRegistry(withoutPage, INSPECT_PROJECTION_FEATURES, {
        completeTable: true,
      }),
    (error) => {
      assert.ok(error instanceof NormalizeRegistryError);
      assert.match(
        error.issues.join('\n'),
        /PAGE: declared as a public node type but no raw type maps to it/,
      );
      return true;
    },
  );
  // The same partial table is not an error when it is not claimed to be whole.
  validateNormalizeRegistry(withoutPage, INSPECT_PROJECTION_FEATURES, {
    completeTable: false,
  });
});

// --- projection evidence features -----------------------------------------

test('evidence features come from the registry, never from the call site', () => {
  assert.ok(isProjectionFeature('gradient-paint'));
  assert.ok(!isProjectionFeature('gradient-paints'));
  rejects(
    () => canonicalProjectionEvidence([{ feature: 'invented-feature', input: 1 }]),
    'E_UNSUPPORTED_VALUE',
  );
});

test('one aggregated evidence record per feature, independent of read order', () => {
  const entries = [
    { feature: 'effects', input: { kind: 'drop-shadow', radius: 4 } },
    { feature: 'gradient-paint', input: { stops: 2 } },
    { feature: 'effects', input: { kind: 'layer-blur', radius: 8 } },
  ];
  const evidence = canonicalProjectionEvidence(entries);

  assert.deepEqual(
    evidence.map((record) => record.feature),
    ['effects', 'gradient-paint'],
  );
  assert.deepEqual(
    canonicalProjectionEvidence([...entries].reverse()),
    evidence,
    'evidence depends on the order the adapter read raw fields in',
  );

  // A different value of the same feature is a different record; the feature
  // name alone never stands in for the evidence.
  const changed = canonicalProjectionEvidence([
    { feature: 'effects', input: { kind: 'drop-shadow', radius: 5 } },
    { feature: 'gradient-paint', input: { stops: 2 } },
    { feature: 'effects', input: { kind: 'layer-blur', radius: 8 } },
  ]);
  assert.notEqual(changed[0].fingerprint, evidence[0].fingerprint);
  assert.equal(changed[1].fingerprint, evidence[1].fingerprint);

  for (const record of evidence) {
    assert.match(record.fingerprint, /^sha256:[0-9a-f]{64}$/);
  }
});

// --- fingerprints ---------------------------------------------------------

test('a fingerprint is stable, canonical and value-sensitive', () => {
  const input = { mode: 'grid', tracks: [1, 2, 3], gap: 8 };
  assert.equal(evidenceFingerprint(input), evidenceFingerprint(input));
  // Key order is an encoding detail, not a difference in the typed input.
  assert.equal(
    evidenceFingerprint({ gap: 8, tracks: [1, 2, 3], mode: 'grid' }),
    evidenceFingerprint(input),
  );
  assert.notEqual(
    evidenceFingerprint({ ...input, gap: 9 }),
    evidenceFingerprint(input),
  );
  // Array order is part of the value.
  assert.notEqual(
    evidenceFingerprint({ ...input, tracks: [3, 2, 1] }),
    evidenceFingerprint(input),
  );
  // `-0`, `NaN` and `undefined` are distinguished rather than collapsed.
  assert.notEqual(evidenceFingerprint({ v: -0 }), evidenceFingerprint({ v: 0 }));
  assert.notEqual(
    evidenceFingerprint({ v: Number.NaN }),
    evidenceFingerprint({ v: null }),
  );
  rejects(() => evidenceFingerprint({ when: new Date(0) }), 'E_UNSUPPORTED_VALUE');
});

// --- the tri-state -------------------------------------------------------

test('absent and unavailable are different states, and neither is a default', () => {
  assert.deepEqual(ABSENT, { state: 'absent' });
  assert.deepEqual(NOT_IN_SOURCE_FORMAT, {
    state: 'unavailable',
    reason: 'not-in-source-format',
  });
  assert.notDeepEqual(ABSENT, NOT_IN_SOURCE_FORMAT);
  assert.notDeepEqual(
    unavailableValue('unresolved-variable'),
    unavailableValue('unsupported-projection'),
  );

  assert.ok(isAvailable(availableValue(0)));
  assert.ok(!isAvailable(ABSENT));
  assert.ok(!isAvailable(unavailableValue('unsupported-projection')));

  // `false`, `0` and `''` are values, not absences.
  assert.deepEqual(availableValue(false), { state: 'value', value: false });
  assert.ok(isAvailable(availableValue('')));
});

test('an unstated InspectInput field says unavailable, never absent', () => {
  const input = createInspectInput({ opacity: availableValue(0.5) });

  assert.deepEqual(input.opacity, availableValue(0.5));
  for (const field of INSPECT_INPUT_FIELDS) {
    if (field === 'opacity') continue;
    assert.deepEqual(
      input[field],
      NOT_IN_SOURCE_FORMAT,
      `${field} was defaulted to something other than unavailable`,
    );
  }

  // `absent` is reachable only by stating it: it claims the node provably has no
  // such value, which an omission cannot prove.
  const explicit = createInspectInput({ typography: ABSENT });
  assert.deepEqual(explicit.typography, ABSENT);
  assert.deepEqual(explicit.fills, NOT_IN_SOURCE_FORMAT);

  assert.deepEqual(
    Object.keys(createInspectInput()).sort(),
    [...INSPECT_INPUT_FIELDS].sort(),
    'INSPECT_INPUT_FIELDS does not list exactly the typed fields',
  );
});

// --- component property order -------------------------------------------

test('explicit definition order wins over names', () => {
  const ordered = canonicalComponentProperties([
    property({ sourceKey: 'Size#1:1', displayName: 'Size', type: 'variant', definitionOrder: '~' }),
    property({ sourceKey: 'Icon#1:2', displayName: 'Icon', type: 'boolean', definitionOrder: '!' }),
  ]);

  assert.deepEqual(
    ordered.map((entry) => [entry.displayName, entry.order]),
    [
      ['Icon', 0],
      ['Size', 1],
    ],
  );

  // A numeric definition order is compared numerically, not as text: "10" would
  // otherwise sort before "9".
  const numeric = canonicalComponentProperties([
    property({ sourceKey: 'a#1:1', displayName: 'A', definitionOrder: 10 }),
    property({ sourceKey: 'b#1:2', displayName: 'B', definitionOrder: 9 }),
  ]);
  assert.deepEqual(
    numeric.map((entry) => entry.displayName),
    ['B', 'A'],
  );
});

test('without a complete definition order the fallback sort applies', () => {
  const entries = [
    property({ sourceKey: 'z#1:1', displayName: 'Label', type: 'text' }),
    property({ sourceKey: 'a#1:2', displayName: 'Label', type: 'boolean' }),
    property({ sourceKey: 'm#1:3', displayName: 'Icon', type: 'instance-swap' }),
  ];

  assert.deepEqual(
    canonicalComponentProperties(entries).map((entry) => [
      entry.displayName,
      entry.type,
      entry.order,
    ]),
    [
      ['Icon', 'instance-swap', 0],
      ['Label', 'boolean', 1],
      ['Label', 'text', 2],
    ],
  );

  // A partially explicit order is not an order, so it falls back as a whole.
  const partial = canonicalComponentProperties([
    property({ sourceKey: 'z#1:1', displayName: 'Zeta', definitionOrder: 0 }),
    property({ sourceKey: 'a#1:2', displayName: 'Alpha' }),
  ]);
  assert.deepEqual(
    partial.map((entry) => entry.displayName),
    ['Alpha', 'Zeta'],
  );

  // Mixed encodings of an explicit order are not comparable either.
  const mixed = canonicalComponentProperties([
    property({ sourceKey: 'z#1:1', displayName: 'Zeta', definitionOrder: 0 }),
    property({ sourceKey: 'a#1:2', displayName: 'Alpha', definitionOrder: '~' }),
  ]);
  assert.deepEqual(
    mixed.map((entry) => entry.displayName),
    ['Alpha', 'Zeta'],
  );
});

test('properties sharing a display name stay separate', () => {
  const ordered = canonicalComponentProperties([
    property({ sourceKey: 'Icon#2:9', displayName: 'Icon', type: 'boolean', value: availableValue(false) }),
    property({ sourceKey: 'Icon#1:3', displayName: 'Icon', type: 'boolean', value: availableValue(true) }),
  ]);

  assert.equal(ordered.length, 2);
  assert.deepEqual(
    ordered.map((entry) => [entry.sourceKey, entry.order]),
    [
      ['Icon#1:3', 0],
      ['Icon#2:9', 1],
    ],
  );
  assert.notDeepEqual(ordered[0].value, ordered[1].value);
});

test('the canonical order is dense and independent of input order', () => {
  const entries = [
    property({ sourceKey: 'a#1:1', displayName: 'A', definitionOrder: 4 }),
    property({ sourceKey: 'b#1:2', displayName: 'B', definitionOrder: 7 }),
    property({ sourceKey: 'c#1:3', displayName: 'C', definitionOrder: 11 }),
  ];
  const ordered = canonicalComponentProperties(entries);

  // The source values 4/7/11 become 0/1/2: a `.fig` fractional index and a REST
  // map position are different encodings of the same sequence.
  assert.deepEqual(
    ordered.map((entry) => entry.order),
    [0, 1, 2],
  );
  assert.deepEqual(canonicalComponentProperties([...entries].reverse()), ordered);
  assert.deepEqual(canonicalComponentProperties([]), []);
});

test('a contradictory property list is reported, not silently reduced', () => {
  rejects(
    () =>
      canonicalComponentProperties([
        property({ sourceKey: 'Icon#1:2' }),
        property({ sourceKey: 'Icon#1:2', type: 'text' }),
      ]),
    'E_PARSE',
  );
  rejects(() => canonicalComponentProperties([property({ sourceKey: '' })]), 'E_PARSE');
  rejects(
    () => canonicalComponentProperties([property({ definitionOrder: Number.NaN })]),
    'E_PARSE',
  );
});

test('ordering compares code points, not UTF-16 code units', () => {
  // U+FF00 is below U+1F600, but its UTF-16 encoding is above the leading
  // surrogate of U+1F600, so a `<` comparison would order these the other way.
  const astral = '\u{1F600}';
  const halfwidth = '＀';
  assert.ok(compareCodePoints(halfwidth, astral) < 0);
  assert.ok(halfwidth > astral, 'the UTF-16 order is the one being avoided');
  assert.equal(compareCodePoints('a', 'a'), 0);
  assert.ok(compareCodePoints('a', 'ab') < 0);

  assert.deepEqual(
    canonicalComponentProperties([
      property({ sourceKey: 'x#1:1', displayName: astral }),
      property({ sourceKey: 'y#1:2', displayName: halfwidth }),
    ]).map((entry) => entry.displayName),
    [halfwidth, astral],
  );
});

// --- the public source descriptor ---------------------------------------

test('a local descriptor states no path, no file key and no raw identity', () => {
  const snapshot = localSnapshot();
  const descriptor = describeSource(snapshot);

  assert.deepEqual(descriptor, {
    kind: 'local',
    name: 'Checkout',
    revision: snapshot.revision,
    fileKey: null,
    versionId: null,
    branchOfFileKey: null,
  });

  const serialized = JSON.stringify(descriptor);
  assert.ok(!serialized.includes(snapshot.source.path));
  assert.ok(!serialized.includes('origin-key-1234'));
  assert.ok(!serialized.includes('/'));
});

test('a remote descriptor states the file key and only a pinned version', () => {
  const key = 'BranchKey0000000000006'; // gitleaks:allow (fake file key of the test)
  const pinned = parseRemoteSource(
    `https://www.figma.com/design/${key}/Checkout?version-id=987`,
  );
  const snapshot = {
    source: pinned,
    identity: stableSourceIdentity('figma-main-file', key),
    revision: '987',
    name: 'Checkout',
    branchOfFileKey: null,
    nodes: [],
  };

  assert.deepEqual(describeSource(snapshot), {
    kind: 'remote',
    name: 'Checkout',
    revision: '987',
    fileKey: key,
    versionId: '987',
    branchOfFileKey: null,
  });

  // Unpinned: the URL selected no version, so the descriptor states none and the
  // version the snapshot was taken at stays in `revision`.
  const unpinned = parseRemoteSource(`https://www.figma.com/design/${key}/Checkout`);
  assert.deepEqual(describeSource({ ...snapshot, source: unpinned }), {
    kind: 'remote',
    name: 'Checkout',
    revision: '987',
    fileKey: key,
    versionId: null,
    branchOfFileKey: null,
  });

  // No identity established: a null key, never the key from the URL.
  assert.equal(
    describeSource({ ...snapshot, identity: { kind: 'none' } }).fileKey,
    null,
  );
});

test('a descriptor refuses an identity from the other namespace', () => {
  const key = 'BranchKey0000000000006'; // gitleaks:allow (fake file key of the test)
  const remote = parseRemoteSource(`https://www.figma.com/design/${key}/Checkout`);

  rejects(
    () =>
      describeSource({
        source: remote,
        identity: stableSourceIdentity('local-origin-file', key),
        revision: '987',
        name: 'Checkout',
        branchOfFileKey: null,
        nodes: [],
      }),
    'E_INVALID_DOCUMENT',
  );
  rejects(
    () =>
      describeSource(
        localSnapshot({ identity: stableSourceIdentity('figma-main-file', key) }),
      ),
    'E_INVALID_DOCUMENT',
  );
  // A remote identity that is not a file key would put something else — a path,
  // a credential — where callers read a file key.
  rejects(
    () =>
      describeSource({
        source: remote,
        identity: stableSourceIdentity('figma-main-file', '/tmp/not-a-key.fig'),
        revision: '987',
        name: 'Checkout',
        branchOfFileKey: null,
        nodes: [],
      }),
    'E_INVALID_DOCUMENT',
  );
  rejects(() => describeSource(localSnapshot({ revision: '' })), 'E_INVALID_DOCUMENT');
  rejects(
    () => describeSource(localSnapshot({ name: '/tmp/machine-local/before.fig' })),
    'E_INVALID_DOCUMENT',
  );
  // A Windows path reaches a POSIX reader with its own separator.
  rejects(
    () =>
      describeSource(
        localSnapshot({
          source: { kind: 'local', path: 'C:\\Users\\u\\before.fig' },
          name: 'C:\\Users\\u\\before.fig',
        }),
      ),
    'E_INVALID_DOCUMENT',
  );

  // A path that names no location is a file name, and a `.fig` opened by a bare
  // name in the working directory legitimately falls back to exactly that name.
  assert.equal(
    describeSource(
      localSnapshot({ source: { kind: 'local', path: 'Checkout' }, name: 'Checkout' }),
    ).name,
    'Checkout',
  );
});
