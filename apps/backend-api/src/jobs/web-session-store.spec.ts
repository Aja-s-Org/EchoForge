import { describe, expect, it } from 'vitest';
import { InMemoryJobStore } from './in-memory-job-store.js';
import { CreateWebSessionInput } from './job-store.js';

const SID = 'a'.repeat(32);
const now = new Date('2026-01-01T12:00:00.000Z');

function sessionInput(overrides: Partial<CreateWebSessionInput> = {}): CreateWebSessionInput {
  return {
    sessionId: SID,
    clientIp: '10.0.0.1',
    createdAt: now,
    expiresAt: new Date(now.getTime() + 12 * 60 * 60 * 1000),
    rateLimitSince: new Date(now.getTime() - 60 * 60 * 1000),
    maxPerIp: 2,
    ...overrides,
  };
}

describe('JobStore web-session counters', () => {
  it('counts only queued and active jobs owned by a session', async () => {
    const store = new InMemoryJobStore();
    const first = await store.create({
      voiceSampleFile: `uploads/${SID}/1-a.wav`,
      transcription: 'one',
      webSessionId: SID,
    });
    await store.create({
      voiceSampleFile: `uploads/${SID}/2-a.wav`,
      transcription: 'two',
      webSessionId: SID,
      status: 'running',
    });
    await store.create({
      voiceSampleFile: `uploads/${SID}/3-a.wav`,
      transcription: 'three',
      webSessionId: SID,
      status: 'completed',
    });
    await store.create({
      voiceSampleFile: 'uploads/123-other.wav',
      transcription: 'other',
    });

    expect(await store.countActiveWebSessionJobs(SID)).toBe(2);
    await store.update(first.id, { status: 'failed' });
    expect(await store.countActiveWebSessionJobs(SID)).toBe(1);
  });

  it('counts jobs created inside the rate-limit window', async () => {
    const store = new InMemoryJobStore();
    const createdAt = Date.now();
    await store.create({
      voiceSampleFile: `uploads/${SID}/1-a.wav`,
      transcription: 'one',
      webSessionId: SID,
    });
    await store.create({
      voiceSampleFile: `uploads/${SID}/2-a.wav`,
      transcription: 'two',
      webSessionId: SID,
    });

    expect(await store.countWebSessionClones(SID, new Date(createdAt - 1000))).toBe(2);
    expect(await store.countWebSessionClones(SID, new Date(createdAt + 1000))).toBe(0);
  });

  it('atomically enforces the per-IP session creation limit', async () => {
    const store = new InMemoryJobStore();

    await expect(store.createWebSession(sessionInput())).resolves.toBe(true);
    await expect(
      store.createWebSession(sessionInput({ sessionId: 'b'.repeat(32) })),
    ).resolves.toBe(true);
    await expect(
      store.createWebSession(sessionInput({ sessionId: 'c'.repeat(32) })),
    ).resolves.toBe(false);

    expect(
      await store.countWebSessionsByIp('10.0.0.1', sessionInput().rateLimitSince),
    ).toBe(2);
  });

  it('does not count sessions from another IP or older than the window', async () => {
    const store = new InMemoryJobStore();
    await store.createWebSession(sessionInput());
    await store.createWebSession(
      sessionInput({ sessionId: 'b'.repeat(32), clientIp: '10.0.0.2' }),
    );

    expect(
      await store.countWebSessionsByIp('10.0.0.1', sessionInput().rateLimitSince),
    ).toBe(1);
    expect(
      await store.countWebSessionsByIp(
        '10.0.0.1',
        new Date(now.getTime() + 1000),
      ),
    ).toBe(0);
  });

  it('enforces the active-job cap when clones arrive in parallel', async () => {
    const store = new InMemoryJobStore();
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        store.createWebSessionJob({
          voiceSampleFile: `uploads/${SID}/${index}-a.wav`,
          transcription: 'parallel',
          webSessionId: SID,
          maxActiveJobs: 2,
          maxClonesPerHour: 10,
          clonesSince: new Date(now.getTime() - 60 * 60 * 1000),
          now,
        }),
      ),
    );

    expect(results.filter((r) => r.outcome === 'created')).toHaveLength(2);
    expect(results.filter((r) => r.outcome === 'active-limit')).toHaveLength(3);
    expect(await store.countActiveWebSessionJobs(SID)).toBe(2);
  });

  it('applies the hourly cap to finished jobs too', async () => {
    const store = new InMemoryJobStore();
    const input = {
      voiceSampleFile: `uploads/${SID}/1-a.wav`,
      transcription: 'hourly',
      webSessionId: SID,
      maxActiveJobs: 5,
      maxClonesPerHour: 1,
      clonesSince: new Date(now.getTime() - 60 * 60 * 1000),
      now,
    };
    const first = await store.createWebSessionJob(input);
    expect(first.outcome).toBe('created');
    if (first.outcome === 'created') {
      await store.update(first.job.id, { status: 'completed' });
    }

    await expect(store.createWebSessionJob(input)).resolves.toEqual({
      outcome: 'hourly-limit',
    });
  });

  it('refreshes a live session record and refuses a missing one', async () => {
    const store = new InMemoryJobStore();
    await store.createWebSession(sessionInput());
    const later = new Date(now.getTime() + 24 * 60 * 60 * 1000);

    await expect(
      store.refreshWebSession({ sessionId: SID, expiresAt: later, notBefore: now }),
    ).resolves.toBe(true);
    expect((await store.getWebSession(SID))?.expiresAt).toEqual(later);

    await store.deleteWebSession(SID);
    await expect(
      store.refreshWebSession({ sessionId: SID, expiresAt: later, notBefore: now }),
    ).resolves.toBe(false);
  });
});
