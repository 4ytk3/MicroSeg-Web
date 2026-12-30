import { useState } from 'react';
import { excelWorkbook, ExcelLimitError } from './excel';
import { canExportImageJRoi, encodeImageJRoi } from './imagej';
import type { Sample } from './particleSamples';
import { parseCalibration, type Annotation } from './polygon';
import { downloadPolygonFile, MaskSizeError, polygonMask } from './polygonDownload';
import { polygonCsv } from './polygonExport';
import './polygonExports.css';

const labels = {
  ja: {
    csv: '集計対象の CSV',
    excel: '計測と統計の Excel (.xlsx)',
    limit: 'Excel の数値または容量の範囲を超えています。CSV をご利用ください。',
    mask: '選択中のマスク PNG',
    roi: '選択中のポリゴン (.roi)',
    maskFor: (name: string) => `${name} のマスク PNG をダウンロード`,
    error: 'ダウンロードを準備できませんでした。',
    size: 'マスク PNG は 1,600 万画素、各辺 16,384 px までです。',
  },
  en: {
    csv: 'Included objects CSV',
    excel: 'Excel workbook (.xlsx)',
    limit: 'Outside Excel’s numeric or size limits. Use CSV instead.',
    mask: 'Selected mask PNG',
    roi: 'Selected polygon (.roi)',
    maskFor: (name: string) => `Download mask PNG for ${name}`,
    error: 'Could not prepare the download.',
    size: 'Mask PNGs are limited to 16 million pixels and 16,384 px per side.',
  },
};

type ExportProps = { field: string; lang: string; disabled: boolean };

type ButtonProps = {
  label: string;
  accessibleName?: string;
  disabled: boolean;
  text: typeof labels.en;
  run: () => void | Promise<void>;
};

function ExportButton({ label, accessibleName, disabled, text, run }: ButtonProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'size' | 'limit' | 'error' | null>(null);

  async function start() {
    setError(null);
    setBusy(true);
    try {
      await run();
    } catch (failure) {
      setError(failure instanceof MaskSizeError ? 'size' : failure instanceof ExcelLimitError ? 'limit' : 'error');
    } finally {
      setBusy(false);
    }
  }

  return <div className="polygon-export-control">
    <button type="button" aria-label={accessibleName} aria-busy={busy} disabled={disabled || busy}
      onClick={() => void start()}>{label}</button>
    {error && <span className="polygon-export-error" role="alert">{text[error]}</span>}
  </div>;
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
