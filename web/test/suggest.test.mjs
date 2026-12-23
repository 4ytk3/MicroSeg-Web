import assert from 'node:assert/strict';
import test from 'node:test';
import { requestSuggestions, validPrompt } from '../src/suggest.ts';
import { paintLine } from '../src/maskEdit.ts';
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
  assert.equal(paintLine(mask, start, end, 1), 5);
  assert.deepEqual([...mask.pixels], [1,0,0,0,0, 0,1,1,0,0, 0,0,0,1,1]);
  assert.equal(paintLine(mask, start, end, 1), 0);
  assert.equal(paintLine(mask, start, end, 0), -5);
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

test('brush clips crossed segments and ignores motion parallel to an edge outside', async () => {
  const { paintSegment } = await import('../src/maskEdit.ts');
  const mask = { width: 5, height: 3, pixels: new Uint8Array(15), pixelCount: 0 };
  assert.equal(paintSegment(mask, { x: 1, y: -0.2 }, { x: 4, y: -0.1 }, 1), 0);
  assert.equal(paintSegment(mask, { x: 1, y: 3 }, { x: 4, y: 3 }, 1), 0);
  assert.equal(paintSegment(mask, { x: 1.5, y: 1.5 }, { x: 1.5, y: -1 }, 1), 2);
  assert.equal(paintSegment(mask, { x: 3.5, y: -1 }, { x: 3.5, y: 1.5 }, 1), 2);
  assert.equal(paintSegment(mask, { x: -2, y: 2.5 }, { x: 7, y: 2.5 }, 1), 5);
  assert.deepEqual([...mask.pixels], [0,1,0,1,0, 0,1,0,1,0, 1,1,1,1,1]);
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
