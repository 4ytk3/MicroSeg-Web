import type { FrequencyMode } from './frequency';

export type DisplayAdjustments = {
  contrast: number;
  denoise: boolean;
  frequency: 'off' | FrequencyMode;
  cutoff: number;
  beforeAfter: boolean;
  divider: number;
};

export const ORIGINAL_DISPLAY: DisplayAdjustments = {
  contrast: 100, denoise: false, frequency: 'off', cutoff: 0.1, beforeAfter: false, divider: 50,
};

export function reducePreviewNoise({ data, width, height }: Pick<ImageData, 'data' | 'width' | 'height'>) {
  const stride = width * 4;
  const previous = data.slice(0, stride);
  const filtered = new Uint8ClampedArray(stride);

  for (let y = 0; y < height; y++) {
    const row = y * stride;
    const source = data.subarray(row, row + stride);
    const next = y + 1 < height ? row + stride : row;
    filtered.set(source);

    for (let x = 0; x < stride; x += 4) {
      if (source[x + 3] !== 255) continue;
      const west = x > 0 && source[x - 1] === 255 ? x - 4 : x;
      const east = x + 4 < stride && source[x + 7] === 255 ? x + 4 : x;
      const north = previous[x + 3] === 255 ? previous : source;
      const south = data[next + x + 3] === 255 ? next : row;
      for (let channel = x; channel < x + 3; channel++) {
        const offset = channel - x;
        filtered[channel] = Math.round((4 * source[channel] + source[west + offset]
          + source[east + offset] + north[channel] + data[south + channel]) / 8);
      }
    }
    // Keep the original north row before writing the result back.
    previous.set(source);
    source.set(filtered);
  }
}
