import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { createSession } from '../src/lab/session.ts';
import { hashOriginal } from '../src/session.ts';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { appendPolygon, newEditor } from '../src/polygon.ts';

// Render the real component tree without a browser. Resolve the extensionless
// editor imports like Vite and leave CSS to the browser checks.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.')) {
      for (const ext of ['.tsx', '.ts']) {
        const url = new URL(specifier + ext, context.parentURL);
        if (existsSync(url)) return { shortCircuit: true, url: url.href };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { shortCircuit: true, format: 'module', source: '' };
    if (!url.endsWith('.tsx')) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    return { shortCircuit: true, format: 'module', source: outputText };
  },
});
const { Editor } = await import('../src/lab/Editor.tsx');
const { Workspace } = await import('../src/lab/Workspace.tsx');
const { Jobs } = await import('../src/lab/Jobs.tsx');
hooks.deregister();

const editor = appendPolygon({ ...newEditor(), calibration: '2' },
  [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 6 }, { x: 0, y: 6 }], 60);
const project = {
  summary: { id: 'test', name: 'Synthetic', revision: 1, is_owner: true },
  image: { width: 32, height: 32, url: 'blob:synthetic', file: new File([], 'Synthetic'), bitDepth: 8 },
  editor, saved: newEditor(),
};

test('actual Lab Pane renders calibrated measurements and exports, without Local file and suggestion actions', () => {
  for (const owner of [true, false]) {
    const html = renderToStaticMarkup(createElement(Editor, {
      language: 'ja', project: { ...project, summary: { ...project.summary, is_owner: owner } },
    }));
    assert.match(html, /class="viewport"/);
    assert.match(html, /class="preview-adjusted"/);
    assert.match(html, /60 px² · 240 nm²/);
    assert.match(html, /CSV/);
    assert.match(html, /PNG/);
    assert.equal(html.includes('削除'), owner);
    assert.equal(html.includes('readOnly=""'), !owner);
    assert.doesNotMatch(html, /pane-files|マスク候補|ローカル|復元|編集内容を読み込む/);
  }
});

test('signed-in library exposes PNG/JPEG input and localized history, inference requires an owner project', () => {
  const html = renderToStaticMarkup(createElement(Workspace, { scope: {}, language: 'ja', visible: true }));
  assert.match(html, /プロジェクト名/);
  assert.match(html, /accept="image\/png,image\/jpeg"/);
  assert.match(html, /推論履歴/);
  assert.doesNotMatch(html, /lab-infer|lab-save|lab-recipient/);
  const history = renderToStaticMarkup(createElement(Jobs, { language: 'en', project }));
  assert.match(history, /Run inference at image center/);
  assert.match(history, /Refresh history/);
});

test('Lab review is a single keyboard-operable group separate from measurement and hidden for stale or shared editors', () => {
  const blank = newEditor();
  const open = { ...project, editor: blank, saved: blank };
  const mask = { width: 32, height: 32, pixels: new Uint8Array(1024).fill(1), pixelCount: 1024 };
  const review = { id: 'synthetic', project: open, masks: [mask, mask], index: 1 };
  const render = changes => renderToStaticMarkup(createElement(Editor, { language: 'en', project: open, review, ...changes }));
  const html = render({});
  assert.equal(html.match(/id="lab-proposal"/g).length, 1);
  assert.match(html, /data-candidate="1" aria-pressed="true"/);
  assert.match(html, /id="lab-apply"[^>]*>Accept candidate/);
  assert.match(html, /id="lab-csv" disabled/);
  assert.doesNotMatch(html, /lab-png|1024 px²|object-select/);
  assert.match(render({ language: 'ja' }), /候補を採用/);
  assert.match(render({ busy: true }), /id="lab-apply"[^>]*disabled/);
  assert.match(render({ review: { ...review, index: 0, masks: [{ ...mask, pixelCount: 0 }] } }), /This mask is empty/);
  assert.doesNotMatch(render({ geometry: true }), /lab-apply/);
  assert.doesNotMatch(render({ project: { ...open } }), /lab-apply/);
  const shared = { ...open, summary: { ...open.summary, is_owner: false } };
  assert.doesNotMatch(render({ project: shared, review: { ...review, project: shared } }), /lab-apply/);
});

