import assert from 'node:assert/strict';
import test from 'node:test';

import { FigDiffError } from '../src/errors.ts';
import { createInspectDiff } from '../src/inspect/diff.ts';
import {
  INSPECT_INPUT_FIELDS,
  NORMALIZED_NODE_MEMBERS,
  isAvailable,
} from '../src/normalize/model.ts';
import {
  REMOTE_INTERNAL_CATEGORIES,
  classifyRemoteRawField,
  normalizeRemoteDocument,
  remoteRawFieldCoverage,
} from '../src/normalize/remote.ts';
import {
  INSPECT_PROJECTION_FEATURES,
  PUBLIC_NODE_TYPES,
} from '../src/normalize/registry.ts';
import { parseRemoteSource, sameSourceIdentity } from '../src/sources/ref.ts';
import { describeSource } from '../src/sources/snapshot.ts';

// Spec-v2 §3.1 and §3.2, the REST adapter. Every fixture below is a committed
// JSON response body in the shape `GET /v1/files/:key` returns, so the whole file
// runs without the network, without a token and without `_examples/*.fig`.

const FILE_KEY = 'AbC123fileKey';
const VERSION_ID = '1000000000000000130';

/** One `RemoteFileResponse`, as `remote/client.ts` hands it over. */
function response(document, body = {}) {
  const responseBody = {
    name: 'Checkout',
    version: VERSION_ID,
    document,
    components: {},
    componentSets: {},
    styles: {},
    ...body,
  };
  return {
    fileKey: FILE_KEY,
    branchOfFileKey:
      responseBody.mainFileKey === undefined || responseBody.mainFileKey === FILE_KEY
        ? null
        : responseBody.mainFileKey,
    versionId: VERSION_ID,
    name: 'Checkout',
    schemaVersion: 0,
    lastModified: '2026-08-11T09:00:00Z',
    editorType: 'figma',
    requestShape: 'v1/files/:key',
    sha256: 'a'.repeat(64),
    body: responseBody,
  };
}

/** A document root with one page and the given children on it. */
function pageWith(children) {
  return {
    id: '0:0',
    name: 'Document',
    type: 'DOCUMENT',
    children: [{ id: '0:1', name: 'Page 1', type: 'CANVAS', children }],
  };
}

function nodeById(snapshot, id) {
  const node = snapshot.nodes.find((entry) => entry.id === id);
  assert.ok(node !== undefined, `node ${id} is not in the snapshot`);
  return node;
}

function propertiesOf(snapshot, id) {
  const { componentProperties } = nodeById(snapshot, id);
  assert.equal(
    componentProperties.state,
    'value',
    `properties of ${id} are ${JSON.stringify(componentProperties)}`,
  );
  return componentProperties.value;
}

function inputOf(snapshot, id) {
  return nodeById(snapshot, id).inspectInput;
}

function featuresOf(snapshot, id) {
  return nodeById(snapshot, id).projectionEvidence.map((record) => record.feature);
}

function fingerprintOf(snapshot, id, feature) {
  const record = nodeById(snapshot, id).projectionEvidence.find(
    (entry) => entry.feature === feature,
  );
  assert.ok(record !== undefined, `${feature} evidence is missing from ${id}`);
  return record.fingerprint;
}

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

const ABSENT = { state: 'absent' };
const NOT_IN_SOURCE_FORMAT = {
  state: 'unavailable',
  reason: 'not-in-source-format',
};

function value(of) {
  return { state: 'value', value: of };
}

// --- structure -------------------------------------------------------------

/**
 * One document exercising every structural rule at once: two pages, a record
 * that is not a scene node between them, and the two raw spellings the registry
 * renames.
 */
function structureDocument() {
  return {
    id: '0:0',
    name: 'Document',
    type: 'DOCUMENT',
    children: [
      {
        id: '0:1',
        name: 'Page 1',
        type: 'CANVAS',
        children: [
          {
            id: '1:1',
            name: 'Card',
            type: 'FRAME',
            children: [
              { id: '1:2', name: 'Title', type: 'TEXT', characters: 'Hello' },
              { id: '1:3', name: 'Background', type: 'RECTANGLE' },
            ],
          },
          {
            id: '2:1',
            name: 'Button',
            type: 'COMPONENT_SET',
            children: [{ id: '2:2', name: 'Size=Large', type: 'COMPONENT' }],
          },
          // Not a layer: it is skipped together with its subtree and does not
          // consume a child index, exactly as a `.fig` variable collection does.
          {
            id: '9:1',
            name: 'Collection',
            type: 'VARIABLE_SET',
            children: [{ id: '9:2', name: 'Brand', type: 'VARIABLE' }],
          },
          { id: '3:1', name: 'Star', type: 'REGULAR_POLYGON' },
        ],
      },
      { id: '0:4', name: 'Page 2', type: 'CANVAS', children: [] },
    ],
  };
}

test('a REST document becomes layers in document order', () => {
  const snapshot = normalizeRemoteDocument(response(structureDocument()));

  assert.deepEqual(
    snapshot.nodes.map((node) => [node.id, node.type, node.childIndex]),
    [
      ['0:0', 'DOCUMENT', 0],
      ['0:1', 'PAGE', 0],
      ['1:1', 'FRAME', 0],
      ['1:2', 'TEXT', 0],
      ['1:3', 'RECTANGLE', 1],
      ['2:1', 'COMPONENT_SET', 1],
      ['2:2', 'COMPONENT', 0],
      // The variable collection is not a layer, so the polygon is the third
      // child of the page rather than the fourth.
      ['3:1', 'POLYGON', 2],
      ['0:4', 'PAGE', 1],
    ],
  );

  assert.equal(nodeById(snapshot, '1:1').parentId, '0:1');
  assert.equal(nodeById(snapshot, '0:0').parentId, null);
  assert.deepEqual(nodeById(snapshot, '1:2').breadcrumb, [
    'Document',
    'Page 1',
    'Card',
    'Title',
  ]);

  const ids = snapshot.nodes.map((node) => node.id);
  for (const skipped of ['9:1', '9:2']) {
    assert.ok(!ids.includes(skipped), `${skipped} became a layer`);
  }
});

test('the snapshot states the version as its revision and the file name', () => {
  const snapshot = normalizeRemoteDocument(response(structureDocument()));

  assert.equal(snapshot.revision, VERSION_ID);
  assert.equal(snapshot.name, 'Checkout');
  // No `SourceRef` was given, so the canonical URL of the file stands in for it
  // and carries no pinned version.
  assert.deepEqual(snapshot.source, {
    kind: 'remote',
    url: `https://www.figma.com/design/${FILE_KEY}`,
    fileKey: FILE_KEY,
  });

  assert.deepEqual(describeSource(snapshot), {
    kind: 'remote',
    name: 'Checkout',
    revision: VERSION_ID,
    fileKey: FILE_KEY,
    // An unpinned comparison states its version in `revision`, not here.
    versionId: null,
    branchOfFileKey: null,
  });
});

test('a pinned source keeps its version id in the descriptor', () => {
  const source = parseRemoteSource(
    `https://www.figma.com/design/${FILE_KEY}/Checkout?version-id=${VERSION_ID}&node-id=1-2`,
  );
  const snapshot = normalizeRemoteDocument(response(structureDocument()), source);

  assert.deepEqual(snapshot.source, source);
  assert.equal(describeSource(snapshot).versionId, VERSION_ID);
});

test('a branch snapshot keeps its own identity and only response-proven parentage', () => {
  const main = 'MainFile123';
  const branch = 'BranchFile456';
  const source = parseRemoteSource(
    `https://www.figma.com/design/${main}/branch/${branch}/Exploration`,
  );
  const snapshot = normalizeRemoteDocument(
    { ...response(structureDocument(), { mainFileKey: main }), fileKey: branch },
    source,
  );
  assert.equal(snapshot.identity.value, branch);
  assert.equal(snapshot.branchOfFileKey, main);
  assert.deepEqual(describeSource(snapshot), {
    kind: 'remote', name: 'Checkout', revision: VERSION_ID, fileKey: branch,
    versionId: null, branchOfFileKey: main,
  });

  rejects(
    () => normalizeRemoteDocument(
      { ...response(structureDocument(), { mainFileKey: 'DifferentMain' }), fileKey: branch },
      source,
    ),
    'E_REMOTE_URL',
  );
});

test('a source and a response of different files are not paired', () => {
  const other = parseRemoteSource('https://www.figma.com/design/OtherKey999');
  rejects(
    () => normalizeRemoteDocument(response(structureDocument()), other),
    'E_USAGE',
  );
});

// `describeSource` takes `versionId` from the ref and `revision` from the
// response, so an unchecked pair publishes a descriptor contradicting itself.
// It is the reachable mistake: `resolveVersionRange` on a pinned URL returns a
// `before` the pin does not name.
test('a pinned source and a response of another version are not paired', () => {
  const pinned = parseRemoteSource(
    `https://www.figma.com/design/${FILE_KEY}/Checkout?version-id=999999`,
  );
  const error = rejects(
    () => normalizeRemoteDocument(response(structureDocument()), pinned),
    'E_USAGE',
  );
  assert.match(error.message, /pinned to version "999999"/);

  // An unpinned ref names no version, so it pairs with any response.
  const unpinned = parseRemoteSource(
    `https://www.figma.com/design/${FILE_KEY}/Checkout`,
  );
  assert.equal(
    normalizeRemoteDocument(response(structureDocument()), unpinned).revision,
    VERSION_ID,
  );
});

test('a response naming something that cannot be a file key is E_PARSE', () => {
  // The key becomes both `identity.value` and, through the canonical URL, the
  // `fileKey` of `source`. Without this check `"a/b"` would produce a snapshot
  // whose two members name different files, and `".."` would surface as
  // `E_REMOTE_URL` — a URL error raised by a normalizer that was handed no URL.
  for (const fileKey of ['a/b', '', '..', 'a?b', 'a b', 'key#1']) {
    const one = { ...response(structureDocument()), fileKey };
    const error = rejects(() => normalizeRemoteDocument(one), 'E_PARSE');
    assert.match(error.message, /cannot be a Figma main file key/);
  }

  // And nothing beyond the character set is required of a real key.
  const short = { ...response(structureDocument()), fileKey: 'a' };
  assert.equal(normalizeRemoteDocument(short).identity.value, 'a');
  assert.equal(normalizeRemoteDocument(short).source.fileKey, 'a');
});

