// Type-level proof that the normalization registry of spec-v2 §3.2 names types
// the pinned Figma surfaces really declare. Nothing here runs: the file lives
// outside `test/` so `node --test` never executes it, and it is checked by
// `tsc -p tsconfig.types.json` (npm run typecheck).
//
// Baselines: @figma/plugin-typings 1.132.0, @figma/rest-api-spec 0.41.0 —
// mirrored at runtime by NORMALIZE_BASELINES.

import type {
  AutoLayoutMixin,
  NodeType,
  TableCellNode,
} from '@figma/plugin-typings/plugin-api-standalone.js';
import type { HasFramePropertiesTrait, Node } from '@figma/rest-api-spec';

import {
  NODE_TYPE_MAPPINGS,
  NORMALIZE_BASELINES,
  PUBLIC_NODE_TYPES,
} from '../src/normalize/registry.ts';
import { REMOTE_RAW_FIELDS } from '../src/normalize/remote.ts';

type Expect<T extends true> = T;

/** Wrapped-track mode is independent from item alignment on both surfaces. */
export type WrapAlignmentModesAreDeclared = Expect<
  AutoLayoutMixin['counterAxisAlignContent'] extends 'AUTO' | 'SPACE_BETWEEN'
    ? Exclude<HasFramePropertiesTrait['counterAxisAlignContent'], undefined> extends AutoLayoutMixin['counterAxisAlignContent']
      ? true : false
    : false
>;

/**
 * `NodeType` is `BaseNode['type']`, and a table cell is a sublayer rather than a
 * `SceneNode`, so `TableCellNode` is outside that union even though
 * `TABLE_CELL` is a documented node type of both surfaces. Naming it explicitly
 * keeps the check exhaustive instead of widening it to `string`.
 */
type PublicPluginNodeType = NodeType | TableCellNode['type'];

/**
 * Every public type the table normalizes to is a Plugin API node type, which is
 * the surface spec-v2 §4.1 takes as the reference for Inspect. `PAGE` and
 * `POLYGON` are in it; `CANVAS` and `REGULAR_POLYGON` are not, which is why the
 * table renames them.
 */
export type PublicNodeTypesAreDeclared = Expect<
  (typeof PUBLIC_NODE_TYPES)[number] extends PublicPluginNodeType ? true : false
>;

/** The hand-written public table is exhaustive, not merely a valid subset. */
export type EveryDeclaredPluginNodeTypeIsPublic = Expect<
  PublicPluginNodeType extends (typeof PUBLIC_NODE_TYPES)[number] ? true : false
>;

export type MappedPublicTypesAreDeclared = Expect<
  Exclude<
    (typeof NODE_TYPE_MAPPINGS)[number]['publicType'],
    null
  > extends PublicPluginNodeType
    ? true
    : false
>;

/**
 * A raw spelling claimed as `rest-baseline` evidence is declared verbatim by the
 * pinned REST `Node` union. The claim is therefore checked rather than trusted;
 * `fig-corpus` and `fig-format-enum` names are outside that surface by
 * definition and are proved by the corpus test and by the note on the entry.
 */
type RestProvenRawType = Extract<
  (typeof NODE_TYPE_MAPPINGS)[number],
  { readonly rawEvidence: 'rest-baseline' }
>['rawType'];

export type RestProvenRawTypesAreDeclared = Expect<
  RestProvenRawType extends Node['type'] ? true : false
>;

/** A raw type outside the REST union may not carry that evidence tag. */
export type FigOnlyRawTypeIsNotRestDeclared = Expect<
  'SYMBOL' extends Node['type'] ? false : true
>;

/** The runtime baseline constant keeps the exact pinned versions. */
export type NormalizeBaselinesArePinned = Expect<
  (typeof NORMALIZE_BASELINES)['plugin-api'] extends '1.132.0'
    ? (typeof NORMALIZE_BASELINES)['rest-api'] extends '0.41.0'
      ? true
      : false
    : false
>;

/**
 * Every key of every member of a union. `keyof` on a union gives only the keys
 * they all share, which for `Node` is almost nothing.
 */
type KeysOfUnion<T> = T extends unknown ? keyof T : never;

/**
 * The coverage obligation of spec-v2 §3.2 for the REST side, checked instead of
 * asserted in a comment: every field the pinned `Node` union declares is filed
 * in `REMOTE_RAW_FIELDS` as supported, internal or evidence. Bumping
 * `@figma/rest-api-spec` therefore fails `npm run typecheck` until each new
 * field is classified, rather than letting the adapter drop it in silence. The
 * local adapter has the same obligation over the reference corpus, in
 * `test/fixtures/corpus-inspect-input-coverage.json`.
 */
type UnclassifiedRestField = Exclude<
  KeysOfUnion<Node>,
  keyof typeof REMOTE_RAW_FIELDS
>;

export type RestNodeFieldsAreClassified = Expect<
  [UnclassifiedRestField] extends [never] ? true : false
>;

/**
 * The control for the check above: a name the REST union does not declare is not
 * silently accepted, so `RestNodeFieldsAreClassified` is proving something.
 */
export type UnknownRestFieldIsNotDeclared = Expect<
  ['notARestField'] extends [KeysOfUnion<Node>] ? false : true
>;
