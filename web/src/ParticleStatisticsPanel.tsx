import { createContext, memo, useContext, useLayoutEffect, useMemo, useState, type CSSProperties } from 'react';
import type { Copy } from './copy';
import { measureParticleAggregation, measureParticleDistances, type ParticleDistance } from './particleDistances';
import {
  formatOccupancyPercent, measureParticleFractal, measureParticleOccupancy, measureParticlePeriodicity, measureParticleRoi,
} from './particleOccupancy';
import { measureParticleOrientation } from './particleOrientation';
import { calibratedLength, measureParticleShape } from './particleShape';
import { compareParticleSamples, sameSampleImages, type SampleImage, type SampleRow } from './particleSamples';
import type { ParticleSizeDistribution } from './particleStatistics';
import type { Annotation } from './polygon';
import { GraphExports, ReportExport } from './PolygonExports';
import { calibratedArea } from './polygonExport';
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

type MeasurementProps = {
  canHighlight: boolean;
  width: number;
  height: number;
  scale: number | null;
  t: Copy;
  lang: string;
};

type Props = MeasurementProps & Pick<StatisticsControls, 'setWeighting' | 'activeBin' | 'setBin'> & {
  field: string;
  graphDisabled: boolean;
  annotations: readonly Annotation[];
  hidden: ReadonlySet<number>;
  selected?: Annotation;
  distribution: ParticleSizeDistribution;
};

type SampleProps = MeasurementProps & { sample: readonly Annotation[] };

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

const ParticleDistances = memo(function ParticleDistances({ sample, selected, width, height, scale,
  canHighlight, t, lang }: SampleProps & { selected?: Annotation }) {
  const [target, setTarget] = useState<number | null>(null);
  const [result, setResult] = useState<ReturnType<typeof measureParticleDistances> | null>(null);
  useLayoutEffect(() => {
    setResult(null);
    setTarget(id => sample.some(item => item.id === id) ? id : null);
  }, [sample, width, height, scale]);

  const count = new Intl.NumberFormat(lang);
  const format = valueFormatter(lang, 6);
  const name = (item: Annotation) => `${'mask' in item ? t.mask : t.polygon} ${count.format(item.id)}`;
  const describe = (distance: ParticleDistance | null) => {
    if (!distance) return '—';
    const item = sample.find(item => item.id === distance.id);
    if (!item) return '—';
    const length = distance.nm === null ? `${format(distance.px)} px` : `${format(distance.nm)} nm`;
    return `${name(item)} · ${length}`;
  };

  return <section className="particle-distances" aria-label={t.centroidDistances}>
    <h3>{t.centroidDistances}{selected && ` · ${name(selected)}`}</h3>
    {sample.length < 2 ? <p className="statistics-empty">{t.distancePair}</p>
      : !selected || !sample.includes(selected) ? <p className="statistics-empty">{t.distanceSelect}</p>
      : <>
        <div className="statistics-toolbar">
          <select aria-label={t.distanceTarget} value={target ?? ''} disabled={!canHighlight}
            onChange={event => { setTarget(Number(event.currentTarget.value) || null); setResult(null); }}>
            <option value="">{t.nearestOnly}</option>
            {sample.map(item => item !== selected && <option key={item.id} value={item.id}>{name(item)}</option>)}
          </select>
          <button type="button" disabled={!canHighlight}
            onClick={() => setResult(measureParticleDistances(sample, selected.id, target, width, height, scale))}>
            {t.measureDistances}
          </button>
        </div>
        <div role="status" aria-atomic="true">
          {result && <>
            {target !== null && <div>{describe(result.chosen)}</div>}
            <div>{t.nearestNeighbor} · {describe(result.nearest)}</div>
          </>}
        </div>
      </>}
  </section>;
});

const ParticleAggregation = memo(function ParticleAggregation({ sample, width, height, scale, canHighlight, t, lang }: SampleProps) {
  const [result, setResult] = useState<ReturnType<typeof measureParticleAggregation>>();
  useLayoutEffect(() => setResult(undefined), [sample, width, height, scale]);

  function summary() {
    if (result === undefined) return null;
    if (result === 'limit') return t.aggregationLimit;
    if (result === null) return t.aggregationInvalid;
    const format = valueFormatter(lang, 6);
    const observed = calibratedLength(result.observedPx, scale);
    const expected = calibratedLength(result.expectedPx, scale);
    const nm = observed !== null && expected !== null;
    return <>
      <div>n = {result.n} · R = {format(result.r)}</div>
      <div>{t.observedMean} · {nm ? `${format(observed)} nm` : `${format(result.observedPx)} px`}</div>
      <div>{t.expectedMean} · {nm ? `${format(expected)} nm` : `${format(result.expectedPx)} px`}</div>
      <p className="statistics-empty">{t.aggregationNote}</p>
    </>;
  }

  return <section className="particle-distances" aria-label={t.aggregation}>
    <div className="statistics-toolbar">
      <h3>{t.aggregation}</h3>
      <button type="button" disabled={!canHighlight || sample.length < 2}
        onClick={() => setResult(measureParticleAggregation(sample, width, height))}>{t.calculateR}</button>
    </div>
    <div role="status" aria-atomic="true">{summary()}</div>
  </section>;
});

