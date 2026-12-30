import type { Annotation } from './polygon';

type Measurement = Pick<Annotation, 'id' | 'pixels' | 'excluded'>;
const CSV_VERSION = 1;
const MAX_MASK_PIXELS = 16_000_000;
const MAX_MASK_SIDE = 16_384;

export function calibratedArea(pixels: number, scale: number | null): number | null {
  if (scale === null || !Number.isFinite(scale) || scale <= 0) return null;
  const area = pixels * scale * scale;
  return Number.isFinite(area) && (area > 0 || pixels === 0) ? area : null;
}

export function measurementRows(polygons: Measurement[], scale: number | null) {
  const rows: (string | number | null)[][] = [
    ['schema_version', 'polygon_id', 'pixel_count', 'pixel_area_unit', 'calibrated_area', 'calibrated_area_unit', 'scale_nm_per_px'],
  ];
  for (const { id, pixels, excluded } of polygons) {
    if (excluded) continue;
    if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(pixels) || pixels < 0) {
      throw new TypeError('Invalid polygon measurement');
    }
    const area = calibratedArea(pixels, scale);
    rows.push([CSV_VERSION, id, pixels, 'px^2', area, area === null ? null : 'nm^2', area === null ? null : scale]);
  }
  return rows;
}

export function polygonCsv(polygons: Measurement[], scale: number | null): string {
  return measurementRows(polygons, scale).map(row => row.join(',') + '\r\n').join('');
}

export function maskSizeSupported(width: number, height: number): boolean {
  return Number.isSafeInteger(width) && Number.isSafeInteger(height)
    && width > 0 && height > 0 && width <= MAX_MASK_SIDE && height <= MAX_MASK_SIDE
    && width * height <= MAX_MASK_PIXELS;
}
