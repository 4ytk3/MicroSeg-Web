import assert from 'node:assert/strict';
import test from 'node:test';
import { editMaskSegment } from '../src/editableMask.ts';
import { measureParticleOrientation } from '../src/particleOrientation.ts';

const width = 40, height = 12;
function mask(id, ...cells) {
  const pixels = new Uint8Array(width * height);
  for (const [x, y] of cells) pixels[y * width + x] = 1;
  return { id, excluded: false, pixels: cells.length, mask: { width, height, pixels, pixelCount: cells.length } };
}
function measure(items, selected = 1) {
  return measureParticleOrientation(items, selected, width, height);
}
function close(actual, expected) {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) < 1e-10, `${actual} ≠ ${expected}`);
}

const horizontal = mask(1, [0, 1], [1, 1], [2, 1], [3, 1]);
const vertical = { id: 2, excluded: false, pixels: 3,
  points: [{ x: 4, y: 0 }, { x: 5, y: 0 }, { x: 5, y: 3 }, { x: 4, y: 3 }] };
const diagonal = mask(3, [1, 1], [7, 7]);
const point = mask(4, [5, 1]);

test('one defined major axis gives unit length, clockwise from image right modulo 180°', () => {
  for (const [particle, angle] of [[horizontal, 0], [vertical, 90], [diagonal, 45], [mask(5, [0, 5], [5, 0]), 135]]) {
    assert.deepEqual(measure([particle], particle.id),
      { n: 1, defined: 1, selected: angle, mean: angle, length: 1 });
  }
});

test('equal weights per defined particle, independent of area, selection and input order', () => {
  const items = [horizontal, diagonal, point, mask(5), { ...vertical, excluded: true }];
  for (const order of [items, items.toReversed()]) {
    const result = measure(order, 3);
    assert.equal(result.n, 3);
    assert.equal(result.defined, 2);
    assert.equal(result.selected, 45);
    close(result.mean, 22.5);
    close(result.length, Math.SQRT1_2);
  }
  for (const id of [null, 2, 4, 5, 99]) {
    assert.equal(measure(items, id).selected, null);
    close(measure(items, id).mean, 22.5);
  }
});

test('axial wraparound and cancellation distinguish perpendicular axes from isotropy', () => {
  const up = mask(1, [0, 2], [3, 1]), down = mask(2, [0, 1], [3, 2]);
  const wrapped = measure([up, down]);
  close(wrapped.selected, 180 - Math.atan(1 / 3) * 180 / Math.PI);
  close(wrapped.mean, 0);
  close(wrapped.length, 0.8);
  assert.deepEqual(measure([horizontal, vertical, point]),
    { n: 3, defined: 2, selected: 0, mean: null, length: 0 });
  const square = mask(1, [0, 0], [0, 1], [1, 0], [1, 1]);
  assert.deepEqual(measure([square, point]),
    { n: 2, defined: 0, selected: null, mean: null, length: null });
  assert.equal(measure([mask(1)]), null);
});

test('translated thin triangle uses cell centers, including when scanning by column', () => {
  // Four occupied cells (0,0), (1,0), (1,1), (1,2). Scaled moments xx=3, yy=11, xy=3.
  const offset = 7_999_996;
  for (const transpose of [true, false]) {
    const points = [[0, 0], [2, 0], [2, 4]].map(([x, y]) =>
      transpose ? { x, y: offset + y } : { x: offset + y, y: x });
    const triangle = { id: 1, excluded: false, pixels: 4, points };
    const result = measureParticleOrientation([triangle], 1, transpose ? 2 : 8_000_000, transpose ? 8_000_000 : 2);
    close(result.selected, Math.atan(transpose ? 3 : 1 / 3) * 180 / Math.PI);
    close(result.mean, result.selected);
  }
});

test('a tiny departure from isotropy still defines an axis', () => {
  // A full square minus one pixel half a pixel right and down from center.
  const side = 512;
  const pixels = new Uint8Array(side * side).fill(1);
  pixels[(side + 1) * side / 2] = 0;
  const pixelCount = pixels.length - 1;
  const item = { id: 1, excluded: false, pixels: pixelCount, mask: { width: side, height: side, pixels, pixelCount } };
  assert.equal(measureParticleOrientation([item], 1, side, side).selected, 135);
});

test('same-ID brush tiles across a tile boundary replace the base geometry without mutating it', () => {
  const a = mask(1, [31, 1], [31, 2]);
  const erased = editMaskSegment(a.mask, { x: 31, y: 2 }, { x: 31, y: 2 }, 0);
  const edited = editMaskSegment(erased, { x: 32, y: 2 }, { x: 32, y: 2 }, 1);
  assert.equal(measure([{ ...a, mask: edited }]).selected, 45);
  assert.equal(measure([a]).selected, 90);
});

test('invalid geometry, cached count or duplicate ID rejects the whole sample', () => {
  for (const invalid of [null, horizontal, { ...vertical, pixels: 4 }, { ...vertical, points: [] },
    { ...point, id: -1 }, { ...point, mask: { ...point.mask, pixels: point.mask.pixels.with(0, 2) } }]) {
    assert.equal(measure([horizontal, invalid]), null);
  }
  assert.equal(measureParticleOrientation([vertical], 2, 16_000_001, 1), null);
});

test('aggregation budgets apply before any scan and eligible masks are read once', () => {
  let reads = 0;
  const items = Array.from({ length: 129 }, (_, i) => ({
    ...horizontal, id: i + 1, mask: { ...horizontal.mask, get pixels() { reads++; return horizontal.mask.pixels; } },
  }));
  assert.equal(measure(items), 'limit');
  assert.equal(measureParticleOrientation(items.slice(0, 10), 1, 4000, 4000), 'limit');
  assert.equal(measure([items[0], { ...vertical, points: Array(257) }]), 'limit');
  const polygons = Array.from({ length: 17 }, (_, i) => ({ ...vertical, id: i + 2, points: Array(256) }));
  assert.equal(measure([items[0], ...polygons]), 'limit');
  assert.equal(reads, 0);
  items[128].excluded = true;
  assert.equal(measure(items).defined, 128);
  assert.equal(reads, 128);
});
