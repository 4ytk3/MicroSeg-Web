import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { DisplayAdjustments } from './displayAdjustments';
import { supportsFrequency, type FrequencyRequest } from './frequency';
import type { Preview } from './preview';

export function useFrequencyPreview(image: Preview | undefined, { frequency, cutoff }: DisplayAdjustments,
  source: RefObject<HTMLImageElement | HTMLCanvasElement | null> | null) {
  const layer = useRef<HTMLCanvasElement>(null);
  const [status, setStatus] = useState<'off' | 'pending' | 'ready' | 'error'>('off');

  // Invalidate the old layer before paint. Only the active job may publish pixels.
  useLayoutEffect(() => {
    const canvas = layer.current;
    if (!image || frequency === 'off') {
      setStatus('off');
      return;
    }
    const { width, height } = image;
    if (!canvas || !supportsFrequency(width, height)) {
      setStatus('error');
      return;
    }
    const input = source?.current;
    setStatus('pending');
    let active = true;
    let worker: Worker | undefined;
    const timeout = window.setTimeout(fail, 30_000);

    function stop() {
      active = false;
      if (start !== null) window.clearTimeout(start);
      window.clearTimeout(timeout);
      worker?.terminate();
    }

    function fail() {
      if (!active) return;
      stop();
      setStatus('error');
    }

    // A null source means the denoised layer is still being prepared.
    const start = source && window.setTimeout(async () => {
      try {
        if (!input) return fail();
        if (input instanceof HTMLImageElement) await input.decode();
        if (!active) return;
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        if (!context) return fail();
        context.drawImage(input, 0, 0);
        const { data } = context.getImageData(0, 0, width, height);
        worker = new Worker(new URL('./frequency.worker.ts', import.meta.url), { type: 'module' });
        worker.onerror = event => {
          event.preventDefault();
          fail();
        };
        worker.onmessageerror = fail;
        worker.onmessage = ({ data }) => {
          if (!active) return;
          try {
            context.putImageData(new ImageData(data, width, height), 0, 0);
            stop();
            setStatus('ready');
          } catch {
            fail();
          }
        };
        const request: FrequencyRequest = { pixels: { width, height, data }, mode: frequency, cutoff };
        worker.postMessage(request, [data.buffer]);
      } catch {
        fail();
      }
    }, 150);

    return () => {
      stop();
      canvas.width = canvas.height = 0;
    };
  }, [image, source, frequency, cutoff]);

  return { layer, status };
}
