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
import {
  AccountAccessGuard,
  AccountAccessRequest,
} from './account-access.guard.js';
import { CognitoAccessTokenVerifier } from './cognito-access-token-verifier.js';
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
let otherKey: KeyObject;

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function signJwt(claims: Record<string, unknown>, key = privateKey): string {
  const header = b64({ alg: 'RS256', kid: KID, typ: 'JWT' });
  const payload = b64(claims);
  const signature = sign(
    'RSA-SHA256',
    Buffer.from(`${header}.${payload}`),
    key
  ).toString('base64url');
  return `${header}.${payload}.${signature}`;
}

function accessClaims(overrides: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: SUB,
    username: SUB,
    iss: ISSUER,
    client_id: POOL.clientId,
    token_use: 'access',
    scope: 'aws.cognito.signin.user.admin',
    auth_time: now,
    iat: now,
    exp: now + 900,
    ...overrides,
  };
}

function context(headers: Record<string, string>, sub: string | null = SUB) {
  const request = {
    headers,
    user: sub
      ? { id: `account_${sub}`, account: { sub, username: sub, groups: [] } }
      : undefined,
  } as unknown as AccountAccessRequest;
  const ctx = {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
  return { ctx, request };
}

describe('AccountAccessGuard (settings routes, #116)', () => {
  let guard: AccountAccessGuard;

  beforeAll(() => {
    ({ privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 }));
    ({ privateKey: otherKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    }));
  });

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const jwk = {
      ...(createPublicKey(privateKey).export({ format: 'jwk' }) as Record<
        string,
        unknown
      >),
      kid: KID,
      alg: 'RS256',
      use: 'sig',
    };
    guard = new AccountAccessGuard(
      new CognitoAccessTokenVerifier(POOL, { keys: [jwk as never] })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('accepts an access token for the same user as the ID token', async () => {
    const token = signJwt(accessClaims());
    const { ctx, request } = context({ 'x-account-access-token': token });

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(request.accountAccessToken).toBe(token);
  });

  it("refuses another user's access token", async () => {
    const { ctx } = context({
      'x-account-access-token': signJwt(accessClaims({ sub: 'someone-else' })),
    });
    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(
      UnauthorizedException
    );
  });

  // Tokens are built lazily: the keys only exist once beforeAll has run.
  it.each<[string, () => Record<string, string>]>([
    ['missing', () => ({})],
    ['not a JWT', () => ({ 'x-account-access-token': 'sk_not-a-token' })],
    [
      'an ID token',
      () => ({
        'x-account-access-token': signJwt(accessClaims({ token_use: 'id' })),
      }),
    ],
    [
      'expired',
      () => ({
        'x-account-access-token': signJwt(
          accessClaims({ iat: 1_000, auth_time: 1_000, exp: 1_900 })
        ),
      }),
    ],
    [
      'for another client',
      () => ({
        'x-account-access-token': signJwt(
          accessClaims({ client_id: 'some-other-client' })
        ),
      }),
    ],
    [
      'from another issuer (another user pool)',
      () => ({
        'x-account-access-token': signJwt(
          accessClaims({
            iss: `https://cognito-idp.${POOL.region}.amazonaws.com/us-west-2_OtherPool9`,
          })
        ),
      }),
    ],
    [
      'signed with another key',
      () => ({ 'x-account-access-token': signJwt(accessClaims(), otherKey) }),
    ],
  ])('refuses an access token that is %s', async (_label, headers) => {
    const { ctx, request } = context(headers());
    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(
      UnauthorizedException
    );
    expect(request.accountAccessToken).toBeUndefined();
  });

  it('refuses when AccountGuard attached no account', async () => {
    const { ctx } = context(
      { 'x-account-access-token': signJwt(accessClaims()) },
      null
    );
    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(
      UnauthorizedException
    );
  });

  it('refuses everything when Cognito is not configured', async () => {
    const unconfigured = new AccountAccessGuard(
      new CognitoAccessTokenVerifier(undefined)
    );
    const { ctx } = context({
      'x-account-access-token': signJwt(accessClaims()),
    });
    await expect(unconfigured.canActivate(ctx)).rejects.toBeInstanceOf(
      UnauthorizedException
    );
  });
});
