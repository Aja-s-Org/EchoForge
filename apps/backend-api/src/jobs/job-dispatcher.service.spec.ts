import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JobDispatcherService } from './job-dispatcher.service';
import { InMemoryJobStore } from './in-memory-job-store';
import { VoiceJobLauncher } from './job-launcher';

const newJob = {
  voiceSampleFile: 'uploads/sample.wav',
  transcription: 'Hello',
};

describe('JobDispatcherService', () => {
  const originalCap = process.env['VOICE_JOB_MAX_CONCURRENT'];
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
});
