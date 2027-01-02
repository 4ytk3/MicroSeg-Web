import { newEditor, type EditorState } from '../polygon.ts';
import { MAX_BYTES, MAX_PIXELS, type Preview } from '../preview.ts';
import { hashOriginal, loadSession, sessionDocument, SessionError } from '../session.ts';
import { LabError, type Project, type Summary } from './labApi.ts';

type Source = Pick<Preview, 'file' | 'width' | 'height'>;

export function projectAvailable(open: Summary, list: Summary[]) {
  return open.is_owner || list.some(item => item.id === open.id && !item.is_owner);
}

export async function projectEdits(image: Source, editor: EditorState) {
  const edits = await sessionDocument(image, editor);
  return { calibration: edits.calibration, edits: { ...edits, version: 2 } };
}

export async function restoreEdits(project: Project, image: Source) {
  const { calibration, edits, sha256 } = project;
  if (edits.version === 2 && Object.keys(edits).length === 1 && calibration === null) {
    if (await hashOriginal(image.file) !== sha256) throw new SessionError('sessionMismatch');
    return newEditor();
  }
  // loadSession verifies the document's digest, dimensions and geometry against the actual file.
  if (!('image' in edits) || (edits.image as { sha256?: string })?.sha256 !== sha256 ||
    !('calibration' in edits) || edits.calibration !== calibration) throw new SessionError('sessionMismatch');
  return loadSession(new Blob([JSON.stringify(edits)]), image);
}

function imageType(bytes: Uint8Array) {
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if ([137, 80, 78, 71, 13, 10, 26, 10].every((value, i) => bytes[i] === value)) return 'image/png';
  throw new LabError(415);
}

export async function originalBytes(file: File) {
  if (file.size > MAX_BYTES) throw new LabError(413);
  const bytes = new Uint8Array(await file.arrayBuffer());
  imageType(bytes);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(binary);
}

// Some decoders still apply EXIF despite imageOrientation: 'none'. Remove
// orientation-bearing segments from the decoder input, never the original.
function displaySource(file: File, bytes: Uint8Array) {
  const jpeg = file.type === 'image/jpeg';
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const parts: Blob[] = [];
  let start = 0;
  let offset = jpeg ? 2 : 8;
  while (offset < bytes.length) {
    const segment = offset;
    let omit: boolean;
    if (jpeg) {
      while (bytes[offset] === 0xff) offset++;
      const marker = bytes[offset++];
      if (marker === 0xda || marker === 0xd9) break; // scan data or end
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > bytes.length) throw new LabError(422);
      const length = data.getUint16(offset);
      if (length < 2) throw new LabError(422);
      omit = marker === 0xe1; // APP1 (EXIF or XMP)
      offset += length;
    } else {
      if (offset + 12 > bytes.length) throw new LabError(422);
      const chunk = data.getUint32(offset + 4);
      if (chunk === 0x49454e44) break; // IEND
      omit = chunk === 0x65584966; // eXIf
      offset += data.getUint32(offset) + 12;
    }
    if (offset > bytes.length) throw new LabError(422);
    if (omit) {
      parts.push(file.slice(start, segment));
      start = offset;
    }
  }
  return parts.length ? new Blob([...parts, file.slice(start)], { type: file.type }) : file;
}

async function displayPreview(file: File, bytes: Uint8Array): Promise<Preview> {
  const bitmap = await createImageBitmap(displaySource(file, bytes), { imageOrientation: 'none' });
  try {
    const { width, height } = bitmap;
    if (!width || !height || width * height > MAX_PIXELS) throw new LabError(413);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new LabError(422);
    context.drawImage(bitmap, 0, 0);
    const url = canvas.toDataURL('image/png');
    if (!url.startsWith('data:image/png;base64,') || context.isContextLost?.()) throw new LabError(422);
    return { file, width, height, url, bitDepth: file.type === 'image/png' ? bytes[24] : 8 };
  } finally {
    bitmap.close();
  }
}

export async function openProject(project: Project) {
  const { id, name, revision, is_owner, original } = project;
  if (original.length > 4 * Math.ceil(MAX_BYTES / 3)) throw new LabError(413);
  const binary = atob(original);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  const type = imageType(bytes);
  const file = new File([bytes], name, { type });
  const image = await displayPreview(file, bytes);
  const editor = await restoreEdits(project, image);
  return { summary: { id, name, revision, is_owner }, sha256: project.sha256, image, editor, saved: editor };
}

export type OpenProject = Awaited<ReturnType<typeof openProject>>;
export function dirty({ editor, saved }: OpenProject) {
  return editor.draft !== null || editor.polygons !== saved.polygons || editor.calibration !== saved.calibration;
}
