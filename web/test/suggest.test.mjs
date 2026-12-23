import assert from 'node:assert/strict';
import test from 'node:test';
import { requestSuggestions, validPrompt } from '../src/suggest.ts';
import { editMaskSegment, materializeMask } from '../src/editableMask.ts';
import { encodeSession, loadSession } from '../src/session.ts';
import { newEditor } from '../src/polygon.ts';

const image = { file: new File(['synthetic'], 'source.tif'), width: 3, height: 2 };
const prompt = { model: 'sam2.1', requestId: '1baeaee8-fd2d-43a1-9f36-f17308583d35',
  points: [[2, 1, 1], [0, 0, 0]], box: [0, 0, 3, 2] };
const wire = { width: 3, height: 2, data: 'rA==' };
const response = { model: prompt.model, requestId: prompt.requestId, masks: [wire, wire] };

test('suggest uses preview transport and decodes independent masks', async () => {
  const signal = new AbortController().signal;
  const masks = await requestSuggestions(image, 'synthetic', prompt, signal, async (path, options) => {
    assert.equal(path, '/api/images/suggest');
    assert.equal(options.method, 'POST');
    assert.equal(options.body, image.file);
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.signal, signal);
    assert.equal(options.headers.Authorization, 'Bearer synthetic');
    assert.equal(options.headers['Content-Type'], 'application/octet-stream');
    const header = options.headers['X-MicroSeg-Prompt'];
    assert.match(header, /^[\x20-\x7e]+$/);
    assert.deepEqual(JSON.parse(header), prompt);
    return Response.json(response);
  });
  assert.deepEqual([...masks[0].pixels], [1, 0, 1, 0, 1, 1]);
  assert.equal(masks[0].pixelCount, 4);
  assert.notEqual(masks[0].pixels, masks[1].pixels);
});

test('suggest rejects invalid prompts and mismatched results and propagates status', async () => {
  for (const patch of [{ model: 'unknown' }, { requestId: 'x' }, { points: [[3, 1, 1]] },
    { points: [[0, 0, 2]] }, { points: [[0.5, 0, 1]] }, { points: Array(65).fill([0, 0, 1]) },
    { box: [0, 0, 0, 2] }, { box: [0, 0, 4, 2] }, { points: [], box: null }]) {
    const bad = { ...prompt, ...patch };
    assert.equal(validPrompt(bad, image), false);
    await assert.rejects(requestSuggestions(image, 'synthetic', bad, undefined, assert.fail), { status: 422 });
  }
  assert.equal(validPrompt({ ...prompt, points: [] }, image), true);
  assert.equal(validPrompt({ ...prompt, box: null }, image), true);
  for (const patch of [{ model: 'sam' }, { requestId: crypto.randomUUID() }, { masks: [] },
    { masks: Array(4).fill(wire) }, { masks: [{ ...wire, width: 2 }] },
    { masks: [{ ...wire, data: 'rB==' }] }]) {
    await assert.rejects(requestSuggestions(image, 'synthetic', prompt, undefined,
      async () => Response.json({ ...response, ...patch })));
  }
  for (const status of [422, 429, 503]) {
    await assert.rejects(requestSuggestions(image, 'synthetic', prompt, undefined,
      async () => new Response(null, { status })), { status });
  }
});

test('brush covers continuous pixels and counts only changes', () => {
  const mask = { width: 5, height: 3, pixels: new Uint8Array(15), pixelCount: 0 };
  const start = { x: 0, y: 0 }, end = { x: 4, y: 2 };
  const painted = editMaskSegment(mask, start, end, 1);
  assert.equal(painted.pixelCount, 5);
  assert.deepEqual([...materializeMask(painted)], [1,0,0,0,0, 0,1,1,0,0, 0,0,0,1,1]);
  assert.equal(editMaskSegment(painted, start, end, 1), painted);
  assert.equal(editMaskSegment(painted, start, end, 0).pixelCount, 0);
});

test('mixed sessions restore versioned independent masks and polygon measurements', async () => {
  const masks = await requestSuggestions(image, 'synthetic', prompt, undefined, async () => Response.json(response));
  const editor = { ...newEditor(), calibration: '2', nextId: 4, selected: 2, polygons: [
    { id: 1, excluded: false, points: [{ x: 0, y: 0 }, { x: 2, y: 0 }, { x: 2, y: 1 }, { x: 0, y: 1 }], pixels: 2 },
    { id: 2, excluded: false, mask: masks[0], pixels: 4 },
    { id: 3, excluded: true, mask: masks[1], pixels: 4 },
  ] };
  const json = await encodeSession(image, editor);
  assert.equal(JSON.parse(json).version, 2);
  const restored = await loadSession(new Blob([json]), image);
  assert.deepEqual(restored, editor);
  assert.notEqual(restored.polygons[1].mask.pixels, restored.polygons[2].mask.pixels);
  const bad = JSON.parse(json);
  bad.polygons[1].mask.width = 2;
  await assert.rejects(loadSession(new Blob([JSON.stringify(bad)]), image), { code: 'sessionInvalid' });
});

