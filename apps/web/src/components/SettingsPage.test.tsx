import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ACCOUNT_KEY, AccountService } from '../api/accounts';
import { ApiClient } from '../api/client';
import { App } from '../App';
import { AppContext } from '../state/AppContext';
import { JobStore } from '../state/jobStore';
import { THEME_KEY, ThemeService } from '../state/theme';

function json(status: number, body?: unknown) {
  return body === undefined
    ? new Response(null, { status })
    : new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
}

const USER = {
  sub: 'sub-1',
  username: 'sub-1',
  email: 'ada@example.com',
  name: 'Ada',
};

const SESSION = {
  idToken: 'h.p.s',
  accessToken: 'a.c.c',
  refreshToken: 'refresh-1',
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  user: USER,
};

type Call = {
  url: string;
  method: string;
  auth: string | null;
  access: string | null;
  body: unknown;
};

function setup(
  routes: (url: string, method: string, body: unknown) => Response | undefined,
  stored: unknown = SESSION
) {
  if (stored) window.localStorage.setItem(ACCOUNT_KEY, JSON.stringify(stored));
  window.location.hash = '#/settings';
  const calls: Call[] = [];
  const fetch = vi.fn(
    async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      const method = init.method ?? 'GET';
      const headers = new Headers(init.headers);
      const body: unknown = init.body
        ? JSON.parse(String(init.body))
        : undefined;
      calls.push({
        url,
        method,
        auth: headers.get('Authorization'),
        access: headers.get('X-Account-Access-Token'),
        body,
      });
      return routes(url, method, body) ?? json(404, { message: 'not found' });
    }
  );
  const accounts = new AccountService({ fetch });
  const theme = new ThemeService();
  theme.followAccount(accounts);
  render(
    <AppContext.Provider
      value={{
        api: new ApiClient({ fetch }),
        jobs: new JobStore(),
        accounts,
        theme,
      }}
    >
      <App />
    </AppContext.Provider>
  );
  return { calls, accounts, theme };
}

const refreshed = (user: Partial<typeof USER> & { theme?: string }) =>
  json(200, {
    idToken: 'h.p.s2',
    accessToken: 'a.c.c2',
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    user: { ...USER, ...user },
  });

