import { materializeMask, type EditableMask } from './editableMask.ts';
import { predictedIou } from './maskConfidence.ts';
import { editPolygons, type EditorState, type MaskAnnotation } from './polygon.ts';
import { maskSizeSupported } from './polygonExport.ts';

export type MaskPairOperation = 'merge' | 'subtract';
export type MaskPairPreview = {
  selected: MaskAnnotation;
  other: MaskAnnotation;
  overlap: EditableMask | null;
  touching: boolean;
  unionCount: number;
  subtractCount: number;
};

export function previewMaskPair(editor: EditorState, hidden: ReadonlySet<number>,
  { width, height }: Pick<EditableMask, 'width' | 'height'>, otherId: number): MaskPairPreview | 'limit' | null {
  if (!editor.overlay || editor.draft || editor.selected === otherId
    || editor.selected === null || hidden.has(editor.selected) || hidden.has(otherId)) return null;
  const selected = editor.polygons.find(item => item.id === editor.selected);
  const other = editor.polygons.find(item => item.id === otherId);
  if (!selected || !other || !('mask' in selected) || !('mask' in other) || !maskSizeSupported(width, height)) return null;
  if ([selected.mask, other.mask].some(mask =>
    mask.width !== width || mask.height !== height || mask.pixels.length !== width * height)) return null;

  try {
    const first = materializeMask(selected.mask), second = materializeMask(other.mask);
    let pixels: Uint8Array | undefined;
    let count = 0;
    let touching = false;
    for (let index = 0; index < first.length; index++) {
      if (!first[index]) continue;
      if (second[index]) {
        pixels ??= new Uint8Array(first.length);
        pixels[index] = 1;
        count++;
      } else if (!count && !touching) {
        const x = index % width;
        touching = (x > 0 && second[index - 1] === 1)
          || (x < width - 1 && second[index + 1] === 1)
          || (index >= width && second[index - width] === 1)
          || (index + width < second.length && second[index + width] === 1);
      }
    }
    return {
      selected, other, overlap: pixels ? { width, height, pixels, pixelCount: count } : null,
      touching: count === 0 && touching,
      unionCount: selected.mask.pixelCount + other.mask.pixelCount - count,
      subtractCount: selected.mask.pixelCount - count,
    };
  } catch (error) {
    if (error instanceof RangeError) return 'limit';
    throw error;
  }
}

// This check also runs against the latest editor immediately before committing.
export function isCurrentMaskPair(editor: EditorState, hidden: ReadonlySet<number>, { selected, other }: MaskPairPreview) {
  return editor.overlay && !editor.draft && editor.selected === selected.id
    && !hidden.has(selected.id) && !hidden.has(other.id)
    && editor.polygons.includes(selected) && editor.polygons.includes(other);
}

export function canApplyMaskPair(pair: MaskPairPreview, operation: MaskPairOperation) {
  return pair.selected.excluded === pair.other.excluded && (operation === 'merge'
    ? Boolean(pair.overlap || pair.touching)
    : Boolean(pair.overlap && pair.subtractCount > 0));
}

export function applyMaskPair(editor: EditorState, hidden: ReadonlySet<number>, pair: MaskPairPreview,
  operation: MaskPairOperation): EditorState | null {
  if (!isCurrentMaskPair(editor, hidden, pair) || !canApplyMaskPair(pair, operation)) return editor;

  const { selected, other } = pair;
  const merge = operation === 'merge';
  const pixelCount = merge ? pair.unionCount : pair.subtractCount;
  let replacement = selected;
  if (pixelCount !== selected.mask.pixelCount) {
    try {
      const source = materializeMask(selected.mask);
      const pixels = source === selected.mask.pixels ? source.slice() : source;
      const comparison = merge ? materializeMask(other.mask) : pair.overlap!.pixels;
      for (let index = 0; index < pixels.length; index++) {
        pixels[index] = merge ? pixels[index] | comparison[index] : pixels[index] & ~comparison[index];
      }
      replacement = { ...selected, pixels: pixelCount, mask: {
        width: selected.mask.width, height: selected.mask.height, pixels, pixelCount,
      } };
    } catch (error) {
      if (error instanceof RangeError) return null;
      throw error;
    }
  } else if (predictedIou(selected.mask) !== undefined) {
    // A contained merge invalidates the score even when the pixels are identical.
    replacement = { ...selected, mask: { ...selected.mask } };
  }
  const polygons = merge ? editor.polygons.filter(item => item !== other) : editor.polygons;
  const next = editPolygons(editor, polygons.map(item => item === selected ? replacement : item));
  return next.past.length ? next : null;
}
