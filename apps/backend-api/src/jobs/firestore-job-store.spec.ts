import { Firestore } from '@google-cloud/firestore';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FirestoreJobStore } from './firestore-job-store';
import {
  OwnerHistoryUnsupportedError,
  VOICE_JOB_TTL_MS,
  VoiceJob,
} from './job-store';

const COLLECTION = 'voice-jobs-test';
const emulatorHost = process.env['FIRESTORE_EMULATOR_HOST'];

const newJob = {
  voiceSampleFile: 'uploads/1234567890-audio.wav',
  transcription: 'Hello, this is a test.',
  language: 'en',
  speed: 1,
};

async function clearCollection(firestore: Firestore): Promise<void> {
  const snapshot = await firestore.collection(COLLECTION).get();
  const batch = firestore.batch();
  snapshot.docs.forEach((doc) => batch.delete(doc.ref));
  await batch.commit();
  await firestore.collection('voice-job-slots').doc('active').delete();
}

/** JSON-safe copy with timestamps as ISO strings, for the shared schema. */
function toJsonJob(job: VoiceJob): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(job)) {
    if (value === undefined) {
      continue;
    }
    result[key] = value instanceof Date ? value.toISOString() : value;
  }
  return result;
}

describe.skipIf(!emulatorHost)('FirestoreJobStore (emulator)', () => {
  let firestore: Firestore;
  let store: FirestoreJobStore;

  beforeEach(async () => {
    firestore = new Firestore({
      projectId: process.env['GCLOUD_PROJECT'] ?? 'echoforge-test',
    });
    store = new FirestoreJobStore(firestore, { collectionName: COLLECTION });
    await clearCollection(firestore);
  });

  afterEach(async () => {
    await firestore.terminate();
  });

  it('creates and reads a job with a one-day expiry', async () => {
    const job = await store.create(newJob);
    const stored = await store.get(job.id);

    expect(stored).not.toBeNull();
    expect(stored!.status).toBe('queued');
    expect(stored!.expiresAt.getTime() - stored!.createdAt.getTime()).toBe(
      VOICE_JOB_TTL_MS
    );
    expect(toJsonJob(stored!)).toMatchObject({
      id: job.id,
      voiceSampleFile: newJob.voiceSampleFile,
      transcription: newJob.transcription,
      status: 'queued',
    });
  });

  it('updates status, progress and output without changing the id or creation time', async () => {
    const job = await store.create(newJob);
    const updated = await store.update(job.id, {
      status: 'generating',
      progress: { stage: 'generating', current: 2, total: 5 },
      outputFile: 'voice_results/out.wav',
    });

    expect(updated).toMatchObject({
      id: job.id,
      status: 'generating',
      progress: { stage: 'generating', current: 2, total: 5 },
      outputFile: 'voice_results/out.wav',
    });
    expect(updated!.createdAt.getTime()).toBe(job.createdAt.getTime());
    expect((await store.get(job.id))!.status).toBe('generating');
  });

  it('lets exactly one concurrent claim win', async () => {
    const job = await store.create(newJob);

    const results = await Promise.all([
      store.claim(job.id, 'execution-a'),
      store.claim(job.id, 'execution-b'),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    const stored = (await store.get(job.id))!;
    expect(stored.status).toBe('running');
    expect(stored.executionName).toMatch(/^execution-[ab]$/);
  });

  it('does not claim a terminal job or a mismatched execution', async () => {
    const completed = await store.create({ ...newJob, status: 'completed' });
    const dispatched = await store.create({
      ...newJob,
      status: 'dispatched',
      executionName: 'execution-a',
    });

    expect(await store.claim(completed.id, 'execution-a')).toBe(false);
    expect(await store.claim(dispatched.id, 'execution-b')).toBe(false);
    expect(await store.claim(dispatched.id, 'execution-a')).toBe(true);
  });

  it('counts running jobs and lists with filters', async () => {
    await store.create(newJob);
    await store.create({ ...newJob, status: 'running' });
    const completed = await store.create({ ...newJob, status: 'completed' });

    expect(await store.countRunning()).toBe(1);
    expect(
      (await store.list({ status: 'completed' })).map((job) => job.id)
    ).toEqual([completed.id]);
  });

  it('deletes jobs', async () => {
    const job = await store.create(newJob);

    expect(await store.delete(job.id)).toBe(true);
    expect(await store.get(job.id)).toBeNull();
    expect(await store.delete(job.id)).toBe(false);
  });

  it('lets exactly one of two dispatches reserve the last slot', async () => {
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

  it('frees one of two held slots without dropping the other', async () => {
    const first = await store.create(newJob);
    const second = await store.create(newJob);
    const leaseUntil = new Date(Date.now() + 10 * 60 * 1000);

    expect(
      (
        await store.reserveDispatch({
          jobId: first.id,
          maxConcurrent: 2,
          leaseUntil,
        })
      ).outcome
    ).toBe('reserved');
    expect(
      (
        await store.reserveDispatch({
          jobId: second.id,
          maxConcurrent: 2,
          leaseUntil,
        })
      ).outcome
    ).toBe('reserved');
    expect(await store.claim(first.id, 'execution-1')).toBe(true);

    expect(
      (
        await store.applyEvent({
          jobId: first.id,
          executionName: 'execution-1',
          seq: 1,
          type: 'completed',
          at: new Date().toISOString(),
          outputFile: 'voice_results/out.wav',
        })
      ).outcome
    ).toBe('applied');

    const slots = await firestore
      .collection('voice-job-slots')
      .doc('active')
      .get();
    expect(Object.keys(slots.data()?.['entries'] ?? {})).toEqual([second.id]);

    const third = await store.create(newJob);
    expect(
      (
        await store.reserveDispatch({
          jobId: third.id,
          maxConcurrent: 2,
          leaseUntil,
        })
      ).outcome
    ).toBe('reserved');
  });

  it('frees a slot held by a job whose document was deleted', async () => {
    const job = await store.create(newJob);
    await store.reserveDispatch({
      jobId: job.id,
      maxConcurrent: 2,
      leaseUntil: new Date(Date.now() + 10 * 60 * 1000),
    });
    await store.delete(job.id);

    expect(await store.releaseTerminalSlots()).toBe(1);

    const slots = await firestore
      .collection('voice-job-slots')
      .doc('active')
      .get();
    expect(Object.keys(slots.data()?.['entries'] ?? {})).toEqual([]);
  });

  it('creates and applies a dispatched job, releases its slot and ignores old events', async () => {
    const job = await store.create(newJob);
    const leaseUntil = new Date(Date.now() + 10 * 60 * 1000);
    const reservation = await store.reserveDispatch({
      jobId: job.id,
      maxConcurrent: 1,
      leaseUntil,
    });
    expect(reservation.outcome).toBe('reserved');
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

    const completed = await store.applyEvent({
      jobId: job.id,
      executionName: 'execution-1',
      seq: 4,
      type: 'completed',
      at: new Date().toISOString(),
      outputFile: 'voice_results/out.wav',
    });
    expect(completed.outcome).toBe('applied');
    expect(await store.applyEvent(event(5))).toMatchObject({
      outcome: 'ignored',
      reason: 'terminal',
    });
    expect((await store.get(job.id))!.lastEventSeq).toBe(4);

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

  it('handles each sweep case', async () => {
    const staleRunning = await store.create({
      ...newJob,
      status: 'running',
      heartbeatAt: new Date(Date.now() - 5 * 60 * 1000),
    });
    const expired = await store.create({
      ...newJob,
      status: 'dispatched',
      leaseUntil: new Date(Date.now() - 1000),
    });
    const staleQueued = await store.create({
      ...newJob,
      lastQueuedPublishAt: new Date(Date.now() - 10 * 60 * 1000),
    });
    const terminal = await store.create(newJob);
    await store.reserveDispatch({
      jobId: terminal.id,
      maxConcurrent: 4,
      leaseUntil: new Date(Date.now() + 10 * 60 * 1000),
    });
    await store.update(terminal.id, { status: 'completed' });

    const cutoffs = {
      heartbeatBefore: new Date(Date.now() - 3 * 60 * 1000),
      leaseBefore: new Date(),
      queuedBefore: new Date(Date.now() - 3 * 60 * 1000),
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
    const requeued = await store.get(expired.id);
    expect(requeued!.status).toBe('queued');
    expect(requeued!.leaseUntil).toBeUndefined();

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
});

describe('FirestoreJobStore clone history (#118)', () => {
  // No emulator needed: the store refuses before touching Firestore.
  const store = new FirestoreJobStore({} as Firestore);

  it('says plainly that owner queries are AWS only', async () => {
    await expect(
      store.listOwnerJobs('sub-a', { limit: 10 })
    ).rejects.toBeInstanceOf(OwnerHistoryUnsupportedError);
    await expect(
      store.deleteOwnedJob('a'.repeat(32), 'sub-a')
    ).rejects.toBeInstanceOf(OwnerHistoryUnsupportedError);
  });
});
