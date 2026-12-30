import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calibrationFromScaleBar, detectScaleBars } from '../src/scaleBar.ts';

function image(width, height, sample) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const value = sample(x, y);
      data.set(typeof value === 'number' ? [value, value, value, 255] : value, (y * width + x) * 4);
    }
  }
  return { width, height, data };
}

test('finds a bright bar over texture at its original pixel bounds', () => {
  const input = image(173, 91, (x, y) =>
    x >= 87 && x < 149 && y >= 72 && y < 76 ? 234 + x % 3 : 41 + (x * 7 + y * 11) % 24);
  const original = input.data.slice();
  assert.deepEqual(detectScaleBars(input), [{ x: 87, y: 72, width: 62, height: 4 }]);
  assert.deepEqual(input.data, original);
});

test('finds dark and bright bars independently, including a bar at the image edge', () => {
  const input = image(121, 81, (x, y) => {
    if (x >= 80 && y >= 79) return 7;
    if (x >= 12 && x < 42 && y === 13) return 249;
    return 132;
  });
  assert.deepEqual(detectScaleBars(input), [
    { x: 12, y: 13, width: 30, height: 1 },
    { x: 80, y: 79, width: 41, height: 2 },
  ]);
});

test('rejects uniform, gradient, low contrast, vertical, thick, and full-width features', () => {
  const examples = [
    () => 180,
    (x, y) => x + y,
    (x, y) => x >= 15 && x < 83 && y >= 30 && y < 33 ? 129 : 110,
    (x, y) => x >= 15 && x < 19 && y >= 10 && y < 60 ? 255 : 100,
    (x, y) => x >= 30 && x < 61 && y >= 10 && y < 40 ? 255 : 100,
    (x, y) => y >= 40 && y < 43 ? 255 : 100,
    (x, y) => x >= 30 && x < 61 && y >= 40 ? 255 : 100,
    (x, y) => x >= 30 && x < 61 && y >= 40 && y < 43 ? [255, 255, 255, 0] : 100,
  ];
  for (const sample of examples) assert.deepEqual(detectScaleBars(image(100, 80, sample)), []);
});

test('empty, malformed or out-of-limit image data has no candidates', () => {
  const data = new Uint8ClampedArray(128);
  for (const [width, height] of [[0, 12], [-1, 12], [12.5, 3], [32, 32], [16_000_001, 1]]) {
    assert.deepEqual(detectScaleBars({ width, height, data }), []);
  }
});

test('converts printed nm and µm to nm per original pixel', () => {
  assert.equal(calibrationFromScaleBar('124', 'nm', 62, 173 * 91), 2);
  assert.equal(calibrationFromScaleBar('0.124', 'µm', 62, 173 * 91), 2);
  assert.equal(calibrationFromScaleBar(' 1e-3 ', 'µm', 40, 100), 0.025);
});

test('rejects invalid lengths and conversions outside the usable area range', () => {
  const invalid = ['', '-10', '0', 'Infinity', 'NaN', '0x10', '1,5', '1e-999', '1e-200', '1e200'];
  for (const length of invalid) assert.equal(calibrationFromScaleBar(length, 'nm', 40, 100), null);
  assert.equal(calibrationFromScaleBar('1e308', 'µm', 40, 100), null);
  assert.equal(calibrationFromScaleBar('1e154', 'nm', 1, 100), null);
  assert.equal(calibrationFromScaleBar('1e150', 'nm', 1, 16_000_000), 1e150);
  assert.equal(calibrationFromScaleBar('1e150', 'nm', 1, 500_000_000), null);
  for (const width of [0, -1, 0.5, Infinity, 101]) {
    assert.equal(calibrationFromScaleBar('20', 'nm', width, 100), null);
  }
});
