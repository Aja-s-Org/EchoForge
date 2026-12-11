import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JobDispatcherService } from './job-dispatcher.service.js';
import { InMemoryJobStore } from './in-memory-job-store.js';
import { VoiceJobLauncher } from './job-launcher.js';

const newJob = {
  voiceSampleFile: 'uploads/sample.wav',
  transcription: 'Hello',
};

describe('JobDispatcherService', () => {
  const originalCap = process.env['VOICE_JOB_MAX_CONCURRENT'];
  const originalGpuCap = process.env['VOICE_GPU_MAX_CONCURRENT'];
  let store: InMemoryJobStore;
  let launcher: VoiceJobLauncher;
  let launch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    process.env['VOICE_JOB_MAX_CONCURRENT'] = '1';
    store = new InMemoryJobStore();
    launch = vi.fn().mockResolvedValue(undefined);
    launcher = { launch };
  });

  afterEach(() => {
    if (originalCap === undefined) delete process.env['VOICE_JOB_MAX_CONCURRENT'];
    else process.env['VOICE_JOB_MAX_CONCURRENT'] = originalCap;
    if (originalGpuCap === undefined) delete process.env['VOICE_GPU_MAX_CONCURRENT'];
    else process.env['VOICE_GPU_MAX_CONCURRENT'] = originalGpuCap;
  });

  function service(): JobDispatcherService {
    return new JobDispatcherService(store, launcher);
  }

  it('reserves a slot before launching and marks the job dispatched', async () => {
    const job = await store.create(newJob);

    expect(await service().dispatch(job.id)).toBe('dispatched');
    expect(launch).toHaveBeenCalledWith(job.id, { backend: 'cpu' });
    expect(await store.get(job.id)).toMatchObject({
      status: 'dispatched',
      dispatchedAt: expect.any(Date),
      leaseUntil: expect.any(Date),
    });
  });

  it('returns 429 at the cap without launching', async () => {
    const active = await store.create(newJob);
    const waiting = await store.create(newJob);
    await store.reserveDispatch({
      jobId: active.id,
      maxConcurrent: 1,
      leaseUntil: new Date(Date.now() + 60_000),
    });

    expect(await service().dispatch(waiting.id)).toBe('at-cap');
    expect(launch).not.toHaveBeenCalled();
    expect((await store.get(waiting.id))!.status).toBe('queued');
  });

  it('acks redelivered messages without launching again', async () => {
    const job = await store.create(newJob);
    const dispatcher = service();

    expect(await dispatcher.dispatch(job.id)).toBe('dispatched');
    expect(await dispatcher.dispatch(job.id)).toBe('already-active');
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('releases the slot and requeues the job when launch fails', async () => {
    const job = await store.create(newJob);
    launch.mockRejectedValueOnce(new Error('launch failed'));

    expect(await service().dispatch(job.id)).toBe('launch-failed');
    expect(await store.get(job.id)).toMatchObject({
      status: 'queued',
      dispatchedAt: undefined,
      leaseUntil: undefined,
    });

    const next = await store.create(newJob);
    expect(await service().dispatch(next.id)).toBe('dispatched');
  });

  it('reroutes a GPU job to CPU when all GPU slots are occupied', async () => {
    process.env['VOICE_GPU_MAX_CONCURRENT'] = '1';
    launcher = { launch, gpuTaskState: vi.fn() };
    const activeGpu = await store.create({ ...newJob, backend: 'gpu' });
    const waitingGpu = await store.create({
      ...newJob,
      backend: 'gpu',
      estimatedTime: 300,
      metadata: { gpuFallback: { estimatedTime: 800, partTexts: ['Hello'] } },
    });
    await store.reserveDispatch({
      jobId: activeGpu.id,
      maxConcurrent: 1,
      maxConcurrentGpu: 1,
      leaseUntil: new Date(Date.now() + 60_000),
    });

    expect(await service().dispatch(waitingGpu.id)).toBe('dispatched');
    expect(launch).toHaveBeenCalledWith(waitingGpu.id, { backend: 'cpu' });
    expect(await store.get(waitingGpu.id)).toMatchObject({
      backend: 'cpu',
      estimatedTime: 800,
      partTexts: ['Hello'],
      metadata: { gpuFallback: { used: true, reason: 'GPU slots are full' } },
    });
  });

  it('reroutes to CPU immediately when ECS cannot launch a GPU task', async () => {
    launcher = { launch, gpuTaskState: vi.fn() };
    launch.mockRejectedValueOnce(new Error('no GPU capacity'));
    const job = await store.create({
      ...newJob,
      backend: 'gpu',
      estimatedTime: 300,
      metadata: { gpuFallback: { estimatedTime: 800 } },
    });

    expect(await service().dispatch(job.id)).toBe('dispatched');
    expect(launch).toHaveBeenNthCalledWith(1, job.id, { backend: 'gpu' });
    expect(launch).toHaveBeenNthCalledWith(2, job.id, { backend: 'cpu' });
    expect(await store.get(job.id)).toMatchObject({
      backend: 'cpu',
      estimatedTime: 800,
      status: 'dispatched',
      metadata: { gpuFallback: { used: true } },
    });
  });

  describe('GPU-only enhancements (#186)', () => {
    const gpuOnly = {
      ...newJob,
      kind: 'enhance' as const,
      backend: 'gpu' as const,
      estimatedTime: 600,
      metadata: { gpuFallback: { gpuOnly: true } },
    };

    it('waits for a GPU slot instead of rerouting or failing', async () => {
      process.env['VOICE_GPU_MAX_CONCURRENT'] = '1';
      launcher = { launch, gpuTaskState: vi.fn() };
      const activeGpu = await store.create({ ...newJob, backend: 'gpu' });
      const waiting = await store.create(gpuOnly);
      await store.reserveDispatch({
        jobId: activeGpu.id,
        maxConcurrent: 1,
        maxConcurrentGpu: 1,
        leaseUntil: new Date(Date.now() + 60_000),
      });

      expect(await service().dispatch(waiting.id)).toBe('at-cap');
      expect(launch).not.toHaveBeenCalled();
      expect(await store.get(waiting.id)).toMatchObject({
        status: 'queued',
        backend: 'gpu',
        estimatedTime: 600,
      });
    });

    it('stays queued on the GPU when ECS cannot launch a task, for a later retry', async () => {
      launcher = { launch, gpuTaskState: vi.fn() };
      launch.mockRejectedValueOnce(new Error('no GPU capacity'));
      const job = await store.create(gpuOnly);

      expect(await service().dispatch(job.id)).toBe('launch-failed');
      expect(launch).toHaveBeenCalledTimes(1);
      expect(await store.get(job.id)).toMatchObject({ status: 'queued', backend: 'gpu' });
    });
  });
});
