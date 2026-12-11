import { beforeEach, describe, expect, it } from 'vitest';
import { InMemoryJobStore } from './in-memory-job-store.js';
import { sweepStoreContract } from './sweep-store-contract.js';
import { notificationStoreContract } from './notification-store-contract.js';
import {
  InvalidCursorError,
  OWNED_VOICE_JOB_TTL_MS,
  VOICE_JOB_TTL_MS,
} from './job-store.js';

const newJob = {
  voiceSampleFile: 'uploads/1234567890-audio.wav',
  transcription: 'Hello, this is a test.',
  language: 'en',
  speed: 1,
};

describe('InMemoryJobStore', () => {
  let store: InMemoryJobStore;

  beforeEach(() => {
    store = new InMemoryJobStore();
  });

  it('creates jobs with an id, queued status and one-day expiry', async () => {
    const before = Date.now();
    const job = await store.create(newJob);

    expect(job.id).toMatch(/^[a-f0-9]{32}$/);
    expect(job.status).toBe('queued');
    expect(job.createdAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(job.expiresAt.getTime() - job.createdAt.getTime()).toBe(
      VOICE_JOB_TTL_MS
    );
  });

  it('gets and updates jobs without exposing internal objects', async () => {
    const job = await store.create(newJob);
    const fetched = await store.get(job.id);
    expect(fetched).toEqual(job);

    fetched!.status = 'completed';
    expect((await store.get(job.id))!.status).toBe('queued');

    const updated = await store.update(job.id, {
      status: 'completed',
      outputFile: 'voice_results/out.wav',
    });
    expect(updated!.status).toBe('completed');
    expect(updated!.outputFile).toBe('voice_results/out.wav');
    expect(updated!.updatedAt.getTime()).toBeGreaterThanOrEqual(
      job.updatedAt.getTime()
    );
  });

  it('claims a queued job atomically', async () => {
    const job = await store.create(newJob);

    const results = await Promise.all([
      store.claim(job.id, 'execution-a'),
      store.claim(job.id, 'execution-b'),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    const stored = (await store.get(job.id))!;
    expect(stored.status).toBe('running');
    expect(stored.executionName).toMatch(/^execution-[ab]$/);
    expect(stored.startedAt).toBeInstanceOf(Date);
    expect(stored.heartbeatAt).toBeInstanceOf(Date);
  });

  it('only lets the matching execution claim a dispatched job', async () => {
    const job = await store.create({
      ...newJob,
      status: 'dispatched',
      executionName: 'execution-a',
    });

    expect(await store.claim(job.id, 'execution-b')).toBe(false);
    expect(await store.claim(job.id, 'execution-a')).toBe(true);
    expect((await store.get(job.id))!.status).toBe('running');
  });

  it('does not claim completed jobs', async () => {
    const job = await store.create({ ...newJob, status: 'completed' });
    expect(await store.claim(job.id, 'execution-a')).toBe(false);
  });

  it('counts only running jobs', async () => {
    const queued = await store.create(newJob);
    const running = await store.create({ ...newJob, status: 'running' });
    await store.create({ ...newJob, status: 'completed' });
    await store.create({ ...newJob, status: 'failed' });

    expect(await store.countRunning()).toBe(1);
    expect(running.id).not.toBe(queued.id);
  });

  it('lists, filters and paginates jobs newest first', async () => {
    const first = await store.create(newJob);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await store.create({ ...newJob, status: 'completed' });
    await store.update(first.id, { status: 'completed' });

    expect(
      (await store.list({ status: 'completed' })).map((job) => job.id)
    ).toEqual([second.id, first.id]);
    expect(
      (await store.list({ limit: 1, offset: 1 })).map((job) => job.id)
    ).toEqual([first.id]);
  });

  it('deletes jobs', async () => {
    const job = await store.create(newJob);

    expect(await store.delete(job.id)).toBe(true);
    expect(await store.get(job.id)).toBeNull();
    expect(await store.delete(job.id)).toBe(false);
  });

  it('caps GPU jobs separately from CPU jobs (#52)', async () => {
    const leaseUntil = new Date(Date.now() + 10 * 60 * 1000);
    const cpu = await store.create(newJob);
    const gpu = await store.create({ ...newJob, backend: 'gpu' });
    const secondGpu = await store.create({ ...newJob, backend: 'gpu' });
    const reserve = (jobId: string) =>
      store.reserveDispatch({ jobId, maxConcurrent: 1, maxConcurrentGpu: 1, leaseUntil });

    // A full CPU slot doesn't block the GPU, and the GPU cap is its own.
    expect((await reserve(cpu.id)).outcome).toBe('reserved');
    expect((await reserve(gpu.id)).outcome).toBe('reserved');
    expect((await reserve(secondGpu.id)).outcome).toBe('at-cap');
    expect((await store.get(gpu.id))!.backend).toBe('gpu');

    // Finishing the GPU job frees the GPU slot only.
    await store.claim(gpu.id, 'execution-gpu');
    await store.applyEvent({
      jobId: gpu.id,
      executionName: 'execution-gpu',
      seq: 1,
      type: 'completed',
      at: new Date().toISOString(),
      outputFile: 'voice_results/out.wav',
    });
    expect((await reserve(secondGpu.id)).outcome).toBe('reserved');
  });

  it('lets only one of two dispatches win the last slot', async () => {
    const first = await store.create(newJob);
    const second = await store.create(newJob);
    const leaseUntil = new Date(Date.now() + 10 * 60 * 1000);

    const results = await Promise.all([
      store.reserveDispatch({ jobId: first.id, maxConcurrent: 1, leaseUntil }),
      store.reserveDispatch({ jobId: second.id, maxConcurrent: 1, leaseUntil }),
    ]);

    expect(results.map((result) => result.outcome).sort()).toEqual([
      'at-cap',
      'reserved',
    ]);
    const winner = results.find(
      (result) => result.outcome === 'reserved'
    )!.job!;
    const loser = results.find((result) => result.outcome === 'at-cap')!.job!;
    expect((await store.get(winner.id))!.status).toBe('dispatched');
    expect((await store.get(loser.id))!.status).toBe('queued');
  });

  it('ignores stale, duplicate, foreign and terminal events', async () => {
    const job = await store.create(newJob);
    const leaseUntil = new Date(Date.now() + 10 * 60 * 1000);
    await store.reserveDispatch({
      jobId: job.id,
      maxConcurrent: 1,
      leaseUntil,
    });
    await store.claim(job.id, 'execution-1');

    const event = (seq: number, executionName = 'execution-1') => ({
      jobId: job.id,
      executionName,
      seq,
      type: 'generating' as const,
      at: new Date().toISOString(),
      current: 1,
      total: 2,
    });

    expect((await store.applyEvent(event(2))).outcome).toBe('applied');
    expect(await store.applyEvent(event(1))).toMatchObject({
      outcome: 'ignored',
      reason: 'stale',
    });
    expect(await store.applyEvent(event(2))).toMatchObject({
      outcome: 'ignored',
      reason: 'stale',
    });
    expect(await store.applyEvent(event(3, 'other'))).toMatchObject({
      outcome: 'ignored',
      reason: 'execution-mismatch',
    });

    await store.applyEvent({
      jobId: job.id,
      executionName: 'execution-1',
      seq: 4,
      type: 'completed',
      at: new Date().toISOString(),
      outputFile: 'voice_results/out.wav',
    });
    expect(await store.applyEvent(event(5))).toMatchObject({
      outcome: 'ignored',
      reason: 'terminal',
    });
    expect((await store.get(job.id))!.lastEventSeq).toBe(4);

    // The terminal event released the only slot.
    const next = await store.create(newJob);
    expect(
      (
        await store.reserveDispatch({
          jobId: next.id,
          maxConcurrent: 1,
          leaseUntil,
        })
      ).outcome
    ).toBe('reserved');
  });

  it('weighs split jobs by their tasks and tracks each part (#52)', async () => {
    const leaseUntil = new Date(Date.now() + 10 * 60 * 1000);
    const split = await store.create({ ...newJob, partTexts: ['One.', 'Two.', 'Three.'] });
    const single = await store.create(newJob);
    const reserve = (jobId: string, maxConcurrent: number) =>
      store.reserveDispatch({ jobId, maxConcurrent, leaseUntil });

    // An idle deployment always takes a job, even one wider than the cap.
    expect((await reserve(split.id, 2)).outcome).toBe('reserved');
    expect((await reserve(single.id, 3)).outcome).toBe('at-cap');
    expect((await reserve(single.id, 4)).outcome).toBe('reserved');

    await store.claim(split.id, 'execution-1');
    const event = (part: number, seq: number, type: string, extra: object = {}) =>
      store.applyEvent({
        jobId: split.id,
        executionName: 'execution-1',
        seq,
        part,
        type: type as never,
        at: new Date().toISOString(),
        ...extra,
      });

    await event(0, 1, 'running');
    await event(1, 1, 'running');
    await event(1, 2, 'generating', { current: 2, total: 5 });
    // Seq is per part: part 2's first event is not stale.
    expect((await event(2, 1, 'running')).outcome).toBe('applied');
    expect((await event(1, 2, 'generating')).outcome).toBe('ignored');
    let job = (await store.get(split.id))!;
    expect(job.status).toBe('generating');
    expect(job.progress).toEqual({ stage: 'generating', current: 0, total: 3 });
    expect(job.parts!['1']).toEqual({ stage: 'generating', current: 2, total: 5, lastSeq: 2 });

    await event(0, 2, 'partCompleted');
    // A part uploading its own file does not make the job uploading.
    await event(1, 3, 'uploading');
    job = (await store.get(split.id))!;
    expect(job.status).toBe('generating');
    expect(job.progress).toEqual({ stage: 'generating', current: 1, total: 3 });

    await event(1, 4, 'partCompleted');
    await event(2, 2, 'partCompleted');
    // The last part joins the result: its uploading keeps it counted as done.
    await event(2, 3, 'uploading');
    job = (await store.get(split.id))!;
    expect(job.status).toBe('uploading');
    expect(job.progress).toEqual({ stage: 'uploading', current: 3, total: 3 });

    await event(2, 4, 'completed', { outputFile: 'voice_results/joined.wav' });
    job = (await store.get(split.id))!;
    expect(job.status).toBe('completed');
    expect(job.outputFile).toBe('voice_results/joined.wav');
    // The split job's three slots are free again.
    const next = await store.create(newJob);
    expect((await reserve(next.id, 2)).outcome).toBe('reserved');
  });

  it('fails a split job when one part fails', async () => {
    const split = await store.create({ ...newJob, partTexts: ['One.', 'Two.'] });
    await store.reserveDispatch({
      jobId: split.id,
      maxConcurrent: 4,
      leaseUntil: new Date(Date.now() + 60_000),
    });
    await store.claim(split.id, 'execution-1');
    await store.applyEvent({
      jobId: split.id,
      executionName: 'execution-1',
      seq: 3,
      part: 1,
      type: 'failed',
      at: new Date().toISOString(),
      error: 'RuntimeError: out of memory',
    });
    const job = (await store.get(split.id))!;
    expect(job.status).toBe('failed');
    expect(job.error).toBe('RuntimeError: out of memory');
    expect(job.parts!['0']).toBeUndefined();
  });

  it('covers each sweep case', async () => {
    const now = Date.now();
    const staleRunning = await store.create({
      ...newJob,
      status: 'running',
      heartbeatAt: new Date(now - 5 * 60 * 1000),
    });
    const expired = await store.create({
      ...newJob,
      status: 'dispatched',
      leaseUntil: new Date(now - 1000),
    });
    const staleQueued = await store.create({
      ...newJob,
      lastQueuedPublishAt: new Date(now - 10 * 60 * 1000),
    });
    const terminal = await store.create({ ...newJob });
    await store.reserveDispatch({
      jobId: terminal.id,
      maxConcurrent: 4,
      leaseUntil: new Date(now + 10 * 60 * 1000),
    });
    await store.update(terminal.id, { status: 'completed' });

    const cutoffs = {
      heartbeatBefore: new Date(now - 3 * 60 * 1000),
      leaseBefore: new Date(now),
      queuedBefore: new Date(now - 3 * 60 * 1000),
    };
    const candidates = await store.findSweepCandidates(cutoffs);
    expect(candidates.staleRunning.map((job) => job.id)).toContain(
      staleRunning.id
    );
    expect(candidates.expiredDispatched.map((job) => job.id)).toContain(
      expired.id
    );
    expect(candidates.staleQueued.map((job) => job.id)).toContain(
      staleQueued.id
    );

    expect(
      await store.failStaleRunning({
        jobId: staleRunning.id,
        heartbeatBefore: cutoffs.heartbeatBefore,
        error: 'heartbeat timed out',
      })
    ).toBe(true);
    expect((await store.get(staleRunning.id))!.status).toBe('failed');

    expect(
      await store.requeueExpiredDispatch({
        jobId: expired.id,
        leaseBefore: cutoffs.leaseBefore,
      })
    ).toBe(true);
    expect(await store.get(expired.id)).toMatchObject({
      status: 'queued',
      leaseUntil: undefined,
    });

    expect(
      await store.markQueuedPublished({
        jobId: staleQueued.id,
        publishedAt: new Date(),
      })
    ).toBe(true);
    expect(
      (await store.get(staleQueued.id))!.lastQueuedPublishAt
    ).toBeInstanceOf(Date);

    expect(await store.releaseTerminalSlots()).toBe(1);
  });

  it('frees a slot held by a deleted job', async () => {
    const store = new InMemoryJobStore();
    const job = await store.create({
      voiceSampleFile: 'uploads/sample.wav',
      transcription: 'Hello',
    });
    await store.reserveDispatch({
      jobId: job.id,
      maxConcurrent: 2,
      leaseUntil: new Date(Date.now() + 60_000),
    });
    await store.delete(job.id);

    expect(await store.releaseTerminalSlots()).toBe(1);

    const next = await store.create({
      voiceSampleFile: 'uploads/sample.wav',
      transcription: 'Hi',
    });
    expect(
      (
        await store.reserveDispatch({
          jobId: next.id,
          maxConcurrent: 1,
          leaseUntil: new Date(Date.now() + 60_000),
        })
      ).outcome
    ).toBe('reserved');
  });
});

describe('InMemoryJobStore voice consent (#119)', () => {
  const voiceConsent = {
    version: 'consent-v1',
    acceptedAt: '2026-12-06T10:00:00.000Z',
    webSessionId: 'a'.repeat(32),
    ipHash: 'f'.repeat(64),
  };

  it('keeps the consent record on a web clone and returns a copy', async () => {
    const store = new InMemoryJobStore();
    const result = await store.createWebSessionJob({
      ...newJob,
      webSessionId: 'a'.repeat(32),
      maxActiveJobs: 10,
      maxClonesPerHour: 10,
      clonesSince: new Date(Date.now() - 60 * 60 * 1000),
      voiceConsent,
    });
    if (result.outcome !== 'created') throw new Error(result.outcome);

    const stored = await store.get(result.job.id);
    expect(stored?.voiceConsent).toEqual(voiceConsent);
    stored!.voiceConsent!.version = 'changed';
    expect((await store.get(result.job.id))?.voiceConsent).toEqual(voiceConsent);
  });

  it('stores no record on a job created without one', async () => {
    const store = new InMemoryJobStore();
    const job = await store.create(newJob);
    expect(job.voiceConsent).toBeUndefined();
    expect(job.voiceConsentExempt).toBeUndefined();
  });

  it('keeps the exemption marker of an admin or API-key clone', async () => {
    const store = new InMemoryJobStore();
    const admin = await store.create({ ...newJob, voiceConsentExempt: 'admin' });
    const apiKey = await store.create({ ...newJob, voiceConsentExempt: 'api-key' });

    expect((await store.get(admin.id))?.voiceConsentExempt).toBe('admin');
    expect((await store.get(apiKey.id))?.voiceConsentExempt).toBe('api-key');
  });
});

describe('InMemoryJobStore clone history (#118)', () => {
  it('keeps an owned job for 30 days and an anonymous one for a day', async () => {
    const store = new InMemoryJobStore();
    const owned = await store.create({ ...newJob, ownerSub: 'sub-a' });
    const anonymous = await store.create(newJob);

    expect(owned.ownerSub).toBe('sub-a');
    expect(owned.expiresAt.getTime() - owned.createdAt.getTime()).toBe(
      OWNED_VOICE_JOB_TTL_MS
    );
    expect(anonymous.ownerSub).toBeUndefined();
    expect(anonymous.expiresAt.getTime() - anonymous.createdAt.getTime()).toBe(
      VOICE_JOB_TTL_MS
    );
  });

  it('pages one owner newest first and never shows other jobs', async () => {
    const store = new InMemoryJobStore();
    const base = Date.now();
    const mine = [];
    for (let i = 0; i < 3; i += 1) {
      const result = await store.createWebSessionJob({
        ...newJob,
        webSessionId: 'a'.repeat(32),
        ownerSub: 'sub-a',
        maxActiveJobs: 10,
        maxClonesPerHour: 10,
        clonesSince: new Date(base - 3_600_000),
        now: new Date(base + i * 1000),
      });
      if (result.outcome === 'created') mine.push(result.job);
    }
    await store.create({ ...newJob, ownerSub: 'sub-b' });
    await store.create(newJob);

    const first = await store.listOwnerJobs('sub-a', { limit: 2 });
    expect(first.jobs.map((job) => job.id)).toEqual([mine[2]!.id, mine[1]!.id]);
    const second = await store.listOwnerJobs('sub-a', {
      limit: 2,
      cursor: first.nextCursor,
    });
    expect(second.jobs.map((job) => job.id)).toEqual([mine[0]!.id]);
    expect(second.nextCursor).toBeUndefined();
    await expect(
      store.listOwnerJobs('sub-a', { limit: 2, cursor: '!!' })
    ).rejects.toBeInstanceOf(InvalidCursorError);
  });

  it('deletes only the owner’s finished jobs', async () => {
    const store = new InMemoryJobStore();
    const job = await store.create({ ...newJob, ownerSub: 'sub-a' });

    expect(await store.deleteOwnedJob(job.id, 'sub-a')).toBe('active');
    await store.update(job.id, { status: 'failed', error: 'boom' });
    expect(await store.deleteOwnedJob(job.id, 'sub-b')).toBe('not-found');
    expect(await store.deleteOwnedJob('f'.repeat(32), 'sub-a')).toBe('not-found');
    expect(await store.deleteOwnedJob(job.id, 'sub-a')).toBe('deleted');
    expect(await store.get(job.id)).toBeNull();
  });
});

describe('InMemoryJobStore sweep checks (#132)', () => {
  sweepStoreContract(() => new InMemoryJobStore());
});

describe('InMemoryJobStore email claim (#120)', () => {
  notificationStoreContract(() => new InMemoryJobStore());
});
