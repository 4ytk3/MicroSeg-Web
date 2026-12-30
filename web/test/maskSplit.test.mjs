import assert from 'node:assert/strict';
import test from 'node:test';
import { editMaskSegment, materializeMask } from '../src/editableMask.ts';
import { applyMaskSplit, isCurrentMaskSplit, splitMask } from '../src/maskSplit.ts';
import { particleSizeDistribution } from '../src/particleStatistics.ts';
import { editPolygons, newEditor, stepHistory } from '../src/polygon.ts';
import { encodeSession, loadSession } from '../src/session.ts';

const point = (x, y) => ({ x, y });
const binary = rows => {
  const pixels = Uint8Array.from(rows.join(''), Number);
  return { width: rows[0].length, height: rows.length, pixels, pixelCount: pixels.reduce((a, b) => a + b, 0) };
};

function checkPartition(mask, first, second, expected) {
  const parts = splitMask(mask, first, second);
  assert.ok(Array.isArray(parts), String(parts));
  const source = materializeMask(mask);
  const labels = Array.from(source, (value, index) => {
    const a = parts[0].pixels[index], b = parts[1].pixels[index];
    assert.equal(a + b, value, `source pixel ${index}`);
    return a ? 'A' : b ? 'B' : '.';
  });
  assert.equal(labels.join(''), expected.join(''));
  for (const [index, label] of ['A', 'B'].entries()) {
    const part = parts[index];
    assert.deepEqual([part.width, part.height], [mask.width, mask.height]);
    assert.equal(part.pixelCount, labels.filter(value => value === label).length);
    assert.ok(part.pixelCount > 0);
  }
  return parts;
}

test('partitions foreground by source-pixel distance and gives ties to the first seed', () => {
  const mask = binary(['11011', '11111', '11011']);
  checkPartition(mask, point(1, 1), point(3, 1), ['AA.BB', 'AAABB', 'AA.BB']);
  checkPartition(mask, point(3, 1), point(1, 1), ['BB.AA', 'BBAAA', 'BB.AA']);
  assert.deepEqual(splitMask(mask, point(1, 1), point(3, 1)), splitMask(mask, point(1, 1), point(3, 1)));
});

test('uses four-neighbor paths around background and respects brush tiles', () => {
  const base = binary(['11111', '10101', '11111']);
  const mask = editMaskSegment(base, point(2, 0), point(2, 0), 0);
  checkPartition(mask, point(0, 0), point(2, 1), ['AA.BB', 'A.B.B', 'ABBBB']);
  checkPartition(binary(['101', '101', '111']), point(0, 0), point(2, 2), ['A.B', 'A.B', 'ABB']);
  assert.equal(base.pixelCount, 13);
  assert.equal(mask.pixelCount, 12);
  assert.equal(splitMask(mask, point(2, 0), point(0, 0)), 'seed');
});

test('rejects invalid seeds and all disconnected foreground, including row wrapping', () => {
  const mask = binary(['110', '111']);
  for (const seed of [point(0, 0), point(2, 0), point(-1, 1), point(3, 0), point(0.5, 1), point(0, 2)]) {
    assert.equal(splitMask(mask, point(0, 0), seed), 'seed');
  }
  assert.equal(splitMask(binary(['001', '110']), point(2, 0), point(0, 1)), 'disconnected');
  assert.equal(splitMask(binary(['110', '001']), point(0, 0), point(1, 0)), 'disconnected');
  assert.equal(splitMask(binary(['10', '01']), point(0, 0), point(1, 1)), 'disconnected');
});

function fixture() {
  const mask = binary(['11011', '11111', '11011']);
  const target = { id: 2, excluded: true, mask, pixels: mask.pixelCount };
  const other = { ...target, id: 1, excluded: false };
  const polygon = { id: 3, points: [point(0, 0), point(2, 0), point(0, 2)], pixels: 3, excluded: false };
  const editor = { ...newEditor(), polygons: [other, target, polygon], selected: 2, nextId: 7, calibration: '2' };
  const source = { width: mask.width, height: mask.height, file: new File(['synthetic'], 'synthetic.png') };
  const parts = splitMask(mask, point(1, 1), point(3, 1));
  return { target, editor, source, parts };
}

