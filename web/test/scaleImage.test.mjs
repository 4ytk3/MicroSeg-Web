import assert from 'node:assert/strict';
import test from 'node:test';
import { presentationBar } from '../src/scaleBar.ts';
import { scaleImage } from '../src/polygonDownload.ts';

test('presentation label measures the actual whole-pixel bar in nm or µm', () => {
  assert.deepEqual(presentationBar(160, 120, 2), { pixels: 40, label: '80 nm' });
  assert.deepEqual(presentationBar(160, 120, 25), { pixels: 40, label: '1 µm' });
  assert.deepEqual(presentationBar(163, 120, 31.7), { pixels: 41, label: '1.2997 µm' });
  for (const width of [128, 159, 160, 1025, 4095, 16384]) {
    for (const scale of [1e-150, 0.00001234567, 0.98765432, 5.31, 25, 9.87654321e140]) {
      const { pixels, label } = presentationBar(width, 600, scale);
      assert.equal(pixels, Math.round(width / 4));
      const [value, unit] = label.split(' ');
      assert.equal(unit, pixels * scale >= 1000 ? 'µm' : 'nm');
      const represented = Number(value) * (unit === 'µm' ? 1000 : 1) / scale;
      assert.ok(Math.abs(represented - pixels) < 0.25, label);
    }
  }
});

test('presentation rejects missing or unsafe scales and unsupported canvas sizes', () => {
  for (const scale of [null, NaN, Infinity, -1, 0, Number.MIN_VALUE, 1e-200, 1e154, 1e308]) {
    assert.equal(presentationBar(160, 120, scale), null);
  }
  for (const [w, h] of [[127, 120], [160, 79], [160.5, 120], [16385, 120], [4001, 4000]]) {
    assert.equal(presentationBar(w, h, 2), null);
  }
});

test('presentation draws the unscaled preview and releases the canvas even on failure', async t => {
  const image = { width: 160, height: 120, url: 'blob:synthetic' };
  const source = { complete: true, currentSrc: image.url, naturalWidth: 160, naturalHeight: 120 };
  const calls = [];
  const ctx = {
    drawImage(...args) { calls.push(args); },
    measureText() { return { width: 48, actualBoundingBoxAscent: 11, actualBoundingBoxDescent: 3 }; },
    fillRect(...args) { calls.push([this.fillStyle, ...args]); },
    fillText(...args) { calls.push([this.fillStyle, ...args]); },
  };
  const png = new Blob(['test'], { type: 'image/png' });
  const canvas = { getContext: () => ctx, toBlob: done => done(png) };
  globalThis.document = { createElement: () => canvas };
  t.after(() => { delete globalThis.document; });
  assert.equal(await scaleImage(image, source, 2), png);
  assert.deepEqual(calls[0], [source, 0, 0]);
  assert.ok(calls.some(([color, x, y, w, h]) => color === '#fff' && w === 40 && h >= 3 && x > 80 && y > 80));
  assert.ok(calls.some(([color, text]) => color === '#fff' && text === '80 nm'));
  assert.equal(canvas.width + canvas.height, 0);
  await assert.rejects(scaleImage(image, { ...source, currentSrc: 'blob:other' }, 2));
  await assert.rejects(scaleImage(image, { ...source, naturalHeight: 119 }, 2));
  await assert.rejects(scaleImage(image, source, null));
  ctx.isContextLost = () => true;
  await assert.rejects(scaleImage(image, source, 2));
  ctx.isContextLost = () => false;
  const measure = ctx.measureText;
  ctx.measureText = () => ({ ...measure(), width: 200 });
  await assert.rejects(scaleImage(image, source, 2), /fit/);
  assert.equal(canvas.width + canvas.height, 0);
  ctx.measureText = measure;
  for (const failure of [null, new Blob([], { type: 'image/png' }), new Blob(['wrong'])]) {
    canvas.toBlob = done => done(failure);
    await assert.rejects(scaleImage(image, source, 2));
    assert.equal(canvas.width + canvas.height, 0);
  }
  canvas.getContext = () => null;
  await assert.rejects(scaleImage(image, source, 2), /Canvas/);
  assert.equal(canvas.width + canvas.height, 0);
});
