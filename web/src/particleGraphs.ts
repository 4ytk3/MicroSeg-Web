import type { ParticleSizeDistribution } from './particleStatistics.ts';

const width = 720, height = 580;
const ink = '#162d40', grid = '#cbd6dd', bar = '#167785', curve = '#ad421d';
type Point = [number, number];

// The stream uses only ASCII labels and operators, so string indices are byte offsets.
function pdfDocument(stream: string) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Contents 4 0 R
/Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> >>`,
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>',
  ];
  let file = '%PDF-1.4\n';
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  objects.forEach((object, index) => {
    xref += `${String(file.length).padStart(10, '0')} 00000 n \n`;
    file += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  return file + xref + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${file.length}\n%%EOF\n`;
}

// PDF numbers cannot use exponent notation.
function coord(n: number) {
  return Math.abs(n) < 0.001 && n !== 0 ? n.toFixed(12) : String(+n.toFixed(9));
}

function rgb(hex: string) {
  return [1, 3, 5].map(i => coord(parseInt(hex.slice(i, i + 2), 16) / 255)).join(' ');
}

// Keep close diameters distinct, without rounding a large finite value to Infinity.
export function diameterLabels(values: number[], digits: number) {
  const format = (value: number) => value >= 1e6 || value < 1e-3 ? value.toExponential() : String(value);
  const count = new Set(values).size;
  for (; digits < 17; digits++) {
    const rounded = values.map(value => Number(value.toPrecision(digits)));
    if (rounded.every(Number.isFinite) && new Set(rounded).size === count) return rounded.map(format);
  }
  return values.map(format);
}

export function share(fraction: number) {
  if (fraction === 0) return '0%';
  const percent = fraction * 100;
  if (percent > 99.99 && percent < 100) return '>99.99%';
  const rounded = Number(percent.toPrecision(4));
  return `${rounded < 0.01 ? rounded.toExponential() : rounded}%`;
}

