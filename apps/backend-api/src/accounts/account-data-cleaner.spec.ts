import { describe, expect, it } from 'vitest';
import { AccountDataCleaner } from './account-data-cleaner.js';
import { DatabaseService } from '../services/database.service.js';
import { InMemoryJobStore } from '../jobs/in-memory-job-store.js';
import { usageDay } from '../jobs/job-store.js';

const ADA = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const SID = 'a'.repeat(32);

describe('AccountDataCleaner (#116)', () => {
  it('removes the user’s per-user usage but keeps the day totals and other users', async () => {
    const store = new InMemoryJobStore();
    const today = usageDay();
    for (const sub of [ADA, BOB]) {
      const created = await store.createWebSessionJob({
        voiceSampleFile: `uploads/${SID}/a.wav`,
        transcription: 'Hello there.',
        webSessionId: SID,
        ownerSub: sub,
        maxActiveJobs: 50,
        maxClonesPerHour: 50,
        clonesSince: new Date(0),
        creditReservation: {
          seconds: 60,
          accounts: [
            {
              id: `user:${sub}:${today}`,
              allowanceSeconds: 900,
              expiresAt: new Date(Date.now() + 86_400_000),
            },
          ],
        },
      });
      if (created.outcome !== 'created') throw new Error(created.outcome);
      await store.claim(created.job.id, 'exec-1');
      await store.applyEvent({
        jobId: created.job.id,
        executionName: 'exec-1',
        seq: 1,
        type: 'completed',
        at: new Date().toISOString(),
        outputFile: `voice_results/${created.job.id}.wav`,
        durationMs: 20_000,
      });
    }

    await new AccountDataCleaner(new DatabaseService(store)).deleteCreditRecords(ADA);

    const [usage] = await store.getDailyUsage([today]);
    expect(usage?.users).toEqual({ [BOB]: 20 });
    expect(usage?.accountSeconds).toBe(40);
  });
});
