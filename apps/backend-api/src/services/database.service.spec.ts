import { beforeEach, describe, expect, it } from 'vitest';
import { InMemoryJobStore } from '../jobs/in-memory-job-store';
import { DatabaseService } from './database.service';

describe('DatabaseService', () => {
  let store: InMemoryJobStore;
  let database: DatabaseService;

  beforeEach(() => {
    store = new InMemoryJobStore();
    database = new DatabaseService(store);
  });

  it('backed by the job store rather than a process-local map', async () => {
    const created = await database.createJob({
      voiceSampleFile: 'uploads/1234567890-audio.wav',
      transcription: 'Hello, this is a test.',
      status: 'queued',
    });

    expect((await store.get(created.id))!.id).toBe(created.id);
    expect((await database.getJob(created.id))!.status).toBe('queued');

    // A second instance must not be able to claim the same job.
    expect(await database.claimJob(created.id, 'instance-a')).toBe(true);
    expect(await database.claimJob(created.id, 'instance-b')).toBe(false);
    expect((await store.get(created.id))!.status).toBe('running');

    await database.updateJob(created.id, { status: 'completed' });
    expect((await store.get(created.id))!.status).toBe('completed');

    expect(await database.listJobs({ status: 'completed' })).toHaveLength(1);
    expect(await database.deleteJob(created.id)).toBe(true);
    expect(await store.get(created.id)).toBeNull();
  });
});
