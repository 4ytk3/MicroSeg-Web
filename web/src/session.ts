import { materializeMask } from './editableMask.ts';
import { decodeMask, encodeMask } from './maskWire.ts';
import { measurePolygon, newEditor, parseCalibration, type EditorState, type Point } from './polygon.ts';
import { MAX_BYTES, MAX_PIXELS, type Preview } from './preview.ts';

const FORMAT = 'microseg.session';
const POLYGON_VERSION = 1;
const MASK_VERSION = 2;
const METRIC = {
  definition: 'pixel-center-including-boundary', version: 1, coordinateUnit: 'px',
  pixelAreaUnit: 'px²', calibrationUnit: 'nm/px', calibratedAreaUnit: 'nm²',
};

export const SESSION_MAX_BYTES = 256 * 1024;
const MASK_SESSION_MAX_BYTES = 24 * 1024 * 1024;
export const MAX_POLYGONS = 128;
export const MAX_VERTICES = 256;
const MAX_TOTAL_VERTICES = 4096;
const MAX_WORK = 4_000_000;
// Reserve space for the document header, 128 annotation records and 4,096
// integer point records, even if selections, calibration and polygons change.
const MASK_SESSION_METADATA_BYTES = 512 + 128 * MAX_POLYGONS + 32 * MAX_TOTAL_VERTICES;

type Source = Pick<Preview, 'file' | 'width' | 'height'>;
type SessionAnnotation = { id: number; excluded: boolean } & ({ points: Point[] } | { mask: unknown });
type SessionErrorCode = 'sessionInvalid' | 'sessionLimit' | 'sessionMismatch' | 'sessionDraft' | 'sessionCalibration';

export class SessionError extends Error {
  readonly code: SessionErrorCode;

  constructor(code: SessionErrorCode) {
    super(code);
    this.code = code;
  }
}

function invalid(): never {
  throw new SessionError('sessionInvalid');
}

function limit(): never {
  throw new SessionError('sessionLimit');
}

function exactObject(value: unknown, keys: string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
    || Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) invalid();
  return value as Record<string, unknown>;
}

function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) invalid();
  return value;
}

function positiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function bounds(width: unknown, height: unknown) {
  const w = integer(width, 1, MAX_PIXELS);
  const h = integer(height, 1, MAX_PIXELS);
  if (w * h > MAX_PIXELS) invalid();
  return { width: w, height: h };
}

