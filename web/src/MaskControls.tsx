import type { Copy } from './copy';
import { predictedIou } from './maskConfidence';
import type { MaskMorphology } from './maskMorphology';
import { MAX_POINTS, models, type Model } from './suggest';
import type { MaskTool, useMaskTools } from './useMaskTools';

type Props = {
  id: string;
  t: Copy;
  tools: ReturnType<typeof useMaskTools>;
  disabled: boolean;
  splitActive: boolean;
  morphologyEnabled: boolean;
  morph: (operation: MaskMorphology) => void;
  expanded: boolean;
  supportsMasks: boolean;
  opacity: number;
  onOpacityChange: (opacity: number) => void;
  focusImage: () => void;
};

const morphology = ['dilate', 'erode', 'fillHoles'] as const;

export function MaskControls({ id, t, tools, disabled, splitActive, morphologyEnabled, morph, expanded, supportsMasks,
  opacity, onOpacityChange, focusImage }: Props) {
  const { tool, feedback, candidates, accepted, cursor } = tools;
  const messages = {
    sending: t.suggestSending, unavailable: t.suggestUnavailable, busy: t.suggestBusy,
    invalid: t.suggestInvalid, failed: t.suggestFailed, pointLimit: t.pointLimit,
  };
  const brush = tool === 'addPixel' || tool === 'removePixel';
  const busy = feedback === 'sending';
  const promptTools = ['positive', 'negative', 'box'] as const;
  const brushTools = ['addPixel', 'removePixel'] as const;

  function toolButton(mode: MaskTool) {
    return <button key={mode} disabled={splitActive} aria-pressed={tool === mode} onClick={() => {
      tools.chooseTool(tool === mode ? null : mode);
      if (tool !== mode) focusImage();
    }}>{t[mode]}</button>;
  }

  return <div className="mask-controls">
    <div className="editor-tools" role="group" aria-label={t.maskTools}>
      {supportsMasks && <label className="mask-opacity">
        <span>{t.maskOpacity}</span>
        <input type="range" min={25} max={100} step={5} value={opacity} aria-valuetext={`${opacity}%`}
          onChange={event => onOpacityChange(event.currentTarget.valueAsNumber)} />
        <span aria-hidden="true">{opacity}%</span>
      </label>}
      {tools.selected && !disabled && brushTools.map(toolButton)}
      {tools.selected && morphology.map(operation => <button type="button" key={operation} disabled={!morphologyEnabled}
        onClick={() => morph(operation)}>{t[operation]}</button>)}
      {brush && <button onClick={tools.cancel}>{t.stopBrush}</button>}
      {brush && <p className="drawing-help">{t.brushKeys}</p>}
      {!supportsMasks && <p className="drawing-help">{t.maskDimensions}</p>}
    </div>
    <div id={`suggest-${id}`} hidden={!expanded}>
      {expanded && <fieldset className="editor-tools suggestion-tools" disabled={disabled || splitActive || !supportsMasks}>
        <legend className="sr-only">{t.suggestTools}</legend>
        <label>{t.model} <select value={tools.model} onChange={event => tools.chooseModel(event.target.value as Model)}>
          {models.map(model => <option key={model} value={model}>{model === 'sam' ? 'SAM' : 'SAM 2.1'}</option>)}
        </select></label>
        {promptTools.map(toolButton)}
        <button disabled={!tools.canSuggest || busy || Boolean(tools.stroke)} onClick={() => void tools.suggest()}>{t.suggest}</button>
        <button onClick={tools.cancel}>{t.cancelSuggestion}</button>
        <p id={`mask-help-${id}`} className="drawing-help">{t.promptKeys}</p>
        <div className="drawing-help" role="status">
          {tools.points.length}/{MAX_POINTS} {t.promptPoints}
          {cursor && tool && ` · x ${cursor.x}, y ${cursor.y}`}
          {busy && ` · ${messages.sending}`}
          {tools.boxInProgress && ` · ${t.finishBox}`}
          {candidates.length > 0 && ` · ${candidates.length} ${t.candidates}`}
        </div>
        {feedback && !busy && <p className="drawing-help error" role="alert">{messages[feedback]}</p>}
        {candidates.length > 0 && <div className="candidate-controls" role="group" aria-label={t.candidates}>
          {candidates.map((mask, index) => {
            const score = predictedIou(mask);
            return <button key={index} aria-pressed={tools.candidate === index} onClick={() => tools.pickCandidate(index)}>
              {t.candidate} {index + 1} · {mask.pixelCount} {t.pixels}
              {score !== undefined && ` · ${t.predictedIou} ${score}`}
              {accepted.includes(index) && ` · ${t.accepted}`}
            </button>;
          })}
          <button aria-pressed={tools.show} onClick={() => tools.setShow(!tools.show)}>{t.showCandidate}</button>
          <button disabled={!tools.acceptanceFits || accepted.includes(tools.candidate)} onClick={tools.accept}>{t.acceptMask}</button>
        </div>}
        {candidates.length > 0 && !tools.acceptanceFits && <p className="drawing-help" role="status">{t.maskSessionLimit}</p>}
      </fieldset>}
    </div>
    {brush && cursor && <span className="sr-only" role="status">x {cursor.x}, y {cursor.y}</span>}
  </div>;
}
