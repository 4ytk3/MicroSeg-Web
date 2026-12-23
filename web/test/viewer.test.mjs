import assert from 'node:assert/strict';
import test from 'node:test';
import { readToken, requestPreview, PreviewSlot } from '../src/preview.ts';
import { FIT, fitScale, pan, zoomAt } from '../src/transform.ts';

test('launcher token replaces the hash before storing it and reloads from the same tab', () => {
  const events = [];
  const data = new Map();
  const storage = {
    getItem: key => data.get(key),
    setItem: (key, value) => { events.push('stored'); data.set(key, value); },
  };
  assert.equal(readToken('#token=synthetic_test-1', () => events.push('scrubbed'), storage), 'synthetic_test-1');
  assert.deepEqual(events, ['scrubbed', 'stored']);
  assert.equal(readToken('', assert.fail, storage), 'synthetic_test-1');
});

test('launcher still works when session storage is unavailable', () => {
  assert.equal(readToken('#token=synthetic', () => {}, {
    setItem: () => { throw new Error('storage disabled'); },
  }), 'synthetic');
});

test('preview request sends the original file as a raw authenticated body', async () => {
  const file = new File(['synthetic'], 'local-only.tif');
  const signal = new AbortController().signal;
  const result = await requestPreview(file, 'synthetic', signal, async (path, options) => {
    assert.equal(path, '/api/images/preview');
    assert.equal(options.method, 'POST');
    assert.equal(options.body, file);
    assert.equal(options.signal, signal);
    assert.deepEqual(options.headers, {
      Authorization: 'Bearer synthetic', 'Content-Type': 'application/octet-stream',
    });
    return new Response('fixture', { headers: { 'Content-Type': 'image/png', 'X-Image-Bit-Depth': '16' } });
  });
  assert.equal(result.bitDepth, 16);
  assert.equal(await result.blob.text(), 'fixture');
});

test('preview errors are surfaced and oversized files stay local', async () => {
  for (const status of [401, 403, 413, 415, 422]) {
    await assert.rejects(requestPreview(new File([], 'fixture'), 'synthetic', undefined,
      async () => Response.json({ detail: 'Fixture error' }, { status })), { status, message: 'Fixture error' });
  }
  await assert.rejects(requestPreview({ size: 32 * 1024 ** 2 + 1 }, 'synthetic', undefined, assert.fail), { status: 413 });
});

test('slots discard superseded results and preserve the previous preview on failure', async () => {
  const revoked = [];
  const slot = new PreviewSlot(url => revoked.push(url));
  const published = [];
  const publish = result => published.push(result);
  const old = { url: 'old' };
  await slot.load(async () => old, publish);
  let resolveLate;
  const pending = slot.load(() => new Promise(resolve => { resolveLate = resolve; }), publish);
  await slot.load(async () => { throw new Error('invalid'); }, publish);
  resolveLate({ url: 'late' });
  await pending;
  assert.deepEqual(revoked, ['late']);
  assert.equal(published.length, 2);
  assert.equal(published[0].image, old);
  assert.equal(published[1].error.message, 'invalid');
  await slot.load(async () => ({ url: 'new' }), publish);
  slot.dispose();
  assert.deepEqual(revoked, ['late', 'old', 'new']);
});

test('fit-relative pan and cursor zoom retain their geometry at another fit scale', () => {
  assert.equal(fitScale(400, 300, 800, 200), 0.5);
  assert.deepEqual(pan(FIT, 50, -25, 0.5), { zoom: 1, x: 100, y: -50 });
  assert.deepEqual(zoomAt(FIT, 2, 50, -25, 0.5), { zoom: 2, x: -100, y: 50 });
  const panned = pan(FIT, 50, -25, 0.5);
  assert.deepEqual(zoomAt(panned, 2, 25, -12.5, 0.25), { zoom: 2, x: 100, y: -50 });
  assert.equal(zoomAt(FIT, 100, 0, 0, 1).zoom, 16);
});

const polygonModule = () => import('../src/polygon.ts');
const points = (...pairs) => pairs.map(([x, y]) => ({ x, y }));
const rectangle = points([4, 3], [14, 3], [14, 9], [4, 9]);

test('pixel-center raster counts in source coordinates, including centers on an edge', async () => {
  const { measurePolygon } = await polygonModule();
  assert.equal(measurePolygon(rectangle, 20, 12), 60);
  assert.equal(measurePolygon([...rectangle].reverse(), 20, 12), 60);
  assert.equal(measurePolygon(points([0, 0], [1, 0], [1, 100]), 1, 100), 50);
  assert.equal(measurePolygon(points([0, 0], [4, 0], [0, 4]), 4, 4), 10);
  assert.equal(measurePolygon(points([0, 0], [4, 0], [4, 4], [2, 2], [0, 4]), 4, 4), 14);
});

