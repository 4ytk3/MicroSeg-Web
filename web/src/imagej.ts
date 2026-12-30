import { appendPolygon, measurePolygon, type Annotation, type EditorState, type Point, type Polygon } from './polygon.ts';
import { checkPolygonAddition, MAX_VERTICES, SessionError } from './session.ts';

const MAGIC = 0x496f7574; // Iout, big endian
const HEADER = 64;
const MAX_BYTES = 64 * 1024;
const MAX_COORD = 0x7fff; // Avoid ImageJ's ambiguous signed/unsigned short range.
const DISPLAY_OPTIONS = 0x2878; // Overlay labels, names, backgrounds, bold and scaling.
type Size = { width: number; height: number };

function invalid(): never {
  throw new Error('Invalid or unsupported ImageJ polygon');
}

function checkHeader2(view: DataView, end: number) {
  const at = view.getUint32(60);
  if (!at) {
    if (view.byteLength !== end) invalid();
    return;
  }
  if (at !== end || at + HEADER > view.byteLength) invalid();
  // C/Z/T positions, embedded image and point counters have no 2D polygon equivalent.
  for (const offset of [4, 8, 12, 32, 48]) {
    if (view.getUint32(at + offset)) invalid();
  }
  // Standard ImageJ names and properties follow header2 in UTF-16 code units.
  let tail = at + HEADER;
  for (const offset of [16, 40]) {
    const start = view.getUint32(at + offset);
    const length = view.getUint32(at + offset + 4);
    if ((start || length) && start !== tail) invalid();
    tail += 2 * length;
  }
  if (tail !== view.byteLength) invalid();
}

function bounds(points: Point[]) {
  const xs = points.map(p => p.x);
  const ys = points.map(p => p.y);
  return [Math.min(...ys), Math.min(...xs), Math.max(...ys), Math.max(...xs)];
}

export async function importImageJRoi(file: Blob, image: Size, editor: EditorState): Promise<EditorState> {
  if (editor.draft) throw new SessionError('sessionDraft');
  if (file.size > MAX_BYTES) throw new RangeError('ImageJ ROI size limit');
  if (file.size < HEADER) invalid();
  const view = new DataView(await file.arrayBuffer());
  if (view.byteLength !== file.size || view.getUint32(0) !== MAGIC) invalid();
  const version = view.getUint16(4);
  // Polygon type 0, no ShapeRoi payload, subtype, spline/subpixel flags or stack position.
  if (version < 217 || version > 229 || view.getUint16(6) || view.getUint32(36)
    || view.getUint16(48) || (view.getUint16(50) & ~DISPLAY_OPTIONS) || view.getUint32(56)) invalid();
  const count = view.getUint16(16);
  if (count < 3 || count > MAX_VERTICES) invalid();
  checkHeader2(view, HEADER + 4 * count);
  const top = view.getInt16(8), left = view.getInt16(10);
  const bottom = view.getInt16(12), right = view.getInt16(14);
  if (left < 0 || top < 0 || right <= left || bottom <= top || right > image.width || bottom > image.height) invalid();
  const points = Array.from({ length: count }, (_, i) => ({
    x: left + view.getUint16(HEADER + 2 * i),
    y: top + view.getUint16(HEADER + 2 * (count + i)),
  }));
  if (bounds(points).some((value, i) => value !== view.getInt16(8 + 2 * i))) invalid();
  checkPolygonAddition(image, editor, points);
  const pixels = measurePolygon(points, image.width, image.height);
  if (pixels === null) invalid();
  return appendPolygon(editor, points, pixels);
}

export function canExportImageJRoi(item: Annotation | undefined, { width, height }: Size): item is Polygon {
  return !!item && 'points' in item && item.points.length >= 3 && item.points.length <= MAX_VERTICES
    && item.points.every(({ x, y }) => Number.isInteger(x) && Number.isInteger(y)
      && x >= 0 && y >= 0 && x <= Math.min(width, MAX_COORD) && y <= Math.min(height, MAX_COORD));
}

export function encodeImageJRoi(item: Annotation, image: Size) {
  if (!canExportImageJRoi(item, image) || measurePolygon(item.points, image.width, image.height) === null) invalid();
  const { points } = item;
  const count = points.length;
  const view = new DataView(new ArrayBuffer(HEADER + 4 * count));
  view.setUint32(0, MAGIC);
  view.setUint16(4, 228);
  const box = bounds(points);
  box.forEach((value, i) => view.setInt16(8 + 2 * i, value));
  view.setUint16(16, count);
  points.forEach(({ x, y }, i) => {
    view.setUint16(HEADER + 2 * i, x - box[1]);
    view.setUint16(HEADER + 2 * (count + i), y - box[0]);
  });
  return view.buffer;
}
