import { TILE_SIZE, type EditableMask } from './editableMask.ts';
import { cross, scanPolygon, type Annotation, type MaskAnnotation, type Point, type Polygon } from './polygon.ts';
import { calibratedArea, maskSizeSupported } from './polygonExport.ts';
import { MAX_PIXELS } from './preview.ts';

type PixelDimensions = {
  area: number;
  perimeter: number;
  equivalentCircleDiameter: number;
  maxFeret: number | null;
  minFeret: number | null;
};

export type ParticleShape = {
  px: PixelDimensions;
  nm: Record<keyof PixelDimensions, number | null> | null;
  circularity: number | null;
  aspectRatio: number | null;
};

type AddSpan = (line: number, start: number, end: number, transposed?: boolean) => void;

function scanMask({ width, height, pixels, tiles }: EditableMask, addSpan: AddSpan): boolean {
  if (!maskSizeSupported(width, height) || !(pixels instanceof Uint8Array) || pixels.length !== width * height) {
    return false;
  }
  if (tiles !== undefined && !(tiles instanceof Map)) return false;
  for (const [row, columns] of tiles ?? []) {
    if (!Number.isInteger(row) || row < 0 || row * TILE_SIZE >= height || !(columns instanceof Map)) return false;
    for (const [column, tile] of columns) {
      if (!Number.isInteger(column) || column < 0 || column * TILE_SIZE >= width
        || !(tile instanceof Uint8Array) || tile.length !== TILE_SIZE ** 2) return false;
    }
  }

  for (let y = 0; y < height; y++) {
    const rowTiles = tiles?.get(Math.floor(y / TILE_SIZE));
    let start = -1;
    for (let left = 0; left < width; left += TILE_SIZE) {
      const tile = rowTiles?.get(left / TILE_SIZE);
      const source = tile ?? pixels;
      const offset = tile ? (y % TILE_SIZE) * TILE_SIZE - left : y * width;
      const end = Math.min(left + TILE_SIZE, width);
      for (let x = left; x < end; x++) {
        const pixel = source[offset + x];
        if (pixel === 1) {
          if (start < 0) start = x;
        } else {
          if (pixel !== 0) return false;
          if (start >= 0) {
            addSpan(y, start, x);
            start = -1;
          }
        }
      }
    }
    if (start >= 0) addSpan(y, start, width);
  }
  return true;
}

function sharedEdges(a: number[], b: number[]): number {
  let shared = 0, i = 0, j = 0;
  while (i < a.length && j < b.length) {
    shared += Math.max(0, Math.min(a[i + 1], b[j + 1]) - Math.max(a[i], b[j]));
    if (a[i + 1] <= b[j + 1]) i += 2;
    else j += 2;
  }
  return shared;
}

function extendHull(chain: Point[], point: Point, turn: 1 | -1) {
  while (chain.length >= 2 && turn * cross(chain[chain.length - 2], chain[chain.length - 1], point) <= 0) {
    chain.pop();
  }
  chain.push(point);
}

function squaredDistance(a: Point, b: Point) {
  return (a.x - b.x) ** 2 + (a.y - b.y) ** 2;
}

function feretWidths(hull: Point[]) {
  let minFeret = Infinity, maxSquared = 0, opposite = 1;
  const n = hull.length;
  for (let i = 0; i < n; i++) {
    const a = hull[i], b = hull[(i + 1) % n];
    let height = cross(a, b, hull[opposite]);
    let next = (opposite + 1) % n;
    let nextHeight = cross(a, b, hull[next]);
    // The opposite support moves forward as the hull edges rotate.
    while (nextHeight > height) {
      opposite = next;
      height = nextHeight;
      next = (opposite + 1) % n;
      nextHeight = cross(a, b, hull[next]);
    }
    minFeret = Math.min(minFeret, height / Math.sqrt(squaredDistance(a, b)));
    maxSquared = Math.max(maxSquared, squaredDistance(a, hull[opposite]), squaredDistance(b, hull[opposite]));
    // Parallel support edges have two antipodal endpoints to check.
    if (nextHeight === height) {
      maxSquared = Math.max(maxSquared, squaredDistance(a, hull[next]), squaredDistance(b, hull[next]));
    }
  }
  return { maxFeret: Math.sqrt(maxSquared), minFeret };
}

