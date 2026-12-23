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

test('a discarded replacement releases its URL and keeps the open preview', async () => {
  const revoked = [];
  const slot = new PreviewSlot(url => revoked.push(url));
  const open = { url: 'open' };
  await slot.load(async () => open, result => assert.deepEqual(result, { image: open }));
  await slot.load(async () => ({ url: 'discarded' }),
    result => assert.deepEqual(result, { discarded: true }), () => false);
  assert.deepEqual(revoked, ['discarded']);
  slot.dispose();
  assert.deepEqual(revoked, ['discarded', 'open']);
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

const sessionModule = () => import('../src/session.ts');

async function sessionFixture() {
  const { newEditor } = await polygonModule();
  const { encodeSession } = await sessionModule();
  const image = { file: new File(['synthetic original'], 'private-name.tif'), width: 20, height: 12 };
  const editor = {
    ...newEditor(), calibration: ' 2.0 ', selected: 3, nextId: 9,
    polygons: [{ id: 3, points: rectangle, pixels: 999, excluded: true }],
  };
  const json = await encodeSession(image, editor);
  return { image, json, document: JSON.parse(json) };
}

test('session binds to original bytes and dimensions, restores stable IDs and recomputes pixels', async () => {
  const { loadSession } = await sessionModule();
  const { image, json, document } = await sessionFixture();
  assert.equal(document.version, 1);
  assert.deepEqual(document.metric, {
    definition: 'pixel-center-including-boundary', version: 1,
    coordinateUnit: 'px', pixelAreaUnit: 'px²', calibrationUnit: 'nm/px', calibratedAreaUnit: 'nm²',
  });
  assert.match(document.image.sha256, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(json, /synthetic original|private-name|999|"pixels"/);
  const renamed = { ...image, file: new File([image.file], 'renamed.tif') };
  const editor = await loadSession(new Blob([json]), renamed);
  assert.equal(editor.calibration, '2');
  assert.equal(editor.nextId, 9);
  assert.equal(editor.selected, 3);
  assert.deepEqual(editor.polygons, [{ id: 3, points: rectangle, pixels: 60, excluded: true }]);
  assert.deepEqual(editor.past, []);
  assert.equal(editor.draft, null);
  for (const wrong of [{ ...image, width: 21 }, { ...image, file: new File(['another original  '], image.file.name) }]) {
    await assert.rejects(loadSession(new Blob([json]), wrong), { code: 'sessionMismatch' });
  }
});

test('session rejects hostile schema, geometry and resource usage before restoring', async () => {
  const { encodeSession, loadSession, SESSION_MAX_BYTES } = await sessionModule();
  const { newEditor } = await polygonModule();
  const { image, document } = await sessionFixture();
  const changes = [
    doc => { doc.version = 2; },
    doc => { doc.metric.calibrationUnit = 'mm/px'; },
    doc => { doc.image.sha256 = '0'.repeat(63); },
    doc => { doc.image.path = '/tmp/private'; },
    doc => { doc.calibration = '2'; },
    doc => { doc.calibration = -2; },
    doc => { doc.nextId = 3; },
    doc => { doc.selected = 4; },
    doc => { doc.polygons.push(doc.polygons[0]); },
    doc => { doc.polygons[0].excluded = 1; },
    doc => { doc.polygons[0].pixels = 60; },
    doc => { doc.polygons[0].points[0].x = -1; },
    doc => { doc.polygons[0].points[0].x = 0.1; },
    doc => { doc.polygons[0].points = points([0, 0], [4, 4], [0, 4], [4, 0]); },
  ];
  for (const change of changes) {
    const malformed = structuredClone(document);
    change(malformed);
    await assert.rejects(loadSession(new Blob([JSON.stringify(malformed)]), image), { code: 'sessionInvalid' });
  }
  for (const invalid of [new Blob(['{']), new Blob([new Uint8Array([0xff])]),
    new Blob([JSON.stringify(document).replace('"version":1', '"version":2,"version":1')])]) {
    await assert.rejects(loadSession(invalid, image), { code: 'sessionInvalid' });
  }
  await assert.rejects(loadSession(new Blob([' '.repeat(SESSION_MAX_BYTES + 1)]), image), { code: 'sessionLimit' });
  const overBudget = structuredClone(document);
  overBudget.polygons[0].points = Array(257).fill({ x: 0, y: 0 });
  await assert.rejects(loadSession(new Blob([JSON.stringify(overBudget)]), image), { code: 'sessionLimit' });
  const large = { ...image, width: 4000, height: 4000 };
  const longEdge = Array.from({ length: 253 }, (_, x) => ({ x, y: 0 }));
  overBudget.image = { ...overBudget.image, width: large.width, height: large.height };
  overBudget.polygons[0].points = [...longEdge, { x: 4000, y: 0 }, { x: 4000, y: 4000 }, { x: 0, y: 4000 }];
  await assert.rejects(loadSession(new Blob([JSON.stringify(overBudget)]), large), { code: 'sessionLimit' });
  overBudget.polygons[0].points = [...longEdge, { x: 4000, y: 0 }, { x: 4000, y: 1 }, { x: 0, y: 1 }];
  overBudget.polygons = Array.from({ length: 17 }, (_, i) => ({ ...overBudget.polygons[0], id: i + 1 }));
  overBudget.nextId = 18;
  overBudget.selected = null;
  await assert.rejects(loadSession(new Blob([JSON.stringify(overBudget)]), large), { code: 'sessionLimit' });
  await assert.rejects(encodeSession(image, { ...newEditor(), draft: [] }), { code: 'sessionDraft' });
  await assert.rejects(encodeSession(image, { ...newEditor(), calibration: '0' }), { code: 'sessionCalibration' });
});
