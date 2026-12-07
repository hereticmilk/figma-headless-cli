import { createHash } from 'node:crypto';

import { FigDiffError } from './errors.ts';

export interface CanonicalUndefined {
  readonly $figdiff: 'undefined';
}

export interface CanonicalSpecialNumber {
  readonly $figdiff: 'number';
  readonly value:
    | 'nan'
    | 'positive-infinity'
    | 'negative-infinity'
    | 'negative-zero';
}

export interface CanonicalBigInt {
  readonly $figdiff: 'bigint';
  readonly value: string;
}

export interface CanonicalEscapedObject {
  readonly $figdiff: 'object';
  readonly entries: readonly {
    readonly key: string;
    readonly value: CanonicalValue;
  }[];
}

export interface BinaryValue {
  readonly $figdiff: 'bytes';
  readonly payloadId: string;
  readonly byteLength: number;
  readonly sha256: string;
}

export interface BlobReferenceValue {
  readonly $figdiff: 'blob-reference';
  readonly payload: BinaryValue;
}

export type CanonicalTaggedValue =
  | CanonicalUndefined
  | CanonicalSpecialNumber
  | CanonicalBigInt
  | CanonicalEscapedObject
  | BinaryValue
  | BlobReferenceValue;

export type CanonicalValue =
  | null
  | boolean
  | string
  | number
  | readonly CanonicalValue[]
  | { readonly [key: string]: CanonicalValue }
  | CanonicalTaggedValue;

const SPECIAL_NUMBER_VALUES = new Set([
  'nan',
  'positive-infinity',
  'negative-infinity',
  'negative-zero',
]);
const CANONICAL_BIGINT = /^-?(?:0|[1-9]\d*)$/;
const SHA256 = /^[0-9a-f]{64}$/;

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort(compareStrings);
  const wanted = [...expected].sort(compareStrings);
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}

/**
 * Returns why a JSON-decoded value is not one of the exact canonical shapes
 * emitted by `toCanonicalValue`. This is deliberately stricter than a TypeScript
 * cast: `$figdiff` is a reserved namespace, and renderers switch on it, so an
 * object that merely resembles a tag could otherwise hide fields from output.
 */
export function canonicalValueIssue(value: unknown): string | null {
  const visit = (current: unknown, path: string): string | null => {
    if (
      current === null ||
      typeof current === 'boolean' ||
      typeof current === 'string'
    ) {
      return null;
    }
    if (typeof current === 'number') {
      return Number.isFinite(current) ? null : `${path} is not a finite JSON number`;
    }
    if (Array.isArray(current)) {
      for (const [index, item] of current.entries()) {
        const issue = visit(item, `${path}[${index}]`);
        if (issue !== null) return issue;
      }
      return null;
    }
    if (!isPlainObject(current)) return `${path} is not a canonical JSON value`;

    if (!Object.hasOwn(current, '$figdiff')) {
      for (const [key, child] of Object.entries(current)) {
        const issue = visit(child, `${path}.${JSON.stringify(key)}`);
        if (issue !== null) return issue;
      }
      return null;
    }

    switch (current.$figdiff) {
      case 'undefined':
        return exactKeys(current, ['$figdiff'])
          ? null
          : `${path} has an invalid undefined tag`;
      case 'number':
        return exactKeys(current, ['$figdiff', 'value']) &&
          typeof current.value === 'string' &&
          SPECIAL_NUMBER_VALUES.has(current.value)
          ? null
          : `${path} has an invalid special-number tag`;
      case 'bigint':
        return exactKeys(current, ['$figdiff', 'value']) &&
          typeof current.value === 'string' &&
          CANONICAL_BIGINT.test(current.value) &&
          current.value !== '-0'
          ? null
          : `${path} has an invalid bigint tag`;
      case 'bytes': {
        if (
          !exactKeys(current, ['$figdiff', 'payloadId', 'byteLength', 'sha256']) ||
          typeof current.payloadId !== 'string' ||
          !Number.isSafeInteger(current.byteLength) ||
          (current.byteLength as number) < 0 ||
          typeof current.sha256 !== 'string' ||
          !SHA256.test(current.sha256) ||
          current.payloadId !== `sha256:${current.sha256}`
        ) {
          return `${path} has an invalid binary tag`;
        }
        return null;
      }
      case 'blob-reference': {
        if (!exactKeys(current, ['$figdiff', 'payload'])) {
          return `${path} has an invalid blob-reference tag`;
        }
        const issue = visit(current.payload, `${path}.payload`);
        return issue === null &&
          isPlainObject(current.payload) &&
          current.payload.$figdiff === 'bytes'
          ? null
          : issue ?? `${path}.payload is not a binary tag`;
      }
      case 'object': {
        if (!exactKeys(current, ['$figdiff', 'entries']) || !Array.isArray(current.entries)) {
          return `${path} has an invalid escaped-object tag`;
        }
        let previous: string | null = null;
        for (const [index, entry] of current.entries.entries()) {
          if (
            !isPlainObject(entry) ||
            !exactKeys(entry, ['key', 'value']) ||
            typeof entry.key !== 'string' ||
            (previous !== null && compareStrings(previous, entry.key) >= 0)
          ) {
            return `${path}.entries[${index}] is not a canonical object entry`;
          }
          previous = entry.key;
          const issue = visit(entry.value, `${path}.entries[${index}].value`);
          if (issue !== null) return issue;
        }
        return null;
      }
      default:
        return `${path} has an unknown $figdiff tag`;
    }
  };

  return visit(value, 'value');
}