test('remote identity is the main file key and stays in its namespace', () => {
  const snapshot = normalizeRemoteDocument(response(structureDocument()));

  assert.deepEqual(snapshot.identity, {
    kind: 'stable',
    namespace: 'figma-main-file',
    value: FILE_KEY,
  });

  // Spec-v2 §3.1: the same value in the namespace of a local `.fig` is not the
  // same source, however similar the two look.
  assert.equal(
    sameSourceIdentity(snapshot.identity, {
      kind: 'stable',
      namespace: 'local-origin-file',
      value: FILE_KEY,
    }),
    false,
  );
});

test('normalizing the same response twice produces the same snapshot', () => {
  const one = response(structureDocument());
  const before = JSON.stringify(one.body);

  assert.deepEqual(
    normalizeRemoteDocument(one),
    normalizeRemoteDocument(response(structureDocument())),
  );
  // The response is input, not scratch space.
  assert.equal(JSON.stringify(one.body), before);
});

test('an unknown raw node type is refused rather than guessed', () => {
  rejects(
    () =>
      normalizeRemoteDocument(
        response(pageWith([{ id: '1:1', name: 'New', type: 'HOLOGRAM' }])),
      ),
    'E_UNSUPPORTED_VALUE',
  );
});

test('a malformed document is a parse error, not a partial snapshot', () => {
  const cases = [
    response(pageWith([{ id: '1:1', name: 'No type' }])),
    response(pageWith([{ name: 'No id', type: 'FRAME' }])),
    // The same node twice would silently overwrite one of them later.
    response(
      pageWith([
        { id: '1:1', name: 'One', type: 'FRAME' },
        { id: '1:1', name: 'Two', type: 'FRAME' },
      ]),
    ),
    response(undefined, { document: 'not an object' }),
    // A root that is a record but not a layer: everything below it would be
    // walked as if it were one.
    response({ id: '0:0', name: 'Collection', type: 'VARIABLE_SET' }),
    // A component property definition that is not an object, and one that
    // states no type: neither can be read, and neither is guessed at.
    response(
      pageWith([
        {
          id: '1:1',
          name: 'Card',
          type: 'COMPONENT',
          componentPropertyDefinitions: { 'Show#1:1': 'not an object' },
        },
      ]),
    ),
    response(pageWith([{ id: '1:2', name: 'Bad opacity', type: 'FRAME', opacity: '1' }])),
    response(
      pageWith([
        {
          id: '1:3',
          name: 'Bad fills',
          type: 'RECTANGLE',
          fills: [{ type: 'SOLID', color: { r: 1, g: 0, b: 0 } }, 42],
        },
      ]),
    ),
    response(pageWith([]), { components: { '1:4': 'not an object' } }),
  ];

  for (const broken of cases) rejects(() => normalizeRemoteDocument(broken), 'E_PARSE');

  rejects(
    () =>
      normalizeRemoteDocument(
        response(
          pageWith([
            {
              id: '1:1',
              name: 'Card',
              type: 'COMPONENT',
              componentPropertyDefinitions: { 'Show#1:1': { defaultValue: true } },
            },
          ]),
        ),
      ),
    'E_UNSUPPORTED_VALUE',
  );
});

test('a raw enum that is not a string is refused, not coerced', () => {
  // `readEnum` sees a number where an enum name belongs. Naming its type rather
  // than its value keeps a hostile value out of the message.
  for (const [field, holder] of [
    ['blendMode', {}],
    ['layoutMode', {}],
    ['scaleMode', { fills: [{ type: 'IMAGE', imageRef: 'r' }] }],
  ]) {
    const node = {
      id: '1:1',
      name: 'Card',
      type: 'FRAME',
      children: [],
      ...holder,
    };
    if (field === 'scaleMode') node.fills[0].scaleMode = 7;
    else node[field] = 7;

    const error = rejects(
      () => normalizeRemoteDocument(response(pageWith([node]))),
      'E_UNSUPPORTED_VALUE',
    );
    assert.match(error.message, /is number rather than an enum name/);
  }
});

// --- definition keys -------------------------------------------------------

/**
 * A component set defining all four REST property types, one of its variants, the
 * component a swap points at, and an instance overriding three of them.
 */
function componentResponse(extraChildren = [], extraProperties = {}) {
  const document = pageWith([
    { id: '3:1', name: 'Icon', type: 'COMPONENT', children: [] },
    {
      id: '2:1',
      name: 'Button',
      type: 'COMPONENT_SET',
      componentPropertyDefinitions: {
        Size: {
          type: 'VARIANT',
          defaultValue: 'Large',
          variantOptions: ['Large', 'Small'],
        },
        'Icon#5:2': { type: 'BOOLEAN', defaultValue: true },
        'Label#5:3': { type: 'TEXT', defaultValue: 'Click' },
        'Start#5:4': { type: 'INSTANCE_SWAP', defaultValue: '3:1' },
      },
      children: [
        // A variant states its values only in its name, which §3.2 forbids
        // splitting, and REST gives it no definitions of its own.
        { id: '2:2', name: 'Size=Large', type: 'COMPONENT', children: [] },
      ],
    },
    {
      id: '4:1',
      name: 'Primary',
      type: 'INSTANCE',
      componentId: '2:2',
      componentProperties: {
        Size: { type: 'VARIANT', value: 'Large' },
        'Icon#5:2': { type: 'BOOLEAN', value: false },
        'Start#5:4': { type: 'INSTANCE_SWAP', value: '3:1' },
        ...extraProperties,
      },
      children: [],
    },
    { id: '4:9', name: 'Plain', type: 'FRAME', children: [] },
    ...extraChildren,
  ]);

  return response(document, {
    components: {
      '3:1': { key: 'icon-key', name: 'Icon', remote: false },
      '2:2': {
        key: 'variant-key',
        name: 'Size=Large',
        componentSetId: '2:1',
        remote: false,
      },
    },
    componentSets: { '2:1': { key: 'set-key', name: 'Button', remote: false } },
  });
}

test('definitionKey comes from the maps and belongs to definition nodes only', () => {
  const snapshot = normalizeRemoteDocument(
    componentResponse([
      // A component the response describes in no map at all.
      { id: '3:2', name: 'Undescribed', type: 'COMPONENT', children: [] },
    ]),
  );

  assert.deepEqual(nodeById(snapshot, '2:1').definitionKey, value('set-key'));
  assert.deepEqual(nodeById(snapshot, '2:2').definitionKey, value('variant-key'));
  assert.deepEqual(nodeById(snapshot, '3:1').definitionKey, value('icon-key'));
  // Figma still gives it a key, so the key cannot be determined from this
  // response rather than being absent.
  assert.deepEqual(nodeById(snapshot, '3:2').definitionKey, NOT_IN_SOURCE_FORMAT);
  // The component an instance points at is provenance, not the identity of the
  // instance, so `componentId` never reaches this field.
  assert.deepEqual(nodeById(snapshot, '4:1').definitionKey, ABSENT);
  assert.deepEqual(nodeById(snapshot, '4:9').definitionKey, ABSENT);
  assert.ok(!JSON.stringify(nodeById(snapshot, '4:1')).includes('2:2'));
});

// --- component properties --------------------------------------------------

test('a component set uses the stable fallback because a REST map states no order', () => {
  const properties = propertiesOf(
    normalizeRemoteDocument(componentResponse()),
    '2:1',
  );

  assert.deepEqual(
    properties.map((entry) => [entry.sourceKey, entry.displayName, entry.type, entry.order]),
    [
      // The generated suffix stays in the key and never in the display name.
      ['Icon#5:2', 'Icon', 'boolean', 0],
      ['Label#5:3', 'Label', 'text', 1],
      ['Size', 'Size', 'variant', 2],
      ['Start#5:4', 'Start', 'instance-swap', 3],
    ],
  );

  const size = properties.find((entry) => entry.type === 'variant');
  const icon = properties.find((entry) => entry.type === 'boolean');
  const label = properties.find((entry) => entry.type === 'text');
  const start = properties.find((entry) => entry.type === 'instance-swap');
  assert.deepEqual(size.value, value('Large'));
  assert.deepEqual(icon.value, value(true));
  assert.deepEqual(label.value, value('Click'));
  // The swap default is a node id in the response and a name here.
  assert.deepEqual(start.value, value('Icon'));
  assert.deepEqual(start.valueKey, value('icon-key'));
  for (const entry of [size, icon, label]) {
    assert.deepEqual(entry.valueKey, ABSENT);
  }
});

test('an instance states the values it carries in stable fallback order', () => {
  const properties = propertiesOf(
    normalizeRemoteDocument(componentResponse()),
    '4:1',
  );

  assert.deepEqual(
    properties.map((entry) => [entry.displayName, entry.type, entry.value]),
    [
      ['Icon', 'boolean', value(false)],
      // From the property REST states, not from the string `Size=Large`.
      ['Size', 'variant', value('Large')],
      ['Start', 'instance-swap', value('Icon')],
    ],
  );
  assert.deepEqual(properties[2].valueKey, value('icon-key'));
});

test('reordering REST property-map members does not change normalized order', () => {
  const first = componentResponse();
  const reordered = structuredClone(first);
  const page = reordered.body.document.children[0];
  const set = page.children.find((node) => node.id === '2:1');
  const instance = page.children.find((node) => node.id === '4:1');
  set.componentPropertyDefinitions = Object.fromEntries(
    Object.entries(set.componentPropertyDefinitions).reverse(),
  );
  instance.componentProperties = Object.fromEntries(
    Object.entries(instance.componentProperties).reverse(),
  );

  const before = normalizeRemoteDocument(first);
  const after = normalizeRemoteDocument(reordered);
  assert.deepEqual(propertiesOf(after, '2:1'), propertiesOf(before, '2:1'));
  assert.deepEqual(propertiesOf(after, '4:1'), propertiesOf(before, '4:1'));
});

test('an instance-swap value is a name and a key, never a raw node id', () => {
  const snapshot = normalizeRemoteDocument(
    componentResponse([], {
      // The swap points outside the response, e.g. at another library.
      'Start#5:4': { type: 'INSTANCE_SWAP', value: '9:9' },
    }),
  );

  const properties = propertiesOf(snapshot, '4:1');
  const swap = properties.find((entry) => entry.type === 'instance-swap');
  assert.deepEqual(swap.value, NOT_IN_SOURCE_FORMAT);
  assert.deepEqual(swap.valueKey, NOT_IN_SOURCE_FORMAT);
  assert.ok(!JSON.stringify(properties).includes('9:9'));
});

