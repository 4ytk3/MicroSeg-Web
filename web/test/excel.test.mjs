import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { excelWorkbook } from '../src/excel.ts';

const row = (id, pixels, excluded = false) => ({ id, pixels, excluded });
const sample = {
  polygons: [row(3, 9), row(1, 1), row(2, 4), row(4, 100, true), row(5, 0), row(6, 25)],
  hidden: new Set([6]), calibration: '2',
};

// Read local records independently of the writer. The Python regression also reads the central directory.
function parts(bytes) {
  const data = Buffer.from(bytes);
  const files = {};
  let pos = 0;
  while (data.readUInt32LE(pos) === 0x04034b50) {
    assert.equal(data.readUInt16LE(pos + 8), 0);
    const size = data.readUInt32LE(pos + 18);
    assert.equal(data.readUInt32LE(pos + 22), size);
    const end = pos + 30 + data.readUInt16LE(pos + 26);
    const name = data.toString('utf8', pos + 30, end);
    const start = end + data.readUInt16LE(pos + 28);
    const body = data.subarray(start, start + size);
    assert.equal(data.readUInt32LE(pos + 14), crc32(body));
    files[name] = body.toString();
    pos = start + size;
  }
  assert.equal(data.readUInt32LE(pos), 0x02014b50);
  assert.equal(data.readUInt32LE(data.length - 22), 0x06054b50);
  assert.equal(Object.keys(files).length, 6);
  return [files['xl/worksheets/sheet1.xml'], files['xl/worksheets/sheet2.xml']];
}

function numeric(xml, ref) {
  const match = xml.match(new RegExp(`<c r="${ref}" t="n"><v>([^<]+)</v></c>`));
  assert.ok(match, ref);
  return Number(match[1]);
}

test('deterministic numeric measurements include hidden and empty rows, ECD uses only visible positive rows', () => {
  const bytes = excelWorkbook(sample);
  assert.deepEqual(bytes, excelWorkbook({ ...sample, name: '=PRIVATE()', calibration: '+2.000e0' }));
  const [measurements, summary] = parts(bytes);
  assert.deepEqual([2, 3, 4, 5, 6].map(i => numeric(measurements, 'B' + i)), [3, 1, 2, 5, 6]);
  assert.equal(numeric(measurements, 'E2'), 36);
  assert.equal(numeric(measurements, 'E5'), 0);
  for (const [i, sizes] of [[2, [1, 4, 9]], [3, [4, 9, 9]]]) {
    assert.equal(numeric(summary, 'B' + i), 3);
    for (const [j, area] of sizes.entries()) {
      assert.ok(Math.abs(numeric(summary, 'DEF'[j] + i) - 4 * Math.sqrt(area / Math.PI)) < 1e-12);
    }
    for (const col of 'IJK') assert.equal(numeric(summary, col + i), 1);
  }
});

test('unavailable values are blank, untrusted strings never become workbook content', () => {
  for (const calibration of ['', '=PRIVATE(1)', '0']) {
    const bytes = excelWorkbook({ ...sample, calibration, hidden: new Set([1, 2, 3, 6]) });
    const [measurements, summary] = parts(bytes);
    assert.doesNotMatch(measurements, /r="[EFG]2"/);
    assert.equal(numeric(summary, 'B2'), 0);
    assert.match(summary, />px</);
    assert.doesNotMatch(summary, /r="[DEFH][23]"/);
    assert.doesNotMatch(Buffer.from(bytes).toString(), /PRIVATE|NaN|Infinity|<f[ >]|TargetMode/);
  }
});

test('unavailable calibrated areas do not discard representable calibrated diameters', () => {
  for (const calibration of ['1e-200', '1e200']) {
    const [measurements, summary] = parts(excelWorkbook({ ...sample, calibration }));
    assert.doesNotMatch(measurements, /r="[EFG]2"/);
    assert.equal(numeric(measurements, 'E5'), 0);
    assert.equal(numeric(summary, 'H2'), Number(calibration));
    assert.ok(Math.abs(numeric(summary, 'E2') / Number(calibration) - 4 / Math.sqrt(Math.PI)) < 1e-13);
  }
});

test('Excel precision, numeric range and input limits are enforced before download', () => {
  const [sheet] = parts(excelWorkbook({ ...sample, polygons: [row(9007199254740990, 4)], calibration: '1.2345678901234567' }));
  assert.match(sheet, /r="B2" t="inlineStr"><is><t>9007199254740990</);
  assert.equal(numeric(sheet, 'G2'), 1.23456789012346);
  for (const calibration of ['1e308', '1e-309', '1e-155', String(2 ** -1022)]) {
    assert.throws(() => excelWorkbook({ ...sample, calibration }), RangeError);
  }
  const polygons = Array.from({ length: 128 }, (_, i) => row(i + 1, 16_000_000));
  assert.ok(excelWorkbook({ ...sample, polygons }).length <= 128 * 1024);
  for (const invalid of [[...polygons, row(129, 1)], [row(1, 16_000_001)], [row('=1', 1)], [row(1, NaN)]]) {
    assert.throws(() => excelWorkbook({ ...sample, polygons: invalid }));
  }
});
