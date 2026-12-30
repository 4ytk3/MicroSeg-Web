import { particleSizeDistribution, type ParticleSizeDistribution } from './particleStatistics.ts';
import { parseCalibration, type EditorState } from './polygon.ts';
import { hashOriginal } from './session.ts';

type Weighting = ParticleSizeDistribution['weighting'];
export type Sample = Pick<EditorState, 'polygons' | 'calibration'> & { hidden: ReadonlySet<number> };
export type SampleImage = Sample & { id: number; file: File };
export type SampleRow = { id: number; duplicateOf: number } | (
  Pick<ParticleSizeDistribution, 'count' | 'unit' | 'percentiles'> & { id: number; differenceNm: number | null }
);

export function visibleDistribution({ polygons, hidden, calibration }: Sample, weighting: Weighting) {
  return particleSizeDistribution(polygons.filter(item => !hidden.has(item.id)),
    { scale: parseCalibration(calibration), weighting, binCount: 6 });
}

// Compare immutable input references, including the order that determines the reference.
export function sameSampleImages(previous: readonly SampleImage[], current: readonly SampleImage[]) {
  return previous.length === current.length && previous.every((image, index) => {
    const next = current[index];
    return image.id === next.id && image.file === next.file && image.polygons === next.polygons
      && image.hidden === next.hidden && image.calibration === next.calibration;
  });
}

// The active image comes first. Read one original at a time, only on request.
export async function compareParticleSamples(images: readonly SampleImage[], weighting: Weighting, signal?: AbortSignal) {
  if (images.length < 2) return [];
  const seen = new Map<string, number>();
  const rows: SampleRow[] = [];
  let referenceNm: number | null = null;
  for (const image of images) {
    signal?.throwIfAborted();
    const hash = await hashOriginal(image.file);
    signal?.throwIfAborted();
    const id = image.id;
    const duplicateOf = seen.get(hash);
    if (duplicateOf !== undefined) {
      rows.push({ id, duplicateOf });
      continue;
    }
    seen.set(hash, id);
    const { count, unit, percentiles } = visibleDistribution(image, weighting);
    const medianNm = unit === 'nm' ? percentiles.d50 : null;
    const differenceNm = referenceNm !== null && medianNm !== null ? medianNm - referenceNm : null;
    if (!rows.length) referenceNm = medianNm;
    rows.push({ id, count, unit, percentiles, differenceNm });
  }
  return rows;
}
