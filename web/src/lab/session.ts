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

export type WorkspaceSession = {
  key: number;
  account: Account;
  signal: AbortSignal;
  active: () => boolean;
  expire: () => void;
};

export function createSession(publish: (state: LabState, workspace?: WorkspaceSession) => void, changed: () => void, api = authApi()) {
  let state: LabState = { view: 'checking' };
  // Clipboard feedback and expiry checks share the current session revision.
  let revision = 0;
  let refreshing = -1;
  let verifying = -1;
  let locked = false;
  let postingLogout = false;
  let postingCredentials = false;
  let postingInvite = false;
  // Keep the editor mounted but hidden across ordinary /me checks. Explicit
  // cookie changes end its lifetime even if the next email is identical.
  let workspace: WorkspaceSession | undefined;
  let lifetime: AbortController | undefined;
  function discard() {
    lifetime?.abort();
    lifetime = undefined;
    workspace = undefined;
  }
  function bind(account: Account) {
    if (workspace?.account.email === account.email && workspace.account.role === account.role) return;
    discard();
    lifetime = new AbortController();
    const { signal } = lifetime;
    workspace = {
      key: revision, account, signal,
      active: () => !signal.aborted && state.view === 'account' && verifying !== revision,
      expire() {
        if (signal.aborted) return;
        revision++;
        show({ view: 'login', notice: 'expired' });
      },
    };
  }

  function show(next: LabState) {
    if (next.view === 'account') bind(next.account);
    else if (next.view === 'login' || next.view === 'accept' || next.busy === 'logout') discard();
    // A cross-tab reset replaces the form, but cannot cancel its POST.
    state = postingCredentials && (next.view === 'login' || next.view === 'accept')
      ? { ...next, busy: 'submit' } : next;
    publish(verifying === revision && state.view === 'account' ? { view: 'checking' } : state, workspace);
  }

  function showAccount(account: Account) {
    // A focus check can discard the result, but cannot cancel a POST already sent.
    if (postingInvite && account.role === 'admin') show({ view: 'account', account, busy: 'invite' });
    else show({ view: 'account', account });
  }

  async function verify(id: number, previous?: LabState) {
    // Retain the account snapshot for invitation and clipboard transitions,
    // but never publish it or allow workspace actions while /me is pending.
    if (state.view === 'account') {
      verifying = id;
      publish({ view: 'checking' }, workspace);
    }
    let account: Account;
    try {
      account = await api.me();
    } catch (error) {
      if (revision !== id) return false;
      if (previous?.view === 'account') revision++;
      if (!denied(error)) show(previous?.error === 'logoutFailed' ? previous :
        { view: 'unavailable', error: 'checkFailed' });
      else if (previous?.view === 'login' || previous?.view === 'accept') show(previous);
      else if (previous?.view === 'account') show({ view: 'login', notice: 'expired' });
      else show({ view: 'login' });
      return false;
    }
    if (revision !== id) return false;
    if (previous?.view === 'account' && previous.account.email === account.email &&
        previous.account.role === account.role) {
      if (verifying === id) {
        verifying = -1;
        publish(state, workspace);
      }
      return true;
    }
    if (previous?.view === 'account') revision++;
    showAccount(account);
    return false;
  }

  async function refresh(reset = false) {
    // A read before logout settles could expose the old cookie's account.
    // Invalidate the snapshot now and let cookieChanged recheck on success.
    if (postingLogout) {
      locked = false;
      if (reset) revision++;
      return;
    }
    // Only the retry button may recover a session after an unconfirmed logout.
    if (state.error === 'logoutFailed') {
      locked = false;
      if (reset) cancelRecovery();
      return;
    }
    // Focus, visibilitychange and pageshow often arrive together. A message
    // from another tab must always supersede the in-flight check.
    if (!reset && (refreshing === revision || state.busy === 'submit')) return;
    locked = false;
    if (reset) discard();
    const previous = reset ? undefined : state;
    const id = ++revision;
    refreshing = id;
    if (!previous || previous.view === 'account' || previous.view === 'unavailable') {
      show({ view: 'checking' });
    }
    if (await verify(id, previous) && revision === id && previous?.view === 'account') {
      showAccount(previous.account);
    }
    if (refreshing === id) refreshing = -1;
  }

  function cancelRecovery() {
    if (state.view !== 'checking') return;
    revision++;
    show({ view: 'unavailable', error: 'logoutFailed' });
  }

  async function retry() {
    if (locked || state.view !== 'unavailable') return;
    if (state.error !== 'logoutFailed') return refresh();
    const previous = state;
    const id = ++revision;
    show({ view: 'checking', error: 'logoutFailed' });
    await verify(id, previous);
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
    postingCredentials = true;
    show({ view });
    let error: Feedback['error'];
    try {
      if (view === 'accept') await api.accept(email, password, code);
      else await api.login(email, password);
    } catch (cause) {
      error = unavailable(cause) ? 'tryLater' : view === 'accept' ? 'acceptFailed' : 'loginFailed';
    } finally {
      postingCredentials = false;
    }
    if (view === 'login' && !error) return cookieChanged(id, 'login');
    if (revision === id) show(error ? { view, error } : { view: 'login', notice: 'accepted' });
    else if (state.busy === 'submit') {
      const { busy, ...current } = state;
      show(current);
    }
  }

  async function logout() {
    if (state.view !== 'account') return;
    const id = ++revision;
    postingLogout = true;
    show({ view: 'checking', busy: 'logout' });
    try {
      await api.logout();
    } catch (error) {
      if (!denied(error)) {
        show({ view: 'unavailable', error: 'logoutFailed' });
        return;
      }
    } finally {
      postingLogout = false;
    }
    if (locked) show({ view: 'checking' });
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
    if (verifying === revision || state.view !== 'account' || state.account.role !== 'admin' || state.busy || state.invitation) return;
    const id = ++revision;
    const { account } = state;
    const issuing: LabState = { view: 'account', account, busy: 'invite' };
    show(issuing);
    // The HttpOnly cookie can change in another tab, including during the POST.
    if (!await verify(id, issuing) || revision !== id || state !== issuing) return;
    let code: string;
    postingInvite = true;
    try {
      code = await api.invite(email);
    } catch (error) {
      if (revision !== id) return;
      if (denied(error)) return show({ view: 'login', notice: 'expired' });
      // The server can also return 403 for an expired session or a role change.
      if (error instanceof AuthError && error.status === 403 && !await verify(id, state)) return;
      if (revision === id) show({ view: 'account', account, error: unavailable(error) ? 'tryLater' : 'inviteFailed' });
      return;
    } finally {
      postingInvite = false;
      if (revision !== id && state.view === 'account' && state.busy === 'invite') showAccount(state.account);
    }
    if (revision === id && await verify(id, issuing) && revision === id && state === issuing) {
      show({ view: 'account', account, invitation: { email, code } });
    }
  }

  async function copy(write: (code: string) => Promise<void>) {
    if (verifying === revision || state.view !== 'account' || !state.invitation || state.busy) return;
    const { account, invitation } = state;
    const copying: LabState = { view: 'account', account, invitation, busy: 'copy' };
    show(copying);
    if (!await verify(revision, copying) || state !== copying) return;
    try {
      await write(invitation.code);
      if (state === copying) show({ view: 'account', account, notice: 'copied' });
    } catch {
      if (state === copying) show({ view: 'account', account, invitation, error: 'copyFailed' });
    }
  }

  function clear() {
    if (state.view !== 'account') return;
    if (state.busy === 'invite' && verifying !== revision) revision++;
    showAccount(state.account);
  }

  function lock() {
    discard();
    locked = true;
    if (state.error === 'logoutFailed') return cancelRecovery();
    revision++;
    if (!postingLogout) show({ view: 'checking' });
  }

  // Clipboard permission can remain pending indefinitely. Keep checking until sign-out.
  async function checkExpiry() {
    if (state.view !== 'account' || state.busy === 'invite' || verifying === revision) return;
    await verify(revision, state);
  }

  return { refresh, retry, switchForm, submit, logout, invite, copy, clear, lock, checkExpiry };
}
export type LabSession = ReturnType<typeof createSession>;