test('a property bound to a variable is unresolved, not a plausible value', () => {
  const snapshot = normalizeRemoteDocument(
    componentResponse([], {
      'Label#5:3': {
        type: 'TEXT',
        value: 'Buy',
        boundVariables: { value: { type: 'VARIABLE_ALIAS', id: 'VariableID:1:2' } },
      },
    }),
  );

  const label = propertiesOf(snapshot, '4:1').find(
    (entry) => entry.displayName === 'Label',
  );
  assert.deepEqual(label.value, {
    state: 'unavailable',
    reason: 'unresolved-variable',
  });
  assert.deepEqual(label.valueKey, ABSENT);
});

/**
 * A slot definition and an assignment, in the shape the live API answers with
 * (observed 2026-08-14): the pinned REST spec declares no `SLOT`, so this shape
 * is fixture evidence. The sentinel spells both guid halves as signed `-1`.
 */
function slotResponse(slotValue) {
  return response(
    pageWith([
      {
        id: '2:1',
        name: 'Card',
        type: 'COMPONENT_SET',
        componentPropertyDefinitions: {
          'Slot#9148:3': {
            type: 'SLOT',
            defaultValue: { guid: { sessionID: -1, localID: -1 } },
            preferredValues: [],
          },
        },
        children: [
          { id: '2:2', name: 'State=Default', type: 'COMPONENT', children: [] },
        ],
      },
      {
        id: '4:1',
        name: 'Card',
        type: 'INSTANCE',
        componentId: '2:2',
        componentProperties: {
          'Slot#9148:3': { type: 'SLOT', value: slotValue, preferredValues: [] },
        },
        children: [
          // The slot content itself: a node below the instance that names it.
          { id: '10479:1171', name: 'Slot Content', type: 'FRAME', children: [] },
        ],
      },
    ]),
  );
}

test('a slot property is typed, and its content is a name, never a raw guid', () => {
  const snapshot = normalizeRemoteDocument(
    slotResponse({ guid: { sessionID: 10479, localID: 1171 } }),
  );

  const [definition] = propertiesOf(snapshot, '2:1');
  assert.deepEqual(
    [definition.sourceKey, definition.displayName, definition.type],
    ['Slot#9148:3', 'Slot', 'slot'],
  );
  // The empty-slot sentinel is a proved absence of content, not a reference
  // that failed to resolve.
  assert.deepEqual(definition.value, ABSENT);
  assert.deepEqual(definition.valueKey, ABSENT);

  // Real content resolves to the name of a node the top-down walk has not
  // reached yet when the property is read, so the whole tree decides.
  const [assigned] = propertiesOf(snapshot, '4:1');
  assert.deepEqual(assigned.value, value('Slot Content'));
  assert.deepEqual(assigned.valueKey, ABSENT);
  assert.ok(!JSON.stringify(assigned).includes('10479:1171'));
});

test('both integer spellings of the empty-slot sentinel are the same absence', () => {
  // The file format stores both guid halves as 2^32 - 1 and the live response
  // spells the same bit pattern as signed -1; either way it is a sentinel.
  for (const half of [-1, 4294967295]) {
    const snapshot = normalizeRemoteDocument(
      slotResponse({ guid: { sessionID: half, localID: half } }),
    );
    const [assigned] = propertiesOf(snapshot, '4:1');
    assert.deepEqual(assigned.value, ABSENT);
  }
});

test('slot content the response does not name stays unavailable, never a guid', () => {
  // A reference at nothing in this response, e.g. a node of another version.
  const dangling = normalizeRemoteDocument(
    slotResponse({ guid: { sessionID: 99, localID: 7 } }),
  );
  const [unresolved] = propertiesOf(dangling, '4:1');
  assert.deepEqual(unresolved.value, NOT_IN_SOURCE_FORMAT);
  assert.ok(!JSON.stringify(unresolved).includes('99:7'));

  // A response that states no value at all leaves the content undeterminable:
  // claiming an empty slot there would be a guessed default.
  const unstated = normalizeRemoteDocument(slotResponse(undefined));
  const [missing] = propertiesOf(unstated, '4:1');
  assert.deepEqual(missing.value, NOT_IN_SOURCE_FORMAT);
});

test('a malformed slot content reference is E_PARSE', () => {
  for (const slotValue of [
    '3:1',
    true,
    {},
    { guid: 'not an object' },
    { guid: {} },
    { guid: { sessionID: '10479', localID: '1171' } },
    { guid: { sessionID: 1.5, localID: 2 } },
  ]) {
    const error = rejects(
      () => normalizeRemoteDocument(slotResponse(slotValue)),
      'E_PARSE',
    );
    // A wrong `guid` member is reported by the shared object reader; every
    // other shape is named as slot content.
    assert.match(error.message, /slot content|field "guid" is not an object/);
  }
});

test('a name of the form "A=B, C=D" is a name and nothing else', () => {
  const snapshot = normalizeRemoteDocument(componentResponse());

  const variant = nodeById(snapshot, '2:2');
  assert.equal(variant.name, 'Size=Large');
  // Nothing was split out of the name: this response states no property
  // metadata for the variant itself.
  assert.deepEqual(variant.componentProperties, NOT_IN_SOURCE_FORMAT);
  // Properties do not apply to a plain frame at all.
  assert.deepEqual(nodeById(snapshot, '4:9').componentProperties, ABSENT);
});

test('a component that states an empty definition map has no properties', () => {
  const snapshot = normalizeRemoteDocument(
    response(
      pageWith([
        {
          id: '3:3',
          name: 'Bare',
          type: 'COMPONENT',
          componentPropertyDefinitions: {},
          children: [],
        },
      ]),
    ),
  );

  // Stated and empty is a component without properties; stated nowhere is a
  // component this response says nothing about.
  assert.deepEqual(nodeById(snapshot, '3:3').componentProperties, value([]));
});

test('properties sharing a display name stay separate on one node', () => {
  const snapshot = normalizeRemoteDocument(
    response(
      pageWith([
        {
          id: '3:4',
          name: 'Card',
          type: 'COMPONENT',
          componentPropertyDefinitions: {
            'Icon#5:1': { type: 'BOOLEAN', defaultValue: true },
            'Icon#5:2': { type: 'TEXT', defaultValue: 'star' },
          },
          children: [],
        },
      ]),
    ),
  );

  assert.deepEqual(
    propertiesOf(snapshot, '3:4').map((entry) => [
      entry.sourceKey,
      entry.displayName,
      entry.type,
      entry.order,
    ]),
    [
      ['Icon#5:1', 'Icon', 'boolean', 0],
      ['Icon#5:2', 'Icon', 'text', 1],
    ],
  );
});

test('a hash a person typed into a property name survives', () => {
  const snapshot = normalizeRemoteDocument(
    response(
      pageWith([
        {
          id: '3:5',
          name: 'Tagged',
          type: 'COMPONENT',
          componentPropertyDefinitions: {
            'Issue #42#7:1': { type: 'TEXT', defaultValue: 'x' },
            'Rank #1': { type: 'VARIANT', defaultValue: 'first' },
          },
          children: [],
        },
      ]),
    ),
  );

  assert.deepEqual(
    propertiesOf(snapshot, '3:5').map((entry) => entry.displayName),
    // Only a trailing generated `#<number>:<number>` is removed, and never from
    // a variant property.
    ['Issue #42', 'Rank #1'],
  );
});

test('an unknown component property type is refused rather than guessed', () => {
  rejects(
    () =>
      normalizeRemoteDocument(
        response(
          pageWith([
            {
              id: '3:6',
              name: 'Odd',
              type: 'COMPONENT',
              componentPropertyDefinitions: {
                Mystery: { type: 'COLOR', defaultValue: 'red' },
              },
              children: [],
            },
          ]),
        ),
      ),
    'E_UNSUPPORTED_VALUE',
  );
});

// --- text ------------------------------------------------------------------

test('text belongs to text layers and is stated as the response has it', () => {
  const snapshot = normalizeRemoteDocument(
    response(
      pageWith([
        { id: '1:1', name: 'Title', type: 'TEXT', characters: 'Hello' },
        { id: '1:2', name: 'Empty', type: 'TEXT', characters: '' },
        { id: '1:3', name: 'No characters', type: 'TEXT' },
        { id: '1:4', name: 'Card', type: 'FRAME', children: [] },
      ]),
    ),
  );

  assert.deepEqual(nodeById(snapshot, '1:1').text, value('Hello'));
  // An empty string is a value; only a missing field is an absence of one.
  assert.deepEqual(nodeById(snapshot, '1:2').text, value(''));
  assert.deepEqual(nodeById(snapshot, '1:3').text, NOT_IN_SOURCE_FORMAT);
  assert.deepEqual(nodeById(snapshot, '1:4').text, ABSENT);
});

test('every type the surface gives characters keeps its text', () => {
  // `characters` is required on `TypePropertiesTrait` (TEXT),
  // `TextPathPropertiesTrait` (TEXT_PATH) and `HasTextSublayerTrait`
  // (TABLE_CELL, STICKY, SHAPE_WITH_TEXT, CONNECTOR) of the pinned surface, so
  // `absent` on any of them would be a proved absence the response contradicts —
  // and the whole content of a sticky would be dropped.
  const snapshot = normalizeRemoteDocument(
    response(
      pageWith([
        { id: '1:1', name: 'Note', type: 'STICKY', characters: 'Ship Friday' },
        { id: '1:2', name: 'Cell', type: 'TABLE_CELL', characters: 'Total' },
        { id: '1:3', name: 'Shape', type: 'SHAPE_WITH_TEXT', characters: 'Start' },
        { id: '1:4', name: 'Arrow', type: 'CONNECTOR', characters: 'then' },
        { id: '1:5', name: 'Curved', type: 'TEXT_PATH', characters: 'Around' },
        // Text-bearing, but this response says nothing: unavailable, not absent.
        { id: '1:6', name: 'Silent', type: 'STICKY' },
        // Nothing in the surface gives a rectangle characters.
        { id: '1:7', name: 'Box', type: 'RECTANGLE' },
      ]),
    ),
  );

  assert.deepEqual(nodeById(snapshot, '1:1').text, value('Ship Friday'));
  assert.deepEqual(nodeById(snapshot, '1:2').text, value('Total'));
  assert.deepEqual(nodeById(snapshot, '1:3').text, value('Start'));
  assert.deepEqual(nodeById(snapshot, '1:4').text, value('then'));
  assert.deepEqual(nodeById(snapshot, '1:5').text, value('Around'));
  assert.deepEqual(nodeById(snapshot, '1:6').text, NOT_IN_SOURCE_FORMAT);
  assert.deepEqual(nodeById(snapshot, '1:7').text, ABSENT);

  // `style` is required on the two typography traits and on neither of the
  // text-sublayer types, whose typography belongs to the sublayer.
  assert.deepEqual(inputOf(snapshot, '1:5').typography, NOT_IN_SOURCE_FORMAT);
  assert.deepEqual(inputOf(snapshot, '1:1').typography, ABSENT);
});

