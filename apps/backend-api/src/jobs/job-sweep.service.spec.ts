import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryJobStore } from './in-memory-job-store.js';
import { InMemoryCloneJobQueue } from './job-queue.js';
import { JobQueueService } from './job-queue.service.js';
import { JobSweepService } from './job-sweep.service.js';
import { JobFailureCleanup, JobFailureCleanupMode } from './job-failure-cleanup.js';
import { VoiceJob } from './job-store.js';
import {
  CloneNotifier,
  InlineCloneFinishedHook,
  StreamCloneFinishedHook,
} from '../notifications/clone-notifier.js';

const newJob = {
  voiceSampleFile: 'uploads/sample.wav',
  transcription: 'Hello',
};

describe('JobSweepService', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('tells the notifier about each job it fails, inline or not at all on AWS (#120)', async () => {
    for (const mode of ['inline', 'stream'] as const) {
      const store = new InMemoryJobStore();
      const queue = new InMemoryCloneJobQueue();
      const notify = vi.fn().mockResolvedValue({ outcome: 'sent', retry: false });
      const notifier = {
        hook:
          mode === 'inline'
            ? new InlineCloneFinishedHook({ notify })
            : new StreamCloneFinishedHook(),
      } as unknown as CloneNotifier;
      const sweep = new JobSweepService(
        store,
        new JobQueueService(queue, store),
        { launch: vi.fn(), stopTasks: vi.fn() },
        new JobFailureCleanup(undefined, undefined, undefined, store, mode),
        notifier
      );
      const stale = await store.create({
        ...newJob,
        ownerSub: 'sub-1',
        estimatedTime: 900,
        status: 'running',
        heartbeatAt: new Date(Date.now() - 10 * 60 * 1000),
      });

      expect((await sweep.run()).failedStaleRunning).toBe(1);
      expect(notify.mock.calls).toEqual(mode === 'inline' ? [[stale.id]] : []);
    }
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
      failedStaleParts: 0,
      failedUnclaimedParts: 0,
      failedOverLimit: 0,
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

  it('fails a GPU-only enhancement whose GPU task misses the scale-up timeout (#186)', async () => {
    vi.stubEnv('VOICE_GPU_SCALEUP_TIMEOUT_SECONDS', '60');
    const store = new InMemoryJobStore();
    const queue = new InMemoryCloneJobQueue();
    const now = new Date();
    const job = await store.create({
      ...newJob,
      kind: 'enhance',
      backend: 'gpu',
      estimatedTime: 600,
      status: 'dispatched',
      dispatchedAt: new Date(now.getTime() - 120_000),
      leaseUntil: new Date(now.getTime() - 1_000),
      metadata: {
        ecsLaunch: { state: 'ready', taskArns: { '0': 'task-arn' } },
        gpuFallback: { gpuOnly: true },
      },
    });
    const launcher = {
      launch: vi.fn(),
      stopTasks: vi.fn().mockResolvedValue(undefined),
      gpuTaskState: vi.fn().mockResolvedValue('pending'),
    };
    const sweep = new JobSweepService(store, new JobQueueService(queue, store), launcher);

    const summary = await sweep.run();

    expect(summary.gpuFallbacks).toBe(0);
    expect(launcher.stopTasks).toHaveBeenCalledWith(expect.objectContaining({ id: job.id }));
    expect(queue.published).not.toContain(job.id);
    const failed = await store.get(job.id);
    expect(failed).toMatchObject({ status: 'failed', backend: 'gpu' });
    expect(failed!.error).toContain('GPU task exceeded the scale-up timeout');
    expect(failed!.error).toContain('too long for the CPU');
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

  describe('fail fast and clean up (#132)', () => {
    const SID = 'c'.repeat(32);
    const taskArns = { '0': 'arn:task/0', '1': 'arn:task/1', '2': 'arn:task/2' };

    /** A running three-part web clone holding 120 credit seconds. */
    async function runningSplit(store: InMemoryJobStore, patch: Partial<VoiceJob> = {}) {
      const now = Date.now();
      const result = await store.createWebSessionJob({
        voiceSampleFile: 'uploads/sample.wav',
        transcription: 'One. Two. Three.',
        partTexts: ['One.', 'Two.', 'Three.'],
        estimatedTime: 1200,
        webSessionId: SID,
        maxActiveJobs: 5,
        maxClonesPerHour: 5,
        clonesSince: new Date(0),
        creditReservation: {
          seconds: 120,
          accounts: [{ id: 'user:s:d', allowanceSeconds: 900, expiresAt: new Date(now + 86_400_000) }],
        },
      });
      if (result.outcome !== 'created') throw new Error(result.outcome);
      const id = result.job.id;
      await store.reserveDispatch({ jobId: id, maxConcurrent: 4, leaseUntil: new Date(now + 600_000) });
      await store.update(id, { metadata: { ecsLaunch: { state: 'ready', taskArns } } });
      expect(await store.claim(id, 'exec-1')).toBe(true);
      const at = (seconds: number) => new Date(now - seconds * 1000).toISOString();
      await store.update(id, {
        status: 'generating',
        heartbeatAt: new Date(now),
        partClaims: { '0': at(200), '1': at(200), '2': at(200) },
        partHeartbeats: { '0': at(5), '1': at(10), '2': at(15) },
        partOutputs: { '0': `voice_results/${id}-part0.wav` },
        ...patch,
      });
      return { id, at };
    }

    function harness(store: InMemoryJobStore, mode: JobFailureCleanupMode = 'inline') {
      const queue = new InMemoryCloneJobQueue();
      const launcher = { launch: vi.fn(), stopTasks: vi.fn().mockResolvedValue(undefined) };
      const storage = {
        listFiles: vi.fn(async (prefix: string) => [`${prefix}part0.wav`, `${prefix}1765000000000.wav`]),
        deleteFile: vi.fn().mockResolvedValue(undefined),
      };
      const cleanup = new JobFailureCleanup(launcher, storage, undefined, store, mode);
      const sweep = new JobSweepService(store, new JobQueueService(queue, store), launcher, cleanup);
      return { sweep, launcher, storage };
    }

    it('leaves a split clone whose parts all heartbeat alone', async () => {
      const store = new InMemoryJobStore();
      const { id } = await runningSplit(store);
      const { sweep, launcher } = harness(store);

      const summary = await sweep.run();

      expect(summary).toMatchObject({ failedStaleParts: 0, failedUnclaimedParts: 0, failedOverLimit: 0 });
      expect((await store.get(id))!.status).toBe('generating');
      expect(launcher.stopTasks).not.toHaveBeenCalled();
    });

    it('fails the job when one part goes stale while the others are healthy', async () => {
      const store = new InMemoryJobStore();
      const { id, at } = await runningSplit(store);
      await store.update(id, { partHeartbeats: { '0': at(5), '1': at(120), '2': at(15) } });
      const { sweep, launcher, storage } = harness(store);

      const summary = await sweep.run();

      expect(summary.failedStaleParts).toBe(1);
      expect(summary.failedStaleRunning).toBe(0);
      expect(await store.get(id)).toMatchObject({
        status: 'failed',
        error: 'Part 1 stopped sending heartbeats',
        credits: { reservedSeconds: 120, chargedSeconds: 0 },
      });
      // Every task of the job is stopped, and its files are deleted.
      expect(launcher.stopTasks).toHaveBeenCalledWith(
        expect.objectContaining({ id, metadata: { ecsLaunch: { state: 'ready', taskArns } } })
      );
      expect(storage.listFiles).toHaveBeenCalledWith(`voice_results/${id}-`);
      expect(storage.deleteFile.mock.calls.map((call) => call[0]).sort()).toEqual(
        [
          `voice_results/${id}-1765000000000.wav`,
          `voice_results/${id}-part0.wav`,
          `voice_results/${id}-part1.wav`,
          `voice_results/${id}-part2.wav`,
        ].sort()
      );
      // The credit hold is refunded and the slot freed in the same write.
      expect((await store.getCreditBalances(['user:s:d']))[0]?.usedSeconds).toBe(0);
      expect(await store.releaseTerminalSlots()).toBe(0);
    });

    it('leaves cleanup to the jobs table stream on AWS', async () => {
      const store = new InMemoryJobStore();
      const { id, at } = await runningSplit(store);
      await store.update(id, { partHeartbeats: { '0': at(5), '1': at(120), '2': at(15) } });
      const { sweep, launcher, storage } = harness(store, 'stream');

      expect((await sweep.run()).failedStaleParts).toBe(1);
      expect((await store.get(id))!.status).toBe('failed');
      // The stream record of this write triggers cleanup, not the sweep.
      expect(launcher.stopTasks).not.toHaveBeenCalled();
      expect(storage.deleteFile).not.toHaveBeenCalled();
    });

    it('does not fail a job whose parts claim just after the lease', async () => {
      const store = new InMemoryJobStore();
      const { id } = await runningSplit(store);
      const now = Date.now();
      const seconds = (value: number) => new Date(now - value * 1000).toISOString();
      // Lease ended 40 s ago, part 0 claimed 20 s later, part 1 20 s after
      // that (now), part 2 not yet: still inside the grace from part 0's claim.
      await store.update(id, {
        leaseUntil: new Date(now - 40_000),
        partClaims: { '0': seconds(20), '1': seconds(0) },
        partHeartbeats: { '0': seconds(20), '1': seconds(0) },
        partOutputs: undefined,
      });
      const { sweep, launcher } = harness(store);

      expect((await sweep.run()).failedUnclaimedParts).toBe(0);
      expect((await store.get(id))!.status).toBe('generating');
      expect(launcher.stopTasks).not.toHaveBeenCalled();
    });

    it('fails the job when a part never claims within the lease', async () => {
      const store = new InMemoryJobStore();
      const { id, at } = await runningSplit(store);
      await store.update(id, {
        partClaims: { '0': at(700), '2': at(700) },
        partHeartbeats: { '0': at(5), '2': at(5) },
        leaseUntil: new Date(Date.now() - 1000),
      });
      const { sweep, launcher } = harness(store);

      expect((await sweep.run()).failedUnclaimedParts).toBe(1);
      expect((await store.get(id))!.error).toBe('Part 1 never started before its launch lease ran out');
      expect(launcher.stopTasks).toHaveBeenCalledTimes(1);
    });

    it('fails a job still running well past its estimate (hard upper limit)', async () => {
      vi.stubEnv('VOICE_JOB_HARD_LIMIT_MARGIN_SECONDS', '60');
      const store = new InMemoryJobStore();
      // 1200 s estimate x 2 + 60 s margin = 2460 s.
      const { id } = await runningSplit(store, { startedAt: new Date(Date.now() - 2461_000) });
      const { sweep, launcher, storage } = harness(store);

      expect((await sweep.run()).failedOverLimit).toBe(1);
      expect((await store.get(id))!.error).toBe('Job did not finish within its hard limit of 2460 s');
      expect(launcher.stopTasks).toHaveBeenCalledTimes(1);
      expect(storage.deleteFile).toHaveBeenCalled();
      expect((await store.getCreditBalances(['user:s:d']))[0]?.usedSeconds).toBe(0);
    });

    it('cleans up after the job-heartbeat timeout too, and keeps going when cleanup fails', async () => {
      const store = new InMemoryJobStore();
      const { id } = await runningSplit(store, { heartbeatAt: new Date(Date.now() - 10 * 60_000) });
      const { sweep, launcher, storage } = harness(store);
      launcher.stopTasks.mockRejectedValue(new Error('ECS is down'));
      storage.listFiles.mockRejectedValue(new Error('S3 is down'));

      expect((await sweep.run()).failedStaleRunning).toBe(1);
      expect((await store.get(id))!.status).toBe('failed');
      // Without a listing it still deletes the files it knows about.
      expect(storage.deleteFile).toHaveBeenCalledWith(`voice_results/${id}-part2.wav`);
    });
  });
});
