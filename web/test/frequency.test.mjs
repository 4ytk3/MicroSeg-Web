import assert from 'node:assert/strict';
import test from 'node:test';
import { fft2d, filterFrequency, supportsFrequency } from '../src/frequency.ts';

function pixels(width, height, sample) {
  const data = new Uint8ClampedArray(4 * width * height);
  for (let i = 0; i < width * height; i++) data.set(sample(i % width, Math.floor(i / width)), i * 4);
  return { width, height, data };
}

test('2D FFT round trip restores real and imaginary samples, including degenerate axes', () => {
  for (const [width, height] of [[16, 8], [4, 32], [1, 8], [4, 1], [1, 1]]) {
    const real = Float64Array.from({ length: width * height }, (_, i) => (17 * i + 51) % 256);
    const imag = Float64Array.from(real, (_, i) => i % 7);
    const a = real.slice(), b = imag.slice();
    fft2d(real, imag, width, height, false);
    assert.equal(real[0], a.reduce((sum, n) => sum + n));
    assert.equal(imag[0], b.reduce((sum, n) => sum + n));
    fft2d(real, imag, width, height, true);
    for (let i = 0; i < real.length; i++) {
      assert.ok(Math.abs(real[i] - a[i]) < 1e-9);
      assert.ok(Math.abs(imag[i] - b[i]) < 1e-9);
    }
  }
});

test('radial cutoff retains ±1/8 on the boundary, rejects 1/4 and diagonal (1/8,1/8)', () => {
  const wave = i => Math.round(48 * Math.cos(2 * Math.PI * i / 8));
  const source = pixels(16, 8, (x, y) => [90 + wave(x), 120 + wave(2 * y), 160 + wave(x + y), 255]);
  const low = filterFrequency(source, 'low', 0.125);
  const high = filterFrequency(source, 'high', 0.125);
  assert.deepEqual(low, pixels(16, 8, x => [90 + wave(x), 120, 160, 255]).data);
  assert.deepEqual(high, pixels(16, 8, (x, y) => [128, 128 + wave(2 * y), 128 + wave(x + y), 255]).data);
  assert.deepEqual(source.data, pixels(16, 8, (x, y) => [90 + wave(x), 120 + wave(2 * y), 160 + wave(x + y), 255]).data);
});

test('non-power-of-two edges repeat to the right and bottom, then crop and preserve alpha', () => {
  const source = pixels(3, 3, (x, y) => [40 * x, 40 * y, 200, 80 + 3 * y + x]);
  assert.deepEqual(filterFrequency(source, 'low', 0.01),
    pixels(3, 3, (x, y) => [50, 50, 200, 80 + 3 * y + x]).data);
  assert.deepEqual(filterFrequency(source, 'high', 0.01),
    pixels(3, 3, (x, y) => [78 + 40 * x, 78 + 40 * y, 128, 80 + 3 * y + x]).data);
});

test('high pass offsets DC to 128 and clips without stretching the range', () => {
  const source = pixels(8, 1, x => x ? [0, 255, 17, 255] : [255, 0, 17, 255]);
  assert.deepEqual(filterFrequency(source, 'high', 0.01),
    pixels(8, 1, x => x ? [96, 160, 128, 255] : [255, 0, 128, 255]).data);
});

test('Nyquist on one axis passes at 0.50, diagonal checkerboard stays in high pass', () => {
  const source = pixels(8, 4, (x, y) => [x % 2 ? 160 : 96, (x + y) % 2 ? 190 : 66, 75, 255]);
  assert.deepEqual(filterFrequency(source, 'low', 0.5),
    pixels(8, 4, x => [x % 2 ? 160 : 96, 128, 75, 255]).data);
  assert.deepEqual(filterFrequency(source, 'high', 0.5),
    pixels(8, 4, (x, y) => [128, (x + y) % 2 ? 190 : 66, 128, 255]).data);
});

test('invalid or excessive dimensions, malformed pixels and unsafe cutoffs fail before processing', () => {
  assert.ok(supportsFrequency(1024, 1024));
  for (const size of [0, -1, 1.5, NaN, Infinity, 1025]) {
    assert.equal(supportsFrequency(size, 1), false);
    assert.equal(supportsFrequency(1, size), false);
  }
  const source = pixels(1, 1, () => [10, 20, 30, 255]);
  assert.throws(() => filterFrequency({ ...source, width: 2 }, 'low', 0.1), RangeError);
  assert.throws(() => filterFrequency(source, 'off', 0.1), RangeError);
  assert.throws(() => fft2d(new Float64Array(3), new Float64Array(3), 3, 1, false), RangeError);
  for (const cutoff of [0, -0.1, NaN, Infinity, 0.51]) {
    assert.throws(() => filterFrequency(source, 'high', cutoff), RangeError);
  }
});
