import assert from 'node:assert/strict';
import test from 'node:test';
import { authApi } from '../src/lab/api.ts';
import { createSession } from '../src/lab/session.ts';

const admin = { email: 'admin@example.test', role: 'admin' };
const member = { email: 'member@example.test', role: 'user' };
const other = { email: 'other@example.test', role: 'admin' };
const code = 'a'.repeat(43);
const denied = (status = 401) => new Response(null, { status });
const ok = () => new Response(null, { status: 204 });
const me = (account = admin) => Response.json(account);

function setup(...responses) {
  const calls = [];
  const states = [];
  let broadcasts = 0;
  const api = authApi(async path => {
    calls.push(path.slice('/api/auth/'.length));
    return responses.shift();
  });
  const session = createSession(next => states.push(next), () => broadcasts++, api);
  return { session, calls, states, get state() { return states.at(-1); }, get broadcasts() { return broadcasts; } };
}

test('restore, accept once, return to login, verify login and sign out', async () => {
  const run = setup(denied(), ok(), ok(), me(member), ok());
  const s = run.session;
  await s.refresh();
  assert.equal(run.state.view, 'login');
  s.switchForm();
  assert.equal(run.state.view, 'accept');
  const submit = () => s.submit(member.email, 'synthetic password', code);
  await Promise.all([submit(), submit()]);
  assert.deepEqual(run.state, { view: 'login', notice: 'accepted' });
  await Promise.all([submit(), submit()]);
  assert.deepEqual(run.state, { view: 'account', account: member });
  await s.invite(other.email);
  await Promise.all([s.logout(), s.logout()]);
  assert.equal(run.state.view, 'login');
  assert.deepEqual(run.calls, ['me', 'invitations/accept', 'login', 'me', 'logout']);
  assert.equal(run.broadcasts, 2);
});

test('session failure requires explicit retry and failed login never grants access', async () => {
  const run = setup(denied(503), denied(), denied(), ok(), denied());
  await run.session.refresh();
  assert.equal(run.state.view, 'unavailable');
  assert.equal(run.calls.length, 1);
  await run.session.retry();
  await run.session.submit(member.email, 'synthetic');
  assert.deepEqual(run.state, { view: 'login', error: 'loginFailed' });
  await run.session.submit(member.email, 'synthetic');
  assert.equal(run.state.view, 'login');
  assert.ok(run.state.error);
});

test('admin rechecks before and after issuing, clipboard failure allows manual copy and clear', async () => {
  const run = setup(me(), me(), Response.json({ code }), me(), me());
  const s = run.session;
  await s.refresh();
  await Promise.all([s.invite(member.email), s.invite(member.email)]);
  assert.deepEqual(run.state.invitation, { email: member.email, code });
  await s.copy(async () => { throw new Error('clipboard unavailable'); });
  assert.equal(run.state.error, 'copyFailed');
  s.clear();
  assert.deepEqual(run.state, { view: 'account', account: admin });
  assert.deepEqual(run.calls, ['me', 'me', 'invitations', 'me', 'me']);
});

test('changed account blocks stale issue, reveal or copy, including another administrator', async () => {
  for (const responses of [
    [me(other)], [me(), Response.json({ code }), me(other)],
    [me(), Response.json({ code }), me(), me(other)],
  ]) {
    const run = setup(me(), ...responses);
    await run.session.refresh();
    await run.session.invite(member.email);
    let copied = false;
    await run.session.copy(async () => { copied = true; });
    assert.equal(copied, false);
    assert.deepEqual(run.state, { view: 'account', account: other });
    assert.equal(run.calls.length, responses.length + 1);
  }
});

test('expired or downgraded sessions lose admin state on invitation denial', async () => {
  for (const responses of [[denied()], [denied(403), denied()], [denied(403), me(member)]]) {
    const run = setup(me(), me(), ...responses);
    await run.session.refresh();
    await run.session.invite(member.email);
    assert.equal(run.state.account?.role === 'admin', false);
    assert.equal(run.state.invitation, undefined);
    assert.ok(['login', 'account'].includes(run.state.view));
  }
});

test('a cross-tab reset invalidates pending responses, even for the same email', async () => {
  const late = Promise.withResolvers();
  const run = setup(me(), me(), late.promise, me());
  await run.session.refresh();
  const issuing = run.session.invite(member.email);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(run.calls.at(-1), 'invitations');
  const checking = run.session.refresh(true);
  assert.equal(run.state.account, undefined);
  await checking;
  late.resolve(Response.json({ code }));
  await issuing;
  assert.deepEqual(run.state, { view: 'account', account: admin });
  assert.equal(run.calls.length, 4);
});