export function particleGraph(distribution: ParticleSizeDistribution, format: 'svg' | 'pdf'): Blob {
  const { count, histogram, cumulative, percentiles } = distribution;
  const { d10, d50, d90 } = percentiles;
  if (!Number.isSafeInteger(count) || count < 1 || d10 === null || d50 === null || d90 === null) {
    throw new RangeError('Empty distribution');
  }
  const svg = format === 'svg';
  const commands: string[] = [];

  // Both formats draw in the same top-left coordinate system. Only PDF flips y.
  function rect(x: number, y: number, w: number, h: number, fill: string) {
    commands.push(svg
      ? `<rect x="${coord(x)}" y="${coord(y)}" width="${coord(w)}" height="${coord(h)}" fill="${fill}"/>`
      : `${rgb(fill)} rg ${coord(x)} ${coord(height - y - h)} ${coord(w)} ${coord(h)} re f`);
  }

  function line(points: Point[], color: string, weight: number) {
    const path = points.map(([x, y], i) => svg
      ? `${i ? 'L' : 'M'}${coord(x)} ${coord(y)}`
      : `${coord(x)} ${coord(height - y)} ${i ? 'l' : 'm'}`).join(' ');
    commands.push(svg
      ? `<path d="${path}" fill="none" stroke="${color}" stroke-width="${weight}"/>`
      : `${rgb(color)} RG ${weight} w ${path} S`);
  }

  function label(x: number, y: number, text: string, size = 12, bold = false, anchor = 'start') {
    if (svg) {
      commands.push(`<text x="${coord(x)}" y="${y}" text-anchor="${anchor}" font-size="${size}" font-weight="${bold ? 700 : 400}">${text}</text>`);
    } else {
      const literal = text.replace(/[()\\]/g, '\\$&');
      commands.push(`${rgb(ink)} rg BT /${bold ? 'F2' : 'F1'} ${size} Tf ${coord(x)} ${height - y} Td (${literal}) Tj ET`);
    }
  }

  // SVG can use the reader's font metrics. For PDF use Helvetica advances in em.
  function numberLabel(x: number, y: number, text: string, align = 0.5) {
    if (svg) return label(x, y, text, 12, false, align === 1 ? 'end' : 'middle');
    let em = 0;
    for (const c of text) em += c === '.' ? 0.278 : c === '-' ? 0.333 : c === '%' ? 0.889
      : c === '+' || c === '>' ? 0.584 : 0.556;
    label(x - align * 12 * em, y, text);
  }

  const unit = distribution.unit === 'nm' ? 'nm' : 'px';
  const area = distribution.weighting === 'area';
  const min = histogram[0].min, max = histogram.at(-1)!.max;
  const left = 96, right = width - left, span = right - left, plotHeight = 140;
  const x = (diameter: number) => min === max ? width / 2 : left + (diameter - min) / (max - min) * span;
  const histBase = 290, curveBase = 500;
  const title = 'Particle size distribution';

  rect(0, 0, width, height, '#ffffff');
  label(36, 39, title, 22, true);
  label(385, 38, area ? 'Weighted by area' : 'Weighted by count', 15);
  label(582, 38, `n = ${count}`, 15, true);
  const quantiles = diameterLabels([d10, d50, d90], 6);
  const size = quantiles.some(value => value.length > 16) ? 10 : 13;
  quantiles.forEach((value, i) => {
    label(36 + 224 * i, 74, `D${[10, 50, 90][i]} ${value} ${unit}`, size, true);
  });
  line([[36, 94], [684, 94]], ink, 1);

  function axes(base: number, heading: string, shareLabel: string, top: number) {
    label(36, base - 168, heading, 16, true);
    label(286, base - 168, `${shareLabel} of ${area ? 'area' : 'particles'} (%)`, 13);
    for (let i = 0; i <= 4; i++) {
      const y = base - i * plotHeight / 4;
      numberLabel(left - 28, y + 4, `${i * top / 4}%`, 1);
      line([[left - 16, y], [right + 16, y]], i ? grid : ink, i ? 0.7 : 1);
    }
    line([[left - 16, base - plotHeight], [left - 16, base]], ink, 1);
  }

  const peak = Math.max(...histogram.map(bin => bin.fraction));
  const top = Math.ceil(peak * 5) * 20;
  axes(histBase, 'Histogram', 'Share', top);
  histogram.forEach(bin => {
    const { fraction } = bin;
    if (!fraction) return;
    const start = x(bin.min), end = x(bin.max);
    const center = (start + end) / 2;
    // A closed point bin at the maximum gets a narrow mark at that diameter.
    const w = min === max ? 84 : start === end ? 2 : (end - start) * 0.96;
    const h = fraction * 100 / top * plotHeight;
    rect(center - w / 2, histBase - h, w, h, bar);
    if (w >= 72) numberLabel(center, histBase + 19, share(fraction));
  });

  axes(curveBase, 'Cumulative distribution', 'Cumulative share', 100);
  const steps: Point[] = [[left - 16, curveBase]];
  let y = curveBase;
  for (const { diameter, fraction } of cumulative) {
    steps.push([x(diameter), y]);
    y = curveBase - fraction * plotHeight;
    steps.push([x(diameter), y]);
  }
  steps.push([right + 16, y]);
  line(steps, curve, 2.5);

  // Thin crowded ticks, always retaining both endpoints or the single observed value.
  const edges = [...new Set([...histogram.map(bin => bin.min), max])];
  const ticks = diameterLabels(edges, 4);
  const spacing = Math.max(...ticks.map(tick => tick.length)) * 8 + 10;
  let previous = -Infinity;
  edges.forEach((edge, i) => {
    const position = x(edge);
    if (i && i < edges.length - 1 && (position - previous < spacing || right - position < spacing)) return;
    previous = position;
    for (const base of [histBase, curveBase]) line([[position, base], [position, base + 5]], ink, 1);
    numberLabel(position, curveBase + 23, ticks[i]);
  });
  label(235, 556, `Equivalent circle diameter (ECD) [${unit}]`, 14, true);

  const stream = commands.join('\n');
  if (!svg) return new Blob([pdfDocument(stream)], { type: 'application/pdf' });
  return new Blob([`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="Helvetica, Arial, sans-serif" fill="${ink}" role="img">
<title>${title}</title>
${stream}</svg>\n`], { type: 'image/svg+xml' });
}
