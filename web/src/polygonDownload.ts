import { materializeMask } from './editableMask';
import { rasterizePolygon, type Annotation } from './polygon';
import { maskSizeSupported } from './polygonExport';

export class MaskSizeError extends Error {}

export async function polygonMask(polygon: Annotation, width: number, height: number): Promise<Blob> {
  if (!maskSizeSupported(width, height)) throw new MaskSizeError();
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  try {
    // An opaque canvas starts black. Integer spans paint only whole pixels.
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('Canvas unavailable');
    if ('mask' in polygon) {
      const { mask } = polygon;
      if (mask.width !== width || mask.height !== height) throw new Error('Invalid mask dimensions');
      const image = context.createImageData(width, height);
      const pixels = materializeMask(mask);
      for (let i = 0; i < pixels.length; i++) {
        const shade = pixels[i] * 255;
        const offset = i * 4;
        image.data[offset] = image.data[offset + 1] = image.data[offset + 2] = shade;
        image.data[offset + 3] = 255;
      }
      context.putImageData(image, 0, 0);
    } else {
      context.fillStyle = '#fff';
      const pixels = rasterizePolygon(polygon.points, width, height, (x, y, w, h) => context.fillRect(x, y, w, h));
      if (pixels === null) throw new Error('Invalid polygon');
    }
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

export function downloadPolygonFile(blob: Blob, field: string, polygonId?: number, format: 'png' | 'roi' | 'xlsx' = 'png') {
  if (field !== 'A' && field !== 'B') throw new TypeError('Invalid field');
  if (polygonId !== undefined && (!Number.isSafeInteger(polygonId) || polygonId < 1)) {
    throw new TypeError('Invalid polygon ID');
  }
  const suffix = crypto.randomUUID();
  const name = format === 'xlsx' ? `measurements-${suffix}.xlsx`
    : polygonId === undefined ? `polygons-${suffix}.csv`
    : format === 'roi' ? `polygon-${polygonId}-${suffix}.roi` : `polygon-${polygonId}-mask-${suffix}.png`;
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
