// The two explicit sources of spec-v2 §1 and the identity of one snapshot
// (spec-v2 §3.1). Pure: this module reads no filesystem, clock, environment or
// network, and nothing here performs a request — it only decides what a command
// line and a URL mean. `src/cli.ts` uses it as the v2 source-grammar boundary.

import { parseArgs } from 'node:util';

import { FigDiffError } from '../errors.ts';
import { escapeSingleLine, quoteSingleLine } from '../inspect/escape.ts';
import type { ColorProfile } from '../normalize/model.ts';

export interface LocalSourceRef {
  readonly kind: 'local';
  readonly path: string;
}

/**
 * Spec-v2 §3.1 states `{ kind, url, versionId? }`. The addressed source key
 * (a main or branch key) is kept next to them because it is what
 * `GET /v1/files/:key` and the immutable cache use. A branch URL's main key is
 * retained separately as an untrusted claim for response validation.
 */
export interface RemoteSourceRef {
  readonly kind: 'remote';
  readonly url: string;
  readonly fileKey: string;
  readonly versionId?: string;
  /** A branch URL's untrusted claim about the branch's main file. */
  readonly claimedMainFileKey?: string;
}

export type SourceRef = LocalSourceRef | RemoteSourceRef;

export type SourceIdentityNamespace = 'figma-main-file' | 'local-origin-file';

export type SourceIdentity =
  | {
      readonly kind: 'stable';
      readonly namespace: SourceIdentityNamespace;
      readonly value: string;
    }
  | { readonly kind: 'none' };

/** The snapshot identity of an adapter that cannot establish one. */
export const NO_SOURCE_IDENTITY: SourceIdentity = { kind: 'none' };

export function stableSourceIdentity(
  namespace: SourceIdentityNamespace,
  value: string,
): SourceIdentity {
  return { kind: 'stable', namespace, value };
}

/**
 * Spec-v2 §3.1: values from different namespaces are never equated by
 * similarity, name or format, and an adapter that established no identity is
 * not the same source as another one that established none. Saving a local copy
 * of a Figma file produces an unrelated file on re-import, so a `.fig` whose
 * origin key happens to read like a main file key is still not that file.
 */
export function sameSourceIdentity(
  left: SourceIdentity,
  right: SourceIdentity,
): boolean {
  if (left.kind !== 'stable' || right.kind !== 'stable') return false;
  return left.namespace === right.namespace && left.value === right.value;
}

/**
 * Everything spec-v2 §1.4 lets a command line say about its sources, after the
 * combination is known to be one the grammar allows. `sources` is in occurrence
 * order, which is what makes it `before -> after`; a single source is always
 * remote and its `before` is resolved from version history later (§1.2).
 */
export interface SourceArguments {
  readonly sources: readonly SourceRef[];
  readonly from: string | null;
  readonly to: string | null;
  readonly listVersions: boolean;
  readonly exitCode: boolean;
  readonly changelog: boolean;
  readonly base: RemoteSourceRef | null;
  readonly colorProfile: ColorProfile | null;
}

const REMOTE_OPTIONS = {
  local: { type: 'string', multiple: true },
  remote: { type: 'string', multiple: true },
  from: { type: 'string', multiple: true },
  to: { type: 'string', multiple: true },
  'list-versions': { type: 'boolean' },
  'exit-code': { type: 'boolean' },
  changelog: { type: 'boolean' },
  base: { type: 'string', multiple: true },
  'color-profile': { type: 'string', multiple: true },
} as const;

/** Path sections of figma.com that carry a main design file (spec-v2 §2.1). */
const MAIN_FILE_SECTIONS = ['design', 'file'] as const;

/**
 * Figma file keys are opaque. Only the character set is checked, so a key of
 * any length is accepted and only something that cannot be one — an empty
 * segment, a path separator, an escape — is rejected.
 */
const FILE_KEY = /^[A-Za-z0-9_-]+$/;

/**
 * The one definition of what a main file key may look like, shared with the
 * remote client so a URL and a request cannot disagree about it.
 */
export function isFileKey(value: string): boolean {
  return FILE_KEY.test(value);
}

function usageError(message: string): never {
  throw new FigDiffError('E_USAGE', message);
}

/**
 * `reason` states only what the URL itself shows. A `403` may mean an expired
 * token, a missing scope or no access at all (spec-v2 §8), and the same
 * restraint applies one step earlier: figdiff cannot tell a prototype link
 * someone pasted by mistake from a design file whose URL was hand-edited, so
 * the message names the part of the URL it rejected and stops there.
 */
function remoteUrlError(url: string, reason: string, cause?: unknown): never {
  const message = `${reason}: ${quoteSingleLine(url)}`;
  throw new FigDiffError(
    'E_REMOTE_URL',
    message,
    cause === undefined ? undefined : { cause },
  );
}

