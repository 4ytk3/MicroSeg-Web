import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { copy, type Copy } from './copy';
import { IconButton } from './IconButton';
import { Pane } from './Pane';
import { newEditor, type EditorState } from './polygon';
import { decodePreview, PreviewError, PreviewSlot, readToken, type Preview } from './preview';
import { downloadSession, encodeSession, loadSession, sessionVersion, SessionError } from './session';
import { FIT, type Transform } from './transform';
import './style.css';

const token = readToken(location.hash, () => {
  history.replaceState(history.state, '', location.pathname + location.search);
}, {
  getItem: key => sessionStorage.getItem(key),
  setItem: (key, value) => sessionStorage.setItem(key, value),
});

const fields = ['A', 'B'] as const;
type Field = typeof fields[number];
type Notice = { key: keyof Copy; error?: boolean };
type FieldState = {
  image?: Preview;
  view: Transform;
  editor: EditorState;
  cleanEditor: EditorState;
  geometryEditing?: boolean;
  sessionRevision: number;
  replacementRevision: number;
  sessionBusy?: boolean;
  notice?: Notice;
  pending?: boolean;
  error?: unknown;
};
type SessionRequest = { id: Field; image: Preview; editor: EditorState };

function emptyField(image?: Preview, notice?: Notice): FieldState {
  const editor = newEditor();
  return { image, view: FIT, editor, cleanEditor: editor, sessionRevision: 0, replacementRevision: 0, notice };
}

function dirty({ editor, cleanEditor, geometryEditing }: FieldState) {
  return geometryEditing || editor.draft !== null || editor.polygons !== cleanEditor.polygons
    || editor.calibration !== cleanEditor.calibration || editor.selected !== cleanEditor.selected
    || editor.nextId !== cleanEditor.nextId || editor.past !== cleanEditor.past || editor.future !== cleanEditor.future;
}

