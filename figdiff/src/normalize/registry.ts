// The versioned tables normalization is allowed to consult (spec-v2 §3.2 and
// §6): raw node type → public node type, the classification of records that are
// not scene nodes at all, and the closed list of public
// `InspectProjectionEvidence` feature names.
//
// This is deliberately not `src/semantics/registry.ts`. That registry classifies
// raw JSON pointers for the lossless JSON v1 document; spec-v2 §10.2 rules it out
// as a source of Inspect semantics, and nothing here imports it.
//
// An unknown raw type is an explicit error. Renaming `SOMETHING_RECTANGLE` to
// `RECTANGLE` because the name looks close would put a type in developer output
// that Figma never uses, so a type is normalized only when this table states it.

import { FigDiffError } from '../errors.ts';
import { quoteSingleLine } from '../inspect/escape.ts';
import {
  compareCodePoints,
  evidenceFingerprint,
  type InspectProjectionEvidence,
} from './model.ts';

/**
 * The public surfaces this table is pinned to. Mirrors the exact-pinned Figma
 * typings in `devDependencies`, which `types/normalize-baseline.ts` checks the
 * table against at the type level. These versions change only together with a
 * review of every entry below.
 */
export const NORMALIZE_BASELINES = {
  'plugin-api': '1.132.0',
  'rest-api': '0.41.0',
} as const;

/**
 * Public node types this table normalizes to: the `NodeType` spelling of the
 * pinned Plugin API, which is the surface spec-v2 §4.1 takes as the source of
 * truth for Inspect. `PAGE` rather than `CANVAS` and `POLYGON` rather than
 * `REGULAR_POLYGON` follow from that choice.
 */
export const PUBLIC_NODE_TYPES = [
  'BOOLEAN_OPERATION',
  'CODE_BLOCK',
  'COMPONENT',
  'COMPONENT_SET',
  'CONNECTOR',
  'DOCUMENT',
  'ELLIPSE',
  'EMBED',
  'FRAME',
  'GROUP',
  'HIGHLIGHT',
  'INSTANCE',
  'INTERACTIVE_SLIDE_ELEMENT',
  'LINE',
  'LINK_UNFURL',
  'MEDIA',
  'PAGE',
  'POLYGON',
  'RECTANGLE',
  'SECTION',
  'SHAPE_WITH_TEXT',
  'SLICE',
  'SLIDE',
  'SLIDE_GRID',
  'SLIDE_ROW',
  'SLOT',
  'STAR',
  'STAMP',
  'STICKY',
  'TABLE',
  'TABLE_CELL',
  'TEXT',
  'TEXT_PATH',
  'TRANSFORM_GROUP',
  'VECTOR',
  'WASHI_TAPE',
  'WIDGET',
] as const;

export type PublicNodeType = (typeof PUBLIC_NODE_TYPES)[number];

/**
 * A scene node becomes a layer of the normalized document. A `non-scene` record
 * is a real part of the file that is not a layer — a variable or a variable
 * collection — and has no public node type at all; an adapter skips it instead
 * of inventing one.
 */
export type NodeClassification = 'scene' | 'non-scene';

/**
 * Where the raw name itself is proved:
 *
 * - `rest-baseline` — the pinned REST `Node` union declares it verbatim, which
 *   `types/normalize-baseline.ts` checks;
 * - `fig-corpus` — it occurs in the reference `.fig` corpus, which
 *   `test/normalize-corpus.test.mjs` confirms once fixtures are present;
 * - `fig-format-enum` — it is a node type of the binary file format that neither
 *   the REST surface nor the current corpus contains.
 */
export type RawTypeEvidence = 'rest-baseline' | 'fig-corpus' | 'fig-format-enum';

export interface NodeTypeMapping {
  readonly rawType: string;
  readonly classification: NodeClassification;
  readonly publicType: PublicNodeType | null;
  readonly rawEvidence: RawTypeEvidence;
  readonly documentation: string;
  readonly note?: string;
}

