import { describe, expect, it, vi } from 'vitest';
import { ACCOUNT_KEY, AccountService } from './accounts';

const NOW = Date.parse('2026-12-06T12:00:00.000Z');

function json(status: number, body?: unknown) {
  return body === undefined
    ? new Response(null, { status })
    : new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
}

function stored(expiresAt: number) {
  const session = {
    idToken: 'old.id.token',
    refreshToken: 'refresh-1',
    expiresAt: new Date(expiresAt).toISOString(),
    user: { sub: 'sub-1', username: 'sub-1', email: 'ada@example.com' },
  };
  window.localStorage.setItem(ACCOUNT_KEY, JSON.stringify(session));
  return session;
}

describe('AccountService', () => {
  it('returns the stored ID token while it is fresh', async () => {
    // A 15-minute token (the default) one minute after login.
    stored(NOW + 14 * 60_000);
    const fetch = vi.fn();
    const accounts = new AccountService({ fetch });
    await expect(accounts.idToken(NOW)).resolves.toBe('old.id.token');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refreshes an ID token about to expire, once for parallel callers', async () => {
    stored(NOW + 10_000);
    const fetch = vi.fn(async () =>
      json(200, {
        idToken: 'new.id.token',
        expiresAt: new Date(NOW + 3_600_000).toISOString(),
        user: { sub: 'sub-1', username: 'sub-1', email: 'ada@example.com' },
      })
    );
    const accounts = new AccountService({ fetch });

    const [a, b] = await Promise.all([
      accounts.idToken(NOW),
      accounts.idToken(NOW),
    ]);

    expect(a).toBe('new.id.token');
    expect(b).toBe('new.id.token');
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/auth/refresh');
    expect(JSON.parse(String(init.body))).toEqual({
      refreshToken: 'refresh-1',
      username: 'sub-1',
    });
    // Cognito does not rotate the refresh token here; the old one is kept.
    expect(accounts.getSnapshot()?.refreshToken).toBe('refresh-1');
  });

  it('logs out locally when the refresh token is refused', async () => {
    stored(NOW - 1000);
    const accounts = new AccountService({
      fetch: vi.fn(async () =>
        json(401, { message: 'Your session has ended. Log in again.' })
      ),
    });
    const listener = vi.fn();
    accounts.subscribe(listener);

    await expect(accounts.idToken(NOW)).resolves.toBeUndefined();
    expect(accounts.getSnapshot()).toBeUndefined();
    expect(window.localStorage.getItem(ACCOUNT_KEY)).toBeNull();
    expect(listener).toHaveBeenCalled();
  });

  it('stays logged in when the refresh fails for network reasons', async () => {
    stored(NOW - 1000);
    const accounts = new AccountService({
      fetch: vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    });
    await expect(accounts.idToken(NOW)).rejects.toThrow('Failed to fetch');
    expect(accounts.getSnapshot()).toBeDefined();
  });

  it('forgets the login even when revocation fails', async () => {
    stored(NOW + 3_600_000);
    const accounts = new AccountService({
      fetch: vi.fn(async () => json(502, {})),
    });
    await accounts.logOut();
    expect(accounts.getSnapshot()).toBeUndefined();
    expect(window.localStorage.getItem(ACCOUNT_KEY)).toBeNull();
  });

  it('follows logins and logouts made in other tabs', () => {
    const accounts = new AccountService({ fetch: vi.fn() });
    const listener = vi.fn();
    accounts.subscribe(listener);
    try {
      // Another tab logs in: it writes localStorage, and this tab gets a
      // storage event (browsers don't fire it in the tab that wrote).
      const session = stored(NOW + 3_600_000);
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: ACCOUNT_KEY,
          newValue: JSON.stringify(session),
          storageArea: window.localStorage,
        })
      );
      expect(accounts.getSnapshot()?.refreshToken).toBe('refresh-1');
      expect(listener).toHaveBeenCalledTimes(1);

      // Unrelated keys are ignored.
      window.dispatchEvent(
        new StorageEvent('storage', { key: 'something-else', newValue: 'x' })
      );
      expect(listener).toHaveBeenCalledTimes(1);

      // Another tab logs out.
      window.localStorage.removeItem(ACCOUNT_KEY);
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: ACCOUNT_KEY,
          newValue: null,
          storageArea: window.localStorage,
        })
      );
      expect(accounts.getSnapshot()).toBeUndefined();
      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      accounts.dispose();
    }
  });

  it('stops following other tabs once disposed', () => {
    const accounts = new AccountService({ fetch: vi.fn() });
    accounts.dispose();
    stored(NOW + 3_600_000);
    window.dispatchEvent(new StorageEvent('storage', { key: ACCOUNT_KEY }));
    expect(accounts.getSnapshot()).toBeUndefined();
  });

  it('ignores a corrupt stored login', () => {
    window.localStorage.setItem(ACCOUNT_KEY, '{"idToken":1}');
    expect(
      new AccountService({ fetch: vi.fn() }).getSnapshot()
    ).toBeUndefined();
  });
});
