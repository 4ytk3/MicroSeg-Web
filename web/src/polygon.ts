import type { BinaryMask } from './maskWire.ts';

export type Point = { x: number; y: number };
type Measurement = { id: number; pixels: number; excluded: boolean };
export type Polygon = Measurement & { points: Point[] };
export type MaskAnnotation = Measurement & { mask: BinaryMask };
export type Annotation = Polygon | MaskAnnotation;

function cross(a: Point, b: Point, c: Point) {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function between(a: Point, b: Point, p: Point) {
  return p.x >= Math.min(a.x, b.x) && p.x <= Math.max(a.x, b.x)
    && p.y >= Math.min(a.y, b.y) && p.y <= Math.max(a.y, b.y);
}

function intersects(a: Point, b: Point, c: Point, d: Point) {
  const abc = cross(a, b, c);
  const abd = cross(a, b, d);
  const cda = cross(c, d, a);
  const cdb = cross(c, d, b);
  return (abc * abd < 0 && cda * cdb < 0)
    || (abc === 0 && between(a, b, c)) || (abd === 0 && between(a, b, d))
    || (cda === 0 && between(c, d, a)) || (cdb === 0 && between(c, d, b));
}

export function measurePolygon(points: Point[], width: number, height: number): number | null {
  return rasterizePolygon(points, width, height);
}

type FillSpan = (x: number, y: number, width: number, height: number) => void;

export function rasterizePolygon(points: Point[], width: number, height: number, fillSpan?: FillSpan): number | null {
  const n = points.length;
  if (n < 3 || points.some(({ x, y }) => !Number.isInteger(x) || !Number.isInteger(y)
    || x < 0 || y < 0 || x > width || y > height)) return null;

  let area2 = 0;
  let minX = width, minY = height, maxX = 0, maxY = 0;
  for (const [i, a] of points.entries()) {
    const b = points[(i + 1) % n];
    const c = points[(i + 2) % n];
    if (a.x === b.x && a.y === b.y) return null;
    if (cross(a, b, c) === 0 && !between(a, c, b)) return null;
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (intersects(a, b, points[j], points[(j + 1) % n])) return null;
    }
    area2 += a.x * b.y - b.x * a.y;
    minX = Math.min(minX, a.x);
    maxX = Math.max(maxX, a.x);
    minY = Math.min(minY, a.y);
    maxY = Math.max(maxY, a.y);
  }
  if (area2 === 0) return null;

  // Scan the shorter axis. Integer vertices never land on a center scanline.
  const transpose = maxX - minX < maxY - minY;
  const vertices = transpose ? points.map(({ x, y }) => ({ x: y, y: x })) : points;
  let pixels = 0;
  for (let y = transpose ? minX : minY; y < (transpose ? maxX : maxY); y++) {
    const center = y + 0.5;
    const crossings: number[] = [];
    for (const [i, a] of vertices.entries()) {
      const b = vertices[(i + 1) % n];
      if ((a.y < center) === (b.y < center)) continue;
      crossings.push(a.x + ((center - a.y) * (b.x - a.x)) / (b.y - a.y));
    }
    crossings.sort((a, b) => a - b);
    for (let i = 0; i < crossings.length; i += 2) {
      const first = Math.ceil(crossings[i] - 0.5);
      const length = Math.floor(crossings[i + 1] - 0.5) - first + 1;
      if (length === 0) continue;
      pixels += length;
      if (transpose) fillSpan?.(y, first, 1, length);
      else fillSpan?.(first, y, length, 1);
    }
  }
  return pixels;
}

export function parseCalibration(input: string) {
  const value = input.trim();
  if (!value) return null;
  if (!/^\+?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return NaN;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : NaN;
}

type Snapshot = { polygons: Annotation[]; selected: number | null };
export type EditorState = Snapshot & {
  past: Snapshot[];
  future: Snapshot[];
  nextId: number;
  draft: Point[] | null;
  overlay: boolean;
  calibration: string;
};

export function newEditor(): EditorState {
  return { polygons: [], selected: null, past: [], future: [], nextId: 1, draft: null, overlay: true, calibration: '' };
}

function snapshot({ polygons, selected }: EditorState): Snapshot {
  return { polygons, selected };
}

export function editPolygons(state: EditorState, polygons: Annotation[], selected = state.selected): EditorState {
  return { ...state, polygons, selected, past: [...state.past, snapshot(state)], future: [] };
}

export function stepHistory(state: EditorState, redo: boolean): EditorState {
  const source = redo ? state.future : state.past;
  const next = source.at(-1);
  if (!next || state.draft) return state;
  const rest = source.slice(0, -1);
  return redo
    ? { ...state, ...next, future: rest, past: [...state.past, snapshot(state)] }
    : { ...state, ...next, past: rest, future: [...state.future, snapshot(state)] };
}
