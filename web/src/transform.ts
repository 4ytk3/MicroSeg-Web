export type Transform = { zoom: number; x: number; y: number };

export const FIT: Transform = { zoom: 1, x: 0, y: 0 };

export function fitScale(viewWidth: number, viewHeight: number, imageWidth: number, imageHeight: number) {
  return Math.min(viewWidth / imageWidth, viewHeight / imageHeight);
}

export function pan(view: Transform, dx: number, dy: number, scale: number): Transform {
  return { ...view, x: view.x + dx / scale, y: view.y + dy / scale };
}

export function zoomAt(view: Transform, factor: number, x: number, y: number, scale: number): Transform {
  const zoom = Math.min(16, Math.max(0.25, view.zoom * factor));
  const ratio = zoom / view.zoom;
  return {
    zoom,
    x: x / scale + (view.x - x / scale) * ratio,
    y: y / scale + (view.y - y / scale) * ratio,
  };
}

// Source tiles overlap for interpolation. Their clips share integer backing-pixel
// boundaries so even translucent pixels are composited exactly once.
export function tileSpans(size: number, offset: number, scale: number, extent: number) {
  const spans = [];
  const tile = 512;
  const gutter = Math.ceil(1 / scale);
  const first = Math.max(0, Math.floor(-offset / scale / tile) * tile);
  const limit = Math.min(size, (extent - offset) / scale);
  for (let i = first; i < limit; i += tile) {
    const start = Math.max(0, Math.round(offset + i * scale));
    const end = Math.min(extent, Math.round(offset + Math.min(i + tile, size) * scale));
    if (start >= end) continue;
    const source = Math.max(0, i - gutter);
    const length = Math.min(size, i + tile + gutter) - source;
    spans.push({ source, length, start, end });
  }
  return spans;
}
