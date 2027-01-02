import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { parseCalibration } from '../polygon.ts';
import { Editor } from './Editor.tsx';
import { Jobs } from './Jobs.tsx';
import type { WorkspaceProps } from './LabShell.tsx';
import { labApi, LabError, type Summary } from './labApi.ts';
import { messages } from './messages.ts';
import { dirty, openProject, originalBytes, projectAvailable, projectEdits, type OpenProject } from './projects.ts';
import { acceptProposal, loadProposal, type Proposal } from './proposals.ts';
import { errorMessage, workspaceMessages, type Message } from './workspaceMessages.ts';

export function Workspace({ scope, language, visible, onDirty }: WorkspaceProps) {
  const t = workspaceMessages[language];
  const [conflicts, setConflicts] = useState(new Map<string, number>());
  const observed = useRef(conflicts);
  function conflict({ id, revision }: Summary) {
    if ((observed.current.get(id) ?? 0) >= revision) return;
    // The ref guards pending callbacks immediately, before React renders the warning.
    observed.current = new Map(observed.current).set(id, revision);
    setConflicts(observed.current);
  }
  const [api] = useState(() => labApi(scope, fetch, conflict));
  const [projects, setProjects] = useState<Summary[]>();
  const [open, setOpen] = useState<OpenProject>();
  const [listing, setListing] = useState(true);
  const [geometry, setGeometry] = useState(false);
  const [busy, setBusy] = useState<Message>();
  const [error, setError] = useState<Message>();
  const [accessError, setAccessError] = useState<Message>();
  const [notice, setNotice] = useState<Message>();
  const file = useRef<HTMLInputElement>(null);
  const name = useRef<HTMLInputElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const unsaved = !!open && dirty(open);
  const blocked = !!busy || geometry;
  const [review, setReview] = useState<Proposal & { index: number }>();
  const generation = useRef(0);
  const stale = !!open && (conflicts.get(open.summary.id) ?? 0) >= open.summary.revision;
  const unavailable = stale || geometry || (!!busy && busy !== 'applying');

  // Even reopening the same revision or cancelling a drag ends outstanding reads.
  useLayoutEffect(() => {
    setReview(undefined);
    return () => { generation.current++; };
  }, [open, unavailable, scope]);

  // Keep displayed controls mounted for LabShell's focus restoration. Pending
  // requests cannot cross verification, even if the same account returns.
  useLayoutEffect(() => () => { generation.current++; }, [visible]);

  function currentEditor() {
    const ticket = ++generation.current;
    return () => ticket === generation.current && visible && scope.active() && !unavailable && open
      && (observed.current.get(open.summary.id) ?? 0) < open.summary.revision ? open : undefined;
  }

  async function preview(id: string) {
    if (!open || blocked || unavailable || !visible || !scope.active()) return;
    const current = currentEditor();
    setReview(undefined);
    const proposal = await loadProposal(api, id, open, current);
    if (proposal && current() === open) {
      setError(undefined);
      setNotice(undefined);
      setReview({ ...proposal, index: 0 });
    }
  }

  function apply() {
    if (!review || review.project !== open || unavailable || !visible) return;
    void run('applying', async () => {
      const current = currentEditor();
      try {
        const editor = await acceptProposal(api, review, review.index, current);
        if (!editor || current() !== open) return;
        setOpen(previous => previous === open ? { ...open, editor } : previous);
        title.current?.focus({ preventScroll: true });
      } catch (cause) {
        if (cause instanceof LabError && [403, 409, 422].includes(cause.status)) setReview(undefined);
        throw cause;
      }
    });
  }

  useEffect(() => {
    onDirty(unsaved);
    if (!unsaved) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [unsaved, onDirty]);

  useEffect(() => {
    if (open && scope.active()) title.current?.focus();
  }, [open?.summary.id, scope]);

  async function run(action: Message, work: () => Promise<void>) {
    if (blocked || !scope.active()) return;
    setBusy(action);
    setError(undefined);
    setAccessError(undefined);
    setNotice(undefined);
    try {
      await work();
    } catch (cause) {
      if (action === 'refreshing' && cause instanceof LabError && cause.status === 403 && open && !open.summary.is_owner) {
        forgetShared(open.summary.id);
      }
      if (action === 'updating') setAccessError(errorMessage(cause));
      else setError(errorMessage(cause));
    } finally {
      setBusy(undefined);
    }
  }

  function forgetShared(id: string) {
    setOpen(previous => previous?.summary.id === id ? undefined : previous);
    setProjects(list => list?.filter(item => item.id !== id));
    setListing(true);
  }

  async function read(id: string) {
    try {
      const next = await openProject(await api.read(id));
      setOpen(next);
      setProjects(list => list?.map(item => item.id === id ? next.summary : item));
      setListing(false);
    } catch (cause) {
      if (cause instanceof LabError && cause.status === 403) forgetShared(id);
      throw cause;
    }
  }

  function refresh() {
    return run('refreshing', async () => {
      const list = await api.projects();
      setProjects(list);
      if (!open) return;
      if (open.summary.is_owner) {
        if (list.some(item => item.id === open.summary.id && item.revision > open.summary.revision)) conflict(open.summary);
        return;
      }
      if (!projectAvailable(open.summary, list)) {
        forgetShared(open.summary.id);
        setNotice('revoked');
      } else if (list.some(item => item.id === open.summary.id && item.revision !== open.summary.revision)) {
        await read(open.summary.id);
      }
    });
  }

  useEffect(() => {
    // An account check never reloads the owner's working copy.
    if (visible && (!projects || (open && !open.summary.is_owner))) void refresh();
  }, [visible]);

  function canReplace() {
    return !unsaved || window.confirm(messages[language].discard);
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const image = file.current?.files?.[0];
    const value = name.current!.value.trim();
    if (!value || /[\x00-\x1f\x7f/\\]/.test(value)) return setError('invalidName');
    if (!image || !canReplace()) return;
    void run('creating', async () => {
      const created = await api.create(value, await originalBytes(image));
      setProjects(list => [created, ...(list ?? [])]);
      if (file.current) file.current.value = '';
      if (name.current) name.current.value = '';
      await read(created.id);
    });
  }

  function save() {
    if (!open?.summary.is_owner) return;
    void run('saving', async () => {
      const revision = await api.save(open.summary, await projectEdits(open.image, open.editor));
      const summary = { ...open.summary, revision };
      setOpen({ ...open, saved: open.editor, summary });
      setProjects(list => list?.map(item => item.id === summary.id ? summary : item));
      setNotice('saved');
    });
  }

  function access(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!open?.summary.is_owner) return;
    const recipient = event.currentTarget.querySelector('input')!.value.trim();
    const revoke = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'revoke';
    void run('updating', async () => {
      if (revoke) await api.revoke(open.summary.id, recipient);
      else await api.share(open.summary.id, recipient);
      setNotice(revoke ? 'revokedNotice' : 'sharedNotice');
    });
  }

  const sharing = busy === 'updating' || notice === 'sharedNotice' || notice === 'revokedNotice';
  const status = busy ? t[busy] : notice && t[notice];
  return <div className="lab-workspace">
    <section aria-labelledby="lab-projects">
      <div className="lab-row section-heading">
        <h2 id="lab-projects">{open ?
          <button aria-expanded={listing} onClick={() => setListing(!listing)}>{t.projects}</button> : t.projects}</h2>
        <button id="lab-refresh" disabled={blocked} onClick={refresh}>{t.refresh}</button>
      </div>
      <div hidden={!listing}>
        <form className="lab-create" method="post" autoComplete="off" onSubmit={create} aria-busy={busy === 'creating'}>
          <label>{t.image}
            <input id="lab-file" type="file" required accept="image/png,image/jpeg" disabled={blocked} ref={file}
              onChange={event => {
                const selected = event.currentTarget.files?.[0];
                if (selected && !name.current!.value.trim()) name.current!.value = selected.name.replace(/\.[^.]+$/, '').slice(0, 120);
              }} />
          </label>
          <label>{t.name}<input id="lab-name" required maxLength={120} ref={name} disabled={blocked} /></label>
          <button id="lab-create" className="primary" type="submit" disabled={blocked}>{t.create}</button>
        </form>
        {projects?.length === 0 && <p>{t.empty}</p>}
        <ul className="lab-list">
          {projects?.map(item => <li key={item.id}>
            <button className="project-link" data-project={item.id} disabled={blocked}
              onClick={() => { if (canReplace()) void run('loading', () => read(item.id)); }}>
              <strong>{item.name}</strong>
              <span>{!item.is_owner && t.shared + ' · '}{t.revision.replace('#', String(item.revision))}</span>
            </button>
          </li>)}
        </ul>
      </div>
      <p role="status">{!sharing && status}</p>
      <p role="alert">{error ? t[error] : stale && t.conflict}</p>
      {open && <>
        <div className="lab-row project-heading">
          <div>
            <h2 tabIndex={-1} ref={title}>{open.summary.name}</h2>
            <p>{!open.summary.is_owner && t.shared + ' · '}{open.image.width} × {open.image.height} px · {' '}
              {t.revision.replace('#', String(open.summary.revision))}{unsaved && ' · ' + t.unsaved}</p>
          </div>
          <button id="lab-reload" disabled={blocked}
            onClick={() => { if (canReplace()) void run('loading', () => read(open.summary.id)); }}>{t.reload}</button>
          {open.summary.is_owner && <button id="lab-save" className="primary" onClick={save}
            disabled={blocked || !unsaved || !!open.editor.draft || Number.isNaN(parseCalibration(open.editor.calibration))}>
            {t.save}
          </button>}
        </div>
        <Editor key={open.summary.id} project={open} language={language} busy={!!busy || !visible} active={scope.active}
          review={review?.project === open && !unavailable ? review : undefined}
          choose={index => setReview(previous => previous && { ...previous, index })}
          apply={apply} dismiss={() => { setReview(undefined); title.current?.focus({ preventScroll: true }); }}
          geometry={geometry} setGeometry={setGeometry} change={editor => {
            setOpen({ ...open, editor });
            setNotice(undefined);
          }} />
        {open.summary.is_owner && <details key={'access-' + open.summary.id} className="sharing">
          <summary>{t.sharing}</summary>
          <form method="post" autoComplete="off" onSubmit={access} aria-busy={busy === 'updating'}>
            <label>{t.recipient}<input id="lab-recipient" type="email" required maxLength={254} disabled={blocked} /></label>
            <button type="submit" value="share" disabled={blocked}>{t.share}</button>
            <button type="submit" value="revoke" disabled={blocked}>{t.revoke}</button>
          </form>
          <p role="status">{sharing && status}</p>
          <p role="alert">{accessError && t[accessError]}</p>
        </details>}
      </>}
    </section>
    <Jobs preview={preview} api={api} scope={scope} language={language} visible={visible}
      project={open?.summary.is_owner ? open : undefined} blocked={blocked || stale || !visible} />
  </div>;
}
