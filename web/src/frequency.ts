export type FrequencyMode = 'low' | 'high';
export type FrequencyRequest = {
  pixels: Pick<ImageData, 'data' | 'width' | 'height'>;
  mode: FrequencyMode;
  cutoff: number;
};

export const MAX_FREQUENCY_SIDE = 1024;

export function supportsFrequency(width: number, height: number) {
  return Number.isInteger(width) && width > 0 && width <= MAX_FREQUENCY_SIDE
    && Number.isInteger(height) && height > 0 && height <= MAX_FREQUENCY_SIDE;
}

// Gather each row or column in bit-reversed order. Keeping the butterfly
// passes contiguous avoids repeatedly stepping through the image by a full row.
function transformLines(real: Float64Array, imag: Float64Array, length: number, count: number,
  stride: number, lineStep: number, inverse: boolean) {
  const cos = new Float64Array(length / 2);
  const sin = new Float64Array(length / 2);
  for (let i = 0; i < cos.length; i++) {
    const angle = (inverse ? 2 : -2) * Math.PI * i / length;
    cos[i] = Math.cos(angle);
    sin[i] = Math.sin(angle);
  }
  const reversed = new Uint16Array(length);
  for (let i = 1; i < length; i++) {
    reversed[i] = (reversed[i >> 1] >> 1) | ((i & 1) * (length >> 1));
  }
  const r = new Float64Array(length);
  const im = new Float64Array(length);
  for (let line = 0; line < count; line++) {
    const start = line * lineStep;
    for (let i = 0; i < length; i++) {
      const index = start + i * stride;
      r[reversed[i]] = real[index];
      im[reversed[i]] = imag[index];
    }
    for (let block = 2; block <= length; block *= 2) {
      const half = block / 2;
      const step = length / block;
      for (let base = 0; base < length; base += block) {
        for (let j = 0; j < half; j++) {
          const a = base + j;
          const b = a + half;
          const c = cos[j * step];
          const s = sin[j * step];
          const re = c * r[b] - s * im[b];
          const imaginary = c * im[b] + s * r[b];
          r[b] = r[a] - re;
          im[b] = im[a] - imaginary;
          r[a] += re;
          im[a] += imaginary;
        }
      }
    }
    for (let i = 0; i < length; i++) {
      const index = start + i * stride;
      real[index] = r[i];
      imag[index] = im[i];
    }
  }
}

export function fft2d(real: Float64Array, imag: Float64Array, width: number, height: number, inverse: boolean) {
  if (!supportsFrequency(width, height) || (width & (width - 1)) || (height & (height - 1))
      || real.length !== width * height || imag.length !== real.length) throw new RangeError('Invalid FFT shape');
  transformLines(real, imag, width, height, 1, width, inverse);
  transformLines(real, imag, height, width, width, 1, inverse);
  if (inverse) {
    for (let i = 0; i < real.length; i++) {
      real[i] /= real.length;
      imag[i] /= real.length;
    }
  }
}

export function filterFrequency({ width, height, data }: FrequencyRequest['pixels'],
  mode: FrequencyMode, cutoff: number) {
  if (!supportsFrequency(width, height) || data.length !== 4 * width * height
      || (mode !== 'low' && mode !== 'high') || !(cutoff > 0 && cutoff <= 0.5)) {
    throw new RangeError('Invalid frequency preview');
  }
  const w = 2 ** Math.ceil(Math.log2(width));
  const h = 2 ** Math.ceil(Math.log2(height));
  const real = new Float64Array(w * h);
  const imag = new Float64Array(w * h);
  const output = data.slice();
  const high = mode === 'high';
  for (let channel = 0; channel < 3; channel++) {
    // Extend the last column and row, keeping the source pixel pitch.
    for (let y = 0; y < h; y++) {
      const row = Math.min(y, height - 1) * width;
      for (let x = 0; x < w; x++) {
        real[y * w + x] = data[(row + Math.min(x, width - 1)) * 4 + channel];
      }
    }
    imag.fill(0);
    fft2d(real, imag, w, h, false);
    for (let y = 0; y < h; y++) {
      const fy = Math.min(y, h - y) / h;
      for (let x = 0; x < w; x++) {
        const fx = Math.min(x, w - x) / w;
        const radiusSquared = fx * fx + fy * fy;
        if (high ? radiusSquared <= cutoff * cutoff : radiusSquared > cutoff * cutoff) {
          real[y * w + x] = imag[y * w + x] = 0;
        }
      }
    }
    fft2d(real, imag, w, h, true);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        output[(y * width + x) * 4 + channel] = Math.round(real[y * w + x] + (high ? 128 : 0));
      }
    }
  }
  return output;
}