describe('SettingsPage (#116)', () => {
  it('lets an anonymous visitor switch the theme, saved in this browser only', async () => {
    const user = userEvent.setup();
    const { calls } = setup(() => undefined, null);

    expect(screen.getByRole('heading', { name: 'Settings' })).toBeTruthy();
    expect(
      screen.queryByRole('heading', { name: 'Delete account' })
    ).toBeNull();

    await user.click(screen.getByRole('radio', { name: 'Light' }));

    expect(document.documentElement.dataset['theme']).toBe('light');
    expect(window.localStorage.getItem(THEME_KEY)).toBe('light');
    expect(calls).toEqual([]);
  });

  it('saves a signed-in user’s theme to the account too', async () => {
    const user = userEvent.setup();
    const { calls } = setup((url, method) => {
      if (url === '/api/account/profile' && method === 'PATCH')
        return json(204);
      if (url === '/api/auth/refresh') return refreshed({ theme: 'dark' });
      return undefined;
    });

    await user.click(screen.getByRole('radio', { name: 'Dark' }));

    expect(document.documentElement.dataset['theme']).toBe('dark');
    await waitFor(() =>
      expect(calls.some((call) => call.url === '/api/auth/refresh')).toBe(true)
    );
    const patch = calls.find((call) => call.url === '/api/account/profile');
    expect(patch).toMatchObject({
      method: 'PATCH',
      auth: 'Bearer h.p.s',
      access: 'a.c.c',
      body: { theme: 'dark' },
    });
  });

  it('changes the display name and shows it in the header', async () => {
    const user = userEvent.setup();
    const { calls } = setup((url) => {
      if (url === '/api/account/profile') return json(204);
      if (url === '/api/auth/refresh') return refreshed({ name: 'Countess' });
      return undefined;
    });

    const field = screen.getByRole('textbox', { name: 'Display name' });
    await user.clear(field);
    await user.type(field, 'Countess');
    await user.click(screen.getByRole('button', { name: 'Save name' }));

    expect(await screen.findByText('Display name saved.')).toBeTruthy();
    expect(
      screen.getByRole('link', { name: 'Countess, Settings' })
    ).toBeTruthy();
    expect(
      calls.find((call) => call.url === '/api/account/profile')?.body
    ).toEqual({ name: 'Countess' });
  });

  it('changes the email only once the code is confirmed', async () => {
    const user = userEvent.setup();
    const { calls, accounts } = setup((url) => {
      if (url === '/api/account/email')
        return json(200, { destination: 'n***@e***' });
      if (url === '/api/account/email/verify') return json(204);
      if (url === '/api/auth/refresh')
        return refreshed({ email: 'new@example.com' });
      return undefined;
    });

    await user.type(screen.getByLabelText('New email'), 'new@example.com');
    await user.type(screen.getByLabelText('Current password'), 'Passw0rd!');
    await user.click(screen.getByRole('button', { name: 'Send code' }));

    expect(
      await screen.findByText(/keep logging in with ada@example.com/)
    ).toBeTruthy();
    expect(accounts.getSnapshot()?.user.email).toBe('ada@example.com');
    expect(
      calls.find((call) => call.url === '/api/account/email')?.body
    ).toEqual({ email: 'new@example.com', currentPassword: 'Passw0rd!' });

    await user.type(
      screen.getByLabelText('Code sent to new@example.com'),
      '123456'
    );
    await user.click(screen.getByRole('button', { name: 'Confirm new email' }));

    expect(
      await screen.findByText(/Log in with new@example.com from now on/)
    ).toBeTruthy();
    expect(accounts.getSnapshot()?.user.email).toBe('new@example.com');
    expect(
      calls.find((call) => call.url === '/api/account/email/verify')
    ).toMatchObject({
      access: 'a.c.c',
      body: { code: '123456' },
    });
  });

  it('shows the API’s reason when the code is wrong', async () => {
    const user = userEvent.setup();
    setup((url) => {
      if (url === '/api/account/email') return json(200, {});
      if (url === '/api/account/email/verify') {
        return json(400, {
          message: 'That code is not right. Check the email and try again.',
        });
      }
      return undefined;
    });

    await user.type(screen.getByLabelText('New email'), 'new@example.com');
    await user.type(screen.getByLabelText('Current password'), 'Passw0rd!');
    await user.click(screen.getByRole('button', { name: 'Send code' }));
    await user.type(
      await screen.findByLabelText('Code sent to new@example.com'),
      '000000'
    );
    await user.click(screen.getByRole('button', { name: 'Confirm new email' }));

    expect((await screen.findByRole('alert')).textContent).toContain(
      'That code is not right'
    );
  });

  it('asks for the password again when a wrong one is refused, and clears it', async () => {
    const user = userEvent.setup();
    const { calls } = setup((url) => {
      if (url === '/api/account/email') {
        return json(403, {
          message: 'That password is not right.',
          code: 'IncorrectPassword',
        });
      }
      return undefined;
    });

    await user.type(screen.getByLabelText('New email'), 'new@example.com');
    await user.type(screen.getByLabelText('Current password'), 'wrong');
    await user.click(screen.getByRole('button', { name: 'Send code' }));

    expect((await screen.findByRole('alert')).textContent).toContain(
      'That password is not right.'
    );
    expect(
      (screen.getByLabelText('Current password') as HTMLInputElement).value
    ).toBe('');
    // A 403 is not a refused login: no refresh, no retry.
    expect(calls.map((call) => call.url)).toEqual(['/api/account/email']);
  });

  it('keeps the code step across a reload and can resend the code', async () => {
    const user = userEvent.setup();
    const routes = (url: string) =>
      url === '/api/account/email'
        ? json(200, { destination: 'n***@e***' })
        : undefined;
    const first = setup(routes);

    await user.type(screen.getByLabelText('New email'), 'new@example.com');
    await user.type(screen.getByLabelText('Current password'), 'Passw0rd!');
    await user.click(screen.getByRole('button', { name: 'Send code' }));
    await screen.findByLabelText('Code sent to new@example.com');

    // A reload: a fresh page in the same tab.
    cleanup();
    first.accounts.dispose();
    const { calls } = setup(routes);

    expect(screen.getByLabelText('Code sent to new@example.com')).toBeTruthy();
    await user.type(
      screen.getByLabelText('Current password, to send a new code'),
      'Passw0rd!'
    );
    await user.click(screen.getByRole('button', { name: 'Resend code' }));

    expect(
      await screen.findByText('We sent a new code to n***@e***.')
    ).toBeTruthy();
    expect(
      calls.find((call) => call.url === '/api/account/email')?.body
    ).toEqual({ email: 'new@example.com', currentPassword: 'Passw0rd!' });
    expect(
      (
        screen.getByLabelText(
          'Current password, to send a new code'
        ) as HTMLInputElement
      ).value
    ).toBe('');
  });

  it('deletes the account with the current password, then logs out and forgets the tab’s clones', async () => {
    const user = userEvent.setup();
    window.sessionStorage.setItem(
      'echoforge.jobs',
      JSON.stringify([
        {
          jobId: 'a'.repeat(32),
          title: 'Hello',
          voice: 'me.wav',
          script: 'Hello',
          language: 'en',
          createdAt: new Date().toISOString(),
        },
      ])
    );
    const { calls, accounts } = setup((url, method) => {
      if (url === '/api/account' && method === 'DELETE') return json(204);
      return undefined;
    });

    const button = screen.getByRole('button', {
      name: 'Delete my account permanently',
    });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    await user.type(
      screen.getByLabelText('Current password, to confirm'),
      'Passw0rd!'
    );
    await user.click(button);

    await waitFor(() => expect(window.location.hash).toBe('#/log-in'));
    expect(accounts.getSnapshot()).toBeUndefined();
    expect(window.localStorage.getItem(ACCOUNT_KEY)).toBeNull();
    expect(
      JSON.parse(window.sessionStorage.getItem('echoforge.jobs') ?? '[]')
    ).toEqual([]);
    expect(await screen.findByText('Your account was deleted.')).toBeTruthy();
    expect(calls.find((call) => call.url === '/api/account')).toMatchObject({
      method: 'DELETE',
      auth: 'Bearer h.p.s',
      access: 'a.c.c',
      body: { currentPassword: 'Passw0rd!' },
    });
  });

  it('keeps the user logged in when deletion is refused', async () => {
    const user = userEvent.setup();
    const { accounts } = setup((url) => {
      if (url === '/api/account') {
        return json(409, {
          message:
            'A clone is still running. Delete your account once it has finished.',
        });
      }
      return undefined;
    });

    await user.type(
      screen.getByLabelText('Current password, to confirm'),
      'Passw0rd!'
    );
    await user.click(
      screen.getByRole('button', { name: 'Delete my account permanently' })
    );

    expect((await screen.findByRole('alert')).textContent).toContain(
      'A clone is still running'
    );
    // The password is not kept after use.
    expect(
      (
        screen.getByLabelText(
          'Current password, to confirm'
        ) as HTMLInputElement
      ).value
    ).toBe('');
    expect(accounts.getSnapshot()?.user.sub).toBe('sub-1');
    expect(window.location.hash).toBe('#/settings');
  });

  it('gets an access token first for a login kept from before settings existed', async () => {
    const user = userEvent.setup();
    const { calls } = setup(
      (url) => {
        if (url === '/api/auth/refresh') return refreshed({});
        if (url === '/api/account/profile') return json(204);
        return undefined;
      },
      { ...SESSION, accessToken: undefined }
    );

    await user.click(screen.getByRole('button', { name: 'Save name' }));

    await waitFor(() =>
      expect(
        calls.find((call) => call.url === '/api/account/profile')?.access
      ).toBe('a.c.c2')
    );
  });
});