test('commits with stable selection, fresh ID and inherited exclusion in one bounded history step', async () => {
  const { target, editor, source, parts } = fixture();
  const hidden = new Set([1]);
  const next = applyMaskSplit(editor, hidden, source, target, parts);
  assert.deepEqual(next.polygons.map(item => item.id), [1, 2, 3, 7]);
  assert.strictEqual(next.polygons[0], editor.polygons[0]);
  assert.strictEqual(next.polygons[2], editor.polygons[2]);
  for (const item of [next.polygons[1], next.polygons[3]]) assert.equal(item.excluded, true);
  assert.deepEqual(next.polygons.map(item => item.pixels), [13, 7, 3, 6]);
  assert.equal(next.nextId, 8);
  assert.equal(next.selected, 2);
  assert.equal(next.calibration, '2');
  assert.equal(next.past.length, 1);
  const undone = stepHistory(next, false);
  assert.strictEqual(undone.polygons, editor.polygons);
  assert.equal(undone.nextId, 8);
  assert.equal(undone.past.length, 0);
  assert.strictEqual(stepHistory(undone, true).polygons, next.polygons);

  const encoded = await encodeSession(source, next);
  const restored = await loadSession(new Blob([encoded]), source);
  assert.deepEqual(restored.polygons, next.polygons);
  assert.equal(restored.calibration, '2');
  assert.equal(await encodeSession(source, restored), encoded);

  const included = { ...target, excluded: false };
  const countBefore = { ...editor, polygons: [included] };
  const countAfter = applyMaskSplit(countBefore, new Set(), source, included, parts);
  const statistics = state => particleSizeDistribution(state.polygons, { scale: 2 });
  assert.equal(statistics(countBefore).count, 1);
  assert.equal(statistics(countAfter).count, 2);
});

test('guards changed targets, visibility, drafts, annotation capacity, encoded size and ID exhaustion', () => {
  const { editor, target, source, parts } = fixture();
  const empty = new Set();
  for (const [state, hidden] of [
    [{ ...editor, selected: 1 }, empty],
    [{ ...editor, overlay: false }, empty],
    [{ ...editor, draft: [] }, empty],
    [editor, new Set([target.id])],
    [{ ...editor, polygons: editor.polygons.map(item => ({ ...item })) }, empty],
  ]) {
    assert.equal(isCurrentMaskSplit(state, hidden, target), false);
    assert.strictEqual(applyMaskSplit(state, hidden, source, target, parts), state);
  }
  const full = { ...editor, polygons: Array.from({ length: 128 }, (_, i) =>
    i === 1 ? target : { ...target, id: i + 1 }), nextId: 129 };
  assert.strictEqual(applyMaskSplit(full, empty, source, target, parts), null);
  assert.strictEqual(applyMaskSplit({ ...editor, nextId: Number.MAX_SAFE_INTEGER }, empty, source, target, parts), null);

  const largeSource = { width: 4000, height: 4000 };
  const largeMask = { ...largeSource, pixels: new Uint8Array(16_000_000), pixelCount: 2 };
  const largeTarget = { ...target, mask: largeMask };
  const large = { ...editor, polygons: Array.from({ length: 9 }, (_, i) =>
    i === 1 ? largeTarget : { ...largeTarget, id: i + 1 }), nextId: 10 };
  assert.strictEqual(applyMaskSplit(large, empty, largeSource, largeTarget, parts), null);
});

test('splitting at the history step limit retains immediate undo and redo', () => {
  const { editor, target, source, parts } = fixture();
  const before = Array.from({ length: 128 }).reduce(state => editPolygons(state, [...state.polygons]), editor);
  const after = applyMaskSplit(before, new Set(), source, target, parts);
  assert.equal(after.past.length, 128);
  const undone = stepHistory(after, false);
  assert.strictEqual(undone.polygons, before.polygons);
  assert.strictEqual(stepHistory(undone, true).polygons, after.polygons);
});

test('does not apply a split when the original would exceed the undo budget', () => {
  const { editor, target, source, parts } = fixture();
  const heavy = { ...target, mask: { ...target.mask, pixels: target.mask.pixels.slice(), tileBytes: 64 * 1024 * 1024 } };
  const before = { ...editor, polygons: editor.polygons.map(item => item === target ? heavy : item) };
  assert.strictEqual(applyMaskSplit(before, new Set(), source, heavy, parts), null);
  assert.equal(before.past.length, 0);
  assert.equal(before.nextId, 7);
});
