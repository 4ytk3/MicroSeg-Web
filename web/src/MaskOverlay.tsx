import { useLayoutEffect, useMemo, useRef, type CSSProperties } from 'react';
import type { EditableMask } from './editableMask';
import { MaskRaster, type MaskLayer } from './maskRaster';
import type { EditorState } from './polygon';
import type { Preview } from './preview';
import type { useMaskTools } from './useMaskTools';

type Props = {
  image: Preview;
  style: CSSProperties;
  scale: number;
  editor: EditorState;
  hidden: ReadonlySet<number>;
  tools: ReturnType<typeof useMaskTools>;
  highlighted: ReadonlySet<number> | null;
  opacity: number;
  overlap?: EditableMask | null;
};

const colors = {
  overlap: [255, 107, 173, 235],
  proposal: [255, 180, 55, 160],
  selected: [80, 255, 200, 155],
  selectedExcluded: [210, 210, 210, 135],
  included: [40, 206, 168, 110],
  excluded: [185, 185, 185, 85],
  highlighted: [160, 180, 255, 190],
  selectedHighlighted: [181, 195, 255, 225],
} as const;

export function MaskOverlay({ image: { width, height }, style, scale, editor, hidden, tools, highlighted, opacity, overlap }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const raster = useRef<{ canvas: HTMLCanvasElement; renderer: MaskRaster } | null>(null);
  const { polygons, overlay, selected } = editor;
  const { points, box, cursor, tool, candidates, candidate, show, stroke } = tools;
  const proposal = show ? candidates[candidate] : undefined;
  const brushing = tool === 'addPixel' || tool === 'removePixel';
  const hasMasks = Boolean(proposal || (overlay && polygons.some(item => 'mask' in item && !hidden.has(item.id))) || (brushing && tools.selected));
  // The raster cache compares color references when deciding which tiles to redraw.
  const fills = useMemo(() => {
    const fade = ([r, g, b, a]: MaskLayer['color']): MaskLayer['color'] => [r, g, b, Math.round(a * opacity / 100)];
    return {
      selected: fade(colors.selected), selectedExcluded: fade(colors.selectedExcluded),
      included: fade(colors.included), excluded: fade(colors.excluded),
    };
  }, [opacity]);

  useLayoutEffect(() => {
    const node = canvas.current;
    if (!node) {
      raster.current = null;
      return;
    }
    if (raster.current?.canvas !== node) {
      const context = node.getContext('2d');
      if (!context) return;
      raster.current = { canvas: node, renderer: new MaskRaster(context, width, height) };
    }
    const layers: MaskLayer[] = [];
    const remaining: MaskLayer[] = [];
    if (proposal) layers.push({ mask: proposal, color: colors.proposal });
    if ((overlay || brushing) && tools.selected) {
      const activeStroke = stroke?.target === tools.selected ? stroke : undefined;
      const selectedHighlighted = overlay && !tools.selected.excluded && highlighted?.has(tools.selected.id);
      const selectedColors = brushing ? colors : fills;
      const selectedColor = tools.selected.excluded ? selectedColors.selectedExcluded
        : selectedHighlighted ? colors.selectedHighlighted : selectedColors.selected;
      const target = activeStroke || selectedHighlighted ? layers : remaining;
      target.push({ mask: activeStroke?.mask ?? tools.selected.mask, color: selectedColor });
    }
    if (overlay) {
      for (let i = polygons.length - 1; i >= 0; i--) {
        const item = polygons[i];
        if ('mask' in item && item.id !== selected && !hidden.has(item.id)) {
          if (!item.excluded && highlighted?.has(item.id)) {
            layers.push({ mask: item.mask, color: colors.highlighted });
          } else {
            remaining.push({ mask: item.mask, color: item.excluded ? fills.excluded : fills.included });
          }
        }
      }
    }
    layers.push(...remaining);
    raster.current.renderer.render(layers, overlap ? { mask: overlap, color: colors.overlap } : undefined);
  }, [width, height, polygons, overlay, selected, tools.selected, brushing, stroke, proposal, hidden, hasMasks, highlighted, fills, overlap]);

  return <>
    {hasMasks && <canvas aria-hidden="true" className="mask-overlay" ref={canvas} width={width} height={height} style={style} />}
    {(points.length > 0 || box || (cursor && tool)) &&
      <svg aria-hidden="true" className="mask-guides" style={style} viewBox={`0 0 ${width} ${height}`}>
        {box && <rect className="prompt-box" x={box[0]} y={box[1]} width={box[2] - box[0]} height={box[3] - box[1]} />}
        {points.map(([x, y, label], i) => <circle key={i} className={label ? 'prompt-positive' : 'prompt-negative'}
          cx={x + .5} cy={y + .5} r={4 / scale} />)}
        {cursor && tool && <rect className="mask-cursor" x={cursor.x} y={cursor.y} width={1} height={1} />}
      </svg>}
  </>;
}
