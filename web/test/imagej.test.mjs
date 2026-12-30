import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeImageJRoi, importImageJRoi } from '../src/imagej.ts';
import { newEditor, stepHistory } from '../src/polygon.ts';
import { polygonCsv } from '../src/polygonExport.ts';
import { requestPreview } from '../src/preview.ts';
import { encodeSession, loadSession } from '../src/session.ts';

// Independent Iout v228 fixture. Bounds T,L,B,R = 3,4,9,14, then X and Y offsets.
const rectangle = Buffer.from([
  '496f7574 00e4 0000 0003 0004 0009 000e 0004',
  '00'.repeat(46),
  '0000 000a 000a 0000 0000 0000 0006 0006',
].join('').replaceAll(' ', ''), 'hex');
const points = [{ x: 4, y: 3 }, { x: 14, y: 3 }, { x: 14, y: 9 }, { x: 4, y: 9 }];
const image = { width: 14, height: 9, file: new File(['synthetic'], 'fixture.png') };

test('an ROI dropped on the image workspace stays local', async () => {
  const file = new File([rectangle], 'test.ROI');
  await assert.rejects(requestPreview(file, 'synthetic', undefined,
    () => assert.fail('ROI reached the preview transport')), { status: 415 });
});

test('known ImageJ bytes append one measured polygon and export exactly', async () => {
  const before = { ...newEditor(), calibration: '2', nextId: 8, overlay: false };
  const after = await importImageJRoi(new Blob([rectangle]), image, before);
  const [polygon] = after.polygons;
  assert.deepEqual(polygon, { id: 8, excluded: false, points, pixels: 60 });
  assert.equal(after.selected, 8);
  assert.equal(after.nextId, 9);
  assert.equal(after.overlay, false);
  assert.equal(after.calibration, '2');
  assert.equal(after.past.length, 1);
  assert.match(polygonCsv(after.polygons, Number(after.calibration)), /1,8,60,px\^2,240,nm\^2,2\r\n$/);
  const undone = stepHistory(after, false);
  assert.deepEqual(undone.polygons, []);
  assert.equal(undone.selected, null);
  assert.equal(undone.nextId, 9);
  assert.deepEqual(stepHistory(undone, true), after);
  const saved = await encodeSession(image, after);
  const restored = await loadSession(new Blob([saved]), image);
  const bytes = encodeImageJRoi(restored.polygons[0], image);
  assert.deepEqual(Buffer.from(bytes), rectangle);
  const again = await importImageJRoi(new Blob([bytes]), image, undone);
  assert.equal(again.future.length, 0);
  assert.deepEqual(again.polygons, [{ ...polygon, id: 9 }]);
});

function namedRoi() {
  // Normal header2 after the offsets, with display flags, a stroke and UTF-16 name.
  const data = Buffer.concat([rectangle, Buffer.alloc(64), Buffer.from('00410042', 'hex')]);
  data.writeUInt16BE(0x2028, 50);
  data.writeUInt32BE(80, 60);
  data.writeUInt32BE(144, 80 + 16);
  data.writeUInt32BE(2, 80 + 20);
  data.writeFloatBE(1.5, 80 + 36);
  return data;
}

test('normal header2 is accepted without copying metadata, including with nonzero high coordinate bytes', async () => {
  const source = { width: 522, height: 260 };
  const data = namedRoi();
  data.writeUInt16BE(254, 8);
  data.writeUInt16BE(256, 10);
  data.writeUInt16BE(260, 12);
  data.writeUInt16BE(522, 14);
  data.writeUInt16BE(266, 66);
  data.writeUInt16BE(266, 68);
  const [item] = (await importImageJRoi(new Blob([data]), source, newEditor())).polygons;
  assert.deepEqual(item.points, [{ x: 256, y: 254 }, { x: 522, y: 254 }, { x: 522, y: 260 }, { x: 256, y: 260 }]);
  assert.equal(item.pixels, 1596);
  const encoded = Buffer.from(encodeImageJRoi(item, source));
  assert.equal(encoded.length, 80);
  assert.deepEqual(encoded.subarray(8, 18), data.subarray(8, 18));
  assert.deepEqual(encoded.subarray(64), data.subarray(64, 80));
});

test('reject other types, ambiguous coordinates, invalid topology, stack positions and malformed metadata', async () => {
  const before = newEditor();
  const reject = async (bytes, source = image) =>
    assert.rejects(importImageJRoi(new Blob([bytes]), source, before));
  for (const bytes of [rectangle.subarray(0, 63), rectangle.subarray(0, 79), namedRoi().subarray(0, 143),
    namedRoi().subarray(0, 147), Buffer.concat([rectangle, rectangle])]) await reject(bytes);
  for (const [offset, value] of [
    [0, 0], [4, 0], [6, 0x0100], [6, 0x0700], [6, 0x0a00], [8, 0xffff],
    [12, 8], [14, 15], [16, 2], [16, 257], [16, 65535], [36, 1], [48, 1],
    [50, 1], [50, 128], [50, 256], [58, 1], [62, 66], [62, 0xffff], [64, 11],
    [66, 0], [70, 10], [80 + 6, 1], [80 + 10, 1], [80 + 14, 1],
    [80 + 18, 60], [80 + 22, 3], [80 + 34, 1], [80 + 46, 1], [80 + 50, 1],
  ]) {
    const bytes = namedRoi();
    bytes.writeUInt16BE(value, offset);
    await reject(bytes);
  }
  const crossing = Buffer.from(rectangle);
  crossing.writeUInt16BE(6, 74);
  crossing.writeUInt16BE(0, 76);
  await reject(crossing);
  await reject(rectangle, { width: 13, height: 9 });
  await reject(rectangle, { width: 14, height: 8 });
  assert.deepEqual(before, newEditor());
});

