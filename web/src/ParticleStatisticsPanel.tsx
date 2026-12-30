import { memo, useMemo, type CSSProperties } from 'react';
import type { Copy } from './copy';
import { measureParticleShape } from './particleShape';
import type { ParticleSizeDistribution } from './particleStatistics';
import type { Annotation } from './polygon';
import './particleStatistics.css';

type Bin = ParticleSizeDistribution['histogram'][number];

export type StatisticsControls = {
  open: boolean;
  toggle: () => void;
  distribution: ParticleSizeDistribution | null;
  setWeighting: (value: ParticleSizeDistribution['weighting']) => void;
  activeBin: Bin | null;
  setBin: (bin: Bin | null) => void;
  canHighlight: boolean;
  highlighted: ReadonlySet<number> | null;
};

type Props = Pick<StatisticsControls, 'setWeighting' | 'activeBin' | 'setBin' | 'canHighlight'> & {
  distribution: ParticleSizeDistribution;
  selected?: Annotation;
  width: number;
  height: number;
  scale: number | null;
  t: Copy;
  lang: string;
};

function valueFormatter(lang: string, digits: number) {
  const normal = new Intl.NumberFormat(lang, { maximumSignificantDigits: digits });
  const scientific = new Intl.NumberFormat(lang, { maximumSignificantDigits: digits, notation: 'scientific' });
  return (value: number) => (value >= 1e6 || (value > 0 && value < 1e-3) ? scientific : normal).format(value);
}

function edgeFormatter(lang: string, edges: number[]) {
  const unique = [...new Set(edges)];
  const notation = unique.some(value => value >= 1e6 || (value > 0 && value < 1e-3)) ? 'scientific' : 'standard';
  for (let digits = 4; digits < 17; digits++) {
    const format = new Intl.NumberFormat(lang, { notation, maximumSignificantDigits: digits }).format;
    if (new Set(unique.map(format)).size === unique.length) return format;
  }
  return new Intl.NumberFormat(lang, { notation, maximumSignificantDigits: 17 }).format;
}

const plotWidth = 1000;
const plotHeight = 100;

function stepPath(cumulative: ParticleSizeDistribution['cumulative'], min: number, max: number) {
  let path = `M0 ${plotHeight}`;
  for (const { diameter, fraction } of cumulative) {
    const x = max === min ? plotWidth / 2 : ((diameter - min) / (max - min)) * plotWidth;
    path += `H${x}V${(1 - fraction) * plotHeight}`;
  }
  return `${path}H${plotWidth}`;
}

