import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_KEY, AccountService } from '../api/accounts';
import { THEME_KEY, ThemeService } from './theme';

function stubSystem(dark: boolean) {
  const listeners = new Set<() => void>();
  const media = {
    matches: dark,
    addEventListener: (_: string, listener: () => void) =>
      listeners.add(listener),
  };
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => media)
  );
  return {
    change(next: boolean) {
      media.matches = next;
      for (const listener of listeners) listener();
    },
  };
}

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const theme = () => document.documentElement.dataset['theme'];

describe('ThemeService (#116)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete document.documentElement.dataset['theme'];
  });

  it('follows the system by default, and changes with it', () => {
    const system = stubSystem(false);
    const service = new ThemeService();

    expect(service.getSnapshot()).toBe('system');
    expect(theme()).toBe('light');
    system.change(true);
    expect(theme()).toBe('dark');
  });

  it('applies a choice straight away and keeps it across reloads', () => {
    stubSystem(true);
    const service = new ThemeService();
    const listener = vi.fn();
    service.subscribe(listener);

    service.set('light');

    expect(theme()).toBe('light');
    expect(listener).toHaveBeenCalled();
    expect(window.localStorage.getItem(THEME_KEY)).toBe('light');
    // A reload: a new service reads the stored choice.
    delete document.documentElement.dataset['theme'];
    expect(new ThemeService().getSnapshot()).toBe('light');
    expect(theme()).toBe('light');
  });

  it('ignores a stored value it does not know', () => {
    stubSystem(true);
    window.localStorage.setItem(THEME_KEY, 'neon');
    expect(new ThemeService().getSnapshot()).toBe('system');
  });

  it('applies the account’s saved theme when a login brings it', async () => {
    stubSystem(true);
    const service = new ThemeService();
    const accounts = new AccountService({
      fetch: vi.fn(async () =>
        json(200, {
          idToken: 'h.p.s',
          accessToken: 'a.b.c',
          refreshToken: 'refresh-1',
          expiresAt: new Date(Date.now() + 900_000).toISOString(),
          user: { sub: 'sub-1', username: 'sub-1', theme: 'light' },
        })
      ),
    });
    service.followAccount(accounts);

    await accounts.logIn({ email: 'ada@example.com', password: 'Passw0rd!' });

    expect(service.getSnapshot()).toBe('light');
    expect(theme()).toBe('light');
    expect(window.localStorage.getItem(THEME_KEY)).toBe('light');
    accounts.dispose();
  });

  it('keeps this browser’s choice for a login already stored at start-up', () => {
    stubSystem(true);
    window.localStorage.setItem(THEME_KEY, 'dark');
    window.localStorage.setItem(
      ACCOUNT_KEY,
      JSON.stringify({
        idToken: 'h.p.s',
        refreshToken: 'r',
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
        user: { sub: 'sub-1', username: 'sub-1', theme: 'light' },
      })
    );
    const service = new ThemeService();
    const accounts = new AccountService({ fetch: vi.fn() });
    service.followAccount(accounts);

    expect(service.getSnapshot()).toBe('dark');
    accounts.dispose();
  });
});
