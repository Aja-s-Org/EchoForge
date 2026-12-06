import { describe, expect, it, vi } from 'vitest';
import { InMemoryJobStore } from './in-memory-job-store';
import { JobEventsService } from './job-events.service';
import { JobFailureCleanup, jobFileKeys } from './job-failure-cleanup';
import { JobEvent } from './job-event';

const SID = 'd'.repeat(32);
const taskArns = { '0': 'arn:task/0', '1': 'arn:task/1' };

async function runningSplit(store: InMemoryJobStore) {
  const result = await store.createWebSessionJob({
    voiceSampleFile: 'uploads/sample.wav',
    transcription: 'One. Two.',
    partTexts: ['One.', 'Two.'],
    webSessionId: SID,
    maxActiveJobs: 5,
    maxClonesPerHour: 5,
    clonesSince: new Date(0),
    creditReservation: {
      seconds: 90,
      accounts: [{ id: 'user:f:d', allowanceSeconds: 900, expiresAt: new Date(Date.now() + 86_400_000) }],
    },
  });
  if (result.outcome !== 'created') throw new Error(result.outcome);
  const id = result.job.id;
  await store.reserveDispatch({ jobId: id, maxConcurrent: 4, leaseUntil: new Date(Date.now() + 600_000) });
  await store.update(id, { metadata: { ecsLaunch: { state: 'ready', taskArns } } });
  expect(await store.claim(id, 'exec-1')).toBe(true);
  return id;
}

function partEvent(jobId: string, part: number, seq: number, type: JobEvent['type'], extra = {}): JobEvent {
  return { jobId, executionName: 'exec-1', part, seq, type, at: new Date().toISOString(), ...extra };
}

function wire(store: InMemoryJobStore) {
  const events = new JobEventsService(store);
  const launcher = { launch: vi.fn(), stopTasks: vi.fn().mockResolvedValue(undefined) };
  const storage = {
    listFiles: vi.fn(async () => [] as string[]),
    deleteFile: vi.fn().mockResolvedValue(undefined),
  };
  new JobFailureCleanup(launcher, storage, events).onModuleInit();
  return { events, launcher, storage };
}

describe('JobFailureCleanup (#132)', () => {
  it('stops sibling tasks, deletes part files and refunds when one part fails', async () => {
    const store = new InMemoryJobStore();
    const id = await runningSplit(store);
    const { events, launcher, storage } = wire(store);

    await events.handle(partEvent(id, 0, 1, 'generating', { current: 1, total: 4 }));
    await events.handle(partEvent(id, 1, 1, 'generating', { current: 2, total: 4 }));
    expect(launcher.stopTasks).not.toHaveBeenCalled();

    const result = await events.handle(
      partEvent(id, 1, 2, 'failed', { error: 'RuntimeError: out of memory' })
    );

    expect(result.outcome).toBe('applied');
    expect(await store.get(id)).toMatchObject({
      status: 'failed',
      error: 'RuntimeError: out of memory',
      credits: { reservedSeconds: 90, chargedSeconds: 0 },
    });
    expect((await store.getCreditBalances(['user:f:d']))[0]?.usedSeconds).toBe(0);
    // Every task of the job, including the healthy part 0, is stopped.
    expect(launcher.stopTasks).toHaveBeenCalledTimes(1);
    expect(launcher.stopTasks.mock.calls[0]![0].metadata).toEqual({
      ecsLaunch: { state: 'ready', taskArns },
    });
    expect(storage.deleteFile.mock.calls.map((call) => call[0]).sort()).toEqual([
      `voice_results/${id}-part0.wav`,
      `voice_results/${id}-part1.wav`,
    ]);

    // Part 0's later events are ignored and trigger no second cleanup.
    const late = await events.handle(partEvent(id, 0, 2, 'failed', { error: 'stopped' }));
    expect(late).toMatchObject({ outcome: 'ignored', reason: 'terminal' });
    expect(launcher.stopTasks).toHaveBeenCalledTimes(1);
  });

  it('does nothing on progress or completion', async () => {
    const store = new InMemoryJobStore();
    const id = await runningSplit(store);
    const { events, launcher, storage } = wire(store);

    await events.handle(partEvent(id, 0, 1, 'partCompleted'));
    await events.handle(partEvent(id, 1, 1, 'partCompleted'));
    await events.handle(partEvent(id, 1, 2, 'completed', { outputFile: 'voice_results/x.wav' }));

    expect(launcher.stopTasks).not.toHaveBeenCalled();
    expect(storage.deleteFile).not.toHaveBeenCalled();
  });

  it('still returns the applied event when cleanup throws', async () => {
    const store = new InMemoryJobStore();
    const id = await runningSplit(store);
    const events = new JobEventsService(store);
    events.onJobFailed(async () => {
      throw new Error('boom');
    });

    const result = await events.handle(partEvent(id, 0, 1, 'failed', { error: 'x' }));

    expect(result.outcome).toBe('applied');
  });

  it('lists every file a job may have written', () => {
    expect(
      jobFileKeys({
        id: 'j',
        partTexts: ['a', 'b'],
        partOutputs: { '0': 'voice_results/j-part0.wav' },
        outputFile: 'voice_results/j-1.wav',
      } as never).sort()
    ).toEqual(['voice_results/j-1.wav', 'voice_results/j-part0.wav', 'voice_results/j-part1.wav']);
  });
});
