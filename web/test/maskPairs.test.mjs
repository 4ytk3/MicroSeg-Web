import assert from 'node:assert/strict';
import test from 'node:test';
import { editMaskSegment, materializeMask } from '../src/editableMask.ts';
import { applyMaskPair, previewMaskPair } from '../src/maskPairs.ts';
import { MaskRaster } from '../src/maskRaster.ts';
import { newEditor, stepHistory } from '../src/polygon.ts';
import { encodeSession, loadSession } from '../src/session.ts';

function annotation(id, rows, excluded = false) {
  const pixels = Uint8Array.from(rows.join(''), Number);
  const count = pixels.reduce((sum, value) => sum + value, 0);
  return { id, excluded, pixels: count, mask: { width: rows[0].length, height: rows.length, pixels, pixelCount: count } };
}

const hidden = new Set();

function fixture() {
  const first = annotation(3, ['11100', '01000']);
  const second = annotation(8, ['00110', '01100']);
  const polygon = { id: 5, excluded: true, points: [{ x: 0, y: 0 }, { x: 2, y: 0 }, { x: 2, y: 2 }], pixels: 3 };
  const unrelated = annotation(11, ['11111', '11111']);
  const editor = { ...newEditor(), selected: 3, nextId: 12, calibration: '2',
    polygons: [second, polygon, first, unrelated] };
  return { first, second, polygon, unrelated, editor };
}

function preview(editor, other = 8, invisible = hidden) {
  return previewMaskPair(editor, invisible, editor.polygons.find(item => 'mask' in item).mask, other);
}

function assertPixels(mask, rows) {
  assert.deepEqual(materializeMask(mask), Uint8Array.from(rows.join(''), Number));
}

test('preview and merge count source pixels, keep the selected ID and position, and undo and redo in one step', () => {
  const { first, second, polygon, unrelated, editor } = fixture();
  const pair = preview(editor);
  assert.equal(pair.overlap.pixelCount, 2);
  assertPixels(pair.overlap, ['00100', '01000']);
  assert.equal(pair.unionCount, 6);
  assert.equal(pair.subtractCount, 2);
  assert.equal(editor.past.length, 0);
  const merged = applyMaskPair(editor, hidden, pair, 'merge');
  assert.deepEqual(merged.polygons.map(item => item.id), [5, 3, 11]);
  assert.equal(merged.polygons[0], polygon);
  assert.equal(merged.polygons[2], unrelated);
  const result = merged.polygons[1];
  assert.equal(result.pixels, 6);
  assert.equal(result.mask.pixelCount, 6);
  assertPixels(result.mask, ['11110', '01100']);
  assert.deepEqual([merged.selected, merged.nextId, merged.calibration, merged.past.length], [3, 12, '2', 1]);
  const undone = stepHistory(merged, false);
  assert.equal(undone.polygons, editor.polygons);
  assert.equal(undone.polygons[0], second);
  assert.equal(undone.polygons[2], first);
  assert.equal(stepHistory(undone, true).polygons, merged.polygons);
});

