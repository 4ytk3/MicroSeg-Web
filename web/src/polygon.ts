import type { EditableMask } from './editableMask.ts';

export type Point = { x: number; y: number };
type Measurement = { id: number; pixels: number; excluded: boolean };
export type Polygon = Measurement & { points: Point[] };
export type MaskAnnotation = Measurement & { mask: EditableMask };
export type Annotation = Polygon | MaskAnnotation;

export function cross(a: Point, b: Point, c: Point) {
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
  return scanPolygon(points, width, height, fillSpan && ((line, start, end, transposed) => {
    if (transposed) fillSpan(line, start, 1, end - start);
    else fillSpan(start, line, end - start, 1);
  }));
}

// Emit half-open ranges ordered by scanline and position within that line.
export function scanPolygon(points: Point[], width: number, height: number,
  span?: (line: number, start: number, end: number, transposed: boolean) => void): number | null {
  const n = points.length;
  if (n < 3) return null;
  for (const point of points) {
    if (!point) return null;
    const { x, y } = point;
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x > width || y > height) return null;
  }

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
      span?.(y, first, first + length, transpose);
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

const HISTORY_MASK_BYTES = 64 * 1024 * 1024;
const HISTORY_STEPS = 128;

function maskBuffers(polygons: Annotation[]) {
  return polygons.flatMap(item => 'mask' in item ? [item.mask.pixels.buffer] : []);
}

function boundHistory(state: EditorState, previous: Snapshot, retainRedo = false): EditorState {
  if (!state.polygons.some(item => 'mask' in item) && !previous.polygons.some(item => 'mask' in item)) return state;
  // Only charge unique buffers retained by history. Selection, exclusion and
  // polygon edits normally share the current masks.
  const retained = new Set(maskBuffers(state.polygons));
  const retainedMasks = new Set(state.polygons.flatMap(item => 'mask' in item ? [item.mask] : []));
  let bytesLeft = HISTORY_MASK_BYTES;
  let stepsLeft = HISTORY_STEPS;

  function fit(history: Snapshot[], count: number) {
    const next = history.at(-count - 1);
    if (!next) return false;
    const buffers = maskBuffers(next.polygons);
    if (!buffers.length) return true;
    if (!stepsLeft) return false;
    const extra = new Set(buffers.filter(buffer => !retained.has(buffer)));
    // Charge each historical tile version conservatively, without walking its
    // tile tree or counting versions that are still in the current editor.
    const tileVersions = new Set(next.polygons.flatMap(item =>
      'mask' in item && item.mask.tileBytes && !retainedMasks.has(item.mask) ? [item.mask] : []));
    let bytes = 0;
    for (const mask of tileVersions) bytes += mask.tileBytes!;
    for (const buffer of extra) bytes += buffer.byteLength;
    if (bytes > bytesLeft) return false;
    for (const buffer of extra) retained.add(buffer);
    for (const mask of tileVersions) retainedMasks.add(mask);
    bytesLeft -= bytes;
    stepsLeft--;
    return true;
  }

  // Keep contiguous history in both directions, prioritizing the nearest steps.
  let past = 0;
  // Keep the step just undone available before considering older snapshots.
  let future = retainRedo && fit(state.future, 0) ? 1 : 0;
  let older = true, later = true;
  while (older || later) {
    older = older && fit(state.past, past);
    later = later && fit(state.future, future);
    if (older) past++;
    if (later) future++;
  }
  return { ...state, past: state.past.slice(state.past.length - past),
    future: state.future.slice(state.future.length - future) };
}

export function editPolygons(state: EditorState, polygons: Annotation[], selected = state.selected): EditorState {
  return boundHistory({ ...state, polygons, selected, past: [...state.past, snapshot(state)], future: [] }, state);
}

export function appendPolygon(state: EditorState, points: Point[], pixels: number): EditorState {
  const polygon = { id: state.nextId, points, pixels, excluded: false };
  return { ...editPolygons(state, [...state.polygons, polygon], polygon.id), draft: null, nextId: polygon.id + 1 };
}

export function removeAnnotation(state: EditorState, id: number): EditorState {
  return editPolygons(state, state.polygons.filter(item => item.id !== id), state.selected === id ? null : state.selected);
}

export function stepHistory(state: EditorState, redo: boolean): EditorState {
  const source = redo ? state.future : state.past;
  const next = source.at(-1);
  if (!next || state.draft) return state;
  const rest = source.slice(0, -1);
  return boundHistory(redo
    ? { ...state, ...next, future: rest, past: [...state.past, snapshot(state)] }
    : { ...state, ...next, past: rest, future: [...state.future, snapshot(state)] }, state, !redo);
}
