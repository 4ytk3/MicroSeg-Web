import assert from 'node:assert/strict';
import test from 'node:test';

import { decodeMask, encodeMask } from '../src/maskWire.ts';

// Keep the same known answers in core/test_mask_wire.py.
const fixtures = [
  [1, 1, [0], 'AA==', 0],
  [1, 1, [1], 'gA==', 1],
  [8, 1, [1, 0, 1, 0, 0, 1, 0, 1], 'pQ==', 4],
  [3, 2, [1, 0, 1, 0, 1, 1], 'rA==', 4],
  [5, 4, [1, 1, 1, 1, 1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1], '+//w', 19],
  [3, 3, [1, 1, 1, 1, 0, 1, 1, 1, 1], '94A=', 8],
  [3, 3, [1, 0, 0, 0, 1, 0, 0, 0, 1], 'iIA=', 3],
];

const badData = [
  null, 42, 'gA', 'gA==\n', 'g A=', 'gA=\n', 'gA==AAAA', 'gAAA', '!!!!', '_A==', '-A==',
  'gÁ==', 'gB==', 'gQ==',
];

test('mask wire known answers', () => {
  for (const [width, height, values, data, pixelCount] of fixtures) {
    const pixels = Uint8Array.from(values);
    const wire = { width, height, data };
    assert.deepEqual(encodeMask(pixels, width, height), wire, data);
    assert.deepEqual(decodeMask(wire, width, height), { width, height, pixels, pixelCount }, data);
  }
});

test('accepts and normalizes integral JSON dimensions', () => {
  const pixels = Uint8Array.of(1);
  const canonical = { width: 1, height: 1, data: 'gA==' };
  const decoded = { width: 1, height: 1, pixels, pixelCount: 1 };
  for (const token of ['1', '1.0', '1e0', '10e-1']) {
    const wire = JSON.parse(`{"width":${token},"height":${token},"data":"gA=="}`);
    assert.deepEqual(decodeMask(wire, 1, 1), decoded, token);
    const { width, height } = wire;
    assert.deepEqual(decodeMask(canonical, width, height), decoded, token);
    assert.deepEqual(encodeMask(pixels, width, height), canonical, token);
  }
});

test('rejects invalid JSON dimension values', () => {
  const wire = { width: 1, height: 1, data: 'gA==' };
  for (const token of ['true', 'false', '"1"', 'null', '1.5', '0', '-0.0', '-1e0',
    '16385.0', '1e309', '-1e309']) {
    const dimension = JSON.parse(token);
    for (const key of ['width', 'height']) {
      assert.throws(() => decodeMask({ ...wire, [key]: dimension }, 1, 1), TypeError, `${key}: ${token}`);
    }
  }
});

test('separate masks preserve holes and overlap', () => {
  const [ring, diagonal] = fixtures.slice(-2).map(([width, height, , data]) =>
    decodeMask({ width, height, data }, width, height).pixels);
  assert.deepEqual([ring[4], diagonal[4]], [0, 1]);
  assert.deepEqual([ring[0], diagonal[0]], [1, 1]);
  ring[0] = 0;
  assert.equal(diagonal[0], 1);
});

test('rejects invalid wire payloads', () => {
  const wire = { width: 1, height: 1, data: 'gA==' };
  for (const value of [
    null, [], { width: 1, height: 1 }, { ...wire, extra: true },
    ...badData.map(data => ({ ...wire, data })),
  ]) {
    assert.throws(() => decodeMask(value, 1, 1), TypeError);
  }
  for (const data of ['94==', '94B=', '94E=', '94AAAA==']) {
    assert.throws(() => decodeMask({ width: 3, height: 3, data }, 3, 3), TypeError);
  }
});

test('rejects invalid dimensions in each direction', () => {
  const wire = { width: 1, height: 1, data: 'gA==' };
  for (const [width, height] of [
    [0, 1], [1, -1], [true, 1], ['1', 1], [1, 1.5],
    [16_385, 1], [4_001, 4_000], [3, 2],
  ]) {
    assert.throws(() => decodeMask({ ...wire, width, height }, 1, 1), TypeError);
    assert.throws(() => decodeMask(wire, width, height), TypeError);
    assert.throws(() => encodeMask(Uint8Array.of(1), width, height), TypeError);
  }
  assert.throws(() => decodeMask({ width: 3, height: 2, data: 'rA==' }, 2, 3), TypeError);
});

test('rejects invalid pixel buffers', () => {
  for (const pixels of [null, [1, 0], Uint8ClampedArray.of(1, 0), Uint8Array.of(1), Uint8Array.of(1, 2)]) {
    assert.throws(() => encodeMask(pixels, 2, 1), TypeError);
  }
});
