import assert from 'node:assert/strict';
import test from 'node:test';
import { particleGraph } from '../src/particleGraphs.ts';
import { particleReport } from '../src/particleReport.ts';
import { visibleDistribution } from '../src/particleSamples.ts';
import { parseCalibration } from '../src/polygon.ts';

function fixture(calibration = '+02.0000', weighting = 'count', areas = [1, 4, 9]) {
  const polygons = [...areas, 16, 25, 0].map((pixels, i) => ({
    id: 987654321 + i, pixels, excluded: i === areas.length, name: 'PRIVATE',
  }));
  const hidden = new Set([polygons.at(-3).id, polygons.at(-2).id, 999999999]);
  const distribution = visibleDistribution({ polygons, hidden, calibration }, weighting);
  const conditions = { annotations: polygons, hidden, width: 64, height: 48, scale: parseCalibration(calibration), lang: 'en' };
  return { distribution, conditions };
}

test('report uses the current distribution, disjoint exclusions and the exported SVG', async () => {
  for (const weighting of ['count', 'area']) {
    const { distribution, conditions } = fixture(undefined, weighting);
    const file = particleReport(distribution, conditions);
    assert.equal(file.type, 'text/html;charset=utf-8');
    const html = await file.text();
    assert.equal(await particleReport(distribution, conditions).text(), html);
    assert.ok(html.includes(await particleGraph(distribution, 'svg').text()));
    const body = html.replace(/<svg[\s\S]*?<\/svg>/, '');
    for (const label of ['64 × 48 px', '2 nm/px', 'Total 6', 'Excluded 1', 'Hidden 1', 'Empty 1',
      'n = 3', 'D10', 'D50', 'D90', weighting === 'count' ? '4.51352 nm' : '6.77028 nm',
      '2√(A/π)', 'Histogram', 'Limitations']) assert.ok(body.includes(label), label);
    const rows = [...body.matchAll(/<tr><td>([^<]+)<\/td><td>(\d+)<\/td><td>([^<]+)<\/td><\/tr>/g)];
    assert.deepEqual(rows.map(row => Number(row[2])), [1, 0, 0, 1, 0, 1]);
    assert.deepEqual(rows.map(row => row[3]), weighting === 'count'
      ? ['33.33%', '0%', '0%', '33.33%', '0%', '33.33%']
      : ['7.143%', '0%', '0%', '28.57%', '0%', '64.29%']);
    assert.ok(rows[0][1].endsWith(')') && rows[5][1].endsWith(']'));
  }
});

test('static self-contained JA/EN document admits no source strings or identifiers', async () => {
  const { distribution, conditions } = fixture();
  const html = await particleReport(distribution, { ...conditions, lang: 'ja' }).text();
  assert.match(html, /^<!doctype html>\s*<html lang="ja">/);
  assert.match(html, /解析条件/);
  assert.match(html, /個数/);
  assert.match(html, /注意点/);
  assert.match(html, /<figcaption>[^<]*累積/);
  assert.match(html, /@media print/);
  assert.match(html, /Content-Security-Policy[^>]*default-src 'none'[^>]*base-uri 'none'[^>]*form-action 'none'/);
  assert.doesNotMatch(html, /<script|<img|<image|<link|<iframe|<object|<base|\b(?:id|src|href|on\w+)=|url\(|@import|PRIVATE|98765432|02\.0000|sha256/i);
  const tampered = { ...conditions, lang: '"><script>PRIVATE</script>' };
  assert.equal(await particleReport(distribution, tampered).text(), await particleReport(distribution, conditions).text());
  const { distribution: canonical, conditions: clean } = fixture('2');
  assert.equal(await particleReport(canonical, { ...clean, lang: 'ja' }).text(), html);
  assert.throws(() => particleReport(distribution, { ...conditions, width: '<img>' }), RangeError);
});

test('calibration status is distinct from the actual axis, including extreme scales', async () => {
  for (const [input, phrase, unit] of [
    ['', 'Uncalibrated', 'px'], ['PRIVATE<script>', 'Invalid calibration', 'px'],
    ['1e308', '1e+308 nm/px', 'px'], ['5e-324', '5e-324 nm/px', 'px'],
    ['1e-310', '1e-310 nm/px', 'nm'],
  ]) {
    const { distribution, conditions } = fixture(input, 'area', [1, 10, 24]);
    const html = await particleReport(distribution, conditions).text();
    assert.ok(html.includes(phrase), input);
    assert.ok(html.includes('ECD (' + unit + ')'), input);
    assert.equal(html.includes('Conversion unavailable'), unit === 'px' && conditions.scale > 0);
    assert.doesNotMatch(html, /NaN|Infinity|undefined|PRIVATE|<script/);
  }
});

test('no empty report, single diameter and near-limit values keep finite distinct bounds', async () => {
  const empty = fixture('', 'area', [0]);
  assert.throws(() => particleReport(empty.distribution, empty.conditions), RangeError);
  const nearLimit = Number.MAX_VALUE / (2 * Math.sqrt(16000000 / Math.PI)) * (1 - Number.EPSILON);
  for (const [scale, areas] of [['5e-324', [4, 4]], [String(nearLimit), [15999999, 16000000]],
    ['', [Number.MAX_SAFE_INTEGER - 13, Number.MAX_SAFE_INTEGER]], ['', [1, Number.MAX_SAFE_INTEGER]]]) {
    const { distribution, conditions } = fixture(scale, 'area', areas);
    const html = await particleReport(distribution, conditions).text();
    assert.doesNotMatch(html, /NaN|Infinity|undefined/);
    const edges = [...html.matchAll(/<td>\[([\d.e+-]+), ([\d.e+-]+)[)\]]<\/td>/g)];
    assert.equal(edges.length, distribution.histogram.length);
    edges.forEach(([, left, right], index) => {
      const { min, max } = distribution.histogram[index];
      assert.ok(+left > 0 && Number.isFinite(+right));
      assert.equal(+left < +right, min < max);
    });
    if (areas[0] === 1) {
      assert.match(html, /e-\d+%/);
      assert.match(html, /&gt;99\.99%/);
    }
  }
});
