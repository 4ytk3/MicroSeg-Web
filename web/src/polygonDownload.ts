import { materializeMask } from './editableMask.ts';
import { rasterizePolygon, type Annotation } from './polygon.ts';
import { maskSizeSupported } from './polygonExport.ts';
import type { Preview } from './preview.ts';
import { presentationBar } from './scaleBar.ts';

export class MaskSizeError extends Error {}

async function canvasPng(width: number, height: number, alpha: boolean, paint: (ctx: CanvasRenderingContext2D) => void) {
  const canvas = document.createElement('canvas');
  try {
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { alpha });
    if (!context) throw new Error('Canvas unavailable');
    paint(context);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => {
        if (blob?.type === 'image/png' && blob.size > 0 && !context.isContextLost?.()) resolve(blob);
        else reject(new Error('PNG encoding failed'));
      }, 'image/png');
    });
  } finally {
    canvas.width = canvas.height = 0;
  }
}

export async function scaleImage(image: Preview, source: HTMLImageElement | null, scale: number | null) {
  const { width, height } = image;
  const bar = presentationBar(width, height, scale);
  if (!bar || !source?.complete || source.currentSrc !== image.url
      || source.naturalWidth !== width || source.naturalHeight !== height) throw new Error('Invalid preview or scale');

  return canvasPng(width, height, true, ctx => {
    const font = Math.max(14, Math.round(Math.min(width / 36, height / 20)));
    const pad = Math.ceil(font / 3);
    const thickness = Math.ceil(font / 4);
    ctx.font = `bold ${font}px sans-serif`;
    ctx.textAlign = 'center';
    const metrics = ctx.measureText(bar.label);
    const ascent = Math.ceil(metrics.actualBoundingBoxAscent);
    const descent = Math.ceil(metrics.actualBoundingBoxDescent);
    const w = Math.max(bar.pixels, Math.ceil(metrics.width)) + 2 * pad;
    const h = ascent + descent + thickness + 3 * pad;
    const x = width - pad - w;
    const y = height - pad - h;
    if (!(metrics.width > 0 && ascent > 0 && x >= pad && y >= pad)) throw new Error('Label does not fit');

    ctx.drawImage(source, 0, 0);
    ctx.fillStyle = '#000';
    ctx.fillRect(x, y, w, h);
    ctx.fillStyle = '#fff';
    ctx.fillText(bar.label, x + w / 2, y + pad + ascent);
    ctx.fillRect(x + Math.floor((w - bar.pixels) / 2), height - 2 * pad - thickness, bar.pixels, thickness);
  });
}

export async function polygonMask(polygon: Annotation, width: number, height: number): Promise<Blob> {
  if (!maskSizeSupported(width, height)) throw new MaskSizeError();
  // An opaque canvas starts black. Integer spans paint only whole pixels.
  return canvasPng(width, height, false, context => {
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
  });
}

export function downloadPolygonFile(blob: Blob, field: string, polygonId?: number, format: 'png' | 'roi' | 'xlsx' | 'scale' | 'svg' | 'pdf' = 'png') {
  if (field !== 'A' && field !== 'B') throw new TypeError('Invalid field');
  if (polygonId !== undefined && (!Number.isSafeInteger(polygonId) || polygonId < 1)) {
    throw new TypeError('Invalid polygon ID');
  }
  const suffix = crypto.randomUUID();
  const name = format === 'svg' || format === 'pdf' ? `particle-distribution-${suffix}.${format}`
    : format === 'xlsx' ? `measurements-${suffix}.xlsx`
    : format === 'scale' ? `scale-${suffix}.png`
    : polygonId === undefined ? `polygons-${suffix}.csv`
    : format === 'roi' ? `polygon-${polygonId}-${suffix}.roi` : `polygon-${polygonId}-mask-${suffix}.png`;
  downloadFile(blob, `microseg-${field}-${name}`);
}

export function downloadFile(blob: Blob, name: string) {
  const link = document.createElement('a');
  const url = URL.createObjectURL(blob);
  try {
    link.href = url;
    link.download = name;
    link.hidden = true;
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    // Give the browser time to start reading the download before revoking its URL.
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}
