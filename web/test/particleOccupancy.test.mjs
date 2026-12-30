import assert from 'node:assert/strict';
import test from 'node:test';
import { editMaskSegment } from '../src/editableMask.ts';
import {
  formatOccupancyPercent, measureParticleFractal as fractal, measureParticleOccupancy as measure,
  measureParticlePeriodicity as periodicity, measureParticleRoi as roi,
} from '../src/particleOccupancy.ts';

function mask(id, width, height, cells) {
  const pixels = new Uint8Array(width * height);
  for (const [x, y] of cells) pixels[y * width + x] = 1;
  return { id, excluded: false, pixels: cells.length, mask: { width, height, pixels, pixelCount: cells.length } };
}

function rectangle(id, x, y, w, h) {
  return { id, excluded: false, pixels: w * h,
    points: [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }] };
}

test('mask holes and overlapping row and column spans share the source grid', () => {
  const ring = mask(1, 6, 5, [[0, 0], [1, 0], [2, 0], [0, 1], [2, 1], [0, 2], [1, 2], [2, 2]]);
  const items = [ring, rectangle(2, 2, 0, 1, 5), rectangle(3, 1, 2, 5, 1),
    mask(4, 6, 5, [[0, 0], [2, 2], [5, 4]]), { ...rectangle(5, 0, 0, 6, 5), excluded: true }];
  // ###... / #.#... / ###### / ..#... / ..#..#
  for (const order of [items, items.toReversed()]) {
    assert.deepEqual(measure(order, 6, 5), { occupied: 14, total: 30 });
  }
  const triangle = { id: 6, excluded: false, pixels: 6, points: [{ x: 0, y: 0 }, { x: 3, y: 0 }, { x: 0, y: 3 }] };
  // Includes centers on the diagonal, filling just the hole in the ring.
  assert.deepEqual(measure([ring, triangle], 6, 5), { occupied: 9, total: 30 });
});

test('empty, full and almost empty/full have distinct percentages', () => {
  assert.deepEqual(measure([], 6, 5), { occupied: 0, total: 30 });
  assert.deepEqual(measure([mask(1, 6, 5, []), { ...rectangle(2, 0, 0, 6, 5), excluded: true }], 6, 5),
    { occupied: 0, total: 30 });
  assert.deepEqual(measure([rectangle(1, 0, 0, 2, 5), rectangle(2, 1, 0, 5, 5)], 6, 5),
    { occupied: 30, total: 30 });
  for (const lang of ['ja', 'en']) {
    const percent = occupied => formatOccupancyPercent(occupied, 16_000_000, lang);
    assert.equal(percent(0), '0%');
    assert.equal(percent(1), '<0.01%');
    assert.equal(percent(1_600), '0.01%');
    assert.equal(percent(4_000_000), '25%');
    assert.equal(percent(15_998_400), '99.99%');
    assert.equal(percent(15_999_999), '>99.99%');
    assert.equal(percent(16_000_000), '100%');
  }
});

test('same-count edits across a tile boundary change overlap without changing the original', () => {
  const a = mask(1, 36, 2, [[31, 1], [35, 0]]);
  const b = rectangle(2, 31, 0, 1, 2);
  const erased = editMaskSegment(a.mask, { x: 31, y: 1 }, { x: 31, y: 1 }, 0);
  const edited = editMaskSegment(erased, { x: 32, y: 1 }, { x: 32, y: 1 }, 1);
  assert.deepEqual(measure([{ ...a, mask: edited }, b], 36, 2), { occupied: 4, total: 72 });
  assert.deepEqual(measure([a, b], 36, 2), { occupied: 3, total: 72 });
});