// --- Inspect input ---------------------------------------------------------

function solidPaint(r, g, b, extra = {}) {
  return {
    type: 'SOLID',
    color: { r, g, b, a: 1 },
    opacity: 1,
    visible: true,
    blendMode: 'NORMAL',
    ...extra,
  };
}

const GRADIENT_PAINT = {
  type: 'GRADIENT_LINEAR',
  opacity: 0.5,
  visible: true,
  blendMode: 'NORMAL',
  gradientHandlePositions: [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 0, y: 1 },
  ],
  gradientStops: [
    { position: 0, color: { r: 1, g: 0, b: 0, a: 1 } },
    { position: 1, color: { r: 0, g: 0, b: 1, a: 0 } },
  ],
};

/**
 * One document carrying every Inspect-relevant shape at once: an auto-layout
 * frame with paints, strokes, radii and effects, a child that fills both axes,
 * one that is positioned absolutely, a rotated rectangle and a text layer.
 */
function inspectResponse(extraChildren = []) {
  return response(
    pageWith([
      {
        id: '1:1',
        name: 'Card',
        type: 'FRAME',
        layoutMode: 'VERTICAL',
        layoutWrap: 'WRAP',
        itemSpacing: 12,
        counterAxisSpacing: 8,
        counterAxisAlignContent: 'SPACE_BETWEEN',
        paddingTop: 4,
        paddingRight: 20,
        paddingBottom: 6,
        paddingLeft: 16,
        primaryAxisAlignItems: 'SPACE_BETWEEN',
        counterAxisAlignItems: 'CENTER',
        layoutSizingHorizontal: 'FIXED',
        layoutSizingVertical: 'HUG',
        constraints: { horizontal: 'LEFT_RIGHT', vertical: 'SCALE' },
        absoluteBoundingBox: { x: 24, y: 32, width: 200, height: 100 },
        minWidth: 100,
        opacity: 0.5,
        visible: true,
        blendMode: 'MULTIPLY',
        clipsContent: true,
        fills: [solidPaint(0, 0.5, 1), GRADIENT_PAINT],
        strokes: [solidPaint(1, 0, 0)],
        strokeWeight: 2,
        strokeAlign: 'INSIDE',
        individualStrokeWeights: { top: 1, right: 2, bottom: 3, left: 4 },
        strokeDashes: [10, 5],
        cornerRadius: 4,
        rectangleCornerRadii: [8, 4, 4, 4],
        cornerSmoothing: 0.6,
        effects: [
          {
            type: 'DROP_SHADOW',
            radius: 4,
            spread: 1,
            offset: { x: 0, y: 2 },
            color: { r: 0, g: 0, b: 0, a: 0.25 },
            blendMode: 'NORMAL',
            visible: true,
          },
        ],
        boundVariables: {
          itemSpacing: { type: 'VARIABLE_ALIAS', id: 'VariableID:1:1' },
          // Not an `InspectInput` field: it becomes evidence rather than a
          // reference to a field it cannot name.
          characters: { type: 'VARIABLE_ALIAS', id: 'VariableID:1:2' },
        },
        explicitVariableModes: { 'VariableCollectionId:1:3': '1:0' },
        children: [
          {
            id: '1:2',
            name: 'Filled',
            type: 'FRAME',
            layoutSizingHorizontal: 'FILL',
            layoutSizingVertical: 'FILL',
            layoutGrow: 1,
            layoutAlign: 'STRETCH',
            absoluteBoundingBox: { x: 40, y: 36, width: 164, height: 40 },
            fills: [],
            children: [],
          },
          {
            id: '1:3',
            name: 'Rotated',
            type: 'RECTANGLE',
            rotation: 0.5,
            absoluteBoundingBox: { x: 40, y: 80, width: 60, height: 60 },
            layoutPositioning: 'ABSOLUTE',
            fills: [solidPaint(1, 1, 1)],
          },
          {
            id: '1:4',
            name: 'Title',
            type: 'TEXT',
            characters: 'Hello',
            absoluteBoundingBox: { x: 40, y: 140, width: 100, height: 24 },
            layoutSizingHorizontal: 'HUG',
            layoutSizingVertical: 'HUG',
            fills: [solidPaint(0, 0, 0)],
            style: {
              fontFamily: 'Inter',
              fontStyle: 'Semi Bold',
              fontWeight: 600,
              fontSize: 16,
              lineHeightUnit: 'PIXELS',
              lineHeightPx: 24,
              letterSpacing: 0.5,
              textCase: 'UPPER',
              textDecoration: 'UNDERLINE',
              textAlignHorizontal: 'CENTER',
              textAlignVertical: 'CENTER',
              textAutoResize: 'HEIGHT',
              paragraphSpacing: 8,
              textTruncation: 'ENDING',
              maxLines: 2,
            },
            characterStyleOverrides: [0, 1, 1],
            styleOverrideTable: { 1: { fontSize: 24 } },
          },
        ],
      },
      ...extraChildren,
    ]),
  );
}

test('auto layout, padding and alignment become one typed layout value', () => {
  const input = inputOf(normalizeRemoteDocument(inspectResponse()), '1:1');

  assert.deepEqual(input.layout, {
    state: 'value',
    value: {
      mode: 'vertical',
      wrap: 'wrap',
      itemSpacing: 12,
      counterAxisSpacing: 8,
      padding: { top: 4, right: 20, bottom: 6, left: 16 },
      primaryAxisAlign: 'space-between',
      counterAxisAlign: 'center',
      counterAxisAlignContent: { state: 'value', value: 'space-between' },
    },
  });
});

test('a layout container without auto layout states mode none', () => {
  const snapshot = normalizeRemoteDocument(
    response(
      pageWith([
        { id: '1:1', name: 'Plain', type: 'FRAME', children: [] },
        { id: '1:2', name: 'Shape', type: 'RECTANGLE' },
      ]),
    ),
  );

  // Silence is the documented default of `layoutMode`, not an unknown.
  assert.equal(inputOf(snapshot, '1:1').layout.value.mode, 'none');
  // Auto layout cannot apply to a rectangle at all.
  assert.deepEqual(inputOf(snapshot, '1:2').layout, ABSENT);
});

test('sizing is the resolved mode of each axis and states fill', () => {
  const snapshot = normalizeRemoteDocument(inspectResponse());

  assert.deepEqual(inputOf(snapshot, '1:1').sizing, {
    state: 'value',
    value: {
      horizontal: 'fixed',
      vertical: 'hug',
      grow: null,
      align: null,
      positioning: 'auto',
    },
  });
  assert.deepEqual(inputOf(snapshot, '1:2').sizing, {
    state: 'value',
    value: {
      horizontal: 'fill',
      vertical: 'fill',
      grow: 1,
      align: 'stretch',
      positioning: 'auto',
    },
  });
  assert.equal(inputOf(snapshot, '1:3').sizing.value.positioning, 'absolute');
});

test('a stack child states the resolved default of grow and align', () => {
  const snapshot = normalizeRemoteDocument(
    inspectResponse([
      { id: '9:1', name: 'Loose', type: 'RECTANGLE' },
    ]),
  );

  // A direct child of a stack that states neither field. REST reports `0` and
  // `INHERIT` on such a child and the `.fig` omits both, so both adapters
  // resolve the same documented default instead of passing raw presence through.
  const child = inputOf(snapshot, '1:4').sizing.value;
  assert.equal(child.grow, 0);
  assert.equal(child.align, 'inherit');

  // Outside a stack neither field states anything, which is what REST means by
  // “ignored otherwise”.
  const loose = inputOf(snapshot, '9:1').sizing.value;
  assert.equal(loose.grow, null);
  assert.equal(loose.align, null);
});

test('the older per-axis sizing modes fill the gap the newer fields leave', () => {
  const snapshot = normalizeRemoteDocument(
    response(
      pageWith([
        {
          id: '1:1',
          name: 'Legacy',
          type: 'FRAME',
          layoutMode: 'HORIZONTAL',
          primaryAxisSizingMode: 'AUTO',
          counterAxisSizingMode: 'FIXED',
          children: [],
        },
      ]),
    ),
  );

  const { horizontal, vertical } = inputOf(snapshot, '1:1').sizing.value;
  assert.deepEqual([horizontal, vertical], ['hug', 'fixed']);
});

test('constraints name the end of an axis, not the edge REST pins to', () => {
  const snapshot = normalizeRemoteDocument(inspectResponse());

  assert.deepEqual(inputOf(snapshot, '1:1').constraints, {
    state: 'value',
    value: { horizontal: 'stretch', vertical: 'scale' },
  });
  // The documented default of both axes.
  assert.deepEqual(inputOf(snapshot, '1:4').constraints, {
    state: 'value',
    value: { horizontal: 'min', vertical: 'min' },
  });
});

test('size follows from the bounding box only while the node is unrotated', () => {
  const snapshot = normalizeRemoteDocument(inspectResponse());

  assert.deepEqual(inputOf(snapshot, '1:1').absoluteBounds, {
    state: 'value',
    value: { x: 24, y: 32, width: 200, height: 100 },
  });
  assert.deepEqual(inputOf(snapshot, '1:1').size, value({ x: 200, y: 100 }));
  // The bounding box of a rotated node is the box around it, which is a
  // different rectangle from its size.
  assert.deepEqual(inputOf(snapshot, '1:3').size, NOT_IN_SOURCE_FORMAT);
  // `geometry=paths` is not requested, so the relative transform never arrives.
  assert.deepEqual(inputOf(snapshot, '1:1').transform, NOT_IN_SOURCE_FORMAT);
});