export interface BinaryPayload {
  readonly id: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly base64: string;
}

const digestCache = new WeakMap<Uint8Array, string>();
const blobReferenceMarker = Symbol('figdiff.blob-reference');

interface ProjectedBlobReference {
  readonly [blobReferenceMarker]: true;
  readonly bytes: Uint8Array;
}

export type ValueProjector = (
  value: unknown,
  path: readonly string[],
) => unknown;

export interface ValueTraversalOptions {
  readonly projector?: ValueProjector;
  readonly path?: readonly string[];
}

export interface EqualityOptions {
  readonly beforeProjector?: ValueProjector;
  readonly afterProjector?: ValueProjector;
  readonly path?: readonly string[];
}

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

export function bytesEqual(
  before: Uint8Array,
  after: Uint8Array,
): boolean {
  if (before.byteLength !== after.byteLength) return false;
  for (let index = 0; index < before.byteLength; index += 1) {
    if (before[index] !== after[index]) return false;
  }
  return true;
}

export function sha256Bytes(bytes: Uint8Array): string {
  const cached = digestCache.get(bytes);
  if (cached !== undefined) return cached;
  const digest = createHash('sha256').update(bytes).digest('hex');
  digestCache.set(bytes, digest);
  return digest;
}

export function createBlobReference(
  bytes: Uint8Array,
): ProjectedBlobReference {
  return { [blobReferenceMarker]: true, bytes };
}

function isBlobReference(value: unknown): value is ProjectedBlobReference {
  return (
    value !== null &&
    typeof value === 'object' &&
    blobReferenceMarker in value
  );
}

function pathLabel(path: readonly string[]): string {
  return path.length === 0 ? '<root>' : encodeJsonPointer(path);
}

function unsupported(path: readonly string[], detail: string): never {
  throw new FigDiffError(
    'E_UNSUPPORTED_VALUE',
    `${pathLabel(path)}: ${detail}`,
  );
}

export function supportedObjectKeys(
  value: object,
  path: readonly string[],
): string[] {
  if (Object.getOwnPropertySymbols(value).length > 0) {
    unsupported(path, 'symbol keys are not supported');
  }
  return Object.keys(value).sort(compareStrings);
}

export function readSupportedProperty(
  value: object,
  key: string,
  path: readonly string[],
): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor === undefined || !('value' in descriptor)) {
    unsupported([...path, key], 'accessor properties are not supported');
  }
  return descriptor.value;
}

function assertDenseArray(value: readonly unknown[], path: readonly string[]): void {
  if (Object.getOwnPropertySymbols(value).length > 0) {
    unsupported(path, 'symbol keys are not supported');
  }
  const keys = Object.keys(value);
  if (keys.length !== value.length) {
    unsupported(path, 'sparse arrays and additional array properties are not supported');
  }
  for (let index = 0; index < value.length; index += 1) {
    if (!(index in value) || keys[index] !== String(index)) {
      unsupported(path, 'sparse arrays and additional array properties are not supported');
    }
  }
}

function project(
  value: unknown,
  projector: ValueProjector | undefined,
  path: readonly string[],
): unknown {
  return projector === undefined ? value : projector(value, path);
}

export class BinaryPayloadStore {
  readonly #payloads = new Map<string, Uint8Array>();

