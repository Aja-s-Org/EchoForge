import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  AccountController,
  ACCOUNT_TURNSTILE_ACTIONS,
} from './account.controller';
import { AccountsService } from '../accounts/accounts.service';
import { TurnstileService } from '../auth/turnstile.service';
import { AuthenticatedRequest } from '../middleware/auth.middleware';

const req = { headers: {}, ip: '203.0.113.7' };

function accountsStub(enabled = true) {
  return {
    enabled,
    signUp: vi.fn().mockResolvedValue({ destination: 'a***@e***' }),
    confirmSignUp: vi.fn().mockResolvedValue(undefined),
    resendCode: vi.fn().mockResolvedValue({}),
    logIn: vi.fn().mockResolvedValue({ idToken: 'id' }),
    refresh: vi.fn().mockResolvedValue({ idToken: 'id2' }),
    forgotPassword: vi.fn().mockResolvedValue({}),
    resetPassword: vi.fn().mockResolvedValue(undefined),
    logOut: vi.fn().mockResolvedValue(undefined),
  };
}

function siteverify(result: Record<string, unknown>) {
  return vi
    .fn()
    .mockResolvedValue({ ok: true, status: 200, json: async () => result });
}

describe('AccountController', () => {
  let accounts: ReturnType<typeof accountsStub>;
  let controller: AccountController;

  beforeEach(() => {
    vi.stubEnv('TURNSTILE_SECRET_KEY', 'turnstile-secret');
    vi.stubEnv('WEB_SESSION_REQUIRE_TURNSTILE', 'true');
    vi.stubEnv('TRUST_PROXY_HOPS', '0');
    accounts = accountsStub();
    controller = new AccountController(
      accounts as unknown as AccountsService,
      new TurnstileService()
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const turnstileRoutes = [
    {
      name: 'sign up',
      action: ACCOUNT_TURNSTILE_ACTIONS.signUp,
      call: (c: AccountController, token?: string) =>
        c.signUp(
          {
            email: 'ada@example.com',
            password: 'Passw0rd!',
            turnstileToken: token,
          },
          req
        ),
      service: 'signUp' as const,
    },
    {
      name: 'log in',
      action: ACCOUNT_TURNSTILE_ACTIONS.logIn,
      call: (c: AccountController, token?: string) =>
        c.logIn(
          {
            email: 'ada@example.com',
            password: 'Passw0rd!',
            turnstileToken: token,
          },
          req
        ),
      service: 'logIn' as const,
    },
    {
      name: 'forgot password',
      action: ACCOUNT_TURNSTILE_ACTIONS.forgotPassword,
      call: (c: AccountController, token?: string) =>
        c.forgotPassword(
          { email: 'ada@example.com', turnstileToken: token },
          req
        ),
      service: 'forgotPassword' as const,
    },
    {
      name: 'resend code',
      action: ACCOUNT_TURNSTILE_ACTIONS.resendCode,
      call: (c: AccountController, token?: string) =>
        c.resendCode({ email: 'ada@example.com', turnstileToken: token }, req),
      service: 'resendCode' as const,
    },
  ];

  describe.each(turnstileRoutes)('$name', ({ action, call, service }) => {
    it('calls Cognito only after Turnstile passes for this action', async () => {
      const fetchMock = siteverify({ success: true, action });
      vi.stubGlobal('fetch', fetchMock);

      await call(controller, 'turnstile-token');

      expect(accounts[service]).toHaveBeenCalledTimes(1);
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(String(init.body)).toContain('response=turnstile-token');
      expect(String(init.body)).toContain('remoteip=203.0.113.7');
    });

    it('refuses a request without a Turnstile token', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      await expect(call(controller)).rejects.toBeInstanceOf(ForbiddenException);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(accounts[service]).not.toHaveBeenCalled();
    });

    it('refuses a token Cloudflare rejects', async () => {
      vi.stubGlobal('fetch', siteverify({ success: false }));
      await expect(call(controller, 'bad')).rejects.toBeInstanceOf(
        ForbiddenException
      );
      expect(accounts[service]).not.toHaveBeenCalled();
    });

    it('refuses a token minted for another widget', async () => {
      vi.stubGlobal(
        'fetch',
        siteverify({ success: true, action: 'web-session' })
      );
      await expect(call(controller, 'reused')).rejects.toBeInstanceOf(
        ForbiddenException
      );
      expect(accounts[service]).not.toHaveBeenCalled();
    });

    it('answers 503 instead of skipping the check when the secret is missing', async () => {
      vi.stubEnv('TURNSTILE_SECRET_KEY', '');
      await expect(call(controller, 'token')).rejects.toBeInstanceOf(
        ServiceUnavailableException
      );
      expect(accounts[service]).not.toHaveBeenCalled();
    });

    it('answers 503 before using the token when accounts are not configured', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const disabled = new AccountController(
        accountsStub(false) as unknown as AccountsService,
        new TurnstileService()
      );
      await expect(call(disabled, 'token')).rejects.toBeInstanceOf(
        ServiceUnavailableException
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it('skips Turnstile in local development when no secret is set and none is required', async () => {
    vi.stubEnv('TURNSTILE_SECRET_KEY', '');
    vi.stubEnv('WEB_SESSION_REQUIRE_TURNSTILE', '');
    await controller.logIn({ email: 'ada@example.com', password: 'x' }, req);
    expect(accounts.logIn).toHaveBeenCalledWith('ada@example.com', 'x');
  });

  it('passes confirm, refresh, reset and log-out straight to Cognito', async () => {
    await controller.confirm({ email: 'ada@example.com', code: '123456' });
    await controller.refresh({ refreshToken: 'r', username: 'sub-1' });
    await controller.resetPassword({
      email: 'ada@example.com',
      code: '123456',
      password: 'N3w!',
    });
    await controller.logOut({ refreshToken: 'r' });
    expect(accounts.confirmSignUp).toHaveBeenCalledWith(
      'ada@example.com',
      '123456'
    );
    expect(accounts.refresh).toHaveBeenCalledWith('r', 'sub-1');
    expect(accounts.resetPassword).toHaveBeenCalledWith(
      'ada@example.com',
      '123456',
      'N3w!'
    );
    expect(accounts.logOut).toHaveBeenCalledWith('r');
  });

  it('returns the logged-in user from the verified token', () => {
    const request = {
      user: {
        id: 'account_sub-1',
        account: {
          sub: 'sub-1',
          username: 'sub-1',
          email: 'ada@example.com',
          name: 'Ada',
          groups: [],
        },
      },
    } as unknown as AuthenticatedRequest;
    expect(controller.me(request)).toEqual({
      sub: 'sub-1',
      email: 'ada@example.com',
      name: 'Ada',
    });
  });
});
