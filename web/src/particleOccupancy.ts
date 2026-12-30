import { boundedParticleSample, scanParticle } from './particleShape.ts';
import type { Annotation } from './polygon.ts';

/** Count the union of visible, committed particles on the full source grid. */
export function measureParticleOccupancy(annotations: readonly Annotation[], width: number, height: number) {
  const sample = boundedParticleSample(annotations, width, height);
  if (sample === null || sample === 'limit') return sample;
  const total = width * height;
  if (!sample.size) return { occupied: 0, total };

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
  return { occupied, total };
}

export function formatOccupancyPercent(occupied: number, total: number, lang: string) {
  if (occupied > 0 && occupied * 10_000 < total) return '<0.01%';
  if (occupied < total && (total - occupied) * 10_000 < total) return '>99.99%';
  return new Intl.NumberFormat(lang, { style: 'percent', maximumFractionDigits: 2 }).format(occupied / total);
}
