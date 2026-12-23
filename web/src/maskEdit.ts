import type { BinaryMask } from './maskWire.ts';
import type { Point } from './polygon.ts';

// Bresenham traversal between consecutive source pixels avoids gaps in fast strokes.
export function paintLine(mask: BinaryMask, start: Point, end: Point, value: 0 | 1) {
  let { x, y } = start;
  const dx = Math.abs(end.x - x), dy = -Math.abs(end.y - y);
  const sx = Math.sign(end.x - x), sy = Math.sign(end.y - y);
  let error = dx + dy;
  let change = 0;
  while (true) {
    const index = y * mask.width + x;
    change += value - mask.pixels[index];
    mask.pixels[index] = value;
    if (x === end.x && y === end.y) return change;
    const twice = 2 * error;
    if (twice >= dy) { error += dy; x += sx; }
    if (twice <= dx) { error += dx; y += sy; }
  }
}

// Intersect the continuous segment with the image before converting the
// endpoints to raster indices. A line parallel to an outside edge stays outside.
export function paintSegment(mask: BinaryMask, start: Point, end: Point, value: 0 | 1) {
  const dx = end.x - start.x, dy = end.y - start.y;
  let enter = 0, exit = 1;
  function clip(origin: number, delta: number, length: number) {
    if (delta === 0) return origin >= 0 && origin < length;
    const first = -origin / delta;
    const last = (length - origin) / delta;
    enter = Math.max(enter, Math.min(first, last));
    exit = Math.min(exit, Math.max(first, last));
    return enter < exit;
  }
  if (!clip(start.x, dx, mask.width) || !clip(start.y, dy, mask.height)) return 0;
  function pixel(t: number) {
    return {
      x: Math.max(0, Math.min(mask.width - 1, Math.floor(start.x + t * dx))),
      y: Math.max(0, Math.min(mask.height - 1, Math.floor(start.y + t * dy))),
    };
  }
  return paintLine(mask, pixel(enter), pixel(exit), value);
}
