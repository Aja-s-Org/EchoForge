import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSessionController } from './web-session.controller.js';
import { WebSessionService } from '../auth/web-session.service.js';
import { RateLimitException } from '../auth/rate-limit.exception.js';
import { DatabaseService } from '../services/database.service.js';
import { InMemoryJobStore } from '../jobs/in-memory-job-store.js';
import type { AccountTokenVerifier } from '../auth/cognito-token-verifier.js';
import { AdminAccessService } from '../auth/admin-access.service.js';

const ADMIN_TOKEN = 'admin.id.token';
const USER_TOKEN = 'user.id.token';

const verifier: AccountTokenVerifier = {
  enabled: true,
  verify: async (token: string) =>
    token === ADMIN_TOKEN
      ? { sub: 'root', username: 'root', groups: ['admin'] }
      : token === USER_TOKEN
        ? { sub: 'ada', username: 'ada', groups: [] }
        : null,
};

describe('WebSessionController per-IP limit (#117)', () => {
  let controller: WebSessionController;
  let database: DatabaseService;

  beforeEach(() => {
    vi.stubEnv('WEB_SESSION_SIGNING_KEY', 'w'.repeat(64));
    vi.stubEnv('TURNSTILE_SECRET_KEY', '');
    vi.stubEnv('WEB_SESSION_MAX_CREATES_PER_IP_PER_HOUR', '1');
    database = new DatabaseService(new InMemoryJobStore());
    controller = new WebSessionController(
      new WebSessionService(database),
      verifier,
      new AdminAccessService(database),
    );
  });

  it('keeps the per-IP limit for a disabled admin', async () => {
    await database.setOwnerDisabled('root', true);
    await controller.createSession({}, request());
    await expect(
      controller.createSession({}, request({ 'x-account-token': ADMIN_TOKEN })),
    ).rejects.toBeInstanceOf(RateLimitException);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const request = (headers: Record<string, string> = {}) => ({
    ip: '10.0.0.9',
    socket: { remoteAddress: '10.0.0.9' },
    headers,
  });

  it('keeps the per-IP limit for anonymous visitors and ordinary accounts', async () => {
    await controller.createSession({}, request());
    await expect(controller.createSession({}, request())).rejects.toBeInstanceOf(
      RateLimitException,
    );
    await expect(
      controller.createSession({}, request({ 'x-account-token': USER_TOKEN })),
    ).rejects.toBeInstanceOf(RateLimitException);
    await expect(
      controller.createSession({}, request({ 'x-account-token': 'not-a-jwt' })),
    ).rejects.toBeInstanceOf(RateLimitException);
  });

  it('lets an admin open sessions beyond the per-IP limit', async () => {
    await controller.createSession({}, request());
    for (let index = 0; index < 3; index += 1) {
      await expect(
        controller.createSession({}, request({ 'x-account-token': ADMIN_TOKEN })),
      ).resolves.toMatchObject({ token: expect.any(String) });
    }
  });
});
