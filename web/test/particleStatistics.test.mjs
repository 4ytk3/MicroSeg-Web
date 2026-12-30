import assert from 'node:assert/strict';
import test from 'node:test';
import { particleSizeDistribution, selectParticleIds } from '../src/particleStatistics.ts';

const annotation = (id, pixels, excluded = false) => ({ id, pixels, excluded });
const diameter = pixels => 2 * Math.sqrt(pixels / Math.PI);

test('inverse empirical CDF uses exact count and projected-area thresholds', () => {
  const annotations = [annotation(90, 16), annotation(3, 25), annotation(60, 4), annotation(20, 9),
    annotation(15, 36), annotation(7, 1), annotation(70, 25), annotation(5, 4), annotation(38, 16),
    annotation(11, 9)];
  const count = particleSizeDistribution(annotations);
  const area = particleSizeDistribution(annotations, { weighting: 'area' });

  assert.equal(count.unit, 'px');
  assert.equal(count.weighting, 'count');
  assert.equal(count.count, 10);
  assert.equal(count.histogram.length, 10);
  assert.deepEqual(count.percentiles, { d10: diameter(1), d50: diameter(9), d90: diameter(25) });
  assert.deepEqual(area.percentiles, { d10: diameter(9), d50: diameter(25), d90: diameter(36) });
  const sizes = [1, 4, 9, 16, 25, 36].map(diameter);
  assert.deepEqual(count.cumulative, sizes.map((diameter, i) => ({
    diameter, fraction: [0.1, 0.3, 0.5, 0.7, 0.9, 1][i],
  })));
  assert.deepEqual(area.cumulative, sizes.map((diameter, i) => ({
    diameter, fraction: [1, 9, 27, 59, 109, 145][i] / 145,
  })));
  assert.deepEqual(count.particles.map(({ id }) => id), [7, 5, 60, 11, 20, 38, 90, 3, 70, 15]);
  assert.deepEqual(particleSizeDistribution([...annotations].reverse()), count);
});

test('histogram and range selection agree at an internal edge, ties and the sample maximum', () => {
  const annotations = [annotation(700, 25), annotation(90, 9), annotation(30, 1), annotation(50, 9)];
  for (const weighting of ['count', 'area']) {
    const result = particleSizeDistribution(annotations, { weighting, binCount: 2 });
    const [lower, upper] = result.histogram;
    assert.deepEqual(lower, { min: diameter(1), max: diameter(9), includeMax: false,
      count: 1, fraction: weighting === 'count' ? 1 / 4 : 1 / 44, ids: [30] });
    assert.deepEqual(upper, { min: diameter(9), max: diameter(25), includeMax: true,
      count: 3, fraction: weighting === 'count' ? 3 / 4 : 43 / 44, ids: [50, 90, 700] });
    assert.deepEqual(selectParticleIds(result, lower), lower.ids);
    assert.deepEqual(selectParticleIds(result, upper), upper.ids);
    assert.deepEqual(selectParticleIds(result, { min: diameter(9), max: diameter(9) }), [50, 90]);
    assert.deepEqual(selectParticleIds(result, { min: diameter(9), max: diameter(9), includeMax: false }), []);
    assert.deepEqual(selectParticleIds(result, { min: 0, max: diameter(25) }), [30, 50, 90, 700]);
    assert.deepEqual(selectParticleIds(result, { min: 6, max: 10 }), []);
  }
  const sparse = particleSizeDistribution(annotations, { binCount: 5 });
  assert.deepEqual(sparse.histogram.map(bin => bin.count), [1, 0, 2, 0, 1]);
  assert.ok(sparse.histogram.filter(bin => !bin.count).every(bin => bin.fraction === 0));
});

test('calibration preserves exact-edge membership, histogram weights and selection IDs', () => {
  const annotations = [annotation(3, 9), annotation(2, 4), annotation(1, 1)];
  for (const weighting of ['count', 'area']) {
    for (const scale of [null, 0.3, 1.1, 2.5]) {
      const result = particleSizeDistribution(annotations, { weighting, scale, binCount: 2 });
      const [left, right] = result.histogram;
      assert.equal(result.unit, scale === null ? 'px' : 'nm');
      assert.deepEqual([left.ids, right.ids], [[1], [2, 3]]);
      assert.deepEqual([left.fraction, right.fraction], weighting === 'count' ? [1 / 3, 2 / 3] : [1 / 14, 13 / 14]);
      assert.equal(left.max, diameter(4) * (scale ?? 1));
      assert.equal(right.min, left.max);
      for (const bin of result.histogram) assert.deepEqual(selectParticleIds(result, bin), bin.ids);
    }
  }
});

