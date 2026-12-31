import type { Annotation } from './polygon.ts';

type CachedArea = Readonly<Pick<Annotation, 'id' | 'pixels' | 'excluded'>>;
type Weighting = 'count' | 'area';
type Options = { scale?: number | null; weighting?: Weighting; binCount?: number };
type Particle = { id: number; pixels: number; diameter: number };
export type DiameterRange = { min: number; max: number; includeMax?: boolean };
type HistogramBin = Required<DiameterRange> & { count: number; fraction: number; ids: number[] };

export type ParticleSizeDistribution = {
  unit: 'px' | 'nm';
  weighting: Weighting;
  count: number;
  particles: Particle[];
  percentiles: { d10: number | null; d50: number | null; d90: number | null };
  cumulative: { diameter: number; fraction: number }[];
  histogram: HistogramBin[];
};

function containsDiameter({ min, max, includeMax }: Required<DiameterRange>, diameter: number): boolean {
  return diameter >= min && (diameter < max || (includeMax && diameter === max));
}

type BinCut = { firstRight: number; diameter: number };

function histogramCuts(particles: Particle[], binCount: number): BinCut[] {
  const first = particles[0], last = particles[particles.length - 1];
  if (first.pixels === last.pixels) return [];

  const min = BigInt(first.pixels), max = BigInt(last.pixels);
  const count = BigInt(binCount);
  const countSquared = count * count;
  const cuts: BinCut[] = [];
  let firstRight = 1;
  for (let i = 1; i < binCount; i++) {
    const right = BigInt(i), left = count - right;
    // Compare count * sqrt(area) with left * sqrt(min) + right * sqrt(max).
    // Square, isolate the mixed term, and square again only for a nonnegative gap.
    const base = left * left * min + right * right * max;
    const mixedSquared = 4n * left * left * right * right * min * max;
    for (;;) {
      const particle = particles[firstRight];
      const gap = countSquared * BigInt(particle.pixels) - base;
      const comparison = gap < 0n ? -1n : gap * gap - mixedSquared;
      if (comparison >= 0n) {
        const diameter = comparison === 0n ? particle.diameter
          : first.diameter + (last.diameter - first.diameter) * (i / binCount);
        cuts.push({ firstRight, diameter });
        break;
      }
      firstRight++;
    }
  }
  return cuts;
}

function displayCuts(cuts: BinCut[], diameters: number[], scale: number, compact: boolean): BinCut[] | null {
  const view = new DataView(new ArrayBuffer(8));
  // For positive doubles, consecutive bit patterns are consecutive representable values.
  function bits(value: number): bigint {
    view.setFloat64(0, value);
    return view.getBigUint64(0);
  }
  const bounds: { cut: BinCut; lower: bigint; upper: bigint }[] = [];
  // A cut at the sample maximum leaves a closed final bin containing just that diameter.
  let ceiling = bits(diameters[diameters.length - 1]);
  // Reserve space for later cuts, including multiple cuts between the same two observations.
  for (let i = cuts.length - 1; i >= 0; i--) {
    const cut = cuts[i];
    const lower = bits(diameters[cut.firstRight - 1]) + 1n;
    const right = bits(diameters[cut.firstRight]);
    const upper = right < ceiling ? right : ceiling;
    if (lower > upper) {
      if (!compact) return null;
      continue;
    }
    bounds.push({ cut, lower, upper });
    ceiling = upper - 1n;
  }

  let previous = bits(diameters[0]);
  return bounds.reverse().map(({ cut, lower, upper }) => {
    const target = bits(cut.diameter * scale);
    const floor = lower > previous ? lower : previous + 1n;
    previous = target < floor ? floor : target > upper ? upper : target;
    view.setBigUint64(0, previous);
    return { firstRight: cut.firstRight, diameter: view.getFloat64(0) };
  });
}

// Subnormal rounding can move a step or a cut even when all observations remain distinct.
function preservesAxis(px: number[], nm: number[], cuts: BinCut[], calibrated: BinCut[]) {
  const pxSpan = px.at(-1)! - px[0];
  if (nm[0] >= 2 ** -1022 || pxSpan === 0) return true;
  const nmSpan = nm.at(-1)! - nm[0];
  const aligned = (raw: number, scaled: number) =>
    Math.abs((raw - px[0]) / pxSpan - (scaled - nm[0]) / nmSpan) <= 1e-8;
  return nm.every((value, i) => aligned(px[i], value))
    && calibrated.every((cut, i) => aligned(cuts[i].diameter, cut.diameter));
}