const DOCUMENTATION_PREFIX = 'https://developers.figma.com/';
const NODE_TYPES_DOC = 'https://developers.figma.com/docs/plugins/api/node-types';
const VARIABLE_DOC = 'https://developers.figma.com/docs/plugins/api/Variable';
const VARIABLE_COLLECTION_DOC =
  'https://developers.figma.com/docs/plugins/api/VariableCollection';

/**
 * Registry invariants are a programming contract rather than a CLI outcome, so
 * they are reported outside the error code table, the same way the JSON v1
 * registry reports its own. A separate class keeps this module independent of
 * that one.
 */
export class NormalizeRegistryError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(
      `normalization registry is invalid:\n${issues.map((issue) => `- ${issue}`).join('\n')}`,
    );
    this.name = 'NormalizeRegistryError';
    this.issues = issues;
  }
}

/**
 * Raw type → public type. Most entries are an identity mapping proved by the
 * pinned REST union; the renames are the interesting rows, and each one names
 * where the raw spelling comes from.
 */
export const NODE_TYPE_MAPPINGS = [
  // --- renames: the raw spelling of one format, the public one of the API ----
  {
    rawType: 'CANVAS',
    classification: 'scene',
    publicType: 'PAGE',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
    note: 'Both the file format and REST call a page CANVAS; the Plugin API calls it PAGE.',
  },
  {
    rawType: 'SYMBOL',
    classification: 'scene',
    publicType: 'COMPONENT',
    rawEvidence: 'fig-corpus',
    documentation: NODE_TYPES_DOC,
    note: 'The file format stores a component as SYMBOL.',
  },
  {
    rawType: 'STATE_GROUP',
    classification: 'scene',
    publicType: 'COMPONENT_SET',
    rawEvidence: 'fig-format-enum',
    documentation: NODE_TYPES_DOC,
    note: 'STATE_GROUP is the component set of the file format. No corpus node carries the name verbatim: a component set is stored as a FRAME with isStateGroup, which the local adapter resolves to this row.',
  },
  {
    rawType: 'ROUNDED_RECTANGLE',
    classification: 'scene',
    publicType: 'RECTANGLE',
    rawEvidence: 'fig-corpus',
    documentation: NODE_TYPES_DOC,
    note: 'The file format stores every rectangle as ROUNDED_RECTANGLE.',
  },
  {
    rawType: 'REGULAR_POLYGON',
    classification: 'scene',
    publicType: 'POLYGON',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
    note: 'REST declares REGULAR_POLYGON; the Plugin API node type is POLYGON.',
  },

  // --- identity mappings declared verbatim by the pinned REST union ----------
  {
    rawType: 'DOCUMENT',
    classification: 'scene',
    publicType: 'DOCUMENT',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
  },
  {
    rawType: 'FRAME',
    classification: 'scene',
    publicType: 'FRAME',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
  },
  {
    rawType: 'GROUP',
    classification: 'scene',
    publicType: 'GROUP',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
  },
  {
    rawType: 'TRANSFORM_GROUP',
    classification: 'scene',
    publicType: 'TRANSFORM_GROUP',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
  },
  {
    rawType: 'COMPONENT',
    classification: 'scene',
    publicType: 'COMPONENT',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
  },
  {
    rawType: 'COMPONENT_SET',
    classification: 'scene',
    publicType: 'COMPONENT_SET',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
  },
  {
    rawType: 'INSTANCE',
    classification: 'scene',
    publicType: 'INSTANCE',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
  },
  {
    rawType: 'RECTANGLE',
    classification: 'scene',
    publicType: 'RECTANGLE',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
  },
  {
    rawType: 'ELLIPSE',
    classification: 'scene',
    publicType: 'ELLIPSE',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
  },
  {
    rawType: 'LINE',
    classification: 'scene',
    publicType: 'LINE',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
  },
  {
    rawType: 'VECTOR',
    classification: 'scene',
    publicType: 'VECTOR',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
  },
  {
    rawType: 'STAR',
    classification: 'scene',
    publicType: 'STAR',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
  },
  {
    rawType: 'BOOLEAN_OPERATION',
    classification: 'scene',
    publicType: 'BOOLEAN_OPERATION',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
  },
  {
    rawType: 'TEXT',
    classification: 'scene',
    publicType: 'TEXT',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
  },
  {
    rawType: 'TEXT_PATH',
    classification: 'scene',
    publicType: 'TEXT_PATH',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
  },
  {
    rawType: 'SECTION',
    classification: 'scene',
    publicType: 'SECTION',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
  },
  {
    rawType: 'SLICE',
    classification: 'scene',
    publicType: 'SLICE',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
  },
  {
    rawType: 'CONNECTOR',
    classification: 'scene',
    publicType: 'CONNECTOR',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
  },
  {
    rawType: 'STICKY',
    classification: 'scene',
    publicType: 'STICKY',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
  },
  {
    rawType: 'SHAPE_WITH_TEXT',
    classification: 'scene',
    publicType: 'SHAPE_WITH_TEXT',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
  },
  {
    rawType: 'WASHI_TAPE',
    classification: 'scene',
    publicType: 'WASHI_TAPE',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
  },
  {
    rawType: 'TABLE',
    classification: 'scene',
    publicType: 'TABLE',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
  },
  {
    rawType: 'TABLE_CELL',
    classification: 'scene',
    publicType: 'TABLE_CELL',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
  },
  {
    rawType: 'WIDGET',
    classification: 'scene',
    publicType: 'WIDGET',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
  },
  {
    rawType: 'EMBED',
    classification: 'scene',
    publicType: 'EMBED',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
  },
  {
    rawType: 'LINK_UNFURL',
    classification: 'scene',
    publicType: 'LINK_UNFURL',
    rawEvidence: 'rest-baseline',
    documentation: NODE_TYPES_DOC,
  },

  // --- Plugin API scene types outside the pinned REST union ----------------
  // The binary decoder can still surface these spellings (notably SLIDE), so
  // the local adapter must not reject a valid layer merely because the REST
  // baseline does not describe the product that owns it.
  ...([
    'CODE_BLOCK',
    'HIGHLIGHT',
    'INTERACTIVE_SLIDE_ELEMENT',
    'MEDIA',
    'SLIDE',
    'SLIDE_GRID',
    'SLIDE_ROW',
    'SLOT',
    'STAMP',
  ] as const).map((rawType) => ({
    rawType,
    classification: 'scene' as const,
    publicType: rawType,
    rawEvidence: 'fig-format-enum' as const,
    documentation: NODE_TYPES_DOC,
  })),

  // --- records of the file that are not layers ------------------------------
  {
    rawType: 'VARIABLE',
    classification: 'non-scene',
    publicType: null,
    rawEvidence: 'fig-corpus',
    documentation: VARIABLE_DOC,
    note: 'A variable is a document-level record, not a layer, and has no public node type.',
  },
  {
    rawType: 'VARIABLE_SET',
    classification: 'non-scene',
    publicType: null,
    rawEvidence: 'fig-corpus',
    documentation: VARIABLE_COLLECTION_DOC,
    note: 'The file format calls a variable collection VARIABLE_SET.',
  },
  {
    rawType: 'BRUSH',
    classification: 'non-scene',
    publicType: null,
    rawEvidence: 'fig-corpus',
    documentation: NODE_TYPES_DOC,
    note: 'A brush asset stored on a page. The documented node types contain no BRUSH, so a plugin never sees it as a layer.',
  },
  {
    rawType: 'CODE_LIBRARY',
    classification: 'non-scene',
    publicType: null,
    rawEvidence: 'fig-corpus',
    documentation: NODE_TYPES_DOC,
    note: 'A document-level record of imported code, carrying no name, size or transform. The documented node types contain no CODE_LIBRARY.',
  },
] as const satisfies readonly NodeTypeMapping[];