test('logout immediately hides secrets, stale clipboard completion cannot restore them', async () => {
  const late = Promise.withResolvers();
  const run = setup(me(), me(), Response.json({ code }), me(), me(), denied(503));
  await run.session.refresh();
  await run.session.invite(member.email);
  const copying = run.session.copy(() => late.promise);
  await new Promise(resolve => setImmediate(resolve));
  const leaving = run.session.logout();
  assert.equal(run.state.invitation, undefined);
  await leaving;
  late.reject(new Error('clipboard unavailable'));
  await copying;
  assert.equal(run.state.view, 'unavailable');
  assert.equal(run.state.account, undefined);
});

for (const event of ['cross-tab reset', 'pageshow']) {
  test(`pending logout prevents a second POST after ${event} and repeated resets`, async () => {
    const pending = Promise.withResolvers();
    const run = setup(me(), pending.promise, me(other), ok(), me());
    const s = run.session;
    await s.refresh();
    const start = run.states.length;
    const leaving = s.logout();
    if (event === 'pageshow') s.lock();
    await s.refresh(event === 'cross-tab reset');
    await s.logout();
    await s.refresh(true);
    await s.refresh(true);
    await s.checkExpiry();
    assert.equal(run.calls.filter(path => path === 'logout').length, 1);
    for (const state of run.states.slice(start)) {
      assert.deepEqual(state, { view: 'checking', busy: 'logout' });
    }
    assert.deepEqual(run.calls, ['me', 'logout']);
    pending.resolve(ok());
    await leaving;
    assert.deepEqual(run.calls, ['me', 'logout', 'me']);
    assert.deepEqual(run.state, { view: 'account', account: other });
    assert.equal(run.broadcasts, 1);
  });
}

test('pending logout blocks login and invitation acceptance until the cookie settles', async () => {
  for (const accept of [false, true]) {
    const pending = Promise.withResolvers();
    const run = setup(me(), pending.promise, denied(), ok(), me(member));
    const s = run.session;
    await s.refresh();
    const leaving = s.logout();
    await s.refresh(true);
    if (accept) s.switchForm();
    await s.submit(member.email, 'synthetic password', code);
    assert.deepEqual(run.calls, ['me', 'logout']);
    pending.resolve(ok());
    await leaving;
    assert.deepEqual(run.state, { view: 'login' });
    await s.submit(member.email, 'synthetic password');
    assert.deepEqual(run.state, { view: 'account', account: member });
  }
});

test('pending logout failure stays visible after restoration and stale expiry replies', async () => {
  for (const restoreFirst of [true, false]) {
    const expiry = Promise.withResolvers();
    const pending = Promise.withResolvers();
    const run = setup(me(), expiry.promise, pending.promise, me());
    const s = run.session;
    await s.refresh();
    const checking = s.checkExpiry();
    const leaving = s.logout();
    s.lock();
    if (restoreFirst) await s.refresh();
    pending.resolve(denied(503));
    await leaving;
    if (!restoreFirst) await s.refresh();
    expiry.resolve(me(other));
    await checking;
    await s.refresh(); // focus after pageshow
    assert.deepEqual(run.state, { view: 'unavailable', error: 'logoutFailed' });
    await s.refresh(); // visibilitychange
    assert.deepEqual(run.state, { view: 'unavailable', error: 'logoutFailed' });
    assert.deepEqual(run.calls, ['me', 'me', 'logout']);
    assert.equal(run.broadcasts, 0);
    await s.retry();
    assert.deepEqual(run.state, { view: 'account', account: admin });
  }
});

test('pending logout failure cannot be cleared by an earlier login response', async () => {
  const login = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const run = setup(denied(), login.promise, me(other), pending.promise, me(member));
  const s = run.session;
  await s.refresh();
  const signingIn = s.submit(member.email, 'synthetic password');
  await s.refresh(true);
  const leaving = s.logout();
  await s.refresh(true);
  pending.resolve(denied(503));
  await leaving;
  login.resolve(ok());
  await signingIn;
  await s.refresh();
  assert.deepEqual(run.state, { view: 'unavailable', error: 'logoutFailed' });
  assert.deepEqual(run.calls, ['me', 'login', 'me', 'logout']);
  await s.retry();
  assert.deepEqual(run.state, { view: 'account', account: member });
});

async function repeatLifecycle(run) {
  const s = run.session;
  const start = run.states.length;
  const calls = run.calls.length;
  for (let i = 0; i < 3; i++) {
    s.lock();
    await s.refresh();
    await s.refresh();
    s.clear();
    await s.refresh(true);
    await s.checkExpiry();
    await s.refresh();
  }
  assert.equal(run.calls.length, calls);
  assert.deepEqual(run.states.slice(start), []);
  assert.deepEqual(run.state, { view: 'unavailable', error: 'logoutFailed' });
}