function rasterShape() {
  let area = 0, perimeter = 0;
  let line = -1, previousLine = -2;
  let runs: number[] = [], previousRuns: number[] = [];
  let length = 0, previousLength = 0;
  const lower: Point[] = [], upper: Point[] = [];

  function boundary(at: number, start: number, end: number) {
    // The extreme corners on this grid line enclose all its other corners.
    // The scanline is the hull's first coordinate. Axis swaps preserve these metrics.
    extendHull(lower, { x: at, y: start }, 1);
    extendHull(upper, { x: at, y: end }, -1);
  }

  function finishLine() {
    if (!runs.length) return;
    const adjacent = previousLine + 1 === line;
    const start = runs[0], end = runs[runs.length - 1];
    if (adjacent) {
      boundary(line, Math.min(start, previousRuns[0]), Math.max(end, previousRuns[previousRuns.length - 1]));
    } else {
      if (previousRuns.length) boundary(previousLine + 1, previousRuns[0], previousRuns[previousRuns.length - 1]);
      boundary(line, start, end);
    }
    area += length;
    // Two ends per run, plus the symmetric difference with the preceding line.
    perimeter += runs.length + length + previousLength - (adjacent ? 2 * sharedEdges(runs, previousRuns) : 0);
    previousLine = line;
    previousLength = length;
    [previousRuns, runs] = [runs, previousRuns];
    runs.length = 0;
    length = 0;
  }

  function addSpan(at: number, start: number, end: number) {
    if (at !== line) {
      finishLine();
      line = at;
    }
    const last = runs.length - 1;
    if (last >= 0 && start <= runs[last]) {
      if (end > runs[last]) {
        length += end - runs[last];
        runs[last] = end;
      }
    } else {
      length += end - start;
      runs.push(start, end);
    }
  }

  function finish(): PixelDimensions {
    finishLine();
    if (!area) return { area: 0, perimeter: 0, equivalentCircleDiameter: 0, maxFeret: null, minFeret: null };
    boundary(previousLine + 1, previousRuns[0], previousRuns[previousRuns.length - 1]);
    return { area, perimeter: perimeter + previousLength, equivalentCircleDiameter: 2 * Math.sqrt(area / Math.PI),
      ...feretWidths(lower.concat(upper.reverse())) };
  }

  return { addSpan, finish };
}

export function calibratedLength(length: number | null, scale: number | null): number | null {
  if (length === null || scale === null || !Number.isFinite(scale) || scale <= 0) return null;
  const value = length * scale;
  return Number.isFinite(value) && (value > 0 || length === 0) ? value : null;
}

export function boundedParticleSample(annotations: readonly Annotation[], width: number, height: number, roiId?: number) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return null;
  const area = width * height;
  if (area > MAX_PIXELS || !Array.isArray(annotations)) return null;

  // Bound synchronous work even for manually drawn polygons outside the session limits.
  const sample = new Map<number, Annotation>();
  let scanPixels = 0, vertices = 0;
  for (const item of annotations) {
    if (!item || typeof item !== 'object') return null;
    if (item.excluded === true && (roiId === undefined || item.id !== roiId)) continue;
    if (item.pixels === 0) continue;
    if (typeof item.excluded !== 'boolean' || !Number.isSafeInteger(item.id) || item.id < 1 || sample.has(item.id)
      || !Number.isSafeInteger(item.pixels) || item.pixels < 1) return null;
    sample.set(item.id, item);
    if (sample.size > 128) return 'limit';
    if ('mask' in item) {
      scanPixels += area;
    } else {
      if (!Array.isArray(item.points)) return null;
      vertices += item.points.length;
      if (item.points.length > 256 || vertices > 4096) return 'limit';
      // ROI intersection expands spans, so repeated polygons also consume the scan budget.
      if (roiId !== undefined) scanPixels += item.pixels;
    }
    // A 24 MiB session holds at most six packed mask pixels per base64 byte.
    if (scanPixels > 6 * 24 * 1024 ** 2) return 'limit';
  }
  return sample;
}

type Geometry = Pick<Polygon, 'points'> | Pick<MaskAnnotation, 'mask'>;

export function scanParticle(shape: Geometry, width: number, height: number, addSpan: AddSpan): boolean {
  if (!shape || typeof shape !== 'object' || !Number.isSafeInteger(width) || !Number.isSafeInteger(height)
    || width <= 0 || height <= 0 || width * height > MAX_PIXELS) return false;

  if ('mask' in shape) {
    const { mask } = shape;
    return !!mask && mask.width === width && mask.height === height && scanMask(mask, addSpan);
  }
  return Array.isArray(shape.points) && scanPolygon(shape.points, width, height, addSpan) !== null;
}

/** Measure the source cells of one annotation. Calibration is an isotropic scale in nm/px. */
export function measureParticleShape(shape: Geometry,
  width: number, height: number, scale: number | null = null): ParticleShape | null {
  const raster = rasterShape();
  if (!scanParticle(shape, width, height, raster.addSpan)) return null;

  const px = raster.finish();
  const { area, perimeter, equivalentCircleDiameter, maxFeret, minFeret } = px;
  const circularity = perimeter > 0 ? 4 * Math.PI * area / perimeter ** 2 : null;
  const aspectRatio = maxFeret !== null && minFeret !== null && minFeret > 0 ? maxFeret / minFeret : null;
  const nm = scale !== null && Number.isFinite(scale) && scale > 0 ? {
    area: calibratedArea(area, scale),
    perimeter: calibratedLength(perimeter, scale),
    equivalentCircleDiameter: calibratedLength(equivalentCircleDiameter, scale),
    maxFeret: calibratedLength(maxFeret, scale),
    minFeret: calibratedLength(minFeret, scale),
  } : null;
  return { px, nm, circularity, aspectRatio };
}