test('polygon validation rejects crossing, touching, backtracking and degenerate paths', async () => {
  const { measurePolygon } = await polygonModule();
  for (const invalid of [
    points([0, 0], [4, 4], [0, 4], [4, 0], [5, 2]),
    points([0, 0], [4, 0], [4, 4], [2, 0], [0, 4]),
    points([0, 0], [4, 0], [2, 0], [4, 4], [0, 4]),
    points([0, 0], [1, 0], [2, 0]),
    points([0, 0], [4, 0], [4, 0], [0, 4]),
    points([0, 0], [5, 0], [0, 4]),
    points([0, 0], [1.5, 0], [0, 4]),
  ]) assert.equal(measurePolygon(invalid, 4, 4), null);
  assert.equal(measurePolygon(points([0, 0], [2, 0], [4, 0], [4, 4], [0, 4]), 4, 4), 16);
});

test('calibration distinguishes unset, invalid and positive finite values', async () => {
  const { parseCalibration } = await polygonModule();
  assert.equal(parseCalibration(''), null);
  assert.equal(parseCalibration('2'), 2);
  assert.equal(parseCalibration(' .5e-2 '), 0.005);
  for (const value of ['0', '-1', 'NaN', 'Infinity', '1e309', '2 px', '0x10']) {
    assert.ok(Number.isNaN(parseCalibration(value)));
  }
});

test('raster spans cover exactly the measured source centers in either scan direction', async () => {
  const { measurePolygon, rasterizePolygon } = await polygonModule();
  for (const [vertices, width, height, inside] of [
    [points([0, 0], [4, 0], [0, 4]), 4, 4, (x, y) => x + y <= 3],
    [points([0, 0], [1, 0], [1, 99]), 2, 99, (x, y) => x === 0 && y <= 49],
    [points([0, 0], [4, 0], [4, 4], [2, 2], [0, 4]), 4, 4,
      (x, y) => y <= Math.max(x, 3 - x)],
  ]) {
    const actual = new Uint8Array(width * height);
    const pixels = rasterizePolygon(vertices, width, height, (x, y, runWidth, runHeight) => {
      for (let row = y; row < y + runHeight; row++) {
        for (let col = x; col < x + runWidth; col++) actual[row * width + col]++;
      }
    });
    const expected = actual.map((_, index) => Number(inside(index % width, Math.floor(index / width))));
    assert.deepEqual(actual, expected);
    assert.equal(pixels, expected.reduce((sum, pixel) => sum + pixel, 0));
    assert.equal(pixels, measurePolygon(vertices, width, height));
  }
  assert.equal(rasterizePolygon(points([0, 0], [1, 0], [2, 0]), 4, 4, assert.fail), null);
});

test('CSV uses only fixed fields, skips excluded rows, and blanks unavailable calibration', async () => {
  const { polygonCsv } = await import('../src/polygonExport.ts');
  const rows = [{ id: 1, pixels: 60, excluded: false }, { id: 2, pixels: 20, excluded: true },
    { id: 3, pixels: 0, excluded: false }];
  const header = 'schema_version,polygon_id,pixel_count,pixel_area_unit,calibrated_area,calibrated_area_unit,scale_nm_per_px';
  assert.equal(polygonCsv(rows, 2), `${header}\r\n1,1,60,px^2,240,nm^2,2\r\n1,3,0,px^2,0,nm^2,2\r\n`);
  for (const scale of [null, NaN, Infinity, 0, -2, 1e308, 1e-308, '=1+1']) {
    assert.equal(polygonCsv(rows.slice(0, 2), scale), `${header}\r\n1,1,60,px^2,,,\r\n`);
  }
  for (const invalid of [{ id: '=1+1' }, { pixels: '+1' }, { pixels: Infinity }, { id: -1 }]) {
    assert.throws(() => polygonCsv([{ ...rows[0], ...invalid }], 2), TypeError);
  }
});

test('mask dimensions are bounded before allocating a canvas', async () => {
  const { maskSizeSupported } = await import('../src/polygonExport.ts');
  assert.equal(maskSizeSupported(4000, 4000), true);
  assert.equal(maskSizeSupported(16_384, 1), true);
  for (const [width, height] of [[4000, 4001], [1, 16_385], [16_385, 1], [0, 1], [1, 1.5], [Infinity, 1]]) {
    assert.equal(maskSizeSupported(width, height), false);
  }
});
