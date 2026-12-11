import { beforeEach, describe, expect, it } from 'vitest';
import { InMemoryJobStore } from '../jobs/in-memory-job-store.js';
import { DatabaseService } from './database.service.js';

describe('DatabaseService', () => {
  let store: InMemoryJobStore;
  let database: DatabaseService;

  beforeEach(() => {
    store = new InMemoryJobStore();
    database = new DatabaseService(store);
  });

  it('backed by the job store rather than a process-local map', async () => {
    const created = await database.createJob({
      voiceSampleFile: 'uploads/1234567890-audio.wav',
      transcription: 'Hello, this is a test.',
      status: 'queued',
    });

    expect((await store.get(created.id))!.id).toBe(created.id);
    expect((await database.getJob(created.id))!.status).toBe('queued');

    // A second instance must not be able to claim the same job.
    expect(await database.claimJob(created.id, 'instance-a')).toBe(true);
    expect(await database.claimJob(created.id, 'instance-b')).toBe(false);
    expect((await store.get(created.id))!.status).toBe('running');

    await database.updateJob(created.id, { status: 'completed' });
    expect((await store.get(created.id))!.status).toBe('completed');

    expect(await database.listJobs({ status: 'completed' })).toHaveLength(1);
    expect(await database.deleteJob(created.id)).toBe(true);
    expect(await store.get(created.id)).toBeNull();
  });

  it('keeps enhancement jobs out of the clone performance figures (#162)', async () => {
    const finish = async (id: string, startMs: number, endMs: number) => {
      await database.updateJob(id, {
        status: 'completed',
        startedAt: new Date(startMs),
        completedAt: new Date(endMs),
      });
    };
    const base = Date.now() - 60_000;
    const clone = await database.createJob({
      voiceSampleFile: 'uploads/1234567890-audio.wav',
      transcription: 'Hello.',
      status: 'queued',
    });
    await finish(clone.id, base, base + 40_000);
    const enhance = await database.createJob({
      kind: 'enhance',
      voiceSampleFile: 'uploads/1234567890-noisy.wav',
      enhancement: {
        mode: 'denoise',
        durationSeconds: 30,
        creditRate: 1,
        sampleRate: 48000,
        outputFormat: 'wav',
      },
      status: 'queued',
    });
    await finish(enhance.id, base, base + 2_000);
    const failed = await database.createJob({
      kind: 'enhance',
      voiceSampleFile: 'uploads/1234567890-other.wav',
      enhancement: {
        mode: 'denoise',
        durationSeconds: 30,
        creditRate: 1,
        sampleRate: 48000,
        outputFormat: 'wav',
      },
      status: 'queued',
    });
    await database.updateJob(failed.id, { status: 'failed' });

    const stats = await database.getPerformanceStats(new Date(base - 60_000));

    expect(stats).toMatchObject({
      totalJobs: 1,
      completedJobs: 1,
      failedJobs: 0,
      averageProcessingTimeMs: 40_000,
      successRate: 100,
      enhancements: {
        totalJobs: 2,
        completedJobs: 1,
        failedJobs: 1,
        averageProcessingTimeMs: 2_000,
        successRate: 50,
      },
    });
  });
});
