import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { excelWorkbook, ExcelLimitError } from './excel';
import { canExportImageJRoi, encodeImageJRoi } from './imagej';
import { particleGraph } from './particleGraphs';
import { particleReport, type ReportConditions } from './particleReport';
import type { ParticleSizeDistribution } from './particleStatistics';
import type { Sample } from './particleSamples';
import { parseCalibration, type Annotation } from './polygon';
import { downloadFile, downloadPolygonFile, MaskSizeError, polygonMask, scaleImage } from './polygonDownload';
import { polygonCsv } from './polygonExport';
import type { Preview } from './preview';
import { presentationBar } from './scaleBar';
import './polygonExports.css';

const labels = {
  ja: {
    graphs: 'グラフを保存',
    report: '解析レポートを保存 (HTML)',
    reportHint: '現在の画像の解析条件と粒径分布を印刷用に保存',
    graphDownload: (format: string) => `粒径分布を ${format} で保存`,
    csv: '集計対象の CSV',
    excel: '計測と統計の Excel (.xlsx)',
    limit: 'Excel の数値または容量の範囲を超えています。CSV をご利用ください。',
    mask: '選択中のマスク PNG',
    roi: '選択中のポリゴン (.roi)',
    scale: 'スケールバー付き PNG',
    scaleHint: '未調整のプレビューの右下に追加',
    scaleRequired: '有効な校正と 128 × 80 px 以上の画像が必要です。',
    maskFor: (name: string) => `${name} のマスク PNG をダウンロード`,
    error: 'ダウンロードを準備できませんでした。',
    size: 'マスク PNG は 1,600 万画素、各辺 16,384 px までです。',
  },
  en: {
    graphs: 'Save graphs',
    report: 'Save analysis report (HTML)',
    reportHint: 'Save printable analysis conditions and particle sizes for the current image only',
    graphDownload: (format: string) => `Download particle distribution as ${format}`,
    csv: 'Included objects CSV',
    excel: 'Excel workbook (.xlsx)',
    limit: 'Outside Excel’s numeric or size limits. Use CSV instead.',
    mask: 'Selected mask PNG',
    roi: 'Selected polygon (.roi)',
    scale: 'PNG with scale bar',
    scaleHint: 'Added at bottom right on the unadjusted preview',
    scaleRequired: 'Requires valid calibration and an image of at least 128 × 80 px.',
    maskFor: (name: string) => `Download mask PNG for ${name}`,
    error: 'Could not prepare the download.',
    size: 'Mask PNGs are limited to 16 million pixels and 16,384 px per side.',
  },
};

type ExportProps = { field: string; lang: string; disabled: boolean };

type ButtonProps = {
  label: string;
  accessibleName?: string;
  hint?: string;
  disabled: boolean;
  text: typeof labels.en;
  run: () => void | Promise<void>;
};

function ExportButton({ label, accessibleName, hint, disabled, text, run }: ButtonProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'size' | 'limit' | 'error' | null>(null);

  async function start() {
    setError(null);
    try {
      const pending = run();
      if (pending) {
        setBusy(true);
        await pending;
      }
    } catch (failure) {
      setError(failure instanceof MaskSizeError ? 'size' : failure instanceof ExcelLimitError ? 'limit' : 'error');
    } finally {
      setBusy(false);
    }
  }

  return <div className="polygon-export-control">
    <button type="button" aria-label={accessibleName} title={hint} aria-description={hint} aria-busy={busy} disabled={disabled || busy}
      onClick={() => void start()}>{label}</button>
    {error && <span className="polygon-export-error" role="alert">{text[error]}</span>}
  </div>;
}

export function GraphExports({ field, lang, disabled, distribution }: ExportProps & {
  distribution: ParticleSizeDistribution;
}) {
  const text = labels[lang === 'ja' ? 'ja' : 'en'];
  return <div className="statistics-toolbar graph-exports" role="group" aria-label={text.graphs}>
    <span>{text.graphs}</span>
    {(['svg', 'pdf'] as const).map(format =>
      <ExportButton key={format} label={format.toUpperCase()} accessibleName={text.graphDownload(format.toUpperCase())}
        text={text} disabled={disabled} run={() => downloadPolygonFile(particleGraph(distribution, format), field, undefined, format)} />
    )}
  </div>;
}

export function ReportExport({ disabled, distribution, ...conditions }: ReportConditions & {
  disabled: boolean;
  distribution: ParticleSizeDistribution;
}) {
  const text = labels[conditions.lang === 'ja' ? 'ja' : 'en'];
  return <ExportButton label={text.report} hint={text.reportHint} text={text} disabled={disabled}
    run={() => downloadFile(particleReport(distribution, conditions), 'microseg-particle-report.html')} />;
}

export function ScaleImageExport({ field, lang, disabled, image, source, calibration, current }: ExportProps & {
  image: Preview;
  source: RefObject<HTMLImageElement | null>;
  calibration: string;
  current: () => boolean;
}) {
  const text = labels[lang === 'ja' ? 'ja' : 'en'];
  const scale = parseCalibration(calibration);
  const bar = presentationBar(image.width, image.height, scale);
  const revision = useRef(0);
  // Discard a delayed encoder even if the user switches back to the same calibration.
  useLayoutEffect(() => () => { revision.current++; }, [image, calibration, disabled]);

  return <ExportButton label={text.scale} text={text} disabled={disabled || !bar}
    hint={bar ? `${bar.label} · ${text.scaleHint}` : text.scaleRequired}
    run={async () => {
      if (!bar || !current()) return;
      const started = revision.current;
      const png = await scaleImage(image, source.current, scale);
      if (revision.current === started && current()) downloadPolygonFile(png, field, undefined, 'scale');
    }} />;
}

export function MeasurementExports({ field, lang, disabled, sample }: ExportProps & { sample: Sample }) {
  const text = labels[lang === 'ja' ? 'ja' : 'en'];
  return <>
    <ExportButton label={text.csv} text={text} disabled={disabled} run={() => {
      const csv = new Blob([polygonCsv(sample.polygons, parseCalibration(sample.calibration))], { type: 'text/csv;charset=utf-8' });
      downloadPolygonFile(csv, field);
    }} />
    <ExportButton key={sample.calibration} label={text.excel} text={text} disabled={disabled} run={() => {
      const workbook = new Blob([excelWorkbook(sample)], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      downloadPolygonFile(workbook, field, undefined, 'xlsx');
    }} />
  </>;
}

export function ImageJExport({ field, lang, disabled, polygon, width, height }: ExportProps & {
  polygon?: Annotation;
  width: number;
  height: number;
}) {
  const text = labels[lang === 'ja' ? 'ja' : 'en'];
  const image = { width, height };
  return <ExportButton label={text.roi} text={text} disabled={disabled || !canExportImageJRoi(polygon, image)}
    run={() => {
      if (!polygon) return;
      const blob = new Blob([encodeImageJRoi(polygon, image)], { type: 'application/octet-stream' });
      downloadPolygonFile(blob, field, polygon.id, 'roi');
    }} />;
}

export function PolygonMaskExport({ field, lang, disabled, polygon, name, width, height }: ExportProps & {
  polygon?: Annotation;
  name?: string;
  width: number;
  height: number;
}) {
  const text = labels[lang === 'ja' ? 'ja' : 'en'];
  return <ExportButton label={text.mask} accessibleName={name ? text.maskFor(name) : undefined} text={text} disabled={disabled || !polygon}
    run={async () => {
      if (!polygon) return;
      const mask = await polygonMask(polygon, width, height);
      downloadPolygonFile(mask, field, polygon.id);
    }} />;
}
