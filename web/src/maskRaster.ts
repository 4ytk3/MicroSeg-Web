import { changedMaskTiles, TILE_COLUMNS, TILE_SIZE, type EditableMask } from './editableMask.ts';

type Color = readonly [number, number, number, number];
export type MaskLayer = { mask: EditableMask; color: Color };

// Layers are ordered front to back. Transparent pixels reveal the first
// covering layer underneath, including after a selected pixel is erased.
function compositeTile(frame: ImageData, targetX: number, targetY: number, width: number, height: number,
  column: number, row: number, layers: MaskLayer[]) {
  const left = column * TILE_SIZE, top = row * TILE_SIZE;
  const tileWidth = Math.min(TILE_SIZE, width - left), tileHeight = Math.min(TILE_SIZE, height - top);
  const sources = layers.map(({ mask, color }) => ({
    tile: mask.tiles?.get(row)?.get(column), base: mask.pixels, color,
  }));
  for (let y = 0; y < tileHeight; y++) {
    const baseOffset = (top + y) * width + left;
    const tileOffset = y * TILE_SIZE;
    let target = ((targetY + y) * frame.width + targetX) * 4;
    for (let x = 0; x < tileWidth; x++, target += 4) {
      let color: Color | undefined;
      for (const source of sources) {
        if (source.tile ? source.tile[tileOffset + x] : source.base[baseOffset + x]) {
          color = source.color;
          break;
        }
      }
      frame.data[target] = color?.[0] ?? 0;
      frame.data[target + 1] = color?.[1] ?? 0;
      frame.data[target + 2] = color?.[2] ?? 0;
      frame.data[target + 3] = color?.[3] ?? 0;
    }
  }
}

export class MaskRaster {
  private previous?: MaskLayer[];
  private hadForeground = false;
  private readonly tile: ImageData;
  private readonly context: CanvasRenderingContext2D;
  private readonly width: number;
  private readonly height: number;

  constructor(context: CanvasRenderingContext2D, width: number, height: number) {
    this.context = context;
    this.width = width;
    this.height = height;
    this.tile = context.createImageData(TILE_SIZE, TILE_SIZE);
  }

  render(layers: MaskLayer[], foreground?: MaskLayer) {
    const { context, width, height } = this;
    if (foreground) layers = [foreground, ...layers];
    const dirty = this.dirtyTiles(layers);
    if (dirty === null) {
      // Adding or clearing a preview can redraw the entire canvas. Reuse the
      // scratch tile while a separate full-resolution preview is in memory.
      const frame = foreground || this.hadForeground ? null : context.createImageData(width, height);
      for (let row = 0; row * TILE_SIZE < height; row++) {
        for (let column = 0; column * TILE_SIZE < width; column++) {
          if (frame) compositeTile(frame, column * TILE_SIZE, row * TILE_SIZE, width, height, column, row, layers);
          else this.renderTile(column, row, layers);
        }
      }
      if (frame) context.putImageData(frame, 0, 0);
    } else {
      for (const tile of dirty) {
        this.renderTile(tile % TILE_COLUMNS, Math.floor(tile / TILE_COLUMNS), layers);
      }
    }
    this.previous = layers;
    this.hadForeground = Boolean(foreground);
  }

  private renderTile(column: number, row: number, layers: MaskLayer[]) {
    const { context, width, height, tile } = this;
    const x = column * TILE_SIZE, y = row * TILE_SIZE;
    compositeTile(tile, 0, 0, width, height, column, row, layers);
    context.putImageData(tile, x, y, 0, 0, Math.min(TILE_SIZE, width - x), Math.min(TILE_SIZE, height - y));
  }

  private dirtyTiles(layers: MaskLayer[]) {
    const before = this.previous;
    if (!before || before.length !== layers.length) return null;
    const dirty = new Set<number>();
    for (const [index, layer] of layers.entries()) {
      const old = before[index];
      if (old.color !== layer.color) return null;
      if (old.mask === layer.mask) continue;
      const tiles = changedMaskTiles(old.mask, layer.mask);
      if (!tiles) return null;
      for (const tile of tiles) dirty.add(tile);
    }
    return dirty;
  }
}
