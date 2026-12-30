import type { BinaryMask } from './maskWire.ts';
import type { Annotation } from './polygon.ts';

// Editor history retains immutable mask versions. Only the original decoded
// version has a score, and loading a saved mask always creates a new object.
const scoresByMask = new WeakMap<BinaryMask, number>();

export function recordPredictedIou(mask: BinaryMask, score: number) {
  scoresByMask.set(mask, score);
}

export function predictedIou(mask: BinaryMask) {
  return scoresByMask.get(mask);
}

export function maskScoresBelow(annotations: readonly Annotation[], threshold: number) {
  if (!Number.isFinite(threshold)) return [];
  return annotations.flatMap(item => {
    const score = 'mask' in item ? predictedIou(item.mask) : undefined;
    return score !== undefined && score < threshold ? [{ id: item.id, score }] : [];
  });
}