test('logout recovery requires a deliberate retry even after another 503', async () => {
  for (const account of [null, admin, member]) {
    const run = setup(me(), denied(503), denied(503), account ? me(account) : denied());
    const s = run.session;
    await s.refresh();
    await s.logout();
    await repeatLifecycle(run);
    await Promise.all([s.retry(), s.retry()]);
    await repeatLifecycle(run);
    await s.retry();
    assert.deepEqual(run.state, account ? { view: 'account', account } : { view: 'login' });
    await s.retry();
    assert.deepEqual(run.calls, ['me', 'logout', 'me', 'me']);
    assert.equal(run.broadcasts, 0);
  }
});

test('logout recovery ignores stale replies after a lock or broadcast during retry', async () => {
  for (const event of ['lock', 'broadcast']) {
    const pending = Promise.withResolvers();
    const run = setup(me(), denied(503), pending.promise, denied());
    const s = run.session;
    await s.refresh();
    await s.logout();
    const recovery = s.retry();
    assert.equal(run.state.view, 'checking');
    await s.refresh();
    await s.retry();
    if (event === 'lock') s.lock();
    else await s.refresh(true);
    pending.resolve(me());
    await recovery;
    await repeatLifecycle(run);
    await s.retry();
    assert.deepEqual(run.state, { view: 'login' });
    assert.deepEqual(run.calls, ['me', 'logout', 'me', 'me']);
  }
});

test('pending logout success waits for pageshow and respects a newer account check', async () => {
  const pending = Promise.withResolvers();
  const stale = Promise.withResolvers();
  const run = setup(me(), pending.promise, stale.promise, me(member));
  const s = run.session;
  await s.refresh();
  const leaving = s.logout();
  s.lock();
  pending.resolve(ok());
  await leaving;
  assert.equal(run.state.view, 'checking');
  assert.deepEqual(run.calls, ['me', 'logout']);
  const restoring = s.refresh();
  await s.refresh(true);
  stale.resolve(denied());
  await restoring;
  assert.deepEqual(run.state, { view: 'account', account: member });
});

test('focus and pageshow share a check and hide old account data until it completes', async () => {
  const next = Promise.withResolvers();
  const run = setup(me(), me(), Response.json({ code }), me(), next.promise);
  await run.session.refresh();
  await run.session.invite(member.email);
  const check = run.session.refresh();
  assert.deepEqual(run.state, { view: 'checking' });
  const focus = run.session.refresh();
  next.resolve(me(other));
  await Promise.all([focus, check]);
  assert.equal(run.calls.length, 5);
  assert.deepEqual(run.state, { view: 'account', account: other });
});

test('a late login cannot reopen a page locked for the back-forward cache', async () => {
  const late = Promise.withResolvers();
  const run = setup(denied(), late.promise, me());
  await run.session.refresh();
  const login = run.session.submit(admin.email, 'synthetic');
  run.session.lock();
  late.resolve(ok());
  await login;
  assert.deepEqual(run.state, { view: 'checking' });
  assert.deepEqual(run.calls, ['me', 'login']);
});

test('idle expiry removes a visible code and stops further background checks', async () => {
  const run = setup(me(), me(), Response.json({ code }), me(), denied());
  await run.session.refresh();
  await run.session.invite(member.email);
  await run.session.checkExpiry();
  assert.deepEqual(run.state, { view: 'login', notice: 'expired' });
  await run.session.checkExpiry();
  assert.equal(run.calls.length, 5);
});

test('Clear hides the code without discarding an outstanding expiry check', async () => {
  const check = Promise.withResolvers();
  const run = setup(me(), me(), Response.json({ code }), me(), check.promise);
  const s = run.session;
  await s.refresh();
  await s.invite(member.email);
  const checking = s.checkExpiry();
  s.clear();
  assert.equal(run.state.invitation, undefined);
  check.resolve(denied());
  await checking;
  assert.deepEqual(run.state, { view: 'login', notice: 'expired' });
});

test('expiry checks continue during a pending clipboard write and prevent stale feedback', async () => {
  const write = Promise.withResolvers();
  const started = Promise.withResolvers();
  const run = setup(me(), me(), Response.json({ code }), me(), me(), me(), denied());
  const s = run.session;
  await s.refresh();
  await s.invite(member.email);
  const copying = s.copy(() => {
    started.resolve();
    return write.promise;
  });
  await started.promise;
  await s.checkExpiry();
  assert.equal(run.state.busy, 'copy');
  await s.checkExpiry();
  assert.deepEqual(run.state, { view: 'login', notice: 'expired' });
  write.reject(new Error('clipboard unavailable'));
  await copying;
  assert.deepEqual(run.state, { view: 'login', notice: 'expired' });
});

