import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createElement } from 'react';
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