/**
 * One `--remote` value → the file it names (spec-v2 §2.1). `node-id` is
 * ignored on purpose: it selects what a browser scrolls to, not what is
 * compared, and the whole file is always compared. `version-id` selects the
 * snapshot. Prototype, Community and FigJam links, links on another host and
 * links without a main file key are `E_REMOTE_URL`.
 *
 * A branch URL addresses the branch key itself. Its main key is retained only
 * as a claim to validate against `mainFileKey` in the REST response; it is not
 * source identity or lineage evidence by itself.
 */
export function parseRemoteSource(url: string): RemoteSourceRef {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch (error) {
    remoteUrlError(url, 'not a URL', error);
  }

  if (parsed.protocol !== 'https:') {
    remoteUrlError(
      url,
      `unsupported scheme ${quoteSingleLine(parsed.protocol.replace(/:$/, ''))}, expected "https"`,
    );
  }
  const host = parsed.hostname;
  if (host !== 'figma.com' && !host.endsWith('.figma.com')) {
    remoteUrlError(url, `not a figma.com URL, host is ${quoteSingleLine(host)}`);
  }

  // Split without dropping interior empty segments, so position is preserved: a
  // filter would slide `/design//Design-Kit` into `['design', 'Design-Kit']` and
  // read the *file name* as the file key — a URL that names no key would then
  // spend a request and come back as `E_REMOTE_ACCESS`, and the bogus key would
  // become the cache key and the file identity. Only a trailing slash is
  // tolerated, because `/design/<key>/` names the same file as `/design/<key>`.
  const path = parsed.pathname.replace(/^\//, '').replace(/\/$/, '');
  const segments = path === '' ? [] : path.split('/');
  const [section, key, ...rest] = segments;
  if (section === undefined) {
    remoteUrlError(url, 'URL has no Figma file path');
  }
  if (!MAIN_FILE_SECTIONS.includes(section as (typeof MAIN_FILE_SECTIONS)[number])) {
    remoteUrlError(
      url,
      `unsupported URL section ${quoteSingleLine(`/${section}`)}, expected ${MAIN_FILE_SECTIONS.map(
        (allowed) => `"/${allowed}"`,
      ).join(' or ')}`,
    );
  }
  if (key === undefined || !FILE_KEY.test(key)) {
    remoteUrlError(url, 'URL has no main file key');
  }
  // `/design/<key>/branch` with nothing after it is a main file whose file name is "branch", as in the main CLI
  // (src/url.ts); only a segment after "branch" makes a branch URL.
  const isBranch = section === 'design' && rest[0] === 'branch' && rest.length > 1;
  let fileKey = key;
  let claimedMainFileKey: string | undefined;
  if (isBranch) {
    const branchKey = rest[1];
    if (branchKey === undefined || !FILE_KEY.test(branchKey)) {
      remoteUrlError(url, 'branch URL has no branch file key');
    }
    if (rest.length > 3) {
      remoteUrlError(
        url,
        `branch URL has ${rest.length - 2} path segments after the branch file key, expected at most the file name`,
      );
    }
    fileKey = branchKey;
    claimedMainFileKey = key;
  } else if (rest.length > 1) {
    // `/design/<key>/<file-name>` is the whole shape of a main file URL.
    remoteUrlError(
      url,
      `URL has ${rest.length} path segments after the main file key, expected at most the file name`,
    );
  }

  const versionId = parsed.searchParams.get('version-id');
  if (versionId === null) {
    return claimedMainFileKey === undefined
      ? { kind: 'remote', url, fileKey }
      : { kind: 'remote', url, fileKey, claimedMainFileKey };
  }
  if (versionId === '') remoteUrlError(url, 'URL has an empty "version-id"');
  return claimedMainFileKey === undefined
    ? { kind: 'remote', url, fileKey, versionId }
    : { kind: 'remote', url, fileKey, versionId, claimedMainFileKey };
}

function parseLocalSource(path: string): LocalSourceRef {
  if (path === '') usageError('--local requires a path');
  return { kind: 'local', path };
}

function single(
  option: string,
  current: string | null,
  value: string,
): string {
  if (current !== null) usageError(`--${option} is given more than once`);
  if (value === '') usageError(`--${option} requires a version id`);
  return value;
}

/**
 * An unknown option or a missing value is a usage error, not a crash. The
 * message `parseArgs` builds quotes the offending argument verbatim, so it is a
 * fragment taken straight from argv and passes through the escaping of spec-v2
 * §7.2 — which covers stderr diagnostics — before it becomes a message: an
 * escape introducer or a newline inside a mistyped option would otherwise reach
 * the terminal raw and split one diagnostic across two lines.
 */
function tokenizeSourceArgs(args: readonly string[]) {
  try {
    return parseArgs({
      args: [...args],
      options: REMOTE_OPTIONS,
      allowPositionals: true,
      strict: true,
      tokens: true,
    });
  } catch (error) {
    usageError(
      escapeSingleLine(error instanceof Error ? error.message : String(error)),
    );
  }
}

/**
 * The grammar of spec-v2 §1.4. The order of the source flags is the only thing
 * that decides `before -> after`, so the arguments are read as an ordered token
 * stream rather than as a bag of values: `--remote A --local B` and
 * `--local B --remote A` are different comparisons.
 *
 * Every rejected combination is `E_USAGE`; only a `--remote` value that is not
 * a supported main file URL is `E_REMOTE_URL`. Positional paths are refused
 * because the kind of a source must be visible in the command.
 */
export function parseSourceRefs(args: readonly string[]): SourceArguments {
  const parsed = tokenizeSourceArgs(args);

  const [positional] = parsed.positionals;
  if (positional !== undefined) {
    usageError(
      `positional path ${quoteSingleLine(positional)} is not supported, pass --local <path> or --remote <url>`,
    );
  }

  const sources: SourceRef[] = [];
  let from: string | null = null;
  let to: string | null = null;
  let listVersions = false;
  let exitCode = false;
  let changelog = false;
  let baseUrl: string | null = null;
  let colorProfile: ColorProfile | null = null;

  for (const token of parsed.tokens) {
    if (token.kind !== 'option') continue;
    // `strict: true` guarantees a value for every string option, so the empty
    // string below is unreachable and only keeps the types honest.
    const value = token.value ?? '';
    switch (token.name) {
      case 'local':
        sources.push(parseLocalSource(value));
        break;
      case 'remote':
        sources.push(parseRemoteSource(value));
        break;
      case 'from':
        from = single('from', from, value);
        break;
      case 'to':
        to = single('to', to, value);
        break;
      case 'list-versions':
        listVersions = true;
        break;
      case 'exit-code':
        exitCode = true;
        break;
      case 'changelog':
        changelog = true;
        break;
      case 'base':
        baseUrl = single('base', baseUrl, value);
        break;
      case 'color-profile':
        single('color-profile', colorProfile, value);
        if (value !== 'srgb' && value !== 'display-p3') usageError('--color-profile must be srgb or display-p3');
        colorProfile = value;
        break;
    }
  }

  if (sources.length === 0) {
    usageError('expected --local <path> or --remote <url>');
  }
  if (sources.length > 2) {
    usageError(
      `expected at most two sources, got ${sources.length}: a comparison has exactly one before and one after`,
    );
  }

  const [first, second] = sources;
  if (colorProfile !== null && (!sources.some(source => source.kind === 'remote') || listVersions)) {
    usageError('--color-profile requires a remote comparison');
  }
  const base = baseUrl === null ? null : parseRemoteSource(baseUrl);
  if (base !== null) {
    if (base.versionId === undefined) usageError('--base requires a remote URL pinned with version-id');
    if (first?.kind !== 'remote' || second?.kind !== 'remote') usageError('--base requires two --remote sources in target, incoming order');
    if (from !== null || to !== null || listVersions || changelog) usageError('--base cannot be combined with --from, --to, --list-versions, or --changelog');
    return { sources, from, to, listVersions, exitCode, changelog, base, colorProfile };
  }
  if (listVersions) {
    if (changelog) usageError('--list-versions cannot be combined with --changelog');
    if (second !== undefined) {
      usageError('--list-versions reads one --remote source, not two sources');
    }
    if (first?.kind !== 'remote') {
      usageError('--list-versions requires --remote <url>');
    }
    if (from !== null || to !== null) {
      usageError('--list-versions cannot be combined with --from or --to');
    }
    if (exitCode) {
      usageError('--list-versions cannot be combined with --exit-code');
    }
    return { sources, from, to, listVersions, exitCode, changelog, base, colorProfile };
  }

  if (second !== undefined) {
    // Two sources are two snapshots. Which version each one is comes from the
    // `version-id` of its own URL, so a single pair of range flags could not
    // say which side it belongs to.
    if (from !== null || to !== null) {
      usageError(
        '--from and --to apply to one --remote source, use "version-id" inside each URL instead',
      );
    }
    return { sources, from, to, listVersions, exitCode, changelog, base, colorProfile };
  }

  if (first === undefined || first.kind === 'local') {
    usageError(
      'a single --local is not a comparison, pass a second --local or --remote source',
    );
  }
  if (to !== null && from === null) {
    usageError('--to requires --from');
  }
  if (first.versionId !== undefined && (from !== null || to !== null)) {
    usageError(
      'a URL with "version-id" already selects a version, so it cannot be combined with --from or --to',
    );
  }

  return { sources, from, to, listVersions, exitCode, changelog, base, colorProfile };
}
