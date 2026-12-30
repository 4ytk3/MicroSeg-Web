import { visitSegment } from './maskEdit.ts';
import type { BinaryMask } from './maskWire.ts';
import type { Point } from './polygon.ts';

const TILE_SHIFT = 5;
export const TILE_SIZE = 1 << TILE_SHIFT;
const TILE_OFFSET = TILE_SIZE - 1;
export const TILE_COLUMNS = 512; // 16,384 px maximum source width.
const TILE_BYTES = TILE_SIZE ** 2;
type TileRow = Map<number, Uint8Array>;

// The decoded pixels are immutable. Brush versions share that base and all
// tiles they did not modify. There is no chain of previous mask versions.
export type EditableMask = BinaryMask & {
  tiles?: ReadonlyMap<number, ReadonlyMap<number, Uint8Array>>;
  tileBytes?: number;
};

export function maskPixelAt(mask: EditableMask, { x, y }: Point) {
  const tile = mask.tiles?.get(y >> TILE_SHIFT)?.get(x >> TILE_SHIFT);
  return tile ? tile[(y & TILE_OFFSET) * TILE_SIZE + (x & TILE_OFFSET)] : mask.pixels[y * mask.width + x];
}

export function editMaskSegment(mask: EditableMask, start: Point, end: Point, value: 0 | 1): EditableMask {
  let tiles: Map<number, ReadonlyMap<number, Uint8Array>> | undefined;
  const changedRows = new Map<number, TileRow>();
  const changed = new Set<number>();
  let pixelCount = mask.pixelCount;
  let tileBytes = mask.tileBytes ?? 0;
  visitSegment(mask, start, end, (x, y) => {
    const index = y * mask.width + x;
    const row = y >> TILE_SHIFT, column = x >> TILE_SHIFT;
    const offset = (y & TILE_OFFSET) * TILE_SIZE + (x & TILE_OFFSET);
    const oldTile = (tiles ?? mask.tiles)?.get(row)?.get(column);
    const old = oldTile ? oldTile[offset] : mask.pixels[index];
    if (old === value) return;
    tiles ??= new Map(mask.tiles);
    let rowTiles = changedRows.get(row);
    if (!rowTiles) {
      rowTiles = new Map(tiles.get(row));
      changedRows.set(row, rowTiles);
      tiles.set(row, rowTiles);
    }
    const key = row * TILE_COLUMNS + column;
    let tile = oldTile;
    if (!changed.has(key)) {
      tile = oldTile?.slice() ?? new Uint8Array(TILE_BYTES);
      if (!oldTile) {
        const left = column * TILE_SIZE, top = row * TILE_SIZE;
        const width = Math.min(TILE_SIZE, mask.width - left);
        for (let dy = 0; dy < TILE_SIZE && top + dy < mask.height; dy++) {
          const first = (top + dy) * mask.width + left;
          tile.set(mask.pixels.subarray(first, first + width), dy * TILE_SIZE);
        }
        tileBytes += TILE_BYTES;
      }
      rowTiles.set(column, tile);
      changed.add(key);
    }
    tile![offset] = value;
    pixelCount += value - old;
  });
  return tiles ? { ...mask, tiles, tileBytes, pixelCount } : mask;
}

// A different base means the caller must redraw the layer. Equal tile rows
// and tiles are shared by reference across moves, commit, cancel and history.
export function changedMaskTiles(before: EditableMask, after: EditableMask): number[] | null {
  if (before.pixels !== after.pixels) return null;
  const changed: number[] = [];
  const rows = new Set([...(before.tiles?.keys() ?? []), ...(after.tiles?.keys() ?? [])]);
  for (const row of rows) {
    const old = before.tiles?.get(row), next = after.tiles?.get(row);
    if (old === next) continue;
    const columns = new Set([...(old?.keys() ?? []), ...(next?.keys() ?? [])]);
    for (const column of columns) {
      if (old?.get(column) !== next?.get(column)) changed.push(row * TILE_COLUMNS + column);
    }
  }
  return changed;
}

export function materializeMask(mask: EditableMask) {
  if (!mask.tiles) return mask.pixels;
  const pixels = mask.pixels.slice();
  for (const [row, columns] of mask.tiles) {
    const top = row * TILE_SIZE;
    for (const [column, tile] of columns) {
      const left = column * TILE_SIZE;
      const width = Math.min(TILE_SIZE, mask.width - left);
      for (let dy = 0; dy < TILE_SIZE && top + dy < mask.height; dy++) {
        const start = dy * TILE_SIZE;
        pixels.set(tile.subarray(start, start + width), (top + dy) * mask.width + left);
      }
    }
  }
  return pixels;
}