const NODE_TYPE_INDEX: ReadonlyMap<string, NodeTypeMapping> = new Map(
  NODE_TYPE_MAPPINGS.map((mapping) => [mapping.rawType, mapping]),
);

/**
 * The raw type of one node → what the table says about it. An unknown raw type
 * is `E_UNSUPPORTED_VALUE`: it is a value of the source that this build cannot
 * represent, and approximating it silently would put an invented type into
 * developer output.
 */
export function resolveNodeType(rawType: string): NodeTypeMapping {
  const mapping = NODE_TYPE_INDEX.get(rawType);
  if (mapping === undefined) {
    throw new FigDiffError(
      'E_UNSUPPORTED_VALUE',
      `node type ${quoteSingleLine(rawType)} is not in the normalization registry`,
    );
  }
  return mapping;
}

/**
 * The public type of a layer. A `non-scene` record has none, so asking for one
 * is an error rather than an empty string — an adapter decides what to do with
 * such a record by reading `classification` first.
 */
export function publicNodeType(rawType: string): PublicNodeType {
  const mapping = resolveNodeType(rawType);
  if (mapping.publicType === null) {
    throw new FigDiffError(
      'E_UNSUPPORTED_VALUE',
      `node type ${quoteSingleLine(rawType)} is ${mapping.classification} and has no public node type`,
    );
  }
  return mapping.publicType;
}