test('size and transform are read when the response does state them', () => {
  const snapshot = normalizeRemoteDocument(
    response(
      pageWith([
        {
          id: '1:1',
          name: 'Paths',
          type: 'RECTANGLE',
          size: { x: 12, y: 34 },
          relativeTransform: [
            [1, 0, 24],
            [0, 1, 32],
          ],
        },
      ]),
    ),
  );

  assert.deepEqual(inputOf(snapshot, '1:1').size, value({ x: 12, y: 34 }));
  assert.deepEqual(
    inputOf(snapshot, '1:1').transform,
    value({ m00: 1, m01: 0, m02: 24, m10: 0, m11: 1, m12: 32 }),
  );
});

test('bounding-box size fallback does not confuse an ancestor rotation or skew with child dimensions', () => {
  const child = {
    id: '1:2', name: 'Child', type: 'RECTANGLE',
    absoluteBoundingBox: { x: 30, y: 50, width: 80, height: 20 },
  };
  for (const geometry of [
    { rotation: Math.PI / 2 },
    { relativeTransform: [[0, -1, 0], [1, 0, 0]] },
    { relativeTransform: [[1, 0.5, 0], [0, 1, 0]] },
  ]) {
    const parent = {
      id: '1:1', name: 'Parent', type: 'FRAME', ...geometry,
      absoluteBoundingBox: { x: 0, y: 0, width: 100, height: 200 }, children: [child],
    };
    const normalized = normalizeRemoteDocument(response(pageWith([parent])));
    assert.deepEqual(inputOf(normalized, '1:2').size, NOT_IN_SOURCE_FORMAT);
    const explicit = normalizeRemoteDocument(response(pageWith([{ ...parent, children: [{ ...child, size: { x: 20, y: 80 } }] }])));
    assert.deepEqual(inputOf(explicit, '1:2').size, value({ x: 20, y: 80 }));
  }
  const translated = normalizeRemoteDocument(response(pageWith([{
    id: '1:1', name: 'Parent', type: 'FRAME',
    relativeTransform: [[1, 0, 100], [0, 1, 200]], children: [child],
  }])));
  assert.deepEqual(inputOf(translated, '1:2').size, value({ x: 80, y: 20 }));
});

test('paints keep their kind, stops and image reference', () => {
  const snapshot = normalizeRemoteDocument(
    inspectResponse([
      {
        id: '5:1',
        name: 'Photo',
        type: 'RECTANGLE',
        fills: [
          {
            type: 'IMAGE',
            scaleMode: 'STRETCH',
            imageRef: 'b'.repeat(40),
            imageTransform: [
              [1, 0, 0],
              [0, 1, 0],
            ],
            opacity: 1,
            visible: true,
            blendMode: 'NORMAL',
          },
        ],
      },
    ]),
  );

  const fills = inputOf(snapshot, '1:1').fills.value;
  assert.deepEqual(fills[0], {
    kind: 'solid',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    color: { r: 0, g: 0.5, b: 1, a: 1 },
    gradientStops: null,
    gradientTransform: null,
    imageRef: null,
    scaleMode: null,
  });
  assert.equal(fills[1].kind, 'gradient-linear');
  assert.deepEqual(fills[1].gradientStops, [
    { position: 0, color: { r: 1, g: 0, b: 0, a: 1 } },
    { position: 1, color: { r: 0, g: 0, b: 1, a: 0 } },
  ]);
  // REST states three handle positions rather than a matrix, so the typed
  // member stays a non-statement and the geometry becomes evidence.
  assert.equal(fills[1].gradientTransform, null);
  assert.ok(featuresOf(snapshot, '1:1').includes('gradient-paint'));

  const image = inputOf(snapshot, '5:1').fills.value[0];
  // Spec-v2 §4.2: identity is the stable reference, never a signed URL, and the
  // crop the UI shows is spelled `STRETCH`.
  assert.equal(image.imageRef, 'b'.repeat(40));
  assert.equal(image.scaleMode, 'crop');
  assert.ok(featuresOf(snapshot, '5:1').includes('image-paint'));
});

test('no paints, no strokes and no radii are absences, not unavailable values', () => {
  const snapshot = normalizeRemoteDocument(inspectResponse());
  const input = inputOf(snapshot, '1:2');

  // An empty list is the proof that the node has no fill.
  assert.deepEqual(input.fills, ABSENT);
  assert.deepEqual(input.strokes, ABSENT);
  assert.deepEqual(input.cornerRadii, ABSENT);
  assert.deepEqual(input.effects, ABSENT);
  assert.deepEqual(input.typography, ABSENT);
});

test('strokes and corner radii keep every stated weight and corner', () => {
  const input = inputOf(normalizeRemoteDocument(inspectResponse()), '1:1');

  assert.deepEqual(input.strokes.value, {
    paints: [
      {
        kind: 'solid',
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        color: { r: 1, g: 0, b: 0, a: 1 },
        gradientStops: null,
        gradientTransform: null,
        imageRef: null,
        scaleMode: null,
      },
    ],
    weight: 2,
    individualWeights: { top: 1, right: 2, bottom: 3, left: 4 },
    align: 'inside',
    dashPattern: [10, 5],
  });

  // `rectangleCornerRadii` is top-left, top-right, bottom-right, bottom-left.
  assert.deepEqual(input.cornerRadii.value, {
    topLeft: 8,
    topRight: 4,
    bottomRight: 4,
    bottomLeft: 4,
    smoothing: 0.6,
  });

  assert.deepEqual(input.effects.value, [
    {
      kind: 'drop-shadow',
      visible: true,
      radius: 4,
      spread: 1,
      offset: { x: 0, y: 2 },
      color: { r: 0, g: 0, b: 0, a: 0.25 },
      blendMode: 'normal',
    },
  ]);
});

test('malformed rectangleCornerRadii is rejected instead of becoming an absence', () => {
  for (const rectangleCornerRadii of [
    ['4', null, {}, true],
    [8, 'x', 'x', 8],
    [8, 4, 4],
  ]) {
    rejects(
      () =>
        normalizeRemoteDocument(
          inspectResponse([
            {
              id: '9:1',
              name: 'Malformed',
              type: 'RECTANGLE',
              cornerRadius: 2,
              rectangleCornerRadii,
            },
          ]),
        ),
      'E_PARSE',
    );
  }
});

test('blend mode, opacity, visibility and clipping state the documented defaults', () => {
  const snapshot = normalizeRemoteDocument(inspectResponse());

  const card = inputOf(snapshot, '1:1');
  assert.deepEqual(card.blendMode, value('multiply'));
  assert.deepEqual(card.opacity, value(0.5));
  assert.deepEqual(card.visible, value(true));
  assert.deepEqual(card.clipsContent, value(true));

  const rotated = inputOf(snapshot, '1:3');
  assert.deepEqual(rotated.blendMode, NOT_IN_SOURCE_FORMAT);
  assert.deepEqual(rotated.opacity, value(1));
  assert.deepEqual(rotated.visible, value(true));
  // Only a container states whether it clips.
  assert.deepEqual(rotated.clipsContent, ABSENT);
});

test('clipping separates a silent container from a node that cannot clip', () => {
  const snapshot = normalizeRemoteDocument(
    inspectResponse([
      { id: '9:1', name: 'Silent', type: 'FRAME', children: [] },
      { id: '9:2', name: 'Aside', type: 'SECTION', children: [] },
    ]),
  );

  // The pinned REST surface makes `clipsContent` a required member of a frame,
  // so a response that omits it is a response that did not say — which is a
  // different claim from a node that provably has nothing to clip.
  assert.deepEqual(inputOf(snapshot, '9:1').clipsContent, NOT_IN_SOURCE_FORMAT);
  // REST describes no clipping for a section at all, while the `.fig` states one,
  // so the state is `unavailable` on this side rather than a proved absence.
  assert.deepEqual(inputOf(snapshot, '9:2').clipsContent, NOT_IN_SOURCE_FORMAT);
});

test('a document and a page carry no geometry of their own', () => {
  const snapshot = normalizeRemoteDocument(inspectResponse());

  for (const id of ['0:0', '0:1']) {
    const input = inputOf(snapshot, id);
    for (const stateField of INSPECT_INPUT_FIELDS) {
      assert.deepEqual(
        input[stateField],
        ABSENT,
        `${id} states ${stateField} as ${JSON.stringify(input[stateField])}`,
      );
    }
  }
});

test('typography states the style the node carries and flags mixed segments', () => {
  const snapshot = normalizeRemoteDocument(inspectResponse());

  assert.deepEqual(inputOf(snapshot, '1:4').typography, {
    state: 'value',
    value: {
      fontFamily: 'Inter',
      fontStyle: 'Semi Bold',
      fontSize: 16,
      // Unlike the file format, REST states the numeric weight.
      fontWeight: 600,
      lineHeight: { unit: 'pixels', value: 24 },
      letterSpacing: { unit: 'pixels', value: 0.5 },
      textCase: 'upper',
      textDecoration: 'underline',
      alignHorizontal: 'center',
      alignVertical: 'center',
      autoResize: 'height',
      // Stated, never collapsed into one invented style.
      mixed: true,
    },
  });
});

