import { useLayoutEffect, useRef, useState, type ComponentProps } from 'react';
import { createPortal } from 'react-dom';

const paths = {
  sun: 'M8 1v2m0 10v2M1 8h2m10 0h2M3 3l1.4 1.4m7.2 7.2L13 13M3 13l1.4-1.4m7.2-7.2L13 3 M11.5 8a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0Z',
  moon: 'M14 9.2A6 6 0 0 1 6.8 2 6 6 0 1 0 14 9.2Z',
  inspector: 'M2 3h12v10H2zM10 3v10',
  focusMode: 'M2 6V2h4m4 0h4v4m0 4v4h-4m-4 0H2v-4',
  suggest: 'M8 1.5 9.7 6.3 14.5 8l-4.8 1.7L8 14.5l-1.7-4.8L1.5 8l4.8-1.7Z',
  single: 'M2 3h12v10H2z',
  split: 'M2 3h12v10H2zM8 3v10',
  filmstrip: 'M1.5 4h13v8h-13zM6 4v8m4-8v8',
  replace: 'M1.5 12.5v-9h9m-9 7 3-3 3 3m2-3h5m-2-2 2 2-2 2m2 3H9.5m2-2-2 2 2 2',
  save: 'M8 2v8m-3-3 3 3 3-3m-9 3v4h12v-4',
  load: 'M8 10V2M5 5l3-3 3 3m-9 5v4h12v-4',
  polygon: 'M2 11 4.5 3 11 2l3 9-6 3Z',
  commit: 'm3 8 3 3 7-7',
  cancel: 'm4 4 8 8M12 4l-8 8',
  undo: 'M6 4 2 8l4 4M2 8h8a3 3 0 0 1 3 3v1',
  redo: 'm10 4 4 4-4 4m4-4H6a3 3 0 0 0-3 3v1',
  overlay: 'M1.5 8S4 4 8 4s6.5 4 6.5 4S12 12 8 12 1.5 8 1.5 8Zm8.5 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z',
  help: 'M5.5 5a2.5 2.5 0 1 1 4 2c-1 .7-1.5 1-1.5 2.5m0 2.5v.5',
  plus: 'M3 8h10M8 3v10',
  minus: 'M3 8h10',
};

type Props = Omit<ComponentProps<'button'>, 'children' | 'className' | 'onBlur' | 'onFocus' | 'onKeyDown'> & {
  icon: keyof typeof paths;
  label: string;
};

export function IconButton({ icon, label, disabled, ...props }: Props) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const tip = useRef<HTMLSpanElement>(null);
  const showTip = anchor && !disabled;

  useLayoutEffect(() => {
    const tooltip = tip.current;
    if (!anchor || !tooltip || !showTip) return;
    const position = () => {
      const { left, bottom, top, width } = anchor.getBoundingClientRect();
      const { offsetWidth, offsetHeight, style } = tooltip;
      const { clientWidth, clientHeight } = document.documentElement;
      const x = Math.max(8, Math.min(left + (width - offsetWidth) / 2, clientWidth - offsetWidth - 8));
      const y = bottom + offsetHeight + 14 <= clientHeight ? bottom + 6 : Math.max(8, top - offsetHeight - 6);
      style.left = `${x}px`;
      style.top = `${y}px`;
      style.visibility = bottom < 0 || top > clientHeight ? 'hidden' : 'visible';
    };
    position();
    window.addEventListener('scroll', position, true);
    window.addEventListener('resize', position);
    return () => {
      window.removeEventListener('scroll', position, true);
      window.removeEventListener('resize', position);
    };
  }, [anchor, label, showTip]);

  return <>
    <button {...props} type="button" className="icon-button" title={showTip ? undefined : label}
      aria-label={label} disabled={disabled}
      onFocus={event => setAnchor(event.currentTarget.matches(':focus-visible') ? event.currentTarget : null)}
      onBlur={() => setAnchor(null)}
      onKeyDown={event => { if (event.key === 'Escape') setAnchor(null); }}>
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d={paths[icon]} /></svg>
    </button>
    {showTip && createPortal(<span ref={tip} className="icon-tooltip" aria-hidden="true">{label}</span>,
      anchor.closest('.app') ?? document.body)}
  </>;
}