const ParticleOrientation = memo(function ParticleOrientation({ sample, selected, width, height, scale,
  canHighlight, t, lang }: SampleProps & { selected?: Annotation }) {
  const [result, setResult] = useState<ReturnType<typeof measureParticleOrientation>>();
  useLayoutEffect(() => setResult(undefined), [sample, selected, width, height, scale]);

  function summary() {
    if (result === undefined) return null;
    if (result === 'limit') return t.aggregationLimit;
    if (result === null) return t.aggregationInvalid;
    const { n, defined, mean, length } = result;
    const format = valueFormatter(lang, 6);
    // An axis just below 180° can round up to the same axis as 0°.
    const angle = (value: number | null) => value === null ? '—' : `${format(Number(value.toPrecision(6)) % 180)}°`;
    const name = selected && sample.includes(selected)
      ? `${'mask' in selected ? t.mask : t.polygon} ${selected.id.toLocaleString(lang)}` : null;
    return <>
      {name && <div>{t.majorAxis(name)} · {angle(result.selected)}</div>}
      <div>n = {n} · {t.axisCounts(defined, n - defined)}</div>
      <div>{t.meanAxis} · {length === 0 ? t.canceledAxis : angle(mean)}</div>
      <div>{t.resultantLength} · {length === null ? '—' : format(length)}</div>
      {defined === 1 && <p className="statistics-empty">{t.singleAxis}</p>}
      <p className="statistics-empty">{t.orientationNote}</p>
    </>;
  }

  return <section className="particle-distances" aria-label={t.orientation}>
    <div className="statistics-toolbar">
      <h3>{t.orientation}</h3>
      <button type="button" disabled={!canHighlight}
        onClick={() => setResult(measureParticleOrientation(sample, selected?.id ?? null, width, height))}>
        {t.calculateOrientation}
      </button>
    </div>
    <div role="status" aria-atomic="true">{summary()}</div>
  </section>;
});

const ParticleOccupancy = memo(function ParticleOccupancy({ sample, width, height, canHighlight, t, lang }: SampleProps) {
  const [result, setResult] = useState<ReturnType<typeof measureParticleOccupancy>>();
  useLayoutEffect(() => setResult(undefined), [sample, width, height]);

  function summary() {
    if (result === undefined) return null;
    if (result === 'limit') return t.aggregationLimit;
    if (result === null) return t.aggregationInvalid;
    const { occupied, total } = result;
    return <>
      <div>{occupied.toLocaleString(lang)} / {total.toLocaleString(lang)} {t.pixels} · {formatOccupancyPercent(occupied, total, lang)}</div>
      <p className="statistics-empty">{t.occupancyNote}</p>
    </>;
  }

  return <section className="particle-distances" aria-label={t.occupancy}>
    <div className="statistics-toolbar">
      <h3>{t.occupancy}</h3>
      <button type="button" disabled={!canHighlight}
        onClick={() => setResult(measureParticleOccupancy(sample, width, height))}>{t.calculateOccupancy}</button>
    </div>
    <div role="status" aria-atomic="true">{summary()}</div>
  </section>;
});

const ParticleRoi = memo(function ParticleRoi({ sample, selected, width, height, scale, canHighlight, t, lang }:
  SampleProps & { selected?: Annotation }) {
  const [result, setResult] = useState<ReturnType<typeof measureParticleRoi>>();
  useLayoutEffect(() => setResult(undefined), [sample, selected, width, height, scale]);
  const roi = selected && selected.pixels > 0 && sample.includes(selected) ? selected : null;

  function summary() {
    if (result === undefined) return null;
    if (result === 'limit') return t.aggregationLimit;
    if (result === null) return t.aggregationInvalid;
    const { roiId, count, occupied, total } = result;
    const format = valueFormatter(lang, 6);
    const area = (pixels: number) => {
      const nm = calibratedArea(pixels, scale);
      return `${pixels.toLocaleString(lang)} px²` + (nm === null ? '' : ` · ${format(nm)} nm²`);
    };
    return <>
      <div>ROI {roiId} · {t.roiOccupancy} {formatOccupancyPercent(occupied, total, lang)}</div>
      <div>{t.roiIntersections} · {count.toLocaleString(lang)}</div>
      <div>{t.occupiedArea} · {area(occupied)}</div>
      <div>{t.roiArea} · {area(total)}</div>
    </>;
  }

  return <section className="particle-distances" aria-label={t.roiAnalysis}>
    <div className="statistics-toolbar">
      <h3>{t.roiAnalysis}</h3>
      <button type="button" disabled={!canHighlight || !roi}
        onClick={() => roi && setResult(measureParticleRoi(sample, roi.id, width, height))}>{t.calculateRoi}</button>
    </div>
    {!roi && <p className="statistics-empty">{t.selectRoi}</p>}
    <div role="status" aria-atomic="true">{summary()}</div>
  </section>;
});

