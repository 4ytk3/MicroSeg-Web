import { maskSizeSupported } from './polygonExport.ts';

export type MaskWire = {
  width: number;
  height: number;
  data: string;
};

export type BinaryMask = {
  width: number;
  height: number;
  pixels: Uint8Array;
  pixelCount: number;
};

function pixelLength(width: unknown, height: unknown): number {
  if (typeof width !== 'number' || typeof height !== 'number' || !maskSizeSupported(width, height)) {
    throw new TypeError('Invalid mask dimensions');
  }
  return width * height;
}

export function encodeMask(pixels: Uint8Array, width: number, height: number): MaskWire {
  const length = pixelLength(width, height);
  if (!(pixels instanceof Uint8Array) || pixels.length !== length) {
    throw new TypeError('Mask must contain exactly one byte per pixel');
  }

  const packed = new Uint8Array(Math.ceil(length / 8));
  for (let index = 0; index < length; index++) {
    const pixel = pixels[index];
    if (pixel !== 0 && pixel !== 1) throw new TypeError('Mask pixels must be 0 or 1');
    if (pixel === 1) packed[index >> 3] |= 0x80 >> (index & 7);
  }

  // Bound the number of arguments passed to fromCharCode.
  const chunkSize = 8192;
  let bytes = '';
  for (let start = 0; start < packed.length; start += chunkSize) {
    bytes += String.fromCharCode(...packed.subarray(start, start + chunkSize));
  }
  return { width, height, data: btoa(bytes) };
}

export function decodeMask(wire: unknown, expectedWidth: number, expectedHeight: number): BinaryMask {
  const length = pixelLength(expectedWidth, expectedHeight);
  if (typeof wire !== 'object' || wire === null || Array.isArray(wire)
    || !('width' in wire && 'height' in wire && 'data' in wire)
    || Object.keys(wire).length !== 3
    || !['width', 'height', 'data'].every(key => Object.hasOwn(wire, key))) {
    throw new TypeError('Mask wire must contain width, height and data');
  }
  const { width, height, data } = wire;
  if (width !== expectedWidth || height !== expectedHeight) {
    throw new TypeError('Mask dimensions must match the original image');
  }

  const packedLength = Math.ceil(length / 8);
  if (typeof data !== 'string' || data.length !== 4 * Math.ceil(packedLength / 3)) {
    throw new TypeError('Invalid base64 mask length');
  }
  let packed: string;
  try {
    packed = atob(data);
  } catch {
    throw new TypeError('Invalid base64 mask data');
  }
  if (packed.length !== packedLength || btoa(packed) !== data) {
    throw new TypeError('Mask data must be canonical base64 of the expected byte length');
  }

  const unusedBits = (8 - length % 8) % 8;
  if (packed.charCodeAt(packedLength - 1) & ((1 << unusedBits) - 1)) {
    throw new TypeError('Unused mask bits must be zero');
  }

  const pixels = new Uint8Array(length);
  let pixelCount = 0;
  for (let index = 0; index < length; index++) {
    const pixel = (packed.charCodeAt(index >> 3) >> (7 - (index & 7))) & 1;
    pixels[index] = pixel;
    pixelCount += pixel;
  }
  return { width, height, pixels, pixelCount };
}
