import { materializeMask, type EditableMask } from './editableMask.ts';

export type MaskMorphology = 'dilate' | 'erode' | 'fillHoles';

function applySquare(mask: EditableMask, value: 0 | 1): EditableMask {
  const { width, height } = mask;
  const source = materializeMask(mask);
  let pixels: Uint8Array | undefined;
  let changed = 0;

  for (let y = 0; y < height; y++) {
    const top = Math.max(0, y - 1);
    const bottom = Math.min(height - 1, y + 1);
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      if (source[index] === value) continue;
      const left = Math.max(0, x - 1);
      const right = Math.min(width - 1, x + 1);
      let matches = value === 0 && (top === y || bottom === y || left === x || right === x);
      for (let row = top; !matches && row <= bottom; row++) {
        const offset = row * width;
        matches = source[offset + left] === value || source[offset + x] === value || source[offset + right] === value;
      }
      if (!matches) continue;
      pixels ??= source.slice();
      pixels[index] = value;
      changed++;
    }
  }

  return pixels ? { width, height, pixels, pixelCount: mask.pixelCount + (value ? changed : -changed) } : mask;
}

const exterior = 2;
const backRight = 3;
const backLeft = 4;
const backDown = 5;
const backUp = 6;

function fillHoles(mask: EditableMask): EditableMask {
  const { width, height } = mask;
  const source = materializeMask(mask);
  const pixels = source === mask.pixels ? source.slice() : source;
  const lastRow = pixels.length - width;
  const backSteps = [0, 0, 0, 1, -1, width, -width];

  function markExterior(seed: number) {
    if (pixels[seed] !== 0) return;
    pixels[seed] = exterior;
    let index = seed;
    // Store each visited pixel's parent direction in the working raster.
    // This depth-first walk needs no stack even for a full-image exterior.
    while (true) {
      const x = index % width;
      if (x > 0 && pixels[index - 1] === 0) pixels[--index] = backRight;
      else if (x < width - 1 && pixels[index + 1] === 0) pixels[++index] = backLeft;
      else if (index >= width && pixels[index - width] === 0) pixels[index -= width] = backDown;
      else if (index < lastRow && pixels[index + width] === 0) pixels[index += width] = backUp;
      else {
        if (index === seed) break;
        const step = backSteps[pixels[index]];
        pixels[index] = exterior;
        index += step;
      }
    }
  }

  for (let x = 0; x < width; x++) {
    markExterior(x);
    markExterior(lastRow + x);
  }
  for (let y = 1; y < height - 1; y++) {
    markExterior(y * width);
    markExterior(y * width + width - 1);
  }

  let filled = 0;
  for (let index = 0; index < pixels.length; index++) {
    if (pixels[index] === 0) {
      pixels[index] = 1;
      filled++;
    } else if (pixels[index] === exterior) pixels[index] = 0;
  }
  return filled ? { width, height, pixels, pixelCount: mask.pixelCount + filled } : mask;
}

export function applyMaskMorphology(mask: EditableMask, operation: MaskMorphology): EditableMask {
  if (mask.pixelCount === 0 || (operation !== 'erode' && mask.pixelCount === mask.pixels.length)) return mask;
  if (operation === 'fillHoles') return fillHoles(mask);
  return applySquare(mask, operation === 'dilate' ? 1 : 0);
}