const ParticleFractal = memo(function ParticleFractal({ sample, width, height, canHighlight, t, lang }: SampleProps) {
  const [result, setResult] = useState<ReturnType<typeof measureParticleFractal>>();
  useLayoutEffect(() => setResult(undefined), [sample, width, height]);

  function summary() {
    if (result === undefined) return null;
    if (result === 'limit') return t.aggregationLimit;
    if (result === null) return t.aggregationInvalid;
    const { scales, fit } = result;
    if (!scales.length) return t.noOccupiedPixels;
    const format = valueFormatter(lang, 6);
    return <>
      <div>{fit ? `D = ${format(fit.dimension)} · R² = ${format(fit.rSquared)}`
        : scales.length < 3 ? t.fewScales : t.constantCounts}</div>
      <div>{t.boxCounts(scales.length)}</div>
      <dl className="particle-box-counts">
        {scales.map(({ size, count }) => <div key={size}>
          <dt>{size.toLocaleString(lang)} px</dt><dd>{count.toLocaleString(lang)}</dd>
        </div>)}
      </dl>
      <p className="statistics-empty">{t.boxNote}</p>
    </>;
  }

  return <section className="particle-distances" aria-label={t.boxDimension}>
    <div className="statistics-toolbar">
      <h3>{t.boxDimension}</h3>
      <button type="button" disabled={!canHighlight}
        onClick={() => setResult(measureParticleFractal(sample, width, height))}>{t.calculateDimension}</button>
    </div>
    <div role="status" aria-atomic="true">{summary()}</div>
  </section>;
});

const ParticlePeriodicity = memo(function ParticlePeriodicity({ sample, width, height, scale, canHighlight, t, lang }: SampleProps) {
  const [result, setResult] = useState<ReturnType<typeof measureParticlePeriodicity>>();
  useLayoutEffect(() => setResult(undefined), [sample, width, height, scale]);

  function summary() {
    if (result === undefined) return null;
    if (result === 'limit') return t.aggregationLimit;
    if (result === null) return t.aggregationInvalid;
    if (!result.occupied) return t.noOccupiedPixels;
    const format = valueFormatter(lang, 6);
    const describe = (peak: typeof result.x) => {
      if (!peak) return t.noPeriod;
      const nm = calibratedLength(peak.px, scale);
      const length = nm === null ? '' : ` · ${format(nm)} nm`;
      return `${format(peak.px)} px${length} · ${t.peakStrength} ${format(peak.strength)}`;
    };
    return <>
      <div>X · {describe(result.x)}</div>
      <div>Y · {describe(result.y)}</div>
      <p className="statistics-empty">{t.periodicityNote}</p>
    </>;
  }

  return <section className="particle-distances" aria-label={t.periodicity}>
    <div className="statistics-toolbar">
      <h3>{t.periodicity}</h3>
      <button type="button" disabled={!canHighlight}
        onClick={() => setResult(measureParticlePeriodicity(sample, width, height))}>{t.findPeriods}</button>
    </div>
    <div role="status" aria-atomic="true">{summary()}</div>
  </section>;
});

type OpenImages = { images: SampleImage[]; reference: number; busy: boolean };
export const OpenSamples = createContext<OpenImages>({ images: [], reference: 0, busy: false });
type Comparison = { images: SampleImage[]; weighting: ParticleSizeDistribution['weighting'] };

