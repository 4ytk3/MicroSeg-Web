import { useState } from 'react';
import { canExportImageJRoi, encodeImageJRoi } from './imagej';
import type { Annotation } from './polygon';
import { downloadPolygonFile, MaskSizeError, polygonMask } from './polygonDownload';
import { polygonCsv } from './polygonExport';
import './polygonExports.css';

const labels = {
  ja: {
    csv: '集計対象の CSV',
    mask: '選択中のマスク PNG',
    roi: '選択中のポリゴン (.roi)',
    maskFor: (name: string) => `${name} のマスク PNG をダウンロード`,
    error: 'ダウンロードを準備できませんでした。',
    size: 'マスク PNG は 1,600 万画素、各辺 16,384 px までです。',
  },
  en: {
    csv: 'Included objects CSV',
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
  const [error, setError] = useState<'size' | 'error' | null>(null);

  async function start() {
    setError(null);
    setBusy(true);
    try {
      await run();
    } catch (failure) {
      setError(failure instanceof MaskSizeError ? 'size' : 'error');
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

export function PolygonCsvExport({ field, lang, disabled, polygons, scale }: ExportProps & {
  polygons: Annotation[];
  scale: number | null;
}) {
  const text = labels[lang === 'ja' ? 'ja' : 'en'];
  return <ExportButton label={text.csv} text={text} disabled={disabled} run={() => {
    const csv = new Blob([polygonCsv(polygons, scale)], { type: 'text/csv;charset=utf-8' });
    downloadPolygonFile(csv, field);
  }} />;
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