test('session preflight allows nine full-size masks and rejects the tenth', async () => {
  const { canAcceptMask } = await import('../src/session.ts');
  const source = { ...image, width: 4000, height: 4000 };
  const mask = { width: 4000, height: 4000, pixels: new Uint8Array(16_000_000), pixelCount: 0 };
  const makeEditor = count => ({ ...newEditor(), nextId: count + 1, polygons: Array.from({ length: count },
    (_, i) => ({ id: i + 1, excluded: false, pixels: 0, mask })) });
  assert.equal(canAcceptMask(source, makeEditor(8)), true);
  assert.equal(canAcceptMask(source, makeEditor(9)), false);
  const json = await encodeSession(source, makeEditor(9));
  assert.equal((await loadSession(new Blob([json]), source)).polygons.length, 9);
  // Payload alone fits one more, but a conservative metadata reserve rules it out.
  const almostFull = { ...image, width: 4000, height: 3774 };
  const base64Bytes = 4 * Math.ceil(Math.ceil(almostFull.width * almostFull.height / 8) / 3);
  assert(base64Bytes * 10 < 24 * 1024 * 1024);
  assert.equal(canAcceptMask(almostFull, makeEditor(9)), false);
  const full = { ...newEditor(), nextId: 129, polygons: Array.from({ length: 128 },
    (_, i) => ({ id: i + 1, excluded: false, pixels: 0, mask })) };
  assert.equal(canAcceptMask(image, full), false);
});

test('brush clips crossed segments and ignores motion parallel to an edge outside', () => {
  const mask = { width: 5, height: 3, pixels: new Uint8Array(15), pixelCount: 0 };
  assert.equal(editMaskSegment(mask, { x: 1, y: -0.2 }, { x: 4, y: -0.1 }, 1), mask);
  assert.equal(editMaskSegment(mask, { x: 1, y: 3 }, { x: 4, y: 3 }, 1), mask);
  const out = editMaskSegment(mask, { x: 1.5, y: 1.5 }, { x: 1.5, y: -1 }, 1);
  const back = editMaskSegment(out, { x: 3.5, y: -1 }, { x: 3.5, y: 1.5 }, 1);
  const across = editMaskSegment(back, { x: -2, y: 2.5 }, { x: 7, y: 2.5 }, 1);
  assert.equal(across.pixelCount, 9);
  assert.deepEqual([...materializeMask(across)], [0,1,0,1,0, 0,1,0,1,0, 1,1,1,1,1]);
});

test('full-size brush snapshots are bounded and the latest undo and redo preserve bits', async () => {
  const { editPolygons, stepHistory } = await import('../src/polygon.ts');
  const bytes = 16_000_000;
  let editor = newEditor();
  for (let i = 0; i < 9; i++) {
    const pixels = new Uint8Array(bytes);
    pixels[i] = 1;
    editor = editPolygons(editor, [{ id: 1, excluded: false, pixels: 1,
      mask: { width: 4000, height: 4000, pixels, pixelCount: 1 } }], 1);
  }
  function retained(state) {
    const historical = new Set([...state.past, ...state.future]
      .flatMap(item => item.polygons.map(annotation => annotation.mask.pixels.buffer)));
    historical.delete(state.polygons[0].mask.pixels.buffer);
    return [...historical].reduce((sum, buffer) => sum + buffer.byteLength, 0);
  }
  assert(retained(editor) <= 64 * 1024 * 1024);
  editor = stepHistory(editor, false);
  assert.equal(editor.polygons[0].mask.pixels[7], 1);
  assert(retained(editor) <= 64 * 1024 * 1024);
  editor = stepHistory(editor, true);
  assert.equal(editor.polygons[0].mask.pixels[8], 1);
  assert(retained(editor) <= 64 * 1024 * 1024);
});

test('polygon-only history keeps all edits, including after a mask is added and undone', async () => {
  const { editPolygons, stepHistory } = await import('../src/polygon.ts');
  const polygon = { id: 1, excluded: false, pixels: 1, points: [{ x: 0, y: 0 }, { x: 2, y: 0 }, { x: 0, y: 2 }] };
  let editor = { ...newEditor(), polygons: [polygon], selected: 1, nextId: 2 };
  for (let i = 0; i < 129; i++) editor = editPolygons(editor, [{ ...polygon, excluded: i % 2 === 0 }]);
  const mask = { width: 3, height: 2, pixels: new Uint8Array(6), pixelCount: 0 };
  editor = editPolygons(editor, [...editor.polygons, { id: 2, excluded: false, pixels: 0, mask }]);
  editor = stepHistory(editor, false);
  assert.equal(editor.past.length, 129);
  for (let i = 0; i < 129; i++) editor = stepHistory(editor, false);
  assert.equal(editor.polygons[0].excluded, false);
  for (let i = 0; i < 129; i++) editor = stepHistory(editor, true);
  assert.equal(editor.polygons[0].excluded, true);
});