test('nearby pixel areas on each side of an exact edge remain distinct from ties', () => {
  const root = 50_000_000;
  const middle = root ** 2;
  const annotations = [annotation(90, middle), annotation(9, middle + 1), annotation(8, (root + 1) ** 2),
    annotation(7, middle - 1), annotation(6, middle), annotation(2, (root - 1) ** 2)];
  for (const weighting of ['count', 'area']) {
    const raw = particleSizeDistribution(annotations, { weighting, binCount: 2 });
    assert.deepEqual(raw.histogram.map(bin => bin.ids), [[2, 7], [6, 90, 9, 8]]);
    assert.equal(raw.cumulative.length, 5);
    for (const scale of [1.1, 2.5]) {
      const result = particleSizeDistribution(annotations, { weighting, scale, binCount: 2 });
      assert.equal(result.unit, 'nm');
      assert.deepEqual(result.histogram.map(({ ids, fraction }) => ({ ids, fraction })),
        raw.histogram.map(({ ids, fraction }) => ({ ids, fraction })));
      assert.equal(result.cumulative.length, 5);
      for (const bin of result.histogram) assert.deepEqual(selectParticleIds(result, bin), bin.ids);
    }
  }
});

test('a displayed edge rounded onto a left-hand observation moves above it', () => {
  const middle = 60_000_000 ** 2;
  // The midpoint of sqrt(middle - 1) and sqrt(middle + 2) is strictly above sqrt(middle).
  const annotations = [annotation(1, middle - 1), annotation(2, middle), annotation(3, middle + 2)];
  for (const scale of [null, 0.3, 2.5]) {
    const result = particleSizeDistribution(annotations, { scale, binCount: 2 });
    const [left, right] = result.histogram;
    assert.equal(result.unit, scale === null ? 'px' : 'nm');
    assert.deepEqual([left.ids, right.ids], [[1, 2], [3]]);
    assert.ok(left.max > result.particles[1].diameter && left.max <= result.particles[2].diameter);
    assert.equal(right.min, left.max);
    assert.deepEqual(selectParticleIds(result, left), [1, 2]);
    assert.deepEqual(selectParticleIds(result, right), [3]);
  }
});

test('only cached pixel areas are read and empty or excluded annotations do not enter the sample', () => {
  const shape = Object.freeze({ ...annotation(22, 9),
    get points() { assert.fail('polygon geometry read'); } });
  const mask = Object.freeze({ ...annotation(8, 4),
    get mask() { assert.fail('mask geometry read'); } });
  const ignored = [annotation(6, 0), annotation(11, 100, true)];
  const annotations = Object.freeze([shape, ...ignored, mask]);
  const result = particleSizeDistribution(annotations);
  assert.deepEqual(result.particles, [
    { id: 8, pixels: 4, diameter: diameter(4) }, { id: 22, pixels: 9, diameter: diameter(9) },
  ]);
  for (const sample of [[], ignored]) {
    const empty = particleSizeDistribution(sample, { scale: 2.5, weighting: 'area' });
    assert.deepEqual(empty, { unit: 'nm', weighting: 'area', count: 0, particles: [],
      percentiles: { d10: null, d50: null, d90: null }, cumulative: [], histogram: [] });
    assert.deepEqual(selectParticleIds(empty, { min: 0, max: 10 }), []);
  }
});

test('scalar calibration converts all diameter outputs together and preserves area fractions', () => {
  const annotations = [annotation(3, 16), annotation(2, 4), annotation(5, 1)];
  const options = { weighting: 'area', binCount: 2 };
  const raw = particleSizeDistribution(annotations, options);
  const scale = 2;
  const calibrated = particleSizeDistribution(annotations, { ...options, scale });
  assert.equal(calibrated.unit, 'nm');
  for (const key of ['d10', 'd50', 'd90']) {
    assert.equal(calibrated.percentiles[key], raw.percentiles[key] * scale);
  }
  assert.deepEqual(calibrated.cumulative, raw.cumulative.map(point => ({
    diameter: point.diameter * scale, fraction: point.fraction,
  })));
  assert.deepEqual(calibrated.histogram, raw.histogram.map(bin => ({
    ...bin, min: bin.min * scale, max: bin.max * scale,
  })));
  assert.deepEqual(selectParticleIds(calibrated, { min: 0, max: 2.5 }), [5]);
  for (const scale of [null, 0, -2, NaN, Infinity, { x: 1, y: 2 }, 1e308]) {
    assert.deepEqual(particleSizeDistribution(annotations, { ...options, scale }), raw);
  }
});

