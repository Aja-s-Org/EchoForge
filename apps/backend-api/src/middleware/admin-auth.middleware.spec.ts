import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExecutionContext, HttpException, Type } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Response } from 'express';
import { AdminAuthMiddleware } from './admin-auth.middleware.js';
import { AuthenticatedRequest } from './auth.middleware.js';
import { RolesGuard } from '../auth/roles.guard.js';
import { WebSessionService } from '../auth/web-session.service.js';
import type {
  AccountClaims,
  AccountTokenVerifier,
} from '../auth/cognito-token-verifier.js';
import { VoiceAdminController } from '../app/voice-admin.controller.js';
import { AdminController } from '../app/admin.controller.js';
import { DatabaseService } from '../services/database.service.js';
import { InMemoryJobStore } from '../jobs/in-memory-job-store.js';
import { AdminAccessService } from '../auth/admin-access.service.js';

const ADMIN_TOKEN = 'admin.id.token';
const USER_TOKEN = 'user.id.token';

const CLAIMS: Record<string, AccountClaims> = {
  [ADMIN_TOKEN]: {
    sub: 'sub-root',
    username: 'sub-root',
    email: 'root@example.com',
    groups: ['admin'],
  },
  [USER_TOKEN]: {
    sub: 'sub-ada',
    username: 'sub-ada',
    email: 'ada@example.com',
    groups: [],
  },
};

function verifier(enabled = true): AccountTokenVerifier {
  return {
    enabled,
    verify: vi.fn(async (token: string) => CLAIMS[token] ?? null),
  };
}

/** Runs AdminAuthMiddleware, then RolesGuard, as Nest does on `/voice/admin/*`. */
async function run(
  middleware: AdminAuthMiddleware,
  headers: Record<string, string>,
  controller: Type<unknown>,
  handler: string
): Promise<{ status: number; request: AuthenticatedRequest }> {
  const request = {
    method: 'GET',
    path: `/api/voice/admin/${handler}`,
    ip: '10.0.0.1',
    headers,
  } as unknown as AuthenticatedRequest;
  let rejected: number | undefined;
  const response = {
    status: (status: number) => ({
      json: () => {
        rejected = status;
      },
    }),
  } as unknown as Response;
  let passed = false;
  await middleware.use(request, response, () => {
    passed = true;
  });
  if (!passed) return { status: rejected ?? 500, request };

  const context = {
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () =>
      (controller.prototype as Record<string, unknown>)[handler],
    getClass: () => controller,
  } as unknown as ExecutionContext;
  try {
    new RolesGuard(new Reflector()).canActivate(context);
  } catch (error) {
    if (error instanceof HttpException) {
      return { status: error.getStatus(), request };
    }
    throw error;
  }
  return { status: 200, request };
}

