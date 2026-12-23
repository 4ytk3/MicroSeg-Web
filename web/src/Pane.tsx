import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import type { Copy } from './copy';
import type { Preview } from './preview';
import { FIT, fitScale, pan, zoomAt, type Transform } from './transform';

type Props = {
  id: 'A' | 'B';
  active: boolean;
  image?: Preview;
  view: Transform;
  t: Copy;
  activate: () => void;
  open: () => void;
  update: (change: (view: Transform) => Transform) => void;
};

export function Pane({ id, active, image, view, t, activate, open, update }: Props) {
  const viewport = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointer: number; x: number; y: number } | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const scale = image ? fitScale(size.width, size.height, image.width, image.height) : 0;

  useEffect(() => {
    const node = viewport.current!;
    const observer = new ResizeObserver(([{ contentRect: { width, height } }]) => setSize({ width, height }));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const node = viewport.current!;
    const wheel = (event: WheelEvent) => {
      if (!scale || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      activate();
      const rect = node.getBoundingClientRect();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
      const factor = Math.exp(-Math.max(-300, Math.min(300, event.deltaY * unit)) * 0.002);
      update(old => zoomAt(old, factor, event.clientX - rect.left - rect.width / 2,
        event.clientY - rect.top - rect.height / 2, scale));
    };
    node.addEventListener('wheel', wheel, { passive: false });
    return () => node.removeEventListener('wheel', wheel);
  }, [activate, scale, update]);

  function start(event: PointerEvent<HTMLDivElement>) {
    if (!scale || event.button !== 0 || !event.isPrimary) return;
    activate();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY };
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const previous = drag.current;
    if (!scale || previous?.pointer !== event.pointerId) return;
    const dx = event.clientX - previous.x;
    const dy = event.clientY - previous.y;
    drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY };
    update(old => pan(old, dx, dy, scale));
  }

  function zoom(factor: number) {
    if (!scale) return;
    activate();
    update(old => zoomAt(old, factor, 0, 0, scale));
  }

  function reset() {
    activate();
    update(() => FIT);
  }

  function keydown(event: KeyboardEvent<HTMLDivElement>) {
    if (!scale || event.altKey || event.ctrlKey || event.metaKey) return;
    const arrows: Record<string, [number, number]> = {
      ArrowLeft: [-24, 0], ArrowRight: [24, 0], ArrowUp: [0, -24], ArrowDown: [0, 24],
    };
    const delta = arrows[event.key];
    if (delta) {
      activate();
      update(old => pan(old, ...delta, scale));
    } else if (event.key === '+' || event.key === '=') zoom(1.25);
    else if (event.key === '-') zoom(0.8);
    else if (event.key === '0') reset();
    else return;
    event.preventDefault();
  }

  return (
    <section className="pane" aria-labelledby={`pane-${id}`} data-active={active} onClick={activate}>
      <div className="pane-head">
        <h2 id={`pane-${id}`}>{t.field} {id}</h2>
        {image && <span className="filename" title={image.file.name}>{image.file.name}</span>}
        {active && <span className="active-label"><span aria-hidden="true">✓</span>{t.selected}</span>}
      </div>
      <div className="viewport" ref={viewport} data-loaded={!!image}
        tabIndex={image ? 0 : undefined}
        role={image ? 'group' : undefined}
        aria-label={image ? `${t.field} ${id} · ${t.keyboard}` : undefined}
        onKeyDown={keydown} onPointerDown={start} onPointerMove={move}
        onLostPointerCapture={() => { drag.current = null; }}>
        {image ? (
          <img draggable={false} src={image.url} alt={image.file.name}
            style={{ width: image.width * scale * view.zoom, height: image.height * scale * view.zoom,
              transform: `translate(calc(-50% + ${view.x * scale}px), calc(-50% + ${view.y * scale}px))` }} />
        ) : (
          <div className="empty">
            <svg className="empty-icon" viewBox="0 0 32 32" fill="none" aria-hidden="true">
              <path d="M4 11V4h7m10 0h7v7m0 10v7h-7m-10 0H4v-7M12 16h8m-4-4v8" />
            </svg>
            <strong>{t.empty}</strong>
            <p>PNG, JPEG, TIFF</p>
            <button className={active ? 'primary' : 'secondary'} onClick={open}>{t.open}</button>
          </div>
        )}
      </div>
      {image && <div className="pane-foot">
        <span className="pane-info">{image.width} × {image.height} px</span>
        <div className="view-tools">
          <button aria-label={t.zoomOut} onClick={() => zoom(0.8)}>−</button>
          <span className="zoom-value">{Math.round(view.zoom * 100)}%</span>
          <button aria-label={t.zoomIn} onClick={() => zoom(1.25)}>+</button>
          <button onClick={reset}>{t.fit}</button>
        </div>
      </div>}
    </section>
  );
}
