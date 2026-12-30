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

function histogramBins(min: number, max: number, binCount: number) {
  const edges = [min];
  for (let i = 1; i < binCount; i++) {
    const edge = min + (max - min) * (i / binCount);
    if (edge > edges[edges.length - 1] && edge < max) edges.push(edge);
  }
  edges.push(max);
  return edges.slice(1).map((edge, i) => ({
    min: edges[i], max: edge, includeMax: i === edges.length - 2, ids: [] as number[], weight: 0n,
  }));
}

export function particleSizeDistribution(annotations: readonly CachedArea[],
  { scale = null, weighting = 'count', binCount = 10 }: Options = {}): ParticleSizeDistribution {
  if (weighting !== 'count' && weighting !== 'area') throw new TypeError('Invalid particle weighting');
  if (!Number.isInteger(binCount) || binCount < 1 || binCount > 1000) {
    throw new RangeError('Histogram bin count must be an integer from 1 to 1000');
  }

  const ids = new Set<number>();
  const particles: Particle[] = [];
  let maxDiameter = 0;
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
    maxDiameter = Math.max(maxDiameter, diameter);
    totalWeight += weighting === 'count' ? 1n : BigInt(pixels);
  }

  const calibrated = scale !== null && Number.isFinite(scale) && scale > 0 && Number.isFinite(maxDiameter * scale);
  if (calibrated) {
    for (const particle of particles) particle.diameter *= scale;
  }
  particles.sort((a, b) => a.diameter - b.diameter || a.id - b.id);

  const unit = calibrated ? 'nm' : 'px';
  const count = particles.length;
  const percentiles: ParticleSizeDistribution['percentiles'] = { d10: null, d50: null, d90: null };
  const cumulative: ParticleSizeDistribution['cumulative'] = [];
  if (!count) return { unit, weighting, count, particles, percentiles, cumulative, histogram: [] };

  const bins = histogramBins(particles[0].diameter, particles[count - 1].diameter, binCount);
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
