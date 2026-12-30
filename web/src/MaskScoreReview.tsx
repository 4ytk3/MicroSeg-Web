import type { Copy } from './copy';
import { maskScoresBelow } from './maskConfidence';
import type { EditorState } from './polygon';

type Props = {
  id: string;
  t: Copy;
  editor: EditorState;
  disabled: boolean;
  threshold: string;
  setThreshold: (threshold: string) => void;
  select: (id: number) => void;
};

export function MaskScoreReview({ id, t, editor, disabled, threshold, setThreshold, select }: Props) {
  const matches = maskScoresBelow(editor.polygons, threshold === '' ? NaN : Number(threshold));
  const help = `mask-score-help-${id}`;
  return <details className="mask-score-review">
    <summary id={`mask-score-review-${id}`}>{t.maskScoreReview}</summary>
    <div role="group" aria-labelledby={`mask-score-review-${id}`}>
      <label>
        {t.maskScoreThreshold}
        <input type="number" step="any" value={threshold} aria-describedby={help}
          onChange={event => setThreshold(event.currentTarget.value)} />
      </label>
      <p id={help} className="drawing-help">{t.maskScoreHelp}</p>
      {matches.length === 0 ? <p className="drawing-help">{t.maskScoreEmpty}</p>
        : <ul>{matches.map(({ id, score }) => <li key={id}>
          <button type="button" disabled={disabled} aria-pressed={id === editor.selected} onClick={() => select(id)}>
            {t.mask} {id} · {t.predictedIou} {score}
          </button>
        </li>)}</ul>}
    </div>
  </details>;
}
