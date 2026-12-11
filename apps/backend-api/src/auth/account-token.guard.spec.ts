import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import {
  ACCOUNT_TOKEN_INVALID_CODE,
  AccountTokenGuard,
} from './account-token.guard.js';
import { AccountClaims, AccountTokenVerifier } from './cognito-token-verifier.js';
import { WebApiKeyGuard } from './web-api-key.guard.js';
import { WebSessionService } from './web-session.service.js';
import { DatabaseService } from '../services/database.service.js';
import { InMemoryJobStore } from '../jobs/in-memory-job-store.js';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';

const VALID = 'header.payload.valid';
const CLAIMS: AccountClaims = {
  sub: 'sub-ada',
  username: 'sub-ada',
  email: 'ada@example.com',
  groups: [],
};

/** Accepts exactly one token; CognitoIdTokenVerifier has its own tests. */
function verifier(): AccountTokenVerifier & { verify: ReturnType<typeof vi.fn> } {
  return {
    enabled: true,
    verify: vi.fn(async (token: string) => (token === VALID ? CLAIMS : null)),
  };
}

function context(headers: Record<string, string>) {
  const request = { headers, user: undefined } as unknown as AuthenticatedRequest;
  const ctx = {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
  return { ctx, request };
}

describe('AccountTokenGuard (X-Account-Token on POST /voice/clone, #118)', () => {
  let sessions: WebSessionService;
  let webGuard: WebApiKeyGuard;
  let webToken: string;

  beforeEach(async () => {
    vi.stubEnv('WEB_SESSION_SIGNING_KEY', 'w'.repeat(64));
    vi.stubEnv('TURNSTILE_SECRET_KEY', '');
    vi.stubEnv('WEB_SESSION_REQUIRE_TURNSTILE', '');
    vi.stubEnv('ECHOFORGE_API_KEYS', 'sk_test-api-key-1234');
    sessions = new WebSessionService(new DatabaseService(new InMemoryJobStore()));
    webGuard = new WebApiKeyGuard(sessions);
    ({ token: webToken } = await sessions.createSession(undefined, '10.0.0.1'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** Both guards in the order the route declares them. */
  async function run(headers: Record<string, string>, accountVerifier = verifier()) {
    const { ctx, request } = context(headers);
    webGuard.canActivate(ctx);
    await new AccountTokenGuard(accountVerifier).canActivate(ctx);
    return request;
  }

  it('attaches the account when a web session sends a valid ID token', async () => {
    const request = await run({
      authorization: `Bearer ${webToken}`,
      'x-account-token': VALID,
    });

    expect(request.user?.webSessionId).toMatch(/^[a-f0-9]{32}$/);
    expect(request.user?.account?.sub).toBe('sub-ada');
    // The web session is still the caller's identity for limits.
    expect(request.user?.roles).toEqual(['web']);
  });

  it('leaves an anonymous web-session clone exactly as before', async () => {
    const accountVerifier = verifier();
    const request = await run({ authorization: `Bearer ${webToken}` }, accountVerifier);

    expect(request.user?.webSessionId).toMatch(/^[a-f0-9]{32}$/);
    expect(request.user?.account).toBeUndefined();
    expect(accountVerifier.verify).not.toHaveBeenCalled();
  });

  it.each([
    ['a forged token', 'header.payload.forged'],
    ['something that is not a JWT', 'not-a-jwt'],
    ['an empty header', ''],
  ])('refuses %s with 401 instead of cloning anonymously', async (_name, token) => {
    const { ctx } = context({
      authorization: `Bearer ${webToken}`,
      'x-account-token': token,
    });
    webGuard.canActivate(ctx);

    const error = await new AccountTokenGuard(verifier())
      .canActivate(ctx)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UnauthorizedException);
    expect((error as UnauthorizedException).getResponse()).toMatchObject({
      code: ACCOUNT_TOKEN_INVALID_CODE,
    });
  });

  it('ignores the header on API-key requests, which never get an owner', async () => {
    const accountVerifier = verifier();
    for (const headers of [
      { 'x-api-key': 'sk_test-api-key-1234', 'x-account-token': VALID },
      { 'x-api-key': 'sk_test-api-key-1234', 'x-account-token': 'garbage' },
    ]) {
      const request = await run(headers, accountVerifier);
      expect(request.user?.roles).toEqual(['service']);
      expect(request.user?.account).toBeUndefined();
    }
    expect(accountVerifier.verify).not.toHaveBeenCalled();
  });
});