test('invalid geometry or stale counts reject the whole sample even after full coverage', () => {
  const full = rectangle(1, 0, 0, 6, 5);
  const single = mask(2, 6, 5, [[0, 1]]);
  for (const invalid of [null, full, { ...full, id: 2, points: [] }, { ...full, id: 2, pixels: 1 },
    { ...single, pixels: 2 }, mask(2, 5, 6, [[1, 1]]),
    { ...single, mask: { ...single.mask, pixels: single.mask.pixels.with(0, 2) } }]) {
    assert.equal(measure([full, invalid], 6, 5), null);
  }
  for (const width of [0, 1.5, NaN, 16_000_001]) assert.equal(measure([], width, 1), null);
});

test('existing sample limits apply before mask reads', () => {
  let reads = 0;
  const first = mask(1, 2, 2, [[0, 0]]);
  const items = Array.from({ length: 129 }, (_, i) => ({
    ...first, id: i + 1, mask: { ...first.mask, get pixels() { reads++; return first.mask.pixels; } },
  }));
  assert.equal(measure(items, 2, 2), 'limit');
  assert.equal(measure(items.slice(0, 10), 4000, 4000), 'limit');
  const polygons = Array.from({ length: 17 }, (_, i) => ({ id: i + 2, excluded: false, pixels: 1, points: Array(256) }));
  assert.equal(measure([items[0], ...polygons], 2, 2), 'limit');
  assert.equal(measure([items[0], { ...polygons[0], points: Array(257) }], 2, 2), 'limit');
  assert.equal(reads, 0);
  assert.equal(measure(items.slice(0, 128), 2, 2).occupied, 1);
  assert.equal(reads, 128);
});

test('128 large overlapping polygons need only span updates and a single image sweep', () => {
  // Over two billion covered cells if each annotation were expanded individually.
  const items = Array.from({ length: 128 }, (_, i) => rectangle(i + 1, 0, 0, 1, 16_000_000));
  assert.deepEqual(measure(items, 1, 16_000_000), { occupied: 16_000_000, total: 16_000_000 });
});

test('a filled dyadic square and a one-pixel column give dimensions two and one', () => {
  for (const dimension of [2, 1]) {
    const width = dimension === 2 ? 16 : 1;
    const result = fractal([rectangle(1, 0, 0, width, 16)], 16, 16);
    assert.deepEqual(result.scales, [1, 2, 4, 8, 16].map(size => ({ size, count: (16 / size) ** dimension })));
    assert.equal(result.fit.dimension, dimension);
    assert.equal(result.fit.rSquared, 1);
  }
});

test('dyadic Sierpinski mask has three occupied children per box', () => {
  const cells = [];
  for (let y = 0; y < 32; y++) {
    for (let x = 0; x < 32; x++) if ((x & y) === 0) cells.push([x, y]);
  }
  const result = fractal([mask(1, 32, 32, cells)], 32, 32);
  assert.deepEqual(result.scales.map(s => s.count), [243, 81, 27, 9, 3, 1]);
  assert.ok(Math.abs(result.fit.dimension - Math.log2(3)) < 1e-12);
  assert.ok(Math.abs(result.fit.rSquared - 1) < 1e-12);
});

test('odd images keep partial boxes at the right and bottom and fit every scale', () => {
  const full = fractal([rectangle(1, 0, 0, 7, 5)], 7, 5);
  assert.deepEqual(full.scales, [{ size: 1, count: 35 }, { size: 2, count: 12 }, { size: 4, count: 4 }]);
  assert.ok(Math.abs(full.fit.dimension - 1.5646415084724832) < 1e-12);
  assert.ok(Math.abs(full.fit.rSquared - 0.9999437769433953) < 1e-12);
  // Transposed column meets the mask and the last row, with an unoccupied margin at the top.
  const items = [rectangle(1, 4, 1, 1, 6), mask(2, 5, 7, [[4, 6], [0, 6]]),
    rectangle(3, 0, 6, 5, 1), { ...rectangle(4, 0, 0, 5, 7), excluded: true }];
  assert.deepEqual(fractal(items, 5, 7).scales.map(s => s.count), [10, 6, 3]);
});

