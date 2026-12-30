import { parseCalibration } from './polygon.ts';
import { calibratedArea, maskSizeSupported } from './polygonExport.ts';
import { MAX_PIXELS } from './preview.ts';

export type ScaleBar = { x: number; y: number; width: number; height: number };
export type ScaleBarUnit = 'nm' | 'µm';

export function presentationBar(width: number, height: number, scale: number | null) {
  if (width < 128 || height < 80 || !maskSizeSupported(width, height) || scale === null
      || calibratedArea(1, scale) === null || calibratedArea(width * height, scale) === null) return null;

  // Round the geometry first so the label describes the pixels we actually paint.
  const pixels = Math.round(width / 4);
  const nm = pixels * scale;
  const unit = nm >= 1000 ? 'µm' : 'nm';
  const length = Number((unit === 'µm' ? nm / 1000 : nm).toPrecision(5));
  const value = length < 0.001 || length >= 1e6 ? length.toExponential() : String(length);
  return { pixels, label: `${value} ${unit}` };
}

type Run = ScaleBar & { polarity: number };
const MIN_WIDTH = 12;
const MIN_ASPECT = 6;
const MIN_CONTRAST = 32;
const MAX_VARIATION = 24;
const MAX_CANDIDATES = 8;

export function detectScaleBars({ width, height, data }: ImageData): ScaleBar[] {
  const pixels = width * height;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= MIN_WIDTH || height < 2
      || pixels > MAX_PIXELS || data.length !== pixels * 4) return [];

  const luminance = new Uint8Array(pixels);
  for (let index = 0, offset = 0; index < pixels; index++, offset += 4) {
    luminance[index] = (77 * data[offset] + 150 * data[offset + 1] + 29 * data[offset + 2]) >> 8;
  }

  const candidates: ScaleBar[] = [];
  function opaque(index: number) {
    return data[index * 4 + 3] === 255;
  }

  function contrastingRow(inside: number, outside: number, length: number, polarity: number) {
    let contrasted = 0;
    for (let offset = 0; offset < length; offset++) {
      if (opaque(outside + offset)
          && (luminance[inside + offset] - luminance[outside + offset]) * polarity >= MIN_CONTRAST) contrasted++;
    }
    return contrasted >= length * 0.75;
  }

  function finish({ x, y, width: length, height: rows, polarity }: Run) {
    if (length < rows * MIN_ASPECT || rows === height) return;
    const first = y * width + x;
    const last = first + (rows - 1) * width;
    if (y > 0 && !contrastingRow(first, first - width, length, polarity)) return;
    if (y + rows < height && !contrastingRow(last, last + width, length, polarity)) return;
    // Keep the widest candidates so incidental small features do not fill the picker.
    const index = candidates.findIndex(candidate => candidate.width < length);
    if (index >= 0) candidates.splice(index, 0, { x, y, width: length, height: rows });
    else if (candidates.length < MAX_CANDIDATES) candidates.push({ x, y, width: length, height: rows });
    if (candidates.length > MAX_CANDIDATES) candidates.pop();
  }

  let previous = new Map<number, Run>();
  for (let y = 0; y < height; y++) {
    const current = new Map<number, Run>();
    const row = y * width;
    for (let start = 0, end = 0; start < width; start = end) {
      const first = row + start;
      let min = luminance[first];
      let max = min;
      let solid = opaque(first);
      for (end = start + 1; end < width; end++) {
        const index = row + end;
        const value = luminance[index];
        if (Math.abs(value - luminance[index - 1]) >= MIN_CONTRAST) break;
        min = Math.min(min, value);
        max = Math.max(max, value);
        solid = solid && opaque(index);
      }
      const length = end - start;
      if (length < MIN_WIDTH || length === width || !solid || max - min > MAX_VARIATION) continue;

      const last = row + end - 1;
      const left = start > 0 ? luminance[first] - luminance[first - 1] : 0;
      const right = end < width ? luminance[last] - luminance[last + 1] : 0;
      const polarity = Math.sign(left || right);
      if (start > 0 && (!opaque(first - 1) || left * polarity < MIN_CONTRAST)) continue;
      if (end < width && (!opaque(last + 1) || right * polarity < MIN_CONTRAST)) continue;

      const run = previous.get(start);
      if (run && run.width === length && run.polarity === polarity) {
        run.height++;
        current.set(start, run);
        previous.delete(start);
      } else {
        current.set(start, { x: start, y, width: length, height: 1, polarity });
      }
    }
    for (const run of previous.values()) finish(run);
    previous = current;
  }
  for (const run of previous.values()) finish(run);
  return candidates.sort((a, b) => a.y - b.y || a.x - b.x);
}

export function calibrationFromScaleBar(length: string, unit: ScaleBarUnit, width: number, maxAreaPixels: number): number | null {
  const printed = parseCalibration(length);
  if (printed === null || !Number.isFinite(printed) || !Number.isSafeInteger(width)
      || !Number.isSafeInteger(maxAreaPixels) || width < 1 || width > MAX_PIXELS || width > maxAreaPixels) return null;
  const scale = printed * (unit === 'µm' ? 1000 : 1) / width;
  return calibratedArea(1, scale) === null || calibratedArea(maxAreaPixels, scale) === null ? null : scale;
}
