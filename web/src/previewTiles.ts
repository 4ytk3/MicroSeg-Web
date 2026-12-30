import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { Preview } from './preview';
import { tileSpans, type Transform } from './transform.ts';

type Size = { width: number; height: number };

export function tileBackingSize({ width, height }: Size, density: number) {
  const ratio = Math.min(density, 2, 4000 / Math.max(width, height));
  return { width: Math.round(width * ratio), height: Math.round(height * ratio) };
}

export function drawTiles(context: CanvasRenderingContext2D, source: CanvasImageSource, image: Size,
  rect: Size & { x: number; y: number }) {
  const { width, height } = context.canvas;
  context.clearRect(0, 0, width, height);
  const sx = rect.width / image.width;
  const sy = rect.height / image.height;
  const columns = tileSpans(image.width, rect.x, sx, width);
  const rows = tileSpans(image.height, rect.y, sy, height);
  for (const row of rows) {
    for (const col of columns) {
      context.save();
      context.beginPath();
      context.rect(col.start, row.start, col.end - col.start, row.end - row.start);
      context.clip();
      context.drawImage(source, col.source, row.source, col.length, row.length,
        rect.x + col.source * sx, rect.y + row.source * sy, col.length * sx, row.length * sy);
      context.restore();
    }
  }
}

export function usePreviewTiles(image: Preview | undefined, node: RefObject<HTMLImageElement | null>,
  adjustedSource: RefObject<HTMLCanvasElement | HTMLImageElement | null>, size: Size, view: Transform, compare: boolean) {
  const original = useRef<HTMLCanvasElement>(null);
  const adjusted = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);
  const large = !!image && Math.max(image.width, image.height) > 1024;
  const enabled = large && !failed && size.width > 0 && size.height > 0;

  useLayoutEffect(() => {
    const img = node.current;
    const canvas = adjusted.current;
    if (!enabled || !image || !img || !canvas) return;
    const before = original.current;
    const fallback = () => setFailed(true);
    const paint = () => {
      try {
        // Read the same transformed box as pointer editing, including CSS rounding.
        const bounds = canvas.getBoundingClientRect();
        const rect = img.getBoundingClientRect();
        const { width, height } = tileBackingSize(bounds, window.devicePixelRatio);
        const source = adjustedSource.current;
        if (!source || !width || !height || !rect.width || !rect.height) return fallback();
        const placement = {
          x: (rect.left - bounds.left) * width / bounds.width,
          y: (rect.top - bounds.top) * height / bounds.height,
          width: rect.width * width / bounds.width,
          height: rect.height * height / bounds.height,
        };
        const render = (layer: HTMLCanvasElement, bitmap: CanvasImageSource) => {
          if (layer.width !== width) layer.width = width;
          if (layer.height !== height) layer.height = height;
          const context = layer.getContext('2d');
          if (!context || context.isContextLost?.()) return fallback();
          drawTiles(context, bitmap, image, placement);
        };
        if (before) render(before, img);
        render(canvas, source);
      } catch {
        fallback();
      }
    };
    if (img.complete && img.naturalWidth) paint();
    else img.addEventListener('load', paint);
    canvas.addEventListener('contextlost', fallback);
    before?.addEventListener('contextlost', fallback);
    return () => {
      img.removeEventListener('load', paint);
      canvas.removeEventListener('contextlost', fallback);
      before?.removeEventListener('contextlost', fallback);
    };
  }, [enabled, image, node, adjustedSource, size, view, compare]);

  return { enabled, failed, original, adjusted };
}