test('same-area brush edits change box counts on the fixed source grid', () => {
  const item = mask(1, 35, 8, [[30, 1], [31, 1]]);
  const erased = editMaskSegment(item.mask, { x: 31, y: 1 }, { x: 31, y: 1 }, 0);
  const moved = editMaskSegment(erased, { x: 32, y: 1 }, { x: 32, y: 1 }, 1);
  const result = fractal([{ ...item, mask: moved }], 35, 8);
  assert.deepEqual(result.scales.map(s => s.count), [2, 2, 2, 2]);
  assert.equal(result.fit, null);
  const original = fractal([item], 35, 8);
  assert.deepEqual(original.scales.map(s => s.count), [2, 1, 1, 1]);
  // Keep repeated counts in the fit, even after the boxes merge.
  assert.deepEqual(original.fit, { dimension: 0.3, rSquared: 0.6 });
});

test('empty, constant or fewer than three scales have no dimension or R²', () => {
  for (const [items, width, counts] of [
    [[], 8, []],
    [[mask(1, 8, 8, []), { ...rectangle(2, 0, 0, 8, 8), excluded: true }], 8, []],
    [[rectangle(1, 1, 2, 1, 1)], 8, [1, 1, 1, 1]],
    [[rectangle(1, 0, 0, 3, 8)], 3, [24, 8]],
  ]) {
    const result = fractal(items, width, 8);
    assert.deepEqual(result.scales.map(s => s.count), counts);
    assert.equal(result.fit, null);
  }
});

test('box counting rejects stale geometry and applies occupancy bounds before scanning', () => {
  const full = rectangle(1, 0, 0, 8, 8);
  assert.equal(fractal([full, { ...full, id: 2, pixels: 1 }], 8, 8), null);
  assert.equal(fractal([], 4001, 4000), null);
  const items = Array.from({ length: 129 }, (_, i) => ({ ...full, id: i + 1, get mask() { assert.fail(); } }));
  assert.equal(fractal(items, 8, 8), 'limit');
  assert.equal(fractal(items.slice(0, 10), 4000, 4000), 'limit');
  const overlap = Array.from({ length: 128 }, (_, i) => ({ ...full, id: i + 1 }));
  assert.deepEqual(fractal(overlap, 8, 8).scales.map(s => s.count), [64, 16, 4, 1]);
});

function assertPeak(peak, px, strength) {
  assert.ok(peak, `Expected a ${px} px candidate`);
  assert.equal(peak.px, px);
  assert.ok(Math.abs(peak.strength - strength) < 1e-12, `${peak.strength} vs ${strength}`);
}

test('periodicity measures column and row counts on the actual grid, including odd lengths', () => {
  const vertical = [0, 4, 8].map((x, i) => rectangle(i + 1, x, 0, 2, 9));
  const horizontal = [1, 4, 7].map((y, i) => rectangle(i + 4, 0, y, 12, 1));
  const columns = periodicity(vertical, 12, 9);
  assertPeak(columns.x, 4, 1);
  assert.equal(columns.y, null);
  const rows = periodicity(horizontal, 12, 9);
  assert.equal(rows.x, null);
  assertPeak(rows.y, 3, 1);
  const both = periodicity([...vertical, ...horizontal], 12, 9);
  assertPeak(both.x, 4, 1);
  assertPeak(both.y, 3, 1);
});

test('periodicity weights conjugate pairs twice, even Nyquist once and retains k=1 in total energy', () => {
  const row = (width, ...xs) => periodicity([mask(1, width, 1, xs.map(x => [x, 0]))], width, 1).x;
  assertPeak(row(4, 0, 2), 2, 1);
  assertPeak(row(8, 0, 4), 4, 2 / 3);
  // Odd last bin has a conjugate partner. Its period need not be an integer.
  assertPeak(row(5, 0, 2), 2.5, (3 + Math.sqrt(5)) / 6);
  // A shifted impulse gives equal power at k=2 and k=3. Prefer the longer period.
  assertPeak(row(8, 5), 4, 2 / 7);
});

