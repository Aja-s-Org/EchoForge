import { Firestore } from '@google-cloud/firestore';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FirestoreJobStore } from './firestore-job-store';
import { VOICE_JOB_TTL_MS, VoiceJob } from './job-store';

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
});