export const ParticleStatisticsPanel = memo(function ParticleStatisticsPanel({ distribution, selected, width, height, scale, t, lang,
  setWeighting, activeBin, setBin, canHighlight }: Props) {
  // Use the committed annotation. Pointer previews and zoom do not change its geometry.
  const shape = useMemo(() => selected ? measureParticleShape(selected, width, height, scale) : null,
    [selected, width, height, scale]);
  const format = useMemo(() => valueFormatter(lang, 6), [lang]);
  const percent = new Intl.NumberFormat(lang, { style: 'percent', maximumFractionDigits: 1 });
  const smallPercent = new Intl.NumberFormat(lang, { style: 'percent', maximumSignificantDigits: 2 });
  const formatPercent = (fraction: number) => (fraction > 0 && fraction < 0.001 ? smallPercent : percent).format(fraction);
  const count = new Intl.NumberFormat(lang);
  const { histogram, cumulative, percentiles, unit, weighting } = distribution;
  const share = weighting === 'count' ? t.countShare : t.areaShare;
  const length = (value: number | null, unit: string) => value === null ? '—' : `${format(value)} ${unit}`;
  const shapeLength = (key: 'equivalentCircleDiameter' | 'maxFeret' | 'minFeret') => {
    const nm = shape?.nm?.[key];
    return nm != null ? length(nm, 'nm') : length(shape?.px[key] ?? null, 'px');
  };
  const min = histogram[0]?.min;
  const max = histogram.at(-1)?.max;
  const edge = edgeFormatter(lang, histogram.flatMap(({ min, max }) => [min, max]));
  const range = ({ min, max, includeMax }: Bin) => min === max
    ? `${edge(min)} ${unit}` : `[${edge(min)}, ${edge(max)}${includeMax ? ']' : ')'} ${unit}`;
  const binCount = (bin: Bin) => t.particlesInBin(count.format(bin.count), bin.count === 1);
  const peak = Math.max(...histogram.map(bin => bin.fraction), 0);
  const axis = (top: number) => <div className="statistics-axis" aria-hidden="true">
    <span>{formatPercent(top)}</span><span>{formatPercent(0)}</span>
  </div>;

  return <div className="particle-statistics">
    {selected && <section aria-label={t.selectedShape}>
      <h3>{t.selectedShape}</h3>
      <dl className="particle-shape">
        <div><dt>{t.equivalentDiameter}</dt><dd>{shapeLength('equivalentCircleDiameter')}</dd></div>
        <div><dt>{t.maxFeret}</dt><dd>{shapeLength('maxFeret')}</dd></div>
        <div><dt>{t.minFeret}</dt><dd>{shapeLength('minFeret')}</dd></div>
        <div><dt>{t.circularity}</dt><dd>{shape?.circularity == null ? '—' : format(shape.circularity)}</dd></div>
        <div><dt>{t.aspectRatio}</dt><dd>{shape?.aspectRatio == null ? '—' : format(shape.aspectRatio)}</dd></div>
      </dl>
    </section>}
    {min === undefined || max === undefined ? <p className="statistics-empty">{t.noStatistics}</p> : <>
      <div className="statistics-toolbar">
        <div className="segments statistics-weighting" role="group" aria-label={t.weighting}>
          <button type="button" aria-pressed={weighting === 'count'} onClick={() => setWeighting('count')}>{t.byCount}</button>
          <button type="button" aria-pressed={weighting === 'area'} onClick={() => setWeighting('area')}>{t.byArea}</button>
        </div>
        <button type="button" className="statistics-clear" aria-disabled={!activeBin}
          onClick={() => { if (activeBin) setBin(null); }}>{t.clearHighlight}</button>
      </div>
      <dl className="particle-quantiles">
        <div><dt>D10</dt><dd>{length(percentiles.d10, unit)}</dd></div>
        <div><dt>D50</dt><dd>{length(percentiles.d50, unit)}</dd></div>
        <div><dt>D90</dt><dd>{length(percentiles.d90, unit)}</dd></div>
      </dl>
      <div className="statistics-charts" role="group" aria-label={share}>
        <div className="statistics-chart-heading">
          <h3>{t.histogram}</h3><span>{share}</span>
        </div>
        <div className="statistics-plot-row">
          {axis(peak)}
          <div className="statistics-plot statistics-histogram" role="group" aria-label={t.histogram}
            style={{ gridTemplateColumns: `repeat(${histogram.length}, minmax(0, 1fr))` }}>
            {histogram.map((bin, index) => {
              if (bin.count === 0) return <span key={index} aria-hidden="true" />;
              const label = `${range(bin)} · ${binCount(bin)} · ${formatPercent(bin.fraction)}`;
              return <button type="button" key={index} aria-label={label} title={label}
                aria-pressed={bin === activeBin} disabled={!canHighlight}
                style={{ '--bar-height': `${(bin.fraction / peak) * 100}%` } as CSSProperties}
                onClick={() => setBin(bin === activeBin ? null : bin)}>
                <span aria-hidden="true" />
              </button>;
            })}
          </div>
        </div>
        <h3>{t.cumulativeDistribution}</h3>
        <div className="statistics-plot-row">
          {axis(1)}
          <div className="statistics-plot">
            <svg role="img" aria-label={t.cumulativeDistribution} className="statistics-curve"
              aria-description={`${share} · ${t.equivalentDiameter} (${unit})`}
              viewBox={`0 0 ${plotWidth} ${plotHeight}`} preserveAspectRatio="none">
              <path d={stepPath(cumulative, min, max)} vectorEffect="non-scaling-stroke" />
            </svg>
          </div>
        </div>
        <div className="statistics-diameters" data-constant={min === max}>
          <span>{edge(min)}</span>{min !== max && <span>{edge(max)}</span>}
        </div>
        <div className="statistics-x-label">{t.equivalentDiameter} ({unit})</div>
      </div>
      <div className="statistics-highlight-status" role="status">
        {activeBin && `${range(activeBin)} · ${binCount(activeBin)}`}
      </div>
    </>}
  </div>;
});
