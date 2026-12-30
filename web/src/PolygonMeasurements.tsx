import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { IconButton } from './IconButton';
import type { Copy } from './copy';
import { ParticleStatisticsPanel, type StatisticsControls } from './ParticleStatisticsPanel';
import { editPolygons, removeAnnotation, parseCalibration, type EditorState, type Annotation } from './polygon';
import { calibratedArea } from './polygonExport';
import { ImageJImport } from './ImageJImport';
import { ImageJExport, MeasurementExports, PolygonMaskExport } from './PolygonExports';

type Props = {
  id: string;
  t: Copy;
  lang: string;
  editor: EditorState;
  polygons: Annotation[];
  width: number;
  height: number;
  hidden: ReadonlySet<number>;
  statistics: StatisticsControls;
  scaleBar: ReactNode;
  scaleImage: ReactNode;
  inspectorEdit: { scope: string; disabled: boolean; current: () => boolean };
  toggleVisibility: (id: number) => void;
  change: (update: (editor: EditorState) => EditorState) => void;
};

export function PolygonMeasurements({ id, t, lang, editor, polygons, width, height, change, hidden, toggleVisibility, statistics, scaleBar, scaleImage, inspectorEdit }: Props) {
  const exportButton = useRef<HTMLButtonElement>(null);
  const exportMenu = useRef<HTMLDivElement>(null);
  const focusAfterDelete = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    focusAfterDelete.current?.focus();
    focusAfterDelete.current = null;
  }, [editor.polygons]);
  useLayoutEffect(() => {
    // Updated measurements can move the export trigger outside the inspector scrollport.
    exportMenu.current?.hidePopover?.();
  }, [editor.calibration]);

  const calibration = parseCalibration(editor.calibration);
  const invalidCalibration = Number.isNaN(calibration);
  const number = new Intl.NumberFormat(lang, { maximumSignificantDigits: 10 });
  const scientific = new Intl.NumberFormat(lang, { notation: 'scientific', maximumSignificantDigits: 6 });
  const count = new Intl.NumberFormat(lang);
  const included = polygons.filter(polygon => !polygon.excluded);
  const total = included.reduce((sum, polygon) => sum + polygon.pixels, 0);
  const drawing = editor.draft !== null;
  const selected = polygons.find(polygon => polygon.id === editor.selected);
  const committedSelection = editor.polygons.find(polygon => polygon.id === editor.selected);
  const annotationName = (polygon: Annotation) => `${'mask' in polygon ? t.mask : t.polygon} ${count.format(polygon.id)}`;

  function area(pixels: number) {
    if (calibration === null) return `${count.format(pixels)} px²`;
    if (invalidCalibration) return "—";
    const converted = calibratedArea(pixels, calibration);
    if (converted === null) {
      return t.areaUnavailable;
    }
    const format = converted >= 1e9 || (converted > 0 && converted < 1e-4) ? scientific : number;
    return `${format.format(converted)} nm²`;
  }

  return (
    <div className="measurements">
      {selected && <div className="selection-measurement">
        <span>{annotationName(selected)} · {t.area}</span>
        <div className="measure-values">
          <strong>{area(selected.pixels)}</strong>
          {calibration !== null && <span>{count.format(selected.pixels)} {t.pixels}</span>}
        </div>
      </div>}
      <div className="measurement-summary">
        <label className="calibration">
          {t.calibration}
          <input type="text" inputMode="decimal" autoComplete="off" spellCheck={false}
            value={editor.calibration} aria-invalid={invalidCalibration}
            aria-describedby={invalidCalibration ? `calibration-error-${id}` : undefined}
            onChange={event => {
              const calibration = event.currentTarget.value;
              change(old => ({ ...old, calibration }));
            }} />
        </label>
        {scaleBar}
        <div className="measure-values" role="group" aria-label={t.includedTotal}>
          <strong>{t.includedTotal}</strong>
          <span>{count.format(included.length)}/{count.format(polygons.length)}</span>
          <span>{count.format(total)} {t.pixels}</span>
          {calibration !== null && <span>{area(total)}</span>}
        </div>
        {invalidCalibration && <span id={`calibration-error-${id}`} className="error">{t.calibrationError}</span>}
      </div>
      <div className="statistics-disclosure">
        <button type="button" id={`statistics-toggle-${id}`} aria-expanded={statistics.open} aria-controls={`statistics-${id}`}
          onClick={statistics.toggle}>{t.statistics}</button>
      </div>
      <div id={`statistics-${id}`} role="region" aria-labelledby={`statistics-toggle-${id}`} hidden={!statistics.open}>
        {statistics.distribution && <ParticleStatisticsPanel t={t} lang={lang} width={width} height={height}
          field={id} graphDisabled={inspectorEdit.disabled} annotations={editor.polygons} hidden={hidden}
          scale={calibration} selected={committedSelection} distribution={statistics.distribution}
          setWeighting={statistics.setWeighting} activeBin={statistics.activeBin} setBin={statistics.setBin}
          canHighlight={statistics.canHighlight} />}
      </div>
      {polygons.length > 0 && <ul className="polygon-list" aria-label={polygons.some(item => 'mask' in item) ? t.annotations : t.polygons}>
        {polygons.map(polygon => {
          const name = annotationName(polygon);
          const value = area(polygon.pixels);
          const actions = `object-actions-${id}-${polygon.id}`;
          const highlighted = statistics.highlighted?.has(polygon.id);
          const description = [value, polygon.excluded && t.excluded, highlighted && t.inHighlightedBin].filter(Boolean).join(' · ');
          return <li key={polygon.id} data-selected={editor.selected === polygon.id}
            data-statistics-highlight={highlighted || undefined}>
            <div className="polygon-row" role="group" aria-label={name}>
              <button className="object-select" aria-label={name}
                aria-description={description}
                aria-pressed={editor.selected === polygon.id} disabled={drawing}
                onClick={() => change(old => ({ ...old, selected: polygon.id }))}>
                <span>{name}</span>
                {polygon.excluded && <small>{t.excluded}</small>}
                <span className="object-area">{value}</span>
              </button>
              <IconButton icon={hidden.has(polygon.id) ? 'hidden' : 'overlay'} label={t.showObject(name)}
                aria-pressed={!hidden.has(polygon.id)} disabled={drawing}
                onClick={() => toggleVisibility(polygon.id)} />
              <IconButton icon="more" label={t.objectActions(name)} popoverTarget={actions} disabled={drawing} />
              <div id={actions} className="control-popover" popover="auto" role="group" aria-label={t.objectActions(name)}>
                <button disabled={drawing} popoverTarget={actions} popoverTargetAction="hide"
                  onClick={() => change(old => editPolygons(old, old.polygons.map(item =>
                    item.id === polygon.id ? { ...item, excluded: !item.excluded } : item)))}>
                  {polygon.excluded ? t.reinclude : t.exclude}
                </button>
                <button disabled={drawing} onClick={event => {
                  const row = event.currentTarget.closest('li');
                  const neighbor = row?.nextElementSibling ?? row?.previousElementSibling;
                  focusAfterDelete.current = neighbor?.querySelector<HTMLButtonElement>('.object-select') ?? exportButton.current;
                  event.currentTarget.closest<HTMLElement>('[popover]')?.hidePopover();
                  change(old => removeAnnotation(old, polygon.id));
                }}>{t.remove}</button>
              </div>
            </div>
          </li>;
        })}
      </ul>}
      <div className="export-actions">
        <button ref={exportButton} popoverTarget={`exports-${id}`}>{t.export}</button>
        <div ref={exportMenu} id={`exports-${id}`} className="control-popover" popover="auto" role="group" aria-label={t.export}>
          <MeasurementExports field={id} lang={lang} disabled={drawing || included.length === 0}
            sample={{ polygons: editor.polygons, calibration: editor.calibration, hidden }} />
          <PolygonMaskExport key={selected?.id} field={id} lang={lang} disabled={drawing}
            polygon={committedSelection}
            name={selected ? annotationName(selected) : undefined} width={width} height={height} />
          <ImageJExport key={`roi-${selected?.id}`} field={id} lang={lang} disabled={inspectorEdit.disabled}
            polygon={committedSelection} width={width} height={height} />
          {scaleImage}
        </div>
        <ImageJImport key={inspectorEdit.scope} t={t} editor={editor} width={width} height={height}
          disabled={inspectorEdit.disabled} current={inspectorEdit.current} change={change} />
      </div>
    </div>
  );
}
