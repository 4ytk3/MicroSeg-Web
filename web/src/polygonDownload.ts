import { rasterizePolygon, type Polygon } from './polygon';
import { maskSizeSupported } from './polygonExport';

export class MaskSizeError extends Error {}

export async function polygonMask(polygon: Polygon, width: number, height: number): Promise<Blob> {
  if (!maskSizeSupported(width, height)) throw new MaskSizeError();
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  try {
    // An opaque canvas starts black. Integer spans paint only whole pixels.
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('Canvas unavailable');
    context.fillStyle = '#fff';
    const pixels = rasterizePolygon(polygon.points, width, height, (x, y, w, h) => context.fillRect(x, y, w, h));
    if (pixels === null) throw new Error('Invalid polygon');
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => {
        if (blob?.type === 'image/png' && blob.size > 0) resolve(blob);
        else reject(new Error('PNG encoding failed'));
      }, 'image/png');
    });
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export function downloadPolygonFile(blob: Blob, field: string, polygonId?: number) {
  if (field !== 'A' && field !== 'B') throw new TypeError('Invalid field');
  if (polygonId !== undefined && (!Number.isSafeInteger(polygonId) || polygonId < 1)) {
    throw new TypeError('Invalid polygon ID');
  }
  const suffix = crypto.randomUUID();
  const name = polygonId === undefined ? `polygons-${suffix}.csv` : `polygon-${polygonId}-mask-${suffix}.png`;
  const link = document.createElement('a');
  const url = URL.createObjectURL(blob);
  try {
    link.href = url;
    link.download = `microseg-${field}-${name}`;
    link.hidden = true;
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    // Give the browser time to start reading the download before revoking its URL.
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}
