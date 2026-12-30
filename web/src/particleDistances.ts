import { calibratedLength, scanParticle } from './particleShape.ts';
import type { Annotation } from './polygon.ts';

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
  return valid && count ? { x: BigInt(x), y: BigInt(y), divisor: BigInt(2 * count) } : null;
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
    const dx = center.x * origin.divisor - origin.x * center.divisor;
    const dy = center.y * origin.divisor - origin.y * center.divisor;
    const squared = dx * dx + dy * dy;
    const divisor = center.divisor * origin.divisor;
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
