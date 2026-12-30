import assert from 'node:assert/strict';
import test from 'node:test';
import { ORIGINAL_DISPLAY, reducePreviewNoise } from '../src/displayAdjustments.ts';

test('display reset turns off before/after and centers the divider', () => {
  assert.equal(ORIGINAL_DISPLAY.beforeAfter, false);
  assert.equal(ORIGINAL_DISPLAY.divider, 50);
});

test('denoise uses original cross neighbors and repeats edge pixels', () => {
  const values = [48, 48, 48, 48, 240, 48, 48, 48, 240];
  const data = Uint8ClampedArray.from(values.flatMap(value => [value, value, 100, 255]));

  reducePreviewNoise({ data, width: 3, height: 3 });

  const expected = [48, 72, 48, 72, 144, 96, 48, 96, 192];
  assert.deepEqual([...data], expected.flatMap(value => [value, value, 100, 255]));
});

test('denoise keeps alpha and leaves nonopaque pixels out of neighboring averages', () => {
  const data = Uint8ClampedArray.of(240, 120, 0, 0, 80, 48, 24, 255, 160, 8, 40, 255);

  reducePreviewNoise({ data, width: 1, height: 3 });

  assert.deepEqual([...data], [240, 120, 0, 0, 90, 43, 26, 255, 150, 13, 38, 255]);
  const pixel = Uint8ClampedArray.of(21, 42, 63, 255);
  reducePreviewNoise({ data: pixel, width: 1, height: 1 });
  assert.deepEqual([...pixel], [21, 42, 63, 255]);
});