test('mixed geometry checks annotation count, polygon work and last-mask deletion', async () => {
  const { preservesSessionGeometry } = await import('../src/session.ts');
  const source = { ...image, width: 4000, height: 4000 };
  const mask = { width: 4000, height: 4000, pixels: new Uint8Array(16_000_000), pixelCount: 0 };
  const annotation = { id: 1, excluded: false, pixels: 0, mask };
  const small = { id: 2, excluded: false, pixels: 1, points: [{ x: 0, y: 0 }, { x: 2, y: 0 }, { x: 0, y: 2 }] };
  const full = { ...newEditor(), nextId: 129, polygons: [annotation, ...Array.from({ length: 127 },
    (_, i) => ({ ...small, id: i + 2 }))] };
  assert.equal(preservesSessionGeometry(source, full, { ...full, nextId: 130,
    polygons: [...full.polygons, { ...small, id: 129 }] }), false);

  const points = [...Array.from({ length: 253 }, (_, x) => ({ x, y: 0 })),
    { x: 4000, y: 0 }, { x: 4000, y: 930 }, { x: 0, y: 930 }];
  const wide = { ...small, points };
  const before = { ...newEditor(), nextId: 4, polygons: [annotation, wide, { ...wide, id: 3 }] };
  const expanded = { ...wide, points: points.map((point, i) => i === 254 ? { ...point, y: 1000 } : point) };
  assert.equal(preservesSessionGeometry(source, before, { ...before,
    polygons: [annotation, expanded, before.polygons[2]] }), false);
  const polygonOnly = { ...before, polygons: before.polygons.slice(1) };
  assert.equal(preservesSessionGeometry(source, before, polygonOnly), true);
  const json = await encodeSession(source, polygonOnly);
  assert.equal(JSON.parse(json).version, 1);
  assert.equal((await loadSession(new Blob([json]), source)).polygons.length, 2);
});

test('editable masks copy touched tiles and preserve exact independent snapshots', async () => {
  const { changedMaskTiles } = await import('../src/editableMask.ts');
  const source = { width: 4000, height: 4000, pixels: new Uint8Array(16_000_000), pixelCount: 0 };
  const first = editMaskSegment(source, { x: 30, y: 31 }, { x: 33, y: 31 }, 1);
  assert.equal(first.pixels, source.pixels);
  assert.equal(first.pixelCount, 4);
  assert.deepEqual([...changedMaskTiles(source, first)], [0, 1]);
  const second = editMaskSegment(first, { x: 31, y: 31 }, { x: 31, y: 31 }, 0);
  assert.deepEqual([...changedMaskTiles(first, second)], [0]);
  assert.equal(materializeMask(first)[31 * 4000 + 31], 1);
  const pixels = materializeMask(second);
  assert.equal(pixels[31 * 4000 + 31], 0);
  assert.equal(pixels.reduce((sum, value) => sum + value), 3);
  assert.equal(editMaskSegment(second, { x: 31, y: 31 }, { x: 31, y: 31 }, 0), second);
});

test('canvas raster cache reuses scratch space and uploads the clipped edge tile', async () => {
  const { MaskRaster } = await import('../src/maskRaster.ts');
  const allocations = [], uploads = [];
  const raster = new MaskRaster({
    createImageData(width, height) {
      allocations.push([width, height]);
      return { width, height, data: new Uint8ClampedArray(width * height * 4) };
    },
    putImageData(frame, ...region) { uploads.push({ region, pixel: [...frame.data.slice(0, 4)] }); },
  }, 33, 33);
  const base = { width: 33, height: 33, pixels: new Uint8Array(1089).fill(1), pixelCount: 1089 };
  const start = { x: 32, y: 32 };
  const edited = editMaskSegment(base, start, start, 0);
  const front = [1, 2, 3, 155], back = [4, 5, 6, 110];
  const render = mask => raster.render([{ mask, color: front }, { mask: base, color: back }]);
  render(base);
  render(edited);
  render(edited); // Commit reuses the stroke version already shown.
  render(base); // Undo or cancel.
  assert.deepEqual(allocations, [[32, 32], [33, 33]]);
  assert.deepEqual(uploads.slice(1), [
    { region: [32, 32, 0, 0, 1, 1], pixel: back },
    { region: [32, 32, 0, 0, 1, 1], pixel: front },
  ]);
});
