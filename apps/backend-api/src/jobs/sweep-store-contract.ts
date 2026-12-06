import { expect, it } from 'vitest';
import { JobStore } from './job-store';
import { stuckJob } from './job-health';

/**
 * Store behaviour the #132 sweep checks rely on. Called from the in-memory
 * suite and the DynamoDB Local suite, so the two cannot drift.
 */
export function sweepStoreContract(makeStore: () => JobStore): void {
  const newJob = {
    voiceSampleFile: 'uploads/sample.wav',
    transcription: 'One part. Two part.',
    partTexts: ['One part.', 'Two part.'],
  };
  const limits = {
    partHeartbeatTimeoutMs: 90_000,
    hardLimitFactor: 2,
    hardLimitMarginMs: 600_000,
    maxRuntimeMs: 3 * 60 * 60 * 1000,
  };

  it('lists running jobs whose job heartbeat is fresh, with their part heartbeats', async () => {
    const store = makeStore();
    const now = Date.now();
    const job = await store.create({ ...newJob, status: 'queued' });
    await store.reserveDispatch({
      jobId: job.id,
      maxConcurrent: 4,
      leaseUntil: new Date(now + 600_000),
    });
    expect(await store.claim(job.id, 'exec-1')).toBe(true);
    const partHeartbeats = {
      '0': new Date(now).toISOString(),
      '1': new Date(now - 5 * 60_000).toISOString(),
    };
    await store.update(job.id, {
      heartbeatAt: new Date(now),
      partClaims: {
        '0': new Date(now - 6 * 60_000).toISOString(),
        '1': new Date(now - 6 * 60_000).toISOString(),
      },
      partHeartbeats,
    });
    const queued = await store.create({ ...newJob, status: 'queued' });

    const candidates = await store.findSweepCandidates({
      heartbeatBefore: new Date(now - 180_000),
      leaseBefore: new Date(now),
      queuedBefore: new Date(now - 1_800_000),
    });

    expect(candidates.staleRunning.map((item) => item.id)).not.toContain(job.id);
    const active = candidates.active ?? [];
    expect(active.map((item) => item.id)).toEqual([job.id]);
    expect(active.map((item) => item.id)).not.toContain(queued.id);
    expect(active[0]?.partHeartbeats).toEqual(partHeartbeats);
    expect(stuckJob(active[0]!, new Date(now), limits)).toMatchObject({
      kind: 'stale-part',
      part: 1,
    });
  });

  it('fails a running job atomically and frees its slot at once', async () => {
    const store = makeStore();
    const now = Date.now();
    const job = await store.create({ ...newJob, status: 'queued' });
    await store.reserveDispatch({
      jobId: job.id,
      maxConcurrent: 2,
      leaseUntil: new Date(now + 600_000),
    });
    expect(await store.claim(job.id, 'exec-1')).toBe(true);

    expect(
      await store.failActiveJob!({
        jobId: job.id,
        error: 'Part 0 never started before its launch lease ran out',
        now: new Date(now),
        shouldFail: () => true,
      })
    ).toBe(true);

    expect(await store.get(job.id)).toMatchObject({
      status: 'failed',
      error: 'Part 0 never started before its launch lease ran out',
    });
    // Both CPU tasks are free again without waiting for the sweep.
    const next = await store.create({ ...newJob, status: 'queued' });
    const reservation = await store.reserveDispatch({
      jobId: next.id,
      maxConcurrent: 2,
      leaseUntil: new Date(now + 600_000),
    });
    expect(reservation.outcome).toBe('reserved');
    expect(await store.releaseTerminalSlots()).toBe(0);
  });
}
