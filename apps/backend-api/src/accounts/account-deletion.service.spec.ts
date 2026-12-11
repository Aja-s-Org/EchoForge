import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BadGatewayException,
  ConflictException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  AccountDeletionService,
  DELETION_MAX_ROUNDS,
} from './account-deletion.service.js';
import { AccountDataCleaner } from './account-data-cleaner.js';
import { CreditAccount, userAccount } from '../credits/credit-policy.js';
import { AccountSettingsService } from './account-settings.service.js';
import { AccountClaims } from '../auth/cognito-token-verifier.js';
import { InMemoryJobStore } from '../jobs/in-memory-job-store.js';
import {
  JobStore,
  NewVoiceJob,
  OwnerHistoryUnsupportedError,
  VoiceJob,
} from '../jobs/job-store.js';
import { DatabaseService } from '../services/database.service.js';
import { HistoryService } from '../services/history.service.js';
import { StorageService } from '../services/storage.service.js';

const ADA: AccountClaims = {
  sub: 'sub-ada',
  username: 'sub-ada',
  email: 'ada@example.com',
  groups: [],
};

describe('AccountDeletionService (#116)', () => {
  let store: InMemoryJobStore;
  let calls: string[];
  let storageFiles: Set<string>;
  let storage: { deleteFile: ReturnType<typeof vi.fn> };
  let cleaner: { deleteCreditRecords: ReturnType<typeof vi.fn> };
  let settings: { deleteUser: ReturnType<typeof vi.fn> };
  let service: AccountDeletionService;

  beforeEach(() => {
    store = new InMemoryJobStore();
    calls = [];
    storageFiles = new Set();
    // A tiny bucket: deleting a missing key succeeds, as on S3.
    storage = {
      deleteFile: vi.fn(async (key: string) => {
        calls.push(`file:${key}`);
        storageFiles.delete(key);
      }),
    };
    cleaner = {
      deleteCreditRecords: vi.fn(async (sub: string) => {
        calls.push(`credits:${sub}`);
      }),
    };
    settings = {
      deleteUser: vi.fn(async (token: string) => {
        calls.push(`cognito:${token}`);
      }),
    };
    const database = new DatabaseService(store);
    service = new AccountDeletionService(
      database,
      new HistoryService(database, storage as unknown as StorageService),
      cleaner as unknown as AccountDataCleaner,
      settings as unknown as AccountSettingsService
    );
  });

  async function job(
    input: Partial<NewVoiceJob>,
    patch: Partial<VoiceJob> = { status: 'completed' }
  ): Promise<VoiceJob> {
    const created = await store.create({
      voiceSampleFile: 'uploads/a.wav',
      transcription: 'Hello there',
      ...input,
    });
    const updated = await store.update(created.id, patch);
    if (!updated) throw new Error('job vanished');
    if (updated.outputFile) storageFiles.add(updated.outputFile);
    for (const part of Object.values(updated.partOutputs ?? {})) {
      storageFiles.add(part);
    }
    return updated;
  }

  it('deletes files, then job records, then credits, then the Cognito user', async () => {
    const done = await job(
      { ownerSub: 'sub-ada' },
      {
        status: 'completed',
        outputFile: 'results/done.wav',
        partOutputs: { '0': 'results/part-0.wav' },
      }
    );
    const failed = await job({ ownerSub: 'sub-ada' }, { status: 'failed' });
    const other = await job(
      { ownerSub: 'sub-eve' },
      { status: 'completed', outputFile: 'results/eve.wav' }
    );
    const anonymous = await job(
      {},
      { status: 'completed', outputFile: 'results/anon.wav' }
    );

    await service.deleteAccount(ADA, 'access-ada');

    expect(await store.get(done.id)).toBeNull();
    expect(await store.get(failed.id)).toBeNull();
    expect([...storageFiles].sort()).toEqual([
      'results/anon.wav',
      'results/eve.wav',
    ]);
    // Another account's and anonymous jobs are untouched.
    expect(await store.get(other.id)).not.toBeNull();
    expect(await store.get(anonymous.id)).not.toBeNull();
    // The Cognito user goes last, so every earlier step can be retried.
    expect(calls.slice(-2)).toEqual(['credits:sub-ada', 'cognito:access-ada']);
    expect(calls.slice(0, -2).every((call) => call.startsWith('file:'))).toBe(
      true
    );
  });

  it('lists the jobs again before deleting the user and deletes a clone added meanwhile', async () => {
    await job(
      { ownerSub: 'sub-ada' },
      { status: 'completed', outputFile: 'results/first.wav' }
    );
    let late: VoiceJob | undefined;
    // Another tab finishes a clone while the first job is being deleted.
    storage.deleteFile.mockImplementationOnce(async (key: string) => {
      calls.push(`file:${key}`);
      late = await job(
        { ownerSub: 'sub-ada' },
        { status: 'completed', outputFile: 'results/late.wav' }
      );
    });

    await service.deleteAccount(ADA, 'access-ada');

    if (!late) throw new Error('the other tab never added its clone');
    expect(await store.get(late.id)).toBeNull();
    expect(storageFiles.has('results/late.wav')).toBe(false);
    expect(calls.slice(-2)).toEqual(['credits:sub-ada', 'cognito:access-ada']);
  });

  it('keeps the user when a clone started meanwhile is still running', async () => {
    await job(
      { ownerSub: 'sub-ada' },
      { status: 'completed', outputFile: 'results/first.wav' }
    );
    storage.deleteFile.mockImplementationOnce(async () => {
      await job({ ownerSub: 'sub-ada' }, { status: 'processing' });
    });

    await expect(service.deleteAccount(ADA, 'access-ada')).rejects.toThrow(
      ConflictException
    );
    expect(cleaner.deleteCreditRecords).not.toHaveBeenCalled();
    expect(settings.deleteUser).not.toHaveBeenCalled();
  });

  it('gives up with 409, keeping the user, if clones keep appearing', async () => {
    await job(
      { ownerSub: 'sub-ada' },
      { status: 'completed', outputFile: 'results/0.wav' }
    );
    let n = 0;
    storage.deleteFile.mockImplementation(async () => {
      n += 1;
      await job(
        { ownerSub: 'sub-ada' },
        { status: 'completed', outputFile: `results/${n}.wav` }
      );
    });

    await expect(service.deleteAccount(ADA, 'access-ada')).rejects.toThrow(
      'New clones are still being added'
    );
    expect(n).toBe(DELETION_MAX_ROUNDS);
    expect(settings.deleteUser).not.toHaveBeenCalled();
  });

  it('skips jobs the owner index still lists after deleting them', async () => {
    const done = await job(
      { ownerSub: 'sub-ada' },
      { status: 'completed', outputFile: 'results/done.wav' }
    );
    // An eventually consistent index: the deleted job is listed once more.
    const listOwnerJobs = store.listOwnerJobs.bind(store);
    let lists = 0;
    vi.spyOn(store, 'listOwnerJobs').mockImplementation(async (sub, opts) => {
      lists += 1;
      if (lists === 2) return { jobs: [done] };
      return listOwnerJobs(sub, opts);
    });

    await service.deleteAccount(ADA, 'access-ada');

    expect(storage.deleteFile).toHaveBeenCalledTimes(1);
    expect(settings.deleteUser).toHaveBeenCalledTimes(1);
  });

  it('refuses while a clone is still running and deletes nothing', async () => {
    const done = await job(
      { ownerSub: 'sub-ada' },
      { status: 'completed', outputFile: 'results/done.wav' }
    );
    await job({ ownerSub: 'sub-ada' }, { status: 'processing' });

    await expect(
      service.deleteAccount(ADA, 'access-ada')
    ).rejects.toBeInstanceOf(ConflictException);

    expect(await store.get(done.id)).not.toBeNull();
    expect(calls).toEqual([]);
  });

  it('keeps the account when result files cannot be deleted, and a retry finishes', async () => {
    const done = await job(
      { ownerSub: 'sub-ada' },
      { status: 'completed', outputFile: 'results/done.wav' }
    );
    // e.g. AccessDenied until the API role may delete objects.
    storage.deleteFile.mockRejectedValueOnce(
      Object.assign(new Error('Access Denied'), { name: 'AccessDenied' })
    );

    await expect(
      service.deleteAccount(ADA, 'access-ada')
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(await store.get(done.id)).not.toBeNull();
    expect(cleaner.deleteCreditRecords).not.toHaveBeenCalled();
    expect(settings.deleteUser).not.toHaveBeenCalled();

    await service.deleteAccount(ADA, 'access-ada');
    expect(await store.get(done.id)).toBeNull();
    expect(storageFiles.size).toBe(0);
    expect(settings.deleteUser).toHaveBeenCalledTimes(1);
  });

  it('can be retried after the Cognito call fails', async () => {
    const done = await job(
      { ownerSub: 'sub-ada' },
      { status: 'completed', outputFile: 'results/done.wav' }
    );
    settings.deleteUser.mockRejectedValueOnce(
      new BadGatewayException('The account service had a problem')
    );

    await expect(
      service.deleteAccount(ADA, 'access-ada')
    ).rejects.toBeInstanceOf(BadGatewayException);
    expect(await store.get(done.id)).toBeNull();

    await service.deleteAccount(ADA, 'access-ada');
    expect(cleaner.deleteCreditRecords).toHaveBeenCalledTimes(2);
    expect(settings.deleteUser).toHaveBeenCalledTimes(2);
  });

  it('deletes every page of a long history', async () => {
    for (let i = 0; i < 120; i++) await job({ ownerSub: 'sub-ada' });

    await service.deleteAccount(ADA, 'access-ada');

    const left = await store.listOwnerJobs('sub-ada', { limit: 50 });
    expect(left.jobs).toEqual([]);
    expect(settings.deleteUser).toHaveBeenCalledTimes(1);
  });

  it('still deletes the user where the store has no owner index', async () => {
    const storeWithoutIndex = {
      listOwnerJobs: async () => {
        throw new OwnerHistoryUnsupportedError('test');
      },
    } as unknown as JobStore;
    const database = new DatabaseService(storeWithoutIndex);
    const serviceWithoutIndex = new AccountDeletionService(
      database,
      new HistoryService(database, storage as unknown as StorageService),
      cleaner as unknown as AccountDataCleaner,
      settings as unknown as AccountSettingsService
    );

    await serviceWithoutIndex.deleteAccount(ADA, 'access-ada');

    expect(calls).toEqual(['credits:sub-ada', 'cognito:access-ada']);
  });
});

describe('AccountDataCleaner (#116)', () => {
  const NOW = new Date('2026-12-06T00:30:00Z');
  const TODAY = userAccount('sub-ada', NOW);
  const YESTERDAY = userAccount('sub-ada', new Date('2026-12-05T12:00:00Z'));
  const OLDER = userAccount('sub-ada', new Date('2026-12-04T12:00:00Z'));
  let store: InMemoryJobStore;
  let cleaner: AccountDataCleaner;

  beforeEach(() => {
    store = new InMemoryJobStore();
    cleaner = new AccountDataCleaner(new DatabaseService(store));
  });

  async function reserve(sessionId: string, account: CreditAccount) {
    const result = await store.createWebSessionJob({
      voiceSampleFile: `uploads/${sessionId}/sample.wav`,
      transcription: 'Hello there',
      webSessionId: sessionId,
      ownerSub: 'sub-ada',
      maxActiveJobs: 50,
      maxClonesPerHour: 50,
      clonesSince: new Date(NOW.getTime() - 60 * 60 * 1000),
      creditReservation: { seconds: 30, accounts: [account] },
    });
    if (result.outcome !== 'created') throw new Error(result.outcome);
    return result.job;
  }

  async function used(...ids: string[]) {
    return (await store.getCreditBalances(ids)).map((b) => b.usedSeconds);
  }

  it("deletes today's and yesterday's balances and leaves older ones to expire", async () => {
    for (const account of [TODAY, YESTERDAY, OLDER]) {
      const job = await reserve(`s-${account.id}`, account);
      await store.update(job.id, { status: 'completed' });
    }
    await store.settleTerminalCredits();
    expect(await used(TODAY.id, YESTERDAY.id, OLDER.id)).toEqual([30, 30, 30]);

    await cleaner.deleteCreditRecords('sub-ada', NOW);

    expect(await used(TODAY.id, YESTERDAY.id, OLDER.id)).toEqual([0, 0, 30]);
  });

  it('succeeds when the account has no balances', async () => {
    await expect(
      cleaner.deleteCreditRecords('sub-ada', NOW)
    ).resolves.toBeUndefined();
  });

  it('refuses while a balance still holds a reservation', async () => {
    await reserve('s-held', TODAY);

    await expect(
      cleaner.deleteCreditRecords('sub-ada', NOW)
    ).rejects.toBeInstanceOf(ConflictException);
    expect(await used(TODAY.id)).toEqual([30]);
  });
});
