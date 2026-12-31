import assert from 'node:assert/strict';
import test from 'node:test';
import { particleGraph } from '../src/particleGraphs.ts';
import { visibleDistribution } from '../src/particleSamples.ts';

function sample(areas, calibration = '', weighting = 'count', hidden = []) {
  const polygons = areas.map((pixels, i) => ({ id: i + 1, pixels, excluded: false }));
  return visibleDistribution({ polygons, calibration, hidden: new Set(hidden) }, weighting);
}

test('both vector downloads use the viewer sample and selected weight', async () => {
  for (const weighting of ['count', 'area']) {
    const distribution = sample([1, 4, 9, 0, 25], '2', weighting, [5]);
    const svg = particleGraph(distribution, 'svg');
    const pdf = particleGraph(distribution, 'pdf');
    assert.equal(svg.type, 'image/svg+xml');
    assert.equal(pdf.type, 'application/pdf');
    for (const text of [await svg.text(), await pdf.text()]) {
      for (const label of ['Histogram', 'Cumulative distribution', 'ECD', 'n = 3', 'Weighted by ' + weighting,
        'D10', 'D50', 'D90', weighting === 'count' ? '4.51352 nm' : '6.77028 nm', '100%']) {
        assert.ok(text.includes(label), label);
      }
      assert.doesNotMatch(text, /NaN|Infinity|undefined|PRIVATE|<script|<image|\/Image|\/JavaScript/i);
    }
  }
});

test('empty samples have no figure, untrusted calibration and names never enter files', async () => {
  for (const format of ['svg', 'pdf']) {
    assert.throws(() => particleGraph(sample([0]), format), RangeError);
    const px = sample([1, 4, 9]);
    const raw = await particleGraph(px, format).text();
    assert.match(raw, /D50 2\.25676 px/);
    for (const calibration of ['0', 'PRIVATE <script/>', '1e308']) {
      const invalid = sample([1, 4, 9], calibration);
      assert.equal(await particleGraph(invalid, format).text(), raw);
    }
  }
});

test('one diameter has one centered step and adjacent observations keep distinct labels', async () => {
  for (const scale of ['5e-324', '2', '1e307']) {
    const svg = await particleGraph(sample([4, 4], scale), 'svg').text();
    assert.match(svg, /M80 500 L360 500 L360 360 L640 360/);
    assert.match(svg, /n = 2/);
    assert.equal(svg.match(/<rect /g).length, 2);
    assert.doesNotMatch(svg, /NaN|Infinity/);
  }
  const nearLimit = Number.MAX_VALUE / (2 * Math.sqrt(16000000 / Math.PI)) * (1 - Number.EPSILON);
  for (const scale of ['1e-301', '1e-6', '1e19', '1e300', String(nearLimit)]) {
    const data = sample([15999999, 16000000], scale);
    const svg = await particleGraph(data, 'svg').text();
    const ticks = [...svg.matchAll(/<text x="([^"]+)" y="523"[^>]*text-anchor="middle"[^>]*>([^<]+)</g)];
    assert.ok(ticks.length >= 2);
    for (const [i, [, x, value]] of ticks.entries()) {
      assert.ok(Number.isFinite(+value) && +value > 0);
      // Reserve 8 points per glyph for wider SVG font substitutes.
      assert.ok(+x - value.length * 4 > 0 && +x + value.length * 4 < 720);
      if (i) {
        const [, previous, label] = ticks[i - 1];
        assert.ok(+value > +label && +x > +previous + (label.length + value.length) * 4);
      }
    }
    assert.equal(data.unit, 'nm');
    assert.notEqual(svg.match(/D10\s+(\S+)/)[1], svg.match(/D90\s+(\S+)/)[1]);
  }
});

test('PDF has real object offsets, vector operators and a byte-counted content stream', async () => {
  const pdf = await particleGraph(sample([1, 4, 9], '2', 'area'), 'pdf').text();
  assert.match(pdf, /^%PDF-1\.4\n/);
  assert.match(pdf, /^[\x20-\x7e\n]+$/);
  const xref = Number(pdf.match(/startxref\n(\d+)\n%%EOF\n$/)[1]);
  assert.ok(pdf.startsWith('xref\n0 7\n', xref));
  const entries = [...pdf.slice(xref).matchAll(/^(\d{10}) 00000 n /gm)];
  assert.equal(entries.length, 6);
  entries.forEach(([, offset], i) => assert.ok(pdf.startsWith(`${i + 1} 0 obj\n`, +offset)));
  const [, bytes, stream] = pdf.match(/\/Length (\d+) >>\nstream\n([\s\S]+?)\nendstream/);
  assert.equal(+bytes, Buffer.byteLength(stream));
  assert.match(stream, /80 80 m 96 80 l 96 90 l 360 90 l 360 130 l 624 130 l 624 220 l 640 220 l S/);
  assert.match(stream, /361\.76 290 84\.48 50 re f/);
  assert.match(stream, /\(Equivalent circle diameter \\\(ECD\\\) \[nm\]\) Tj/);
});

for (const weighting of ['count', 'area']) {
  for (const format of ['svg', 'pdf']) {
    test(`${format} and viewer retain the px axis when subnormal rounding distorts ${weighting} bins or steps`, async () => {
      const areas = [1, 10, 24];
      const px = sample(areas, '', weighting);
      assert.deepEqual(px.histogram.map(bin => bin.ids), [[1], [], [], [2], [], [3]]);
      const expected = await particleGraph(px, format).text();
      for (const scale of ['5e-324', '1e-323', '1.5e-323', '2e-323']) {
        const actual = sample(areas, scale, weighting);
        assert.ok(await particleGraph(actual, format).text() === expected, scale);
        assert.deepEqual(actual, px);
      }
      assert.equal(sample([10], '5e-324', weighting).unit, 'nm');
      assert.equal(sample(areas, '1e-310', weighting).unit, 'nm');
    });
  }
}

test('subnormal calibration must preserve both cuts and steps independently', () => {
  // Only the endpoints are observed, but the last cut collides with the maximum.
  assert.deepEqual(sample([1, 24], '5e-324'), sample([1, 24]));
  // Six equal intervals survive, but adding area 3 moves its step to 1/4 of the axis.
  assert.equal(sample([1, 19], '1.5e-323').unit, 'nm');
  assert.deepEqual(sample([1, 3, 19], '1.5e-323'), sample([1, 3, 19]));
});

test('a closed point bin on the original axis is drawn at the last tick and CDF step', async () => {
  const data = sample([Number.MAX_SAFE_INTEGER - 13, Number.MAX_SAFE_INTEGER]);
  const last = data.histogram.at(-1);
  assert.equal(last.min, last.max);
  assert.deepEqual(last.ids, [2]);
  const svg = await particleGraph(data, 'svg').text();
  const pdf = await particleGraph(data, 'pdf').text();
  assert.match(svg, /<rect x="623" [^>]*width="2"/);
  assert.match(svg, /L624 360 L640 360/);
  assert.match(svg, /M624 500 L624 505/);
  assert.match(pdf, /623 290 2 [\d.]+ re f/);
  assert.match(pdf, /624 220 l 640 220 l S/);
  assert.match(pdf, /624 80 m 624 75 l S/);
});
