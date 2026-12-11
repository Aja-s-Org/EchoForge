import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  BadRequestException,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { VoiceService, wavDurationSeconds } from './voice.service.js';
import { StorageService } from './storage.service.js';
import { DatabaseService } from './database.service.js';
import { MetricsService } from './metrics.service.js';
import { VoiceInferenceService } from './voice-inference.service.js';
import { InMemoryJobStore } from '../jobs/in-memory-job-store.js';
import { InMemoryCloneJobQueue } from '../jobs/job-queue.js';
import { JobQueueService } from '../jobs/job-queue.service.js';
import { estimateCloneSeconds } from '../config/clone-estimate.js';

/** A minimal 16-bit mono PCM WAV file. */
function wavFile(sampleRate: number, samples: number): Buffer {
  const dataSize = samples * 2;
  const wav = Buffer.alloc(44 + dataSize);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + dataSize, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(dataSize, 40);
  return wav;
}

const request = {
  voiceSampleFile: 'uploads/1234567890-audio.wav',
  transcription: 'Hello, this is a test.',
  language: 'en',
  speed: 1.0,
};

describe('VoiceService', () => {
  let voiceService: VoiceService;
  let storageService: StorageService;
  let databaseService: DatabaseService;
  let store: InMemoryJobStore;
  let queue: InMemoryCloneJobQueue;
  let voiceInference: VoiceInferenceService;

  beforeEach(() => {
    vi.clearAllMocks();
    store = new InMemoryJobStore();
    databaseService = new DatabaseService(store);
    queue = new InMemoryCloneJobQueue();
    storageService = {
      getObjectMetadata: vi.fn(async (key: string) =>
        key === request.voiceSampleFile
          ? { size: 1024, contentType: 'audio/wav' }
          : undefined
      ),
      getDownloadUrl: vi.fn(async (_key: string, jobId: string) => ({
        downloadUrl: `https://signed.example/${jobId}.wav`,
        expiresAt: '2030-01-01T00:00:00.000Z',
      })),
      uploadFile: vi.fn().mockResolvedValue(undefined),
    } as unknown as StorageService;
    voiceInference = {
      clone: vi.fn().mockResolvedValue({ audio: wavFile(24000, 48000) }),
    } as unknown as VoiceInferenceService;

    voiceService = new VoiceService(
      storageService,
      databaseService,
      new MetricsService(databaseService),
      new JobQueueService(queue, store)
    );
  });

  it('creates a queued job and publishes its ID', async () => {
    const result = await voiceService.cloneVoice(request);

    expect(result.jobId).toMatch(/^[a-f0-9]{32}$/);
    expect(result.status).toBe('queued');
    expect(queue.published).toEqual([result.jobId]);
    expect((await store.get(result.jobId))!.lastQueuedPublishAt).toBeInstanceOf(Date);
    expect(voiceInference.clone).not.toHaveBeenCalled();
  });

  it('quotes cleanup, keeps it on CPU and requires a measured sample duration (#163)', async () => {
    vi.stubEnv('VOICE_GPU_THRESHOLD_SECONDS', '1');
    const launcher = { hasWarmGpuCapacity: vi.fn().mockResolvedValue(true) };
    const service = new VoiceService(
      storageService,
      databaseService,
      new MetricsService(databaseService),
      new JobQueueService(queue, store),
      launcher,
    );

    try {
      await expect(
        service.cloneVoice({ ...request, sampleCleanup: 'denoise' }),
      ).rejects.toBeInstanceOf(BadRequestException);

      const response = await service.cloneVoice({
        ...request,
        sampleCleanup: 'denoise',
        sampleDurationSeconds: 30,
      });
      const job = await store.get(response.jobId);
      expect(job?.backend).toBeUndefined();
      expect(job?.sampleCleanup).toEqual({
        mode: 'denoise',
        durationSeconds: 10,
        creditRate: 0.25,
        creditSeconds: 3,
      });
      // Cleaning the first ten seconds adds 5 s, as measured on AWS (#175).
      expect(response.estimatedTime).toBe(estimateCloneSeconds(request.transcription.length) + 5);
      expect(launcher.hasWarmGpuCapacity).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('uses a warm GPU for short clones and stores the CPU fallback estimate', async () => {
    vi.stubEnv('VOICE_GPU_THRESHOLD_SECONDS', '2900');
    vi.stubEnv('VOICE_GPU_STARTUP_SECONDS', '300');
    vi.stubEnv('VOICE_GPU_SECONDS_PER_CHAR', '0.045');
    const launcher = { hasWarmGpuCapacity: vi.fn().mockResolvedValue(true) };
    const service = new VoiceService(
      storageService,
      databaseService,
      new MetricsService(databaseService),
      new JobQueueService(queue, store),
      launcher,
    );

    try {
      const response = await service.cloneVoice(request);
      const job = await store.get(response.jobId);

      expect(launcher.hasWarmGpuCapacity).toHaveBeenCalledOnce();
      expect(job).toMatchObject({
        backend: 'gpu',
        estimatedTime: response.estimatedTime,
        metadata: {
          gpuFallback: {
            estimatedTime: estimateCloneSeconds(request.transcription.length),
          },
        },
      });
      expect(response.estimatedTime).toBe(
        // A warm GPU skips start-up, and there is no transcription to add (#121).
        Math.ceil(request.transcription.length * 0.045),
      );
      expect((await service.getJobStatus(response.jobId)).estimatedTime).toBe(
        response.estimatedTime,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not offer CPU fallback when the CPU route rejects the text length', async () => {
    vi.stubEnv('VOICE_JOB_DEADLINE_SECONDS', '600');
    vi.stubEnv('VOICE_SPLIT_MAX_PARTS', '1');
    vi.stubEnv('VOICE_CLONE_STARTUP_SECONDS', '100');
    vi.stubEnv('VOICE_CLONE_SECONDS_PER_CHAR', '2');
    vi.stubEnv('VOICE_GPU_THRESHOLD_SECONDS', '200');
    vi.stubEnv('VOICE_GPU_STARTUP_SECONDS', '10');
    vi.stubEnv('VOICE_GPU_SECONDS_PER_CHAR', '0.1');

    try {
      const response = await voiceService.cloneVoice({
        ...request,
        transcription: 'x'.repeat(400),
      });
      const job = await store.get(response.jobId);

      expect(job?.backend).toBe('gpu');
      expect(job?.metadata?.['gpuFallback']).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('updates the visible estimate after a queued GPU job is rerouted to CPU', async () => {
    const job = await store.create({
      ...request,
      backend: 'gpu',
      estimatedTime: 300,
      metadata: {
        gpuFallback: { estimatedTime: 800, partTexts: ['Hello'] },
      },
    });
    expect(
      await store.rerouteQueuedJob({
        jobId: job.id,
        estimatedTime: 800,
        partTexts: ['Hello'],
        reason: 'GPU slots are full',
      }),
    ).toBe(true);

    await expect(voiceService.getJobStatus(job.id)).resolves.toMatchObject({
      status: 'queued',
      estimatedTime: 800,
    });
  });

  it('returns 202 data even when publishing fails and leaves the job for the sweep', async () => {
    queue.failuresRemaining = 1;

    const result = await voiceService.cloneVoice(request);

    expect(result).toEqual({
      jobId: result.jobId,
      status: 'queued',
      estimatedTime: estimateCloneSeconds(request.transcription.length),
    });
    expect((await store.get(result.jobId))!.lastQueuedPublishAt).toBeUndefined();
  });

  it('rejects a missing sample with 422 before queuing', async () => {
    await expect(
      voiceService.cloneVoice({ ...request, voiceSampleFile: 'uploads/missing.wav' })
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(queue.published).toEqual([]);
  });

  it('rejects an empty sample with 422 before queuing', async () => {
    vi.mocked(storageService.getObjectMetadata).mockResolvedValueOnce({
      size: 0,
      contentType: 'audio/wav',
    });

    await expect(voiceService.cloneVoice(request)).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
    expect(queue.published).toEqual([]);
  });

  it('rejects a sample over VOICE_SAMPLE_MAX_BYTES with 413 before queuing', async () => {
    vi.mocked(storageService.getObjectMetadata).mockResolvedValueOnce({
      size: 50 * 1024 * 1024 + 1,
      contentType: 'audio/wav',
    });

    await expect(voiceService.cloneVoice(request)).rejects.toBeInstanceOf(
      PayloadTooLargeException,
    );
    expect(queue.published).toEqual([]);
  });

  it('rejects an unsupported content type with 422 before queuing', async () => {
    vi.mocked(storageService.getObjectMetadata).mockResolvedValueOnce({
      size: 1024,
      contentType: 'application/json',
    });

    await expect(voiceService.cloneVoice(request)).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
    expect(queue.published).toEqual([]);
  });

  it('rejects an over-long transcription with 400', async () => {
    await expect(
      voiceService.cloneVoice({ ...request, transcription: 'a'.repeat(6000) })
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(queue.published).toEqual([]);
  });

  it('stores the sliders on the job, with defaults, and not the sample transcript (#121)', async () => {
    const tuned = await voiceService.cloneVoice({
      ...request,
      sampleTranscript: 'My voice.',
      expressiveness: 1.4,
      pacing: 0,
    });
    const tunedJob = (await store.get(tuned.jobId))!;
    expect(tunedJob).toMatchObject({ expressiveness: 1.4, pacing: 0 });
    expect(tunedJob.sampleTranscript).toBeUndefined();

    const plain = await voiceService.cloneVoice(request);
    expect(await store.get(plain.jobId)).toMatchObject({ expressiveness: 0.5, pacing: 0.5 });
  });

  it('bases estimatedTime on the text length', async () => {
    vi.stubEnv('VOICE_SPLIT_MAX_PARTS', '1');
    vi.stubEnv('VOICE_CLONE_STARTUP_SECONDS', '100');
    vi.stubEnv('VOICE_CLONE_SECONDS_PER_CHAR', '2');
    try {
      const short = await voiceService.cloneVoice(request);
      const long = await voiceService.cloneVoice({
        ...request,
        transcription: 'a'.repeat(1000),
      });
      expect(short.estimatedTime).toBe(100 + 2 * request.transcription.length);
      expect(long.estimatedTime).toBe(2100);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('rejects text it cannot finish before the job deadline with 400 and the limit', async () => {
    vi.stubEnv('VOICE_SPLIT_MAX_PARTS', '1');
    vi.stubEnv('VOICE_JOB_DEADLINE_SECONDS', '1000');
    vi.stubEnv('VOICE_CLONE_STARTUP_SECONDS', '100');
    vi.stubEnv('VOICE_CLONE_SECONDS_PER_CHAR', '1');
    try {
      // 1000 s * 0.9 safety - 100 s startup = 800 characters.
      const error = await voiceService
        .cloneVoice({ ...request, transcription: 'a'.repeat(801) })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as Error).message).toContain('800 characters');
      expect((error as Error).message).not.toContain('sampleTranscript');
      expect(storageService.getObjectMetadata).not.toHaveBeenCalled();
      expect(queue.published).toEqual([]);

      await expect(
        voiceService.cloneVoice({ ...request, transcription: 'a'.repeat(800) }),
      ).resolves.toMatchObject({ status: 'queued' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('routes long texts to the GPU and records the backend on the job (#52)', async () => {
    vi.stubEnv('VOICE_JOB_DEADLINE_SECONDS', '1000');
    vi.stubEnv('VOICE_CLONE_STARTUP_SECONDS', '100');
    vi.stubEnv('VOICE_CLONE_SECONDS_PER_CHAR', '1');
    vi.stubEnv('VOICE_GPU_THRESHOLD_SECONDS', '300');
    vi.stubEnv('VOICE_GPU_STARTUP_SECONDS', '200');
    vi.stubEnv('VOICE_GPU_SECONDS_PER_CHAR', '0.1');
    try {
      // CPU: 100 + 200 = 300 s, at the threshold, so it stays on CPU.
      const short = await voiceService.cloneVoice({
        ...request,
        transcription: 'a'.repeat(200),
      });
      expect(short.estimatedTime).toBe(300);
      expect((await store.get(short.jobId))!.backend).toBeUndefined();

      // 801 characters is over the CPU limit (800) but fine on the GPU.
      const long = await voiceService.cloneVoice({
        ...request,
        transcription: 'a'.repeat(801),
      });
      expect(long.estimatedTime).toBe(Math.ceil(200 + 80.1));
      expect((await store.get(long.jobId))!.backend).toBe('gpu');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('splits a text over the single-task limit into parts and reports them (#52)', async () => {
    vi.stubEnv('VOICE_JOB_DEADLINE_SECONDS', '1000');
    vi.stubEnv('VOICE_CLONE_STARTUP_SECONDS', '100');
    vi.stubEnv('VOICE_CLONE_SECONDS_PER_CHAR', '1');
    try {
      // One task can clone 800 characters; two parts of about 750 fit.
      const text = Array.from({ length: 94 }, () => 'Words in a row.').join(' ');
      const response = await voiceService.cloneVoice({
        ...request,
        transcription: text,
      });
      // Start-up, the longer part (with the imbalance allowance) and joining.
      expect(response.estimatedTime).toBe(Math.ceil(100 + (text.length / 2) * 1.15 + 30));
      const job = (await store.get(response.jobId))!;
      expect(job.partTexts).toHaveLength(2);
      expect(job.partTexts!.join(' ')).toBe(text);
      expect(job.backend).toBeUndefined();

      const status = await voiceService.getJobStatus(response.jobId);
      expect(status.parts).toEqual([
        { part: 0, stage: 'queued' },
        { part: 1, stage: 'queued' },
      ]);

      // Four parts of floor(900 - 130) = 770 characters, less the imbalance.
      const error = await voiceService
        .cloneVoice({ ...request, transcription: 'a '.repeat(1340) })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as Error).message).toContain('2678 characters');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reads dispatched status and progress from the store', async () => {
    const job = await store.create({ ...request, status: 'queued' });
    await store.reserveDispatch({
      jobId: job.id,
      maxConcurrent: 2,
      leaseUntil: new Date(Date.now() + 60_000),
    });
    await store.applyEvent({
      jobId: job.id,
      executionName: 'execution-1',
      seq: 1,
      type: 'running',
      at: new Date().toISOString(),
    });
    await store.claim(job.id, 'execution-1');
    await store.applyEvent({
      jobId: job.id,
      executionName: 'execution-1',
      seq: 2,
      type: 'generating',
      at: new Date().toISOString(),
      current: 2,
      total: 5,
    });

    const status = await voiceService.getJobStatus(job.id);

    expect(status.status).toBe('generating');
    // 10 for start-up, then 80 x 2/5 chunks (#132).
    expect(status.progress).toBe(42);
    // API-key callers also get the raw stage progress for debugging.
    expect(status.progressDetail).toEqual({ stage: 'generating', current: 2, total: 5 });
  });

  it('gives the web app one progress value and a friendly error, never parts (#132)', async () => {
    const sid = 'b'.repeat(32);
    const job = await store.create({
      ...request,
      webSessionId: sid,
      partTexts: ['One part.', 'Two part.'],
    });
    await store.update(job.id, {
      status: 'generating',
      parts: {
        '0': { stage: 'partCompleted', current: 4, total: 4, lastSeq: 6 },
        '1': { stage: 'generating', current: 2, total: 4, lastSeq: 4 },
      },
      progress: { stage: 'generating', current: 1, total: 2 },
    });

    const web = await voiceService.getJobStatus(job.id, sid);
    expect(web.progress).toBe(Math.floor(10 + 80 * (6 / 8)));
    expect(web).not.toHaveProperty('parts');
    expect(web).not.toHaveProperty('progressDetail');

    const admin = await voiceService.getJobStatus(job.id);
    expect(admin.progress).toBe(web.progress);
    expect(admin.parts).toEqual([
      { part: 0, stage: 'partCompleted', current: 4, total: 4 },
      { part: 1, stage: 'generating', current: 2, total: 4 },
    ]);

    await store.update(job.id, { status: 'failed', error: 'RuntimeError: worker crashed at /app/x.py' });
    const failed = await voiceService.getJobStatus(job.id, sid);
    expect(failed.error).toBe('Something went wrong generating your audio. Please try again.');
    expect(failed).not.toHaveProperty('progress');
    expect(failed).not.toHaveProperty('downloadUrl');
    expect((await voiceService.getJobStatus(job.id)).error).toBe(
      'RuntimeError: worker crashed at /app/x.py',
    );
  });

  it('returns a signed download URL for completed jobs and no outputFile', async () => {
    const completed = await store.create(request);
    await store.update(completed.id, {
      status: 'completed',
      outputFile: 'voice_results/result.wav',
    });

    const status = await voiceService.getJobStatus(completed.id);

    expect(status).toMatchObject({
      jobId: completed.id,
      status: 'completed',
      downloadUrl: `https://signed.example/${completed.id}.wav`,
      expiresAt: '2030-01-01T00:00:00.000Z',
    });
    expect(status).not.toHaveProperty('outputFile');
    expect(storageService.getDownloadUrl).toHaveBeenCalledWith(
      'voice_results/result.wav',
      completed.id,
    );
  });

  it('omits the download URL when signing fails during a status read', async () => {
    const completed = await store.create(request);
    await store.update(completed.id, {
      status: 'completed',
      outputFile: 'voice_results/result.wav',
    });
    vi.mocked(storageService.getDownloadUrl).mockRejectedValueOnce(
      new Error('S3 signing failed'),
    );

    const status = await voiceService.getJobStatus(completed.id);

    expect(status).toMatchObject({ jobId: completed.id, status: 'completed' });
    expect(status).not.toHaveProperty('downloadUrl');
    expect(status).not.toHaveProperty('expiresAt');
  });

  it('returns 503 when signing fails for a result download', async () => {
    const completed = await store.create(request);
    await store.update(completed.id, {
      status: 'completed',
      outputFile: 'voice_results/result.wav',
    });
    vi.mocked(storageService.getDownloadUrl).mockRejectedValueOnce(
      new Error('S3 signing failed'),
    );

    await expect(voiceService.getResultDownload(completed.id)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('returns a signed result download and rejects incomplete or unknown jobs', async () => {
    const completed = await store.create(request);
    await store.update(completed.id, {
      status: 'completed',
      outputFile: 'voice_results/result.wav',
    });

    await expect(voiceService.getResultDownload(completed.id)).resolves.toEqual({
      downloadUrl: `https://signed.example/${completed.id}.wav`,
      expiresAt: '2030-01-01T00:00:00.000Z',
    });
    await expect(voiceService.getResultDownload('0'.repeat(32))).rejects.toThrow(
      'Job not found',
    );

    const queued = await store.create({ ...request });
    await expect(voiceService.getResultDownload(queued.id)).rejects.toThrow(
      'Job not completed',
    );
  });

  it('does not expose an in-process queue length', async () => {
    await voiceService.cloneVoice(request);
    const stats = await voiceService.getQueueStats();

    expect(stats.queuedJobs).toBe(1);
    expect(stats).not.toHaveProperty('queueLength');
  });
});

describe('wavDurationSeconds', () => {
  it('reads duration from the fmt and data chunks', () => {
    expect(wavDurationSeconds(wavFile(24000, 36000))).toBe(1.5);
  });

  it('skips chunks before the data chunk', () => {
    const wav = wavFile(16000, 16000);
    const list = Buffer.alloc(8 + 4);
    list.write('LIST', 0, 'ascii');
    list.writeUInt32LE(4, 4);
    const withList = Buffer.concat([wav.subarray(0, 36), list, wav.subarray(36)]);
    expect(wavDurationSeconds(withList)).toBe(1);
  });

  it('returns undefined for data that is not WAV', () => {
    expect(wavDurationSeconds(Buffer.from('not a wav file'))).toBeUndefined();
    expect(wavDurationSeconds(Buffer.alloc(0))).toBeUndefined();
  });
});