  reference(bytes: Uint8Array): BinaryValue {
    const sha256 = sha256Bytes(bytes);
    const id = `sha256:${sha256}`;
    const existing = this.#payloads.get(id);
    if (existing !== undefined && !bytesEqual(existing, bytes)) {
      throw new FigDiffError(
        'E_HASH_COLLISION',
        `different binary payloads have SHA-256 ${sha256}`,
      );
    }
    if (existing === undefined) this.#payloads.set(id, bytes);
    return { $figdiff: 'bytes', payloadId: id, byteLength: bytes.byteLength, sha256 };
  }

  has(id: string): boolean {
    return this.#payloads.has(id);
  }

  toJSON(): readonly BinaryPayload[] {
    return [...this.#payloads.entries()]
      .sort(([left], [right]) => compareStrings(left, right))
      .map(([id, bytes]) => {
        const sha256 = id.slice('sha256:'.length);
        return {
          id,
          byteLength: bytes.byteLength,
          sha256,
          base64: Buffer.from(
            bytes.buffer,
            bytes.byteOffset,
            bytes.byteLength,
          ).toString('base64'),
        };
      });
  }
}

export function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Spec-v2 §1.2, §3.2 and §7.1 order by Unicode code points. `compareStrings`
 * above orders by UTF-16 code unit instead, which disagrees for astral
 * characters: a leading surrogate `U+D800`–`U+DBFF` sorts before
 * `U+E000`–`U+FFFF` even though every code point it encodes is far above them.
 * Ordering is part of the output contract, so it is computed on code points here
 * rather than approximated. JSON v1 keeps `compareStrings`, whose byte-for-byte
 * output is frozen.
 */
export function compareCodePoints(left: string, right: string): number {
  if (left === right) return 0;
  const leftPoints = [...left];
  const rightPoints = [...right];
  const shared = Math.min(leftPoints.length, rightPoints.length);
  for (let index = 0; index < shared; index += 1) {
    // Both arrays hold whole code points, so `codePointAt(0)` is the character.
    const a = leftPoints[index]?.codePointAt(0) ?? 0;
    const b = rightPoints[index]?.codePointAt(0) ?? 0;
    if (a !== b) return a < b ? -1 : 1;
  }
  return leftPoints.length - rightPoints.length;
}

export function encodeJsonPointer(path: readonly string[]): string {
  if (path.length === 0) return '';
  return `/${path
    .map((segment) => segment.replaceAll('~', '~0').replaceAll('/', '~1'))
    .join('/')}`;
}

/**
 * The inverse contract of `encodeJsonPointer` (spec section 5.3): RFC 6901
 * accepts the empty pointer and `/`-separated tokens whose only `~` escapes are
 * `~0` and `~1`. Every path this tool produces satisfies it, so a path that does
 * not came from outside — a saved `--json` document or a library caller — and is
 * not a canonical path, however printable it looks.
 */
export function isJsonPointer(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value === '') return true;
  if (!value.startsWith('/')) return false;
  return !/~(?![01])/.test(value);
}

export function toCanonicalValue(
  input: unknown,
  payloads: BinaryPayloadStore,
  options: ValueTraversalOptions = {},
): CanonicalValue {
  const path = options.path ?? [];
  const active = new WeakSet<object>();

  const visit = (raw: unknown, currentPath: readonly string[]): CanonicalValue => {
    const value = project(raw, options.projector, currentPath);

    if (value === null || typeof value === 'boolean' || typeof value === 'string') {
      return value;
    }
    if (typeof value === 'number') {
      if (Number.isNaN(value)) return { $figdiff: 'number', value: 'nan' };
      if (value === Number.POSITIVE_INFINITY) {
        return { $figdiff: 'number', value: 'positive-infinity' };
      }
      if (value === Number.NEGATIVE_INFINITY) {
        return { $figdiff: 'number', value: 'negative-infinity' };
      }
      if (Object.is(value, -0)) {
        return { $figdiff: 'number', value: 'negative-zero' };
      }
      return value;
    }
    if (typeof value === 'bigint') {
      return { $figdiff: 'bigint', value: value.toString() };
    }
    if (value === undefined) return { $figdiff: 'undefined' };
    if (typeof value !== 'object') {
      unsupported(currentPath, `unsupported ${typeof value} value`);
    }

    if (isBlobReference(value)) {
      return { $figdiff: 'blob-reference', payload: payloads.reference(value.bytes) };
    }
    if (value instanceof Uint8Array) return payloads.reference(value);
    if (active.has(value)) unsupported(currentPath, 'cyclic value is not supported');

    active.add(value);
    try {
      if (Array.isArray(value)) {
        assertDenseArray(value, currentPath);
        return Array.from({ length: value.length }, (_, index) =>
          visit(
            readSupportedProperty(value, String(index), currentPath),
            [...currentPath, String(index)],
          ),
        );
      }

      if (!isPlainObject(value)) {
        unsupported(
          currentPath,
          `unsupported object ${value.constructor?.name ?? '<unknown>'}`,
        );
      }

      const keys = supportedObjectKeys(value, currentPath);
      if (keys.includes('$figdiff')) {
        return {
          $figdiff: 'object',
          entries: keys.map((key) => ({
            key,
            value: visit(readSupportedProperty(value, key, currentPath), [
              ...currentPath,
              key,
            ]),
          })),
        };
      }

      const result: Record<string, CanonicalValue> = Object.create(null) as Record<
        string,
        CanonicalValue
      >;
      for (const key of keys) {
        result[key] = visit(readSupportedProperty(value, key, currentPath), [
          ...currentPath,
          key,
        ]);
      }
      return result;
    } finally {
      active.delete(value);
    }
  };

  return visit(input, path);
}