// --- Projection evidence features ------------------------------------------

export interface ProjectionFeatureEntry {
  /** Canonical public name, kebab-case; never a raw path. */
  readonly feature: string;
  readonly description: string;
  readonly documentation: string;
}

const PLUGIN_DOCS = 'https://developers.figma.com/docs/plugins/api/';

/**
 * The versioned list of public feature names an adapter may attach evidence to
 * (spec-v2 §3.2 and §6). A recognised Inspect-relevant feature the projector
 * cannot express yet becomes one of these instead of disappearing; a feature
 * that is not listed is a mistake, not a new name to coin at the call site.
 *
 * Adapters use these for facts outside the typed input model. The projector
 * may also retain a typed detail here when a known CSS declaration expresses
 * only part of it, such as the lengths behind a dashed border. Wholly
 * unavailable properties carry their own comparison evidence instead.
 */
export const INSPECT_PROJECTION_FEATURES = [
  {
    feature: 'effects',
    description: 'Shadow, blur, noise, texture and glass effects.',
    documentation: `${PLUGIN_DOCS}Effect`,
  },
  {
    feature: 'gradient-paint',
    description: 'A gradient fill or stroke.',
    documentation: `${PLUGIN_DOCS}GradientPaint`,
  },
  {
    feature: 'grid-layout',
    description: 'Grid auto layout of a frame and the placement of its children.',
    documentation: `${PLUGIN_DOCS}GridLayoutMixin`,
  },
  {
    feature: 'image-paint',
    description: 'An image fill, identified by a stable reference.',
    documentation: `${PLUGIN_DOCS}ImagePaint`,
  },
  {
    feature: 'instance-subtree',
    description: 'Instance children that one source format cannot expose.',
    documentation: `${PLUGIN_DOCS}InstanceNode`,
  },
  {
    feature: 'instance-values',
    description: 'Effective instance values with unresolved styles or component properties.',
    documentation: `${PLUGIN_DOCS}InstanceNode`,
  },
  {
    feature: 'mask',
    description: 'A layer used as a mask for its siblings.',
    documentation: `${PLUGIN_DOCS}MaskType`,
  },
  {
    feature: 'min-max-size',
    description: 'Minimum and maximum width or height of a layer.',
    documentation: `${PLUGIN_DOCS}DimensionAndPositionMixin`,
  },
  {
    feature: 'pattern-paint',
    description: 'A pattern fill built from another node.',
    documentation: `${PLUGIN_DOCS}PatternPaint`,
  },
  {
    feature: 'rotation',
    description: 'A node rotation that CSS expresses as a transform.',
    documentation: `${PLUGIN_DOCS}LayoutMixin`,
  },
  {
    feature: 'stroke-dash-pattern',
    description: 'Exact dash and gap lengths beyond the CSS dashed border style.',
    documentation: `${PLUGIN_DOCS}GeometryMixin`,
  },
  {
    feature: 'text-mixed-styles',
    description: 'Text whose styles differ between segments.',
    documentation: `${PLUGIN_DOCS}StyledTextSegment`,
  },
  {
    feature: 'text-truncation',
    description: 'Text truncation and its maximum line count.',
    documentation: `${PLUGIN_DOCS}TextNode`,
  },
  {
    feature: 'typography-detail',
    description:
      'Typography beyond the supported set: paragraph spacing, tracking, leading trim, decoration style and skip-ink, font variations and font features.',
    documentation: `${PLUGIN_DOCS}TextNode`,
  },
  {
    feature: 'variable-binding',
    description: 'A property bound to a variable whose WEB syntax is not resolved.',
    documentation: `${PLUGIN_DOCS}Variable`,
  },
  {
    feature: 'video-paint',
    description: 'A video fill.',
    documentation: `${PLUGIN_DOCS}VideoPaint`,
  },
  {
    feature: 'wrap-alignment',
    description:
      'Alignment of the wrapped tracks of an auto layout along its counter axis.',
    documentation: `${PLUGIN_DOCS}AutoLayoutMixin`,
  },
] as const satisfies readonly ProjectionFeatureEntry[];

