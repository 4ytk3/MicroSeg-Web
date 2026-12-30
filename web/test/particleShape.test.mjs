import assert from 'node:assert/strict';
import test from 'node:test';
import { editMaskSegment } from '../src/editableMask.ts';
import { measureParticleShape } from '../src/particleShape.ts';
import { measurePolygon, parseCalibration } from '../src/polygon.ts';

const points = (...vertices) => vertices.map(([x, y]) => ({ x, y }));

function maskFromRows(...rows) {
  const pixels = Uint8Array.from(rows.join(''), Number);
  return { mask: { width: rows[0].length, height: rows.length, pixels,
    pixelCount: pixels.reduce((sum, pixel) => sum + pixel, 0) } };
}

function near(actual, expected) {
  assert.equal(typeof actual, 'number');
  assert.ok(Math.abs(actual - expected) <= 1e-12 * Math.max(1, Math.abs(expected)),
    `expected ${expected}, received ${actual}`);
}

function checkShape(result, area, perimeter, maxFeret, minFeret) {
  assert.ok(result);
  assert.equal(result.px.area, area);
  assert.equal(result.px.perimeter, perimeter);
  near(result.px.equivalentCircleDiameter, 2 * Math.sqrt(area / Math.PI));
  near(result.px.maxFeret, maxFeret);
  near(result.px.minFeret, minFeret);
  near(result.circularity, 4 * Math.PI * area / perimeter ** 2);
  near(result.aspectRatio, maxFeret / minFeret);
}

test('rectangles use whole cells, source-pixel area and scalar nm/px calibration', () => {
  const rectangle = points([0, 0], [4, 0], [4, 2], [0, 2]);
  const tall = points([0, 0], [2, 0], [2, 4], [0, 4]);
  const scale = parseCalibration(' 2.5 ');
  const result = measureParticleShape({ points: rectangle }, 4, 2, scale);
  checkShape(result, 8, 12, Math.sqrt(20), 2);
  assert.equal(result.px.area, measurePolygon(rectangle, 4, 2));
  assert.deepEqual(result, measureParticleShape({ points: [...rectangle].reverse() }, 4, 2, scale));
  assert.deepEqual(result, measureParticleShape({ points: tall }, 2, 4, scale));
  assert.deepEqual(result, measureParticleShape(maskFromRows('1111', '1111'), 4, 2, scale));
  assert.equal(result.nm.area, 50);
  for (const length of ['perimeter', 'equivalentCircleDiameter', 'maxFeret', 'minFeret']) {
    near(result.nm[length], result.px[length] * 2.5);
  }
});

test('a rotated diamond has an oblique minimum Feret and polygon/mask parity', () => {
  const diamond = points([4, 0], [8, 4], [4, 8], [0, 4]);
  const mask = maskFromRows('00011000', '00111100', '01111110', '11111111',
    '11111111', '01111110', '00111100', '00011000');
  const result = measureParticleShape({ points: diamond }, 8, 8);
  checkShape(result, 40, 32, Math.sqrt(68), 5 * Math.SQRT2);
  assert.equal(result.px.area, measurePolygon(diamond, 8, 8));
  assert.deepEqual(result, measureParticleShape(mask, 8, 8));
});

test('concavities contribute to perimeter and adjacent raster spans share their edge', () => {
  checkShape(measureParticleShape(maskFromRows('111', '100', '100'), 3, 3),
    5, 12, Math.sqrt(18), 2 * Math.SQRT2);
  const notched = points([0, 0], [4, 0], [4, 4], [3, 4], [2, 1], [1, 4], [0, 4]);
  const result = measureParticleShape({ points: notched }, 4, 4);
  checkShape(result, 14, 18, Math.sqrt(32), 4);
  assert.deepEqual(result, measureParticleShape(maskFromRows('1111', '1111', '1111', '1001'), 4, 4));
});

test('the perimeter includes holes and edited tiles contribute their current pixels', () => {
  const ring = maskFromRows('11111', '10001', '10001', '10001', '11111');
  checkShape(measureParticleShape(ring, 5, 5), 16, 32, Math.sqrt(50), 5);

  const width = 35, height = 34;
  const pixels = new Uint8Array(width * height);
  for (let y = 30; y < 34; y++) pixels.fill(1, y * width + 30, y * width + 34);
  const base = { width, height, pixels, pixelCount: 16 };
  const first = { x: 31, y: 31 }, second = { x: 32, y: 32 };
  const edited = editMaskSegment(base, first, second, 0);
  checkShape(measureParticleShape({ mask: { ...edited, pixelCount: 999 }, pixels: 999 }, width, height),
    14, 24, Math.sqrt(32), 4);
  checkShape(measureParticleShape({ mask: base }, width, height), 16, 16, Math.sqrt(32), 4);
});

