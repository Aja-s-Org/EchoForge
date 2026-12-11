import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ForbiddenException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHmac } from 'crypto';
import { WebSessionService } from './web-session.service.js';
import { RateLimitException } from './rate-limit.exception.js';
import { DatabaseService } from '../services/database.service.js';
import { InMemoryJobStore } from '../jobs/in-memory-job-store.js';

const SIGNING_KEY = 'w'.repeat(64);

describe('WebSessionService', () => {
  let service: WebSessionService;
  let store: InMemoryJobStore;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    vi.stubEnv('WEB_SESSION_SIGNING_KEY', SIGNING_KEY);
    vi.stubEnv('TURNSTILE_SECRET_KEY', '');
    vi.stubEnv('WEB_SESSION_REQUIRE_TURNSTILE', '');
    store = new InMemoryJobStore();
    service = new WebSessionService(new DatabaseService(store));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('issues a signed HS256 JWT with a random session ID and 12h expiry', async () => {
    const session = await service.createSession(undefined, '10.0.0.1');
    const parts = session.token.split('.');
    const [encodedHeader = '', encodedPayload = ''] = parts;

    expect(parts).toHaveLength(3);
    expect(JSON.parse(Buffer.from(encodedHeader, 'base64url').toString())).toMatchObject({
      alg: 'HS256',
      typ: 'JWT',
    });
    const claims = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString());
    expect(claims.sid).toMatch(/^[a-f0-9]{32}$/);
    expect(claims.iat).toBe(Math.floor(Date.now() / 1000));
    expect(claims.exp).toBe(claims.iat + 12 * 60 * 60);
    expect(session.expiresAt).toBe(new Date((claims.exp as number) * 1000).toISOString());
    expect(service.verifyToken(session.token)).toMatchObject({ sid: claims.sid });
  });

  it('uses distinct session IDs for each tab', async () => {
    const first = await service.createSession(undefined, '10.0.0.1');
    const second = await service.createSession(undefined, '10.0.0.1');
    expect(service.verifyToken(first.token)?.sid).not.toBe(
      service.verifyToken(second.token)?.sid,
    );
  });

  it('verifies Turnstile before issuing a token when a secret is configured', async () => {
    vi.stubEnv('TURNSTILE_SECRET_KEY', 'turnstile-secret');
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: true }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const session = await service.createSession('turnstile-token', '10.0.0.2');

    expect(session.token.split('.')).toHaveLength(3);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('challenges.cloudflare.com/turnstile/v0/siteverify');
    expect(String(init.body)).toContain('response=turnstile-token');
    expect(String(init.body)).toContain('remoteip=10.0.0.2');
  });

  it('rejects a failed Turnstile verification with 403', async () => {
    vi.stubEnv('TURNSTILE_SECRET_KEY', 'turnstile-secret');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ success: false }),
      }),
    );

    await expect(service.createSession('bad', '10.0.0.3')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('rejects a missing Turnstile token when verification is enabled', async () => {
    vi.stubEnv('TURNSTILE_SECRET_KEY', 'turnstile-secret');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(service.createSession(undefined, '10.0.0.3')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('disables /web/* with 503 when there is no signing key', async () => {
    vi.stubEnv('WEB_SESSION_SIGNING_KEY', 'too-short');
    service = new WebSessionService(new DatabaseService(new InMemoryJobStore()));

    await expect(service.createSession(undefined, '10.0.0.1')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    await expect(service.refreshSession('a.b.c')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(service.verifyToken('a.b.c')).toBeNull();
  });

  it('refreshes an expired token within the grace period with the same sid', async () => {
    vi.stubEnv('WEB_SESSION_TTL_SECONDS', '60');
    const session = await service.createSession(undefined, '10.0.0.1');
    const oldSid = service.verifyToken(session.token)?.sid;

    vi.advanceTimersByTime(61 * 1000);
    expect(service.verifyToken(session.token)).toBeNull();

    vi.stubEnv('WEB_SESSION_REFRESH_GRACE_SECONDS', '3600');
    const refreshed = await service.refreshSession(session.token);

    expect(service.verifyToken(refreshed.token)?.sid).toBe(oldSid);
    expect(refreshed.token).not.toBe(session.token);
  });

  it('refuses refresh beyond the grace period and rejects tampered tokens', async () => {
    vi.stubEnv('WEB_SESSION_TTL_SECONDS', '60');
    vi.stubEnv('WEB_SESSION_REFRESH_GRACE_SECONDS', '60');
    const session = await service.createSession(undefined, '10.0.0.1');
    const [header, payload, signature] = session.token.split('.') as [string, string, string];

    vi.advanceTimersByTime(121 * 1000);
    await expect(service.refreshSession(session.token)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );

    // Change the first character: all 6 of its bits are significant, unlike the
    // last one, and the replacement always differs from the original.
    const flipped = signature[0] === 'A' ? 'B' : 'A';
    const tampered = `${header}.${payload}.${flipped}${signature.slice(1)}`;
    expect(service.verifyToken(tampered, 3600)).toBeNull();
  });

  it('allows a zero refresh grace period to disable post-expiry refresh', async () => {
    vi.stubEnv('WEB_SESSION_TTL_SECONDS', '60');
    vi.stubEnv('WEB_SESSION_REFRESH_GRACE_SECONDS', '0');
    const session = await service.createSession(undefined, '10.0.0.1');

    vi.advanceTimersByTime(61 * 1000);
    await expect(service.refreshSession(session.token)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('keeps refreshing up to the maximum session age, then stops', async () => {
    vi.stubEnv('WEB_SESSION_TTL_SECONDS', '3600');
    vi.stubEnv('WEB_SESSION_MAX_AGE_SECONDS', '7200');
    const session = await service.createSession(undefined, '10.0.0.1');
    const sid = service.verifyToken(session.token)?.sid;

    vi.advanceTimersByTime(3000 * 1000);
    const first = await service.refreshSession(session.token);
    expect(service.verifyToken(first.token)?.sid).toBe(sid);

    vi.advanceTimersByTime(3000 * 1000);
    const second = await service.refreshSession(first.token);
    // Capped at creation + 7200 s, not 6000 + 3600 s.
    expect(second.expiresAt).toBe('2026-01-01T02:00:00.000Z');

    vi.advanceTimersByTime(1300 * 1000);
    await expect(service.refreshSession(second.token)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('refuses refresh once the session record is gone', async () => {
    const session = await service.createSession(undefined, '10.0.0.1');
    const sid = service.verifyToken(session.token)?.sid ?? '';
    await store.deleteWebSession(sid);

    await expect(service.refreshSession(session.token)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('refuses to create sessions without Turnstile when it is required', async () => {
    vi.stubEnv('WEB_SESSION_REQUIRE_TURNSTILE', 'true');

    await expect(service.createSession('token', '10.0.0.1')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('is not affected by the account routes\' ACCOUNTS_REQUIRE_TURNSTILE setting', async () => {
    // No secret, web-session flag off: sessions are still issued as before,
    // whether the account setting is at its default (on) or explicitly on.
    vi.stubEnv('ACCOUNTS_REQUIRE_TURNSTILE', '');
    await expect(service.createSession(undefined, '10.0.0.1')).resolves.toMatchObject({
      token: expect.any(String),
    });
    vi.stubEnv('ACCOUNTS_REQUIRE_TURNSTILE', 'true');
    await expect(service.createSession(undefined, '10.0.0.1')).resolves.toMatchObject({
      token: expect.any(String),
    });

    // And turning the account check off doesn't relax a required web check.
    vi.stubEnv('ACCOUNTS_REQUIRE_TURNSTILE', 'false');
    vi.stubEnv('WEB_SESSION_REQUIRE_TURNSTILE', 'true');
    await expect(service.createSession('token', '10.0.0.1')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('rejects a signed token that has no maximum age claim', () => {
    const encode = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString('base64url');
    const header = encode({ alg: 'HS256', typ: 'JWT' });
    const now = Math.floor(Date.now() / 1000);
    const payload = encode({ sid: 'b'.repeat(32), iat: now, exp: now + 60 });
    const signature = createHmac('sha256', SIGNING_KEY)
      .update(`${header}.${payload}`)
      .digest('base64url');

    expect(service.verifyToken(`${header}.${payload}.${signature}`)).toBeNull();
  });

  it('limits sessions created from one IP per hour with Retry-After', async () => {
    vi.stubEnv('WEB_SESSION_MAX_CREATES_PER_IP_PER_HOUR', '2');

    await service.createSession(undefined, '10.0.0.9');
    await service.createSession(undefined, '10.0.0.9');
    const error = await service
      .createSession(undefined, '10.0.0.9')
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(RateLimitException);
    expect((error as RateLimitException).retryAfterSeconds).toBe(3600);
    await expect(service.createSession(undefined, '10.0.1.9')).resolves.toMatchObject({
      token: expect.any(String),
    });
  });
});
