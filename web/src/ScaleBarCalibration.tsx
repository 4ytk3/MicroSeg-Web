import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { Copy } from './copy';
import type { EditorState } from './polygon';
import type { Preview } from './preview';
import { calibrationFromScaleBar, detectScaleBars, type ScaleBar, type ScaleBarUnit } from './scaleBar';

type Props = {
  id: string;
  t: Copy;
  lang: string;
  image: Preview;
  source: RefObject<HTMLImageElement | null>;
  editor: EditorState;
  scope: string;
  disabled: boolean;
  current: () => boolean;
  apply: (expected: EditorState, scale: number) => void;
};

type Review = {
  editor: EditorState;
  scope: string;
  candidates: ScaleBar[] | null;
  selected: number | null;
  length: string;
  unit: ScaleBarUnit;
};

function readCandidates(image: Preview, source: HTMLImageElement | null) {
  if (!source?.complete || source.currentSrc !== image.url
      || source.naturalWidth !== image.width || source.naturalHeight !== image.height) return null;
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  try {
    const context = canvas.getContext('2d');
    if (!context) return null;
    context.drawImage(source, 0, 0);
    return detectScaleBars(context.getImageData(0, 0, image.width, image.height));
  } catch {
    return null;
  } finally {
    canvas.width = canvas.height = 0;
  }
}

export function ScaleBarCalibration({ id, t, lang, image, source, editor, scope, disabled, current, apply }: Props) {
  const [review, setReview] = useState<Review | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const choice = useRef<HTMLSelectElement>(null);
  const length = useRef<HTMLInputElement>(null);
  const group = `scale-bar-${id}`;
  if (review && (review.editor !== editor || review.scope !== scope || disabled)) setReview(null);

  const candidates = review?.candidates;
  const selected = review?.selected ?? null;
  const candidate = selected === null ? undefined : candidates?.[selected];
  const includedPixels = candidate ? editor.polygons.reduce((sum, item) => sum + (item.excluded ? 0 : item.pixels), 0) : 0;
  const scale = review && candidate
    ? calibrationFromScaleBar(review.length, review.unit, candidate.width, Math.max(image.width * image.height, includedPixels)) : null;
  const invalid = !!review?.length.trim() && scale === null;
  const formattedScale = scale === null ? '—' : `${new Intl.NumberFormat(lang, {
    maximumSignificantDigits: 10,
    notation: scale < 1e-4 || scale >= 1e9 ? 'scientific' : 'standard',
  }).format(scale)} nm/px`;

  useLayoutEffect(() => {
    if (candidates?.length) (choice.current ?? length.current)?.focus();
  }, [candidates]);

  function cancel() {
    setReview(null);
    trigger.current?.focus();
  }

  function detect() {
    if (review) {
      cancel();
      return;
    }
    if (disabled || !current()) return;
    const found = readCandidates(image, source.current);
    setReview({ editor, scope, candidates: found, selected: found?.length === 1 ? 0 : null, length: '', unit: 'nm' });
  }

  return <div className="scale-bar" onKeyDown={event => {
    if (!review || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    cancel();
  }}>
    <button type="button" ref={trigger} disabled={disabled} aria-expanded={!!review} aria-controls={group}
      onClick={detect}>{t.scaleBarDetect}</button>
    <div id={group} className="scale-bar-review" role="group" aria-label={t.scaleBarCalibration} hidden={!review}>
      {review && <>
        {candidates?.length ? <>
          <svg className="scale-bar-preview" aria-hidden="true" viewBox={`0 0 ${image.width} ${image.height}`}>
            <image href={image.url} width={image.width} height={image.height} />
            {candidates.map(({ x, y, width, height }, index) => <rect key={index}
              x={x} y={y} width={width} height={height} data-selected={selected === index} />)}
          </svg>
          {candidates.length === 1
            ? <p role="status">{t.scaleBarPosition(candidates[0].width, candidates[0].x, candidates[0].y)}</p>
            : <label>{t.scaleBarCandidate}
              <select ref={choice} value={selected ?? ''} onChange={event => {
                const value = event.currentTarget.value;
                setReview({ ...review, selected: value === '' ? null : Number(value), length: '' });
              }}>
                <option value="">{t.scaleBarChoose}</option>
                {candidates.map(({ width, x, y }, index) => <option key={index} value={index}>
                  {t.scaleBarPosition(width, x, y)}
                </option>)}
              </select>
            </label>}
          <div className="scale-bar-length">
            <label>{t.scaleBarLength}
              <input ref={length} type="text" inputMode="decimal" autoComplete="off" spellCheck={false}
                disabled={!candidate} value={review.length} aria-invalid={invalid}
                aria-describedby={invalid ? `${group}-invalid` : undefined}
                onChange={event => setReview({ ...review, length: event.currentTarget.value })} />
            </label>
            <label>{t.scaleBarUnit}
              <select value={review.unit} disabled={!candidate}
                onChange={event => setReview({ ...review, unit: event.currentTarget.value === 'µm' ? 'µm' : 'nm' })}>
                <option value="nm">nm</option>
                <option value="µm">µm</option>
              </select>
            </label>
          </div>
          <output aria-label={t.scaleBarPreview}>{formattedScale}</output>
          {invalid && <p id={`${group}-invalid`} className="error" role="status">{t.scaleBarLengthError}</p>}
        </> : <p role="status">{candidates ? t.scaleBarNone : t.scaleBarReadError}</p>}
        <div className="scale-bar-actions">
          {candidates?.length ? <button type="button" disabled={scale === null} onClick={() => {
            if (scale !== null && !disabled && current()) apply(review.editor, scale);
            cancel();
          }}>{t.scaleBarApply}</button> : null}
          <button type="button" onClick={cancel}>{t.cancel}</button>
        </div>
      </>}
    </div>
  </div>;
}
