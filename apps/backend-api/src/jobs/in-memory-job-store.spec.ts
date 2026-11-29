import { beforeEach, describe, expect, it } from 'vitest';
import { InMemoryJobStore } from './in-memory-job-store';
import { VOICE_JOB_TTL_MS } from './job-store';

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
});
