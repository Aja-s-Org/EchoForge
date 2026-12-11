import { describe, expect, it, vi } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { HistoryController } from './history.controller.js';
import { HistoryService } from '../services/history.service.js';
import { CreditsService } from '../credits/credits.service.js';
import { AccountGuard } from '../auth/account.guard.js';
import { ClaimSessionSchema, HistoryQuerySchema } from './dto/history.schemas.js';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';

function controller() {
  const history = {
    list: vi.fn().mockResolvedValue({ entries: [] }),
    delete: vi.fn().mockResolvedValue(undefined),
  };
  const credits = {
    claim: vi.fn().mockResolvedValue({ claimedJobs: 2, transferredSeconds: 90 }),
  };
  return {
    history,
    credits,
    controller: new HistoryController(
      history as unknown as HistoryService,
      credits as unknown as CreditsService
    ),
  };
}

const asAccount = (sub?: string) =>
  ({ user: sub ? { id: `account_${sub}`, account: { sub } } : undefined }) as AuthenticatedRequest;

describe('HistoryController (#118)', () => {
  it('is guarded by AccountGuard', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, HistoryController)).toEqual([
      AccountGuard,
    ]);
  });

  it('lists and deletes for the account in the verified token only', async () => {
    const { history, controller: c } = controller();

    await c.list({ limit: 20 }, asAccount('sub-a'));
    expect(history.list).toHaveBeenCalledWith('sub-a', { cursor: undefined, limit: 20 });

    await c.remove({ jobId: 'a'.repeat(32) }, asAccount('sub-a'));
    expect(history.delete).toHaveBeenCalledWith('sub-a', 'a'.repeat(32));

    await expect(c.list({ limit: 20 }, asAccount())).rejects.toBeInstanceOf(
      UnauthorizedException
    );
  });

  it('defaults the page size to 20 and caps it at 50', () => {
    expect(HistoryQuerySchema.parse({})).toEqual({ limit: 20 });
    expect(HistoryQuerySchema.parse({ cursor: '', limit: '5' })).toEqual({ limit: 5 });
    expect(HistoryQuerySchema.safeParse({ limit: '51' }).success).toBe(false);
    expect(HistoryQuerySchema.safeParse({ limit: '0' }).success).toBe(false);
    expect(HistoryQuerySchema.safeParse({ cursor: 'a b' }).success).toBe(false);
  });

  it('claims the tab’s web session for the verified account (#115)', async () => {
    const { credits, controller: c } = controller();

    await expect(
      c.claim({ webSessionToken: 'tab-token' }, asAccount('sub-a'))
    ).resolves.toEqual({ claimedJobs: 2, transferredSeconds: 90 });
    expect(credits.claim).toHaveBeenCalledWith('sub-a', 'tab-token');

    await expect(
      c.claim({ webSessionToken: 'tab-token' }, asAccount())
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(ClaimSessionSchema.safeParse({}).success).toBe(false);
    expect(ClaimSessionSchema.safeParse({ webSessionToken: '' }).success).toBe(false);
  });
});
