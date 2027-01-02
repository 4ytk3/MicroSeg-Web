import { useLayoutEffect, useRef, useState } from 'react';
import { Pane } from '../Pane.tsx';
import { copy } from '../copy.ts';
import { ORIGINAL_DISPLAY } from '../displayAdjustments.ts';
import { parseCalibration, removeAnnotation, type EditorState } from '../polygon.ts';
import { downloadPolygonFile, polygonMask } from '../polygonDownload.ts';
import { calibratedArea, maskSizeSupported, polygonCsv } from '../polygonExport.ts';
import { canAcceptMask } from '../session.ts';
import { FIT } from '../transform.ts';
import type { Language } from './messages.ts';
import type { OpenProject } from './projects.ts';
import type { Proposal } from './proposals.ts';
import { workspaceMessages } from './workspaceMessages.ts';

const hidden = new Set<number>();
const noop = () => {};
const noSuggestion = () => false;

type Props = {
  project: OpenProject;
  language: Language;
  busy: boolean;
  active: () => boolean;
  change: (editor: EditorState) => void;
  review?: Proposal & { index: number };
  choose: (index: number) => void;
  apply: () => void;
  dismiss: () => void;
  geometry: boolean;
  setGeometry: (editing: boolean) => void;
};

export function Editor({ project, language, busy, active, change, geometry, setGeometry, review, choose, apply, dismiss }: Props) {
  const { image, editor, summary } = project;
  const labels = copy[language];
  const t = workspaceMessages[language];
  const [rail, setRail] = useState<HTMLDivElement | null>(null);
  const [view, setView] = useState(FIT);
  const space = useRef(null);
  const editable = summary.is_owner && !busy;
  const first = useRef<HTMLButtonElement>(null);
  const candidate = summary.is_owner && !geometry && !editor.draft && review?.project === project
    ? review.masks[review.index] : undefined;
  const fits = !!candidate && canAcceptMask(image, editor);
  useLayoutEffect(() => { first.current?.focus(); }, [review?.id]);
  const scale = parseCalibration(editor.calibration);
  const invalid = Number.isNaN(scale);
  const [exportState, setExportState] = useState<'failed' | 'downloading'>();
  const selected = editor.polygons.find(item => item.id === editor.selected);
  const included = editor.polygons.filter(item => !item.excluded);
  const current = useRef<EditorState | null>(null);
  useLayoutEffect(() => {
    current.current = editor;
    return () => { current.current = null; };
  }, [editor]);

  async function download(mask: boolean) {
    setExportState('downloading');
    try {
      if (mask && selected) {
        const blob = await polygonMask(selected, image.width, image.height);
        if (current.current === editor && active()) downloadPolygonFile(blob, 'A', selected.id);
      } else if (!mask && active()) {
        downloadPolygonFile(new Blob([polygonCsv(editor.polygons, scale)], { type: 'text/csv;charset=utf-8' }), 'A');
      }
      setExportState(undefined);
    } catch {
      setExportState('failed');
    }
  }

  function area(pixels: number) {
    const nm = calibratedArea(pixels, scale);
    return <span>{pixels} px²{nm !== null && <> · {Number(nm.toPrecision(8))} nm²</>}</span>;
  }

  return <div className="lab-editor">
    {summary.is_owner && <div ref={setRail} inert={busy} />}
    <Pane lab labProposal={candidate} id="A" active rail={rail} inspector={null} inspectorVisible={false} revealInspector={noop}
      outlineSelectionEnabled={editable} compare={false} duplicateName={false} image={image}
      token={null} suggestionScope={summary.id} suggestionDisabled currentSuggestion={noSuggestion}
      view={view} update={setView} display={ORIGINAL_DISPLAY} setDisplay={noop}
      editor={editor} maskOpacity={100} setMaskOpacity={noop} maskScoreThreshold="" setMaskScoreThreshold={noop}
      hidden={hidden} toggleVisibility={noop} t={labels} lang={language} wheelMode="auto" heldSpace={space}
      activate={noop} open={noop} save={noop} load={noop} fileBusy={busy} fileFeedback={{}}
      geometryEditing={geometry} geometryActivity={setGeometry}
      changeEditor={update => { if (editable && active()) change(update(editor, { hidden, geometryEditing: geometry })); }} />
    {candidate && review && <div id="lab-proposal" className="lab-row" role="group" aria-label={labels.candidates}>
      <span>{labels.candidate} · {review.id.slice(0, 8)}</span>
      {review.masks.map((_, index) => <button key={index} data-candidate={index} ref={index === 0 ? first : undefined}
        aria-pressed={index === review.index} aria-label={labels.candidate + ' ' + (index + 1)}
        disabled={busy} onClick={() => choose(index)}>{index + 1}</button>)}
      <button id="lab-apply" className="primary" disabled={busy || !fits || !candidate.pixelCount}
        onClick={apply}>{labels.acceptMask}</button>
      <button id="lab-dismiss" disabled={busy} onClick={dismiss}>{labels.closeHelp}</button>
      {(!fits || !candidate.pixelCount) && <p role="status">{!fits ? labels.maskSessionLimit : t.emptyMask}</p>}
    </div>}
    {editor.draft && <p role="status">{labels.drawing}</p>}
    {image.bitDepth === 16 && <p>{labels.preview16}</p>}
    <div className="lab-row measurements">
      <label>{labels.calibration}
        <input id="lab-calibration" inputMode="decimal" autoComplete="off" readOnly={!summary.is_owner}
          disabled={busy} aria-invalid={invalid} value={editor.calibration}
          onChange={e => change({ ...editor, calibration: e.currentTarget.value })} />
      </label>
      {included.length > 0 && <div><p>{labels.includedTotal}</p>
        <strong>{area(included.reduce((sum, item) => sum + item.pixels, 0))}</strong></div>}
      <button id="lab-csv" disabled={!included.length || invalid || !!editor.draft || geometry || exportState === 'downloading'}
        onClick={() => download(false)}>{t.csv}</button>
    </div>
    {invalid && <p role="alert">{labels.calibrationError}</p>}
    {editor.polygons.length > 0 && <ul className="lab-list">
      {editor.polygons.map(item => <li key={item.id}>
        <button className="object-select" aria-pressed={item === selected} disabled={!!editor.draft || geometry || busy}
          onClick={() => change({ ...editor, selected: item.id, overlay: true })}>
          {'mask' in item ? labels.mask : labels.polygon} {item.id} {item.excluded && labels.excluded}
          {area(item.pixels)}
        </button>
        {item === selected && <>
          <button id="lab-png" disabled={!maskSizeSupported(image.width, image.height) || !!editor.draft || geometry || exportState === 'downloading'}
            onClick={() => download(true)}>{t.png}</button>
          {summary.is_owner && <button disabled={!editable || !!editor.draft || geometry}
            onClick={() => change(removeAnnotation(editor, item.id))}>{labels.remove}</button>}
        </>}
      </li>)}
    </ul>}
    {exportState && <p role={exportState === 'failed' ? 'alert' : 'status'}>{t[exportState]}</p>}
  </div>;
}
