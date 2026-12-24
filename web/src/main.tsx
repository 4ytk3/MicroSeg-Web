import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type CSSProperties } from 'react';
import { createRoot } from 'react-dom/client';
import { copy } from './copy';
import { IconButton } from './IconButton';
import { isSpace, type HeldSpace, type WheelMode } from './navigation';
import { Pane, type FileFeedback } from './Pane';
import { newEditor, type EditorState } from './polygon';
import { decodePreview, PreviewSlot, readToken, type Preview } from './preview';
import { downloadSession, encodeSession, loadSession, sessionVersion, SessionError } from './session';
import { FIT, type Transform } from './transform';
import './style.css';

const token = readToken(location.hash, () => {
  history.replaceState(history.state, '', location.pathname + location.search);
}, {
  getItem: key => sessionStorage.getItem(key),
  setItem: (key, value) => sessionStorage.setItem(key, value),
});

const minInspector = 224;
const maxInspector = 400;

const fields = ['A', 'B'] as const;
type Field = typeof fields[number];
type Notice = NonNullable<FileFeedback["notice"]>;
type FieldState = FileFeedback & {
  image?: Preview;
  view: Transform;
  editor: EditorState;
  cleanEditor: EditorState;
  geometryEditing?: boolean;
  sessionRevision: number;
  replacementRevision: number;
  sessionBusy?: boolean;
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
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [focused, setFocused] = useState(false);
  const [inspectorWidth, setInspectorWidth] = useState(270);
  const resizeStart = useRef<{ pointer: number; x: number; width: number } | null>(null);
  const [rail, setRail] = useState<HTMLDivElement | null>(null);
  const [inspectorContent, setInspectorContent] = useState<HTMLDivElement | null>(null);
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  const [lang, setLang] = useState<'ja' | 'en'>('ja');
  const [wheelMode, setWheelMode] = useState<WheelMode>('auto');
  const heldSpace = useRef<HeldSpace | null>(null);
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
  const helpDialog = useRef<HTMLDialogElement>(null);
  const bothLoaded = !!(state.A.image && state.B.image);
  const selected = layout === 'focus' && !state[active].image
    ? fields.find(id => state[id].image) ?? active : active;
  useLayoutEffect(() => { activate(selected); }, [selected]);
  const hasEdits = fields.some(id => dirty(state[id]));

  useEffect(() => { document.documentElement.lang = lang; }, [lang]);
  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (!isSpace(event) || event.repeat || event.altKey || event.ctrlKey || event.metaKey) return;
      heldSpace.current = { used: false };
    }
    function clearSpace() { heldSpace.current = null; }
    function keyup(event: KeyboardEvent) {
      if (!isSpace(event)) return;
      // Consume the release only after navigation, including on native controls.
      if (heldSpace.current?.used) event.preventDefault();
      clearSpace();
    }
    window.addEventListener('keydown', keydown, true);
    window.addEventListener('keyup', keyup, true);
    window.addEventListener('blur', clearSpace);
    return () => {
      window.removeEventListener('keydown', keydown, true);
      window.removeEventListener('keyup', keyup, true);
      window.removeEventListener('blur', clearSpace);
    };
  }, []);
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

  const field = state[selected];
  const { image } = field;
  useLayoutEffect(() => {
    if (inspectorContent) inspectorContent.scrollTop = 0;
  }, [inspectorContent, selected, image, field.sessionRevision]);
  const showInspector = !!image && inspectorOpen && !focused;
  function resizeInspector(width: number) {
    setInspectorWidth(Math.max(minInspector, Math.min(maxInspector, Math.round(width))));
  }

  return (
    <div className="app" data-theme={theme} data-focus={focused}>
      <header className="topbar">
        <div className="brand">MicroSeg Studio</div>
        <div className="work-actions">
          <div className="segments" role="group" aria-label={t.layout}>
            <IconButton icon="single" label={t.focus} aria-pressed={layout === 'focus'} onClick={() => setLayout('focus')} />
            <IconButton icon="split" label={t.compare} aria-pressed={layout === 'compare'} onClick={() => setLayout('compare')} />
          </div>
          {layout === 'focus' && bothLoaded && <div className="segments" role="group" aria-label={t.field}>
            {fields.map(id => <button key={id} aria-label={`${t.field} ${id}`} aria-pressed={active === id} onClick={() => activate(id)}>
              {id}
            </button>)}
          </div>}
        </div>
        <div className="workspace-actions">
          <IconButton icon="inspector" label={t.inspector} aria-pressed={showInspector} aria-controls="studio-inspector" disabled={!image}
            onClick={event => {
              event.currentTarget.focus({ preventScroll: true });
              if (focused) { setFocused(false); setInspectorOpen(true); }
              else setInspectorOpen(!inspectorOpen);
            }} />
          <IconButton icon="focusMode" label={t.focusMode} aria-pressed={focused}
            onClick={event => {
              event.currentTarget.focus({ preventScroll: true });
              setFocused(!focused);
            }} />
        </div>
        <div className="top-actions">
          <IconButton icon={theme === 'dark' ? 'sun' : 'moon'} label={theme === 'dark' ? t.light : t.dark}
            onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')} />
          <div className="segments" role="group" aria-label={t.language}>
            <button lang="ja" aria-pressed={lang === 'ja'} onClick={() => { language.current = 'ja'; setLang('ja'); }}>JA</button>
            <button lang="en" aria-pressed={lang === 'en'} onClick={() => { language.current = 'en'; setLang('en'); }}>EN</button>
          </div>
        </div>
        <div className="top-help">
          <IconButton icon="help" label={t.help} aria-haspopup="dialog" aria-controls="workspace-help"
            onClick={event => {
              event.currentTarget.focus({ preventScroll: true });
              helpDialog.current?.showModal();
            }} />
        </div>
      </header>
      <dialog ref={helpDialog} id="workspace-help" className="workspace-help" aria-labelledby="help-title">
        <div className="help-head">
          <h2 id="help-title">{t.help}</h2>
          <button type="button" autoFocus onClick={() => helpDialog.current?.close()}>{t.closeHelp}</button>
        </div>
        <section>
          <h3>{t.helpWorkspaceTitle}</h3>
          <p>{t.helpWorkspace}</p>
        </section>
        <section>
          <h3>{t.helpViewTitle}</h3>
          <p>{t.gestures} · {t.keyboard}</p>
          <label>
            {t.wheelMode}{' '}
            <select value={wheelMode} onChange={event => setWheelMode(event.currentTarget.value as WheelMode)}>
              <option value="auto">{t.wheelAuto}</option>
              <option value="mouse">{t.wheelMouse}</option>
              <option value="trackpad">{t.wheelTrackpad}</option>
            </select>
          </label>
        </section>
        <section>
          <h3>{t.helpDrawingTitle}</h3>
          <p>{t.helpDrawing}</p>
          <p>{t.helpHistory}</p>
        </section>
        <section>
          <h3>{t.helpMasksTitle}</h3>
          <p>{t.helpMasks}</p>
        </section>
      </dialog>
      <main>
        <h1 className="sr-only">{t[layout]}</h1>
        <input type="file" ref={input} onChange={open} hidden />
        <input type="file" ref={sessionInput} accept=".json,application/json"
          onChange={openSession} hidden />
        {!token && <p className="notice" role="status">{t.launcher}</p>}
        <div className={`workspace ${layout}`} data-inspector={showInspector}
          style={{ '--inspector-width': `${inspectorWidth}px` } as CSSProperties}>
          <div className="tool-rail" ref={setRail} role="group" aria-label={t.tools} hidden={focused} />
          <div className="panes" role="region" aria-label={t.views}>
            {(layout === 'focus' ? [selected] : fields).map(id => {
              const pane = state[id];
              const switched = fieldSwitches.current;
              const suggestionDisabled = id !== selected || !!pane.pending || !!pane.sessionBusy;
              function currentSuggestion() {
                const current = latest.current[id];
                return showInspector && activeField.current === id && switched === fieldSwitches.current
                  && current.image === pane.image && current.sessionRevision === pane.sessionRevision
                  && current.replacementRevision === pane.replacementRevision && !current.pending && !current.sessionBusy;
              }
              function changePane(change: (previous: FieldState) => FieldState) {
                setField(id, previous => previous.image === pane.image && previous.sessionRevision === pane.sessionRevision
                  ? change(previous) : previous);
              }
              return <div className="pane-stack" key={id}>
                <Pane key={`${pane.image?.url}:${pane.sessionRevision}`} id={id} active={id === selected}
                  compare={layout === 'compare'} duplicateName={bothLoaded && state.A.image?.file.name === state.B.image?.file.name}
                  rail={id === selected ? rail : null}
                  inspector={id === selected ? inspectorContent : null}
                  outlineSelectionEnabled={!focused}
                  inspectorVisible={showInspector}
                  revealInspector={() => setInspectorOpen(true)}
                  image={pane.image} token={token} suggestionScope={`${switched}:${pane.replacementRevision}:${!!pane.pending}:${!!pane.sessionBusy}:${showInspector}`}
                  suggestionDisabled={suggestionDisabled} currentSuggestion={currentSuggestion}
                  view={pane.view} editor={pane.editor} t={t} lang={lang} wheelMode={wheelMode} heldSpace={heldSpace}
                  activate={() => activate(id)} open={() => choose(id)}
                  save={() => void saveSession(id)} load={() => chooseSession(id)}
                  fileBusy={!!pane.pending || !!pane.sessionBusy} fileFeedback={pane}
                  changeEditor={change => changePane(previous => ({ ...previous, editor: change(previous.editor) }))}
                  geometryActivity={editing => changePane(previous => ({
                    ...previous, geometryEditing: editing, editor: editing ? { ...previous.editor } : previous.editor,
                  }))}
                  update={change => changePane(previous => ({ ...previous, view: change(previous.view) }))} />
              </div>;
            })}
          </div>
          <aside id="studio-inspector" className="inspector" aria-labelledby="inspector-title" aria-description={`${t.field} ${selected}`} hidden={!showInspector}>
            <div className="inspector-resize" role="separator" tabIndex={0} aria-orientation="vertical"
              aria-label={t.inspectorWidth} aria-controls="studio-inspector"
              aria-valuemin={minInspector} aria-valuemax={maxInspector} aria-valuenow={inspectorWidth}
              onKeyDown={event => {
                const widths: Record<string, number> = {
                  ArrowLeft: inspectorWidth + 16, ArrowRight: inspectorWidth - 16,
                  Home: minInspector, End: maxInspector,
                };
                if (!Object.hasOwn(widths, event.key)) return;
                event.preventDefault();
                resizeInspector(widths[event.key]);
              }}
              onPointerDown={event => {
                if (!event.isPrimary || event.button !== 0) return;
                event.currentTarget.setPointerCapture(event.pointerId);
                const width = event.currentTarget.parentElement!.getBoundingClientRect().width;
                resizeStart.current = { pointer: event.pointerId, x: event.clientX, width };
              }}
              onPointerMove={event => {
                const start = resizeStart.current;
                if (start?.pointer === event.pointerId) resizeInspector(start.width + start.x - event.clientX);
              }}
              onLostPointerCapture={() => { resizeStart.current = null; }} />
            <h2 id="inspector-title">{t.inspector}</h2>
            <div className="inspector-content" ref={setInspectorContent} />
          </aside>
        </div>
        <footer><span>{image ? t.displayOnly : t.limits}</span></footer>
      </main>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
