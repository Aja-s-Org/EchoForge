import { describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import type { ZodSchema } from 'zod';
import { AdminController } from './admin.controller.js';
import type { AdminService } from '../admin/admin.service.js';
import type { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { ZodValidationPipe } from '../pipes/zod-validation.pipe.js';
import {
  AdminGrantCreditsSchema,
  AdminUsageQuerySchema,
  AdminUserParamsSchema,
  AdminUserSearchSchema,
} from './dto/admin.schemas.js';

const SUB = '11111111-1111-4111-8111-111111111111';

function adminRequest(): AuthenticatedRequest {
  return {
    user: {
      id: 'account_root',
      roles: ['account', 'admin'],
      account: { sub: 'root', username: 'root', groups: ['admin'] },
    },
  } as unknown as AuthenticatedRequest;
}

describe('AdminController (#117)', () => {
  it('grants minutes as seconds and records who granted them', async () => {
    const admin = { grantCredits: vi.fn().mockResolvedValue({}) };
    const controller = new AdminController(admin as unknown as AdminService);
    await controller.grantCredits({ sub: SUB }, { minutes: 3, note: 'demo' }, adminRequest());
    expect(admin.grantCredits).toHaveBeenCalledWith(SUB, 180, 'demo', 'account_root');
  });

  it('passes the acting admin to disable, so they cannot disable themselves', async () => {
    const admin = { disableUser: vi.fn().mockResolvedValue({}) };
    const controller = new AdminController(admin as unknown as AdminService);
    await controller.disableUser({ sub: SUB }, adminRequest());
    expect(admin.disableUser).toHaveBeenCalledWith(SUB, 'root');
  });

  it('wraps search results and recent clones', async () => {
    const admin = {
      searchUsers: vi.fn().mockResolvedValue([{ sub: SUB }]),
      recentClones: vi.fn().mockResolvedValue([{ jobId: 'x' }]),
    };
    const controller = new AdminController(admin as unknown as AdminService);
    await expect(controller.searchUsers({ email: 'ada' })).resolves.toEqual({
      users: [{ sub: SUB }],
    });
    await expect(controller.recentClones({ limit: 5 })).resolves.toEqual({
      clones: [{ jobId: 'x' }],
    });
    expect(admin.recentClones).toHaveBeenCalledWith(5);
  });
});

describe('admin request validation (#117)', () => {
  const parse = (schema: ZodSchema, value: unknown) =>
    new ZodValidationPipe(schema).transform(value, { type: 'body' });

  it('accepts a grant of up to a day, with an optional trimmed note', () => {
    expect(parse(AdminGrantCreditsSchema, { minutes: 10, note: '  demo  ' })).toEqual({
      minutes: 10,
      note: 'demo',
    });
    expect(parse(AdminGrantCreditsSchema, { minutes: 1440, note: '   ' })).toEqual({
      minutes: 1440,
    });
  });

  it.each([
    [{}],
    [{ minutes: 0 }],
    [{ minutes: -5 }],
    [{ minutes: 1441 }],
    [{ minutes: 2.5 }],
    [{ minutes: '10' }],
    [{ minutes: 10, note: 'x'.repeat(201) }],
  ])('refuses the grant %j with 400', (body) => {
    expect(() => parse(AdminGrantCreditsSchema, body)).toThrow(BadRequestException);
  });

  it('only accepts Cognito user IDs as subs', () => {
    expect(parse(AdminUserParamsSchema, { sub: SUB })).toEqual({ sub: SUB });
    expect(() => parse(AdminUserParamsSchema, { sub: 'ada@example.com' })).toThrow(
      BadRequestException
    );
  });

  it('needs an email to search and caps the usage report at 30 days', () => {
    expect(() => parse(AdminUserSearchSchema, { email: ' ' })).toThrow(BadRequestException);
    expect(parse(AdminUsageQuerySchema, {})).toEqual({ days: 30 });
    expect(() => parse(AdminUsageQuerySchema, { days: '31' })).toThrow(BadRequestException);
  });
});
