import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GoneException, NotFoundException } from '@nestjs/common';
import { OWNED_VOICE_JOB_TTL_MS, VOICE_JOB_TTL_MS } from '../jobs/job-store';
import { VoiceService } from './voice.service';
import { StorageService } from './storage.service';
import { DatabaseService } from './database.service';
import { MetricsService } from './metrics.service';
import { InMemoryJobStore } from '../jobs/in-memory-job-store';
import { InMemoryCloneJobQueue } from '../jobs/job-queue';
import { JobQueueService } from '../jobs/job-queue.service';
import { RateLimitException } from '../auth/rate-limit.exception';

const SID_A = 'a'.repeat(32);
const SID_B = 'b'.repeat(32);

function sampleKey(sid: string): string {
  return `uploads/${sid}/1234567890-audio.wav`;
}

describe('VoiceService web sessions', () => {
  let service: VoiceService;
  let store: InMemoryJobStore;

  beforeEach(() => {
    vi.stubEnv('WEB_SESSION_MAX_ACTIVE_JOBS', '10');
    vi.stubEnv('WEB_SESSION_MAX_CLONES_PER_HOUR', '10');
    store = new InMemoryJobStore();
    const databaseService = new DatabaseService(store);
    const queue = new InMemoryCloneJobQueue();
    const storageService = {
      getObjectMetadata: vi.fn(async () => ({
        size: 1024,
        contentType: 'audio/wav',
      })),
      getDownloadUrl: vi.fn(async (_key: string, jobId: string) => ({
        downloadUrl: `https://signed.example/${jobId}.wav`,
        expiresAt: '2030-01-01T00:00:00.000Z',
      })),
    } as unknown as StorageService;
    service = new VoiceService(
      storageService,
      databaseService,
      new MetricsService(databaseService),
      new JobQueueService(queue, store),
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('records the session ID on a job created with a web token', async () => {
    const result = await service.cloneVoice(
      {
        voiceSampleFile: sampleKey(SID_A),
        transcription: 'Hello, this is a test.',
      },
      undefined,
      SID_A,
    );

    expect((await store.get(result.jobId))?.webSessionId).toBe(SID_A);
  });

  describe('account owner (#118)', () => {
    const request = {
      voiceSampleFile: sampleKey(SID_A),
      transcription: 'Hello, this is a test.',
    };

    it('records the owner and a 30-day record on a logged-in web clone', async () => {
      const result = await service.cloneVoice(request, undefined, SID_A, 'sub-ada');
      const job = (await store.get(result.jobId))!;

      expect(job.ownerSub).toBe('sub-ada');
      expect(job.webSessionId).toBe(SID_A);
      expect(job.expiresAt.getTime() - job.createdAt.getTime()).toBe(
        OWNED_VOICE_JOB_TTL_MS,
      );
    });

    it('keeps anonymous web clones unowned with a one-day record', async () => {
      const result = await service.cloneVoice(request, undefined, SID_A);
      const job = (await store.get(result.jobId))!;

      expect(job.ownerSub).toBeUndefined();
      expect(job.expiresAt.getTime() - job.createdAt.getTime()).toBe(VOICE_JOB_TTL_MS);
    });

    it('never gives an API-key clone (no web session) an owner', async () => {
      const result = await service.cloneVoice(
        { ...request, voiceSampleFile: 'uploads/1234567890-audio.wav' },
        undefined,
        undefined,
        'sub-ada',
      );
      const job = (await store.get(result.jobId))!;

      expect(job.ownerSub).toBeUndefined();
      expect(job.expiresAt.getTime() - job.createdAt.getTime()).toBe(VOICE_JOB_TTL_MS);
    });

    it('still applies the tab’s limits to a logged-in clone', async () => {
      vi.stubEnv('WEB_SESSION_MAX_CLONES_PER_HOUR', '1');
      await service.cloneVoice(request, undefined, SID_A, 'sub-ada');
      await expect(
        service.cloneVoice(request, undefined, SID_A, 'sub-ada'),
      ).rejects.toBeInstanceOf(RateLimitException);
    });

    it('stops handing out links for an owned job once its audio has expired', async () => {
      const result = await service.cloneVoice(request, undefined, SID_A, 'sub-ada');
      await store.update(result.jobId, {
        status: 'completed',
        outputFile: 'results/x.wav',
        completedAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
      });

      const status = await service.getJobStatus(result.jobId, SID_A);
      expect(status.downloadUrl).toBeUndefined();
      await expect(
        service.getResultDownload(result.jobId, SID_A),
      ).rejects.toBeInstanceOf(GoneException);
    });
  });

  it('refuses a sample uploaded by another session with 404', async () => {
    await expect(
      service.cloneVoice(
        {
          voiceSampleFile: sampleKey(SID_B),
          transcription: 'Hello, this is a test.',
        },
        undefined,
        SID_A,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(store.list()).resolves.toEqual([]);
  });

  it('returns 404 when another session polls or downloads a job', async () => {
    const result = await service.cloneVoice(
      {
        voiceSampleFile: sampleKey(SID_A),
        transcription: 'Hello, this is a test.',
      },
      undefined,
      SID_A,
    );
    await store.update(result.jobId, {
      status: 'completed',
      outputFile: `voice_results/${result.jobId}.wav`,
    });

    await expect(service.getJobStatus(result.jobId, SID_B)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(
      service.getResultDownload(result.jobId, SID_B),
    ).rejects.toBeInstanceOf(NotFoundException);

    // The owning tab and API-key callers still work.
    await expect(service.getJobStatus(result.jobId, SID_A)).resolves.toMatchObject({
      jobId: result.jobId,
    });
    await expect(service.getJobStatus(result.jobId)).resolves.toMatchObject({
      jobId: result.jobId,
    });
  });

  it('hides API-key jobs from web tokens', async () => {
    const result = await service.cloneVoice({
      voiceSampleFile: 'uploads/1234567890-audio.wav',
      transcription: 'Hello, this is a test.',
    });

    await expect(service.getJobStatus(result.jobId, SID_A)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('caps queued or running jobs per session with Retry-After 60', async () => {
    vi.stubEnv('WEB_SESSION_MAX_ACTIVE_JOBS', '1');
    const request = {
      voiceSampleFile: sampleKey(SID_A),
      transcription: 'Hello, this is a test.',
    };

    await expect(service.cloneVoice(request, undefined, SID_A)).resolves.toMatchObject({
      status: 'queued',
    });
    const error = await service
      .cloneVoice(request, undefined, SID_A)
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(RateLimitException);
    expect((error as RateLimitException).retryAfterSeconds).toBe(60);
  });

  it('caps clones per session per hour with Retry-After 3600', async () => {
    vi.stubEnv('WEB_SESSION_MAX_CLONES_PER_HOUR', '1');
    const request = {
      voiceSampleFile: sampleKey(SID_A),
      transcription: 'Hello, this is a test.',
    };

    await expect(service.cloneVoice(request, undefined, SID_A)).resolves.toMatchObject({
      status: 'queued',
    });
    const error = await service
      .cloneVoice(request, undefined, SID_A)
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(RateLimitException);
    expect((error as RateLimitException).retryAfterSeconds).toBe(3600);
  });
});
