import assert from 'node:assert/strict';
import test from 'node:test';
import { editMaskSegment } from '../src/editableMask.ts';
import { formatOccupancyPercent, measureParticleOccupancy as measure } from '../src/particleOccupancy.ts';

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
