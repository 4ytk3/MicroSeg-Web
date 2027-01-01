import { Fragment, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import type { Account } from './api.ts';
import { messages, type Language } from './messages.ts';
import { createSession, type LabSession, type LabState } from './session.ts';

type Content = { children?: ReactNode | ((account: Account) => ReactNode) };

export function LabShell({ children }: Content) {
  const [language, setLanguage] = useState<Language>('ja');
  const [state, setState] = useState<LabState>({ view: 'checking' });
  const channel = useRef<BroadcastChannel | null>(null);
  const [session] = useState(() => createSession(setState, () => channel.current?.postMessage('changed')));

  useEffect(() => { document.documentElement.lang = language; }, [language]);
  useEffect(() => {
    if (typeof BroadcastChannel !== 'undefined') {
      channel.current = new BroadcastChannel('microseg-lab-session');
      channel.current.onmessage = () => {
        if (document.hidden) session.lock();
        else void session.refresh(true);
      };
    }
    const check = () => { if (!document.hidden) void session.refresh(); };
    const visibility = () => document.hidden ? session.clear() : check();
    const hide = () => flushSync(session.lock);
    window.addEventListener('focus', check);
    window.addEventListener('pageshow', check);
    window.addEventListener('pagehide', hide);
    document.addEventListener('visibilitychange', visibility);
    const timer = window.setInterval(() => {
      if (!document.hidden) void session.checkExpiry();
    }, 60_000);
    void session.refresh();
    return () => {
      window.removeEventListener('focus', check);
      window.removeEventListener('pageshow', check);
      window.removeEventListener('pagehide', hide);
      document.removeEventListener('visibilitychange', visibility);
      window.clearInterval(timer);
      channel.current?.close();
      channel.current = null;
      session.lock();
    };
  }, [session]);

  return <LabView state={state} session={session} language={language} setLanguage={setLanguage}>
    {children}
  </LabView>;
}

type ViewProps = Content & {
  state: LabState;
  session: LabSession;
  language: Language;
  setLanguage: (language: Language) => void;
};

export function LabView({ state, session, language, setLanguage, children }: ViewProps) {
  const t = messages[language];
  const alternate = language === 'ja' ? 'en' : 'ja';
  const progress = state.busy === 'submit' ? t.submitting : state.busy === 'invite' ? t.issuing :
    state.busy === 'copy' ? t.copying : null;
  const heading = useRef<HTMLHeadingElement>(null);
  const previous = useRef(state.view);
  useEffect(() => {
    if (previous.current !== state.view && previous.current !== 'checking') heading.current?.focus();
    previous.current = state.view;
  }, [state.view]);

  return <main className="lab" lang={language}>
    <div className="lab-column">
      <h1 ref={heading} tabIndex={-1}>MicroSeg Lab</h1>
      <p role="status" className={progress ? 'sr-only' : undefined}>
        {progress ?? (state.notice ? t[state.notice] : state.view === 'checking'
          ? (state.busy ? t.leaving : t.checking) : null)}
      </p>
      <p role="alert">{state.error && t[state.error]}</p>
      {state.view === 'unavailable' &&
        <button className="primary" type="button" onClick={() => session.refresh()}>{t.retry}</button>}
      {(state.view === 'login' || state.view === 'accept') &&
        <Credentials key={state.view} accept={state.view === 'accept'} busy={!!state.busy} t={t} session={session} />}
      {state.view === 'account' &&
        <Fragment key={state.account.role + ':' + state.account.email}>
          <div className="identity">
            <strong>{state.account.email}</strong>
            <p>{t[state.account.role]}</p>
          </div>
          {typeof children === 'function' ? children(state.account) : children}
          {state.account.role === 'admin' && <Invitation state={state} session={session} t={t} />}
          <button type="button" className="alternate" onClick={session.logout}>{t.logout}</button>
        </Fragment>}
      <button type="button" className="language" lang={alternate} onClick={() => setLanguage(alternate)}>
        {alternate === 'en' ? 'English' : '日本語'}
      </button>
    </div>
  </main>;
}

type FormProps = { session: LabSession; t: typeof messages.ja };

function Credentials({ accept, busy, session, t }: FormProps & { accept: boolean; busy: boolean }) {
  const email = useRef<HTMLInputElement>(null);
  const password = useRef<HTMLInputElement>(null);
  const code = useRef<HTMLInputElement>(null);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const field = password.current!;
    const length = [...field.value].length;
    if (accept && (length < 12 || length > 1024 || !field.value.trim())) {
      field.setCustomValidity(t.passwordHint);
      field.reportValidity();
      return;
    }
    void session.submit(email.current!.value, field.value, code.current?.value.trim());
    field.value = '';
    if (code.current) code.current.value = '';
  }

  return <>
    <form method="post" autoComplete="off" onSubmit={submit} aria-busy={busy}>
      <label>{t.email}
        <input type="email" ref={email} required maxLength={254} disabled={busy} autoComplete="off" />
      </label>
      {accept && <label>{t.code}
        <input type="password" ref={code} required disabled={busy} autoComplete="off" spellCheck={false} />
      </label>}
      <label>{accept ? t.newPassword : t.password}
        <input type="password" ref={password} required disabled={busy} autoComplete="off"
          aria-describedby={accept ? 'password-hint' : undefined}
          onInput={event => event.currentTarget.setCustomValidity('')} />
      </label>
      {accept && <p id="password-hint">{t.passwordHint}</p>}
      <button className="primary" type="submit" disabled={busy}>
        {busy ? t.submitting : accept ? t.accept : t.login}
      </button>
    </form>
    <button className="alternate" type="button" disabled={busy} onClick={session.switchForm}>
      {accept ? t.back : t.useCode}
    </button>
  </>;
}

function Invitation({ state, session, t }: FormProps & { state: Extract<LabState, { view: 'account' }> }) {
  const email = useRef<HTMLInputElement>(null);
  const copy = useRef<HTMLButtonElement>(null);
  const { invitation, busy } = state;
  const hadCode = useRef(!!invitation);
  useEffect(() => {
    if (invitation && !hadCode.current) copy.current?.focus();
    if (!invitation && hadCode.current) email.current?.focus();
    hadCode.current = !!invitation;
  }, [invitation]);

  if (invitation) return <div className="invitation">
    <p>{invitation.email}</p>
    <textarea dir="ltr" aria-label={t.code} rows={2} readOnly value={invitation.code}
      autoComplete="off" spellCheck={false} onFocus={event => event.currentTarget.select()} />
    <p id="expiry">{t.expiry}</p>
    <div className="actions">
      <button type="button" className="primary" ref={copy} aria-describedby="expiry" disabled={!!busy}
        onClick={() => session.copy(code => navigator.clipboard.writeText(code))}>
        {busy ? t.copying : t.copy}
      </button>
      <button type="button" onClick={session.clear}>{t.clear}</button>
    </div>
  </div>;

  function issue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!busy) void session.invite(email.current!.value);
  }

  return <form method="post" autoComplete="off" onSubmit={issue} aria-busy={!!busy}>
    <label>{t.recipient}
      <input type="email" ref={email} required maxLength={254} disabled={!!busy} autoComplete="off" />
    </label>
    <button type="submit" className="primary" disabled={!!busy}>{busy ? t.issuing : t.invite}</button>
  </form>;
}
