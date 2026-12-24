import type { Copy } from './copy';
import { editPolygons, parseCalibration, type EditorState, type Annotation } from './polygon';
import { calibratedArea } from './polygonExport';
import { PolygonCsvExport, PolygonMaskExport } from './PolygonExports';

type Props = {
  id: string;
  t: Copy;
  lang: string;
  editor: EditorState;
  polygons: Annotation[];
  width: number;
  height: number;
  change: (update: (editor: EditorState) => EditorState) => void;
};

export function PolygonMeasurements({ id, t, lang, editor, polygons, width, height, change }: Props) {
  const calibration = parseCalibration(editor.calibration);
  const invalidCalibration = Number.isNaN(calibration);
  const number = new Intl.NumberFormat(lang, { maximumSignificantDigits: 10 });
  const scientific = new Intl.NumberFormat(lang, { notation: 'scientific', maximumSignificantDigits: 6 });
  const count = new Intl.NumberFormat(lang);
  const included = polygons.filter(polygon => !polygon.excluded);
  const total = included.reduce((sum, polygon) => sum + polygon.pixels, 0);
  const drawing = editor.draft !== null;
  const selected = polygons.find(polygon => polygon.id === editor.selected);
  const annotationName = (polygon: Annotation) => `${'mask' in polygon ? t.mask : t.polygon} ${count.format(polygon.id)}`;

  function area(pixels: number) {
    if (calibration === null) return <span>{count.format(pixels)} px²</span>;
    if (invalidCalibration) return <span>—</span>;
    const converted = calibratedArea(pixels, calibration);
    if (converted === null) {
      return <span title={t.areaUnavailable}>{t.areaUnavailable}</span>;
    }
    const format = converted >= 1e9 || (converted > 0 && converted < 1e-4) ? scientific : number;
    return <span>{format.format(converted)} nm²</span>;
  }

  return (
    <div className="measurements">
      {selected && <div className="selection-measurement">
        <span>{annotationName(selected)} · {t.area}</span>
        <strong>{area(selected.pixels)}</strong>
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
        <div className="measure-values">
          <span>{t.included} {count.format(included.length)}/{count.format(polygons.length)}</span>
          <span>{count.format(total)} {t.pixels}</span>
          <span>{t.area} {area(total)}</span>
        </div>
        <PolygonCsvExport field={id} lang={lang} disabled={drawing || included.length === 0}
          polygons={editor.polygons} scale={calibration} />
        {invalidCalibration && <span id={`calibration-error-${id}`} className="error">{t.calibrationError}</span>}
      </div>
      {polygons.length > 0 && <ul className="polygon-list" aria-label={polygons.some(item => 'mask' in item) ? t.annotations : t.polygons}>
        {polygons.map((polygon, index) => {
          const name = annotationName(polygon);
          return <li key={polygon.id} data-selected={editor.selected === polygon.id}>
            <div className="polygon-row" role="group" aria-label={name}>
              <button aria-pressed={editor.selected === polygon.id} disabled={drawing}
                onClick={() => change(old => ({ ...old, selected: polygon.id }))}>{name}</button>
              <div className="measure-values">
                <span>{count.format(polygon.pixels)} {t.pixels}</span>
                {selected !== polygon && area(polygon.pixels)}
              </div>
              <div className="row-actions">
                <button aria-label={t.exclude} aria-pressed={polygon.excluded} disabled={drawing}
                  onClick={() => change(old => editPolygons(old, old.polygons.map(item =>
                    item.id === polygon.id ? { ...item, excluded: !item.excluded } : item)))}>
                  {polygon.excluded ? t.excluded : t.exclude}
                </button>
                <button disabled={drawing} onClick={() => change(old => editPolygons(old,
                  old.polygons.filter(item => item.id !== polygon.id),
                  old.selected === polygon.id ? null : old.selected))}>{t.remove}</button>
                <PolygonMaskExport field={id} lang={lang} disabled={drawing} polygon={editor.polygons[index]} name={name} width={width} height={height} />
              </div>
            </div>
          </li>;
        })}
      </ul>}
    </div>
  );
}
