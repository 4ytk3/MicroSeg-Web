import { maskPixelAt, materializeMask, type EditableMask } from './editableMask.ts';
import { editPolygons, type EditorState, type MaskAnnotation, type Point } from './polygon.ts';
import { maskSizeSupported } from './polygonExport.ts';
import { canAcceptMask } from './session.ts';

export type MaskSplitParts = [EditableMask, EditableMask];
export type MaskSplitError = 'seed' | 'disconnected' | 'limit';

export function isMaskSplitSeed(mask: EditableMask, point: Point) {
  const { x, y } = point;
  return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0
    && x < mask.width && y < mask.height && maskPixelAt(mask, point) === 1;
}

export function splitMask(mask: EditableMask, first: Point, second: Point): MaskSplitParts | MaskSplitError {
  const { width, height } = mask;
  if (!maskSizeSupported(width, height) || mask.pixels.length !== width * height) return 'limit';
  if (!isMaskSplitSeed(mask, first) || !isMaskSplitSeed(mask, second)
    || (first.x === second.x && first.y === second.y)) return 'seed';

  try {
    const source = materializeMask(mask);
    const firstPixels = new Uint8Array(source.length);
    const secondPixels = new Uint8Array(source.length);
    const queue = new Uint32Array(mask.pixelCount);
    const firstIndex = first.y * width + first.x, secondIndex = second.y * width + second.x;
    firstPixels[firstIndex] = secondPixels[secondIndex] = 1;

    // FIFO visits foreground at increasing distance, with the first seed's
    // front ahead of the second's within each distance layer.
    queue[0] = firstIndex;
    queue[1] = secondIndex;
    let tail = 2, firstCount = 1;
    let frontsMeet = false;

    function visit(index: number, fromFirst: boolean) {
      if (!source[index]) return;
      if (firstPixels[index] || secondPixels[index]) {
        if (Boolean(firstPixels[index]) !== fromFirst) frontsMeet = true;
        return;
      }
      if (fromFirst) {
        firstPixels[index] = 1;
        firstCount++;
      } else {
        secondPixels[index] = 1;
      }
      queue[tail++] = index;
    }

    for (let head = 0; head < tail; head++) {
      const index = queue[head], x = index % width;
      const fromFirst = firstPixels[index] === 1;
      if (x > 0) visit(index - 1, fromFirst);
      if (x < width - 1) visit(index + 1, fromFirst);
      if (index >= width) visit(index - width, fromFirst);
      if (index + width < source.length) visit(index + width, fromFirst);
    }
    if (!frontsMeet || tail !== mask.pixelCount) return 'disconnected';
    return [
      { width, height, pixels: firstPixels, pixelCount: firstCount },
      { width, height, pixels: secondPixels, pixelCount: tail - firstCount },
    ];
  } catch (error) {
    if (error instanceof RangeError) return 'limit';
    throw error;
  }
}

export function isCurrentMaskSplit(editor: EditorState, hidden: ReadonlySet<number>, target: MaskAnnotation) {
  return editor.overlay && !editor.draft && editor.selected === target.id
    && !hidden.has(target.id) && editor.polygons.includes(target);
}

export function applyMaskSplit(editor: EditorState, hidden: ReadonlySet<number>,
  source: Pick<EditableMask, 'width' | 'height'>, target: MaskAnnotation, [first, second]: MaskSplitParts): EditorState | null {
  if (!isCurrentMaskSplit(editor, hidden, target)) return editor;
  if (!canAcceptMask(source, editor)) return null;
  const polygons = editor.polygons.map(item => item === target
    ? { ...target, mask: first, pixels: first.pixelCount } : item);
  polygons.push({ id: editor.nextId, excluded: target.excluded, mask: second, pixels: second.pixelCount });
  const next = editPolygons(editor, polygons);
  return next.past.length ? { ...next, nextId: editor.nextId + 1 } : null;
}
