import { useLayoutEffect, useRef, type CSSProperties } from 'react';
import type { BinaryMask } from './maskWire';
import type { EditorState } from './polygon';
import type { Preview } from './preview';
import type { useMaskTools } from './useMaskTools';

type Props = {
  image: Preview;
  style: CSSProperties;
  scale: number;
  editor: EditorState;
  tools: ReturnType<typeof useMaskTools>;
};

export function MaskOverlay({ image: { width, height }, style, scale, editor, tools }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const { polygons, overlay, selected } = editor;
  const { points, box, cursor, tool, candidates, candidate, show, stroke } = tools;
  const proposal = show ? candidates[candidate] : undefined;
  const brushing = tool === 'addPixel' || tool === 'removePixel';
  const hasMasks = Boolean(proposal || (overlay && polygons.some(item => 'mask' in item)) || (brushing && tools.selected));

  useLayoutEffect(() => {
    if (!canvas.current) return;
    const context = canvas.current.getContext('2d');
    if (!context) return;
    const frame = context.createImageData(width, height);
    function draw(mask: BinaryMask, color: [number, number, number, number]) {
      for (let index = 0; index < mask.pixels.length; index++) {
        if (mask.pixels[index] === 1) frame.data.set(color, index * 4);
      }
    }
    for (const item of polygons) {
      if (overlay && 'mask' in item && item.id !== selected) {
        draw(item.mask, item.excluded ? [185, 185, 185, 85] : [40, 206, 168, 110]);
      }
    }
    if ((overlay || brushing) && tools.selected) {
      draw(stroke?.target === tools.selected ? stroke.mask : tools.selected.mask,
        tools.selected.excluded ? [210, 210, 210, 135] : [80, 255, 200, 155]);
    }
    if (proposal) draw(proposal, [255, 180, 55, 160]);
    context.putImageData(frame, 0, 0);
  }, [width, height, polygons, overlay, selected, tools.selected, brushing, stroke, proposal, hasMasks]);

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