export type InspectProjectionFeature =
  (typeof INSPECT_PROJECTION_FEATURES)[number]['feature'];

const PROJECTION_FEATURE_NAMES: ReadonlySet<string> = new Set(
  INSPECT_PROJECTION_FEATURES.map((entry) => entry.feature),
);

export function isProjectionFeature(
  name: string,
): name is InspectProjectionFeature {
  return PROJECTION_FEATURE_NAMES.has(name);
}

export interface ProjectionEvidenceInput {
  readonly feature: InspectProjectionFeature;
  /** Canonical typed data the fingerprint is computed from; never a raw path. */
  readonly input: unknown;
}

function requireFeature(feature: string): InspectProjectionFeature {
  if (!isProjectionFeature(feature)) {
    throw new FigDiffError(
      'E_UNSUPPORTED_VALUE',
      `projection feature ${JSON.stringify(feature)} is not in the normalization registry`,
    );
  }
  return feature;
}

/**
 * Spec-v2 §6: one aggregated evidence record per feature per node. Several raw
 * fields of one feature therefore contribute to a single fingerprint, computed
 * over their canonical digests in sorted order, so the record does not depend on
 * the order the adapter read them in. Features come out ordered by code points.
 */
export function canonicalProjectionEvidence(
  entries: readonly ProjectionEvidenceInput[],
): readonly InspectProjectionEvidence[] {
  const byFeature = new Map<string, string[]>();
  for (const entry of entries) {
    const feature = requireFeature(entry.feature);
    const digests = byFeature.get(feature) ?? [];
    digests.push(evidenceFingerprint(entry.input));
    byFeature.set(feature, digests);
  }

  return [...byFeature.entries()]
    .sort(([left], [right]) => compareCodePoints(left, right))
    .map(([feature, digests]) => ({
      feature,
      fingerprint: evidenceFingerprint([...digests].sort(compareCodePoints)),
    }));
}

// --- Invariants ------------------------------------------------------------

const RAW_TYPE = /^[A-Z][A-Z0-9_]*$/;
const FEATURE_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const RAW_TYPE_EVIDENCE: readonly RawTypeEvidence[] = [
  'rest-baseline',
  'fig-corpus',
  'fig-format-enum',
];

/**
 * Checks every structural requirement of the tables above and throws
 * `NormalizeRegistryError` listing all violations. Called by the tests rather
 * than at import time: a broken table is a mistake in this repository, not a
 * condition a CLI run should discover.
 */