test('one cell has positive widths and disconnected cells use their joint hull', () => {
  checkShape(measureParticleShape(maskFromRows('1'), 1, 1), 1, 4, Math.SQRT2, 1);
  checkShape(measureParticleShape(maskFromRows('1000', '0000', '0000', '0001'), 4, 4),
    2, 8, 4 * Math.SQRT2, Math.SQRT2);
});

test('empty masks have zero area, perimeter and equivalent diameter and undefined widths and ratios', () => {
  const emptyDimensions = { area: 0, perimeter: 0, equivalentCircleDiameter: 0, maxFeret: null, minFeret: null };
  assert.deepEqual(measureParticleShape(maskFromRows('000'), 3, 1, 2), {
    px: emptyDimensions, nm: emptyDimensions, circularity: null, aspectRatio: null,
  });
});

test('invalid geometry returns null', () => {
  for (const invalid of [
    points([0, 0], [3, 0], [3, 4]),
    points([0, 0], [2, 2], [1, 1]),
    points([0, 0], [3, 3], [2, 3], [3, 0]),
    points([0, 0], [0.5, 2], [2, 0]),
    points([0, 0], [NaN, 2], [2, 0]),
    points([0, 0], [2, 0], [2, 2], [0, 0]),
    points([0, 0], [2, 0]),
    new Array(3),
  ]) assert.equal(measureParticleShape({ points: invalid }, 3, 3), null);
  assert.equal(measureParticleShape(null, 3, 3), null);

  const { mask } = maskFromRows('11');
  assert.equal(measureParticleShape({ mask }, 2, 2), null);
  assert.equal(measureParticleShape({ mask }, 0, 1), null);
  assert.equal(measureParticleShape({ mask }, 2.5, 1), null);
  assert.equal(measureParticleShape({ mask: { ...mask, pixels: new Uint8Array(1) } }, 2, 1), null);
  assert.equal(measureParticleShape(maskFromRows('12'), 2, 1), null);
  const tiles = new Map([[0, new Map([[0, new Uint8Array(1)]])]]);
  assert.equal(measureParticleShape({ mask: { ...mask, tiles } }, 2, 1), null);
});

test('missing or invalid calibration preserves raw values, and each conversion is checked', () => {
  const mask = maskFromRows('1');
  const raw = measureParticleShape(mask, 1, 1);
  assert.equal(raw.nm, null);
  for (const scale of [null, NaN, Infinity, 0, -1, { x: 1, y: 2 }]) {
    assert.deepEqual(measureParticleShape(mask, 1, 1, scale), raw);
  }
  for (const scale of [1e-200, 1e154]) {
    const result = measureParticleShape(maskFromRows('11'), 2, 1, scale);
    assert.equal(result.nm.area, null);
    assert.equal(result.nm.minFeret, scale);
    assert.equal(result.nm.perimeter, 6 * scale);
  }
  const result = measureParticleShape(mask, 1, 1, 1e308);
  assert.equal(result.nm.perimeter, null);
  assert.equal(result.nm.minFeret, 1e308);
  assert.equal(result.circularity, raw.circularity);
  assert.equal(result.aspectRatio, raw.aspectRatio);
});

test('all nonempty 3×3 masks match a reference using exposed edges and all corner pairs', () => {
  for (let pattern = 1; pattern < 512; pattern++) {
    const pixels = Uint8Array.from({ length: 9 }, (_, i) => (pattern >> i) & 1);
    const pixel = (x, y) => x >= 0 && x < 3 && y >= 0 && y < 3 ? pixels[y * 3 + x] : 0;
    let area = 0, perimeter = 0;
    const corners = new Set();
    for (let y = 0; y < 3; y++) {
      for (let x = 0; x < 3; x++) {
        if (!pixel(x, y)) continue;
        area++;
        perimeter += 4 - pixel(x - 1, y) - pixel(x + 1, y) - pixel(x, y - 1) - pixel(x, y + 1);
        const topLeft = y * 4 + x;
        for (const offset of [0, 1, 4, 5]) corners.add(topLeft + offset);
      }
    }
    const vertices = Array.from(corners, i => [i % 4, Math.floor(i / 4)]);
    let maxFeret = 0, minFeret = Infinity;
    for (const [i, [x, y]] of vertices.entries()) {
      for (const [otherX, otherY] of vertices.slice(i + 1)) {
        const dx = otherX - x, dy = otherY - y;
        const length = Math.hypot(dx, dy);
        maxFeret = Math.max(maxFeret, length);
        const projections = vertices.map(([vx, vy]) => dx * vy - dy * vx);
        minFeret = Math.min(minFeret, (Math.max(...projections) - Math.min(...projections)) / length);
      }
    }
    const mask = { width: 3, height: 3, pixels, pixelCount: area };
    checkShape(measureParticleShape({ mask }, 3, 3), area, perimeter, maxFeret, minFeret);
  }
});
