import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { copy } from './copy';
import { Pane } from './Pane';
import { newEditor, type EditorState } from './polygon';
import { decodePreview, PreviewError, PreviewSlot, readToken, type Preview } from './preview';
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
type FieldState = { image?: Preview; view: Transform; editor: EditorState; pending?: boolean; error?: unknown };

function App() {
  const [layout, setLayout] = useState<'focus' | 'compare'>('focus');
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  const [lang, setLang] = useState<'ja' | 'en'>('ja');
  const [active, setActive] = useState<Field>('A');
  const [state, setState] = useState<Record<Field, FieldState>>(() => ({
    A: { view: FIT, editor: newEditor() }, B: { view: FIT, editor: newEditor() },
  }));
  const [slots] = useState(() => ({ A: new PreviewSlot(), B: new PreviewSlot() }));
  const input = useRef<HTMLInputElement>(null);
  const target = useRef<Field>('A');
  const t = copy[lang];

  useEffect(() => { document.documentElement.lang = lang; }, [lang]);
  useEffect(() => () => { for (const field of fields) slots[field].dispose(); }, [slots]);

  function setField(id: Field, change: (previous: FieldState) => FieldState) {
    setState(previous => ({ ...previous, [id]: change(previous[id]) }));
  }

  function choose(id: Field) {
    setActive(id);
    target.current = id;
    input.current?.click();
  }

  function open(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;
    const id = target.current;
    setField(id, previous => ({ ...previous, pending: true, error: undefined }));
    void slots[id].load(signal => decodePreview(file, token, signal), result => {
      setField(id, previous => 'image' in result ? { image: result.image, view: FIT, editor: newEditor() }
        : { ...previous, pending: false, error: result.error });
    });
  }

  function errorText(error: unknown) {
    const labels: Record<number, string> = {
      401: t.launcher, 403: t.forbidden, 413: t.tooLarge, 415: t.unsupported, 422: t.invalid,
    };
    if (!(error instanceof PreviewError)) return t.failed;
    const label = labels[error.status] ?? t.failed;
    return error.message ? `${label} ${error.message}` : label;
  }

  const image = state[active].image;
  const intl = new Intl.NumberFormat(lang);

  return (
    <div className="app" data-theme={theme}>
      <header className="topbar">
        <div className="brand"><span aria-hidden="true" className="brand-mark"><i /></span>MicroSeg
          <span className="product">{t.viewer}</span>
        </div>
        <div className="top-actions">
          <div className="segments" role="group" aria-label={t.theme}>
            <button aria-pressed={theme === 'dark'} onClick={() => setTheme('dark')}>{t.dark}</button>
            <button aria-pressed={theme === 'light'} onClick={() => setTheme('light')}>{t.light}</button>
          </div>
          <div className="segments" role="group" aria-label={t.language}>
            <button lang="ja" aria-pressed={lang === 'ja'} onClick={() => setLang('ja')}>JA</button>
            <button lang="en" aria-pressed={lang === 'en'} onClick={() => setLang('en')}>EN</button>
          </div>
        </div>
      </header>
      <main>
        <h1 className="sr-only">{t[layout]}</h1>
        <div className="workhead">
          <div className="work-actions">
            <div className="segments" role="group" aria-label={t.layout}>
              <button aria-pressed={layout === 'focus'} onClick={() => setLayout('focus')}>
                <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1.5" /></svg>Focus
              </button>
              <button aria-pressed={layout === 'compare'} onClick={() => setLayout('compare')}>
                <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="3" width="5" height="10" rx="1" /><rect x="9.5" y="3" width="5" height="10" rx="1" /></svg>Compare
              </button>
            </div>
            <div className="segments" role="group" aria-label={t.field}>
              {fields.map(id => <button key={id} aria-label={`${t.field} ${id}`} aria-pressed={active === id} onClick={() => setActive(id)}>
                {id}
              </button>)}
            </div>
          </div>
          {image && <button className="replace" onClick={() => choose(active)}>{t.replace}</button>}
          <input type="file" ref={input} onChange={open} hidden />
        </div>
        {!token && <p className="notice">{t.launcher}</p>}
        <div className={`workspace ${layout}`}>
          <div className="panes" role="region" aria-label={t.views}>
            {(layout === 'focus' ? [active] : fields).map(id => (
              <div className="pane-stack" key={id}>
                <Pane key={state[id].image?.url} id={id} active={id === active} image={state[id].image}
                  view={state[id].view} editor={state[id].editor} t={t} lang={lang}
                  activate={() => setActive(id)} open={() => choose(id)}
                  changeEditor={change => setField(id, previous => previous.image === state[id].image
                    ? { ...previous, editor: change(previous.editor) } : previous)}
                  update={change => setField(id, previous => previous.image === state[id].image
                    ? { ...previous, view: change(previous.view) } : previous)} />
                {state[id].pending && <div className="pane-message" role="status">{t.loading}</div>}
                {state[id].error != null && <div className="pane-message error" role="alert">{errorText(state[id].error)}</div>}
              </div>
            ))}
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
