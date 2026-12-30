import assert from 'node:assert/strict';
import test from 'node:test';
import { editMaskSegment } from '../src/editableMask.ts';
import { measureParticleDistances } from '../src/particleDistances.ts';
import { editPolygons, newEditor, stepHistory } from '../src/polygon.ts';

const width = 40, height = 12;

function mask(id, ...cells) {
  const pixels = new Uint8Array(width * height);
  for (const [x, y] of cells) pixels[y * width + x] = 1;
  return { id, excluded: false, pixels: cells.length, mask: { width, height, pixels, pixelCount: cells.length } };
}

function measure(items, selected = 1, chosen = 2, scale = null) {
  return measureParticleDistances(items, selected, chosen, width, height, scale);
}

test('selected to chosen and nearest use source pixel centers, including transposed polygon scans', () => {
  // Centers (1.5, 1.5), (4.5, 5.5), (1.5, 3.5). The tall polygon scans by column.
  const source = mask(1, [0, 0], [2, 2]);
  const tall = { id: 2, excluded: false, pixels: 3,
    points: [{ x: 4, y: 4 }, { x: 5, y: 4 }, { x: 5, y: 7 }, { x: 4, y: 7 }] };
  const near = mask(3, [1, 3]);
  assert.deepEqual(measure([near, tall, source], 1, 2, 2.5), {
    chosen: { id: 2, px: 5, nm: 12.5 }, nearest: { id: 3, px: 2, nm: 5 },
  });
  assert.equal(measure([tall, source], 2, 1).chosen.px, 5);
});

test('equal distances prefer the lower numeric ID, including fractional pixel centroids', () => {
  const source = mask(1, [8, 1]);
  // Both offsets are exactly 1/3 px, on axes with different floating point precision.
  const across = mask(2, [8, 0], [9, 1], [8, 2]);
  const down = mask(10, [7, 1], [8, 2], [9, 1]);
  for (const order of [[source, down, across], [across, source, down]]) {
    const { chosen, nearest } = measure(order, 1, 10);
    assert.equal(nearest.id, 2);
    assert.equal(nearest.px, 1 / 3);
    assert.equal(chosen.px, nearest.px);
  }
});

test('diagonal boundary pixels and disconnected masks can share a center at distance zero', () => {
  // x + y <= 3 includes six centers, three on the hypotenuse.
  const triangle = { id: 1, pixels: 6, excluded: false, points: [{ x: 0, y: 0 }, { x: 3, y: 0 }, { x: 0, y: 3 }] };
  const same = mask(2, [0, 0], [2, 0], [0, 2]);
  const origin = mask(3, [0, 0]);
  const { chosen, nearest } = measure([triangle, same, origin], 1, 3, 2);
  assert.deepEqual(nearest, { id: 2, px: 0, nm: 0 });
  assert.ok(Math.abs(chosen.px - 2 * Math.SQRT2 / 3) < 1e-14);
  assert.equal(measure([triangle, same], 1, 1).chosen, null);
});

test('missing, empty, excluded and invalid particles cannot provide a distance', () => {
  const source = mask(1, [0, 0]), other = mask(3, [7, 0]);
  const unavailable = { chosen: null, nearest: null };
  assert.deepEqual(measure([]), unavailable);
  assert.deepEqual(measure([source]), unavailable);
  assert.deepEqual(measure([source, other], null), unavailable);
  assert.deepEqual(measure([source, other], 99), unavailable);
  assert.equal(measure([source, other], 1, null).nearest.id, 3);
  assert.deepEqual(measure([source, mask(-2, [0, 0]), mask(1.5, [1, 0])]), unavailable);
  for (const invalid of [
    mask(2), { ...mask(2), pixels: 1 },
    { ...mask(2, [1, 0]), pixels: -1 },
    { ...mask(2, [1, 0]), excluded: true },
    { id: 2, pixels: 1, excluded: false, points: [{ x: 0, y: 0 }] },
    { ...mask(2), pixels: 1, mask: { ...source.mask, width: 4 } },
    { ...mask(2), pixels: 1, mask: { ...source.mask, pixels: new Uint8Array(width * height).fill(2) } },
    { ...mask(2), pixels: 1, mask: { ...source.mask, tiles: new Map([[0, new Map([[0, new Uint8Array(2)]])]]) } },
  ]) {
    assert.deepEqual(measure([source, invalid, other]), { chosen: null, nearest: { id: 3, px: 7, nm: null } });
    assert.deepEqual(measure([source, invalid, other], 2, 1), unavailable);
  }
  assert.deepEqual(measureParticleDistances([source, other], 1, 3, 0, height), unavailable);
});

test('one request reads each included mask once even when the chosen particle is nearest', () => {
  const reads = Array(32).fill(0);
  const items = reads.map((_, index) => {
    const item = mask(index + 1, [index, 0]);
    const pixels = item.mask.pixels;
    Object.defineProperty(item.mask, 'pixels', { get() { reads[index]++; return pixels; } });
    return item;
  });
  items[31].excluded = true;
  assert.equal(measure(items).nearest.id, 2);
  assert.deepEqual(reads, [...Array(31).fill(1), 0]);
});

test('invalid scale, overflow and positive lengths rounded to zero retain pixel distances', () => {
  const source = mask(1, [0, 0]);
  for (const scale of [null, 0, -1, NaN, Infinity, 1e308]) {
    const { chosen } = measure([source, mask(2, [2, 0])], 1, 2, scale);
    assert.deepEqual(chosen, { id: 2, px: 2, nm: null });
  }
  assert.deepEqual(measure([source, mask(2, [0, 0], [1, 0])], 1, 2, Number.MIN_VALUE).nearest,
    { id: 2, px: 0.5, nm: null });
});

test('committed brush tiles, undo, redo and same-ID replacements use current geometry', () => {
  const original = mask(1, [31, 2]), other = mask(2, [33, 2]), third = mask(3, [30, 2]);
  const editor = { ...newEditor(), polygons: [original, other, third], selected: 1 };
  const edited = editMaskSegment(original.mask, { x: 31, y: 2 }, { x: 33, y: 2 }, 1);
  const after = editPolygons(editor, [{ ...original, mask: edited, pixels: 3 }, other, third]);
  const undo = stepHistory(after, false);
  for (const state of [editor, undo]) {
    const result = measure(state.polygons);
    assert.equal(result.chosen.px, 2);
    assert.equal(result.nearest.id, 3);
  }
  for (const state of [after, stepHistory(undo, true)]) {
    const result = measure(state.polygons);
    assert.equal(result.chosen.px, 1);
    assert.equal(result.nearest.id, 2);
  }
  assert.equal(measure([original, mask(2, [38, 2])]).chosen.px, 7);
});
