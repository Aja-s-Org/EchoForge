import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudFrontOriginMiddleware } from './cloudfront-origin.middleware.js';

describe('CloudFrontOriginMiddleware', () => {
  const middleware = new CloudFrontOriginMiddleware();

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('allows requests when the origin secret is not configured', () => {
    vi.stubEnv('CLOUDFRONT_ORIGIN_VERIFY', '');
    const next = vi.fn();
    const status = vi.fn().mockReturnThis();
    const json = vi.fn().mockReturnThis();

    middleware.use(
      { method: 'GET', path: '/api/health', headers: {} } as never,
      { status, json } as never,
      next,
    );

    expect(next).toHaveBeenCalledOnce();
    expect(status).not.toHaveBeenCalled();
  });

  it('rejects requests missing the secret header', () => {
    vi.stubEnv('CLOUDFRONT_ORIGIN_VERIFY', 'secret');
    const next = vi.fn();
    const status = vi.fn().mockReturnThis();
    const json = vi.fn().mockReturnThis();

    middleware.use(
      { method: 'GET', path: '/api/health', headers: {} } as never,
      { status, json } as never,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({
      statusCode: 403,
      message: 'Forbidden',
      error: 'Forbidden',
    });
  });

  it('rejects requests with the wrong secret', () => {
    vi.stubEnv('CLOUDFRONT_ORIGIN_VERIFY', 'secret');
    const next = vi.fn();
    const status = vi.fn().mockReturnThis();
    const json = vi.fn().mockReturnThis();

    middleware.use(
      {
        method: 'POST',
        path: '/api/web/session',
        headers: { 'x-cloudfront-origin-verify': 'wrong' },
      } as never,
      { status, json } as never,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(403);
  });

  it('allows requests with the matching secret', () => {
    vi.stubEnv('CLOUDFRONT_ORIGIN_VERIFY', 'secret');
    const next = vi.fn();
    const status = vi.fn().mockReturnThis();
    const json = vi.fn().mockReturnThis();

    middleware.use(
      {
        method: 'POST',
        path: '/api/web/session',
        headers: { 'x-cloudfront-origin-verify': 'secret' },
      } as never,
      { status, json } as never,
      next,
    );

    expect(next).toHaveBeenCalledOnce();
    expect(status).not.toHaveBeenCalled();
  });
});
