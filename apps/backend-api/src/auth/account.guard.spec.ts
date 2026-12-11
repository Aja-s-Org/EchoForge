import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { createPublicKey, generateKeyPairSync, KeyObject, sign } from 'crypto';
import { AccountGuard } from './account.guard.js';
import { CognitoIdTokenVerifier } from './cognito-token-verifier.js';
import { WebSessionService } from './web-session.service.js';
import { WebApiKeyGuard } from './web-api-key.guard.js';
import { DatabaseService } from '../services/database.service.js';
import { InMemoryJobStore } from '../jobs/in-memory-job-store.js';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { CognitoConfig } from '../config/accounts.config.js';

const POOL: CognitoConfig = {
  region: 'us-west-2',
  userPoolId: 'us-west-2_TestPool1',
  clientId: 'testclient0123456789abcdef',
  clientSecret: 'client-secret',
};
const ISSUER = `https://cognito-idp.${POOL.region}.amazonaws.com/${POOL.userPoolId}`;
const KID = 'test-key-1';
const SUB = '8f1c2d3e-4b5a-6978-8a9b-0c1d2e3f4a5b';

let privateKey: KeyObject;
let otherPrivateKey: KeyObject;
let jwk: Record<string, unknown>;

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function signJwt(
  claims: Record<string, unknown>,
  options: { key?: KeyObject; kid?: string } = {}
): string {
  const header = b64({ alg: 'RS256', kid: options.kid ?? KID, typ: 'JWT' });
  const payload = b64(claims);
  const signature = sign(
    'RSA-SHA256',
    Buffer.from(`${header}.${payload}`),
    options.key ?? privateKey
  ).toString('base64url');
  return `${header}.${payload}.${signature}`;
}

function idTokenClaims(overrides: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: SUB,
    'cognito:username': SUB,
    'cognito:groups': ['beta'],
    email: 'ada@example.com',
    email_verified: true,
    name: 'Ada',
    iss: ISSUER,
    aud: POOL.clientId,
    token_use: 'id',
    auth_time: now,
    iat: now,
    // Default token lifetime: 15 minutes (cognito_id_token_validity_minutes).
    exp: now + 900,
    ...overrides,
  };
}

