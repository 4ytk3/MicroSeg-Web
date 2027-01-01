import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { compileFunction } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

// Node's strip-types handles the session modules but not JSX. Render without a DOM or server.
const file = new URL('../src/lab/LabShell.tsx', import.meta.url);
const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const components = {};
compileFunction(outputText, ['require', 'exports'])(createRequire(file), components);
function render(state, language = 'ja', session = {}) {
  return renderToStaticMarkup(createElement(components.LabView,
    { state, language, session }, () => 'private content'));
}

test('logout recovery button invokes only the explicit retry action', ({ mock }) => {
  // Static HTML omits event handlers. Capture the actual button props during render.
  const jsx = mock.method(createRequire(file)('react/jsx-runtime'), 'jsx');
  const session = { retry: mock.fn(), refresh: mock.fn() };
  const html = render({ view: 'unavailable', error: 'logoutFailed' }, 'en', session);
  assert.match(html, /Unable to confirm sign-out/);
  assert.doesNotMatch(html, /private content|<form/);
  const button = jsx.mock.calls.find(({ arguments: [tag, props] }) =>
    tag === 'button' && props.children === 'Try again');
  button.arguments[1].onClick();
  assert.equal(session.refresh.mock.callCount(), 0);
  assert.equal(session.retry.mock.callCount(), 1);
});

test('lab entry has no native submission fallback or credential-bearing URL', () => {
  const page = readFileSync(new URL('../lab.html', import.meta.url), 'utf8');
  assert.match(page, /form-action 'none'/);
  assert.match(page, /<noscript>/);
  assert.doesNotMatch(page, /<(form|input)\b/);
  assert.match(page, /src="\/src\/lab\/main.tsx"/);
  for (const view of ['login', 'accept']) {
    const html = render({ view });
    assert.match(html, /method="post"/i);
    assert.doesNotMatch(html, /<input[^>]*\sname=|private content/);
    assert.match(html, /メールアドレス/);
    assert.match(html, /パスワード/);
    assert.equal(html.match(/type="password"/g).length, view === 'login' ? 1 : 2);
    assert.match(html, /role="status"/);
    assert.match(html, /role="alert"/);
  }
});

test('localized states gate children and invitation controls by session and role', () => {
  const account = { email: 'someone@example.test', role: 'user' };
  for (const view of ['checking', 'unavailable', 'login', 'accept']) {
    assert.doesNotMatch(render({ view }), /private content/);
  }
  assert.match(render({ view: 'login', notice: 'accepted' }, 'en'), /Sign in/);
  assert.match(render({ view: 'unavailable', error: 'checkFailed' }, 'en'), /Try again/);
  const member = render({ view: 'account', account });
  assert.match(member, /private content/);
  assert.match(member, /ログアウト/);
  assert.match(member, /someone@example.test/);
  assert.doesNotMatch(member, /招待|<form/);
  const admin = { view: 'account', account: { ...account, role: 'admin' } };
  assert.match(render(admin), /招待コードを発行/);
  const issued = render({ ...admin, invitation: { email: account.email, code: 'x'.repeat(43) } });
  assert.match(issued, /24時間/);
  assert.match(issued, /<textarea[^>]*readonly/i);
  assert.match(issued, /aria-label="招待コード"/);
  assert.match(issued, /コピー/);
  assert.match(issued, /消去/);
});

test('pending requests announce progress and disable submission', () => {
  for (const state of [
    { view: 'login', busy: 'submit' },
    { view: 'accept', busy: 'submit' },
    { view: 'account', account: { email: 'admin@example.test', role: 'admin' }, busy: 'invite' },
  ]) {
    const html = render(state);
    assert.match(html, /role="status"[^>]*>[^<]+…/);
    assert.match(html, /type="submit"[^>]*disabled/);
  }
});