export interface ValidateNormalizeRegistryOptions {
  /**
   * Whether `mappings` is meant to be the whole table. Only a whole table can be
   * expected to reach every declared public node type, so a call that passes one
   * hand-made row is not asked to. It defaults to whether the shipped table was
   * passed, and is stated explicitly so the rule can be exercised.
   */
  readonly completeTable?: boolean | undefined;
}

export function validateNormalizeRegistry(
  mappings: readonly NodeTypeMapping[] = NODE_TYPE_MAPPINGS,
  features: readonly ProjectionFeatureEntry[] = INSPECT_PROJECTION_FEATURES,
  options: ValidateNormalizeRegistryOptions = {},
): void {
  const completeTable = options.completeTable ?? mappings === NODE_TYPE_MAPPINGS;
  const issues: string[] = [];
  const publicTypes: ReadonlySet<string> = new Set(PUBLIC_NODE_TYPES);
  const seenRawTypes = new Set<string>();
  const usedPublicTypes = new Set<string>();

  for (const mapping of mappings) {
    const label = mapping.rawType === '' ? '<missing rawType>' : mapping.rawType;

    if (!RAW_TYPE.test(mapping.rawType)) {
      issues.push(`${label}: rawType is not an upper-case node type name`);
    } else if (seenRawTypes.has(mapping.rawType)) {
      issues.push(`${label}: duplicate rawType`);
    } else {
      seenRawTypes.add(mapping.rawType);
    }

    if (!RAW_TYPE_EVIDENCE.includes(mapping.rawEvidence)) {
      issues.push(
        `${label}: unknown rawEvidence ${JSON.stringify(mapping.rawEvidence)}`,
      );
    }

    if (!mapping.documentation.startsWith(DOCUMENTATION_PREFIX)) {
      issues.push(
        `${label}: documentation must be official (${DOCUMENTATION_PREFIX}…), got ${JSON.stringify(mapping.documentation)}`,
      );
    }

    if (mapping.classification === 'scene') {
      if (mapping.publicType === null) {
        issues.push(`${label}: a scene type requires a publicType`);
      } else if (!publicTypes.has(mapping.publicType)) {
        issues.push(
          `${label}: publicType ${JSON.stringify(mapping.publicType)} is not a declared public node type`,
        );
      } else {
        usedPublicTypes.add(mapping.publicType);
      }
    } else if (mapping.publicType !== null) {
      issues.push(
        `${label}: a ${mapping.classification} type must not declare a publicType`,
      );
    }

    // A rename is the claim this registry exists for, so it states where the raw
    // spelling comes from instead of leaving it to the reader.
    if (
      mapping.publicType !== null &&
      mapping.publicType !== mapping.rawType &&
      mapping.note === undefined
    ) {
      issues.push(`${label}: a rename requires a note naming the raw spelling`);
    }
  }

  if (completeTable) {
    for (const type of PUBLIC_NODE_TYPES) {
      if (!usedPublicTypes.has(type)) {
        issues.push(
          `${type}: declared as a public node type but no raw type maps to it`,
        );
      }
    }
  }

  let previousFeature: string | null = null;
  const seenFeatures = new Set<string>();
  for (const entry of features) {
    const label = entry.feature === '' ? '<missing feature>' : entry.feature;
    if (!FEATURE_NAME.test(entry.feature)) {
      issues.push(`${label}: feature must be a kebab-case public name`);
    }
    if (seenFeatures.has(entry.feature)) {
      issues.push(`${label}: duplicate feature`);
    }
    seenFeatures.add(entry.feature);
    if (previousFeature !== null && compareCodePoints(previousFeature, entry.feature) >= 0) {
      issues.push(`${label}: features must be listed in code point order`);
    }
    previousFeature = entry.feature;
    if (entry.description === '') {
      issues.push(`${label}: feature requires a description`);
    }
    if (!entry.documentation.startsWith(DOCUMENTATION_PREFIX)) {
      issues.push(
        `${label}: documentation must be official (${DOCUMENTATION_PREFIX}…), got ${JSON.stringify(entry.documentation)}`,
      );
    }
  }

  if (issues.length > 0) throw new NormalizeRegistryError(issues);
}
