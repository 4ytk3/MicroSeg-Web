import { diameterLabels, particleGraph, share } from './particleGraphs.ts';
import { skippedCounts } from './particleSamples.ts';
import type { ParticleSizeDistribution } from './particleStatistics.ts';
import type { Annotation } from './polygon.ts';

export type ReportConditions = {
  lang: string;
  width: number;
  height: number;
  scale: number | null;
  annotations: readonly Annotation[];
  hidden: ReadonlySet<number>;
};

const labels = {
  ja: {
    title: '粒径分布レポート', conditions: '解析条件', image: '現在の画像のみ', calibration: '等方校正',
    missing: '未校正', invalid: '校正値が無効', fallback: '換算精度または数値範囲の制約により px を使用',
    total: '注釈総数', excluded: '除外', hidden: '非表示', empty: '面積ゼロ',
    population: '除外、個別に非表示、面積ゼロの順に対象から外し、件数の重複を防ぎます。残った確定マスク・ポリゴンは 1 件を 1 粒子とし、重なりは各粒子に含めます。',
    method: '面積 A（px²）は元画像でマスクに含まれる画素数、または中心がポリゴンの内部か境界上にある画素数です。等価円直径 ECD = 2√(A/π) を nm で示す場合は校正値を掛けます。',
    count: '個数重み（各粒子を 1 とする）', area: '面積重み（各粒子の画素数）',
    results: '解析結果', quantiles: 'D10・D50・D90 は累積重みの割合がそれぞれ 10%・50%・90% に達する最小の観測径です。',
    histogram: 'ヒストグラム', particles: '粒子数', countShare: '個数割合', areaShare: '面積割合',
    bins: '最小径から最大径までの等幅区間を基本とし、全粒子が同径なら 1 区間とします。各区間は下端を含み、最後だけ上端も含みます。表示値は丸めています。',
    caption: '横軸は等価円直径です。上の棒は区間ごとの割合、下の階段は各直径以下の累積割合を示します。',
    limits: '注意点', note: 'この視野の投影面積に基づく記述統計です。分割や対象の選び方で結果は変わります。撮影条件、校正の根拠、注釈の作成履歴は含みません。',
  },
  en: {
    title: 'Particle size report', conditions: 'Analysis conditions', image: 'Current image only', calibration: 'Isotropic calibration',
    missing: 'Uncalibrated', invalid: 'Invalid calibration', fallback: 'Conversion unavailable due to numeric range or precision. Using px',
    total: 'Total', excluded: 'Excluded', hidden: 'Hidden', empty: 'Empty',
    population: 'Each omitted annotation counts once, in order of priority from excluded to individually hidden to empty (zero area). Each remaining committed mask or polygon is one particle. Overlap counts toward each particle.',
    method: 'Area A (px²) counts source pixels in a mask or pixels with centers inside or on a polygon boundary. Equivalent circle diameter ECD = 2√(A/π). For nm, multiply the diameter by the calibration.',
    count: 'Weighted by count (one per particle)', area: 'Weighted by area (pixel count per particle)',
    results: 'Results', quantiles: 'D10, D50 and D90 are the smallest observed diameters where cumulative weight reaches 10%, 50% and 90%, respectively.',
    histogram: 'Histogram', particles: 'Particles', countShare: 'Count share', areaShare: 'Area share',
    bins: 'Bins start at equal widths across the observed range, with one bin for a single diameter. Each includes its lower bound. Only the last includes its upper bound. Display values are rounded.',
    caption: 'Both plots show ECD on the horizontal axis. Bars show the share per interval. The step curve shows the cumulative share at or below each diameter.',
    limits: 'Limitations', note: 'These statistics describe projected areas in this field only. Segmentation and selection affect results. Acquisition conditions, calibration source and annotation history are omitted.',
  },
};

const style = `
body { max-width: 45rem; margin: auto; padding: 1rem; color: #162d40; font: 1rem/1.5 sans-serif;
  font-variant-numeric: tabular-nums; overflow-wrap: anywhere }
h1 { font-size: 1.6em; margin: 0; padding-bottom: .35em; border-bottom: 2px solid #167785 }
h2, caption { font-size: 1.15em; font-weight: bold; margin: 1em 0 .3em; text-align: left }
p { margin: .45em 0 }
strong { display: inline-block; margin-right: 1em }
table { width: 100%; border-collapse: collapse; table-layout: fixed }
th, td { padding: .3em; text-align: right; border-bottom: 1px solid #cbd6dd }
th:first-child, td:first-child { width: 50%; text-align: left }
figure { margin: 1.5em 0 0 }
svg { display: block; width: 100%; height: auto }
figcaption, small { font-size: .9em }
@media print {
  body { padding: 0; font-size: 10pt }
  h2 { break-after: avoid }
  table, figure, tr { break-inside: avoid }
  figure { break-before: page; margin: 0 }
}`;

export function particleReport(distribution: ParticleSizeDistribution,
  { lang, width, height, scale, annotations, hidden }: ReportConditions): Blob {
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0)) throw new RangeError('Invalid image size');
  const graph = particleGraph(distribution, 'svg');
  const { count, histogram, percentiles: { d10, d50, d90 } } = distribution;
  const { excluded, invisible, empty } = skippedCounts(annotations, hidden);
  const language = lang === 'ja' ? 'ja' : 'en';
  const t = labels[language];
  const area = distribution.weighting === 'area';
  const unit = distribution.unit === 'nm' ? 'nm' : 'px';
  const calibration = scale === null ? t.missing : !Number.isFinite(scale) || scale <= 0 ? t.invalid
    : `${scale} nm/px${unit === 'px' ? ' · ' + t.fallback : ''}`;
  const quantiles = diameterLabels([d10!, d50!, d90!], 6).map((value, i) =>
    `<strong>D${[10, 50, 90][i]} ${value} ${unit}</strong>`).join(' ');
  const edges = diameterLabels([...histogram.map(bin => bin.min), histogram.at(-1)!.max], 6);
  const rows = histogram.map((bin, i) => {
    const range = `[${edges[i]}, ${edges[i + 1]}${bin.includeMax ? ']' : ')'}`;
    return `<tr><td>${range}</td><td>${bin.count}</td><td>${share(bin.fraction).replace('>', '&gt;')}</td></tr>`;
  }).join('\n');

  // Only fixed copy, numeric summaries and the existing vector figure enter the document.
  return new Blob([`<!doctype html>
<html lang="${language}"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'none'; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${t.title}</title><style>${style}</style>
</head><body>
<h1>${t.title}</h1>
<h2>${t.conditions}</h2>
<p>${t.image} · ${width} × ${height} px · ${t.calibration} · ${calibration}</p>
<p>${t.total} ${annotations.length} · ${t.excluded} ${excluded} · ${t.hidden} ${invisible} · ${t.empty} ${empty}</p>
<p>${t.population}</p>
<p>${t.method}</p>
<h2>${t.results}</h2>
<p>n = ${count} · ${area ? t.area : t.count}</p>
<p>${quantiles}</p>
<p>${t.quantiles}</p>
<table><caption>${t.histogram}</caption>
<thead><tr><th scope="col">ECD (${unit})</th><th scope="col">${t.particles}</th><th scope="col">${area ? t.areaShare : t.countShare}</th></tr></thead>
<tbody>${rows}</tbody></table>
<small>${t.bins}</small>
<h2>${t.limits}</h2><p>${t.note}</p>
<figure><div lang="en">`, graph, `</div><figcaption>${t.caption}</figcaption></figure>
</body></html>\n`], { type: 'text/html;charset=utf-8' });
}
