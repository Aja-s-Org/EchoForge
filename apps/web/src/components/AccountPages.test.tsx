import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ACCOUNT_KEY, AccountService } from '../api/accounts';
import { ApiClient } from '../api/client';
import type { TurnstileFactory } from '../api/turnstile';
import { App } from '../App';
import { AppContext } from '../state/AppContext';
import { JobStore } from '../state/jobStore';

type Handler = (body: Record<string, unknown>) => Response;

function json(status: number, body?: unknown) {
  return body === undefined
    ? new Response(null, { status })
    : new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
}

const SESSION = {
  idToken: 'h.p.s',
  refreshToken: 'refresh-1',
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  user: {
    sub: 'sub-1',
    username: 'sub-1',
    email: 'ada@example.com',
    name: 'Ada',
  },
};

function setup(
  page: string,
  routes: Record<string, Handler>,
  stored?: unknown
) {
  if (stored) window.localStorage.setItem(ACCOUNT_KEY, JSON.stringify(stored));
  window.location.hash = page;
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const fetch = vi.fn(
    async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const path = String(input);
      const body = init.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : {};
      calls.push({ path, body });
      const handler = routes[path];
      return handler ? handler(body) : json(404, { message: 'not found' });
    }
  );
  // Each form gets its own widget; the fake token names the action it was for.
  const turnstile: TurnstileFactory = (action) => async () =>
    `token-for-${action}`;
  const services = {
    api: new ApiClient({ fetch }),
    jobs: new JobStore(),
    accounts: new AccountService({ fetch }),
    turnstile,
  };
  render(
    <AppContext.Provider value={services}>
      <App />
    </AppContext.Provider>
  );
  return { calls, services, user: userEvent.setup() };
}

