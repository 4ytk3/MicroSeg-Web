import { filterFrequency, type FrequencyRequest } from './frequency';

self.onmessage = ({ data }: MessageEvent<FrequencyRequest>) => {
  const result = filterFrequency(data.pixels, data.mode, data.cutoff);
  self.postMessage(result, { transfer: [result.buffer] });
};
