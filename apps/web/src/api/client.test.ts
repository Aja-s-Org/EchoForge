import { describe, expect, it, vi } from 'vitest';
import { submitError } from '../components/UploadPanel';
import { ACCOUNT_KEY, AccountService } from './accounts';
import { ApiClient } from './client';
import { ApiError, LoginEndedError, LoginRenewalFailedError } from './errors';
import { SESSION_KEY } from '../state/storage';

const TOKEN_A = 'h.a.s';
const TOKEN_B = 'h.b.s';
const later = (ms: number) => new Date(Date.now() + ms).toISOString();

function reply(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function stubFetch(handler: (url: string, init: RequestInit) => Response) {
  return vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => handler(String(input), init));
}

const authOf = (init: RequestInit) => new Headers(init.headers).get('Authorization');

describe('ApiClient', () => {
  it('creates a tab session on first use and stores it in sessionStorage', async () => {
    const fetch = stubFetch((url, init) => {
      if (url === '/api/web/session') return reply(200, { token: TOKEN_A, expiresAt: later(3_600_000) });
      expect(authOf(init)).toBe(`Bearer ${TOKEN_A}`);
      return reply(200, { jobId: 'a'.repeat(32), status: 'queued', createdAt: later(0) });
    });
    const api = new ApiClient({ fetch });

    await api.jobStatus('a'.repeat(32));
    await api.jobStatus('a'.repeat(32));

    expect(fetch.mock.calls.filter(([url]) => url === '/api/web/session')).toHaveLength(1);
    expect(JSON.parse(window.sessionStorage.getItem(SESSION_KEY) ?? '{}')).toMatchObject({ token: TOKEN_A });
  });

  it('sends the account token when creating a tab session, so admins skip the per-IP limit (#117)', async () => {
    const tokenOf = (init: RequestInit) => new Headers(init.headers).get('X-Account-Token');
    const sent: Array<string | null> = [];
    const fetch = stubFetch((url, init) => {
      if (url === '/api/web/session') {
        sent.push(tokenOf(init));
        return reply(200, { token: TOKEN_A, expiresAt: later(3_600_000) });
      }
      return reply(200, {});
    });

    await new ApiClient({ fetch, accountToken: async () => 'h.p.s' }).token();
    window.sessionStorage.clear();
    await new ApiClient({
      fetch,
      accountToken: () => Promise.reject(new Error('no login')),
    }).token();
    window.sessionStorage.clear();
    await new ApiClient({ fetch }).token();

    expect(sent).toEqual(['h.p.s', null, null]);
  });

  it('reuses a stored session after a reload', async () => {
    window.sessionStorage.setItem(SESSION_KEY, JSON.stringify({ token: TOKEN_A, expiresAt: later(3_600_000) }));
    const fetch = stubFetch(() => reply(200, { downloadUrl: 'https://x', expiresAt: later(0) }));

    await new ApiClient({ fetch }).result('b'.repeat(32));

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(authOf(fetch.mock.calls[0]?.[1] ?? {})).toBe(`Bearer ${TOKEN_A}`);
  });

  it('refreshes a token close to expiry, keeping one renewal for parallel calls', async () => {
    window.sessionStorage.setItem(SESSION_KEY, JSON.stringify({ token: TOKEN_A, expiresAt: later(10_000) }));
    const fetch = stubFetch((url, init) => {
      if (url === '/api/web/session/refresh') {
        expect(JSON.parse(String(init.body))).toEqual({ token: TOKEN_A });
        return reply(200, { token: TOKEN_B, expiresAt: later(3_600_000) });
      }
      expect(authOf(init)).toBe(`Bearer ${TOKEN_B}`);
      return reply(200, {});
    });
    const api = new ApiClient({ fetch });

    await Promise.all([api.jobStatus('a'.repeat(32)), api.jobStatus('b'.repeat(32))]);

    expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/refresh'))).toHaveLength(1);
  });

  it('starts a new session when the refresh is refused', async () => {
    window.sessionStorage.setItem(SESSION_KEY, JSON.stringify({ token: TOKEN_A, expiresAt: later(-60_000) }));
    const fetch = stubFetch((url) => {
      if (url.endsWith('/refresh')) return reply(401, { message: 'Session expired' });
      if (url === '/api/web/session') return reply(200, { token: TOKEN_B, expiresAt: later(3_600_000) });
      return reply(200, {});
    });

    expect(await new ApiClient({ fetch }).token()).toBe(TOKEN_B);
  });

  it('renews once and retries when a request is rejected with 401', async () => {
    window.sessionStorage.setItem(SESSION_KEY, JSON.stringify({ token: TOKEN_A, expiresAt: later(3_600_000) }));
    const fetch = stubFetch((url, init) => {
      if (url.endsWith('/refresh')) return reply(200, { token: TOKEN_B, expiresAt: later(3_600_000) });
      return authOf(init) === `Bearer ${TOKEN_B}` ? reply(200, { ok: true }) : reply(401, {});
    });

    await expect(new ApiClient({ fetch }).result('c'.repeat(32))).resolves.toEqual({ ok: true });
  });

  describe('account token on clones (#118)', () => {
    const request = { voiceSampleFile: 'uploads/x/1-a.wav', transcription: 'hi' };
    const accountOf = (init: RequestInit) => new Headers(init.headers).get('X-Account-Token');

    it('sends the logged-in ID token next to the web session', async () => {
      window.sessionStorage.setItem(SESSION_KEY, JSON.stringify({ token: TOKEN_A, expiresAt: later(3_600_000) }));
      const fetch = stubFetch(() => reply(202, { jobId: 'a'.repeat(32), status: 'queued' }));

      await new ApiClient({ fetch, accountToken: async () => 'id.token.sig' }).clone(request);

      const init = fetch.mock.calls[0]?.[1] ?? {};
      expect(authOf(init)).toBe(`Bearer ${TOKEN_A}`);
      expect(accountOf(init)).toBe('id.token.sig');
    });

    it('sends no account header when nobody is logged in, or on unrelated routes', async () => {
      window.sessionStorage.setItem(SESSION_KEY, JSON.stringify({ token: TOKEN_A, expiresAt: later(3_600_000) }));
      const fetch = stubFetch(() => reply(200, { jobId: 'a'.repeat(32), status: 'queued' }));

      await new ApiClient({ fetch, accountToken: async () => undefined }).clone(request);
      await new ApiClient({ fetch, accountToken: async () => undefined }).jobStatus('a'.repeat(32));
      await new ApiClient({ fetch, accountToken: async () => 'id.token.sig' }).playback('a'.repeat(32));

      for (const [, init] of fetch.mock.calls) expect(accountOf(init ?? {})).toBeNull();
    });

    it('sends the account token on status, result and credit reads, which unlock downloads (#115)', async () => {
      window.sessionStorage.setItem(SESSION_KEY, JSON.stringify({ token: TOKEN_A, expiresAt: later(3_600_000) }));
      const fetch = stubFetch(() => reply(200, { jobId: 'a'.repeat(32), status: 'completed' }));
      const api = new ApiClient({ fetch, accountToken: async () => 'id.token.sig' });

      await api.jobStatus('a'.repeat(32));
      await api.result('a'.repeat(32));
      await api.credits();

      expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
        `/api/voice/jobs/${'a'.repeat(32)}`,
        `/api/voice/results/${'a'.repeat(32)}`,
        '/api/voice/credits',
      ]);
      for (const [, init] of fetch.mock.calls) expect(accountOf(init ?? {})).toBe('id.token.sig');
    });

    it('claims the tab session for the logged-in account, and skips it when logged out (#115)', async () => {
      window.sessionStorage.setItem(SESSION_KEY, JSON.stringify({ token: TOKEN_A, expiresAt: later(3_600_000) }));
      const fetch = stubFetch(() => reply(200, { claimedJobs: 2, transferredSeconds: 90 }));

      expect(await new ApiClient({ fetch, accountToken: async () => undefined }).claimSession()).toBeUndefined();
      expect(fetch).not.toHaveBeenCalled();

      const result = await new ApiClient({ fetch, accountToken: async () => 'id.token.sig' }).claimSession();
      expect(result).toEqual({ claimedJobs: 2, transferredSeconds: 90 });
      const [url, init] = fetch.mock.calls[0] ?? [];
      expect(String(url)).toBe('/api/voice/history/claim');
      expect(init?.method).toBe('POST');
      expect(authOf(init ?? {})).toBe('Bearer id.token.sig');
      expect(JSON.parse(String(init?.body))).toEqual({ webSessionToken: TOKEN_A });
    });

    it('does not renew the tab session when the API refuses the account token', async () => {
      window.sessionStorage.setItem(SESSION_KEY, JSON.stringify({ token: TOKEN_A, expiresAt: later(3_600_000) }));
      const fetch = stubFetch(() =>
        reply(401, { statusCode: 401, message: 'Your login has ended.', code: 'AccountTokenInvalid' }),
      );

      const error = await new ApiClient({ fetch, accountToken: async () => 'id.token.sig' })
        .clone(request)
        .catch((reason: unknown) => reason);

      expect(error).toMatchObject({ status: 401, code: 'AccountTokenInvalid' });
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('refreshes the login once and retries when the API refuses the account token', async () => {
      window.sessionStorage.setItem(SESSION_KEY, JSON.stringify({ token: TOKEN_A, expiresAt: later(3_600_000) }));
      const fetch = stubFetch((_url, init) =>
        accountOf(init) === 'fresh.id.token'
          ? reply(202, { jobId: 'a'.repeat(32), status: 'queued' })
          : reply(401, { statusCode: 401, message: 'Your login has ended.', code: 'AccountTokenInvalid' }),
      );
      const refreshAccountToken = vi.fn(async () => 'fresh.id.token');

      await expect(
        new ApiClient({ fetch, accountToken: async () => 'id.token.sig', refreshAccountToken }).clone(request),
      ).resolves.toMatchObject({ jobId: 'a'.repeat(32) });

      expect(refreshAccountToken).toHaveBeenCalledWith('id.token.sig');
      expect(fetch.mock.calls.map(([, init]) => accountOf(init ?? {}))).toEqual(['id.token.sig', 'fresh.id.token']);
    });

    it('refreshes the login once on status and credit reads too (#115)', async () => {
      window.sessionStorage.setItem(SESSION_KEY, JSON.stringify({ token: TOKEN_A, expiresAt: later(3_600_000) }));
      const fetch = stubFetch((_url, init) =>
        accountOf(init) === 'fresh.id.token'
          ? reply(200, { jobId: 'a'.repeat(32), status: 'completed', downloadable: true })
          : reply(401, { statusCode: 401, message: 'Your login has ended.', code: 'AccountTokenInvalid' }),
      );
      let current = 'id.token.sig';
      const refreshAccountToken = vi.fn(async () => (current = 'fresh.id.token'));
      const api = new ApiClient({ fetch, accountToken: async () => current, refreshAccountToken });

      await expect(api.jobStatus('a'.repeat(32))).resolves.toMatchObject({ downloadable: true });
      await api.credits();

      expect(refreshAccountToken).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls.map(([, init]) => accountOf(init ?? {}))).toEqual([
        'id.token.sig',
        'fresh.id.token',
        'fresh.id.token',
      ]);
    });

    it('retries only once when the refreshed token is refused too', async () => {
      window.sessionStorage.setItem(SESSION_KEY, JSON.stringify({ token: TOKEN_A, expiresAt: later(3_600_000) }));
      const fetch = stubFetch(() =>
        reply(401, { statusCode: 401, message: 'Your login has ended.', code: 'AccountTokenInvalid' }),
      );
      const refreshAccountToken = vi.fn(async () => 'fresh.id.token');

      await expect(
        new ApiClient({ fetch, accountToken: async () => 'id.token.sig', refreshAccountToken }).clone(request),
      ).rejects.toMatchObject({ status: 401, code: 'AccountTokenInvalid' });
      expect(refreshAccountToken).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    describe('with the real account service', () => {
      const login = (expiresAt: number) =>
        window.localStorage.setItem(
          ACCOUNT_KEY,
          JSON.stringify({
            idToken: 'id.token.sig',
            refreshToken: 'refresh-1',
            expiresAt: new Date(expiresAt).toISOString(),
            user: { sub: 'sub-1', username: 'sub-1' },
          }),
        );
      const clients = (fetch: ReturnType<typeof stubFetch>) => {
        const accounts = new AccountService({ fetch });
        const api = new ApiClient({
          fetch,
          accountToken: () => accounts.idToken(),
          refreshAccountToken: (refused) => accounts.refreshIdToken(refused),
        });
        return { accounts, api };
      };
      const clonesSent = (fetch: ReturnType<typeof stubFetch>) =>
        fetch.mock.calls.filter(([url]) => url === '/api/voice/clone');

      it('logs out and stops the clone, never cloning anonymously, when the refresh is refused', async () => {
        window.sessionStorage.setItem(SESSION_KEY, JSON.stringify({ token: TOKEN_A, expiresAt: later(3_600_000) }));
        login(Date.now() + 3_600_000);
        const fetch = stubFetch((url) => {
          if (url === '/api/auth/refresh') return reply(401, { message: 'Refresh token revoked' });
          return reply(401, { statusCode: 401, message: 'Your login has ended.', code: 'AccountTokenInvalid' });
        });
        const { accounts, api } = clients(fetch);

        const error = await api.clone(request).catch((reason: unknown) => reason);

        expect(error).toBeInstanceOf(LoginEndedError);
        expect(submitError(error)).toBe('Your login has ended, please log in again.');
        expect(accounts.getSnapshot()).toBeUndefined();
        // Only the first attempt, with the refused token; no anonymous retry.
        expect(clonesSent(fetch).map(([, init]) => accountOf(init ?? {}))).toEqual(['id.token.sig']);
      });

      it('stops the clone before sending it when an expired login cannot be refreshed', async () => {
        window.sessionStorage.setItem(SESSION_KEY, JSON.stringify({ token: TOKEN_A, expiresAt: later(3_600_000) }));
        login(Date.now() - 1000);
        const fetch = stubFetch((url) =>
          url === '/api/auth/refresh'
            ? reply(400, { message: 'Refresh token expired' })
            : reply(202, { jobId: 'a'.repeat(32), status: 'queued' }),
        );
        const { accounts, api } = clients(fetch);

        await expect(api.clone(request)).rejects.toBeInstanceOf(LoginEndedError);
        expect(accounts.getSnapshot()).toBeUndefined();
        expect(clonesSent(fetch)).toHaveLength(0);
      });

      it('fails the clone with a retryable error and stays logged in when the refresh hits a server error', async () => {
        window.sessionStorage.setItem(SESSION_KEY, JSON.stringify({ token: TOKEN_A, expiresAt: later(3_600_000) }));
        login(Date.now() - 1000);
        const fetch = stubFetch((url) =>
          url === '/api/auth/refresh'
            ? reply(503, { message: 'Service unavailable' })
            : reply(202, { jobId: 'a'.repeat(32), status: 'queued' }),
        );
        const { accounts, api } = clients(fetch);

        const error = await api.clone(request).catch((reason: unknown) => reason);

        expect(error).toBeInstanceOf(LoginRenewalFailedError);
        expect(submitError(error)).toBe("Couldn't reach the server, try again.");
        expect(accounts.getSnapshot()).toBeDefined();
        expect(clonesSent(fetch)).toHaveLength(0);
      });

      it('fails the same way when a refused token cannot be refreshed for network reasons', async () => {
        window.sessionStorage.setItem(SESSION_KEY, JSON.stringify({ token: TOKEN_A, expiresAt: later(3_600_000) }));
        login(Date.now() + 3_600_000);
        const fetch = stubFetch((url) => {
          if (url === '/api/auth/refresh') throw new TypeError('Failed to fetch');
          return reply(401, { statusCode: 401, message: 'Your login has ended.', code: 'AccountTokenInvalid' });
        });
        const { accounts, api } = clients(fetch);

        const error = await api.clone(request).catch((reason: unknown) => reason);

        expect(error).toBeInstanceOf(LoginRenewalFailedError);
        expect(submitError(error)).toBe("Couldn't reach the server, try again.");
        expect(accounts.getSnapshot()).toBeDefined();
        expect(clonesSent(fetch)).toHaveLength(1);
      });
    });
  });

  it('surfaces the API message and Retry-After as an ApiError', async () => {
    window.sessionStorage.setItem(SESSION_KEY, JSON.stringify({ token: TOKEN_A, expiresAt: later(3_600_000) }));
    const fetch = stubFetch(() =>
      reply(429, { statusCode: 429, message: 'This tab already has a clone running' }, { 'Retry-After': '120' }),
    );

    const error = await new ApiClient({ fetch })
      .clone({ voiceSampleFile: 'uploads/x/1-a.wav', transcription: 'hi' })
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 429, message: 'This tab already has a clone running', retryAfterSeconds: 120 });
  });

  it('uploads with exactly the signed headers on GCS', async () => {
    const fetch = stubFetch(() => new Response(null, { status: 200 }));
    const file = new Blob(['RIFF']);
    const headers = { 'Content-Type': 'audio/wav', 'x-goog-content-length-range': '1,52428800' };

    await new ApiClient({ fetch }).upload(
      { uploadUrl: 'https://storage/x', fileName: 'uploads/s/1-a.wav', method: 'PUT', uploadHeaders: headers, expiresAt: later(0) },
      file,
    );

    expect(fetch).toHaveBeenCalledWith('https://storage/x', { method: 'PUT', headers, body: file });
  });

  it('uploads as a multipart POST with every signed field on S3', async () => {
    const fetch = stubFetch(() => new Response(null, { status: 204 }));
    await new ApiClient({ fetch }).upload(
      { uploadUrl: 'https://s3/x', fileName: 'k', method: 'POST', uploadFields: { key: 'k', Policy: 'p' }, expiresAt: later(0) },
      new Blob(['RIFF']),
    );

    const form = fetch.mock.calls[0]?.[1]?.body as FormData;
    expect(form.get('key')).toBe('k');
    expect(form.get('Policy')).toBe('p');
    expect(form.get('file')).toBeInstanceOf(Blob);
  });

  it('reports a failed storage upload', async () => {
    const fetch = stubFetch(() => new Response(null, { status: 403 }));
    await expect(
      new ApiClient({ fetch }).upload(
        { uploadUrl: 'https://storage/x', fileName: 'k', method: 'PUT', expiresAt: later(0) },
        new Blob(['x']),
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
});
