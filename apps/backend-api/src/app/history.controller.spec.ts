import { describe, expect, it, vi } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { HistoryController } from './history.controller';
import { HistoryService } from '../services/history.service';
import { AccountGuard } from '../auth/account.guard';
import { HistoryQuerySchema } from './dto/history.schemas';
import { AuthenticatedRequest } from '../middleware/auth.middleware';

function controller() {
  const history = {
    list: vi.fn().mockResolvedValue({ entries: [] }),
    delete: vi.fn().mockResolvedValue(undefined),
  };
  return {
    history,
    controller: new HistoryController(history as unknown as HistoryService),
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
});