// Minimal host for React DOM's real state, effects and delegated click handlers.
// Image decode and network replies are synthetic. No layout or raster assertions here.
class Host {
  constructor(tag, ownerDocument) {
    this.nodeType = 1;
    this.nodeName = this.tagName = tag.toUpperCase();
    this.ownerDocument = ownerDocument;
  }
  children = [];
  attrs = {};
  style = {};
  addEventListener(type, listener, capture) {
    if ((type === 'click' || type === 'submit') && !capture) this[type] = listener;
  }
  removeEventListener() {}
  setAttribute(key, value) { this.attrs[key] = String(value); }
  removeAttribute(key) { delete this.attrs[key]; }
  appendChild(child) { this.insertBefore(child, null); }
  insertBefore(child, before) {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, child);
  }
  removeChild(child) { this.children.splice(this.children.indexOf(child), 1); child.parentNode = null; }
  contains(node) { return node === this || this.children.some(child => child.contains(node)); }
  focus() { this.ownerDocument.activeElement = this; }
  getBoundingClientRect() { return { width: 0, height: 0 }; }
  getContext() { return { drawImage() {} }; }
  toDataURL() { return 'data:image/png;base64,AA=='; }
  all() { return [this, ...this.children.flatMap(child => child.all())]; }
}

async function mountLab(t, language = 'en') {
  const doc = new Host('document');
  doc.createElement = doc.createElementNS = (...args) => new Host(args.at(-1), doc);
  doc.createTextNode = text => Object.assign(new Host('text', doc), { nodeType: 3, nodeValue: text });
  const globals = {
    document: doc, window: Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }),
    IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class { observe() {} disconnect() {} },
    createImageBitmap: async () => ({ width: 2, height: 2, close() {} }),
  };
  Object.assign(globalThis, globals);
  const container = new Host('div', doc);
  const root = createRoot(container);
  t.after(async () => {
    await act(() => root.unmount());
    for (const key of Object.keys(globals)) delete globalThis[key];
  });
  const original = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAAAAABX3VL4AAAADElEQVR4nGNg+A+EAAYAAf+T0eSJAAAAAElFTkSuQmCC';
  const file = new File([Buffer.from(original, 'base64')], 'cells.png');
  const sha256 = await hashOriginal(file);
  const projects = ['a', 'b'].map(id => ({ id, name: id, is_owner: true, revision: 7 }));
  const job = { id: 'job', status: 'succeeded', progress: 100, source: { project: 'a', revision: 7 },
    created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' };
  const mask = { width: 2, height: 2, data: 'YA==' };
  const result = { model: 'sam', requestId: job.id, masks: [mask, mask] };
  const submit = Promise.withResolvers();
  const confirmation = Promise.withResolvers();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const action = url.split('/').at(-1);
    const body = JSON.parse(init.body);
    calls.push(action);
    if (action === 'projects') return Response.json(projects);
    if (action === 'history') return Response.json([job, { ...job, id: 'other', source: { project: 'b', revision: 7 } }]);
    if (action === 'read') return Response.json({ ...projects.find(p => p.id === body.id),
      original, sha256, calibration: null, edits: { version: 2 } });
    if (action === 'submit') return submit.promise;
    if (action === 'create') return new Response(null, { status: 413 });
    if (action === 'proposal') {
      const response = Response.json({ id: body.id, project: body.project, revision: body.revision, sha256,
        result: body.check ? null : { ...result, requestId: body.id } });
      if (body.check) await confirmation.promise;
      return response;
    }
    throw new Error(action);
  });
  const account = { email: 'owner@example.test', role: 'user' };
  const auth = { me: async () => account, logout: async () => {} };
  const session = createSession((state, scope) => {
    root.render(scope ? createElement(Workspace, { key: scope.key, visible: state.view === 'account',
      language, scope, onDirty() {} }) : null);
  }, () => {}, auth);
  const find = (value, key = 'id') => container.all().find(el => el.attrs[key] === value);
  const click = async (value, key) => {
    const target = find(value, key);
    assert.ok(target && !('disabled' in target.attrs), 'enabled ' + value);
    await act(async () => { container.click({ type: 'click', target, button: 0 }); });
  };
  // WebCrypto's digest can finish after React has flushed the click.
  async function loaded() {
    const deadline = Date.now() + 2000;
    while (!find('lab-reload') || 'disabled' in find('lab-reload').attrs) {
      assert.ok(Date.now() < deadline, 'project read completed');
      await act(() => new Promise(resolve => setTimeout(resolve, 1)));
    }
  }
  await act(() => session.refresh());
  await click('a', 'data-project');
  await loaded();
  await click(job.id, 'data-preview');
  assert.ok(find('lab-apply'));
  return { submit, confirmation, calls, job, file, find, click, loaded, container, session, auth, account, projects };
}

