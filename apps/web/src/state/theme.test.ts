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

  describe('saving to the account', () => {
    /** A login whose token theme the test changes, like a refresh would. */
    function fakeAccounts(theme?: string) {
      const listeners = new Set<() => void>();
      let session = {
        user: { sub: 'sub-1', username: 'sub-1', theme },
      } as unknown as ReturnType<AccountService['getSnapshot']>;
      return {
        accounts: {
          subscribe: (listener: () => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          getSnapshot: () => session,
        } as unknown as AccountService,
        refreshWith(next: string) {
          session = {
            user: { sub: 'sub-1', username: 'sub-1', theme: next },
          } as unknown as ReturnType<AccountService['getSnapshot']>;
          for (const listener of listeners) listener();
        },
      };
    }

    function deferredSaves() {
      const sent: string[] = [];
      const pending: Array<{
        resolve: () => void;
        reject: (e: unknown) => void;
      }> = [];
      const save = vi.fn(
        (value: string) =>
          new Promise<void>((resolve, reject) => {
            sent.push(value);
            pending.push({ resolve, reject });
          })
      );
      const settle = async (index: number, error?: unknown) => {
        const entry = pending[index];
        if (!entry) throw new Error(`no save #${index}`);
        if (error) entry.reject(error);
        else entry.resolve();
        // Let the save loop pick up the next choice.
        await new Promise((resolve) => setTimeout(resolve, 0));
      };
      return { sent, save, settle };
    }

    it('sends one save at a time and only the newest choice after it', async () => {
      stubSystem(true);
      const service = new ThemeService();
      const { sent, save, settle } = deferredSaves();

      // Light, then Dark, then System, faster than the API answers.
      service.set('light');
      const first = service.saveToAccount('light', save);
      service.set('dark');
      service.saveToAccount('dark', save);
      service.set('system');
      const last = service.saveToAccount('system', save);

      expect(sent).toEqual(['light']);
      await settle(0);
      expect(sent).toEqual(['light', 'system']);
      await settle(1);
      await expect(first).resolves.toBeUndefined();
      await expect(last).resolves.toBeUndefined();
      expect(sent).toEqual(['light', 'system']);
      expect(service.getSnapshot()).toBe('system');
    });

    it('ignores account themes that arrive while a save is pending', async () => {
      stubSystem(true);
      const service = new ThemeService();
      const login = fakeAccounts('dark');
      service.followAccount(login.accounts);
      const { save, settle } = deferredSaves();

      service.set('light');
      const saving = service.saveToAccount('light', save);
      // A refresh elsewhere still carries the old theme mid-save.
      login.refreshWith('dark');
      expect(service.getSnapshot()).toBe('light');
      expect(theme()).toBe('light');

      await settle(0);
      await saving;
      // Our own value coming back changes nothing.
      login.refreshWith('light');
      expect(service.getSnapshot()).toBe('light');
      // A real change from another browser later is still applied.
      login.refreshWith('dark');
      expect(service.getSnapshot()).toBe('dark');
    });

    it('reports a failed last save, but not a failure a later save fixed', async () => {
      stubSystem(true);
      const service = new ThemeService();
      const { save, settle } = deferredSaves();

      const first = service.saveToAccount('light', save);
      service.saveToAccount('dark', save);
      await settle(0, new Error('offline'));
      await settle(1);
      await expect(first).resolves.toBeUndefined();

      const failing = service
        .saveToAccount('system', save)
        .catch((error: unknown) => error);
      await settle(2, new Error('offline'));
      expect(await failing).toEqual(new Error('offline'));
    });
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
