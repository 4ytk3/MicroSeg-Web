import { boundedParticleSample, scanParticle } from './particleShape.ts';
import type { Annotation } from './polygon.ts';

function squaresBefore(end: bigint) {
  return end * (end - 1n) * (2n * end - 1n) / 6n;
}

function axisVector(item: Annotation, width: number, height: number) {
  // Subtracting the common half-pixel offset leaves central moments unchanged.
  let count = 0, x = 0, y = 0, xy = 0, difference = 0;
  let longSquares = 0n;
  const valid = scanParticle(item, width, height, (line, start, end, transposed) => {
    const n = end - start;
    const along = n * (start + end - 1) / 2;
    const across = n * line;
    count += n;
    x += transposed ? across : along;
    y += transposed ? along : across;
    xy += along * line;

    // Accumulate x² − y² exactly. Masks have sides ≤16384. For polygons the
    // scanline count is at most the other image dimension, so Σline² ≤ area².
    const sign = transposed ? -1 : 1;
    difference -= sign * across * line;
    if (end <= 16_384) {
      // Sum (start + i)² for 0 ≤ i < n without visiting individual cells.
      difference += sign * (n * start * (end - 1) + n * (n - 1) * (2 * n - 1) / 6);
    } else {
      const squares = squaresBefore(BigInt(end)) - squaresBefore(BigInt(start));
      longSquares += transposed ? -squares : squares;
    }
  });
  if (!valid || count !== item.pixels) return null;

  // Center before conversion to floating point, even for a tiny shape far from the origin.
  const a = BigInt(count) * (BigInt(difference) + longSquares) - BigInt(x) ** 2n + BigInt(y) ** 2n;
  const b = 2n * (BigInt(count) * BigInt(xy) - BigInt(x) * BigInt(y));
  return { a: Number(a), b: Number(b) };
}

function degrees(a: number, b: number) {
  const angle = Math.atan2(b, a) * 90 / Math.PI;
  return angle < 0 ? (angle + 180) % 180 : angle;
}

/** Equal-weight axial statistics of visible, committed source particles. */
export function measureParticleOrientation(annotations: readonly Annotation[], selectedId: number | null,
  width: number, height: number) {
  const sample = boundedParticleSample(annotations, width, height);
  if (sample === null || sample === 'limit') return sample;
  if (!sample.size) return null;

  let selected: number | null = null;
  let defined = 0, cosine = 0, sine = 0;
  for (const item of sample.values()) {
    const vector = axisVector(item, width, height);
    if (!vector) return null;
    const { a, b } = vector;
    const magnitude = Math.hypot(a, b);
    if (!magnitude) continue;
    if (item.id === selectedId) selected = degrees(a, b);
    // The normalized moment difference and cross term are cos(2θ), sin(2θ).
    cosine += a / magnitude;
    sine += b / magnitude;
    defined++;
  }

  const counts = { n: sample.size, defined, selected };
  if (!defined) return { ...counts, mean: null, length: null };
  const length = defined === 1 ? 1 : Math.min(1, Math.hypot(cosine, sine) / defined);
  // Residual roundoff after cancellation has no meaningful direction.
  if (length <= 1e-12) return { ...counts, mean: null, length: 0 };
  return { ...counts, mean: degrees(cosine, sine), length };
}