test('observed submit 409 for r7 invalidates a delayed successful r7 acceptance', async t => {
  const lab = await mountLab(t);
  await lab.click('lab-infer');
  await lab.click('lab-apply');
  assert.deepEqual(lab.calls.filter(a => ['submit', 'proposal'].includes(a)), ['proposal', 'submit', 'proposal']);
  lab.projects[0].revision = 8;
  await act(async () => { lab.submit.resolve(new Response(null, { status: 409 })); });
  assert.ok(lab.container.all().some(el => el.textContent?.includes('newer revision')));
  await act(async () => { lab.confirmation.resolve(); });
  assert.equal(!!lab.find('lab-png'), false, 'late r7 confirmation inserted a mask after 409');
  assert.ok('disabled' in lab.find('lab-save').attrs);
  assert.ok(!lab.find('lab-apply'));
  assert.ok('disabled' in lab.find('lab-infer').attrs);
  assert.ok(!lab.calls.includes('save'));
  const preview = lab.find('job', 'data-preview');
  assert.ok(!preview || 'disabled' in preview.attrs);
  await lab.click('lab-reload');
  await lab.loaded();
  assert.ok(!('disabled' in lab.find('lab-infer').attrs));
  assert.ok(!lab.find('job', 'data-preview'));
});

test('matching r7 submit and confirmation insert one unsaved mask', async t => {
  const lab = await mountLab(t);
  await lab.click('lab-infer');
  await lab.click('lab-apply');
  await act(async () => { lab.submit.resolve(Response.json(lab.job)); });
  await act(async () => { lab.confirmation.resolve(); });
  assert.ok(lab.find('lab-png'));
  assert.equal(lab.container.all().filter(el => el.attrs.class === 'object-select').length, 1);
  assert.ok(!('disabled' in lab.find('lab-save').attrs));
  assert.ok(!lab.calls.includes('save'));
});

test('a delayed conflict on project A leaves B at the same revision usable', async t => {
  const lab = await mountLab(t);
  await lab.click('lab-infer');
  await lab.click('false', 'aria-expanded');
  await lab.click('b', 'data-project');
  await lab.loaded();
  await act(async () => { lab.submit.resolve(new Response(null, { status: 409 })); });
  assert.ok(!lab.container.all().some(el => el.textContent?.includes('newer revision')));
  await lab.click('other', 'data-preview');
  lab.confirmation.resolve();
  await lab.click('lab-apply');
  assert.ok(lab.find('lab-png'));
});

for (const end of ['logout', 'switch', 'new login']) {
  test('routine verification preserves the selected control until ' + end, async t => {
    const lab = await mountLab(t);
    await lab.click('1', 'data-candidate');
    const selected = lab.find('1', 'data-candidate');
    selected.focus();
    const check = Promise.withResolvers();
    lab.auth.me = () => check.promise;
    let pending;
    await act(async () => { pending = lab.session.checkExpiry(); });
    assert.ok(!lab.find('lab-apply') || 'disabled' in lab.find('lab-apply').attrs);
    await act(async () => { check.resolve(lab.account); await pending; });
    assert.equal(lab.find('1', 'data-candidate') === selected, true, 'focused control was unmounted');
    assert.equal(selected.attrs['aria-pressed'], 'true');
    assert.ok(!('disabled' in lab.find('lab-apply').attrs));
    lab.auth.me = async () => end === 'switch' ? { ...lab.account, email: 'other@example.test' } : lab.account;
    await act(() => end === 'logout' ? lab.session.logout() : lab.session.refresh(end === 'new login'));
    assert.ok(!lab.find('lab-apply'));
    assert.ok(!lab.find('1', 'data-candidate'));
  });
}

for (const language of ['ja', 'en']) {
  test('413 distinguishes the inference and upload limits in ' + language, async t => {
    const lab = await mountLab(t, language);
    await lab.click('lab-infer');
    await act(async () => { lab.submit.resolve(new Response(null, { status: 413 })); });
    const text = lab.container.all().filter(el => el.attrs.role === 'alert').map(el => el.textContent).join('');
    assert.match(text, /16 MiB/);
    assert.doesNotMatch(text, /32 MiB/);
  });

  test('create still reports 32 MiB in ' + language, async t => {
    const lab = await mountLab(t, language);
    await lab.click('false', 'aria-expanded');
    lab.find('lab-file').files = [lab.file];
    lab.find('lab-name').value = 'synthetic';
    const target = lab.find('lab-create').parentNode;
    await act(async () => { lab.container.submit({ type: 'submit', target, preventDefault() {} }); });
    assert.ok(lab.calls.includes('create'));
    const text = lab.container.all().filter(el => el.attrs.role === 'alert').map(el => el.textContent).join('');
    assert.match(text, /32 MiB/);
    assert.doesNotMatch(text, /16 MiB/);
  });
}
