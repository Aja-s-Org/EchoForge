import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextFunction, Response } from 'express';
import { AuthMiddleware, AuthenticatedRequest } from './auth.middleware';
import { WebSessionService } from '../auth/web-session.service';
import { DatabaseService } from '../services/database.service';
import { InMemoryJobStore } from '../jobs/in-memory-job-store';

describe('AuthMiddleware', () => {
  let middleware: AuthMiddleware;
  let request: AuthenticatedRequest;
  let response: { status: ReturnType<typeof vi.fn>; json: ReturnType<typeof vi.fn> };
  let next: NextFunction;
  let webToken: string;

  beforeEach(async () => {
    vi.stubEnv('WEB_SESSION_SIGNING_KEY', 'w'.repeat(64));
    vi.stubEnv('TURNSTILE_SECRET_KEY', '');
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