test('periodicity gives no peak for empty, flat, too short or pure one-cycle projections', () => {
  assert.deepEqual(periodicity([], 8, 8), { occupied: 0, x: null, y: null });
  assert.deepEqual(periodicity([rectangle(1, 0, 0, 8, 8)], 8, 8), { occupied: 64, x: null, y: null });
  assert.deepEqual(periodicity([rectangle(1, 0, 0, 1, 1)], 3, 2), { occupied: 1, x: null, y: null });
  // Columns are exactly 2 + 2 cos(2πi/6). Rows [5,3,3,1] split energy between k=1 and Nyquist.
  const bars = [4, 3, 1, 0, 1, 3].map((h, i) => rectangle(i + 1, i, 0, 1, h));
  const result = periodicity(bars, 6, 4);
  assert.equal(result.x, null);
  assertPeak(result.y, 2, 0.5);
});

test('periodicity counts overlaps once, ignores exclusions and reads same-area tile edits', () => {
  const item = mask(1, 8, 1, [[0, 0], [4, 0]]);
  const overlap = rectangle(2, 0, 0, 1, 1);
  const excluded = { ...rectangle(3, 0, 0, 8, 1), excluded: true };
  const before = periodicity([item, overlap, excluded], 8, 1);
  assert.equal(before.occupied, 2);
  assertPeak(before.x, 4, 2 / 3);
  const erased = editMaskSegment(item.mask, { x: 4, y: 0 }, { x: 4, y: 0 }, 0);
  const moved = editMaskSegment(erased, { x: 2, y: 0 }, { x: 2, y: 0 }, 1);
  assertPeak(periodicity([{ ...item, mask: moved }, overlap], 8, 1).x, 8 / 3, 1 / 3);
  assert.deepEqual(periodicity([item], 8, 1), before);
});

test('periodicity rejects invalid samples and bounds long axes before rasterization', () => {
  const first = rectangle(1, 0, 0, 1, 1);
  assert.equal(periodicity([{ ...first, pixels: 2 }], 8, 8), null);
  assert.equal(periodicity([], 4001, 4000), null);
  const unread = Array.from({ length: 129 }, (_, i) => ({ ...first, id: i + 1, get mask() { assert.fail(); } }));
  assert.equal(periodicity(unread, 8, 8), 'limit');
  assert.equal(periodicity(unread.slice(0, 10), 4000, 4000), 'limit');
  for (const [w, h] of [[4097, 1], [1, 4097], [16_000_000, 1]]) {
    assert.equal(periodicity([unread[0]], w, h), 'limit');
  }
  assertPeak(periodicity([first], 4096, 1).x, 2048, 2 / 4095);
});

test('ROI clips the union to a ring but counts every intersecting ID, even under another particle', () => {
  const ring = { ...mask(1, 6, 5, [[0, 0], [1, 0], [2, 0], [0, 1], [2, 1], [0, 2], [1, 2], [2, 2]]),
    excluded: true };
  const items = [ring, rectangle(2, 2, 0, 1, 5), rectangle(3, 1, 2, 5, 1),
    mask(4, 6, 5, [[2, 0], [2, 2], [5, 4]]), mask(5, 6, 5, [[1, 1]]),
    rectangle(6, 3, 0, 1, 2), { ...rectangle(7, 0, 0, 6, 5), excluded: true }, mask(8, 6, 5, [])];
  for (const order of [items, items.toReversed()]) {
    assert.deepEqual(roi(order, 1, 6, 5), { roiId: 1, count: 3, occupied: 4, total: 8 });
    // Use the vertical polygon as ROI. The excluded ring is no longer a particle.
    assert.deepEqual(roi(order, 2, 6, 5), { roiId: 2, count: 2, occupied: 2, total: 5 });
  }
  assert.equal(ring.excluded, true);
});

