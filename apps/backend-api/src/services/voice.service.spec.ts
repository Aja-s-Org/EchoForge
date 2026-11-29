import { describe, it, expect, vi, beforeEach } from 'vitest';
import { VoiceService, wavDurationSeconds } from './voice.service';
import { StorageService } from './storage.service';
import { DatabaseService } from './database.service';
import { MetricsService } from './metrics.service';
import { CleanupService } from './cleanup.service';
import { VoiceInferenceService } from './voice-inference.service';
import { InMemoryJobStore } from '../jobs/in-memory-job-store';
import { InMemoryCloneJobQueue } from '../jobs/job-queue';
import { JobQueueService } from '../jobs/job-queue.service';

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
      fileExists: vi.fn(async (key: string) => key === request.voiceSampleFile),
      downloadFile: vi.fn(async () => wavFile(24000, 1000)),
      uploadFile: vi.fn().mockResolvedValue(undefined),
    } as unknown as StorageService;
    voiceInference = {
      clone: vi.fn().mockResolvedValue({ audio: wavFile(24000, 48000) }),
    } as unknown as VoiceInferenceService;

    voiceService = new VoiceService(
      storageService,
      databaseService,
      new MetricsService(databaseService),
      { cleanupOldJobs: vi.fn().mockResolvedValue(0) } as unknown as CleanupService,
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

  it('returns 202 data even when publishing fails and leaves the job for the sweep', async () => {
    queue.failuresRemaining = 1;

    const result = await voiceService.cloneVoice(request);

    expect(result).toEqual({ jobId: result.jobId, status: 'queued', estimatedTime: 30 });
    expect((await store.get(result.jobId))!.lastQueuedPublishAt).toBeUndefined();
  });

  it('rejects a missing sample or an over-long transcription', async () => {
    await expect(
      voiceService.cloneVoice({ ...request, voiceSampleFile: 'uploads/missing.wav' })
    ).rejects.toThrow('Voice sample file not found');
    await expect(
      voiceService.cloneVoice({ ...request, transcription: 'a'.repeat(6000) })
    ).rejects.toThrow('Transcription too long');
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
    expect(status.progress).toEqual({ stage: 'generating', current: 2, total: 5 });
  });

  it('downloads a completed result and rejects incomplete or unknown jobs', async () => {
    const completed = await store.create(request);
    await store.update(completed.id, {
      status: 'completed',
      outputFile: 'voice_results/result.wav',
    });
    const result = wavFile(24000, 100);
    vi.mocked(storageService.downloadFile).mockResolvedValue(result);

    await expect(voiceService.downloadResult(completed.id)).resolves.toEqual(result);
    await expect(voiceService.downloadResult('0'.repeat(32))).rejects.toThrow('Job not found');

    const queued = await store.create({ ...request });
    await expect(voiceService.downloadResult(queued.id)).rejects.toThrow('Job not completed');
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
