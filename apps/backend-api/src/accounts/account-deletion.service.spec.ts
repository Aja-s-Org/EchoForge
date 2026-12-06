import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BadRequestException,
  BadGatewayException,
  ConflictException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AccountDeletionService } from './account-deletion.service';
import { AccountDataCleaner } from './account-data-cleaner';
import { AccountSettingsService } from './account-settings.service';
import { AccountClaims } from '../auth/cognito-token-verifier';
import { InMemoryJobStore } from '../jobs/in-memory-job-store';
import { FirestoreJobStore } from '../jobs/firestore-job-store';
import { NewVoiceJob, VoiceJob } from '../jobs/job-store';
import { DatabaseService } from '../services/database.service';
import { HistoryService } from '../services/history.service';
import { StorageService } from '../services/storage.service';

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

    await service.deleteAccount(ADA, 'access-ada', ' ADA@example.com ');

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

  it('refuses a typed email that does not match and deletes nothing', async () => {
    const done = await job({ ownerSub: 'sub-ada' });

    await expect(
      service.deleteAccount(ADA, 'access-ada', 'eve@example.com')
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.deleteAccount({ ...ADA, email: undefined }, 'access-ada', '')
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(await store.get(done.id)).not.toBeNull();
    expect(calls).toEqual([]);
  });

  it('refuses while a clone is still running and deletes nothing', async () => {
    const done = await job(
      { ownerSub: 'sub-ada' },
      { status: 'completed', outputFile: 'results/done.wav' }
    );
    await job({ ownerSub: 'sub-ada' }, { status: 'processing' });

    await expect(
      service.deleteAccount(ADA, 'access-ada', 'ada@example.com')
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
      service.deleteAccount(ADA, 'access-ada', 'ada@example.com')
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(await store.get(done.id)).not.toBeNull();
    expect(cleaner.deleteCreditRecords).not.toHaveBeenCalled();
    expect(settings.deleteUser).not.toHaveBeenCalled();

    await service.deleteAccount(ADA, 'access-ada', 'ada@example.com');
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
      service.deleteAccount(ADA, 'access-ada', 'ada@example.com')
    ).rejects.toBeInstanceOf(BadGatewayException);
    expect(await store.get(done.id)).toBeNull();

    await service.deleteAccount(ADA, 'access-ada', 'ada@example.com');
    expect(cleaner.deleteCreditRecords).toHaveBeenCalledTimes(2);
    expect(settings.deleteUser).toHaveBeenCalledTimes(2);
  });

  it('deletes every page of a long history', async () => {
    for (let i = 0; i < 120; i++) await job({ ownerSub: 'sub-ada' });

    await service.deleteAccount(ADA, 'access-ada', 'ada@example.com');

    const left = await store.listOwnerJobs('sub-ada', { limit: 50 });
    expect(left.jobs).toEqual([]);
    expect(settings.deleteUser).toHaveBeenCalledTimes(1);
  });

  it('still deletes the user where the store has no owner index', async () => {
    const database = new DatabaseService(new FirestoreJobStore({} as never));
    const firestore = new AccountDeletionService(
      database,
      new HistoryService(database, storage as unknown as StorageService),
      cleaner as unknown as AccountDataCleaner,
      settings as unknown as AccountSettingsService
    );

    await firestore.deleteAccount(ADA, 'access-ada', 'ada@example.com');

    expect(calls).toEqual(['credits:sub-ada', 'cognito:access-ada']);
  });
});

describe('AccountDataCleaner (#116)', () => {
  it('is a no-op until #115 adds credit records', async () => {
    await expect(
      new AccountDataCleaner().deleteCreditRecords('sub-ada')
    ).resolves.toBeUndefined();
  });
});
