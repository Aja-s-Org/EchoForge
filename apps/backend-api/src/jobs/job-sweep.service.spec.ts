import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryJobStore } from './in-memory-job-store';
import { InMemoryCloneJobQueue } from './job-queue';
import { JobQueueService } from './job-queue.service';
import { JobSweepService } from './job-sweep.service';

const newJob = {
  voiceSampleFile: 'uploads/sample.wav',
  transcription: 'Hello',
};

describe('JobSweepService', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('fails stale runs, requeues expired leases, republishes stale queued jobs and frees terminal slots', async () => {
    const store = new InMemoryJobStore();
    const queue = new InMemoryCloneJobQueue();
    const stopTasks = vi.fn().mockResolvedValue(undefined);
    const sweep = new JobSweepService(store, new JobQueueService(queue, store), { launch: vi.fn(), stopTasks });

    const stale = await store.create({
      ...newJob,
      status: 'running',
      heartbeatAt: new Date(Date.now() - 10 * 60 * 1000),
    });
    const expired = await store.create({
      ...newJob,
      status: 'dispatched',
      leaseUntil: new Date(Date.now() - 1000),
    });
    const staleQueued = await store.create({
      ...newJob,
      lastQueuedPublishAt: new Date(Date.now() - 40 * 60 * 1000),
    });
    const terminal = await store.create(newJob);
    await store.reserveDispatch({
      jobId: terminal.id,
      maxConcurrent: 4,
      leaseUntil: new Date(Date.now() + 60_000),
    });
    await store.update(terminal.id, { status: 'completed' });
    const deleted = await store.create(newJob);
    await store.reserveDispatch({
      jobId: deleted.id,
      maxConcurrent: 4,
      leaseUntil: new Date(Date.now() + 60_000),
    });
    await store.delete(deleted.id);

    const summary = await sweep.run();

    expect(summary).toEqual({
      failedStaleRunning: 1,
      requeuedExpired: 1,
      republishedQueued: 1,
      freedTerminalSlots: 2,
      gpuFallbacks: 0,
      settledCredits: 0,
    });
    expect((await store.get(stale.id))!.error).toBe('Job heartbeat timed out');
    expect((await store.get(expired.id))!.status).toBe('queued');
    expect(
      (await store.get(staleQueued.id))!.lastQueuedPublishAt
    ).toBeDefined();
    expect(queue.published.sort()).toEqual([expired.id, staleQueued.id].sort());
    expect(stopTasks).toHaveBeenCalledTimes(2);
    expect(stopTasks.mock.calls.map((call) => call[0].id).sort()).toEqual(
      [stale.id, expired.id].sort()
    );
  });

  it('falls back a GPU task that stays pending beyond the scale-up timeout', async () => {
    vi.stubEnv('VOICE_GPU_SCALEUP_TIMEOUT_SECONDS', '60');
    const store = new InMemoryJobStore();
    const queue = new InMemoryCloneJobQueue();
    const now = new Date();
    const job = await store.create({
      ...newJob,
      backend: 'gpu',
      estimatedTime: 300,
      status: 'dispatched',
      dispatchedAt: new Date(now.getTime() - 120_000),
      leaseUntil: new Date(now.getTime() - 1_000),
      metadata: {
        ecsLaunch: { state: 'ready', taskArns: { '0': 'task-arn' } },
        gpuFallback: { estimatedTime: 900, partTexts: ['Hello'] },
      },
    });
    const launcher = {
      launch: vi.fn(),
      stopTasks: vi.fn().mockResolvedValue(undefined),
      gpuTaskState: vi.fn().mockResolvedValue('pending'),
    };
    const sweep = new JobSweepService(store, new JobQueueService(queue, store), launcher);

    const summary = await sweep.run();

    expect(summary.gpuFallbacks).toBe(1);
    expect(launcher.stopTasks).toHaveBeenCalledWith(expect.objectContaining({ id: job.id }));
    expect(queue.published).toContain(job.id);
    expect(await store.get(job.id)).toMatchObject({
      backend: 'cpu',
      estimatedTime: 900,
      partTexts: ['Hello'],
      status: 'queued',
    });
  });

  it('falls back a running GPU task that never claimed the job before the timeout', async () => {
    vi.stubEnv('VOICE_GPU_SCALEUP_TIMEOUT_SECONDS', '60');
    const store = new InMemoryJobStore();
    const queue = new InMemoryCloneJobQueue();
    const now = new Date();
    const job = await store.create({
      ...newJob,
      backend: 'gpu',
      estimatedTime: 300,
      status: 'dispatched',
      dispatchedAt: new Date(now.getTime() - 120_000),
      leaseUntil: new Date(now.getTime() - 1_000),
      metadata: {
        ecsLaunch: { state: 'ready', taskArns: { '0': 'task-arn' } },
        gpuFallback: { estimatedTime: 900 },
      },
    });
    const launcher = {
      launch: vi.fn(),
      stopTasks: vi.fn().mockResolvedValue(undefined),
      gpuTaskState: vi.fn().mockResolvedValue('running'),
    };
    const sweep = new JobSweepService(store, new JobQueueService(queue, store), launcher);

    const summary = await sweep.run();

    expect(summary.gpuFallbacks).toBe(1);
    expect(await store.get(job.id)).toMatchObject({
      backend: 'cpu',
      estimatedTime: 900,
      status: 'queued',
    });
  });
});