export function valuesEqual(
  before: unknown,
  after: unknown,
  options: EqualityOptions = {},
): boolean {
  const initialPath = options.path ?? [];
  const beforeActive = new WeakSet<object>();
  const afterActive = new WeakSet<object>();

  const visit = (
    beforeRaw: unknown,
    afterRaw: unknown,
    path: readonly string[],
  ): boolean => {
    const left = project(beforeRaw, options.beforeProjector, path);
    const right = project(afterRaw, options.afterProjector, path);

    if (isBlobReference(left) || isBlobReference(right)) {
      return (
        isBlobReference(left) &&
        isBlobReference(right) &&
        bytesEqual(left.bytes, right.bytes)
      );
    }
    if (left instanceof Uint8Array || right instanceof Uint8Array) {
      return (
        left instanceof Uint8Array &&
        right instanceof Uint8Array &&
        bytesEqual(left, right)
      );
    }
    if (typeof left === 'number' || typeof right === 'number') {
      return typeof left === 'number' && typeof right === 'number' && Object.is(left, right);
    }
    if (typeof left === 'bigint' || typeof right === 'bigint') {
      return typeof left === 'bigint' && typeof right === 'bigint' && left === right;
    }
    if (
      left === null ||
      right === null ||
      typeof left !== 'object' ||
      typeof right !== 'object'
    ) {
      return Object.is(left, right);
    }

    if (Array.isArray(left) || Array.isArray(right)) {
      if (!Array.isArray(left) || !Array.isArray(right)) return false;
      assertDenseArray(left, path);
      assertDenseArray(right, path);
      if (left.length !== right.length) return false;
      if (beforeActive.has(left) || afterActive.has(right)) {
        unsupported(path, 'cyclic value is not supported');
      }
      beforeActive.add(left);
      afterActive.add(right);
      try {
        for (let index = 0; index < left.length; index += 1) {
          const key = String(index);
          if (
            !visit(
              readSupportedProperty(left, key, path),
              readSupportedProperty(right, key, path),
              [...path, key],
            )
          ) {
            return false;
          }
        }
        return true;
      } finally {
        beforeActive.delete(left);
        afterActive.delete(right);
      }
    }

    if (!isPlainObject(left) || !isPlainObject(right)) {
      unsupported(path, 'unsupported object value');
    }
    if (beforeActive.has(left) || afterActive.has(right)) {
      unsupported(path, 'cyclic value is not supported');
    }

    const leftKeys = supportedObjectKeys(left, path);
    const rightKeys = supportedObjectKeys(right, path);
    if (
      leftKeys.length !== rightKeys.length ||
      leftKeys.some((key, index) => key !== rightKeys[index])
    ) {
      return false;
    }

    beforeActive.add(left);
    afterActive.add(right);
    try {
      for (const key of leftKeys) {
        if (
          !visit(
            readSupportedProperty(left, key, path),
            readSupportedProperty(right, key, path),
            [...path, key],
          )
        ) {
          return false;
        }
      }
      return true;
    } finally {
      beforeActive.delete(left);
      afterActive.delete(right);
    }
  };

  return visit(before, after, initialPath);
}