test('fill-only text runs preserve uniform typography and keep base-paint edits visible', () => {
  const paint = (b) => ({ type: 'SOLID', color: { r: 0, g: 0, b }, opacity: 1, visible: true });
  const snapshot = (b, override = {}, binding, fontSize = 16, typographyBinding) => normalizeRemoteDocument(response(pageWith([{
    id: '1:1', type: 'TEXT', name: 'Heading', characters: 'abcd',
    style: { fontFamily: 'Inter', fontStyle: 'Regular', fontSize, fontWeight: 400 },
    ...(typographyBinding ? { boundVariables: { fontSize: { type: 'VARIABLE_ALIAS', id: typographyBinding } } } : {}),
    fills: [{ ...paint(b), ...(binding ? { boundVariables: { color: { type: 'VARIABLE_ALIAS', id: binding } } } : {}) }], characterStyleOverrides: [0, 0, 1, 1],
    styleOverrideTable: { 1: { fills: [paint(0.5)], ...override } },
  }])));
  const before = snapshot(0);
  const after = snapshot(1);
  assert.equal(inputOf(before, '1:1').typography.value.mixed, false);
  assert.deepEqual(inputOf(before, '1:1').fills, { state: 'unavailable', reason: 'unsupported-projection' });
  assert.notEqual(fingerprintOf(before, '1:1', 'text-mixed-styles'), fingerprintOf(after, '1:1', 'text-mixed-styles'));
  assert.ok(createInspectDiff(before, after).summary.indeterminate > 0, 'a base-paint edit must remain reviewable');
  assert.ok(createInspectDiff(snapshot(0, {}, 'old-color'), snapshot(0, {}, 'new-color')).summary.indeterminate > 0,
    'equal-color base-paint token changes must remain reviewable');
  assert.equal(inputOf(snapshot(0, { fontSize: 20 }), '1:1').typography.value.mixed, true);
  assert.equal(inputOf(snapshot(0, { futureTypographyField: 20 }), '1:1').typography.value.mixed, true);
  assert.ok(createInspectDiff(snapshot(0, { fontSize: 20 }, undefined, 16),
    snapshot(0, { fontSize: 20 }, undefined, 18)).summary.indeterminate > 0,
  'mixed-font runs must not hide a base font edit');
  assert.ok(createInspectDiff(snapshot(0, { fontSize: 20 }, undefined, 16, 'old-size'),
    snapshot(0, { fontSize: 20 }, undefined, 16, 'new-size')).summary.indeterminate > 0,
  'mixed-font runs must not hide a base font token change');
});

test('a line height the font metrics decide is auto and carries no value', () => {
  const snapshot = normalizeRemoteDocument(
    response(
      pageWith([
        {
          id: '1:1',
          name: 'Auto',
          type: 'TEXT',
          characters: 'x',
          style: {
            fontFamily: 'Inter',
            fontStyle: 'Regular',
            fontSize: 12,
            lineHeightUnit: 'INTRINSIC_%',
            lineHeightPercent: 100,
          },
        },
        {
          id: '1:2',
          name: 'Percent',
          type: 'TEXT',
          characters: 'x',
          style: {
            fontFamily: 'Inter',
            fontStyle: 'Regular',
            fontSize: 12,
            lineHeightUnit: 'FONT_SIZE_%',
            lineHeightPercentFontSize: 150,
          },
        },
        // A text node whose style the response does not carry at all.
        { id: '1:3', name: 'Styleless', type: 'TEXT', characters: 'x' },
      ]),
    ),
  );

  assert.deepEqual(inputOf(snapshot, '1:1').typography.value.lineHeight, {
    unit: 'auto',
    value: null,
  });
  assert.deepEqual(inputOf(snapshot, '1:2').typography.value.lineHeight, {
    unit: 'percent',
    value: 150,
  });
  assert.deepEqual(inputOf(snapshot, '1:3').typography, NOT_IN_SOURCE_FORMAT);
});

test('paint aliases remain available without aggregate bindings and repeated aliases are deduplicated', () => {
  const alias = id => ({ type: 'VARIABLE_ALIAS', id });
  const snapshot = normalizeRemoteDocument(response(pageWith([{
    id: '6:5', name: 'Bound paints', type: 'FRAME',
    fills: [{ type: 'SOLID', color: { r: 0, g: 0, b: 0, a: 1 }, boundVariables: { color: alias('fill-token') } }],
    strokes: [{ type: 'GRADIENT_LINEAR', gradientHandlePositions: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }],
      gradientStops: [{ position: 0, color: { r: 0, g: 0, b: 0, a: 1 }, boundVariables: { color: alias('stop-token') } }],
    }],
    boundVariables: { fills: [alias('fill-token')] },
  }])));
  assert.deepEqual(inputOf(snapshot, '6:5').boundVariables.value, [
    { field: 'fills', target: 'paint[0]', variableId: 'fill-token', name: null },
    { field: 'strokes', target: 'paint[0].stop[0]', variableId: 'stop-token', name: null },
  ]);
});

test('bound variables name a typed field and never a resolved value', () => {
  const snapshot = normalizeRemoteDocument(inspectResponse());

  assert.deepEqual(inputOf(snapshot, '1:1').boundVariables, {
    state: 'value',
    // Spec-v2 §2.4: the WEB syntax of a variable is not known here, so the name
    // stays null rather than becoming a plausible custom property.
    value: [
      {
        field: 'layout',
        target: 'itemSpacing',
        variableId: 'VariableID:1:1',
        name: null,
      },
    ],
  });
  // A node that binds nothing has no bindings, which is a proved absence.
  assert.deepEqual(inputOf(snapshot, '1:3').boundVariables, ABSENT);
});

test('stroke variable bindings accept documented and captured edge spellings', () => {
  for (const [raw, expected] of [
    ['top', 'weight.top'], ['right', 'weight.right'], ['bottom', 'weight.bottom'], ['left', 'weight.left'],
    ['BORDER_TOP_WEIGHT', 'weight.top'], ['BORDER_RIGHT_WEIGHT', 'weight.right'],
    ['BORDER_BOTTOM_WEIGHT', 'weight.bottom'], ['BORDER_LEFT_WEIGHT', 'weight.left'],
  ]) {
    const snapshot = normalizeRemoteDocument(response(pageWith([{
      id: '1:1', type: 'RECTANGLE', name: 'Border',
      boundVariables: { individualStrokeWeights: { [raw]: { type: 'VARIABLE_ALIAS', id: 'VariableID:1:2' } } },
    }])));
    const bindings = inputOf(snapshot, '1:1').boundVariables.value;
    assert.deepEqual(bindings.map(binding => [binding.field, binding.target]), [['strokes', expected]], raw);
  }
});

test('a style that names no font states no typography at all', () => {
  // A partial style is not a partial value: `TypographyInput` needs a family, a
  // style and a size, and inventing any of them would put a guess in front of a
  // developer. A text node with no `style` at all says the same thing.
  const snapshot = normalizeRemoteDocument(
    response(
      pageWith([
        {
          id: '1:1',
          name: 'No size',
          type: 'TEXT',
          characters: 'x',
          style: { fontFamily: 'Inter', fontStyle: 'Regular' },
        },
        {
          id: '1:2',
          name: 'No family',
          type: 'TEXT',
          characters: 'x',
          style: { fontStyle: 'Regular', fontSize: 12 },
        },
        { id: '1:3', name: 'No style', type: 'TEXT', characters: 'x' },
      ]),
    ),
  );

  for (const id of ['1:1', '1:2', '1:3']) {
    assert.deepEqual(inputOf(snapshot, id).typography, NOT_IN_SOURCE_FORMAT, id);
  }
});

test('a binding is found however REST nests it under its field', () => {
  // The three shapes the comment on `collectAliases` names: one alias, an array
  // of them and an object of them.
  const snapshot = normalizeRemoteDocument(
    response(
      pageWith([
        {
          id: '1:1',
          name: 'Bound',
          type: 'FRAME',
          children: [],
          fills: [solidPaint(0, 0, 0)],
          boundVariables: {
            itemSpacing: { type: 'VARIABLE_ALIAS', id: 'VariableID:1:1' },
            fills: [
              { type: 'VARIABLE_ALIAS', id: 'VariableID:1:3' },
              { type: 'VARIABLE_ALIAS', id: 'VariableID:1:2' },
            ],
            rectangleCornerRadii: {
              topLeft: { type: 'VARIABLE_ALIAS', id: 'VariableID:1:4' },
              bottomRight: { type: 'VARIABLE_ALIAS', id: 'VariableID:1:5' },
            },
          },
        },
      ]),
    ),
  );

  assert.deepEqual(inputOf(snapshot, '1:1').boundVariables, {
    state: 'value',
    // Ordered by field, target and id, so neither the nesting nor the order the
    // response used can change it.
    value: [
      {
        field: 'cornerRadii',
        target: 'bottomRight',
        variableId: 'VariableID:1:5',
        name: null,
      },
      {
        field: 'cornerRadii',
        target: 'topLeft',
        variableId: 'VariableID:1:4',
        name: null,
      },
      { field: 'fills', target: 'paint[0]', variableId: 'VariableID:1:3', name: null },
      { field: 'fills', target: 'paint[1]', variableId: 'VariableID:1:2', name: null },
      {
        field: 'layout',
        target: 'itemSpacing',
        variableId: 'VariableID:1:1',
        name: null,
      },
    ],
  });
  assert.deepEqual(featuresOf(snapshot, '1:1'), []);
});

test('moving one REST variable between members changes the normalized binding', () => {
  const binding = (boundVariables) =>
    inputOf(
      normalizeRemoteDocument(
        response(
          pageWith([
            {
              id: '1:1',
              name: 'Bound',
              type: 'FRAME',
              children: [],
              boundVariables,
            },
          ]),
        ),
      ),
      '1:1',
    ).boundVariables;
  const alias = { type: 'VARIABLE_ALIAS', id: 'VariableID:1:9' };

  assert.notDeepEqual(
    binding({ paddingLeft: alias }),
    binding({ paddingRight: alias }),
  );
  assert.notDeepEqual(
    binding({ size: { x: alias } }),
    binding({ size: { y: alias } }),
  );
});

test('a key of Object.prototype is an unknown field, not a member of it', () => {
  // `boundVariables` is indexed by a key out of the response, so a plain lookup
  // would answer `constructor` with a function and put it in a public field.
  const snapshot = normalizeRemoteDocument(
    response(
      pageWith([
        {
          id: '1:1',
          name: 'Hostile',
          type: 'FRAME',
          children: [],
          boundVariables: {
            constructor: { type: 'VARIABLE_ALIAS', id: 'VariableID:1:1' },
            toString: { type: 'VARIABLE_ALIAS', id: 'VariableID:1:2' },
            itemSpacing: { type: 'VARIABLE_ALIAS', id: 'VariableID:1:3' },
          },
        },
      ]),
    ),
  );

  assert.deepEqual(inputOf(snapshot, '1:1').boundVariables, {
    state: 'value',
    value: [
      {
        field: 'layout',
        target: 'itemSpacing',
        variableId: 'VariableID:1:3',
        name: null,
      },
    ],
  });
  assert.deepEqual(featuresOf(snapshot, '1:1'), ['variable-binding']);
  assert.equal(
    JSON.stringify(nodeById(snapshot, '1:1')).includes('native code'),
    false,
  );
});

