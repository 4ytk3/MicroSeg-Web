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
