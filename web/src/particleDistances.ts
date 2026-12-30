import { calibratedLength, scanParticle } from './particleShape.ts';
import type { Annotation } from './polygon.ts';
import { MAX_PIXELS } from './preview.ts';

export type ParticleDistance = { id: number; px: number; nm: number | null };

function centroid(item: Annotation, width: number, height: number) {
  if (item.excluded !== false || !Number.isSafeInteger(item.id) || item.id < 1
    || !Number.isSafeInteger(item.pixels) || item.pixels < 1) return null;
  let count = 0, x = 0, y = 0;
  const valid = scanParticle(item, width, height, (line, start, end, transposed) => {
    const n = end - start;
    // Sum doubled cell centers as safe integers within the source pixel limit.
    const along = n * (start + end);
    const across = n * (2 * line + 1);
    x += transposed ? across : along;
    y += transposed ? along : across;
    count += n;
  });
  return valid && count ? { x: BigInt(x), y: BigInt(y), divisor: BigInt(2 * count), count } : null;
}

type Centroid = NonNullable<ReturnType<typeof centroid>>;

function separation(a: Centroid, b: Centroid) {
  const dx = a.x * b.divisor - b.x * a.divisor;
  const dy = a.y * b.divisor - b.y * a.divisor;
  return { squared: dx * dx + dy * dy, divisor: a.divisor * b.divisor };
}

/** Scan visible, committed annotations once from the selected particle. */
export function measureParticleDistances(annotations: readonly Annotation[], selected: number | null, chosen: number | null,
  width: number, height: number, scale: number | null = null) {
  const result: { chosen: ParticleDistance | null; nearest: ParticleDistance | null } = { chosen: null, nearest: null };
  const source = annotations.find(item => item?.id === selected);
  if (!source) return result;
  const origin = centroid(source, width, height);
  if (!origin) return result;

  let bestSquared = 0n, bestDivisor = 1n;
  for (const item of annotations) {
    if (!item || item.id === selected) continue;
    const center = centroid(item, width, height);
    if (!center) continue;
    // Compare squared rational distances before rounding fractional centroids.
    const { squared, divisor } = separation(center, origin);
    const order = squared * bestDivisor ** 2n - bestSquared * divisor ** 2n;
    const nearer = !result.nearest || order < 0n || (order === 0n && item.id < result.nearest.id);
    if (!nearer && item.id !== chosen) continue;
    const px = Math.sqrt(Number(squared)) / Number(divisor);
    const distance = { id: item.id, px, nm: calibratedLength(px, scale) };
    if (item.id === chosen) result.chosen = distance;
    if (nearer) {
      result.nearest = distance;
      bestSquared = squared;
      bestDivisor = divisor;
    }
  }
  return result;
}

/** Uncorrected Clark–Evans R for visible committed annotations in the full source image. */
export function measureParticleAggregation(annotations: readonly Annotation[], width: number, height: number) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return null;
  const area = width * height;
  if (area > MAX_PIXELS || !Array.isArray(annotations)) return null;

  // Bound synchronous work even for manually drawn polygons outside the session limits.
  const sample = new Map<number, Annotation>();
  let maskPixels = 0, vertices = 0;
  for (const item of annotations) {
    if (!item || typeof item !== 'object') return null;
    if (item.excluded === true || item.pixels === 0) continue;
    if (sample.has(item.id)) return null;
    sample.set(item.id, item);
    if (sample.size > 128) return 'limit';
    if ('mask' in item) {
      maskPixels += area;
      // A 24 MiB session holds at most six packed mask pixels per base64 byte.
      if (maskPixels > 6 * 24 * 1024 ** 2) return 'limit';
    } else {
      if (!Array.isArray(item.points)) return null;
      vertices += item.points.length;
      if (item.points.length > 256 || vertices > 4096) return 'limit';
    }
  }
  const n = sample.size;
  if (n < 2) return null;
  const centers: Centroid[] = [];
  for (const item of sample.values()) {
    const center = centroid(item, width, height);
    if (!center || center.count !== item.pixels) return null;
    centers.push(center);
  }

  // Each unordered pair updates both minima. Distinct IDs may have zero separation.
  const nearest = new Float64Array(n).fill(Infinity);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < i; j++) {
      const { squared, divisor } = separation(centers[i], centers[j]);
      const px = Math.sqrt(Number(squared)) / Number(divisor);
      nearest[i] = Math.min(nearest[i], px);
      nearest[j] = Math.min(nearest[j], px);
    }
  }
  const observedPx = nearest.reduce((sum, px) => sum + px, 0) / n;
  const expectedPx = 0.5 * Math.sqrt(area / n);
  return { n, observedPx, expectedPx, r: observedPx / expectedPx };
}
