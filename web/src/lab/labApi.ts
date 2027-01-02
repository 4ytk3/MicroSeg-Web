import type { WorkspaceSession } from './session.ts';

export type Summary = { id: string; name: string; revision: number; is_owner: boolean };
type Edits = { calibration: number | null; edits: { version: number } };
export type Project = Summary & Edits & { original: string; sha256: string };
const statuses = ['queued', 'running', 'cancelling', 'cancelled', 'succeeded', 'failed', 'unknown'] as const;
export type Job = {
  source?: { project: string; revision: number };
  id: string; status: typeof statuses[number]; progress: number; created_at: string; updated_at: string;
};
export function isPending(job: Job) {
  return job.status === 'queued' || job.status === 'running' || job.status === 'cancelling';
}

export class LabError extends Error {
  readonly status: number;
  constructor(status = 0) {
    super('Lab request failed');
    this.status = status;
  }
}

function summary(value: Summary) {
  if (!value || typeof value.id !== 'string' || !value.id || typeof value.name !== 'string' ||
    typeof value.is_owner !== 'boolean' || !Number.isSafeInteger(value.revision) || value.revision < 1) throw new LabError();
  return value;
}

function job(value: Job) {
  if (!value || typeof value.id !== 'string' || !statuses.includes(value.status) ||
    !Number.isInteger(value.progress) || value.progress < 0 || value.progress > 100 ||
    !Number.isFinite(Date.parse(value.created_at)) || !Number.isFinite(Date.parse(value.updated_at))) throw new LabError();
  return value;
}

// Leave room for the fixed job/project envelope around an 8 MiB queue result.
// Enforce the bound on decoded bytes even with compression or no Content-Length.
async function proposalBody(response: Response) {
  const limit = 8 * 1024 * 1024 + 512;
  const reader = response.body?.getReader();
  if (!reader) throw new LabError(422);
  try {
    if (Number(response.headers.get('content-length')) > limit
      || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      throw new LabError(422);
    }
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let bytes = 0;
    let text = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      bytes += value.byteLength;
      if (bytes > limit) throw new LabError(422);
      text += decoder.decode(value, { stream: true });
    }
  } catch (cause) {
    void reader.cancel().catch(() => {});
    throw cause instanceof SyntaxError ? new LabError(422) : cause;
  }
}

export function labApi(session: WorkspaceSession, send = fetch, conflict?: (expected: Summary) => void) {
  async function post(action: string, fields: object = {}, expected?: Summary) {
    const { signal, account } = session;
    signal.throwIfAborted();
    try {
      const response = await send('/api/lab/' + action, {
        method: 'POST', credentials: 'same-origin', mode: 'same-origin', cache: 'no-store',
        redirect: 'error', referrerPolicy: 'origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...fields, account: account.email }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
      });
      if (response.status === 401) session.expire();
      // Notify the editor before any pending confirmation can resume.
      if (response.status === 409 && expected && !signal.aborted) conflict?.(expected);
      if (!response.ok) throw new LabError(response.status);
      const empty = action === 'share' || action === 'revoke';
      if (empty !== (response.status === 204)) throw new LabError();
      const data = empty ? undefined : action === 'proposal' ? await proposalBody(response) : await response.json();
      signal.throwIfAborted();
      return data;
    } catch (error) {
      throw error instanceof LabError ? error : new LabError();
    }
  }

  return {
    async projects(): Promise<Summary[]> {
      const list = await post('projects');
      if (!Array.isArray(list)) throw new LabError();
      return list.map(summary);
    },
    async create(name: string, original: string) {
      return summary(await post('create', { name, original }));
    },
    async read(id: string): Promise<Project> {
      const data = await post('read', { id });
      if (summary(data).id !== id || typeof data.original !== 'string' || typeof data.sha256 !== 'string'
        || !data.edits || (data.calibration !== null && !(Number.isFinite(data.calibration) && data.calibration > 0))) {
        throw new LabError();
      }
      return data;
    },
    async save(project: Summary, { calibration, edits }: Edits): Promise<number> {
      const { id, revision } = project;
      const data = await post('save', { id, revision, calibration, edits }, project);
      if (!Number.isSafeInteger(data?.revision) || data.revision <= revision) throw new LabError();
      return data.revision;
    },
    share: (id: string, email: string) => post('share', { id, email }),
    revoke: (id: string, email: string) => post('revoke', { id, email }),
    async submit(project: Summary, image: { width: number; height: number }, key: string) {
      const prompt = { model: 'sam', points: [[Math.floor(image.width / 2), Math.floor(image.height / 2), 1]], box: null };
      const { id, revision } = project;
      return job(await post('submit', { id, revision, key, prompt }, project));
    },
    async history(): Promise<Job[]> {
      const list = await post('history');
      if (!Array.isArray(list)) throw new LabError();
      return list.map(job);
    },
    async cancel(id: string) {
      const updated = job(await post('cancel', { id }));
      if (updated.id !== id) throw new LabError();
      return updated;
    },
    proposal: (id: string, project: Summary, check: boolean) =>
      post('proposal', { id, project: project.id, revision: project.revision, check }, project),
    result: (id: string) => post('result', { id }),
  };
}
export type LabApi = ReturnType<typeof labApi>;

// Each history refresh owns its timer and responses. A manual refresh or job
// mutation stops the old poll before a late reply can replace the new status.
export function watchHistory(history: LabApi['history'], update: (list: Job[]) => void, failed: (error: unknown) => void) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  async function poll() {
    try {
      const list = await history();
      if (stopped) return;
      update(list);
      if (list.some(isPending)) timer = setTimeout(poll, 2500);
    } catch (error) {
      if (stopped) return;
      failed(error);
      timer = setTimeout(poll, 10000);
    }
  }
  void poll();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
