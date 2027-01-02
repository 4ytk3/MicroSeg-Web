import type { BinaryMask } from '../maskWire.ts';
import { editPolygons } from '../polygon.ts';
import { canAcceptMask } from '../session.ts';
import { decodeSuggestions } from '../suggest.ts';
import { LabError, type Job, type LabApi } from './labApi.ts';
import { dirty, type OpenProject } from './projects.ts';

export type Proposal = { id: string; project: OpenProject; masks: BinaryMask[] };
type Current = () => OpenProject | undefined;

export function canPreview(job: Job, project?: OpenProject) {
  return !!project && project.summary.is_owner && !dirty(project) && job.status === 'succeeded'
    && job.source?.project === project.summary.id && job.source.revision === project.summary.revision;
}

async function request(api: LabApi, id: string, project: OpenProject, current: Current, check: boolean) {
  if (current() !== project || !project.summary.is_owner || dirty(project)) return;
  const response = await api.proposal(id, project.summary, check).catch(cause => {
    if (current() === project) throw cause;
  });
  if (current() !== project) return;
  if (response?.id !== id || Object.keys(response).length !== 5
    || response.project !== project.summary.id || response.revision !== project.summary.revision
    || !/^[a-f0-9]{64}$/.test(project.sha256) || response.sha256 !== project.sha256
    || (check && response.result !== null)) throw new LabError(422);
  return response;
}

export async function loadProposal(api: LabApi, id: string, project: OpenProject, current: Current): Promise<Proposal | undefined> {
  const response = await request(api, id, project, current, false);
  if (!response || current() !== project) return;
  const { width, height } = project.image;
  const { result } = response;
  try {
    if (Object.keys(result).some(key => !['model', 'requestId', 'masks', 'predictedIous'].includes(key))) {
      throw new TypeError();
    }
    const masks = decodeSuggestions(result, 'sam', id, width, height);
    return { id, project, masks };
  } catch {
    throw new LabError(422);
  }
}

export async function acceptProposal(api: LabApi, proposal: Proposal, index: number, current: Current) {
  const { project, id, masks } = proposal;
  const { editor, image } = project;
  const mask = masks[index];
  if (!mask || !mask.pixelCount || !canAcceptMask(image, editor)) return;
  if (!await request(api, id, project, current, true) || current() !== project) return;
  const item = { id: editor.nextId, excluded: false, mask, pixels: mask.pixelCount };
  return { ...editPolygons(editor, [...editor.polygons, item], item.id), nextId: item.id + 1, overlay: true };
}
