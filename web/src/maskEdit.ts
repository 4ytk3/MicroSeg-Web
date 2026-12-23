import type { BinaryMask } from './maskWire.ts';
import type { Point } from './polygon.ts';

// Bresenham traversal between consecutive source pixels avoids gaps in fast strokes.
function visitLine(start: Point, end: Point, visit: (x: number, y: number) => void) {
  let { x, y } = start;
  const dx = Math.abs(end.x - x), dy = -Math.abs(end.y - y);
  const sx = Math.sign(end.x - x), sy = Math.sign(end.y - y);
  let error = dx + dy;
  while (true) {
    visit(x, y);
    if (x === end.x && y === end.y) return;
    const twice = 2 * error;
    if (twice >= dy) { error += dy; x += sx; }
    if (twice <= dx) { error += dx; y += sy; }
  }
}

// Intersect the continuous segment with the image before converting the
// endpoints to raster indices. A line parallel to an outside edge stays outside.
export function visitSegment({ width, height }: Pick<BinaryMask, 'width' | 'height'>,
  start: Point, end: Point, visit: (x: number, y: number) => void) {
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
  if (!clip(start.x, dx, width) || !clip(start.y, dy, height)) return;
  function pixel(t: number) {
    return {
      x: Math.max(0, Math.min(width - 1, Math.floor(start.x + t * dx))),
      y: Math.max(0, Math.min(height - 1, Math.floor(start.y + t * dy))),
    };
  }
  visitLine(pixel(enter), pixel(exit), visit);
}
