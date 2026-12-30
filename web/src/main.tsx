import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type CSSProperties, type DragEvent, type MouseEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { usePreference } from './preferences';
import { copy } from './copy';
import { ORIGINAL_DISPLAY, type DisplayAdjustments } from './displayAdjustments';
import { Filmstrip } from './Filmstrip';
import { IconButton } from './IconButton';
import { hasOpenPopover, isSpace, type HeldSpace, type WheelMode } from './navigation';
import { Pane, previewErrorText, type FileFeedback } from './Pane';
import { OpenSamples } from './ParticleStatisticsPanel';
import { newEditor, type EditorState } from './polygon';
import { decodePreview, PreviewSlot, readToken, type Preview } from './preview';
import { downloadSession, encodeSession, loadSession, sessionVersion, SessionError } from './session';
import { DraftMenu, recoveryError, RecoverySettings } from './Recovery';
import { useDrafts } from './useDrafts';
import { restoreDraft, type Offer } from './drafts';
import { checkDraft } from './draftStore';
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
  hidden: ReadonlySet<number>;
  editor: EditorState;
  cleanEditor: EditorState;
  geometryEditing?: boolean;
  sessionRevision: number;
  replacementRevision: number;
  sessionBusy?: boolean;
};
type ImageId = number;
type SessionRequest = { id: ImageId; field: Field; image: Preview; editor: EditorState };

