import { recordPredictedIou } from './maskConfidence.ts';
import { decodeMask } from './maskWire.ts';
import { maskSizeSupported } from './polygonExport.ts';
import { postOriginal, PreviewError, type Preview } from './preview.ts';

export const models = ['sam', 'sam2.1'] as const;
export const MAX_POINTS = 64;
export type Model = typeof models[number];
export type PromptPoint = [number, number, 0 | 1];
export type Box = [number, number, number, number];
export type Prompt = { model: Model; requestId: string; points: PromptPoint[]; box: Box | null };
type Source = Pick<Preview, 'file' | 'width' | 'height'>;

export function validPrompt({ model, requestId, points, box }: Prompt, { width, height }: Omit<Source, 'file'>) {
  return models.includes(model) && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(requestId)
    && points.length <= MAX_POINTS && (points.length > 0 || box !== null)
    && points.every(point => {
      const [x, y, label] = point;
      return point.length === 3 && Number.isInteger(x) && Number.isInteger(y)
        && x >= 0 && x < width && y >= 0 && y < height && (label === 0 || label === 1);
    })
    && (box === null || (box.length === 4 && box.every(Number.isInteger)
      && box[0] >= 0 && box[1] >= 0 && box[2] <= width && box[3] <= height
      && box[0] < box[2] && box[1] < box[3]));
}

export async function requestSuggestions(image: Source, token: string | null, prompt: Prompt,
  signal?: AbortSignal, send = fetch) {
  const { width, height } = image;
  if (!validPrompt(prompt, image) || !maskSizeSupported(width, height)) throw new PreviewError(422);
  const { model, requestId, points, box } = prompt;
  const response = await postOriginal('/api/images/suggest', image.file, token, signal, send,
    JSON.stringify({ model, requestId, points, box }));
  if (response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new TypeError('Expected suggestion JSON');
  }
  const result = await response.json();
  signal?.throwIfAborted();
  return decodeSuggestions(result, model, requestId, width, height);
}

export function decodeSuggestions(result: { model?: unknown; requestId?: unknown; masks?: unknown; predictedIous?: unknown },
  model: Model, requestId: string, width: number, height: number) {
  if (!result || result.model !== model || result.requestId !== requestId ||
    !Array.isArray(result.masks) || result.masks.length < 1 || result.masks.length > 3) {
    throw new TypeError('Invalid suggestion response');
  }
  const masks: unknown[] = result.masks;
  let scores: number[] | undefined;
  if (Object.hasOwn(result, 'predictedIous')) {
    const values: unknown = result.predictedIous;
    if (!Array.isArray(values) || values.length !== masks.length || !values.every(Number.isFinite)) {
      throw new TypeError('Invalid predicted IoU scores');
    }
    scores = values;
  }
  return masks.map((wire, index) => {
    const mask = decodeMask(wire, width, height);
    if (scores) recordPredictedIou(mask, scores[index]);
    return mask;
  });
}
