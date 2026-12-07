import assert from 'node:assert/strict';
import test from 'node:test';
import { formatCssNumber, formatCssPercentage, formatCssTracking, formatInspectValue } from '../src/inspect/format.ts';

test('order formatting validates semantic labels and quotes names separately from occurrence markers', () => {
  const rendered = formatInspectValue({ state: 'value', value: JSON.stringify([
    { name: 'A', occurrence: { index: 1, total: 2 } },
    { name: 'A [1/2]', occurrence: null },
    { name: 'A -> B\n\u202e"', occurrence: null },
    { name: null, occurrence: null },
    { name: '<unnamed>', occurrence: null },
  ]) }, 'order');
  assert.equal(rendered, '"A" [1/2] -> "A [1/2]" -> "A -> B\\n\\u202E\\"" -> <unnamed> -> "<unnamed>"');
  assert.equal(formatInspectValue({ state: 'value', value: '[]' }, 'order'), '(empty)');
  assert.equal(formatInspectValue({ state: 'absent' }, 'order'), 'absent');
  assert.equal(formatInspectValue({ state: 'unavailable', reason: 'unsupported-projection' }, 'order'), 'needs manual review');
  for (const payload of [
    'bad-json', '{}', '[null]', '["name"]',
    JSON.stringify([{ name: 'A' }]),
    JSON.stringify([{ name: 2, occurrence: null }]),
    JSON.stringify([{ name: 'A', occurrence: null, id: 'private-node-id' }]),
    ...[0, 1.5, 3].map(index => JSON.stringify([{ name: 'A', occurrence: { index, total: 2 } }])),
    JSON.stringify([{ name: 'A', occurrence: { index: 1, total: 1 } }]),
    JSON.stringify([{ name: 'A', occurrence: { index: 1, total: 2, extra: true } }]),
  ]) assert.throws(() => formatInspectValue({ state: 'value', value: payload }, 'order'), error => error.code === 'E_PROJECT');
});

test('CSS decimals remove float32 artifacts without hiding distinct stored values', () => {
  for (const n of [0.4, 0.8, 1.2, -0.011, 0.0001, 100.12346]) {
    const stored = Math.fround(n);
    assert.equal(formatCssNumber(stored), String(n));
    assert.equal(Math.fround(Number(formatCssNumber(stored))), stored);
  }
  const adjacent = new Float32Array([0.4]);
  const bits = new Uint32Array(adjacent.buffer);
  bits[0] += 1;
  assert.notEqual(formatCssNumber(Math.fround(0.4)), formatCssNumber(adjacent[0]));
  assert.equal(formatCssNumber(0.123456789123), '0.123456789123', 'double precision is preserved');
  assert.equal(formatCssNumber(0), '0');
  assert.equal(formatCssNumber(-0), '0');
});

test('scaled float32 percentages render the observed CSS decimal without hiding adjacent multipliers', () => {
  assert.equal(formatCssPercentage(Math.fround(1.3) * 100), '130');
  const adjacent = new Float32Array([1.3]);
  new Uint32Array(adjacent.buffer)[0] += 1;
  assert.notEqual(formatCssPercentage(adjacent[0] * 100), '130');
  assert.equal(formatCssPercentage(123.456789), '123.456789');
});

test('computed letter spacing removes arithmetic noise without discarding double precision', () => {
  assert.equal(formatCssTracking(-5 / 100 * 56, 56), '-2.8');
  assert.equal(formatCssTracking(2 / 100 * 36, 36), '0.72');
  assert.equal(formatCssTracking(-5, 110), '-5');
  assert.equal(formatCssTracking(0.123456789123, 16), '0.123456789123');
  assert.equal(formatCssTracking(1.234567, 0), '1.234567');
  const adjacent = new Float32Array([1.2]);
  new Uint32Array(adjacent.buffer)[0] += 1;
  assert.equal(formatCssTracking(Math.fround(1.2) / 100 * 16, 16), '0.192');
  assert.notEqual(formatCssTracking(adjacent[0] / 100 * 16, 16), '0.192');
});