export function particleSizeDistribution(annotations: readonly CachedArea[],
  { scale = null, weighting = 'count', binCount = 10 }: Options = {}): ParticleSizeDistribution {
  if (weighting !== 'count' && weighting !== 'area') throw new TypeError('Invalid particle weighting');
  if (!Number.isInteger(binCount) || binCount < 1 || binCount > 1000) {
    throw new RangeError('Histogram bin count must be an integer from 1 to 1000');
  }

  const ids = new Set<number>();
  const particles: Particle[] = [];
  let totalWeight = 0n;
  for (const annotation of annotations) {
    if (!annotation) throw new TypeError('Invalid cached particle area');
    const { id, pixels, excluded } = annotation;
    if (!Number.isSafeInteger(id) || id < 1 || ids.has(id) || !Number.isSafeInteger(pixels) || pixels < 0
      || typeof excluded !== 'boolean') throw new TypeError('Invalid cached particle area');
    ids.add(id);
    if (excluded || pixels === 0) continue;

    const diameter = 2 * Math.sqrt(pixels / Math.PI);
    particles.push({ id, pixels, diameter });
    totalWeight += weighting === 'count' ? 1n : BigInt(pixels);
  }

  const validScale = scale !== null && Number.isFinite(scale) && scale > 0;
  let unit: ParticleSizeDistribution['unit'] = validScale ? 'nm' : 'px';
  const count = particles.length;
  const percentiles: ParticleSizeDistribution['percentiles'] = { d10: null, d50: null, d90: null };
  const cumulative: ParticleSizeDistribution['cumulative'] = [];
  if (!count) return { unit, weighting, count, particles, percentiles, cumulative, histogram: [] };

  particles.sort((a, b) => a.pixels - b.pixels || a.id - b.id);
  const px = particles.map(particle => particle.diameter);
  // Establish the canonical bins in px. Only this pass may drop unrepresentable cuts.
  let cuts = displayCuts(histogramCuts(particles, binCount), px, 1, true)!;
  if (validScale) {
    const nm = px.map(diameter => diameter * scale);
    const separates = nm[0] > 0 && Number.isFinite(nm[count - 1])
      && nm.every((diameter, i) => i === 0 || px[i] === px[i - 1] || diameter > nm[i - 1]);
    const calibratedCuts = separates ? displayCuts(cuts, nm, scale, false) : null;
    if (calibratedCuts && preservesAxis(px, nm, cuts, calibratedCuts)) {
      cuts = calibratedCuts;
      for (const [i, particle] of particles.entries()) particle.diameter = nm[i];
    } else {
      unit = 'px';
    }
  }
  particles.sort((a, b) => a.diameter - b.diameter || a.id - b.id);
  const edges = [particles[0].diameter, ...cuts.map(cut => cut.diameter), particles[count - 1].diameter];
  const bins = edges.slice(1).map((max, i) => ({
    min: edges[i], max, includeMax: i === edges.length - 2, ids: [] as number[], weight: 0n,
  }));
  const quantiles = ['d10', 'd50', 'd90'] as const;
  // Round percentile thresholds up in integer weight space before rounding any fractions.
  const thresholds = [1n, 5n, 9n].map(tenths => (totalWeight * tenths + 9n) / 10n);
  const denominator = Number(totalWeight);
  let runningWeight = 0n;
  let quantile = 0;
  let binIndex = 0;
  for (const [i, { id, pixels, diameter }] of particles.entries()) {
    const weight = weighting === 'count' ? 1n : BigInt(pixels);
    runningWeight += weight;
    while (quantile < thresholds.length && runningWeight >= thresholds[quantile]) {
      percentiles[quantiles[quantile]] = diameter;
      quantile++;
    }
    if (diameter !== particles[i + 1]?.diameter) {
      cumulative.push({ diameter, fraction: Number(runningWeight) / denominator });
    }

    while (!containsDiameter(bins[binIndex], diameter)) binIndex++;
    bins[binIndex].ids.push(id);
    bins[binIndex].weight += weight;
  }
  const histogram = bins.map(({ weight, ...bin }) => ({
    ...bin, count: bin.ids.length, fraction: Number(weight) / denominator,
  }));
  return { unit, weighting, count, particles, percentiles, cumulative, histogram };
}

export function selectParticleIds(distribution: ParticleSizeDistribution,
  { min, max, includeMax = true }: DiameterRange): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max) || min < 0 || max < min) {
    throw new RangeError('Diameter range must have finite, ordered, nonnegative endpoints');
  }
  if (typeof includeMax !== 'boolean') throw new TypeError('Invalid diameter range boundary');
  const range = { min, max, includeMax };
  return distribution.particles.filter(particle => containsDiameter(range, particle.diameter)).map(({ id }) => id);
}
