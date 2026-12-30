import assert from 'node:assert/strict';
import test from 'node:test';
import { editMaskSegment, materializeMask } from '../src/editableMask.ts';
import { applyMaskMorphology } from '../src/maskMorphology.ts';

function maskFromRows(rows) {
  const pixels = Uint8Array.from(rows.join(''), Number);
  return { width: rows[0].length, height: rows.length, pixels,
    pixelCount: pixels.reduce((count, pixel) => count + pixel, 0) };
}

function assertMask(actual, rows) {
  const expected = maskFromRows(rows);
  assert.equal(actual.width, expected.width);
  assert.equal(actual.height, expected.height);
  assert.equal(actual.pixelCount, expected.pixelCount);
  assert.deepEqual(materializeMask(actual), expected.pixels);
}

test('dilate expands one source pixel in all directions and clips at image edges', () => {
  const rows = ['10000', '00000', '00010', '00000', '00000'];
  const mask = maskFromRows(rows);
  assertMask(applyMaskMorphology(mask, 'dilate'), ['11000', '11111', '00111', '00111', '00000']);
  assertMask(mask, rows);
  assertMask(applyMaskMorphology(maskFromRows(['01000']), 'dilate'), ['11100']);
  assertMask(applyMaskMorphology(maskFromRows(['0', '1', '0', '0']), 'dilate'), ['1', '1', '1', '0']);
});

test('erode treats the outside as background and considers diagonal background pixels', () => {
  const mask = maskFromRows(['11111', '11111', '11011', '11111', '11111', '11111']);
  assertMask(applyMaskMorphology(mask, 'erode'), ['00000', '00000', '00000', '00000', '01110', '00000']);
  assertMask(applyMaskMorphology(maskFromRows(['111']), 'erode'), ['000']);
  assertMask(applyMaskMorphology(maskFromRows(['1', '1', '1']), 'erode'), ['0', '0', '0']);
});

test('fill holes preserves edge-connected background and fills diagonally adjacent pockets', () => {
  const mask = maskFromRows([
    '0111110',
    '1010000',
    '1101111',
    '1110011',
    '1111011',
    '1111111',
  ]);
  assertMask(applyMaskMorphology(mask, 'fillHoles'), [
    '0111110',
    '1110000',
    '1111111',
    '1111111',
    '1111111',
    '1111111',
  ]);
});

test('all operations return the original version on a no-op', () => {
  const empty = maskFromRows(['00', '00']);
  const full = maskFromRows(['11', '11']);
  const open = maskFromRows(['1100', '1000', '1110']);
  for (const operation of ['dilate', 'erode', 'fillHoles']) {
    assert.equal(applyMaskMorphology(empty, operation), empty);
  }
  assert.equal(applyMaskMorphology(full, 'dilate'), full);
  assert.equal(applyMaskMorphology(full, 'fillHoles'), full);
  assert.equal(applyMaskMorphology(open, 'fillHoles'), open);
  const tiled = editMaskSegment(open, { x: 1, y: 1 }, { x: 1, y: 1 }, 1);
  assert.equal(applyMaskMorphology(tiled, 'fillHoles'), tiled);
});

function square(left, top, right, bottom, gaps = []) {
  return Array.from({ length: 66 }, (_, y) =>
    Array.from({ length: 65 }, (_, x) =>
      x >= left && x < right && y >= top && y < bottom && !gaps.some(([gx, gy]) => gx === x && gy === y)
        ? '1' : '0').join(''));
}

test('operations use brush tiles across both tile seams without changing previous versions', () => {
  const baseRows = square(28, 28, 36, 36, [[29, 31]]);
  const base = maskFromRows(baseRows);
  const added = editMaskSegment(base, { x: 29, y: 31 }, { x: 29, y: 31 }, 1);
  const tiled = editMaskSegment(added, { x: 31, y: 32 }, { x: 32, y: 32 }, 0);
  const tiledRows = square(28, 28, 36, 36, [[31, 32], [32, 32]]);
  assertMask(applyMaskMorphology(tiled, 'dilate'), square(27, 27, 37, 37));
  assertMask(applyMaskMorphology(tiled, 'erode'), square(29, 29, 35, 35,
    [31, 32, 33].flatMap(y => [30, 31, 32, 33].map(x => [x, y]))));
  const filled = applyMaskMorphology(tiled, 'fillHoles');
  assertMask(filled, square(28, 28, 36, 36));
  assertMask(tiled, tiledRows);
  assertMask(base, baseRows);

  const edge = editMaskSegment(base, { x: 63, y: 65 }, { x: 64, y: 65 }, 1);
  const expanded = applyMaskMorphology(edge, 'dilate');
  assert.equal(expanded.pixelCount, 106);
  const pixels = materializeMask(expanded);
  for (let y = 63; y < 66; y++) {
    assert.deepEqual([...pixels.subarray(y * 65 + 61, (y + 1) * 65)], y === 63 ? [0, 0, 0, 0] : [0, 1, 1, 1]);
  }
});

test('fill traverses a large exterior and keeps a one-pixel opening', () => {
  const width = 1024, height = 512;
  const pixels = new Uint8Array(width * height);
  const left = 16, right = width - 16, top = 16, bottom = height - 16;
  for (let y = top; y <= bottom; y++) {
    if (y === top || y === bottom) pixels.fill(1, y * width + left, y * width + right + 1);
    else pixels[y * width + left] = pixels[y * width + right] = 1;
  }
  pixels[top * width + right - 2] = 0;
  const mask = { width, height, pixels, pixelCount: 2 * (right - left + bottom - top) - 1 };
  assert.equal(applyMaskMorphology(mask, 'fillHoles'), mask);
  const opening = { x: right - 2, y: top };
  const closed = editMaskSegment(mask, opening, opening, 1);
  const filled = applyMaskMorphology(closed, 'fillHoles');
  assert.equal(filled.pixelCount, (right - left + 1) * (bottom - top + 1));
  assert.equal(materializeMask(filled)[(bottom - 1) * width + right - 1], 1);
  assert.equal(materializeMask(filled)[(bottom + 1) * width + right - 1], 0);
});
