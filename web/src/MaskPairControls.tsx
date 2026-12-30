import { useRef } from 'react';
import type { Copy } from './copy';
import { canApplyMaskPair, type MaskPairOperation, type MaskPairPreview } from './maskPairs';
import type { MaskAnnotation } from './polygon';

type Props = {
  t: Copy;
  lang: string;
  selected: MaskAnnotation;
  options: MaskAnnotation[];
  other?: MaskAnnotation;
  choose: (id: number | null) => void;
  enabled: boolean;
  pair: MaskPairPreview | null;
  limit: boolean;
  preview: () => void;
  apply: (operation: MaskPairOperation) => boolean;
};

export function MaskPairControls({ t, lang, selected, options, other, choose, enabled, pair, limit, preview, apply }: Props) {
  const chooser = useRef<HTMLSelectElement>(null);
  const { format } = new Intl.NumberFormat(lang);
  const name = (id: number) => `${t.mask} ${format(id)}`;
  const mismatch = pair && pair.selected.excluded !== pair.other.excluded;

  function commit(operation: MaskPairOperation) {
    if (apply(operation) && (operation === 'subtract' || options.length > 1)) {
      chooser.current?.focus({ preventScroll: true });
    }
  }

  return <div className="editor-tools mask-pair-tools" role="group" aria-label={t.maskPair}>
    <label>
      {t.pairChoose(name(selected.id))}
      <select ref={chooser} value={other?.id ?? ''} disabled={!enabled}
        onChange={event => choose(Number(event.currentTarget.value) || null)}>
        <option value="">{t.pairPlaceholder}</option>
        {options.map(item => <option key={item.id} value={item.id}>{name(item.id)}</option>)}
      </select>
    </label>
    <button type="button" disabled={!enabled || !other} aria-pressed={!!pair} onClick={preview}>{t.pairPreview}</button>
    {pair && <>
      <div className="drawing-help" role="status">
        <div>{t.pairOverlap(format(pair.overlap?.pixelCount ?? 0))}{pair.touching && ` · ${t.pairTouching}`}</div>
        <div>{t.pairUnion(format(pair.unionCount))} · {t.pairDifference(format(pair.subtractCount))}</div>
        {mismatch ? <div>{t.pairExclusion}</div> : <>
          {!pair.overlap && !pair.touching && <div>{t.pairDisjoint}</div>}
          {pair.overlap && pair.subtractCount === 0 && <div>{t.pairEmpty(name(selected.id))}</div>}
        </>}
      </div>
      <button type="button" disabled={!canApplyMaskPair(pair, 'merge')} onClick={() => commit('merge')}>
        {t.pairMerge(name(pair.selected.id), name(pair.other.id))}
      </button>
      <button type="button" disabled={!canApplyMaskPair(pair, 'subtract')} onClick={() => commit('subtract')}>
        {t.pairSubtract(name(pair.selected.id))}
      </button>
    </>}
    {limit && <p className="drawing-help error" role="status">{t.pairLimit}</p>}
  </div>;
}