function App() {
  const [layout, setLayout] = useState<'focus' | 'compare'>('focus');
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  const [lang, setLang] = useState<'ja' | 'en'>('ja');
  const language = useRef(lang);
  const [active, setActive] = useState<Field>('A');
  const activeField = useRef<Field>('A');
  const fieldSwitches = useRef(0);
  const [state, setState] = useState(() => ({ A: emptyField(), B: emptyField() }));
  // Async completions and event handlers share the latest snapshots, including
  // edits queued before React has rendered them.
  const latest = useRef(state);
  const [slots] = useState(() => ({ A: new PreviewSlot(), B: new PreviewSlot() }));
  const input = useRef<HTMLInputElement>(null);
  const target = useRef<{ id: Field; editor: EditorState; image?: Preview } | null>(null);
  const sessionInput = useRef<HTMLInputElement>(null);
  const sessions = useRef<Partial<Record<Field, SessionRequest>>>({});
  const sessionChoice = useRef<SessionRequest | null>(null);
  const t = copy[lang];
  const hasEdits = fields.some(id => dirty(state[id]));

  useEffect(() => { document.documentElement.lang = lang; }, [lang]);
  useEffect(() => () => {
    sessions.current = {};
    for (const field of fields) slots[field].dispose();
  }, [slots]);
  useEffect(() => {
    if (!hasEdits) return;
    function warn(event: BeforeUnloadEvent) {
      if (!fields.some(id => dirty(latest.current[id]))) return;
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [hasEdits]);

  useEffect(() => {
    const original = input.current!;
    const sidecar = sessionInput.current!;
    function cancelOriginal() { target.current = null; }
    function cancelSidecar() {
      const request = sessionChoice.current;
      sessionChoice.current = null;
      if (request) finishSession(request);
    }
    original.addEventListener('cancel', cancelOriginal);
    sidecar.addEventListener('cancel', cancelSidecar);
    return () => {
      original.removeEventListener('cancel', cancelOriginal);
      sidecar.removeEventListener('cancel', cancelSidecar);
    };
  }, []);

  function setField(id: Field, change: (previous: FieldState) => FieldState) {
    const previous = latest.current;
    const next = change(previous[id]);
    if (next === previous[id]) return;
    latest.current = { ...previous, [id]: next };
    setState(latest.current);
  }

  function finishSession(request: SessionRequest, notice?: Notice, editor?: EditorState) {
    if (sessions.current[request.id] !== request) return;
    delete sessions.current[request.id];
    setField(request.id, previous => ({
      ...previous, sessionBusy: false, notice,
      ...(editor ? { editor, cleanEditor: editor, sessionRevision: previous.sessionRevision + 1 } : {}),
    }));
  }

  function activate(id: Field) {
    if (activeField.current === id) return;
    activeField.current = id;
    fieldSwitches.current++;
    setActive(id);
  }

  function choose(id: Field) {
    const { editor, image } = latest.current[id];
    target.current = { id, editor, image };
    input.current?.click();
  }

  function confirmDiscard(id: Field, image: Preview, key: 'confirmReplaceImage' | 'confirmLoadSession') {
    const locale = language.current;
    const labels = copy[locale];
    const filename = image.file.name;
    const name = locale === 'ja' ? `（${filename}）` : ` (${filename})`;
    return window.confirm(`${labels.field} ${id}${name}\n\n${labels[key]}`);
  }

  function open(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    const choice = target.current;
    target.current = null;
    if (!file || !choice) return;
    const { id, editor, image } = choice;
    const request = sessions.current[id];
    if (request) finishSession(request, { key: 'sessionConflict', error: true });
    setField(id, previous => ({ ...previous, pending: true, error: undefined,
      notice: request ? previous.notice : undefined, replacementRevision: previous.replacementRevision + 1 }));
    let notice: Notice | undefined;
    void slots[id].load(signal => decodePreview(file, token, signal), result => {
      setField(id, previous => {
        if ('image' in result) return emptyField(result.image, previous.notice);
        if ('discarded' in result) return { ...previous, pending: false, notice };
        return { ...previous, pending: false, error: result.error };
      });
    }, () => {
      const current = latest.current[id];
      if (current.image !== image || current.editor !== editor || current.geometryEditing) {
        notice = { key: 'replacementConflict', error: true };
        return false;
      }
      if (image && dirty(current) && !confirmDiscard(id, image, 'confirmReplaceImage')) {
        notice = { key: 'replacementCanceled' };
        return false;
      }
      return true;
    });
  }

  function startSession(id: Field, key: 'sessionSaving' | 'sessionLoading') {
    const { image, editor, pending, geometryEditing } = latest.current[id];
    if (!image || pending || sessions.current[id]) return;
    if (geometryEditing) {
      setField(id, previous => ({ ...previous, notice: { key: 'sessionEditInProgress', error: true } }));
      return;
    }
    const request = { id, image, editor };
    sessions.current[id] = request;
    setField(id, previous => ({ ...previous, sessionBusy: true, error: undefined, notice: { key } }));
    return request;
  }

  function sessionUnchanged(request: SessionRequest) {
    if (sessions.current[request.id] !== request) return false;
    const field = latest.current[request.id];
    if (field.editor === request.editor && field.image === request.image && !field.pending && !field.geometryEditing) return true;
    finishSession(request, { key: 'sessionConflict', error: true });
    return false;
  }

  function sessionFailed(request: SessionRequest, error: unknown) {
    if (sessionUnchanged(request)) {
      finishSession(request, { key: error instanceof SessionError ? error.code : 'sessionFailed', error: true });
    }
  }

  async function saveSession(id: Field) {
    const request = startSession(id, 'sessionSaving');
    if (!request) return;
    try {
      const json = await encodeSession(request.image, request.editor);
      if (!sessionUnchanged(request)) return;
      downloadSession(json, sessionVersion(request.editor));
      // The browser can cancel the download after this request.
      finishSession(request, { key: 'sessionDownloadRequested' });
    } catch (error) {
      sessionFailed(request, error);
    }
  }

  function chooseSession(id: Field) {
    const request = startSession(id, 'sessionLoading');
    if (!request) return;
    sessionChoice.current = request;
    sessionInput.current?.click();
  }

  async function openSession(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    const request = sessionChoice.current;
    sessionChoice.current = null;
    if (!request || !sessionUnchanged(request)) return;
    if (!file) {
      finishSession(request);
      return;
    }
    try {
      const editor = await loadSession(file, request.image);
      if (!sessionUnchanged(request)) return;
      const current = latest.current[request.id];
      if (dirty(current) && !confirmDiscard(request.id, request.image, 'confirmLoadSession')) {
        finishSession(request, { key: 'sessionCanceled' });
        return;
      }
      finishSession(request, { key: 'sessionLoaded' }, { ...editor, overlay: current.editor.overlay });
    } catch (error) {
      sessionFailed(request, error);
    }
  }

  function errorText(error: unknown) {
    const labels: Record<number, string> = {
      401: t.launcher, 403: t.forbidden, 413: t.tooLarge, 415: t.unsupported, 422: t.invalid,
    };
    if (!(error instanceof PreviewError)) return t.failed;
    const label = labels[error.status] ?? t.failed;
    return error.message ? `${label} ${error.message}` : label;
  }

  const field = state[active];
  const { image } = field;
  const intl = new Intl.NumberFormat(lang);

  return (
    <div className="app" data-theme={theme}>
      <header className="topbar">
        <div className="brand"><span aria-hidden="true" className="brand-mark"><i /></span>MicroSeg
        </div>
        <div className="work-actions">
          <div className="segments" role="group" aria-label={t.layout}>
            <IconButton icon="single" label={t.focus} aria-pressed={layout === 'focus'} onClick={() => setLayout('focus')} />
            <IconButton icon="split" label={t.compare} aria-pressed={layout === 'compare'} onClick={() => setLayout('compare')} />
          </div>
          <div className="segments" role="group" aria-label={t.field}>
            {fields.map(id => <button key={id} aria-label={`${t.field} ${id}`} aria-pressed={active === id} onClick={() => activate(id)}>
              {id}
            </button>)}
          </div>
        </div>
        <div className="top-actions">
          <IconButton icon={theme === 'dark' ? 'sun' : 'moon'} label={theme === 'dark' ? t.light : t.dark}
            onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')} />
          <div className="segments" role="group" aria-label={t.language}>
            <button lang="ja" aria-pressed={lang === 'ja'} onClick={() => { language.current = 'ja'; setLang('ja'); }}>JA</button>
            <button lang="en" aria-pressed={lang === 'en'} onClick={() => { language.current = 'en'; setLang('en'); }}>EN</button>
          </div>
        </div>
      </header>
      <main>
        <h1 className="sr-only">{t[layout]}</h1>
        <input type="file" ref={input} onChange={open} hidden />
        <input type="file" ref={sessionInput} accept=".json,application/json"
          onChange={openSession} hidden />
        {!token && <p className="notice">{t.launcher}</p>}
        <div className={`workspace ${layout}`}>
          <div className="panes" role="region" aria-label={t.views}>
            {(layout === 'focus' ? [active] : fields).map(id => {
              const pane = state[id];
              const switched = fieldSwitches.current;
              function currentSuggestion() {
                const current = latest.current[id];
                return activeField.current === id && switched === fieldSwitches.current
                  && current.image === pane.image && current.sessionRevision === pane.sessionRevision
                  && current.replacementRevision === pane.replacementRevision && !current.pending && !current.sessionBusy;
              }
              function changePane(change: (previous: FieldState) => FieldState) {
                setField(id, previous => previous.image === pane.image && previous.sessionRevision === pane.sessionRevision
                  ? change(previous) : previous);
              }
              return <div className="pane-stack" key={id}>
                <Pane key={`${pane.image?.url}:${pane.sessionRevision}`} id={id} active={id === active}
                  image={pane.image} token={token} suggestionScope={`${switched}:${pane.replacementRevision}:${!!pane.pending}:${!!pane.sessionBusy}`}
                  suggestionDisabled={id !== active || !!pane.pending || !!pane.sessionBusy} currentSuggestion={currentSuggestion}
                  view={pane.view} editor={pane.editor} t={t} lang={lang}
                  activate={() => activate(id)} open={() => choose(id)}
                  save={() => void saveSession(id)} load={() => chooseSession(id)}
                  fileBusy={!!pane.pending || !!pane.sessionBusy}
                  changeEditor={change => changePane(previous => ({ ...previous, editor: change(previous.editor) }))}
                  geometryActivity={editing => changePane(previous => ({
                    ...previous, geometryEditing: editing, editor: editing ? { ...previous.editor } : previous.editor,
                  }))}
                  update={change => changePane(previous => ({ ...previous, view: change(previous.view) }))}>
                  {pane.pending && <div className="pane-message" role="status">{t.loading}</div>}
                  {pane.error != null && <div className="pane-message error" role="alert">{errorText(pane.error)}</div>}
                  {pane.notice && <div className={`pane-message${pane.notice.error ? ' error' : ''}`}
                    role={pane.notice.error ? 'alert' : 'status'}>{t[pane.notice.key]}</div>}
                </Pane>
              </div>;
            })}
          </div>
          {image && <aside className="inspector" aria-labelledby="details">
            <h2 id="details">{t.metadata}</h2>
            <dl>
              <div><dt>{t.file}</dt><dd className="detail-name">{image.file.name}</dd></div>
              <div><dt>{t.dimensions}</dt><dd>{intl.format(image.width)} × {intl.format(image.height)} px</dd></div>
              <div><dt>{t.depth}</dt><dd>{image.bitDepth} bit</dd></div>
              <div><dt>{t.bytes}</dt><dd>{intl.format(image.file.size)} B</dd></div>
            </dl>
          </aside>}
        </div>
        <footer><span>{image ? t.displayOnly : t.limits}</span>{image && <span>{t.gestures}</span>}</footer>
      </main>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
