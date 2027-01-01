import { AuthError, authApi, type Account } from './api.ts';

type Feedback = {
  notice?: 'accepted' | 'copied' | 'expired';
  error?: 'loginFailed' | 'acceptFailed' | 'inviteFailed' | 'copyFailed' | 'checkFailed' | 'logoutFailed' | 'tryLater';
};
export type LabState = Feedback & (
  | { view: 'checking' | 'unavailable'; busy?: 'logout' }
  | { view: 'login' | 'accept'; busy?: 'submit' }
  | { view: 'account'; account: Account; busy?: 'invite' | 'copy';
      invitation?: { email: string; code: string } }
);

const denied = (error: unknown) => error instanceof AuthError && error.status === 401;
const unavailable = (error: unknown) =>
  !(error instanceof AuthError) || !error.status || error.status === 429 || error.status >= 500;

export function createSession(publish: (state: LabState) => void, changed: () => void, api = authApi()) {
  let state: LabState = { view: 'checking' };
  // Synchronous transitions guard double clicks. Every new operation invalidates older continuations.
  let revision = 0;
  let refreshing = -1;
  let locked = false;
  function show(next: LabState) {
    state = next;
    publish(next);
  }

  async function verify(id: number, previous?: LabState) {
    let account: Account;
    try {
      account = await api.me();
    } catch (error) {
      if (revision !== id) return false;
      if (!denied(error)) show({ view: 'unavailable', error: 'checkFailed' });
      else if (previous?.view === 'login' || previous?.view === 'accept') show(previous);
      else if (previous?.view === 'account') show({ view: 'login', notice: 'expired' });
      else show({ view: 'login' });
      return false;
    }
    if (revision !== id) return false;
    if (previous?.view === 'account' && previous.account.email === account.email &&
        previous.account.role === account.role) return true;
    show({ view: 'account', account });
    return false;
  }

  async function refresh(reset = false) {
    // Focus, visibilitychange and pageshow often arrive together. A message
    // from another tab must always supersede the in-flight check.
    if (!reset && (refreshing === revision || state.busy === 'submit' || state.busy === 'logout')) return;
    locked = false;
    const previous = reset ? undefined : state;
    const id = ++revision;
    refreshing = id;
    if (!previous || previous.view === 'account' || previous.view === 'unavailable') {
      show({ view: 'checking' });
    }
    if (await verify(id, previous) && revision === id && previous?.view === 'account') {
      show({ view: 'account', account: previous.account });
    }
    if (refreshing === id) refreshing = -1;
  }

  function switchForm() {
    if (state.busy || (state.view !== 'login' && state.view !== 'accept')) return;
    revision++;
    show({ view: state.view === 'login' ? 'accept' : 'login' });
  }

  async function submit(email: string, password: string, code = '') {
    if (state.busy || (state.view !== 'login' && state.view !== 'accept')) return;
    const { view } = state;
    const id = ++revision;
    show({ view, busy: 'submit' });
    try {
      if (view === 'accept') {
        await api.accept(email, password, code);
        if (revision === id) show({ view: 'login', notice: 'accepted' });
        return;
      }
      await api.login(email, password);
    } catch (error) {
      if (revision === id) show({ view, error: unavailable(error) ? 'tryLater' :
        view === 'accept' ? 'acceptFailed' : 'loginFailed' });
      return;
    }
    await cookieChanged(id, 'login');
  }

  async function logout() {
    if (state.view !== 'account') return;
    const id = ++revision;
    show({ view: 'checking', busy: 'logout' });
    try {
      await api.logout();
    } catch (error) {
      if (!denied(error)) {
        if (revision === id) show({ view: 'unavailable', error: 'logoutFailed' });
        return;
      }
    }
    await cookieChanged(id, 'logout');
  }

  async function cookieChanged(id: number, action: 'login' | 'logout') {
    changed();
    // A stale response may still have set the shared cookie. Only /me can
    // resolve that race, and a cached page must wait for pageshow.
    if (locked) return;
    if (revision !== id) return refresh(true);
    if (action === 'logout') show({ view: 'login' });
    else await verify(id, { view: 'login', error: 'loginFailed' });
  }

  async function invite(email: string) {
    if (state.view !== 'account' || state.account.role !== 'admin' || state.busy || state.invitation) return;
    const id = ++revision;
    const { account } = state;
    show({ view: 'account', account, busy: 'invite' });
    // The HttpOnly cookie can change in another tab, including during the POST.
    if (!await verify(id, state) || revision !== id) return;
    let code: string;
    try {
      code = await api.invite(email);
    } catch (error) {
      if (revision !== id) return;
      if (denied(error)) return show({ view: 'login', notice: 'expired' });
      // The server can also return 403 for an expired session or a role change.
      if (error instanceof AuthError && error.status === 403 && !await verify(id, state)) return;
      if (revision === id) show({ view: 'account', account, error: unavailable(error) ? 'tryLater' : 'inviteFailed' });
      return;
    }
    if (revision === id && await verify(id, state) && revision === id) {
      show({ view: 'account', account, invitation: { email, code } });
    }
  }

  async function copy(write: (code: string) => Promise<void>) {
    if (state.view !== 'account' || !state.invitation || state.busy) return;
    const { account, invitation } = state;
    const id = ++revision;
    show({ view: 'account', account, invitation, busy: 'copy' });
    if (!await verify(id, state) || revision !== id) return;
    try {
      await write(invitation.code);
      if (revision === id) show({ view: 'account', account, notice: 'copied' });
    } catch {
      if (revision === id) show({ view: 'account', account, invitation, error: 'copyFailed' });
    }
  }

  function clear() {
    if (state.view !== 'account') return;
    revision++;
    show({ view: 'account', account: state.account });
  }

  function lock() {
    locked = true;
    revision++;
    show({ view: 'checking' });
  }

  // /me has no expiry timestamp. Check idle signed-in tabs, stopping on the first failure.
  async function checkExpiry() {
    if (state.view === 'account' && !state.busy) await verify(++revision, state);
  }

  return { refresh, switchForm, submit, logout, invite, copy, clear, lock, checkExpiry };
}
export type LabSession = ReturnType<typeof createSession>;
