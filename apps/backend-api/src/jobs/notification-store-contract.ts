import { expect, it } from 'vitest';
import { JobStore } from './job-store.js';

/**
 * The "clone finished" email claim (#120). Called from the in-memory suite
 * and the DynamoDB Local suite, so the two cannot drift.
 */
export function notificationStoreContract(makeStore: () => JobStore): void {
  const newJob = {
    voiceSampleFile: 'uploads/sample.wav',
    transcription: 'Hello there.',
    ownerSub: 'sub-notify',
  };

  function claimable(store: JobStore): Required<
    Pick<JobStore, 'claimNotification' | 'releaseNotification'>
  > {
    if (!store.claimNotification || !store.releaseNotification) {
      throw new Error('The store does not implement the notification claim');
    }
    return {
      claimNotification: store.claimNotification.bind(store),
      releaseNotification: store.releaseNotification.bind(store),
    };
  }

  it('claims a finished job once, whoever asks again', async () => {
    const store = makeStore();
    const { claimNotification } = claimable(store);
    const job = await store.create(newJob);
    await store.update(job.id, { status: 'completed', completedAt: new Date() });
    const now = new Date('2026-12-07T10:00:00.000Z');

    expect(await claimNotification(job.id, now)).toBe(true);
    expect(await claimNotification(job.id, new Date(now.getTime() + 1000))).toBe(false);
    expect((await store.get(job.id))?.notifiedAt).toEqual(now);
  });

  it('claims a failed job too', async () => {
    const store = makeStore();
    const { claimNotification } = claimable(store);
    const job = await store.create(newJob);
    await store.update(job.id, { status: 'failed', error: 'boom' });

    expect(await claimNotification(job.id)).toBe(true);
    expect(await claimNotification(job.id)).toBe(false);
  });

  it('refuses a job that is not finished, and one that does not exist', async () => {
    const store = makeStore();
    const { claimNotification } = claimable(store);
    const job = await store.create({ ...newJob, status: 'queued' });

    expect(await claimNotification(job.id)).toBe(false);
    expect((await store.get(job.id))?.notifiedAt).toBeUndefined();
    expect(await claimNotification('f'.repeat(32))).toBe(false);
  });

  it('gives a claim back only while it is still the same claim', async () => {
    const store = makeStore();
    const { claimNotification, releaseNotification } = claimable(store);
    const job = await store.create(newJob);
    await store.update(job.id, { status: 'completed' });
    const first = new Date('2026-12-07T10:00:00.000Z');
    expect(await claimNotification(job.id, first)).toBe(true);

    // A stale release (another claim's time) leaves the claim alone.
    await releaseNotification(job.id, new Date(first.getTime() + 5000));
    expect((await store.get(job.id))?.notifiedAt).toEqual(first);

    await releaseNotification(job.id, first);
    expect((await store.get(job.id))?.notifiedAt).toBeUndefined();
    const second = new Date(first.getTime() + 60_000);
    expect(await claimNotification(job.id, second)).toBe(true);
    expect((await store.get(job.id))?.notifiedAt).toEqual(second);

    // Releasing a job that no longer exists is not an error.
    await expect(releaseNotification('f'.repeat(32), first)).resolves.toBeUndefined();
  });

  it('keeps the claim through later writes to the job', async () => {
    const store = makeStore();
    const { claimNotification } = claimable(store);
    const job = await store.create(newJob);
    await store.update(job.id, { status: 'failed', error: 'boom' });
    const now = new Date('2026-12-07T10:00:00.000Z');
    expect(await claimNotification(job.id, now)).toBe(true);

    await store.update(job.id, { metadata: { note: 'later write' } });

    const current = await store.get(job.id);
    expect(current?.notifiedAt).toEqual(now);
    expect(current?.status).toBe('failed');
    expect(await claimNotification(job.id)).toBe(false);
  });
}
