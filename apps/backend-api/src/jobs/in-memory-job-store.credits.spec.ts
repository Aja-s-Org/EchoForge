import { describe, expect, it } from 'vitest';
import { creditStoreContract } from './credit-store-contract.js';
import { InMemoryJobStore } from './in-memory-job-store.js';
import { VoiceJob } from './job-store.js';

describe('InMemoryJobStore credits (#115)', () => {
  creditStoreContract(() => new InMemoryJobStore());

  it('lets the sweep settle a clone the worker finished by writing directly', async () => {
    const store = new InMemoryJobStore();
    const sid = 'f'.repeat(32);
    const result = await store.createWebSessionJob({
      voiceSampleFile: `uploads/${sid}/a.wav`,
      transcription: 'Hello',
      webSessionId: sid,
      maxActiveJobs: 5,
      maxClonesPerHour: 5,
      clonesSince: new Date(0),
      creditReservation: {
        seconds: 60,
        accounts: [
          { id: 'user:k:d', allowanceSeconds: 900, expiresAt: new Date() },
        ],
      },
    });
    if (result.outcome !== 'created') throw new Error(result.outcome);
    // The worker's fallback writes the document without going through the
    // store's terminal paths (its publish failed).
    const jobs = (store as unknown as { jobs: Map<string, VoiceJob> }).jobs;
    jobs.set(result.job.id, {
      ...jobs.get(result.job.id)!,
      status: 'completed',
      outputFile: 'voice_results/x.wav',
      audioDurationMs: 30_500,
    });

    expect(await store.settleTerminalCredits()).toBe(1);
    expect(await store.settleTerminalCredits()).toBe(0);
    expect((await store.getCreditBalances(['user:k:d']))[0]?.usedSeconds).toBe(
      31
    );
    expect((await store.get(result.job.id))?.credits).toEqual({
      reservedSeconds: 60,
      chargedSeconds: 31,
    });
  });

  it('caps an enhancement the sweep settles at its quote (#162)', async () => {
    const store = new InMemoryJobStore();
    const sid = 'a'.repeat(32);
    const result = await store.createWebSessionJob({
      voiceSampleFile: `uploads/${sid}/a.wav`,
      transcription: '',
      webSessionId: sid,
      maxActiveJobs: 5,
      maxClonesPerHour: 5,
      clonesSince: new Date(0),
      kind: 'enhance',
      enhancement: {
        mode: 'denoise',
        durationSeconds: 61,
        creditRate: 0.25,
        sampleRate: 48000,
        outputFormat: 'wav',
      },
      creditReservation: {
        seconds: 16,
        accounts: [{ id: 'user:e:d', allowanceSeconds: 900, expiresAt: new Date() }],
      },
    });
    if (result.outcome !== 'created') throw new Error(result.outcome);
    const jobs = (store as unknown as { jobs: Map<string, VoiceJob> }).jobs;
    jobs.set(result.job.id, {
      ...result.job,
      status: 'completed',
      outputFile: 'voice_results/x.wav',
      // 64.5 s × 0.25 would be 17, more than the 16 quoted.
      audioDurationMs: 64_500,
    });

    expect(await store.settleTerminalCredits()).toBe(1);
    expect((await store.getCreditBalances(['user:e:d']))[0]?.usedSeconds).toBe(16);
    expect((await store.get(result.job.id))?.credits).toEqual({
      reservedSeconds: 16,
      chargedSeconds: 16,
    });
  });
});