describe('AdminAuthMiddleware and RolesGuard on /voice/admin/* (#117)', () => {
  let webToken: string;
  let database: DatabaseService;
  let access: AdminAccessService;

  beforeEach(async () => {
    vi.stubEnv('WEB_SESSION_SIGNING_KEY', 'w'.repeat(64));
    vi.stubEnv('TURNSTILE_SECRET_KEY', '');
    vi.stubEnv('ECHOFORGE_API_KEYS', 'sk_live-api-key-1234,ek_external-key-1234');
    database = new DatabaseService(new InMemoryJobStore());
    access = new AdminAccessService(database);
    webToken = (
      await new WebSessionService(database).createSession(undefined, '10.0.0.1')
    ).token;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ['getMetrics'],
    ['getQueueStats'],
    ['getPerformanceStats'],
    ['getAlerts'],
  ])('lets an admin’s ID token call the system endpoint %s', async (handler) => {
    const result = await run(
      new AdminAuthMiddleware(verifier(), access),
      { authorization: `Bearer ${ADMIN_TOKEN}` },
      VoiceAdminController,
      handler
    );
    expect(result.status).toBe(200);
    expect(result.request.user).toMatchObject({
      id: 'account_sub-root',
      roles: ['account', 'admin'],
      account: { sub: 'sub-root' },
    });
  });

  it.each([
    ['searchUsers'],
    ['getUser'],
    ['disableUser'],
    ['enableUser'],
    ['grantCredits'],
    ['usage'],
    ['recentClones'],
    ['clone'],
  ])('lets an admin call the admin tool %s', async (handler) => {
    const result = await run(
      new AdminAuthMiddleware(verifier(), access),
      { authorization: `Bearer ${ADMIN_TOKEN}` },
      AdminController,
      handler
    );
    expect(result.status).toBe(200);
  });

  it('keeps raw jobs (with their text) from admin accounts but not service keys', async () => {
    const middleware = new AdminAuthMiddleware(verifier(), access);
    const admin = await run(
      middleware,
      { authorization: `Bearer ${ADMIN_TOKEN}` },
      VoiceAdminController,
      'listJobs'
    );
    expect(admin.status).toBe(403);
    expect(admin.request.user?.permissions).toEqual(['voice.monitor']);
    expect(
      (
        await run(
          middleware,
          { 'x-api-key': 'sk_live-api-key-1234' },
          VoiceAdminController,
          'listJobs'
        )
      ).status
    ).toBe(200);
  });

  it('answers 403 to a disabled admin whose ID token is still valid', async () => {
    await database.setOwnerDisabled('sub-root', true);
    const middleware = new AdminAuthMiddleware(verifier(), access);
    const headers = { authorization: `Bearer ${ADMIN_TOKEN}` };
    const system = await run(middleware, headers, VoiceAdminController, 'getMetrics');
    expect(system.status).toBe(403);
    expect(system.request.user?.roles).toEqual(['account']);
    expect((await run(middleware, headers, AdminController, 'searchUsers')).status).toBe(403);
  });

  it('answers 403 to an admin when the disabled marker cannot be read', async () => {
    vi.spyOn(database, 'isOwnerDisabled').mockRejectedValue(new Error('throttled'));
    const result = await run(
      new AdminAuthMiddleware(verifier(), access),
      { authorization: `Bearer ${ADMIN_TOKEN}` },
      AdminController,
      'usage'
    );
    expect(result.status).toBe(403);
  });

  it('answers 403 to a signed-in user who is not an admin, on both controllers', async () => {
    const middleware = new AdminAuthMiddleware(verifier(), access);
    const headers = { authorization: `Bearer ${USER_TOKEN}` };
    expect((await run(middleware, headers, VoiceAdminController, 'getMetrics')).status).toBe(403);
    expect((await run(middleware, headers, AdminController, 'searchUsers')).status).toBe(403);
    expect((await run(middleware, headers, AdminController, 'grantCredits')).status).toBe(403);
  });

  it('keeps service keys on the system endpoints but out of account management', async () => {
    const middleware = new AdminAuthMiddleware(verifier(), access);
    const headers = { 'x-api-key': 'sk_live-api-key-1234' };
    expect((await run(middleware, headers, VoiceAdminController, 'getMetrics')).status).toBe(200);
    expect((await run(middleware, headers, AdminController, 'searchUsers')).status).toBe(403);
  });

  it('still accepts a service key as a Bearer token without asking Cognito', async () => {
    const accounts = verifier();
    const result = await run(
      new AdminAuthMiddleware(accounts, access),
      { authorization: 'Bearer sk_live-api-key-1234' },
      VoiceAdminController,
      'getMetrics'
    );
    expect(result.status).toBe(200);
    expect(accounts.verify).not.toHaveBeenCalled();
  });

  it('refuses a web-session token and an unknown JWT with 401', async () => {
    const middleware = new AdminAuthMiddleware(verifier(), access);
    expect(
      (await run(middleware, { authorization: `Bearer ${webToken}` }, VoiceAdminController, 'getMetrics')).status
    ).toBe(401);
    expect(
      (await run(middleware, { authorization: 'Bearer a.b.c' }, AdminController, 'usage')).status
    ).toBe(401);
  });

  it('refuses account tokens with 401 where accounts are not configured', async () => {
    const result = await run(
      new AdminAuthMiddleware(verifier(false), access),
      { authorization: `Bearer ${ADMIN_TOKEN}` },
      VoiceAdminController,
      'getMetrics'
    );
    expect(result.status).toBe(401);
  });

  it('passes a verifier failure on instead of letting the request through', async () => {
    const broken: AccountTokenVerifier = {
      enabled: true,
      verify: vi.fn().mockRejectedValue(new Error('JWKS down')),
    };
    const next = vi.fn();
    await new AdminAuthMiddleware(broken, access).use(
      {
        method: 'GET',
        path: '/api/voice/admin/metrics',
        headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      } as unknown as AuthenticatedRequest,
      {} as Response,
      next
    );
    expect(next).toHaveBeenCalledWith(expect.any(Error));
  });
});