test('one or more identical diameters form a single closed bin and one CDF step', () => {
  for (const annotations of [[annotation(9, 4)], [annotation(9, 4), annotation(3, 4)]]) {
    const result = particleSizeDistribution(annotations, { binCount: 10, weighting: 'area' });
    const d = diameter(4);
    const ids = annotations.map(({ id }) => id).sort((a, b) => a - b);
    const bin = { min: d, max: d, includeMax: true, count: ids.length, fraction: 1, ids };
    assert.deepEqual(result.histogram, [bin]);
    assert.deepEqual(result.cumulative, [{ diameter: d, fraction: 1 }]);
    assert.deepEqual(result.percentiles, { d10: d, d50: d, d90: d });
    assert.deepEqual(selectParticleIds(result, bin), ids);
  }
});

test('calibration falls back to px when rounding prevents separable diameters or bin edges', () => {
  const annotations = [annotation(8, 4), annotation(19, 3), annotation(7, 1), annotation(2, 2)];
  for (const weighting of ['count', 'area']) {
    const options = { weighting, binCount: 10 };
    assert.deepEqual(particleSizeDistribution(annotations, { ...options, scale: Number.MIN_VALUE }),
      particleSizeDistribution(annotations, options));
    const endpoints = [annotation(7, 1), annotation(9, 9)];
    assert.deepEqual(particleSizeDistribution(endpoints, { ...options, scale: Number.MIN_VALUE }),
      particleSizeDistribution(endpoints, options));
  }
});

test('representable subnormal and large calibrated diameters still partition the sample', () => {
  const min = Number.MIN_VALUE;
  const tiny = particleSizeDistribution([annotation(1, 1), annotation(2, 4), annotation(3, 9)],
    { scale: min, binCount: 2 });
  assert.equal(tiny.unit, 'nm');
  assert.deepEqual(tiny.histogram.map(bin => bin.ids), [[1], [2, 3]]);
  for (const bin of tiny.histogram) assert.deepEqual(selectParticleIds(tiny, bin), bin.ids);

  const annotations = [annotation(8, 4), annotation(19, 3), annotation(7, 1), annotation(2, 2)];
  const large = particleSizeDistribution(annotations, { scale: 7e307, binCount: 10 });
  assert.equal(large.unit, 'nm');
  assert.ok(large.histogram.every(bin => Number.isFinite(bin.min) && bin.min < bin.max && Number.isFinite(bin.max)));
  for (const bin of large.histogram) assert.deepEqual(selectParticleIds(large, bin), bin.ids);
  assert.deepEqual(large.histogram.flatMap(bin => bin.ids), [7, 2, 19, 8]);
});

test('projected-area quantiles stay exact when accumulated weights exceed safe integer precision', () => {
  const small = 2 ** 52 - 1;
  const large = Number.MAX_SAFE_INTEGER;
  const result = particleSizeDistribution([annotation(1, small), annotation(2, small), annotation(3, large)],
    { weighting: 'area' });
  assert.equal(result.percentiles.d50, diameter(large));
});

test('invalid annotation records, histogram options and diameter ranges fail explicitly', () => {
  for (const invalid of [null, annotation(0, 1), annotation(1.5, 1), annotation(1, -1), annotation(1, 1.5),
    annotation(1, NaN), annotation(1, Infinity), annotation(1, Number.MAX_SAFE_INTEGER + 1),
    annotation(1, 1, 'false')]) {
    assert.throws(() => particleSizeDistribution([invalid]), TypeError);
  }
  assert.throws(() => particleSizeDistribution([annotation(1, 2), annotation(1, 4, true)]), TypeError);
  assert.throws(() => particleSizeDistribution([], { weighting: 'volume' }), TypeError);
  for (const binCount of [0, -1, 2.5, NaN, Infinity, 1001]) {
    assert.throws(() => particleSizeDistribution([], { binCount }), RangeError);
  }
  const result = particleSizeDistribution([annotation(1, 1)]);
  for (const range of [{ min: -1, max: 2 }, { min: 2, max: 1 }, { min: 0, max: Infinity }, { min: NaN, max: 2 }]) {
    assert.throws(() => selectParticleIds(result, range), RangeError);
  }
  assert.throws(() => selectParticleIds(result, { min: 0, max: 2, includeMax: 'yes' }), TypeError);
});
