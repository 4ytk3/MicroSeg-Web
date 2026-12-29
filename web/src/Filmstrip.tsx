import { useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import type { Copy } from './copy';
import { filmstripPageIndex } from './navigation';
import type { Preview } from './preview';

type Props = {
  open: boolean;
  items: { id: number; image: Preview }[];
  panes: Record<'A' | 'B', number>;
  selected: 'A' | 'B';
  compare: boolean;
  select: (id: number) => void;
  t: Copy;
};

function revealThumbnail(strip: HTMLElement, button: HTMLButtonElement) {
  const gutter = 4;
  const { left, right } = strip.getBoundingClientRect();
  const thumbnail = button.getBoundingClientRect();
  if (thumbnail.left < left + gutter) strip.scrollLeft += thumbnail.left - left - gutter;
  else if (thumbnail.right > right - gutter) strip.scrollLeft += thumbnail.right - right + gutter;
}

export function Filmstrip({ open, items, panes, selected, compare, select, t }: Props) {
  const strip = useRef<HTMLElement>(null);
  const activeButton = useRef<HTMLButtonElement>(null);
  const activeId = panes[selected];

  useLayoutEffect(() => {
    const container = strip.current;
    const button = activeButton.current;
    if (!open || !container || !button) return;
    const reveal = () => revealThumbnail(container, button);
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(container);
    return () => observer.disconnect();
  }, [open, activeId]);

  const other = selected === 'A' ? 'B' : 'A';
  const nameCounts = new Map<string, number>();
  for (const { image } of items) {
    const name = image.file.name;
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }

  function moveFocus(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const container = strip.current;
    if (!container) return;
    let destination: number;
    switch (event.key) {
      case 'ArrowLeft': destination = index - 1; break;
      case 'ArrowRight': destination = index + 1; break;
      case 'Home': destination = 0; break;
      case 'End': destination = items.length - 1; break;
      case 'PageUp':
      case 'PageDown': {
        if (event.shiftKey) return;
        const style = getComputedStyle(container);
        const gap = parseFloat(style.columnGap) || 0;
        const viewport = container.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        const pitch = event.currentTarget.getBoundingClientRect().width + gap;
        // The last visible thumbnail does not need a trailing gap.
        destination = filmstripPageIndex(index, items.length, event.key, viewport + gap, pitch);
        break;
      }
      default: return;
    }
    const buttons = container.querySelectorAll('button');
    const button = buttons[Math.max(0, Math.min(buttons.length - 1, destination))];
    if (!button) return;
    event.preventDefault();
    button.focus({ preventScroll: true });
    revealThumbnail(container, button);
  }

  return (
    <section ref={strip} id="studio-filmstrip" className="filmstrip" aria-label={t.filmstrip} hidden={!open}>
      {open && items.map(({ id, image }, index) => {
        const active = activeId === id;
        const compared = compare && panes[other] === id;
        const pane = active ? selected : other;
        const duplicate = nameCounts.get(image.file.name)! > 1;
        const name = duplicate ? `${image.file.name} · ${t.imageLabel} ${id}` : image.file.name;
        const description = active || compared
          ? `${active ? t.activeImage : t.comparedImage}${compare ? ` · ${t.field} ${pane}` : ''}`
          : undefined;
        return (
          <button key={id} ref={active ? activeButton : undefined} type="button" className="filmstrip-item" aria-label={name} title={name}
            aria-pressed={active} aria-description={description} data-compared={compared}
            onClick={() => select(id)} onKeyDown={event => moveFocus(event, index)}>
            <span className="filmstrip-preview">
              <img src={image.url} alt="" decoding="async" draggable={false} loading="lazy" />
              {compare && (active || compared) && <span className="filmstrip-marker" aria-hidden="true">{pane}</span>}
            </span>
            <span className="filmstrip-caption" aria-hidden="true">
              <bdi className="filename">{image.file.name}</bdi>
              {duplicate && <span>#{id}</span>}
            </span>
          </button>
        );
      })}
    </section>
  );
}