test('a pattern, a video and an effect beyond a shadow become evidence', () => {
  const snapshot = normalizeRemoteDocument(
    response(
      pageWith([
        {
          id: '1:1',
          name: 'Patterned',
          type: 'RECTANGLE',
          absoluteBoundingBox: { x: 0, y: 0, width: 10, height: 10 },
          fills: [
            { type: 'PATTERN', opacity: 1, visible: true, blendMode: 'NORMAL' },
            { type: 'VIDEO', opacity: 1, visible: true, blendMode: 'NORMAL' },
          ],
        },
        {
          id: '1:2',
          name: 'Noisy',
          type: 'RECTANGLE',
          absoluteBoundingBox: { x: 0, y: 0, width: 10, height: 10 },
          effects: [
            { type: 'NOISE', visible: true, radius: 0 },
            {
              type: 'LAYER_BLUR',
              visible: true,
              radius: 4,
              blurType: 'PROGRESSIVE',
            },
          ],
        },
      ]),
    ),
  );

  assert.deepEqual(featuresOf(snapshot, '1:1'), ['pattern-paint', 'video-paint']);
  assert.deepEqual(
    inputOf(snapshot, '1:1').fills.value.map((paint) => paint.kind),
    ['pattern', 'video'],
  );

  assert.deepEqual(featuresOf(snapshot, '1:2'), ['effects']);
  // One aggregated record per feature, whatever the number of effects.
  assert.equal(
    nodeById(snapshot, '1:2').projectionEvidence.filter(
      (record) => record.feature === 'effects',
    ).length,
    1,
  );
});

test('an animated image reference remains visible in projection evidence', () => {
  const fingerprint = (gifRef) => {
    const snapshot = normalizeRemoteDocument(
      response(
        pageWith([
          {
            id: '1:1',
            name: 'Animated',
            type: 'RECTANGLE',
            fills: [
              {
                type: 'IMAGE',
                imageRef: 'same-preview',
                gifRef,
                scaleMode: 'FILL',
              },
            ],
          },
        ]),
      ),
    );
    return fingerprintOf(snapshot, '1:1', 'image-paint');
  };

  assert.notEqual(fingerprint('gif-a'), fingerprint('gif-b'));
});

test('pattern and video fingerprints retain source identity and configuration', () => {
  const paintFingerprint = (paint, feature) => {
    const snapshot = normalizeRemoteDocument(
      response(
        pageWith([
          {
            id: '1:1',
            name: 'Painted',
            type: 'RECTANGLE',
            fills: [paint],
          },
        ]),
      ),
    );
    return fingerprintOf(snapshot, '1:1', feature);
  };

  const pattern = {
    type: 'PATTERN',
    sourceNodeId: '8:1',
    tileType: 'RECTANGULAR',
    scalingFactor: 1,
    spacing: { x: 4, y: 4 },
    horizontalAlignment: 'START',
    verticalAlignment: 'START',
  };
  assert.notEqual(
    paintFingerprint(pattern, 'pattern-paint'),
    paintFingerprint({ ...pattern, sourceNodeId: '8:2' }, 'pattern-paint'),
  );
  assert.notEqual(
    paintFingerprint(pattern, 'pattern-paint'),
    paintFingerprint({ ...pattern, tileType: 'HORIZONTAL_HEXAGONAL' }, 'pattern-paint'),
  );

  const video = { type: 'VIDEO', videoRef: 'video-a', scaleMode: 'FILL' };
  assert.notEqual(
    paintFingerprint(video, 'video-paint'),
    paintFingerprint({ ...video, videoRef: 'video-b' }, 'video-paint'),
  );
});

test('grid anchors, unresolved variable ids and explicit modes affect evidence', () => {
  const fingerprint = (extra, feature = 'grid-layout') => {
    const snapshot = normalizeRemoteDocument(
      response(
        pageWith([
          {
            id: '1:1',
            name: 'Evidence',
            type: 'FRAME',
            layoutMode: 'GRID',
            ...extra,
            children: [],
          },
        ]),
      ),
    );
    return fingerprintOf(snapshot, '1:1', feature);
  };

  assert.notEqual(
    fingerprint({ gridColumnAnchorIndex: 0 }),
    fingerprint({ gridColumnAnchorIndex: 1 }),
  );
  assert.notEqual(
    fingerprint({ gridColumnsSizing: '80px' }),
    fingerprint({ gridColumnsSizing: '120px' }),
  );

  const binding = (id, mode) =>
    fingerprint(
      {
        boundVariables: {
          gridRowGap: { type: 'VARIABLE_ALIAS', id },
        },
        explicitVariableModes: { collection: mode },
      },
      'variable-binding',
    );
  assert.notEqual(binding('VariableID:1:1', 'mode-a'), binding('VariableID:1:2', 'mode-a'));
  assert.notEqual(binding('VariableID:1:1', 'mode-a'), binding('VariableID:1:1', 'mode-b'));
});

test('typography bindings inside the style reach the typed field', () => {
  const snapshot = normalizeRemoteDocument(
    response(
      pageWith([
        {
          id: '1:1',
          name: 'Bound',
          type: 'TEXT',
          characters: 'x',
          style: {
            fontFamily: 'Inter',
            fontStyle: 'Regular',
            fontSize: 12,
            boundVariables: {
              fontSize: { type: 'VARIABLE_ALIAS', id: 'VariableID:2:1' },
            },
          },
        },
      ]),
    ),
  );

  assert.deepEqual(inputOf(snapshot, '1:1').boundVariables, {
    state: 'value',
    value: [
      {
        field: 'typography',
        target: 'fontSize',
        variableId: 'VariableID:2:1',
        name: null,
      },
    ],
  });
});

test('evidence records what InspectInput cannot carry', () => {
  const snapshot = normalizeRemoteDocument(
    inspectResponse([
      {
        id: '6:1',
        name: 'Grid',
        type: 'FRAME',
        layoutMode: 'GRID',
        gridColumnCount: 3,
        gridRowCount: 2,
        gridColumnGap: 8,
        gridColumnsSizing: '1fr 1fr 1fr',
        children: [],
      },
      {
        id: '6:2',
        name: 'Mask',
        type: 'RECTANGLE',
        isMask: true,
        maskType: 'LUMINANCE',
      },
    ]),
  );

  assert.deepEqual(featuresOf(snapshot, '1:1'), [
    'gradient-paint',
    'min-max-size',
    // The unsupported binding target and the explicit variable modes.
    'variable-binding',
    // Wrapped tracks aligned along the counter axis.
    'wrap-alignment',
  ]);
  assert.deepEqual(featuresOf(snapshot, '1:3'), ['rotation']);
  assert.deepEqual(featuresOf(snapshot, '1:4'), [
    'text-mixed-styles',
    'text-truncation',
    'typography-detail',
  ]);
  assert.deepEqual(featuresOf(snapshot, '6:1'), ['grid-layout']);
  assert.deepEqual(featuresOf(snapshot, '6:2'), ['mask']);

  for (const node of snapshot.nodes) {
    for (const record of node.projectionEvidence) {
      assert.deepEqual(Object.keys(record).sort(), ['feature', 'fingerprint']);
      assert.match(record.fingerprint, /^sha256:[0-9a-f]{64}$/);
    }
  }
});

test('evidence fingerprints retain unsupported values, not only presence or counts', () => {
  const evidenceResponse = (value) =>
    response(
      pageWith([
        {
          id: '8:1',
          name: 'Noise',
          type: 'RECTANGLE',
          effects: [{ type: 'NOISE', visible: true, radius: 0, density: value }],
        },
        {
          id: '8:2',
          name: 'Image',
          type: 'RECTANGLE',
          fills: [
            {
              type: 'IMAGE',
              visible: true,
              opacity: 1,
              blendMode: 'NORMAL',
              imageRef: 'a'.repeat(40),
              filters: { exposure: value },
            },
          ],
        },
        {
          id: '8:3',
          name: 'Text',
          type: 'TEXT',
          characters: 'Hi',
          style: {
            fontFamily: 'Inter',
            fontStyle: 'Regular',
            fontSize: 16,
            opentypeFlags: { liga: value },
          },
          characterStyleOverrides: [0, 1],
          styleOverrideTable: { 1: { fontSize: value } },
        },
      ]),
    );

  const before = normalizeRemoteDocument(evidenceResponse(1));
  const after = normalizeRemoteDocument(evidenceResponse(2));
  for (const [id, feature] of [
    ['8:1', 'effects'],
    ['8:2', 'image-paint'],
    ['8:3', 'typography-detail'],
    ['8:3', 'text-mixed-styles'],
  ]) {
    assert.notEqual(fingerprintOf(after, id, feature), fingerprintOf(before, id, feature));
  }
});

test('an explicit null is not a statement that a feature is used', () => {
  // `readEnum`, `readBoolean` and `readNumber` all read `null` as absence, so a
  // presence test that disagrees would report an unsupported masking feature on a
  // node that has none — and give it a fingerprint differing from the same node
  // without the key at all.
  const withNulls = normalizeRemoteDocument(
    response(
      pageWith([
        {
          id: '5:1',
          name: 'Nulls',
          type: 'RECTANGLE',
          isMask: null,
          maskType: null,
          isMaskOutline: null,
          minWidth: null,
          maxHeight: null,
          counterAxisAlignContent: null,
        },
      ]),
    ),
  );
  const bare = normalizeRemoteDocument(
    response(pageWith([{ id: '5:1', name: 'Nulls', type: 'RECTANGLE' }])),
  );

  assert.deepEqual(featuresOf(withNulls, '5:1'), []);
  assert.deepEqual(
    nodeById(withNulls, '5:1').projectionEvidence,
    nodeById(bare, '5:1').projectionEvidence,
  );
});

test('every field that triggers an evidence record is in its fingerprint', () => {
  const fingerprintOf = (snapshot, id, feature) => {
    const record = nodeById(snapshot, id).projectionEvidence.find(
      (entry) => entry.feature === feature,
    );
    assert.ok(record !== undefined, `${id} states no ${feature} evidence`);
    return record.fingerprint;
  };
  const maskWith = (extra) =>
    normalizeRemoteDocument(
      response(
        pageWith([{ id: '7:1', name: 'Mask', type: 'RECTANGLE', isMask: true, ...extra }]),
      ),
    );

  // `isMaskOutline` is filed as evidence for `mask`, so turning it on has to move
  // the fingerprint; reading only `isMask`/`maskType` would lose the change.
  assert.notEqual(
    fingerprintOf(maskWith({}), '7:1', 'mask'),
    fingerprintOf(maskWith({ isMaskOutline: true }), '7:1', 'mask'),
  );

  // The same for `characterStyleOverrides`: two nodes whose overrides sit on
  // different characters are not the same fact, though the table size is equal.
  const mixedWith = (overrides) =>
    normalizeRemoteDocument(
      response(
        pageWith([
          {
            id: '7:2',
            name: 'Body',
            type: 'TEXT',
            characters: 'abcd',
            characterStyleOverrides: overrides,
            styleOverrideTable: { 1: { fontSize: 20 } },
          },
        ]),
      ),
    );
  assert.notEqual(
    fingerprintOf(mixedWith([1, 1, 0, 0]), '7:2', 'text-mixed-styles'),
    fingerprintOf(mixedWith([0, 0, 1, 1]), '7:2', 'text-mixed-styles'),
  );
});