function context(headers: Record<string, string>) {
  const request = {
    headers,
    user: undefined,
  } as unknown as AuthenticatedRequest;
  const ctx = {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
  return { ctx, request };
}

describe('AccountGuard (Cognito ID tokens)', () => {
  let guard: AccountGuard;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeAll(() => {
    ({ privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 }));
    ({ privateKey: otherPrivateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    }));
  });

  beforeEach(() => {
    // The JWKS is cached up front; any network fetch would mean a key we did
    // not publish, so it fails like an unreachable or foreign JWKS.
    fetchMock = vi.fn().mockRejectedValue(new Error('offline'));
    vi.stubGlobal('fetch', fetchMock);
    // The public half, exported the way Cognito publishes it.
    jwk = {
      ...(createPublicKey(privateKey).export({ format: 'jwk' }) as Record<
        string,
        unknown
      >),
      kid: KID,
      alg: 'RS256',
      use: 'sig',
    };
    guard = new AccountGuard(
      new CognitoIdTokenVerifier(POOL, { keys: [jwk as never] })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('accepts a valid ID token and attaches the account', async () => {
    const { ctx, request } = context({
      authorization: `Bearer ${signJwt(idTokenClaims())}`,
    });

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(request.user).toMatchObject({
      id: `account_${SUB}`,
      email: 'ada@example.com',
      roles: ['account'],
      account: { sub: SUB, username: SUB, name: 'Ada', groups: ['beta'] },
    });
    expect(request.user?.webSessionId).toBeUndefined();
  });

  it('rejects an expired token', async () => {
    // Issued 16 minutes ago with the 15-minute lifetime: a minute past expiry.
    const past = Math.floor(Date.now() / 1000) - 16 * 60;
    const token = signJwt(
      idTokenClaims({ iat: past, auth_time: past, exp: past + 900 })
    );
    await expect(
      guard.canActivate(context({ authorization: `Bearer ${token}` }).ctx)
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a tampered token', async () => {
    const [header, , signature] = signJwt(idTokenClaims()).split('.');
    const forgedPayload = b64(
      idTokenClaims({ sub: 'someone-else', email: 'eve@example.com' })
    );
    const token = `${header}.${forgedPayload}.${signature}`;
    await expect(
      guard.canActivate(context({ authorization: `Bearer ${token}` }).ctx)
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a token signed with a key the pool does not publish', async () => {
    const token = signJwt(idTokenClaims(), {
      key: otherPrivateKey,
      kid: 'unknown-key',
    });
    await expect(
      guard.canActivate(context({ authorization: `Bearer ${token}` }).ctx)
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a token from another user pool', async () => {
    const token = signJwt(
      idTokenClaims({
        iss: `https://cognito-idp.${POOL.region}.amazonaws.com/us-west-2_OtherPool`,
      })
    );
    await expect(
      guard.canActivate(context({ authorization: `Bearer ${token}` }).ctx)
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a token for another app client', async () => {
    const token = signJwt(idTokenClaims({ aud: 'some-other-client' }));
    await expect(
      guard.canActivate(context({ authorization: `Bearer ${token}` }).ctx)
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects an access token in place of an ID token', async () => {
    const claims: Record<string, unknown> = idTokenClaims({
      token_use: 'access',
      client_id: POOL.clientId,
    });
    delete claims['aud'];
    const token = signJwt(claims);
    await expect(
      guard.canActivate(context({ authorization: `Bearer ${token}` }).ctx)
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects an unsigned (alg none) token', async () => {
    const token = `${b64({ alg: 'none', kid: KID })}.${b64(idTokenClaims())}.`;
    await expect(
      guard.canActivate(context({ authorization: `Bearer ${token}` }).ctx)
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects requests without a bearer token', async () => {
    await expect(guard.canActivate(context({}).ctx)).rejects.toBeInstanceOf(
      UnauthorizedException
    );
    await expect(
      guard.canActivate(
        context({ authorization: `Basic ${signJwt(idTokenClaims())}` }).ctx
      )
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('refuses every token when the pool is not configured', async () => {
    const unconfigured = new AccountGuard(
      new CognitoIdTokenVerifier(undefined)
    );
    await expect(
      unconfigured.canActivate(
        context({ authorization: `Bearer ${signJwt(idTokenClaims())}` }).ctx
      )
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  describe('alongside API keys and anonymous web sessions', () => {
    let sessions: WebSessionService;
    let webGuard: WebApiKeyGuard;

    beforeEach(() => {
      vi.stubEnv('WEB_SESSION_SIGNING_KEY', 'w'.repeat(64));
      vi.stubEnv('TURNSTILE_SECRET_KEY', '');
      vi.stubEnv('WEB_SESSION_REQUIRE_TURNSTILE', '');
      vi.stubEnv('ECHOFORGE_API_KEYS', 'sk_test-api-key-1234');
      sessions = new WebSessionService(
        new DatabaseService(new InMemoryJobStore())
      );
      webGuard = new WebApiKeyGuard(sessions);
    });

    it('does not treat an API key or a web-session token as an account', async () => {
      const { token: webToken } = await sessions.createSession(
        undefined,
        '10.0.0.1'
      );
      for (const headers of [
        { authorization: `Bearer ${webToken}` },
        { authorization: 'Bearer sk_test-api-key-1234' },
        { 'x-api-key': 'sk_test-api-key-1234' },
      ]) {
        await expect(
          guard.canActivate(context(headers).ctx)
        ).rejects.toBeInstanceOf(UnauthorizedException);
      }
    });

    it('leaves the browser routes accepting API keys and web sessions as before', async () => {
      const { token: webToken } = await sessions.createSession(
        undefined,
        '10.0.0.1'
      );

      const web = context({ authorization: `Bearer ${webToken}` });
      expect(webGuard.canActivate(web.ctx)).toBe(true);
      expect(web.request.user?.webSessionId).toMatch(/^[a-f0-9]{32}$/);

      const key = context({ 'x-api-key': 'sk_test-api-key-1234' });
      expect(webGuard.canActivate(key.ctx)).toBe(true);
      expect(key.request.user?.roles).toEqual(['service']);
    });

    it('does not let an account token stand in for a web session or API key', () => {
      const token = signJwt(idTokenClaims());
      expect(() =>
        webGuard.canActivate(context({ authorization: `Bearer ${token}` }).ctx)
      ).toThrow(UnauthorizedException);
    });
  });
});
