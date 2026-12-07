import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BinaryPayloadStore,
  toCanonicalValue,
  valuesEqual,
} from '../src/canonical.ts';
import { FigDiffError } from '../src/errors.ts';

test('canonical values preserve JSON edge cases and reserved keys', () => {
  const payloads = new BinaryPayloadStore();
  const value = toCanonicalValue(
    {
      $figdiff: 'source',
      missing: undefined,
      nan: Number.NaN,
      negativeZero: -0,
    },
    payloads,
  );

  assert.deepEqual(value, {
    $figdiff: 'object',
    entries: [
      { key: '$figdiff', value: 'source' },
      { key: 'missing', value: { $figdiff: 'undefined' } },
      { key: 'nan', value: { $figdiff: 'number', value: 'nan' } },
      {
        key: 'negativeZero',
        value: { $figdiff: 'number', value: 'negative-zero' },
      },
    ],
  });
  assert.deepEqual(payloads.toJSON(), []);
});

test('equality distinguishes missing, undefined, null and negative zero', () => {
  assert.equal(valuesEqual({}, { value: undefined }), false);
  assert.equal(valuesEqual({ value: undefined }, { value: null }), false);
  assert.equal(valuesEqual(0, -0), false);
  assert.equal(valuesEqual(Number.NaN, Number.NaN), true);
});

test('bigint values round-trip through canonical form without loss', () => {
  const payloads = new BinaryPayloadStore();
  const value = toCanonicalValue(
    {
      seed: 18446744073709551615n,
      zero: 0n,
      negative: -9007199254740993n,
      beyondSafeInteger: 9007199254740993n,
    },
    payloads,
  );

  assert.deepEqual(JSON.parse(JSON.stringify(value)), {
    seed: { $figdiff: 'bigint', value: '18446744073709551615' },
    zero: { $figdiff: 'bigint', value: '0' },
    negative: { $figdiff: 'bigint', value: '-9007199254740993' },
    beyondSafeInteger: { $figdiff: 'bigint', value: '9007199254740993' },
  });
  assert.equal(BigInt(value.seed.value), 18446744073709551615n);
  assert.equal(BigInt(value.negative.value), -9007199254740993n);
  assert.deepEqual(payloads.toJSON(), []);
});

test('bigint equality is exact and never coerces to number', () => {
  assert.equal(valuesEqual(0n, 0), false);
  assert.equal(valuesEqual(1n, 1), false);
  assert.equal(valuesEqual(1, 1n), false);
  assert.equal(valuesEqual(1n, 1n), true);
  assert.equal(valuesEqual(1n, 2n), false);
  assert.equal(valuesEqual(1n, '1'), false);
  assert.equal(valuesEqual(9007199254740993n, 9007199254740992n), false);
  assert.equal(valuesEqual({}, { seed: 1n }), false);
  assert.equal(valuesEqual({ seed: null }, { seed: 1n }), false);
  assert.equal(valuesEqual({ seed: 1n }, { seed: 1n }), true);
});

test('unsupported runtime values fail instead of being omitted', () => {
  const sparse = [];
  sparse.length = 1;
  assert.throws(
    () => toCanonicalValue(sparse, new BinaryPayloadStore()),
    (error) =>
      error instanceof FigDiffError && error.code === 'E_UNSUPPORTED_VALUE',
  );
});
