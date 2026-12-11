import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { WebApiKeyGuard } from './web-api-key.guard.js';
import { WebSessionService } from './web-session.service.js';
import { DatabaseService } from '../services/database.service.js';
import { InMemoryJobStore } from '../jobs/in-memory-job-store.js';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';

function context(headers: Record<string, string>): ExecutionContext {
  const request = { headers, user: undefined } as unknown as AuthenticatedRequest;
  return {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

describe('WebApiKeyGuard', () => {
  let guard: WebApiKeyGuard;
  let sessions: WebSessionService;
  let webToken: string;
  let sid: string;

  beforeEach(async () => {
    vi.stubEnv('WEB_SESSION_SIGNING_KEY', 'w'.repeat(64));
    vi.stubEnv('TURNSTILE_SECRET_KEY', '');
    vi.stubEnv(
      'ECHOFORGE_API_KEYS',
      'sk_test-api-key-1234, ek_external-key-1234,vc_voice-key-1234',
    );
    sessions = new WebSessionService(new DatabaseService(new InMemoryJobStore()));
    guard = new WebApiKeyGuard(sessions);
    const session = await sessions.createSession(undefined, '10.0.0.1');
    webToken = session.token;
    sid = sessions.verifyToken(webToken)?.sid ?? '';
    expect(sid).toMatch(/^[a-f0-9]{32}$/);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('accepts x-api-key and identifies the service as before', () => {
    const ctx = context({ 'x-api-key': 'sk_test-api-key-1234' });
    expect(guard.canActivate(ctx)).toBe(true);
    expect(
      (ctx.switchToHttp().getRequest() as AuthenticatedRequest).user,
    ).toMatchObject({ roles: ['service'] });
  });

  it('accepts the legacy Authorization Bearer API key', () => {
    const ctx = context({ authorization: 'Bearer ek_external-key-1234' });
    expect(guard.canActivate(ctx)).toBe(true);
  });

  it('accepts a web token and attaches its session ID', () => {
    const ctx = context({ authorization: `Bearer ${webToken}` });
    expect(guard.canActivate(ctx)).toBe(true);
    expect(
      (ctx.switchToHttp().getRequest() as AuthenticatedRequest).user?.webSessionId,
    ).toBe(sid);
  });

  it('rejects missing, malformed, or unsigned credentials', () => {
    expect(() => guard.canActivate(context({}))).toThrow(UnauthorizedException);
    expect(() =>
      guard.canActivate(context({ authorization: 'Bearer not-a-jwt' })),
    ).toThrow(UnauthorizedException);
    expect(() =>
      guard.canActivate(context({ 'x-api-key': 'short' })),
    ).toThrow(UnauthorizedException);
  });

  it('rejects a made-up key that only has a known prefix', () => {
    expect(() =>
      guard.canActivate(context({ 'x-api-key': 'sk_aaaaaaaaaa' })),
    ).toThrow(UnauthorizedException);
  });

  it('does not treat an API key as a web session', () => {
    const ctx = context({ authorization: 'Bearer vc_voice-key-1234' });
    expect(guard.canActivate(ctx)).toBe(true);
    expect(
      (ctx.switchToHttp().getRequest() as AuthenticatedRequest).user?.webSessionId,
    ).toBeUndefined();
  });
});