test('bound reads, drafts, IDs and session capacity even for polygon-only sessions', async () => {
  const unreadable = { size: 65537, arrayBuffer: () => assert.fail('oversized read') };
  await assert.rejects(importImageJRoi(unreadable, image, newEditor()), /limit/i);
  const file = new Blob([rectangle]);
  for (const override of [{ draft: [] }, { nextId: Number.MAX_SAFE_INTEGER }]) {
    await assert.rejects(importImageJRoi(file, image, { ...newEditor(), ...override }));
  }
  const polygons = Array.from({ length: 128 }, (_, i) => ({ id: i + 1, points, pixels: 60, excluded: false }));
  const full = { ...newEditor(), polygons, nextId: 129 };
  await assert.rejects(importImageJRoi(file, image, full), /limit/i);
  polygons[0] = { id: 1, pixels: 0, excluded: true,
    mask: { width: 14, height: 9, pixels: new Uint8Array(126), pixelCount: 0 } };
  await assert.rejects(importImageJRoi(file, image, full), /limit/i);
});

test('export never rounds, wraps, crops, converts a mask or exports an invalid polygon', () => {
  for (const item of [{ mask: {} }, { points: [] }, { points: Array(257).fill(points[0]) },
    { points: [points[0], points[2], points[1], points[3]] },
    ...[-1, 4.25, NaN, 15].map(x => ({ points: [{ x, y: 3 }, ...points.slice(1)] }))]) {
    assert.throws(() => encodeImageJRoi(item, image));
  }
  assert.throws(() => encodeImageJRoi({ points: points.map(p => ({ ...p, x: p.x + 32764 })) },
    { width: 40000, height: 9 }));
});

test('a triangle counts pixel centers on the diagonal and retains an excluded mask through v2', async () => {
  // Clockwise triangle with legs of length 4. Continuous area 8, pixel count 4+3+2+1.
  const bytes = Buffer.from('496f757400e3000000000000000400040003' + '00'.repeat(46)
    + '000000040000000000000004', 'hex');
  const mask = { width: 14, height: 9, pixels: new Uint8Array(126), pixelCount: 1 };
  mask.pixels[0] = 1;
  const existing = { id: 3, mask, excluded: true, pixels: 1 };
  const before = { ...newEditor(), polygons: [existing], selected: 3, nextId: 5, calibration: '2.00' };
  const edited = await importImageJRoi(new Blob([bytes]), image, before);
  assert.equal(edited.polygons[0], existing);
  assert.equal(edited.calibration, '2.00');
  assert.equal(edited.polygons[1].pixels, 10);
  assert.equal(stepHistory(edited, false).selected, 3);
  const json = await encodeSession(image, edited);
  assert.equal(JSON.parse(json).version, 2);
  const restored = await loadSession(new Blob([json]), image);
  assert.deepEqual(restored.polygons, edited.polygons);
  assert.equal(restored.selected, 5);
  assert.equal(restored.nextId, 6);
  assert.equal(await encodeSession(image, restored), json);
});

test('accept 256 vertices, enforce combined vertex and scan-work limits before measuring', async () => {
  const source = { width: 4000, height: 4000 };
  const line = Array.from({ length: 253 }, (_, x) => ({ x, y: 0 }));
  const shape = height => [...line, { x: 4000, y: 0 }, { x: 4000, y: height }, { x: 0, y: height }];
  const thin = { id: 1, points: shape(1), pixels: 4000, excluded: false };
  const file = new Blob([encodeImageJRoi(thin, source)]);
  const edited = await importImageJRoi(file, source, newEditor());
  assert.deepEqual(edited.polygons, [thin]);
  const full = { ...newEditor(), nextId: 17,
    polygons: Array.from({ length: 16 }, (_, i) => ({ ...thin, id: i + 1 })) };
  await assert.rejects(importImageJRoi(file, source, full), /sessionLimit/);
  const expensive = new Blob([encodeImageJRoi({ ...thin, points: shape(1000) }, source)]);
  const first = await importImageJRoi(expensive, source, newEditor());
  await assert.rejects(importImageJRoi(expensive, source, first), /sessionLimit/);
  assert.equal(first.polygons.length, 1);
});

test('accept a plain second header or contiguous name and properties, reject unclaimed bytes', async () => {
  const plain = Buffer.concat([rectangle, Buffer.alloc(64)]);
  plain.writeUInt32BE(80, 60);
  const properties = Buffer.concat([namedRoi(), Buffer.from('0061003d0062', 'hex')]);
  properties.writeUInt32BE(148, 80 + 40);
  properties.writeUInt32BE(3, 80 + 44);
  for (const data of [plain, properties]) {
    const result = await importImageJRoi(new Blob([data]), image, newEditor());
    assert.deepEqual(result.polygons[0].points, points);
    await assert.rejects(importImageJRoi(new Blob([data, 'junk']), image, newEditor()));
  }
});
