import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  NotImplementedException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { firstLine, HistoryService } from './history.service.js';
import { DatabaseService } from './database.service.js';
import { StorageService } from './storage.service.js';
import { InMemoryJobStore } from '../jobs/in-memory-job-store.js';
import {
  JobStore,
  NewVoiceJob,
  OwnerHistoryUnsupportedError,
  VoiceJob,
} from '../jobs/job-store.js';
import { RESULT_AUDIO_TTL_MS } from '../config/voice-constants.js';

const HOUR = 60 * 60 * 1000;

describe('HistoryService (#118)', () => {
  let store: InMemoryJobStore;
  let storage: {
    getDownloadUrl: ReturnType<typeof vi.fn>;
    deleteFile: ReturnType<typeof vi.fn>;
  };
  let history: HistoryService;

  beforeEach(() => {
    store = new InMemoryJobStore();
    storage = {
      getDownloadUrl: vi.fn(async (key: string) => ({
        downloadUrl: `https://signed.example/${key}`,
        expiresAt: '2026-12-06T12:15:00.000Z',
      })),
      deleteFile: vi.fn().mockResolvedValue(undefined),
    };
    history = new HistoryService(
      new DatabaseService(store),
      storage as unknown as StorageService
    );
  });

  async function job(
    input: Partial<NewVoiceJob>,
    patch: Partial<VoiceJob> = {}
  ): Promise<VoiceJob> {
    const created = await store.create({
      voiceSampleFile: 'uploads/a.wav',
      transcription: 'Hello there',
      ...input,
    });
    return (await store.update(created.id, patch))!;
  }

  describe('list', () => {
    it('shows only the caller’s jobs with their status, text and backend', async () => {
      const now = Date.now();
      const done = await job(
        { ownerSub: 'sub-a', transcription: '\n  First line here  \nSecond line', backend: 'gpu' },
        { status: 'completed', outputFile: 'results/done.wav', completedAt: new Date(now - HOUR) }
      );
      const failed = await job(
        { ownerSub: 'sub-a' },
        { status: 'failed', error: 'The sample was silent', completedAt: new Date(now) }
      );
      await job({ ownerSub: 'sub-b' }, { status: 'completed', outputFile: 'results/b.wav' });
      await job({}, { status: 'completed', outputFile: 'results/anon.wav' });

      const page = await history.list('sub-a', { limit: 20 }, now);

      expect(page.entries.map((entry) => entry.jobId).sort()).toEqual(
        [done.id, failed.id].sort()
      );
      const doneEntry = page.entries.find((entry) => entry.jobId === done.id)!;
      expect(doneEntry).toMatchObject({
        status: 'completed',
        textLength: '\n  First line here  \nSecond line'.length,
        firstLine: 'First line here',
        backend: 'gpu',
        downloadUrl: 'https://signed.example/results/done.wav',
        downloadExpiresAt: '2026-12-06T12:15:00.000Z',
        audioExpired: false,
      });
      expect(doneEntry.minutesCharged).toBeUndefined();
      const failedEntry = page.entries.find((entry) => entry.jobId === failed.id)!;
      expect(failedEntry).toMatchObject({
        status: 'failed',
        // The raw worker error stays in logs and admin views (#132).
        error: 'Something went wrong generating your audio. Please try again.',
        backend: 'cpu',
        audioExpired: false,
      });
      expect(failedEntry.downloadUrl).toBeUndefined();
    });

    it('lists an enhancement job with its kind, settings and file name (#162)', async () => {
      const now = Date.now();
      const enhancement = {
        mode: 'denoise' as const,
        durationSeconds: 61.2,
        creditRate: 0.25,
        sampleRate: 48000,
        outputFormat: 'wav' as const,
      };
      const done = await job(
        {
          ownerSub: 'sub-a',
          kind: 'enhance',
          transcription: undefined,
          enhancement: { ...enhancement, fileName: 'interview.wav' },
        },
        { status: 'completed', outputFile: 'results/clean.wav', completedAt: new Date(now) }
      );
      const tooLong = await job(
        { ownerSub: 'sub-a', kind: 'enhance', transcription: undefined, enhancement },
        {
          status: 'failed',
          error: 'RecordingTooLongError: The recording is 400.0 s long',
          completedAt: new Date(now),
        }
      );

      const page = await history.list('sub-a', { limit: 20 }, now);

      expect(page.entries.find((entry) => entry.jobId === done.id)).toMatchObject({
        kind: 'enhance',
        enhancement: { mode: 'denoise', durationSeconds: 61.2, fileName: 'interview.wav' },
        textLength: 0,
        firstLine: '',
        downloadUrl: 'https://signed.example/results/clean.wav',
      });
      const failed = page.entries.find((entry) => entry.jobId === tooLong.id);
      expect(failed).toMatchObject({ kind: 'enhance', textLength: 0 });
      expect(failed?.enhancement).toEqual({ mode: 'denoise', durationSeconds: 61.2 });
      expect(failed?.error).toMatch(/longer than your browser reported/);
    });

    it('marks audio expired 24 hours after completion, with no link', async () => {
      const now = Date.now();
      const old = await job(
        { ownerSub: 'sub-a' },
        {
          status: 'completed',
          outputFile: 'results/old.wav',
          completedAt: new Date(now - RESULT_AUDIO_TTL_MS),
        }
      );

      const [entry] = (await history.list('sub-a', { limit: 20 }, now)).entries;

      expect(entry).toMatchObject({ jobId: old.id, audioExpired: true });
      expect(entry!.downloadUrl).toBeUndefined();
      expect(storage.getDownloadUrl).not.toHaveBeenCalled();
    });

    it('still lists the entry when signing a link fails', async () => {
      storage.getDownloadUrl.mockRejectedValue(new Error('AccessDenied'));
      await job(
        { ownerSub: 'sub-a' },
        { status: 'completed', outputFile: 'results/x.wav', completedAt: new Date() }
      );

      const [entry] = (await history.list('sub-a', { limit: 20 })).entries;

      expect(entry!.downloadUrl).toBeUndefined();
      expect(entry!.audioExpired).toBe(false);
    });

    it('reports minutesCharged only once the credits settled (#115)', async () => {
      await job({ ownerSub: 'sub-a', credits: { reservedSeconds: 120, chargedSeconds: 95 } });
      const [entry] = (await history.list('sub-a', { limit: 20 })).entries;
      expect(entry!.minutesCharged).toBe(1.58);
    });

    it('shows the accepted voice consent: version and time, never the IP hash (#119)', async () => {
      await job({
        ownerSub: 'sub-a',
        voiceConsent: {
          version: 'consent-v1',
          acceptedAt: '2026-12-06T10:00:00.000Z',
          ownerSub: 'sub-a',
          webSessionId: 'a'.repeat(32),
          ipHash: 'f'.repeat(64),
        },
      });
      await job({ ownerSub: 'sub-a' });
      const { entries } = await history.list('sub-a', { limit: 20 });
      const withConsent = entries.find((entry) => entry.voiceConsent);
      const without = entries.find((entry) => !entry.voiceConsent);
      expect(withConsent!.voiceConsent).toEqual({
        version: 'consent-v1',
        acceptedAt: '2026-12-06T10:00:00.000Z',
      });
      expect(JSON.stringify(withConsent)).not.toContain('f'.repeat(64));
      expect(without!.voiceConsent).toBeUndefined();
    });

    it('leaves minutesCharged out while the credits are only reserved', async () => {
      await job({ ownerSub: 'sub-a', credits: { reservedSeconds: 120 } });
      const [entry] = (await history.list('sub-a', { limit: 20 })).entries;
      expect(entry!.minutesCharged).toBeUndefined();
    });

    it('pages with the store cursor and rejects a bad one with 400', async () => {
      for (let i = 0; i < 3; i += 1) await job({ ownerSub: 'sub-a' });

      const first = await history.list('sub-a', { limit: 2 });
      expect(first.entries).toHaveLength(2);
      const second = await history.list('sub-a', { limit: 2, cursor: first.nextCursor });
      expect(second.entries).toHaveLength(1);
      expect(second.nextCursor).toBeUndefined();

      await expect(
        history.list('sub-a', { limit: 2, cursor: 'bm9wZQ' })
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('answers 501 where the store has no owner index', async () => {
      const storeWithoutIndex = {
        listOwnerJobs: async () => {
          throw new OwnerHistoryUnsupportedError('test');
        },
      } as unknown as JobStore;
      const service = new HistoryService(
        new DatabaseService(storeWithoutIndex),
        storage as unknown as StorageService
      );
      await expect(service.list('sub-a', { limit: 20 })).rejects.toBeInstanceOf(
        NotImplementedException
      );
    });
  });

  describe('delete', () => {
    it('deletes the caller’s finished job and its result files', async () => {
      const done = await job(
        { ownerSub: 'sub-a' },
        {
          status: 'completed',
          outputFile: 'results/done.wav',
          partOutputs: { '0': 'results/part-0.wav' },
        }
      );

      await history.delete('sub-a', done.id);

      expect(storage.deleteFile).toHaveBeenCalledWith('results/done.wav');
      expect(storage.deleteFile).toHaveBeenCalledWith('results/part-0.wav');
      expect(await store.get(done.id)).toBeNull();
    });

    it('answers 404 for another user’s job and for an unknown ID, touching nothing', async () => {
      const theirs = await job(
        { ownerSub: 'sub-b' },
        { status: 'completed', outputFile: 'results/theirs.wav' }
      );
      const anonymous = await job({}, { status: 'completed', outputFile: 'results/anon.wav' });

      for (const id of [theirs.id, anonymous.id, 'f'.repeat(32)]) {
        await expect(history.delete('sub-a', id)).rejects.toBeInstanceOf(
          NotFoundException
        );
      }
      expect(storage.deleteFile).not.toHaveBeenCalled();
      expect(await store.get(theirs.id)).not.toBeNull();
    });

    it('refuses to delete a clone that is still running', async () => {
      const running = await job({ ownerSub: 'sub-a' }, { status: 'generating' });
      await expect(history.delete('sub-a', running.id)).rejects.toBeInstanceOf(
        ConflictException
      );
      expect(await store.get(running.id)).not.toBeNull();
    });

    it('keeps the entry when the file cannot be deleted, so the user can retry', async () => {
      storage.deleteFile.mockRejectedValue(new Error('SlowDown'));
      const done = await job(
        { ownerSub: 'sub-a' },
        { status: 'completed', outputFile: 'results/done.wav' }
      );

      await expect(history.delete('sub-a', done.id)).rejects.toBeInstanceOf(
        ServiceUnavailableException
      );
      expect(await store.get(done.id)).not.toBeNull();
    });
  });

  it('shortens long first lines', () => {
    expect(firstLine('x'.repeat(200))).toHaveLength(120);
    expect(firstLine('   ')).toBe('');
  });
});