describe('account pages', () => {
  it('offers log in and sign up while logged out', () => {
    setup('#/', {});
    expect(
      screen.getByRole('link', { name: 'Log in' }).getAttribute('href')
    ).toBe('#/log-in');
    expect(
      screen.getByRole('link', { name: 'Sign up' }).getAttribute('href')
    ).toBe('#/sign-up');
  });

  it('signs up with a Turnstile token and moves on to the confirm page', async () => {
    const { calls, user } = setup('#/sign-up', {
      '/api/auth/sign-up': () => json(200, { destination: 'a***@e***' }),
    });

    await user.type(await screen.findByLabelText('Email'), 'ada@example.com');
    await user.type(screen.getByLabelText('Display name (optional)'), 'Ada');
    await user.type(screen.getByLabelText('Password'), 'Passw0rd1');
    await user.click(screen.getByRole('button', { name: 'Create account' }));

    expect(
      await screen.findByRole('heading', { name: 'Confirm your email' })
    ).toBeTruthy();
    expect(calls[0]).toEqual({
      path: '/api/auth/sign-up',
      body: {
        email: 'ada@example.com',
        password: 'Passw0rd1',
        displayName: 'Ada',
        turnstileToken: 'token-for-sign-up',
      },
    });
    expect(screen.getByRole('status').textContent).toContain('a***@e***');
    expect((screen.getByLabelText('Email') as HTMLInputElement).value).toBe(
      'ada@example.com'
    );
  });

  it('shows why the API refused a sign-up', async () => {
    const { user } = setup('#/sign-up', {
      '/api/auth/sign-up': () =>
        json(409, {
          message: 'An account with this email already exists. Log in instead.',
        }),
    });
    await user.type(await screen.findByLabelText('Email'), 'ada@example.com');
    await user.type(screen.getByLabelText('Password'), 'Passw0rd1');
    await user.click(screen.getByRole('button', { name: 'Create account' }));

    expect((await screen.findByRole('alert')).textContent).toContain(
      'already exists'
    );
  });

  it('explains a failed bot check', async () => {
    const { user } = setup('#/log-in', {
      '/api/auth/log-in': () =>
        json(403, { message: 'Turnstile verification failed' }),
    });
    await user.type(await screen.findByLabelText('Email'), 'ada@example.com');
    await user.type(screen.getByLabelText('Password'), 'x');
    await user.click(screen.getByRole('button', { name: 'Log in' }));

    expect((await screen.findByRole('alert')).textContent).toMatch(
      /bot check failed/
    );
  });

  it('confirms the code, resends it on request, then asks the user to log in', async () => {
    window.sessionStorage.setItem('echoforge.pendingEmail', 'ada@example.com');
    const { calls, user } = setup('#/confirm', {
      '/api/auth/resend-code': () => json(200, { destination: 'a***@e***' }),
      '/api/auth/confirm': () => json(204),
    });

    await user.click(
      await screen.findByRole('button', { name: 'Send a new code' })
    );
    expect((await screen.findByRole('status')).textContent).toContain(
      'new code'
    );

    await user.type(screen.getByLabelText('Code'), '12a3456');
    await user.click(screen.getByRole('button', { name: 'Confirm email' }));

    expect(await screen.findByRole('heading', { name: 'Log in' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('Email confirmed');
    expect((screen.getByLabelText('Email') as HTMLInputElement).value).toBe(
      'ada@example.com'
    );
    expect(calls).toEqual([
      {
        path: '/api/auth/resend-code',
        body: {
          email: 'ada@example.com',
          turnstileToken: 'token-for-resend-code',
        },
      },
      {
        path: '/api/auth/confirm',
        body: { email: 'ada@example.com', code: '123456' },
      },
    ]);
  });

  it('logs in, shows who is logged in and keeps the login across reloads', async () => {
    const { calls, user } = setup('#/log-in', {
      '/api/auth/log-in': () => json(200, SESSION),
    });

    await user.type(await screen.findByLabelText('Email'), 'ada@example.com');
    await user.type(screen.getByLabelText('Password'), 'Passw0rd1');
    await user.click(screen.getByRole('button', { name: 'Log in' }));

    const menuButton = await screen.findByRole('button', { name: 'Ada' });
    expect(menuButton.getAttribute('aria-haspopup')).toBe('menu');
    await waitFor(() => expect(window.location.hash).toBe('#/'));
    expect(calls[0]?.body).toEqual({
      email: 'ada@example.com',
      password: 'Passw0rd1',
      turnstileToken: 'token-for-log-in',
    });
    expect(
      JSON.parse(window.localStorage.getItem(ACCOUNT_KEY) ?? '{}')
    ).toMatchObject({
      refreshToken: 'refresh-1',
      user: { email: 'ada@example.com' },
    });
  });

  it('sends an unconfirmed user to the confirm page', async () => {
    const { user } = setup('#/log-in', {
      '/api/auth/log-in': () =>
        json(403, {
          message: 'Confirm your email address first. We can send a new code.',
          code: 'UserNotConfirmed',
        }),
    });
    await user.type(await screen.findByLabelText('Email'), 'ada@example.com');
    await user.type(screen.getByLabelText('Password'), 'Passw0rd1');
    await user.click(screen.getByRole('button', { name: 'Log in' }));

    expect(
      await screen.findByRole('heading', { name: 'Confirm your email' })
    ).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain(
      'Confirm your email address first'
    );
  });

  it('shows a wrong password without leaving the page', async () => {
    const { user } = setup('#/log-in', {
      '/api/auth/log-in': () =>
        json(401, { message: 'Incorrect email or password.' }),
    });
    await user.type(await screen.findByLabelText('Email'), 'ada@example.com');
    await user.type(screen.getByLabelText('Password'), 'nope');
    await user.click(screen.getByRole('button', { name: 'Log in' }));

    expect((await screen.findByRole('alert')).textContent).toContain(
      'Incorrect email or password'
    );
    expect(screen.getByRole('heading', { name: 'Log in' })).toBeTruthy();
  });

  it('resets a forgotten password with an emailed code', async () => {
    const { calls, user } = setup('#/forgot-password', {
      '/api/auth/forgot-password': () =>
        json(200, { destination: 'a***@e***' }),
      '/api/auth/reset-password': () => json(204),
    });

    await user.type(await screen.findByLabelText('Email'), 'ada@example.com');
    await user.click(screen.getByRole('button', { name: 'Send code' }));
    await user.type(await screen.findByLabelText('Code'), '654321');
    await user.type(screen.getByLabelText('New password'), 'N3wPassword');
    await user.click(screen.getByRole('button', { name: 'Change password' }));

    expect(await screen.findByRole('heading', { name: 'Log in' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain(
      'Password changed'
    );
    expect(calls).toEqual([
      {
        path: '/api/auth/forgot-password',
        body: {
          email: 'ada@example.com',
          turnstileToken: 'token-for-forgot-password',
        },
      },
      {
        path: '/api/auth/reset-password',
        body: {
          email: 'ada@example.com',
          code: '654321',
          password: 'N3wPassword',
        },
      },
    ]);
  });

  it('logs out: revokes the refresh token and forgets the login', async () => {
    const { calls, user } = setup(
      '#/',
      { '/api/auth/log-out': () => json(204) },
      SESSION
    );

    await user.click(screen.getByRole('button', { name: 'Ada' }));
    await user.click(screen.getByRole('menuitem', { name: 'Log out' }));

    expect(await screen.findByRole('link', { name: 'Log in' })).toBeTruthy();
    expect(window.localStorage.getItem(ACCOUNT_KEY)).toBeNull();
    expect(calls).toEqual([
      { path: '/api/auth/log-out', body: { refreshToken: 'refresh-1' } },
    ]);
  });

  it('does not show the log-in form to someone already logged in', async () => {
    setup('#/log-in', {}, SESSION);
    expect(
      await screen.findByRole('heading', { name: "You're logged in" })
    ).toBeTruthy();
  });

  it('keeps anonymous cloning on the per-tab web session while logged in', async () => {
    const { calls, services } = setup(
      '#/',
      {
        '/api/web/session': () =>
          json(200, {
            token: 'w.e.b',
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          }),
      },
      SESSION
    );

    await act(async () => {
      await services.api.token();
    });
    expect(calls.map((call) => call.path)).toEqual(['/api/web/session']);
  });
});
