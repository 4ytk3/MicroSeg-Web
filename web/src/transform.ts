export type Transform = { zoom: number; x: number; y: number };

export const FIT: Transform = { zoom: 1, x: 0, y: 0 };

export function fitScale(viewWidth: number, viewHeight: number, imageWidth: number, imageHeight: number) {
  return Math.min(viewWidth / imageWidth, viewHeight / imageHeight);
}

export function pan(view: Transform, dx: number, dy: number, scale: number): Transform {
  return { ...view, x: view.x + dx / scale, y: view.y + dy / scale };
}

export function zoomAt(view: Transform, factor: number, x: number, y: number, scale: number): Transform {
  const zoom = Math.min(16, Math.max(0.25, view.zoom * factor));
  const ratio = zoom / view.zoom;
  return {
    zoom,
    x: x / scale + (view.x - x / scale) * ratio,
    y: y / scale + (view.y - y / scale) * ratio,
  };
}