// JSON.parse keeps the last duplicate key. Check the tokens so even escaped
// aliases are rejected. A valid sidecar is at most five containers deep.
function checkJsonKeys(text: string) {
  const containers: (Set<string> | null)[] = [];
  for (const [token, quotedKey] of text.matchAll(/("(?:[^"\\]|\\.)*")\s*:|"(?:[^"\\]|\\.)*"|[{}\[\]]/g)) {
    if (token === '{' || token === '[') {
      containers.push(token === '{' ? new Set() : null);
      if (containers.length > 5) invalid();
    } else if (token === '}' || token === ']') {
      containers.pop();
    } else if (quotedKey) {
      const keys = containers.at(-1);
      const key: string = JSON.parse(quotedKey);
      if (!keys || keys.has(key)) invalid();
      keys.add(key);
    }
  }
}

function readAnnotations(value: unknown, width: number, height: number, nextId: number,
  version: number): SessionAnnotation[] {
  if (!Array.isArray(value)) invalid();
  if (value.length > MAX_POLYGONS) limit();
  const ids = new Set<number>();
  let total = 0;
  let work = 0;
  return value.map(item => {
    const hasMask = version === MASK_VERSION && item !== null && typeof item === 'object' && Object.hasOwn(item, 'mask');
    const polygon = exactObject(item, ['id', 'excluded', hasMask ? 'mask' : 'points']);
    const id = integer(polygon.id, 1, nextId - 1);
    if (ids.has(id) || typeof polygon.excluded !== 'boolean') invalid();
    ids.add(id);
    if (hasMask) return { id, excluded: polygon.excluded, mask: polygon.mask };
    if (!Array.isArray(polygon.points) || polygon.points.length < 3) invalid();
    const count = polygon.points.length;
    total += count;
    if (count > MAX_VERTICES || total > MAX_TOTAL_VERTICES) limit();
    let minX = width, maxX = 0, minY = height, maxY = 0;
    const points = polygon.points.map(item => {
      const point = exactObject(item, ['x', 'y']);
      const x = integer(point.x, 0, width);
      const y = integer(point.y, 0, height);
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
      return { x, y };
    });
    // Bound pairwise edge checks and scans (including per-row crossing sorts).
    const rows = Math.min(maxX - minX, maxY - minY);
    work += count * (count + rows * Math.ceil(Math.log2(count)));
    if (work > MAX_WORK) limit();
    return { id, excluded: polygon.excluded, points };
  });
}

function maskBase64Bytes(width: number, height: number) {
  return 4 * Math.ceil(Math.ceil(width * height / 8) / 3);
}

export function canAcceptMask({ width, height }: Pick<Source, 'width' | 'height'>,
  { polygons, nextId }: Pick<EditorState, 'polygons' | 'nextId'>) {
  if (polygons.length >= MAX_POLYGONS || nextId >= Number.MAX_SAFE_INTEGER) return false;
  const maskCount = polygons.filter(item => 'mask' in item).length + 1;
  if (maskCount * maskBase64Bytes(width, height) + MASK_SESSION_METADATA_BYTES > MASK_SESSION_MAX_BYTES) return false;
  try {
    readAnnotations(polygons.map(item => 'mask' in item
      ? { id: item.id, excluded: item.excluded, mask: null }
      : { id: item.id, excluded: item.excluded, points: item.points }), width, height, nextId, MASK_VERSION);
    return true;
  } catch (error) {
    if (error instanceof SessionError) return false;
    throw error;
  }
}

export async function hashOriginal(file: File) {
  if (file.size > MAX_BYTES) limit();
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function checkedSession({ width, height }: Pick<Source, 'width' | 'height'>, editor: EditorState) {
  const calibration = parseCalibration(editor.calibration);
  const { selected } = editor;
  const nextId = integer(editor.nextId, 1);
  if (editor.polygons.length > MAX_POLYGONS) limit();
  const version = sessionVersion(editor);
  const masks = editor.polygons.filter(item => 'mask' in item).length;
  const dataBytes = masks * maskBase64Bytes(width, height);
  if (dataBytes > sessionByteLimit(version)) limit();
  // Base64 is ASCII and JSON does not escape its alphabet. Count the payload
  // separately so geometry validation never encodes a pixel buffer.
  const polygons = readAnnotations(editor.polygons.map(item => {
    const { id, excluded } = item;
    return 'mask' in item ? { id, excluded, mask: { width, height, data: '' } }
      : { id, excluded, points: item.points };
  }), width, height, nextId, version);
  if (selected !== null && !polygons.some(item => item.id === selected)) invalid();
  const document = {
    format: FORMAT, version, image: { width, height, sha256: '0'.repeat(64) }, metric: METRIC,
    calibration: Number.isNaN(calibration) ? null : calibration, nextId, selected, polygons,
  };
  const bytes = new TextEncoder().encode(JSON.stringify(document)).length;
  if (bytes + dataBytes > sessionByteLimit(version)) limit();
  return document;
}

// Preflight imported vertices against both session formats before rasterization.
export function checkPolygonAddition(source: Pick<Source, 'width' | 'height'>, editor: EditorState, points: Point[]) {
  const id = editor.nextId;
  if (editor.polygons.length >= MAX_POLYGONS || id >= Number.MAX_SAFE_INTEGER) limit();
  const polygons = [...editor.polygons, { id, excluded: false, points, pixels: 0 }];
  checkedSession(source, { ...editor, polygons, selected: id, nextId: id + 1 });
}

export function preservesSessionGeometry(source: Pick<Source, 'width' | 'height'>, before: EditorState,
  after: EditorState) {
  if (before.polygons === after.polygons
    || (sessionVersion(before) === POLYGON_VERSION && sessionVersion(after) === POLYGON_VERSION)) return true;
  try {
    checkedSession(source, after);
    return true;
  } catch (error) {
    if (error instanceof SessionError) return false;
    throw error;
  }
}

export async function encodeSession(source: Source, editor: EditorState) {
  return JSON.stringify(await sessionDocument(source, editor));
}

export async function sessionDocument(source: Source, editor: EditorState) {
  if (editor.draft !== null) throw new SessionError('sessionDraft');
  if (Number.isNaN(parseCalibration(editor.calibration))) throw new SessionError('sessionCalibration');
  const { width, height } = bounds(source.width, source.height);
  const document = checkedSession({ width, height }, editor);
  document.polygons = document.polygons.map((shape, index) => {
    const item = editor.polygons[index];
    return 'mask' in item ? { ...shape, mask: encodeMask(materializeMask(item.mask), width, height) } : shape;
  });
  document.image.sha256 = await hashOriginal(source.file);
  return document;
}

export async function loadSession(file: Blob, source: Source): Promise<EditorState> {
  if (file.size > MASK_SESSION_MAX_BYTES) limit();
  let value: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
    value = JSON.parse(text);
    checkJsonKeys(text);
  } catch {
    if (file.size > SESSION_MAX_BYTES) limit();
    invalid();
  }
  const doc = exactObject(value, ['format', 'version', 'image', 'metric', 'calibration', 'nextId', 'selected', 'polygons']);
  const version = doc.version;
  if (doc.format !== FORMAT || (version !== POLYGON_VERSION && version !== MASK_VERSION)) invalid();
  if (file.size > sessionByteLimit(version)) limit();
  const metric = exactObject(doc.metric, Object.keys(METRIC));
  if (Object.entries(METRIC).some(([key, expected]) => metric[key] !== expected)) invalid();
  const image = exactObject(doc.image, ['width', 'height', 'sha256']);
  const { width, height } = bounds(image.width, image.height);
  if (typeof image.sha256 !== 'string' || image.sha256.length !== 64 || /[^0-9a-f]/.test(image.sha256)) invalid();
  if (width !== source.width || height !== source.height) throw new SessionError('sessionMismatch');
  const nextId = integer(doc.nextId, 1);
  const calibration = doc.calibration;
  if (calibration !== null && !positiveNumber(calibration)) invalid();
  const shapes = readAnnotations(doc.polygons, width, height, nextId, version);
  const selected = doc.selected === null ? null : integer(doc.selected, 1, nextId - 1);
  if (selected !== null && !shapes.some(polygon => polygon.id === selected)) invalid();
  if (image.sha256 !== await hashOriginal(source.file)) throw new SessionError('sessionMismatch');
  const polygons = shapes.map(shape => {
    if ('mask' in shape) {
      try {
        const mask = decodeMask(shape.mask, width, height);
        return { ...shape, mask, pixels: mask.pixelCount };
      } catch {
        invalid();
      }
    }
    const pixels = measurePolygon(shape.points, width, height);
    if (pixels === null) invalid();
    return { ...shape, pixels };
  });
  return { ...newEditor(), calibration: calibration === null ? '' : String(calibration), nextId, selected, polygons };
}

function sessionByteLimit(version: number) {
  return version === MASK_VERSION ? MASK_SESSION_MAX_BYTES : SESSION_MAX_BYTES;
}

export function sessionVersion(editor: EditorState) {
  return editor.polygons.some(item => 'mask' in item) ? MASK_VERSION : POLYGON_VERSION;
}

export function downloadSession(json: string, version: number) {
  const link = document.createElement('a');
  link.download = `microseg-session-v${version}-${crypto.randomUUID()}.json`;
  const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  link.href = url;
  try {
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
