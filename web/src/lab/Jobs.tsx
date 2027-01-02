import { useEffect, useRef, useState } from 'react';
import { downloadFile } from '../polygonDownload.ts';
import { isPending, LabError, watchHistory, type Job, type LabApi } from './labApi.ts';
import type { WorkspaceProps } from './LabShell.tsx';
import { canPreview } from './proposals.ts';
import { dirty, type OpenProject } from './projects.ts';
import { errorMessage, workspaceMessages, type Message } from './workspaceMessages.ts';

type Props = Omit<WorkspaceProps, 'onDirty'> & {
  api: LabApi;
  project?: OpenProject;
  blocked: boolean;
  preview: (id: string) => Promise<void>;
};

export function Jobs({ api, scope, language, visible, project, blocked, preview }: Props) {
  const t = workspaceMessages[language];
  const [jobs, setJobs] = useState<Job[]>();
  const [busy, setBusy] = useState<Message>();
  const [error, setError] = useState<Message>();
  const [historyError, setHistoryError] = useState<Message>();
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(false);
  const attempt = useRef<{ id: string; revision: number; key: string } | null>(null);

  useEffect(() => { setError(undefined); }, [project?.image, project?.summary.revision]);

  useEffect(() => {
    if (!visible || busy) return;
    setLoading(true);
    return watchHistory(api.history, list => {
      setJobs(list);
      setHistoryError(undefined);
      setLoading(false);
    }, cause => {
      setHistoryError(errorMessage(cause));
      setLoading(false);
    });
  }, [api, visible, busy, refresh]);

  useEffect(() => {
    const reconnect = () => setRefresh(n => n + 1);
    window.addEventListener('online', reconnect);
    return () => window.removeEventListener('online', reconnect);
  }, []);

  async function action(label: Message, work: () => Promise<Job | void>) {
    if (busy || !scope.active()) return;
    setBusy(label);
    setError(undefined);
    try {
      const updated = await work();
      if (updated) setJobs(list => [updated, ...(list ?? []).filter(item => item.id !== updated.id)]);
    } catch (cause) {
      // Workspace owns revision conflicts, including replies for a previous project.
      if (cause instanceof LabError && cause.status === 409) return;
      if (label === 'submitting' && cause instanceof LabError && cause.status === 413) setError('inferenceLarge');
      else setError(cause instanceof LabError && cause.status === 422 ? 'invalidProposal' : errorMessage(cause));
    } finally {
      setBusy(undefined);
    }
  }

  function submit() {
    if (!project || blocked || dirty(project)) return;
    void action('submitting', async () => {
      const { id, revision } = project.summary;
      // Retry an unacknowledged submission with the same idempotency key.
      if (attempt.current?.id !== id || attempt.current.revision !== revision) {
        attempt.current = { id, revision, key: crypto.randomUUID() };
      }
      const created = await api.submit(project.summary, project.image, attempt.current.key);
      attempt.current = null;
      return created;
    });
  }

  function result(id: string) {
    void action('downloading', async () => {
      const data = await api.result(id);
      if (scope.active()) downloadFile(new Blob([JSON.stringify(data)], { type: 'application/json' }), 'microseg-' + id + '.json');
    });
  }

  const dates = new Intl.DateTimeFormat(language, { dateStyle: 'short', timeStyle: 'medium' });
  return <section aria-labelledby="lab-history">
    <div className="lab-row section-heading">
      <h2 id="lab-history">{t.history}</h2>
      <button id="lab-refresh-jobs" onClick={() => setRefresh(n => n + 1)} disabled={loading || !!busy}>
        {historyError ? t.retry : t.refreshJobs}
      </button>
    </div>
    {project && <button id="lab-infer" onClick={submit} disabled={blocked || !!busy || dirty(project)}>{t.inference}</button>}
    {project && dirty(project) && <p>{t.saveFirst}</p>}
    <p role="status">{busy ? t[busy] : loading ? t.loading : jobs?.length === 0 && t.noJobs}</p>
    <p role="alert">{error ? t[error] : historyError && t[historyError]}</p>
    <ul className="lab-list jobs" aria-live="polite">
      {jobs?.map(item => <li key={item.id} data-job={item.id} data-status={item.status}>
        <div>
          <strong>{item.status === 'failed' ? t.failedJob : t[item.status]} · {item.progress}%</strong>
          <p><time dateTime={item.created_at}>{dates.format(new Date(item.created_at))}</time> · {item.id.slice(0, 8)}</p>
        </div>
        {isPending(item) && <progress value={item.progress} max={100} aria-label={t[item.status]} />}
        {(item.status === 'queued' || item.status === 'running') &&
          <button disabled={!!busy} onClick={() => action('updating', () => api.cancel(item.id))}>{t.cancel}</button>}
        {canPreview(item, project) &&
          <button data-preview={item.id} disabled={blocked || !!busy}
            onClick={() => action('loading', () => preview(item.id))}>{t.preview}</button>}
        {item.status === 'succeeded' &&
          <button disabled={!!busy} onClick={() => result(item.id)}>{t.download}</button>}
      </li>)}
    </ul>
  </section>;
}
