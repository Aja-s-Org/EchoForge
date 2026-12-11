import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextFunction, Response } from 'express';
import { AuthMiddleware, AuthenticatedRequest } from './auth.middleware.js';
import { WebSessionService } from '../auth/web-session.service.js';
import { DatabaseService } from '../services/database.service.js';
import { InMemoryJobStore } from '../jobs/in-memory-job-store.js';

describe('AuthMiddleware', () => {
  let middleware: AuthMiddleware;
  let request: AuthenticatedRequest;
  let response: { status: ReturnType<typeof vi.fn>; json: ReturnType<typeof vi.fn> };
  let next: NextFunction;
  let webToken: string;

  beforeEach(async () => {
    vi.stubEnv('WEB_SESSION_SIGNING_KEY', 'w'.repeat(64));
    vi.stubEnv('TURNSTILE_SECRET_KEY', '');
    vi.stubEnv(
      'ECHOFORGE_API_KEYS',
      'sk_live-api-key-1234,ek_external-key-1234,vc_browser-key-1234',
    );
    const sessions = new WebSessionService(
      new DatabaseService(new InMemoryJobStore()),
    );
    webToken = (await sessions.createSession(undefined, '10.0.0.1')).token;

    middleware = new AuthMiddleware();
    request = {
      method: 'GET',
      path: '/api/voice/admin/metrics',
      ip: '10.0.0.1',
      headers: {},
    } as unknown as AuthenticatedRequest;
    response = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };
    next = vi.fn() as NextFunction;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('accepts an API key from x-api-key', () => {
    request.headers['x-api-key'] = 'sk_live-api-key-1234';
    middleware.use(request, response as unknown as Response, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(request.user).toMatchObject({ roles: ['service'] });
  });

  it('refuses a valid signed web token on an admin route', () => {
    request.headers.authorization = `Bearer ${webToken}`;
    middleware.use(request, response as unknown as Response, next);

    expect(next).not.toHaveBeenCalled();
    expect(response.status).toHaveBeenCalledWith(401);
  });

  it('refuses a valid signed web token on clone-with-upload', () => {
    request.path = '/api/voice/clone-with-upload';
    request.headers.authorization = `Bearer ${webToken}`;
    middleware.use(request, response as unknown as Response, next);

    expect(next).not.toHaveBeenCalled();
    expect(response.status).toHaveBeenCalledWith(401);
  });

  it('does not mistake a web token for an x-api-key credential', () => {
    request.headers['x-api-key'] = webToken;
    middleware.use(request, response as unknown as Response, next);

    expect(next).not.toHaveBeenCalled();
    expect(response.status).toHaveBeenCalledWith(401);
  });

  it('keeps accepting the legacy Bearer API-key form', () => {
    request.headers.authorization = 'Bearer vc_browser-key-1234';
    middleware.use(request, response as unknown as Response, next);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('rejects a forged key that only has a known prefix', () => {
    request.headers['x-api-key'] = 'sk_aaaaaaaaaa';
    middleware.use(request, response as unknown as Response, next);

    expect(next).not.toHaveBeenCalled();
    expect(response.status).toHaveBeenCalledWith(401);
    expect(response.json).toHaveBeenCalledWith({
      status: 'error',
      message: 'Invalid API key',
    });
  });

  it('tries Authorization when x-api-key is invalid', () => {
    request.headers['x-api-key'] = 'sk_stale-and-invalid';
    request.headers.authorization = 'Bearer ek_external-key-1234';
    middleware.use(request, response as unknown as Response, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(request.user).toMatchObject({ roles: ['external'] });
  });

  it('fails closed when no API keys are configured', () => {
    vi.stubEnv('ECHOFORGE_API_KEYS', '');
    request.headers['x-api-key'] = 'sk_live-api-key-1234';
    middleware.use(request, response as unknown as Response, next);

    expect(next).not.toHaveBeenCalled();
    expect(response.status).toHaveBeenCalledWith(401);
  });

  it('rejects a request with no credential', () => {
    middleware.use(request, response as unknown as Response, next);
    expect(next).not.toHaveBeenCalled();
    expect(response.status).toHaveBeenCalledWith(401);
    expect(response.json).toHaveBeenCalledWith({
      status: 'error',
      message: 'Authentication required. Please provide an API key.',
    });
  });

  it('keeps the original message for a malformed Authorization header', () => {
    request.headers.authorization = 'Bearer';
    middleware.use(request, response as unknown as Response, next);
    expect(next).not.toHaveBeenCalled();
    expect(response.json).toHaveBeenCalledWith({
      status: 'error',
      message:
        'Invalid authorization header format. Expected: "Bearer <api-key>" or "ApiKey <api-key>"',
    });
  });
});