function ImageComparison({ t, lang, weighting, emptyWeights, format }: Pick<Props, 't' | 'lang'> & {
  weighting: Comparison['weighting'];
  emptyWeights: React.ReactNode;
  format: (value: number) => string;
}) {
  const { images, reference, busy } = useContext(OpenSamples);
  const [request, setRequest] = useState<Comparison | null>(null);
  const [rows, setRows] = useState<SampleRow[] | 'error'>();
  const active = images.find(image => image.id === reference);
  const ordered = active ? [active, ...images.filter(image => image !== active)] : [];

  if (request && (busy || request.weighting !== weighting || !sameSampleImages(request.images, ordered))) {
    setRequest(null);
  }

  useLayoutEffect(() => {
    setRows(undefined);
    if (!request) return;
    const controller = new AbortController();
    const { signal } = controller;
    void compareParticleSamples(request.images, request.weighting, signal).then(
      result => { if (!signal.aborted) setRows(result); },
      () => { if (!signal.aborted) setRows('error'); },
    );
    return () => controller.abort();
  }, [request]);

  if (ordered.length < 2) return null;
  const expanded = !!request && rows !== 'error';

  function describe(row: SampleRow) {
    if ('duplicateOf' in row) return <div>{t.duplicateSample(row.duplicateOf)}</div>;
    const { count, unit, percentiles, differenceNm } = row;
    if (!count) return <p className="statistics-empty">n = 0 · {t.noStatistics}</p>;
    const length = (value: number | null) => value === null ? '—' : `${format(value)} ${unit}`;
    return <>
      <div>n = {count.toLocaleString(lang)}</div>
      <div className="sample-diameters">
        <span>D10 {length(percentiles.d10)}</span>
        <span>D50 {length(percentiles.d50)}</span>
        <span>D90 {length(percentiles.d90)}</span>
      </div>
      {differenceNm !== null && <div>ΔD50 {differenceNm < 0 ? '-' : differenceNm > 0 ? '+' : ''}
        {format(Math.abs(differenceNm))} nm</div>}
    </>;
  }

  return <section className="particle-distances" aria-label={t.imageComparison}>
    <div className="statistics-toolbar">
      <h3>{t.imageComparison}</h3>
      <button type="button" disabled={busy} aria-expanded={expanded}
        onClick={() => setRequest(expanded ? null : { images: ordered, weighting })}>
        {expanded ? t.hideSamples : t.compareSamples}
      </button>
      {emptyWeights}
    </div>
    {busy && <p className="statistics-empty">{t.sampleBusy}</p>}
    <div role="status" aria-atomic="true">
      {request && (rows === 'error' ? t.sampleError : !rows ? t.comparingSamples : <>
        <div>{t.equivalentDiameter} · {weighting === 'count' ? t.byCount : t.byArea}</div>
        <ul className="particle-samples">
          {rows.map((row, index) => <li key={row.id}>
            <strong>{index === 0 && t.sampleReference + ' · '}#{row.id} <bdi>{request.images[index].file.name}</bdi></strong>
            {describe(row)}
          </li>)}
        </ul>
        {rows.some(row => 'differenceNm' in row && row.differenceNm !== null)
          ? <p className="statistics-empty">{t.sampleDifference}</p>
          : rows.some(row => 'unit' in row && row.count && row.unit === 'px')
            && <p className="statistics-empty">{t.sampleUnits}</p>}
        <p className="statistics-empty">{t.sampleNote}</p>
      </>)}
    </div>
  </section>;
}

export const ParticleStatisticsPanel = memo(function ParticleStatisticsPanel({ field, graphDisabled, distribution, annotations, hidden, selected, width, height, scale, t, lang,
  setWeighting, activeBin, setBin, canHighlight }: Props) {
  const visible = useMemo(() => annotations.filter(item => !hidden.has(item.id)), [annotations, hidden]);
  const sample = useMemo(() => visible.filter(item => !item.excluded && item.pixels > 0), [visible]);
  const measurements = { sample, width, height, scale, canHighlight, t, lang };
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

  const weightingButtons = <div className="segments statistics-weighting" role="group" aria-label={t.weighting}>
    <button type="button" aria-pressed={weighting === 'count'} onClick={() => setWeighting('count')}>{t.byCount}</button>
    <button type="button" aria-pressed={weighting === 'area'} onClick={() => setWeighting('area')}>{t.byArea}</button>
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
    {distribution.count > 0 && <>
      <ParticleDistances key={selected?.id} selected={selected} {...measurements} />
      <ParticleAggregation {...measurements} />
      <ParticleOrientation selected={selected} {...measurements} />
    </>}
    <ParticleOccupancy {...measurements} />
    <ParticleFractal {...measurements} />
    <ParticlePeriodicity {...measurements} />
    <ParticleRoi {...measurements} sample={visible} selected={selected} />
    <ImageComparison t={t} lang={lang} weighting={weighting} format={format}
      emptyWeights={!distribution.count && weightingButtons} />
    {min === undefined || max === undefined ? <p className="statistics-empty">{t.noStatistics}</p> : <>
      <div className="statistics-toolbar">
        {weightingButtons}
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
      <GraphExports field={field} lang={lang} disabled={graphDisabled} distribution={distribution} />
      <ReportExport lang={lang} disabled={graphDisabled} distribution={distribution}
        annotations={annotations} hidden={hidden} width={width} height={height} scale={scale} />
      <div className="statistics-highlight-status" role="status">
        {activeBin && `${range(activeBin)} · ${binCount(activeBin)}`}
      </div>
    </>}
  </div>;
});
