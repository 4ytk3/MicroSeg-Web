import assert from 'node:assert/strict';
import test from 'node:test';
import { tileSpans } from '../src/transform.ts';
import { drawTiles, tileBackingSize } from '../src/previewTiles.ts';

test('panning across a 4000 px scan selects only the intersecting source tiles', () => {
  // The viewport sees [1536, 2304) at 2x. A tile ending exactly at the left edge is out.
  const spans = tileSpans(4000, -3072, 2, 1536);
  assert.deepEqual(spans.map(({ start, end }) => [start, end]), [[0, 1024], [1024, 1536]]);
  assert.deepEqual(spans.map(({ source, length }) => [source, length]), [[1535, 514], [2047, 514]]);
  assert.deepEqual(tileSpans(4000, -8000, 2, 1536), []);
  assert.deepEqual(tileSpans(4000, 1536, 2, 1536), []);
});

test('fractional fit, zoom and pan cover each destination pixel once, with adjacent samples at seams', () => {
  const size = 3079;
  const extent = 893;
  for (const [offset, scale] of [[0, extent / size], [57.4, .127], [-145.2, .317], [-811.1, 1.613], [-5467.3, 1.93]]) {
    const hits = new Uint8Array(extent);
    const spans = tileSpans(size, offset, scale, extent);
    for (const { source, length, start, end } of spans) {
      assert.ok(source >= 0 && source + length <= size && length <= 528);
      assert.ok(Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start < end && end <= extent);
      if (source > 0) assert.ok(offset + source * scale < start);
      if (source + length < size) assert.ok(offset + (source + length) * scale > end);
      for (let x = start; x < end; x++) hits[x]++;
    }
    for (const [x, count] of hits.entries()) {
      assert.equal(count, Number(x >= Math.round(offset) && x < Math.round(offset + size * scale)),
        `offset ${offset}, scale ${scale}, pixel ${x}`);
    }
  }
});

test('a new frame clears old pixels and clips padded source crops in one global transform', () => {
  const events = [];
  const bitmap = { width: 4000, height: 4000 };
  const context = {
    canvas: { width: 901, height: 541 },
    clearRect(...args) { events.push(['clear', ...args]); },
    save() {}, restore() {}, beginPath() {}, clip() {},
    rect(...args) { events.push(['clip', ...args]); },
    drawImage(source, ...args) {
      assert.equal(source, bitmap);
      events.push(['draw', ...args]);
    },
  };
  drawTiles(context, bitmap, bitmap, { x: -1720.5, y: -1763.25, width: 8000, height: 8000 });
  assert.deepEqual(events[0], ['clear', 0, 0, 901, 541]);
  assert.deepEqual(events.filter(e => e[0] === 'clip'), [
    ['clip', 0, 0, 328, 285], ['clip', 328, 0, 573, 285],
    ['clip', 0, 285, 328, 256], ['clip', 328, 285, 573, 256],
  ]);
  const draws = events.filter(e => e[0] === 'draw');
  assert.equal(draws.length, 4);
  for (const [, x, y, w, h, dx, dy, dw, dh] of draws) {
    assert.deepEqual([w, h, dx, dy, dw, dh], [514, 514, 2 * x - 1720.5, 2 * y - 1763.25, 1028, 1028]);
  }
  events.length = 0;
  drawTiles(context, bitmap, bitmap, { x: 1000, y: 0, width: 8000, height: 8000 });
  assert.deepEqual(events, [['clear', 0, 0, 901, 541]]);
});

test('backing dimensions follow the viewport and cap high-density and oversized panels', () => {
  assert.deepEqual(tileBackingSize({ width: 961.5, height: 600 }, 1), { width: 962, height: 600 });
  assert.deepEqual(tileBackingSize({ width: 960, height: 600 }, 3), { width: 1920, height: 1200 });
  assert.deepEqual(tileBackingSize({ width: 7680, height: 4320 }, 2), { width: 4000, height: 2250 });
  assert.deepEqual(tileBackingSize({ width: 4320, height: 7680 }, 2), { width: 2250, height: 4000 });
});