describe('SettingsPage: long-clone emails (#120)', () => {
  const label = 'Email me when long clones finish';

  it('is on by default and turns the emails off and on again', async () => {
    const user = userEvent.setup();
    let saved: boolean | undefined;
    const { calls, accounts } = setup((url, method, body) => {
      if (url === '/api/account/profile' && method === 'PATCH') {
        saved = (body as { notifyLongClones?: boolean }).notifyLongClones;
        return json(204);
      }
      if (url === '/api/auth/refresh')
        return refreshed({ notifyLongClones: saved } as Partial<typeof USER>);
      return undefined;
    });

    const toggle = screen.getByRole('checkbox', { name: label }) as HTMLInputElement;
    expect(toggle.checked).toBe(true);

    await user.click(toggle);
    expect(
      await screen.findByText('We won’t email you about finished clones.')
    ).toBeTruthy();
    expect(toggle.checked).toBe(false);
    expect(
      calls.find((call) => call.url === '/api/account/profile')
    ).toMatchObject({
      method: 'PATCH',
      auth: 'Bearer h.p.s',
      access: 'a.c.c',
      body: { notifyLongClones: false },
    });
    expect(accounts.getSnapshot()?.user.notifyLongClones).toBe(false);

    await user.click(toggle);
    expect(
      await screen.findByText('We’ll email you when a long clone finishes.')
    ).toBeTruthy();
    expect(
      calls
        .filter((call) => call.url === '/api/account/profile')
        .map((call) => call.body)
    ).toEqual([{ notifyLongClones: false }, { notifyLongClones: true }]);
  });

  it('shows the saved choice for a user who turned it off', () => {
    setup(() => undefined, {
      ...SESSION,
      user: { ...USER, notifyLongClones: false },
    });
    expect(
      (screen.getByRole('checkbox', { name: label }) as HTMLInputElement).checked
    ).toBe(false);
  });

  it('puts the box back and says why when saving fails', async () => {
    const user = userEvent.setup();
    setup((url) => {
      if (url === '/api/account/profile')
        return json(502, { message: 'The account service had a problem.' });
      return undefined;
    });

    const toggle = screen.getByRole('checkbox', { name: label }) as HTMLInputElement;
    await user.click(toggle);

    expect(await screen.findByText(/Your choice was not saved/)).toBeTruthy();
    expect(toggle.checked).toBe(true);
  });

  it('is not shown to a logged-out visitor', () => {
    setup(() => undefined, null);
    expect(screen.queryByRole('checkbox', { name: label })).toBeNull();
  });
});