test('an auto-height text layer outside auto layout hugs', () => {
  // `layoutSizing*` is stated on an auto-layout frame or a frame child, and the
  // legacy pair names the axes of the node's own layout, so a text layer that is
  // neither hits neither. `style.textAutoResize` is what this format states about
  // it, and defaulting to `fixed` would disagree with the `.fig` adapter, which
  // reads the same field, about the same document.
  const snapshot = normalizeRemoteDocument(
    response(
      pageWith([
        {
          id: '8:1',
          name: 'Auto height',
          type: 'TEXT',
          characters: 'Hello',
          style: { fontFamily: 'Inter', fontStyle: 'Regular', fontSize: 16, textAutoResize: 'HEIGHT' },
        },
        {
          id: '8:2',
          name: 'Auto both',
          type: 'TEXT',
          characters: 'Hello',
          style: {
            fontFamily: 'Inter',
            fontStyle: 'Regular',
            fontSize: 16,
            textAutoResize: 'WIDTH_AND_HEIGHT',
          },
        },
        {
          id: '8:3',
          name: 'Resolved wins',
          type: 'TEXT',
          characters: 'Hello',
          layoutSizingHorizontal: 'FILL',
          layoutSizingVertical: 'FIXED',
          style: {
            fontFamily: 'Inter',
            fontStyle: 'Regular',
            fontSize: 16,
            textAutoResize: 'WIDTH_AND_HEIGHT',
          },
        },
      ]),
    ),
  );

  const sizing = (id) => inputOf(snapshot, id).sizing.value;
  assert.equal(sizing('8:1').horizontal, 'fixed');
  assert.equal(sizing('8:1').vertical, 'hug');
  assert.equal(sizing('8:2').horizontal, 'hug');
  assert.equal(sizing('8:2').vertical, 'hug');
  // The field REST resolves itself still wins over the fallback.
  assert.equal(sizing('8:3').horizontal, 'fill');
  assert.equal(sizing('8:3').vertical, 'fixed');
});

test('a fingerprint is stable across runs and moves with the typed input', () => {
  const fingerprintOf = (snapshot, id, feature) => {
    const record = nodeById(snapshot, id).projectionEvidence.find(
      (entry) => entry.feature === feature,
    );
    assert.ok(record !== undefined, `${id} states no ${feature} evidence`);
    return record.fingerprint;
  };

  const first = normalizeRemoteDocument(inspectResponse());
  const again = normalizeRemoteDocument(inspectResponse());
  assert.equal(
    fingerprintOf(first, '1:1', 'min-max-size'),
    fingerprintOf(again, '1:1', 'min-max-size'),
  );

  const changed = normalizeRemoteDocument(
    response(
      pageWith([
        {
          id: '1:1',
          name: 'Card',
          type: 'FRAME',
          minWidth: 120,
          children: [],
        },
      ]),
    ),
  );
  assert.notEqual(
    fingerprintOf(first, '1:1', 'min-max-size'),
    fingerprintOf(changed, '1:1', 'min-max-size'),
  );
});

test('no raw field name, raw enum or fingerprint reaches the typed input', () => {
  const snapshot = normalizeRemoteDocument(inspectResponse());

  for (const node of snapshot.nodes) {
    const serialized = JSON.stringify(node.inspectInput);
    // Every public value is lower case or camelCase; the raw REST enums are not.
    // The variable ids REST states are the one exception, and they are ids kept
    // for matching rather than values.
    const withoutIds = serialized.replaceAll(/"VariableID:[^"]*"/g, '""');
    assert.ok(
      !/[A-Z]{2,}/.test(withoutIds),
      `a raw enum reached ${node.id}: ${withoutIds}`,
    );
    for (const rawField of [
      'layoutMode',
      'layoutSizingHorizontal',
      'absoluteBoundingBox',
      'rectangleCornerRadii',
      'styleOverrideTable',
      'componentPropertyDefinitions',
      'explicitVariableModes',
    ]) {
      assert.ok(!serialized.includes(rawField), `${rawField} reached ${node.id}`);
    }
    assert.ok(!serialized.includes('sha256:'), `a fingerprint reached ${node.id}`);
  }
});

test('an unsupported raw enum value is refused rather than approximated', () => {
  const cases = [
    { layoutMode: 'RADIAL' },
    { constraints: { horizontal: 'MIDDLE', vertical: 'TOP' } },
    { blendMode: 'DIVIDE' },
    { fills: [{ type: 'EMOJI', opacity: 1, visible: true }] },
    { effects: [{ type: 'SPARKLE', radius: 1 }] },
    { strokes: [solidPaint(1, 1, 1)], strokeAlign: 'MIDDLE' },
    { layoutSizingHorizontal: 'SQUEEZE' },
    {
      type: 'TEXT',
      characters: 'x',
      style: {
        fontFamily: 'Inter',
        fontStyle: 'Regular',
        fontSize: 12,
        textCase: 'RANDOM',
      },
    },
  ];

  for (const extra of cases) {
    rejects(
      () =>
        normalizeRemoteDocument(
          response(pageWith([{ id: '1:1', name: 'Card', type: 'FRAME', ...extra }])),
        ),
      'E_UNSUPPORTED_VALUE',
    );
  }
});

// --- the coverage obligation of §3.2 --------------------------------------

test('every raw field the adapter classifies names something real', () => {
  const cases = [
    ['itemSpacing', 'supported', 'layout'],
    ['absoluteBoundingBox', 'supported', 'absoluteBounds'],
    ['componentPropertyDefinitions', 'supported', 'componentProperties'],
    ['maskType', 'evidence', 'mask'],
    ['minWidth', 'evidence', 'min-max-size'],
    ['pluginData', 'internal', 'plugin-or-widget'],
    ['strokeGeometry', 'internal', 'vector-geometry'],
  ];

  for (const [name, status, target] of cases) {
    assert.deepEqual(classifyRemoteRawField(name), { status, target }, name);
  }

  // A field this build has never seen is not classified.
  assert.equal(classifyRemoteRawField('somethingNew'), null);
  // Not a property of the table's prototype either.
  assert.equal(classifyRemoteRawField('constructor'), null);
});

test('every field of the fixtures is proved by the classification table', () => {
  const responses = [
    inspectResponse(),
    componentResponse(),
    response(structureDocument()),
  ];

  const features = new Set(INSPECT_PROJECTION_FEATURES.map((entry) => entry.feature));
  const inspectFields = new Set(INSPECT_INPUT_FIELDS);
  const members = new Set(NORMALIZED_NODE_MEMBERS);
  const internal = new Set(REMOTE_INTERNAL_CATEGORIES);

  for (const one of responses) {
    for (const entry of remoteRawFieldCoverage(one)) {
      assert.ok(
        entry.classification !== null,
        `${entry.field} is read by ${entry.nodes} layers and classified nowhere`,
      );
      assert.ok(entry.nodes > 0);
      const { status, target } = entry.classification;
      if (status === 'evidence') {
        assert.ok(features.has(target), `${entry.field} names the feature ${target}`);
      } else if (status === 'supported') {
        assert.ok(
          inspectFields.has(target) || members.has(target),
          `${entry.field} names the target ${target}`,
        );
      } else {
        assert.equal(status, 'internal');
        assert.ok(
          internal.has(target),
          `${entry.field} names ${target}, which is not an internal category`,
        );
      }
    }
  }
});

test('the public type of every layer comes from the registry', () => {
  const snapshot = normalizeRemoteDocument(response(structureDocument()));
  const publicTypes = new Set(PUBLIC_NODE_TYPES);

  const containers = new Set(['FRAME', 'COMPONENT', 'COMPONENT_SET', 'INSTANCE']);
  for (const node of snapshot.nodes) {
    assert.ok(publicTypes.has(node.type), `${node.id} is a ${node.type}`);
    // A tri-state member is one of exactly three states, never undefined.
    for (const member of [node.definitionKey, node.componentProperties, node.text]) {
      assert.ok(
        ['value', 'absent', 'unavailable'].includes(member.state),
        `${node.id} states ${JSON.stringify(member)}`,
      );
    }
    // Auto layout is available exactly where it can apply.
    assert.equal(
      isAvailable(node.inspectInput.layout),
      containers.has(node.type),
      `${node.id} is a ${node.type}`,
    );
  }
});

test('a widget REST describes only by identity states no layout or placement', () => {
  const widget = (extra = {}) => normalizeRemoteDocument({
    fileKey: 'FixtureFile', branchOfFileKey: null, versionId: '1', name: 'Sample board', schemaVersion: 0,
    lastModified: null, editorType: 'figma', requestShape: 'v1/files/:key', sha256: 'a'.repeat(64),
    body: { name: 'Sample board', version: '1', components: {}, componentSets: {}, styles: {}, document: {
      id: '0:0', type: 'DOCUMENT', name: 'Document', children: [{ id: '0:1', type: 'CANVAS', name: 'Page', children: [
        { id: '1:1', type: 'WIDGET', name: 'Cursors', scrollBehavior: 'SCROLLS', children: [], ...extra },
      ] }],
    } },
  }).nodes.find(node => node.id === '1:1');
  const silent = widget();
  assert.deepEqual(silent.inspectInput.layout, { state: 'unavailable', reason: 'not-in-source-format' });
  assert.deepEqual(silent.inspectInput.sizing, { state: 'unavailable', reason: 'not-in-source-format' });
  const stated = widget({ layoutMode: 'VERTICAL', layoutSizingHorizontal: 'HUG', layoutSizingVertical: 'HUG' });
  assert.equal(stated.inspectInput.layout.value.mode, 'vertical');
  assert.equal(stated.inspectInput.sizing.state, 'value');
});
