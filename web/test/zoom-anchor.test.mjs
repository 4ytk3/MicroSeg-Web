import assert from 'node:assert/strict';
import test from 'node:test';
import { zoomAt } from '../src/transform.ts';

for (const { limit, factor } of [
  { limit: 0.25, factor: 0.0625 },
  { limit: 16, factor: 16 },
]) {
  test(`zoomAt anchors both axes at zoom limit ${limit} and while saturated`, () => {
    const view = { zoom: 2, x: 13, y: -7 };
    const scale = 0.625;
    const cursor = { x: 37.5, y: -21.25 };
    const imageX = (cursor.x / scale - view.x) / view.zoom;
    const imageY = (cursor.y / scale - view.y) / view.zoom;

    const clamped = zoomAt(view, factor, cursor.x, cursor.y, scale);
    const saturated = zoomAt(clamped, factor, cursor.x, cursor.y, scale);

    for (const [step, result] of [['clamped', clamped], ['saturated', saturated]]) {
      assert.equal(result.zoom, limit, `${step} zoom`);
      assert.equal((result.x + imageX * result.zoom) * scale, cursor.x, `${step} cursor x`);
      assert.equal((result.y + imageY * result.zoom) * scale, cursor.y, `${step} cursor y`);
    }
  });
}
