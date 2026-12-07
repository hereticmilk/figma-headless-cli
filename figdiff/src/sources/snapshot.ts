// One normalized snapshot of one source (spec-v2 §3.1) and the descriptor a
// public result is allowed to show of it. Pure: the snapshot is built by an
// adapter, and this module only states what may leave it.
//
// The whole point of `describeSource` is subtraction. A snapshot knows the
// machine-local path it was read from, the stable identity of the decoded
// document and — for a remote file — the key the request was addressed by. Of
// those, spec-v2 §3.1 lets only a remote file key and a version id from the
// `SourceRef` reach a caller: a local path is machine-specific noise, and a raw
// local identity is not a Figma file key, so publishing it would invite exactly
// the cross-namespace comparison §3.1 forbids.

import { FigDiffError } from '../errors.ts';
import type { AvailableValue, ColorProfile, NormalizedNode } from '../normalize/model.ts';
import { isFileKey, type SourceIdentity, type SourceRef } from './ref.ts';

export interface SourceSnapshot {
  readonly source: SourceRef;
  readonly identity: SourceIdentity;
  /** Local content hash or remote version id (spec-v2 §3.1). */
  readonly revision: string;
  /** The name of the document, never the path it was read from. */
  readonly name: string;
  /** Response-proven main file key for a branch; local and main files use null. */
  readonly branchOfFileKey: string | null;
  /** Meaning of the document's RGB channels; never inferred from their values. */
  readonly colorProfile: AvailableValue<ColorProfile>;
  readonly nodes: readonly NormalizedNode[];
}

export interface InspectSourceDescriptor {
  readonly kind: 'local' | 'remote';
  readonly name: string;
  readonly revision: string;
  readonly fileKey: string | null;
  readonly versionId: string | null;
  readonly branchOfFileKey: string | null;
}

/** Both separators, because a Windows path reaches a POSIX reader unchanged. */
const PATH_SEPARATOR = /[/\\]/;

function invalid(detail: string): never {
  throw new FigDiffError('E_INVALID_DOCUMENT', `snapshot ${detail}`);
}

/**
 * The public descriptor of one snapshot. `fileKey` comes from a stable remote
 * identity and from nowhere else, `versionId` comes from the `SourceRef` — so an
 * unpinned remote comparison shows `null` there and states its version in
 * `revision` — and neither the path nor the raw local identity appears at all.
 *
 * A namespace that does not match the kind of the source is refused rather than
 * dropped: `local-origin-file` reaching a remote snapshot would mean an adapter
 * mixed up two identities, and silently printing `fileKey: null` would hide that.
 */
export function describeSource(
  snapshot: SourceSnapshot,
): InspectSourceDescriptor {
  const { source, identity, name, revision, branchOfFileKey } = snapshot;
  if (revision === '') invalid('has no revision');

  if (source.kind === 'local') {
    if (identity.kind === 'stable' && identity.namespace !== 'local-origin-file') {
      invalid(
        `of a local source carries the ${JSON.stringify(identity.namespace)} identity namespace`,
      );
    }
    // The document name is what a reader sees; the path is what only this
    // machine has, so an adapter that put the path in `name` would publish it
    // here. The local adapter takes this only from decoded metadata, but retain
    // the boundary check for callers constructing snapshots themselves.
    if (name === source.path && PATH_SEPARATOR.test(source.path)) {
      invalid('name is the path it was read from, not the name of the document');
    }
    if (branchOfFileKey !== null) invalid('of a local source has branch parentage');
    return { kind: 'local', name, revision, fileKey: null, versionId: null, branchOfFileKey: null };
  }

  if (identity.kind === 'stable' && identity.namespace !== 'figma-main-file') {
    invalid(
      `of a remote source carries the ${JSON.stringify(identity.namespace)} identity namespace`,
    );
  }
  if (identity.kind === 'stable' && !isFileKey(identity.value)) {
    invalid('identity is not a Figma file key');
  }
  if (branchOfFileKey !== null && !isFileKey(branchOfFileKey)) {
    invalid('has a branch parent that is not a Figma file key');
  }

  return {
    kind: 'remote',
    name,
    revision,
    fileKey: identity.kind === 'stable' ? identity.value : null,
    versionId: source.versionId ?? null,
    branchOfFileKey,
  };
}
