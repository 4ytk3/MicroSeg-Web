import { useState } from 'react';
import type { Annotation } from './polygon';
import { downloadPolygonFile, MaskSizeError, polygonMask } from './polygonDownload';
import { polygonCsv } from './polygonExport';
import './polygonExports.css';

const labels = {
  ja: {
    csv: 'CSV をダウンロード',
    mask: 'マスク PNG',
    maskFor: (name: string) => `${name} のマスク PNG をダウンロード`,
    error: 'ダウンロードを準備できませんでした。',
    size: 'マスク PNG は 1,600 万画素、各辺 16,384 px までです。',
  },
  en: {
    csv: 'Download CSV',
    mask: 'Mask PNG',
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
  run: (button: HTMLButtonElement) => void | Promise<void>;
};

function ExportButton({ label, accessibleName, disabled, text, run }: ButtonProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'size' | 'error' | null>(null);

  async function start(button: HTMLButtonElement) {
    setError(null);
    setBusy(true);
    try {
      await run(button);
    } catch (failure) {
      setError(failure instanceof MaskSizeError ? 'size' : 'error');
    } finally {
      setBusy(false);
    }
  }

  return <div className="polygon-export-control">
    <button type="button" aria-label={accessibleName} aria-busy={busy} disabled={disabled || busy}
      onClick={event => void start(event.currentTarget)}>{label}</button>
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

export function PolygonMaskExport({ field, lang, disabled, polygon, name }: ExportProps & {
  polygon: Annotation;
  name: string;
}) {
  const text = labels[lang === 'ja' ? 'ja' : 'en'];
  return <ExportButton label={text.mask} accessibleName={text.maskFor(name)} text={text} disabled={disabled}
    run={async button => {
      // The preview uses the source dimensions and is scoped to this field.
      const image = button.closest('.pane')?.querySelector<HTMLImageElement>('.viewport > img');
      if (!image?.naturalWidth || !image.naturalHeight) throw new Error('Source dimensions unavailable');
      const mask = await polygonMask(polygon, image.naturalWidth, image.naturalHeight);
      downloadPolygonFile(mask, field, polygon.id);
    }} />;
}
