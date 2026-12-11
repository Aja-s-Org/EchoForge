import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ForbiddenException,
  GoneException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import { creditDay } from '../credits/credit-math.js';
import { OWNED_VOICE_JOB_TTL_MS, VOICE_JOB_TTL_MS } from '../jobs/job-store.js';
import { VoiceService } from './voice.service.js';
import { StorageService } from './storage.service.js';
import { DatabaseService } from './database.service.js';
import { MetricsService } from './metrics.service.js';
import { InMemoryJobStore } from '../jobs/in-memory-job-store.js';
import { InMemoryCloneJobQueue } from '../jobs/job-queue.js';
import { JobQueueService } from '../jobs/job-queue.service.js';
import { RateLimitException } from '../auth/rate-limit.exception.js';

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
      getPlaybackUrl: vi.fn(async (key: string) => ({
        playbackUrl: `https://signed.example/play/${key.replace('voice_results/', '')}`,
        expiresAt: '2030-01-01T00:05:00.000Z',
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

    it('refuses a clone from a disabled account with 403 AccountDisabled (#117)', async () => {
      await store.setOwnerDisabled('sub-ada', true);
      const error = await service
        .cloneVoice(request, undefined, SID_A, 'sub-ada')
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ForbiddenException);
      expect((error as ForbiddenException).getResponse()).toMatchObject({
        code: 'AccountDisabled',
      });
      // An admin's exemptions don't help either.
      await expect(
        service.cloneVoice(request, undefined, SID_A, 'sub-ada', { admin: true }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(await store.list()).toEqual([]);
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

    it('lets an admin skip the tab’s limits and credits, still recording usage (#117)', async () => {
      vi.stubEnv('WEB_SESSION_MAX_CLONES_PER_HOUR', '1');
      vi.stubEnv('WEB_SESSION_MAX_ACTIVE_JOBS', '1');
      vi.stubEnv('VOICE_CREDITS_USER_DAILY_MINUTES', '0.1');
      const long = { ...request, transcription: 'A much longer script. '.repeat(20) };
      for (let index = 0; index < 3; index += 1) {
        await service.cloneVoice(long, undefined, SID_A, 'sub-root', { admin: true });
      }
      const [balance] = await store.getCreditBalances([
        `user:sub-root:${creditDay()}`,
      ]);
      expect(balance?.usedSeconds).toBeGreaterThan(6);
      expect(await store.countWebSessionClones(SID_A, new Date(0))).toBe(3);
    });

    it('does not treat a non-admin as an admin by default (#117)', async () => {
      vi.stubEnv('VOICE_CREDITS_USER_DAILY_MINUTES', '0.1');
      const long = { ...request, transcription: 'A much longer script. '.repeat(20) };
      await expect(
        service.cloneVoice(long, undefined, SID_A, 'sub-ada'),
      ).rejects.toMatchObject({ status: 402 });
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

  describe('credits and listen-only results (#115)', () => {
    const IP = '203.0.113.9';
    const day = () => creditDay(new Date());
    // 100 characters: an estimate of 10 seconds.
    const text = 'x'.repeat(100);
    const request = (sid: string, transcription = text) => ({
      voiceSampleFile: sampleKey(sid),
      transcription,
    });
    const balances = (...ids: string[]) =>
      store.getCreditBalances(ids).then((list) => list.map((b) => b.usedSeconds));

    async function complete(jobId: string): Promise<void> {
      await store.update(jobId, {
        status: 'completed',
        outputFile: `voice_results/${jobId}.wav`,
        completedAt: new Date(),
      });
    }

    it('reserves an anonymous clone from its session and its IP', async () => {
      const result = await service.cloneVoice(request(SID_A), IP, SID_A);

      expect((await store.get(result.jobId))?.credits).toEqual({ reservedSeconds: 10 });
      expect(await balances(`session:${SID_A}`, `ip:${IP}:${day()}`)).toEqual([10, 10]);
    });

    it('adds the sample-cleanup quote to the clone reservation (#163)', async () => {
      const result = await service.cloneVoice(
        {
          ...request(SID_A),
          sampleCleanup: 'denoise',
          sampleDurationSeconds: 8,
        },
        IP,
        SID_A,
      );
      expect((await store.get(result.jobId))?.credits).toEqual({
        reservedSeconds: 12,
      });
      expect((await store.get(result.jobId))?.sampleCleanup).toEqual({
        mode: 'denoise',
        durationSeconds: 8,
        creditRate: 0.25,
        creditSeconds: 2,
      });
      expect(await balances(`session:${SID_A}`, `ip:${IP}:${day()}`)).toEqual([
        12,
        12,
      ]);
    });

    it('reserves a signed-in clone from the account’s day', async () => {
      await service.cloneVoice(request(SID_A), IP, SID_A, 'sub-ada');

      expect(await balances(`user:sub-ada:${day()}`, `ip:${IP}:${day()}`)).toEqual([10, 0]);
    });

    it('refuses with 402 and the balance once the estimate exceeds it', async () => {
      vi.stubEnv('VOICE_CREDITS_USER_DAILY_MINUTES', '0.25'); // 15 seconds
      await service.cloneVoice(request(SID_A), IP, SID_A, 'sub-ada');

      const error = await service
        .cloneVoice(request(SID_A), IP, SID_A, 'sub-ada')
        .catch((reason: unknown) => reason);

      expect(error).toBeInstanceOf(HttpException);
      expect((error as HttpException).getStatus()).toBe(402);
      expect((error as HttpException).getResponse()).toMatchObject({
        code: 'InsufficientCredits',
        scope: 'account',
        estimateSeconds: 10,
        remainingSeconds: 5,
        allowanceSeconds: 15,
      });
      expect(await balances(`user:sub-ada:${day()}`)).toEqual([10]);
    });

    it('does not reset the anonymous allowance for a new tab from the same IP', async () => {
      vi.stubEnv('VOICE_CREDITS_ANONYMOUS_MINUTES', '0.25');
      await service.cloneVoice(request(SID_A), IP, SID_A);

      await expect(service.cloneVoice(request(SID_B), IP, SID_B)).rejects.toMatchObject({
        status: 402,
      });
      // Another IP's new tab is unaffected.
      await expect(
        service.cloneVoice(request(SID_B), '198.51.100.1', SID_B),
      ).resolves.toMatchObject({ status: 'queued' });
    });

    it('counts IPv6 visitors per /64, so a new address in it does not reset the cap', async () => {
      vi.stubEnv('VOICE_CREDITS_ANONYMOUS_MINUTES', '0.25');
      await service.cloneVoice(request(SID_A), '2001:db8:1:2::a', SID_A);

      await expect(
        service.cloneVoice(request(SID_B), '2001:db8:1:2::b', SID_B),
      ).rejects.toMatchObject({ status: 402 });
      expect(await balances(`ip:2001:db8:1:2::/64:${day()}`)).toEqual([10]);
    });

    it('refuses a CJK script whose audio would exceed the anonymous allowance', async () => {
      // 3,000 characters at 0.282 s each is ~14 minutes, not ~4.7.
      await expect(
        service.cloneVoice(request(SID_A, '你'.repeat(3000)), IP, SID_A),
      ).rejects.toMatchObject({ status: 402 });
      expect(await balances(`session:${SID_A}`)).toEqual([0]);
    });

    it('charges the claiming account for a submit that lands after the tab was claimed', async () => {
      await store.claimWebSession({
        webSessionId: SID_A,
        ownerSub: 'sub-ada',
        sessionAccountId: `session:${SID_A}`,
        sessionExpiresAt: new Date(Date.now() + 86_400_000),
        ownerAccount: {
          id: `user:sub-ada:${day()}`,
          allowanceSeconds: 900,
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      });

      // The request was authenticated as anonymous before the login.
      const result = await service.cloneVoice(request(SID_A), IP, SID_A);

      const job = await store.get(result.jobId);
      expect(job?.ownerSub).toBe('sub-ada');
      expect(job?.credits).toEqual({ reservedSeconds: 10 });
      expect(
        await balances(`user:sub-ada:${day()}`, `session:${SID_A}`, `ip:${IP}:${day()}`),
      ).toEqual([10, 0, 0]);
    });

    it('leaves API-key clients without credits', async () => {
      const result = await service.cloneVoice(
        { voiceSampleFile: 'uploads/1234567890-audio.wav', transcription: text },
        IP,
      );

      expect((await store.get(result.jobId))?.credits).toBeUndefined();
      expect(await balances(`ip:${IP}:${day()}`)).toEqual([0]);
      await complete(result.jobId);
      const status = await service.getJobStatus(result.jobId);
      expect(status.downloadable).toBe(true);
      expect(status.downloadUrl).toBeDefined();
      await expect(service.getResultDownload(result.jobId)).resolves.toMatchObject({
        downloadUrl: expect.any(String),
      });
    });

    it('gives an anonymous visitor a playback link and no download link', async () => {
      const result = await service.cloneVoice(request(SID_A), IP, SID_A);
      await complete(result.jobId);

      const status = await service.getJobStatus(result.jobId, SID_A);

      expect(status.downloadable).toBe(false);
      expect(status.downloadUrl).toBeUndefined();
      expect(status.playbackUrl).toBe(`https://signed.example/play/${result.jobId}.wav`);
      expect(status.playbackExpiresAt).toBeDefined();
      const refused = await service
        .getResultDownload(result.jobId, SID_A)
        .catch((reason: unknown) => reason);
      expect(refused).toBeInstanceOf(ForbiddenException);
      expect((refused as ForbiddenException).getResponse()).toMatchObject({
        code: 'SignUpToDownload',
      });
      await expect(service.getResultPlayback(result.jobId, SID_A)).resolves.toEqual({
        playbackUrl: `https://signed.example/play/${result.jobId}.wav`,
        expiresAt: '2030-01-01T00:05:00.000Z',
      });
    });

    it('lets the signed-in owner download, but not a different account', async () => {
      const result = await service.cloneVoice(request(SID_A), IP, SID_A, 'sub-ada');
      await complete(result.jobId);

      const owner = await service.getJobStatus(result.jobId, SID_A, 'sub-ada');
      expect(owner.downloadable).toBe(true);
      expect(owner.downloadUrl).toBeDefined();
      expect(owner.playbackUrl).toBeUndefined();

      const other = await service.getJobStatus(result.jobId, SID_A, 'sub-bob');
      expect(other.downloadable).toBe(false);
      await expect(
        service.getResultDownload(result.jobId, SID_A, 'sub-bob'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('keeps the old behaviour when credits are switched off', async () => {
      vi.stubEnv('VOICE_CREDITS_ENABLED', 'false');
      const result = await service.cloneVoice(request(SID_A), IP, SID_A);
      await complete(result.jobId);

      expect((await store.get(result.jobId))?.credits).toBeUndefined();
      const status = await service.getJobStatus(result.jobId, SID_A);
      expect(status.downloadable).toBe(true);
      expect(status.downloadUrl).toBeDefined();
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

  describe('enhancement (#162)', () => {
    const request = {
      audioFile: sampleKey(SID_A),
      mode: 'denoise' as const,
      durationSeconds: 61.2,
      sampleRate: 48000 as const,
      outputFormat: 'wav' as const,
    };

    it('creates an enhancement job, reserves credits per second and queues it', async () => {
      vi.stubEnv('VOICE_ENHANCE_DENOISE_CREDIT_RATE', '0.5');
      const result = await service.enhanceVoice(request, '203.0.113.9', SID_A, 'sub-ada');

      expect(result).toMatchObject({ status: 'queued', creditSeconds: 31 });
      expect(result.estimatedTime).toBe(Math.ceil(90 + 61.2 * 0.075));
      const job = (await store.get(result.jobId))!;
      expect(job.kind).toBe('enhance');
      expect(job.transcription).toBeUndefined();
      expect(job.enhancement).toEqual({
        mode: 'denoise',
        durationSeconds: 61.2,
        creditRate: 0.5,
        sampleRate: 48000,
        outputFormat: 'wav',
        fileName: 'audio.wav',
      });
      expect(job.credits).toEqual({ reservedSeconds: 31 });
      expect(job.ownerSub).toBe('sub-ada');
      expect(job.voiceConsentExempt).toBeUndefined();
    });

    it('refuses a recording longer than the deployment allows, before touching storage', async () => {
      vi.stubEnv('VOICE_ENHANCE_MAX_PROCESSING_SECONDS', '4');
      await expect(service.enhanceVoice(request, undefined, SID_A)).rejects.toThrow(
        /longest this deployment enhances is 53 s/,
      );
      expect(await store.list()).toEqual([]);
    });

    describe('a recording over the CPU limit (#204)', () => {
      // remove_music: the CPU takes 300 s of recording, and 301 s is an
      // estimated 2,197 s there, under the 4,500 s routing threshold.
      const long = { ...request, mode: 'remove_music' as const, durationSeconds: 301 };

      it('runs it on the GPU as a GPU-only job when routing is on', async () => {
        vi.stubEnv('VOICE_GPU_THRESHOLD_SECONDS', '4500');
        const result = await service.enhanceVoice(long);

        expect(result.estimatedTime).toBe(Math.ceil(280 + 301 * 0.12));
        const job = (await store.get(result.jobId))!;
        expect(job.backend).toBe('gpu');
        expect(job.metadata).toEqual({ gpuFallback: { gpuOnly: true } });
      });

      it('keeps a CPU fallback for a GPU job the CPU could also take', async () => {
        vi.stubEnv('VOICE_GPU_THRESHOLD_SECONDS', '300');
        const result = await service.enhanceVoice({ ...long, durationSeconds: 60 });

        const job = (await store.get(result.jobId))!;
        expect(job.backend).toBe('gpu');
        expect(job.metadata).toEqual({ gpuFallback: { estimatedTime: 90 + 60 * 7 } });
      });

      it('refuses it with the CPU limit when routing is off', async () => {
        await expect(service.enhanceVoice(long)).rejects.toThrow(
          /longest this deployment enhances is 300 s/,
        );
        expect(await store.list()).toEqual([]);
      });
    });

    it('refuses another tab’s upload with 404', async () => {
      await expect(
        service.enhanceVoice({ ...request, audioFile: sampleKey(SID_B) }, undefined, SID_A),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('says "enhancement" when credits run out', async () => {
      vi.stubEnv('VOICE_ENHANCE_DENOISE_CREDIT_RATE', '10');
      const error = await service
        .enhanceVoice(request, undefined, SID_A)
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(HttpException);
      expect((error as HttpException).getStatus()).toBe(402);
      expect(JSON.stringify((error as HttpException).getResponse())).toContain(
        'This enhancement needs',
      );
    });

    it('marks API-key and admin jobs like clones, so the notifier treats them the same', async () => {
      const apiKey = await service.enhanceVoice({ ...request, audioFile: 'uploads/1-a.wav' });
      expect((await store.get(apiKey.jobId))?.voiceConsentExempt).toBe('api-key');
      expect((await store.get(apiKey.jobId))?.credits).toBeUndefined();
      const admin = await service.enhanceVoice(request, undefined, SID_A, 'sub-root', {
        admin: true,
      });
      expect((await store.get(admin.jobId))?.voiceConsentExempt).toBe('admin');
    });

    it('reports the kind, settings and a link to the original in the status', async () => {
      const result = await service.enhanceVoice(request, undefined, SID_A);
      const status = await service.getJobStatus(result.jobId, SID_A);
      expect(status.kind).toBe('enhance');
      expect(status.enhancement).toEqual({
        mode: 'denoise',
        durationSeconds: 61.2,
        sampleRate: 48000,
        fileName: 'audio.wav',
      });
      expect(status.originalPlaybackUrl).toBe(
        `https://signed.example/play/${sampleKey(SID_A)}`,
      );
    });

    it('never shows another tab the status or its original recording', async () => {
      const result = await service.enhanceVoice(request, undefined, SID_A);
      await expect(service.getJobStatus(result.jobId, SID_B)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    describe('original playback link', () => {
      it('signs a fresh listen-only link for the tab that started the job', async () => {
        const result = await service.enhanceVoice(request, undefined, SID_A);
        await expect(service.getOriginalPlayback(result.jobId, SID_A)).resolves.toEqual({
          playbackUrl: `https://signed.example/play/${sampleKey(SID_A)}`,
          expiresAt: '2030-01-01T00:05:00.000Z',
        });
        // API-key callers (no web session) may read any job.
        await expect(service.getOriginalPlayback(result.jobId)).resolves.toMatchObject({
          playbackUrl: expect.any(String),
        });
      });

      it('answers 404 to another tab, and for a clone', async () => {
        const result = await service.enhanceVoice(request, undefined, SID_A);
        await expect(service.getOriginalPlayback(result.jobId, SID_B)).rejects.toBeInstanceOf(
          NotFoundException,
        );
        const clone = await service.cloneVoice(
          { voiceSampleFile: sampleKey(SID_A), transcription: 'Hello there.', language: 'en' },
          undefined,
          SID_A,
        );
        await expect(service.getOriginalPlayback(clone.jobId, SID_A)).rejects.toBeInstanceOf(
          NotFoundException,
        );
        await expect(service.getOriginalPlayback('f'.repeat(32), SID_A)).rejects.toBeInstanceOf(
          NotFoundException,
        );
      });

      it('answers 410 once the upload has been deleted, and the status drops the link', async () => {
        const result = await service.enhanceVoice(request, undefined, SID_A);
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
          vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
          await expect(
            service.getOriginalPlayback(result.jobId, SID_A),
          ).rejects.toBeInstanceOf(GoneException);
          const status = await service.getJobStatus(result.jobId, SID_A);
          expect(status.originalPlaybackUrl).toBeUndefined();
        } finally {
          vi.useRealTimers();
        }
      });
    });

    it('tells the web a too-long recording needs converting (#162)', async () => {
      const result = await service.enhanceVoice(request, undefined, SID_A);
      await store.update(result.jobId, {
        status: 'failed',
        error: 'RecordingTooLongError: The recording is 400.0 s long, more than the 65.3 s this job allows',
      });
      const status = await service.getJobStatus(result.jobId, SID_A);
      expect(status.error).toMatch(/longer than your browser reported/);
      // API-key callers still get the raw error.
      expect((await service.getJobStatus(result.jobId)).error).toMatch(/^RecordingTooLongError/);
    });
  });
});
