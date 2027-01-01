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

export async function openProject(project: Project) {
  const { id, name, revision, is_owner, original } = project;
  if (original.length > 4 * Math.ceil(MAX_BYTES / 3)) throw new LabError(413);
  const binary = atob(original);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  const type = imageType(bytes);
  const file = new File([bytes], name, { type });
  const img = new Image();
  img.src = 'data:' + type + ';base64,' + original;
  await img.decode();
  const { naturalWidth: width, naturalHeight: height } = img;
  if (!width || !height || width * height > MAX_PIXELS) throw new LabError(413);
  const image: Preview = { file, width, height, url: img.src, bitDepth: type === 'image/png' ? bytes[24] : 8 };
  const editor = await restoreEdits(project, image);
  return { summary: { id, name, revision, is_owner }, image, editor, saved: editor };
}

export type OpenProject = Awaited<ReturnType<typeof openProject>>;
export function dirty({ editor, saved }: OpenProject) {
  return editor.draft !== null || editor.polygons !== saved.polygons || editor.calibration !== saved.calibration;
}