function emptyField(image?: Preview, notice?: Notice): FieldState {
  const editor = newEditor();
  return { image, view: FIT, hidden: new Set(), editor, cleanEditor: editor, sessionRevision: 0, replacementRevision: 0, notice };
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
  const [theme, setTheme] = usePreference('theme');
  const [lang, setLang] = usePreference('lang');
  const [wheelMode, setWheelMode] = usePreference('wheelMode');
  const heldSpace = useRef<HeldSpace | null>(null);
  const language = useRef(lang);
  const [active, setActive] = useState<Field>('A');
  const [maskOpacity, setMaskOpacity] = useState<Record<Field, number>>({ A: 100, B: 100 });
  const [display, setDisplay] = useState<Record<Field, DisplayAdjustments>>({ A: ORIGINAL_DISPLAY, B: ORIGINAL_DISPLAY });
  const [maskScoreThreshold, setMaskScoreThreshold] = useState('0.5');
  const activeField = useRef<Field>('A');
  const fieldSwitches = useRef(0);
  const [state, setState] = useState<Record<ImageId, FieldState>>(() => ({ 1: emptyField(), 2: emptyField() }));
  const recovery = useDrafts(state);
  // Update the snapshots before React renders so async work sees queued edits.
  const latest = useRef(state);
  const [panes, setPanes] = useState<Record<Field, ImageId>>({ A: 1, B: 2 });
  const assignments = useRef(panes);
  const nextId = useRef(3);
  const slots = useRef(new Map<ImageId, PreviewSlot>());
  const input = useRef<HTMLInputElement>(null);
  const addInput = useRef<HTMLInputElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const stripButton = useRef<HTMLButtonElement>(null);
  const restoreFieldFocus = useRef(false);
  const fieldSwitchRef = useCallback((node: HTMLDivElement | null) => {
    if (node) return () => { restoreFieldFocus.current = node.contains(document.activeElement); };
  }, []);
  const target = useRef<{ id: ImageId; field: Field; editor: EditorState; image?: Preview } | null>(null);
  const restoreDraftFocus = useRef<Field | null>(null);
  const sessionInput = useRef<HTMLInputElement>(null);
  const sessions = useRef<Partial<Record<ImageId, SessionRequest>>>({});
  const sessionChoice = useRef<SessionRequest | null>(null);
  const queue = useRef(Promise.resolve());
  const alive = useRef(true);
  const [adding, setAdding] = useState(0);
  const [addErrors, setAddErrors] = useState<{ name: string; error: unknown }[]>([]);
  const [stripOpen, setStripOpen] = useState(true);
  const t = copy[lang];
  const helpDialog = useRef<HTMLDialogElement>(null);
  const bothLoaded = fields.every(field => !!state[panes[field]].image);
  const selected = layout === 'focus' && !state[panes[active]].image
    ? fields.find(field => state[panes[field]].image) ?? active : active;
  const selectedId = panes[selected];
  const loaded = Object.keys(state).map(Number).filter(id => !!state[id].image);
  const samples = loaded.map(id => {
    const { image, editor, hidden } = state[id];
    return { id, file: image!.file, polygons: editor.polygons, calibration: editor.calibration, hidden };
  });
  const samplesBusy = adding > 0 || Object.values(state).some(field =>
    field.pending || field.sessionBusy || field.geometryEditing || field.editor.draft !== null);
  const showStrip = loaded.length >= 2 && stripOpen && !focused;
  const showFieldSwitch = layout === 'focus' && loaded.length === 2 && bothLoaded;
  useLayoutEffect(() => { activate(selected); }, [selected]);
  useLayoutEffect(() => {
    const lostFocus = restoreFieldFocus.current;
    restoreFieldFocus.current = false;
    if (showFieldSwitch || !lostFocus || document.activeElement !== document.body) return;
    const button = stripButton.current;
    (button && !button.disabled ? button : addButton.current)?.focus({ preventScroll: true });
  }, [showFieldSwitch]);

  useEffect(() => { document.documentElement.lang = lang; }, [lang]);
  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (!isSpace(event) || event.repeat || event.altKey || event.ctrlKey || event.metaKey) return;
      heldSpace.current = hasOpenPopover() ? null : { used: false };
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
    alive.current = false;
    for (const slot of slots.current.values()) slot.dispose();
    slots.current.clear();
  }, []);
  useEffect(() => {
    function warn(event: BeforeUnloadEvent) {
      if (!Object.values(latest.current).some(dirty)) return;
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);

  useEffect(() => {
    const original = input.current!;
    const sidecar = sessionInput.current!;
    function cancelSidecar() {
      const request = sessionChoice.current;
      sessionChoice.current = null;
      if (request) finishSession(request);
    }
    original.addEventListener('cancel', cancelPicker);
    sidecar.addEventListener('cancel', cancelSidecar);
    return () => {
      original.removeEventListener('cancel', cancelPicker);
      sidecar.removeEventListener('cancel', cancelSidecar);
    };
  }, []);

  function publish(next: Record<ImageId, FieldState>) {
    latest.current = next;
    setState(next);
  }

  function setField(id: ImageId, change: (previous: FieldState) => FieldState) {
    const previous = latest.current[id];
    if (!previous) return;
    const next = change(previous);
    if (next !== previous) publish({ ...latest.current, [id]: next });
  }

  function slotFor(id: ImageId) {
    let slot = slots.current.get(id);
    if (!slot) {
      slot = new PreviewSlot();
      slots.current.set(id, slot);
    }
    return slot;
  }

  function removeImage(id: ImageId) {
    delete sessions.current[id];
    if (sessionChoice.current?.id === id) sessionChoice.current = null;
    if (target.current?.id === id) target.current = null;
    slots.current.get(id)?.dispose();
    slots.current.delete(id);
    const next = { ...latest.current };
    delete next[id];
    publish(next);
  }

  function canReleaseSlot(id: ImageId) {
    const { image, pending } = latest.current[id];
    return !image && !pending && target.current?.id !== id;
  }

  function cancelPicker() {
    const choice = target.current;
    target.current = null;
    if (choice && !Object.values(assignments.current).includes(choice.id) && canReleaseSlot(choice.id)) {
      removeImage(choice.id);
    }
  }

  function resetDisplay(field: Field, other?: Field) {
    setDisplay(previous => ({ ...previous, [field]: ORIGINAL_DISPLAY, ...(other && { [other]: ORIGINAL_DISPLAY }) }));
  }

  function assign(field: Field, id: ImageId) {
    const previous = assignments.current;
    const displaced = previous[field];
    if (displaced === id) return;
    const other = field === 'A' ? 'B' : 'A';
    const swap = previous[other] === id;
    assignments.current = { ...previous, [field]: id, ...(swap ? { [other]: displaced } : {}) };
    fieldSwitches.current++;
    setPanes(assignments.current);
    resetDisplay(field, swap ? other : undefined);
    if (!swap && canReleaseSlot(displaced)) removeImage(displaced);
  }

  function hiddenImage() {
    const { A, B } = assignments.current;
    return Object.keys(latest.current).map(Number)
      .find(id => id !== A && id !== B && !!latest.current[id].image);
  }

  function placeInVacancy(id: ImageId) {
    const active = activeField.current;
    const other = active === 'A' ? 'B' : 'A';
    const vacancy = ([active, other] as const).find(field => canReleaseSlot(assignments.current[field]));
    if (vacancy) assign(vacancy, id);
    else if (fields.every(field => !latest.current[assignments.current[field]].image)) {
      // Keep the first image reachable without displacing an open file picker.
      assign(assignments.current[active] === target.current?.id ? other : active, id);
    }
  }

  function appendFiles(files: File[]) {
    if (!files.length) return;
    setAddErrors([]);
    setAdding(count => count + files.length);
    for (const file of files) {
      const id = nextId.current++;
      // Serialize preview decodes so a large drop doesn't decode every file at once.
      queue.current = queue.current.then(async () => {
        if (!alive.current) return;
        await slotFor(id).load(signal => decodePreview(file, token, signal), result => {
          if ('image' in result) {
            publish({ ...latest.current, [id]: emptyField(result.image) });
            placeInVacancy(id);
          } else if ('error' in result) {
            slots.current.delete(id);
            setAddErrors(errors => [...errors, { name: file.name, error: result.error }]);
          }
          setAdding(count => count - 1);
        });
      });
    }
  }

  function dropFiles(event: DragEvent) {
    if (!Array.from(event.dataTransfer.types).includes('Files')) return;
    event.preventDefault();
    appendFiles(Array.from(event.dataTransfer.files));
  }

  function selectImage(id: ImageId) {
    const current = activeField.current;
    const existing = fields.find(field => assignments.current[field] === id);
    if (layout === 'focus' && existing) activate(existing);
    else assign(current, id);
  }

  function closeImage(event: MouseEvent<HTMLButtonElement>) {
    const field = activeField.current;
    const id = assignments.current[field];
    const current = latest.current[id];
    if (!current.image || (dirty(current) && !confirmDiscard(field, current.image, 'confirmCloseImage'))) return;
    const fallback = hiddenImage();
    if (fallback !== undefined) assign(field, fallback);
    else {
      const empty = nextId.current++;
      publish({ ...latest.current, [empty]: emptyField() });
      assign(field, empty);
    }
    removeImage(id);
    if (fallback !== undefined || (layout === 'focus' && latest.current[assignments.current[field === 'A' ? 'B' : 'A']].image)) {
      event.currentTarget.focus({ preventScroll: true });
    } else addButton.current?.focus({ preventScroll: true });
  }

  function finishSession(request: SessionRequest, notice?: Notice, editor?: EditorState, recovered = false) {
    if (sessions.current[request.id] !== request) return;
    delete sessions.current[request.id];
    setField(request.id, previous => ({
      ...previous, sessionBusy: false, notice,
      ...(editor ? { editor, hidden: new Set<number>(), cleanEditor: recovered ? previous.cleanEditor : editor,
        sessionRevision: previous.sessionRevision + 1 } : {}),
    }));
  }

  function activate(id: Field) {
    if (activeField.current === id) return;
    activeField.current = id;
    fieldSwitches.current++;
    setActive(id);
  }

  function choose(id: Field) {
    cancelPicker();
    const assigned = assignments.current[id];
    const { editor, image } = latest.current[assigned];
    target.current = { id: assigned, field: id, editor, image };
    input.current?.click();
  }

  function confirmDiscard(id: Field, image: Preview, key: 'confirmReplaceImage' | 'confirmLoadSession' | 'confirmCloseImage' | 'confirmRestore') {
    const locale = language.current;
    const labels = copy[locale];
    const filename = image.file.name;
    const name = locale === 'ja' ? `（${filename}）` : ` (${filename})`;
    return window.confirm(`${labels.field} ${id}${name}\n\n${labels[key]}`);
  }

  function open(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file) {
      cancelPicker();
      return;
    }
    const choice = target.current;
    target.current = null;
    if (!choice) return;
    const { id, field, editor, image } = choice;
    const request = sessions.current[id];
    if (request) finishSession(request, { key: 'sessionConflict', error: true });
    setField(id, previous => ({ ...previous, pending: true, error: undefined,
      notice: request ? previous.notice : undefined, replacementRevision: previous.replacementRevision + 1 }));
    let notice: Notice | undefined;
    void slotFor(id).load(signal => decodePreview(file, token, signal), result => {
      if (!image && 'error' in result && !Object.values(assignments.current).includes(id)) {
        setAddErrors(errors => [...errors, { name: file.name, error: result.error }]);
        removeImage(id);
        return;
      }
      setField(id, previous => {
        if ('image' in result) return emptyField(result.image, previous.notice);
        if ('discarded' in result) return { ...previous, pending: false, notice };
        return { ...previous, pending: false, error: result.error };
      });
      if ('image' in result) {
        const displayed = fields.find(field => assignments.current[field] === id);
        if (displayed) resetDisplay(displayed);
        else if (!image) placeInVacancy(id);
      }
    }, () => {
      const current = latest.current[id];
      if (current.image !== image || current.editor !== editor || current.geometryEditing) {
        notice = { key: 'replacementConflict', error: true };
        return false;
      }
      if (image && dirty(current) && !confirmDiscard(field, image, 'confirmReplaceImage')) {
        notice = { key: 'replacementCanceled' };
        return false;
      }
      return true;
    });
  }

  function startSession(field: Field, id: ImageId, key: 'sessionSaving' | 'sessionLoading') {
    const { image, editor, pending, geometryEditing } = latest.current[id];
    if (!image || pending || sessions.current[id]) return;
    if (geometryEditing) {
      setField(id, previous => ({ ...previous, notice: { key: 'sessionEditInProgress', error: true } }));
      return;
    }
    const request = { id, field, image, editor };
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

  async function saveSession(field: Field, id: ImageId) {
    const request = startSession(field, id, 'sessionSaving');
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

  function chooseSession(field: Field, id: ImageId) {
    const request = startSession(field, id, 'sessionLoading');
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
      if (dirty(current) && !confirmDiscard(request.field, request.image, 'confirmLoadSession')) {
        finishSession(request, { key: 'sessionCanceled' });
        return;
      }
      finishSession(request, { key: 'sessionLoaded' }, { ...editor, overlay: current.editor.overlay });
    } catch (error) {
      sessionFailed(request, error);
    }
  }

  async function recover(field: Field, id: ImageId, draft: Offer) {
    if (!recovery.epoch) return;
    const request = startSession(field, id, 'sessionLoading');
    if (!request) return;
    try {
      const editor = await restoreDraft(draft.version, request.image);
      await checkDraft(recovery.epoch, draft.record);
      if (!sessionUnchanged(request)) return;
      const current = latest.current[id];
      if (dirty(current) || current.sessionRevision > 0) {
        if (!confirmDiscard(field, request.image, 'confirmRestore')) {
          finishSession(request, { key: 'sessionCanceled' });
          return;
        }
        // Another tab can change the record or consent while the dialog is open.
        await checkDraft(recovery.epoch, draft.record);
        if (!sessionUnchanged(request)) return;
      }
      recovery.defer(request.image);
      if (document.activeElement?.getAttribute('popovertarget') === `recovery-${field}`) {
        restoreDraftFocus.current = field;
      }
      finishSession(request, { key: 'sessionRecovered' }, { ...editor, overlay: latest.current[id].editor.overlay }, true);
    } catch {
      if (sessionUnchanged(request)) finishSession(request, { key: 'sessionRecoveryFailed', error: true });
    }
  }

  useLayoutEffect(() => {
    const field = restoreDraftFocus.current;
    if (!field) return;
    restoreDraftFocus.current = null;
    document.querySelector<HTMLButtonElement>(`[popovertarget="recovery-${field}"]`)?.focus({ preventScroll: true });
  }, [state]);

  const field = state[selectedId];
  const { image } = field;
  useLayoutEffect(() => {
    if (inspectorContent) inspectorContent.scrollTop = 0;
  }, [inspectorContent, selected, selectedId, image, field.sessionRevision]);
  const showInspector = !!image && inspectorOpen && !focused;
  function resizeInspector(width: number) {
    setInspectorWidth(Math.max(minInspector, Math.min(maxInspector, Math.round(width))));
  }

  return (
    <div className="app" data-theme={theme} data-focus={focused} data-filmstrip={showStrip}
      onDragOver={event => {
        if (Array.from(event.dataTransfer.types).includes('Files')) {
          event.preventDefault();
          event.dataTransfer.dropEffect = 'copy';
        }
      }} onDrop={dropFiles}>
      <header className="topbar">
        <div className="brand">MicroSeg Studio</div>
        <div className="work-actions">
          <div className="segments" role="group" aria-label={t.layout}>
            <IconButton icon="single" label={t.focus} aria-pressed={layout === 'focus'} onClick={() => setLayout('focus')} />
            <IconButton icon="split" label={t.compare} aria-pressed={layout === 'compare'} onClick={() => setLayout('compare')} />
          </div>
          {showFieldSwitch && <div ref={fieldSwitchRef} className="segments" role="group" aria-label={t.field}>
            {fields.map(id => <button key={id} aria-label={`${t.field} ${id}`} aria-pressed={active === id} onClick={() => activate(id)}>
              {id}
            </button>)}
          </div>}
        </div>
        <div className="workspace-actions">
          <IconButton ref={addButton} icon="plus" label={t.addImages} onClick={() => addInput.current?.click()} />
          <IconButton ref={stripButton} icon="filmstrip" label={t.filmstrip} aria-expanded={showStrip} aria-controls="studio-filmstrip"
            disabled={loaded.length < 2} onClick={() => {
              if (focused) { setFocused(false); setStripOpen(true); }
              else setStripOpen(!stripOpen);
            }} />
          <IconButton icon="cancel" label={t.closeImage} disabled={!image} onClick={closeImage} />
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
          <IconButton icon="settings" label={t.settings} popoverTarget="workspace-settings" />
          <div id="workspace-settings" className="control-popover settings-popover" popover="auto" role="group" aria-label={t.settings}>
            <button onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>
              {theme === 'dark' ? t.light : t.dark}
            </button>
            <div className="segments" role="group" aria-label={t.language}>
              <button lang="ja" aria-pressed={lang === 'ja'} onClick={() => { language.current = 'ja'; setLang('ja'); }}>JA</button>
              <button lang="en" aria-pressed={lang === 'en'} onClick={() => { language.current = 'en'; setLang('en'); }}>EN</button>
            </div>
            <RecoverySettings lang={lang} recovery={recovery} />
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
          <p>{t.helpFilmstrip}</p>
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
        <input type="file" ref={addInput} multiple hidden onChange={event => {
          appendFiles(Array.from(event.currentTarget.files ?? []));
          event.currentTarget.value = '';
        }} />
        <input type="file" ref={input} onChange={open} hidden />
        <input type="file" ref={sessionInput} accept=".json,application/json"
          onChange={openSession} hidden />
        {!token && <p className="notice" role="status">{t.launcher}</p>}
        {(adding > 0 || addErrors.length > 0) && <div className="filmstrip-feedback">
          {adding > 0 && <div role="status">{t.loading}</div>}
          {addErrors.length > 0 && <div className="filmstrip-errors">
            <ul role="alert">{addErrors.map(({ name, error }, index) =>
              <li key={index}><bdi>{name}</bdi> · {previewErrorText(error, t)}</li>)}</ul>
            <IconButton icon="cancel" label={t.dismissErrors} onClick={() => {
              setAddErrors([]);
              addButton.current?.focus({ preventScroll: true });
            }} />
          </div>}
        </div>}
        <div className={`workspace ${layout}`} data-inspector={showInspector}
          style={{ '--inspector-width': `${inspectorWidth}px` } as CSSProperties}>
          <div className="tool-rail" ref={setRail} role="group" aria-label={t.tools} hidden={focused} />
          <OpenSamples value={{ images: samples, reference: selectedId, busy: samplesBusy }}>
          <div className="panes" role="region" aria-label={t.views}>
            {(layout === 'focus' ? [selected] : fields).map(id => {
              const imageId = panes[id];
              const pane = state[imageId];
              const drafts = pane.image && recovery.views.get(pane.image);
              const switched = fieldSwitches.current;
              const suggestionDisabled = id !== selected || !!pane.pending || !!pane.sessionBusy;
              function currentSuggestion() {
                const current = latest.current[imageId];
                return !!current && showInspector && activeField.current === id && switched === fieldSwitches.current
                  && assignments.current[id] === imageId
                  && current.image === pane.image && current.sessionRevision === pane.sessionRevision
                  && current.replacementRevision === pane.replacementRevision && !current.pending && !current.sessionBusy;
              }
              function changePane(change: (previous: FieldState) => FieldState) {
                setField(imageId, previous => previous.image === pane.image && previous.sessionRevision === pane.sessionRevision
                  ? change(previous) : previous);
              }
              return <div className="pane-stack" key={id}>
                <Pane key={`${imageId}:${pane.image?.url}:${pane.sessionRevision}`} id={id} active={id === selected}
                  compare={layout === 'compare'} duplicateName={bothLoaded && state[panes.A].image?.file.name === state[panes.B].image?.file.name}
                  rail={id === selected ? rail : null}
                  inspector={id === selected && showInspector ? inspectorContent : null}
                  outlineSelectionEnabled={!focused}
                  inspectorVisible={showInspector}
                  revealInspector={() => setInspectorOpen(true)}
                  image={pane.image} token={token} suggestionScope={`${switched}:${pane.replacementRevision}:${!!pane.pending}:${!!pane.sessionBusy}:${showInspector}`}
                  suggestionDisabled={suggestionDisabled} currentSuggestion={currentSuggestion}
                  view={pane.view} editor={pane.editor} hidden={pane.hidden}
                  display={display[id]} setDisplay={value => setDisplay(previous => ({ ...previous, [id]: value }))}
                  maskOpacity={maskOpacity[id]}
                  setMaskOpacity={opacity => setMaskOpacity(old => ({ ...old, [id]: opacity }))}
                  maskScoreThreshold={maskScoreThreshold} setMaskScoreThreshold={setMaskScoreThreshold}
                  toggleVisibility={annotation => changePane(previous => {
                    const hidden = new Set(previous.hidden);
                    if (!hidden.delete(annotation)) hidden.add(annotation);
                    return { ...previous, hidden };
                  })} t={t} lang={lang} wheelMode={wheelMode} heldSpace={heldSpace}
                  activate={() => activate(id)} open={() => choose(id)}
                  save={() => void saveSession(id, imageId)} load={() => chooseSession(id, imageId)}
                  recoveryError={pane.image && recoveryError(lang, drafts, recovery.message)}
                  recovery={drafts && <DraftMenu id={`recovery-${id}`} lang={lang} view={drafts}
                    busy={!!pane.pending || !!pane.sessionBusy || !!pane.geometryEditing}
                    defer={() => recovery.defer(pane.image!)}
                    restore={offer => void recover(id, imageId, offer)}
                    remove={record => void recovery.remove(pane.image!, record)} />}
                  fileBusy={!!pane.pending || !!pane.sessionBusy} geometryEditing={!!pane.geometryEditing} fileFeedback={pane}
                  changeEditor={change => changePane(previous => {
                    const editor = change(previous.editor, previous);
                    return editor === previous.editor ? previous : { ...previous, editor };
                  })}
                  geometryActivity={editing => changePane(previous => ({
                    ...previous, geometryEditing: editing, editor: editing ? { ...previous.editor } : previous.editor,
                  }))}
                  update={change => changePane(previous => ({ ...previous, view: change(previous.view) }))} />
              </div>;
            })}
          </div>
          </OpenSamples>
          <Filmstrip open={showStrip} items={loaded.map(id => ({ id, image: state[id].image! }))} panes={panes} selected={selected}
            compare={layout === 'compare'} select={selectImage} t={t} />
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
        {!image && <footer>{t.limits}</footer>}
      </main>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
