// The input boundary of the port in figma-headless-cli (spec-v2 §2.2, without REST).
// figma-headless-cli reads a document in the Figma page: `exportAsync({ format:
// 'JSON_REST_V1' })` of each page gives the node JSON of the REST file API, in
// the page and with no token. The figma-headless-cli side (compat/src/figdiff.ts) wraps
// that JSON in a `RemoteFileResponse`; the REST adapter
// (normalize/remote.ts) reads it unchanged. The REST client and its cache of
// figdiff are not carried (MIGRATION.md).

import { createHash } from 'node:crypto';

import { FigDiffError } from '../errors.ts';
import { quoteSingleLine } from '../inspect/escape.ts';
import { isFileKey } from './ref.ts';

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export interface JsonObject {
  readonly [key: string]: JsonValue;
}

/**
 * One document in the shape of a `GET /v1/files/:key` response (spec-v2 §2.2).
 * In figma-headless-cli, `body` is the in-page JSON_REST_V1 export of the pages,
 * `versionId` is the pinned version or a revision label of the live read, and
 * `sha256` is the digest of the canonical body.
 */
export interface RemoteFileResponse {
  readonly fileKey: string;
  /** The response-proven main file key for a branch, otherwise `null`. */
  readonly branchOfFileKey: string | null;
  readonly versionId: string;
  readonly name: string;
  readonly schemaVersion: number | null;
  readonly lastModified: string | null;
  readonly editorType: string | null;
  readonly requestShape: string;
  readonly sha256: string;
  readonly body: JsonObject;
}

/**
 * The same checks as `getFile` of the figdiff REST client, without the
 * request: `body` is the JSON of one document (in figma-headless-cli: the in-page
 * export), `fileKey` is the key the document was opened under. A body that
 * states `mainFileKey` of another file is a branch of that file. A pinned
 * read must carry the version it was pinned to.
 */
export function restDocument(
  body: JsonObject,
  request: { readonly fileKey: string; readonly versionId?: string; readonly claimedMainFileKey?: string; readonly requestShape?: string },
): RemoteFileResponse {
  const what = 'the document JSON';
  const text = (key: string): string | null => {
    const value = body[key];
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') throw new FigDiffError('E_PARSE', `${what} has a non-string ${key}`);
    return value;
  };
  const mainFileKey = text('mainFileKey');
  if (mainFileKey !== null && !isFileKey(mainFileKey)) {
    throw new FigDiffError('E_PARSE', `${what} has an invalid mainFileKey ${quoteSingleLine(mainFileKey)}`);
  }
  const branchOfFileKey = mainFileKey === request.fileKey ? null : mainFileKey;
  if (request.claimedMainFileKey !== undefined && branchOfFileKey !== request.claimedMainFileKey) {
    throw new FigDiffError(
      'E_REMOTE_URL',
      `branch URL claims main file ${quoteSingleLine(request.claimedMainFileKey)}, but the document names ${mainFileKey === null ? 'no main file' : quoteSingleLine(mainFileKey)}`,
    );
  }
  const reported = text('version');
  if (reported === null || reported === '') throw new FigDiffError('E_PARSE', `${what} has no version id`);
  if (request.versionId !== undefined && reported !== request.versionId) {
    throw new FigDiffError(
      'E_PARSE',
      `${what} reports version ${quoteSingleLine(reported)}, not requested version ${quoteSingleLine(request.versionId)}`,
    );
  }
  const name = text('name');
  if (name === null) throw new FigDiffError('E_PARSE', `${what} has no name`);
  const schemaVersion = body['schemaVersion'];
  return {
    fileKey: request.fileKey,
    branchOfFileKey,
    versionId: reported,
    name,
    schemaVersion: typeof schemaVersion === 'number' ? schemaVersion : null,
    lastModified: text('lastModified'),
    editorType: text('editorType'),
    requestShape: request.requestShape ?? 'figma-headless-cli exportAsync JSON_REST_V1',
    sha256: createHash('sha256').update(JSON.stringify(body), 'utf8').digest('hex'),
    body,
  };
}
