import assert from 'node:assert/strict';
import test from 'node:test';
import { compareParticleSamples, sameSampleImages } from '../src/particleSamples.ts';

const diameter = (pixels, scale = 1) => 2 * Math.sqrt(pixels / Math.PI) * scale;
function image(id, areas, calibration = '1', bytes = String(id)) {
  return {
    id, file: new File([bytes], 'same.png'), calibration, hidden: new Set(),
    polygons: areas.map((pixels, i) => ({ id: i + 1, pixels, excluded: false })),
  };
}

test('the active image is the reference, with separate particle IDs, counts and quantiles per image', async () => {
  const reference = image(8, [1, 4, 9, 0, 100, 144], '2');
  reference.hidden.add(5);
  reference.polygons[5].excluded = true;
  const other = image(3, [1, 25]);
  const images = [reference, other, image(6, [16])];
  const [a, b, c] = await compareParticleSamples(images, 'count');
  assert.deepEqual(a, { id: 8, count: 3, unit: 'nm', differenceNm: null,
    percentiles: { d10: diameter(1, 2), d50: diameter(4, 2), d90: diameter(9, 2) } });
  assert.deepEqual(b, { id: 3, count: 2, unit: 'nm', differenceNm: diameter(1) - diameter(4, 2),
    percentiles: { d10: diameter(1), d50: diameter(1), d90: diameter(25) } });
  assert.equal(c.differenceNm, 0);

  const [areaA, areaB] = await compareParticleSamples(images, 'area');
  assert.deepEqual(areaA.percentiles, { d10: diameter(4, 2), d50: diameter(9, 2), d90: diameter(9, 2) });
  assert.deepEqual(areaB.percentiles, { d10: diameter(25), d50: diameter(25), d90: diameter(25) });
  assert.equal(areaB.differenceNm, diameter(25) - diameter(9, 2));
  assert.deepEqual([areaA.count, areaB.count], [3, 2]);
  assert.deepEqual(reference.polygons.map(p => p.pixels), [1, 4, 9, 0, 100, 144]);
});

test('empty images stay empty and never cause a different reference to be chosen', async () => {
  const empty = image(1, [0, 4]);
  empty.hidden.add(2);
  const [a, b, c] = await compareParticleSamples([empty, image(2, [1]), image(3, [4])], 'count');
  assert.equal(a.count, 0);
  assert.deepEqual(a.percentiles, { d10: null, d50: null, d90: null });
  assert.equal(b.differenceNm, null);
  assert.equal(c.differenceNm, null);
  const [, other] = await compareParticleSamples([image(2, [1]), empty], 'area');
  assert.equal(other.differenceNm, null);
});

test('no pixel or mixed-unit differences, including failed nm conversions', async () => {
  for (const scale of ['', '0', '-2', 'NaN', '2 nm', '1e309', '1e308', '5e-324']) {
    const px = image(1, [4, 9], scale);
    const nm = image(2, [1], '3');
    const [, unknown, calibrated] = await compareParticleSamples([nm, px, image(3, [4])], 'count');
    assert.equal(unknown.unit, 'px');
    assert.equal(unknown.percentiles.d50, diameter(4));
    assert.equal(unknown.differenceNm, null);
    assert.equal(calibrated.differenceNm, diameter(4) - diameter(1, 3));
    const [, first, second] = await compareParticleSamples([px, nm, image(3, [4], '')], 'count');
    assert.equal(first.differenceNm, null);
    assert.equal(second.differenceNm, null);
  }
});

test('renamed copies cannot count as new samples even with different edits', async () => {
  const copy = image(3, [100]);
  copy.file = new File(['1'], 'renamed.png');
  const rows = await compareParticleSamples([image(1, [1]), image(2, [9]), copy, image(4, [4], '2', '2')], 'count');
  assert.deepEqual(rows.slice(2), [{ id: 3, duplicateOf: 1 }, { id: 4, duplicateOf: 2 }]);
  assert.equal(rows[1].differenceNm, diameter(9) - diameter(1));
});

test('an unreadable file or cancellation cannot return a partial comparison', async () => {
  const broken = image(2, [1]);
  broken.file.arrayBuffer = async () => { throw new Error('unreadable'); };
  await assert.rejects(compareParticleSamples([image(1, [1]), broken], 'count'), /unreadable/);
  const abort = new AbortController();
  const pending = compareParticleSamples([image(1, [1]), broken], 'count', abort.signal);
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('an in-flight comparison only survives unchanged source images and committed inputs', () => {
  const a = image(1, [1]);
  const b = image(2, [2]);
  const request = [a, b];
  assert.ok(sameSampleImages(request, [{ ...a }, { ...b }]));
  for (const next of [
    [b, a], [a], [a, b, image(3, [])],
    [a, image(2, [2])],
    [a, { ...b, file: image(3, [2]).file }],
    [a, { ...b, hidden: new Set([1]) }],
    [a, { ...b, calibration: '3' }],
    [a, { ...b, polygons: [{ ...b.polygons[0], pixels: 3 }] }],
  ]) assert.equal(sameSampleImages(request, next), false);
});

test('fewer than two open images need no comparison or original file reads', async () => {
  const single = image(1, [4]);
  single.file.arrayBuffer = async () => assert.fail('unexpected read');
  assert.deepEqual(await compareParticleSamples([], 'count'), []);
  assert.deepEqual(await compareParticleSamples([single], 'count'), []);
});