test('ROI uses pixel centers on polygon boundaries, ignores edge contact and never counts itself', () => {
  const triangle = { id: 1, excluded: false, pixels: 6, points: [{ x: 0, y: 0 }, { x: 3, y: 0 }, { x: 0, y: 3 }] };
  const outside = rectangle(2, 3, 0, 1, 3);
  assert.deepEqual(roi([triangle, outside], 1, 4, 3), { roiId: 1, count: 0, occupied: 0, total: 6 });
  const diagonal = mask(3, 4, 3, [[2, 0], [1, 1], [0, 2]]);
  assert.deepEqual(roi([triangle, diagonal], 1, 4, 3), { roiId: 1, count: 1, occupied: 3, total: 6 });
  assert.deepEqual(roi([triangle, diagonal], 3, 4, 3), { roiId: 3, count: 1, occupied: 3, total: 3 });
});

test('ROI reads committed tile edits even when their area is unchanged', () => {
  const a = mask(1, 36, 2, [[31, 1]]);
  const b = rectangle(2, 32, 0, 1, 2);
  const erased = editMaskSegment(a.mask, { x: 31, y: 1 }, { x: 31, y: 1 }, 0);
  const moved = editMaskSegment(erased, { x: 32, y: 1 }, { x: 32, y: 1 }, 1);
  assert.deepEqual(roi([{ ...a, mask: moved }, b], 1, 36, 2), { roiId: 1, count: 1, occupied: 1, total: 1 });
  assert.deepEqual(roi([a, b], 1, 36, 2), { roiId: 1, count: 0, occupied: 0, total: 1 });
});

test('ROI rejects empty or absent selections, invalid dimensions and stale geometry even after full coverage', () => {
  const full = rectangle(1, 0, 0, 6, 5);
  const items = [full, { ...full, id: 2 }, mask(3, 6, 5, [])];
  for (const id of [null, 3, 4]) assert.equal(roi(items, id, 6, 5), null);
  assert.equal(roi(items, 1, 4001, 4000), null);
  for (const bad of [full, { ...full, id: 4, pixels: 1 }, { ...full, id: 4, points: [] },
    { ...mask(4, 6, 5, [[0, 0]]), pixels: 2 }, mask(4, 5, 6, [[0, 1]])]) {
    assert.equal(roi([...items, bad], 1, 6, 5), null);
    assert.equal(roi([...items, bad], bad.id, 6, 5), null);
  }
});

test('ROI bounds the whole sample including excluded ROI and repeated long polygon spans before raster work', () => {
  const unread = { id: 1, excluded: true, pixels: 1, get mask() { assert.fail('read mask before limit'); } };
  const masks = Array.from({ length: 128 }, (_, i) => ({ id: i + 2, excluded: false, pixels: 1, mask: null }));
  assert.equal(roi([unread, ...masks], 1, 2, 2), 'limit');
  assert.equal(roi([unread, ...masks.slice(0, 9)], 1, 4000, 4000), 'limit');
  assert.equal(roi([unread, { id: 2, excluded: false, pixels: 1, points: Array(257) }], 1, 2, 2), 'limit');
  const full = rectangle(2, 0, 0, 4000, 4000);
  assert.equal(roi([unread, ...masks.slice(1, 9), full], 1, 4000, 4000), 'limit');
  const small = rectangle(2, 0, 0, 1, 1);
  assert.deepEqual(roi([unread, small], 2, 1, 1), { roiId: 2, count: 0, occupied: 0, total: 1 });
  for (const [w, h] of [[1, 16_000_000], [16_000_000, 1], [4000, 4000]]) {
    const spans = Array.from({ length: 127 }, (_, i) => rectangle(i + 2, 0, 0, w, h));
    assert.equal(roi([unread, ...spans], 1, w, h), 'limit');
  }
});
