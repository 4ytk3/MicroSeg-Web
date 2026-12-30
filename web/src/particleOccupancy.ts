import { boundedParticleSample, scanParticle } from './particleShape.ts';
import type { Annotation } from './polygon.ts';

function rasterizeUnion(annotations: readonly Annotation[], width: number, height: number, maxSide = Infinity) {
  const sample = boundedParticleSample(annotations, width, height);
  if (sample === null || sample === 'limit') return sample;
  if (width > maxSide || height > maxSide) return 'limit';
  const total = width * height;
  if (!sample.size) return { occupied: 0, grid: new Uint8Array(0) };

  let grid: Uint8Array;
  try {
    grid = new Uint8Array(total);
  } catch (error) {
    if (error instanceof RangeError) return 'limit';
    throw error;
  }

  for (const item of sample.values()) {
    let count = 0;
    const valid = scanParticle(item, width, height, (line, start, end, transposed) => {
      count += end - start;
      // Four corner differences per span, even for very long overlapping columns.
      const left = transposed ? line : start, right = transposed ? line + 1 : end;
      const top = transposed ? start : line, bottom = transposed ? end : line + 1;
      grid[top * width + left]++;
      if (right < width) grid[top * width + right]--;
      if (bottom < height) {
        grid[bottom * width + left]--;
        if (right < width) grid[bottom * width + right]++;
      }
    });
    if (!valid || count !== item.pixels) return null;
  }

  // Prefix sums modulo 256 recover exact coverage: at most 128 particles per cell.
  let occupied = 0;
  for (let row = 0; row < total; row += width) {
    let across = 0;
    for (let i = row; i < row + width; i++) {
      across += grid[i];
      grid[i] = across + (row ? grid[i - width] : 0);
      if (grid[i]) occupied++;
    }
  }
  return { occupied, grid };
}

/** Count the union of visible, committed particles on the full source grid. */
export function measureParticleOccupancy(annotations: readonly Annotation[], width: number, height: number) {
  const raster = rasterizeUnion(annotations, width, height);
  if (raster === null || raster === 'limit') return raster;
  return { occupied: raster.occupied, total: width * height };
}

function fitBoxCounts(scales: { size: number; count: number }[]) {
  const n = scales.length;
  if (n < 3 || scales[0].count === scales[n - 1].count) return null;

  // With size = 2^i, log2(1/size) = -i. Fit all scales with an intercept.
  const logs = scales.map(({ count }) => Math.log2(count));
  const mean = logs.reduce((sum, y) => sum + y, 0) / n;
  let xx = 0, xy = 0, yy = 0;
  for (let i = 0; i < n; i++) {
    const x = (n - 1) / 2 - i;
    const y = logs[i] - mean;
    xx += x * x;
    xy += x * y;
    yy += y * y;
  }
  return { dimension: xy / xx, rSquared: Math.min(1, xy * xy / (xx * yy)) };
}

/** Finite box counting on the occupied union, anchored at the source origin. */
export function measureParticleFractal(annotations: readonly Annotation[], width: number, height: number) {
  const raster = rasterizeUnion(annotations, width, height);
  if (raster === null || raster === 'limit') return raster;
  const { grid, occupied } = raster;
  if (!occupied) return { scales: [], fit: null };
  const scales = [{ size: 1, count: occupied }];
  const maxSize = Math.min(width, height);
  for (let size = 2; size <= maxSize; size *= 2) {
    // Compact 2×2 boxes in place. Each output replaces only already-read cells.
    let out = 0, count = 0;
    for (let y = 0; y < height; y += 2) {
      for (let x = 0; x < width; x += 2) {
        const i = y * width + x;
        const right = x + 1 < width;
        const hit = grid[i] || (right && grid[i + 1])
          || (y + 1 < height && (grid[i + width] || (right && grid[i + width + 1])));
        grid[out++] = hit ? 1 : 0;
        if (hit) count++;
      }
    }
    scales.push({ size, count });
    width = Math.ceil(width / 2);
    height = Math.ceil(height / 2);
  }
  return { scales, fit: fitBoxCounts(scales) };
}

export function formatOccupancyPercent(occupied: number, total: number, lang: string) {
  if (occupied > 0 && occupied * 10_000 < total) return '<0.01%';
  if (occupied < total && (total - occupied) * 10_000 < total) return '>99.99%';
  return new Intl.NumberFormat(lang, { style: 'percent', maximumFractionDigits: 2 }).format(occupied / total);
}

function projectionPeak(counts: Float64Array, occupied: number) {
  const n = counts.length;
  if (n < 4) return null;
  const mean = occupied / n;
  let sumSquares = 0;
  for (let i = 0; i < n; i++) {
    counts[i] -= mean;
    sumSquares += counts[i] ** 2;
  }
  if (!sumSquares) return null;

  // Reuse one turn of the actual-length DFT, with no padding or phase drift.
  const cos = new Float64Array(n), sin = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const angle = 2 * Math.PI * i / n;
    cos[i] = Math.cos(angle);
    sin[i] = Math.sin(angle);
  }
  // Parseval includes the one-cycle bin in total energy, but it cannot win.
  const total = n * sumSquares;
  let cycles = 0, strength = 0;
  for (let k = 2; 2 * k <= n; k++) {
    let re = 0, im = 0;
    for (let i = 0; i < n; i++) {
      const phase = i * k % n;
      re += counts[i] * cos[phase];
      im -= counts[i] * sin[phase];
    }
    // Only the even-length Nyquist bin has no distinct negative-frequency partner.
    const share = (2 * k === n ? 1 : 2) * (re * re + im * im) / total;
    // Reject roundoff and keep the longer period on numerical ties.
    if (share > strength + 1e-12) {
      cycles = k;
      strength = share;
    }
  }
  return cycles ? { px: n / cycles, strength: Math.min(1, strength) } : null;
}

/** Project the binary union once per source axis. Bound quadratic work before allocating the grid. */
export function measureParticlePeriodicity(annotations: readonly Annotation[], width: number, height: number) {
  const raster = rasterizeUnion(annotations, width, height, 4096);
  if (raster === null || raster === 'limit') return raster;
  const { grid, occupied } = raster;
  if (!occupied) return { occupied, x: null, y: null };
  const columns = new Float64Array(width), rows = new Float64Array(height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (grid[y * width + x]) {
        columns[x]++;
        rows[y]++;
      }
    }
  }
  return { occupied, x: projectionPeak(columns, occupied), y: projectionPeak(rows, occupied) };
}