test('subtract is directional, preserves the other mask, and respects brush tiles on either input', () => {
  const width = 65;
  const a = annotation(3, ['0'.repeat(width)]);
  const b = annotation(8, ['0'.repeat(width)], true);
  const stroke = (item, left, right) => {
    const mask = editMaskSegment(item.mask, { x: left, y: 0 }, { x: right, y: 0 }, 1);
    return { ...item, excluded: true, mask, pixels: mask.pixelCount };
  };
  const first = stroke(a, 30, 32), second = stroke(b, 31, 33);
  const editor = { ...newEditor(), selected: 3, polygons: [first, second] };
  const pair = preview(editor);
  assert.equal(pair.overlap.pixelCount, 2);
  assertPixels(pair.overlap, ['0'.repeat(31) + '11' + '0'.repeat(32)]);
  assert.equal(pair.subtractCount, 1);

  const trimmed = applyMaskPair(editor, hidden, pair, 'subtract');
  assert.equal(trimmed.polygons[1], second);
  assert.equal(trimmed.polygons[0].excluded, true);
  assert.equal(trimmed.polygons[0].pixels, 1);
  assertPixels(trimmed.polygons[0].mask, ['0'.repeat(30) + '1' + '0'.repeat(34)]);
  assertPixels(first.mask, ['0'.repeat(30) + '111' + '0'.repeat(32)]);
  const undone = stepHistory(trimmed, false);
  assert.equal(undone.polygons, editor.polygons);
  assert.equal(stepHistory(undone, true).polygons, trimmed.polygons);

  const merged = applyMaskPair(editor, hidden, pair, 'merge');
  assert.equal(merged.polygons[0].excluded, true);
  assertPixels(merged.polygons[0].mask, ['0'.repeat(30) + '1111' + '0'.repeat(31)]);

  const reversed = { ...editor, selected: 8 };
  const reverse = applyMaskPair(reversed, hidden, preview(reversed, 3), 'subtract');
  assert.equal(reverse.polygons[0], first);
  assertPixels(reverse.polygons[1].mask, ['0'.repeat(33) + '1' + '0'.repeat(31)]);
});

test('only edge contact permits a zero-overlap merge, with no row wrapping', () => {
  const first = annotation(3, ['001', '000']);
  for (const [rows, touching] of [
    [['000', '001'], true], [['010', '000'], true], [['000', '010'], false],
    [['000', '100'], false], [['100', '000'], false], [['000', '000'], false],
  ]) {
    const editor = { ...newEditor(), selected: 3, polygons: [first, annotation(8, rows)] };
    const pair = preview(editor);
    assert.equal(pair.overlap, null);
    assert.equal(pair.touching, touching);
    assert.equal(applyMaskPair(editor, hidden, pair, 'subtract'), editor);
    const merged = applyMaskPair(editor, hidden, pair, 'merge');
    assert.equal(merged !== editor, touching);
    if (touching) assert.equal(merged.polygons[0].pixels, 2);
  }
});

test('complete coverage blocks subtraction and merging a contained mask still removes its annotation', () => {
  const { editor } = fixture();
  editor.polygons[0] = annotation(8, ['01100', '01000']);
  const keep = editor.polygons[2];
  const reversed = { ...editor, selected: 8, future: [{ polygons: [], selected: null }] };
  const pair = preview(reversed, 3);
  assert.equal(pair.subtractCount, 0);
  assert.equal(applyMaskPair(reversed, hidden, pair, 'subtract'), reversed);

  const merged = applyMaskPair(editor, hidden, preview(editor), 'merge');
  assert.equal(merged.polygons[1], keep);
  assert.deepEqual(merged.polygons.map(item => item.id), [5, 3, 11]);
  assert.equal(stepHistory(merged, false).polygons, editor.polygons);
});

test('requires two different committed visible masks and invalidates a stale preview', () => {
  const { first, second, editor } = fixture();
  const pair = preview(editor);
  for (const wrongOther of [3, 5, 999]) assert.equal(preview(editor, wrongOther), null);
  for (const invisible of [new Set([3]), new Set([8])]) {
    assert.equal(preview(editor, 8, invisible), null);
    assert.equal(applyMaskPair(editor, invisible, pair, 'merge'), editor);
  }
  for (const changed of [
    { ...editor, selected: 5 }, { ...editor, selected: 11 }, { ...editor, draft: [] },
    { ...editor, overlay: false }, { ...editor, polygons: editor.polygons.slice(1) },
    { ...editor, polygons: editor.polygons.map(item => item === first ? { ...first } : item) },
    { ...editor, polygons: editor.polygons.map(item => item === second ? { ...second, excluded: true } : item) },
  ]) assert.equal(applyMaskPair(changed, hidden, pair, 'merge'), changed);
  const mismatch = { ...editor, polygons: editor.polygons.map(item => item === second ? { ...second, excluded: true } : item) };
  const mismatchedPair = preview(mismatch);
  assert.equal(mismatchedPair.overlap.pixelCount, 2);
  for (const operation of ['merge', 'subtract']) assert.equal(applyMaskPair(mismatch, hidden, mismatchedPair, operation), mismatch);
});