test('copy is single-use in the UI and writes only the code', async () => {
  const run = setup(me(), me(), Response.json({ code }), me(), me());
  await run.session.refresh();
  await run.session.invite(member.email);
  const writes = [];
  const copy = () => run.session.copy(async value => writes.push(value));
  await Promise.all([copy(), copy()]);
  assert.deepEqual(writes, [code]);
  assert.deepEqual(run.state, { view: 'account', account: admin, notice: 'copied' });
});

test('focus during invitation submission supersedes stale results', async () => {
  const late = Promise.withResolvers();
  const run = setup(me(), me(), late.promise, denied());
  await run.session.refresh();
  const issuing = run.session.invite(member.email);
  await new Promise(resolve => setImmediate(resolve));
  await run.session.refresh();
  const before = run.state.view;
  late.resolve(Response.json({ code }));
  await issuing;
  assert.equal(before, 'login');
  assert.equal(run.state.invitation, undefined);
});

test('focus keeps issuance disabled until the outstanding invitation POST settles', async () => {
  for (const result of [Response.json({ code }), denied(503)]) {
    const late = Promise.withResolvers();
    const run = setup(me(), me(), late.promise, me(), me(), Response.json({ code }), me());
    const s = run.session;
    await s.refresh();
    const issuing = s.invite(member.email);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(run.calls.at(-1), 'invitations');
    await s.refresh();
    await s.invite(member.email);
    assert.equal(run.calls.filter(path => path === 'invitations').length, 1);
    assert.equal(run.state.busy, 'invite');
    late.resolve(result);
    await issuing;
    assert.deepEqual(run.state, { view: 'account', account: admin });
    await s.invite(member.email);
    assert.deepEqual(run.state.invitation, { email: member.email, code });
  }
});

test('a late cookie change rechecks the active tab instead of keeping a superseded account', async () => {
  const late = Promise.withResolvers();
  const run = setup(denied(), late.promise, me(other), me(member));
  await run.session.refresh();
  const login = run.session.submit(member.email, 'synthetic');
  await run.session.refresh(true);
  assert.deepEqual(run.state.account, other);
  late.resolve(ok());
  await login;
  assert.deepEqual(run.state, { view: 'account', account: member });
});

for (const view of ['login', 'accept']) {
  test(`cross-tab resets keep a pending ${view} POST single-use until it settles`, async () => {
    const path = view === 'login' ? 'login' : 'invitations/accept';
    for (const reads of [1, 2]) {
      for (const success of [true, false]) {
        const pending = Promise.withResolvers();
        const run = setup(denied(), pending.promise, ...Array.from({ length: reads }, () => denied()),
          ...(view === 'login' && success ? [me(admin)] : []), ok(), me(member));
        const s = run.session;
        await s.refresh();
        if (view === 'accept') s.switchForm();
        const first = s.submit(admin.email, 'synthetic password', code);
        for (let i = 0; i < reads; i++) await s.refresh(true);
        if (view === 'accept' && run.state.view === 'login') s.switchForm();
        await s.submit(view === 'login' ? member.email : admin.email, 'synthetic password', code);
        assert.deepEqual(run.calls, ['me', path, ...Array(reads).fill('me')]);
        assert.equal(run.state.busy, 'submit');

        pending.resolve(success ? ok() : denied());
        await first;
        if (view === 'login' && success) {
          assert.deepEqual(run.state, { view: 'account', account: admin });
          assert.equal(run.broadcasts, 1);
        } else {
          assert.equal(run.state.view, 'login');
          assert.equal(run.state.error, undefined);
          assert.equal(run.state.busy, undefined);
          await s.submit(member.email, 'synthetic password');
          assert.deepEqual(run.state, { view: 'account', account: member });
        }
      }
    }
  });
}

test('cross-tab resets keep newer expiry feedback when a stale acceptance settles', async () => {
  const pending = Promise.withResolvers();
  const run = setup(denied(), pending.promise, me(other), denied());
  const s = run.session;
  await s.refresh();
  s.switchForm();
  const accepting = s.submit(member.email, 'synthetic password', code);
  await s.refresh(true);
  assert.deepEqual(run.state, { view: 'account', account: other });
  await s.checkExpiry();
  assert.deepEqual(run.state, { view: 'login', notice: 'expired', busy: 'submit' });
  pending.resolve(ok());
  await accepting;
  assert.deepEqual(run.state, { view: 'login', notice: 'expired' });
});
