export type WheelMode = 'auto' | 'mouse' | 'trackpad';
export type HeldSpace = { used: boolean };

export function isSpace({ code, key }: Pick<KeyboardEvent, 'code' | 'key'>) {
  return code === 'Space' || key === ' ';
}

export function hasOpenPopover() {
  return document.querySelector(':popover-open') !== null;
}

export function wheelAction({ ctrlKey, deltaMode, deltaX, deltaY }: WheelEvent, mode: WheelMode) {
  if (ctrlKey) return 'zoom';
  if (mode !== 'auto') return mode === 'mouse' ? 'zoom' : 'pan';
  if (deltaX !== 0) return 'pan';
  // Browsers may report a wheel notch in lines/pages or as 100 or 120 pixels.
  const y = Math.abs(deltaY);
  return deltaMode !== 0 || (y >= 100 && (y % 100 === 0 || y % 120 === 0)) ? 'zoom' : 'pan';
}
