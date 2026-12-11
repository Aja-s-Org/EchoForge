import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExecutionContext, HttpException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { Response } from 'express';
import { RolesGuard } from './roles.guard.js';
import { WebSessionService } from './web-session.service.js';
import { VoiceAdminController } from '../app/voice-admin.controller.js';
import { AuthMiddleware, AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { DatabaseService } from '../services/database.service.js';
import { InMemoryJobStore } from '../jobs/in-memory-job-store.js';
import type { VoiceService } from '../services/voice.service.js';
import type { MetricsService } from '../services/metrics.service.js';

type AdminHandler = 'getMetrics' | 'getQueueStats' | 'getPerformanceStats' | 'listJobs';

function httpContext(
  request: AuthenticatedRequest,
  handler: AdminHandler,
): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => VoiceAdminController.prototype[handler],
    getClass: () => VoiceAdminController,
  } as unknown as ExecutionContext;
}

describe('RolesGuard on /voice/admin routes', () => {
  let controller: VoiceAdminController;
  let guard: RolesGuard;
  let webToken: string;

  beforeEach(async () => {
    vi.stubEnv('WEB_SESSION_SIGNING_KEY', 'w'.repeat(64));
    vi.stubEnv('TURNSTILE_SECRET_KEY', '');
    vi.stubEnv(
      'ECHOFORGE_API_KEYS',
      'sk_live-api-key-1234,ek_external-key-1234,vc_browser-key-1234',
    );
    const database = new DatabaseService(new InMemoryJobStore());
    webToken = (await new WebSessionService(database).createSession(undefined, '10.0.0.1'))
      .token;

    controller = new VoiceAdminController(
      {
        getMetrics: vi.fn().mockResolvedValue({ totalJobs: 3 }),
        getQueueStats: vi.fn().mockResolvedValue({ queuedJobs: 0 }),
        getPerformanceStats: vi.fn().mockResolvedValue({ averageMs: 0 }),
      } as unknown as VoiceService,
      {} as MetricsService,
      database,
    );
    guard = new RolesGuard(new Reflector());
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** Runs the request through AuthMiddleware, RolesGuard, then the handler. */
  async function call(
    handler: AdminHandler,
    headers: Record<string, string>,
  ): Promise<{ status: number; body: unknown }> {
    const request = {
      method: 'GET',
      path: `/api/voice/admin/${handler}`,
      ip: '10.0.0.1',
      headers,
    } as unknown as AuthenticatedRequest;
    let rejected: { status: number; body: unknown } | undefined;
    const response = {
      status: (status: number) => ({
        json: (body: unknown) => {
          rejected = { status, body };
        },
      }),
    } as unknown as Response;
    let passed = false;
    new AuthMiddleware().use(request, response, () => {
      passed = true;
    });
    if (!passed) return rejected ?? { status: 500, body: undefined };

    try {
      guard.canActivate(httpContext(request, handler));
    } catch (error) {
      if (error instanceof HttpException) {
        return { status: error.getStatus(), body: error.getResponse() };
      }
      throw error;
    }
    return { status: 200, body: await controller[handler]() };
  }

  it('is applied to the admin controller', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, VoiceAdminController)).toContain(
      RolesGuard,
    );
  });

  it.each<AdminHandler>(['getMetrics', 'getQueueStats', 'getPerformanceStats', 'listJobs'])(
    'lets an sk_ service key call %s',
    async (handler) => {
      const result = await call(handler, { 'x-api-key': 'sk_live-api-key-1234' });
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ status: 'success' });
    },
  );

  it('accepts the service key as a Bearer token', async () => {
    const result = await call('getMetrics', {
      authorization: 'Bearer sk_live-api-key-1234',
    });
    expect(result).toMatchObject({ status: 200, body: { metrics: { totalJobs: 3 } } });
  });

  it('refuses a web-session token with 401 before the handler runs', async () => {
    const result = await call('getMetrics', { authorization: `Bearer ${webToken}` });
    expect(result.status).toBe(401);
  });

  it('refuses a web-session user with 403 even if one reaches the guard', () => {
    const request = {
      method: 'GET',
      path: '/api/voice/admin/metrics',
      headers: {},
      user: {
        id: 'web_abc',
        roles: ['web'],
        permissions: ['voice.clone', 'voice.read'],
        webSessionId: 'a'.repeat(32),
      },
    } as unknown as AuthenticatedRequest;
    expect(() => guard.canActivate(httpContext(request, 'getMetrics'))).toThrow(
      expect.objectContaining({ status: 403 }),
    );
  });

  it.each([
    ['ek_ external', 'ek_external-key-1234'],
    ['vc_ voice', 'vc_browser-key-1234'],
  ])('refuses an %s key without the role with 403', async (_label, key) => {
    const result = await call('getMetrics', { 'x-api-key': key });
    expect(result.status).toBe(403);
  });

  it('refuses a service-role caller missing a permission with 403', () => {
    const request = {
      method: 'GET',
      path: '/api/voice/admin/jobs',
      headers: {},
      user: { id: 'service_x', roles: ['service'], permissions: ['voice.monitor'] },
    } as unknown as AuthenticatedRequest;
    expect(() => guard.canActivate(httpContext(request, 'listJobs'))).toThrow(
      expect.objectContaining({ status: 403 }),
    );
  });

  it('returns 401, not 500, when no user is on the request', () => {
    const request = {
      method: 'GET',
      path: '/api/voice/admin/metrics',
      headers: {},
    } as unknown as AuthenticatedRequest;
    expect(() => guard.canActivate(httpContext(request, 'getMetrics'))).toThrow(
      expect.objectContaining({ status: 401 }),
    );
  });
});
