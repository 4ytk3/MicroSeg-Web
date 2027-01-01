import assert from 'node:assert/strict';
import test from 'node:test';
import { authApi, AuthError } from '../src/lab/api.ts';

const email = 'lab@example.test';
const password = ' synthetic password ';
const code = 'x'.repeat(43);
const admin = { email, role: 'admin' };
const empty = () => new Response(null, { status: 204 });

test('lab uses only the five cookie-authenticated routes and exact JSON bodies', async () => {
  const calls = [];
  const responses = [empty(), Response.json(admin), Response.json({ code }), empty(), empty()];
  const api = authApi(async (url, init) => {
    calls.push([url, init]);
    return responses.shift();
  });
  await api.login(email, password);
  assert.deepEqual(await api.me(), admin);
  assert.equal(await api.invite(email), code);
  await api.accept(email, password, code);
  await api.logout();

  assert.deepEqual(calls.map(([url, { method, body }]) => [url, method, body && JSON.parse(body)]), [
    ['/api/auth/login', 'POST', { email, password }],
    ['/api/auth/me', 'GET', undefined],
    ['/api/auth/invitations', 'POST', { email }],
    ['/api/auth/invitations/accept', 'POST', { email, password, code }],
    ['/api/auth/logout', 'POST', {}],
  ]);
  for (const [, options] of calls) {
    assert.equal(options.credentials, 'same-origin');
    assert.equal(options.mode, 'same-origin');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.redirect, 'error');
    assert.equal(options.referrerPolicy, 'origin');
    assert.deepEqual(options.headers, options.body ? { 'Content-Type': 'application/json' } : undefined);
  }
});

test('unexpected success, malformed data and denied requests fail closed without diagnostics or retries', async () => {
  for (const [op, response] of [
    ['me', Response.json({ email, role: 'owner' })],
    ['me', Response.json({ email: '', role: 'admin' })],
    ['invite', Response.json({ code: ' ' })],
    ['login', Response.json({ code })],
    ['me', new Response('invalid JSON')],
    ['invite', new Response(code, { status: 403 })],
    ['login', new Response(code, { status: 429 })],
    ['logout', null],
  ]) {
    let count = 0;
    const api = authApi(async () => {
      count++;
      if (!response) throw new Error(code);
      return response;
    });
    await assert.rejects(api[op](email, password), error =>
      error instanceof AuthError && !String(error).includes(code) &&
      error.status === (response && !response.ok ? response.status : 0));
    assert.equal(count, 1);
  }
});
