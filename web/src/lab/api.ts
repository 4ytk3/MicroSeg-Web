export type Account = { email: string; role: 'admin' | 'user' };

export class AuthError extends Error {
  readonly status: number;
  constructor(status = 0) {
    super('Authentication request failed');
    this.status = status;
  }
}

export function authApi(send = fetch) {
  async function request(path: string, status: number, fields?: Record<string, string>) {
    try {
      const response = await send('/api/auth/' + path, {
        method: fields ? 'POST' : 'GET',
        credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', redirect: 'error',
        // Keep Origin on POST for CSRF validation without sending the page URL.
        referrerPolicy: 'origin',
        headers: fields ? { 'Content-Type': 'application/json' } : undefined,
        body: fields ? JSON.stringify(fields) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
      if (response.status !== status) throw new AuthError(response.ok ? 0 : response.status);
      if (status === 200) return await response.json();
    } catch (error) {
      throw error instanceof AuthError ? error : new AuthError();
    }
  }

  return {
    async me(): Promise<Account> {
      const data = await request('me', 200);
      if (typeof data?.email !== 'string' || !data.email.trim() ||
          (data.role !== 'admin' && data.role !== 'user')) throw new AuthError();
      return { email: data.email, role: data.role };
    },
    async login(email: string, password: string) {
      await request('login', 204, { email, password });
    },
    async accept(email: string, password: string, code: string) {
      await request('invitations/accept', 204, { code, email, password });
    },
    async invite(email: string): Promise<string> {
      const data = await request('invitations', 200, { email });
      if (typeof data?.code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(data.code)) throw new AuthError();
      return data.code;
    },
    async logout() {
      await request('logout', 204, {});
    },
  };
}