test('rejects masks outside the raster cap or with inconsistent source dimensions before allocating', () => {
  const { editor, first, second } = fixture();
  for (const mask of [{ ...second.mask, width: 4 }, { ...second.mask, pixels: new Uint8Array(9) }]) {
    const bad = { ...editor, polygons: [first, { ...second, mask }] };
    assert.equal(preview(bad), null);
  }
  assert.equal(previewMaskPair(editor, hidden, { width: 16000, height: 16000 }, 8), null);
});

test('rejects a result whose previous masks would exceed the undo memory budget', () => {
  const { editor, first } = fixture();
  const heavy = { ...first, mask: { ...first.mask, tileBytes: 64 * 1024 * 1024 } };
  const state = { ...editor, polygons: editor.polygons.map(item => item === first ? heavy : item) };
  const pair = preview(state);
  assert.equal(applyMaskPair(state, hidden, pair, 'merge'), null);
  assert.equal(applyMaskPair(state, hidden, pair, 'subtract'), null);
  assert.equal(state.past.length, 0);
});

test('an undo keeps the pair result available for redo at the history limit', () => {
  const { editor, first } = fixture();
  const old = annotation(12, ['11111', '11111']);
  old.mask.tileBytes = 64 * 1024 * 1024 - old.mask.pixels.byteLength;
  const shared = { ...first, id: 12 };
  const state = { ...editor, polygons: [...editor.polygons, shared], past: [{ polygons: [old], selected: 12 }] };
  const trimmed = applyMaskPair(state, hidden, preview(state), 'subtract');
  assert.equal(trimmed.past.length, 2);
  const undone = stepHistory(trimmed, false);
  assert.equal(undone.polygons, state.polygons);
  assert.equal(stepHistory(undone, true).polygons, trimmed.polygons);
});

test('both results restore exact pixels and annotation metadata through v2 JSON', async () => {
  const { editor, first } = fixture();
  const source = { width: first.mask.width, height: first.mask.height, file: new File(['synthetic'], 'source.png') };
  const pair = preview(editor);
  for (const operation of ['merge', 'subtract']) {
    const edited = applyMaskPair(editor, hidden, pair, operation);
    const json = await encodeSession(source, edited);
    assert.equal(JSON.parse(json).version, 2);
    const loaded = await loadSession(new Blob([json]), source);
    assert.equal(await encodeSession(source, loaded), json);
    assert.equal(loaded.selected, editor.selected);
    assert.equal(loaded.calibration, editor.calibration);
    assert.equal(loaded.nextId, editor.nextId);
    assert.deepEqual(loaded.polygons.filter(item => 'mask' in item), edited.polygons.filter(item => 'mask' in item));
    assert.deepEqual(loaded.past, []);
  }
});

test('painting and clearing the overlap reuses the canvas scratch tile', () => {
  const { editor, first } = fixture();
  const { overlap } = preview(editor);
  const { width, height } = first.mask;
  const allocations = [];
  const uploads = [];
  const raster = new MaskRaster({
    createImageData(w, h) {
      allocations.push([w, h]);
      return { width: w, height: h, data: new Uint8ClampedArray(4 * w * h) };
    },
    putImageData(image, x, y, _left, _top, w = image.width, h = image.height) {
      uploads.push([x, y, w, h, image.data[2 * 4]]);
    },
  }, width, height);
  const layers = [{ mask: first.mask, color: [40, 90, 100, 150] }];
  raster.render(layers);
  raster.render(layers, { mask: overlap, color: [255, 107, 173, 235] });
  raster.render(layers);
  assert.deepEqual(allocations, [[32, 32], [width, height]]);
  assert.deepEqual(uploads, [[0, 0, width, height, 40], [0, 0, width, height, 255], [0, 0, width, height, 40]]);
});
