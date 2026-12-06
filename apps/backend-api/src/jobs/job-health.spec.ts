import { describe, expect, it } from 'vitest';
import {
  FRIENDLY_FAILURE_MESSAGE,
  FRIENDLY_TIMEOUT_MESSAGE,
  StuckJobLimits,
  generatedFraction,
  hardLimitAt,
  jobProgressPercent,
  stuckJob,
  userFacingJobError,
} from './job-health';
import { VoiceJob, eventTransition, makeVoiceJob } from './job-store';

const NOW = new Date('2026-12-06T12:00:00.000Z');
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000);
const iso = (seconds: number) => ago(seconds).toISOString();

function job(patch: Partial<VoiceJob> = {}): VoiceJob {
  return {
    ...makeVoiceJob(
      { voiceSampleFile: 'uploads/a.wav', transcription: 'Hello there.' },
      { now: ago(600) },
    ),
    ...patch,
  };
}

/** A split clone of three parts of 100, 100 and 200 characters. */
function split(patch: Partial<VoiceJob> = {}): VoiceJob {
  return job({
    partTexts: ['a'.repeat(100), 'b'.repeat(100), 'c'.repeat(200)],
    status: 'generating',
    executionName: 'exec-1',
    startedAt: ago(300),
    dispatchedAt: ago(360),
    leaseUntil: new Date(ago(360).getTime() + 600_000),
    estimatedTime: 1200,
    ...patch,
  });
}

const limits: StuckJobLimits = {
  partHeartbeatTimeoutMs: 90_000,
  hardLimitFactor: 2,
  hardLimitMarginMs: 600_000,
  maxRuntimeMs: 3 * 60 * 60 * 1000,
};

describe('jobProgressPercent (#132)', () => {
  it('uses fixed slices for start-up and saving', () => {
    expect(jobProgressPercent(job({ status: 'queued' }))).toBe(0);
    expect(jobProgressPercent(job({ status: 'dispatched' }))).toBe(2);
    expect(jobProgressPercent(job({ status: 'running' }))).toBe(4);
    expect(jobProgressPercent(job({ status: 'transcribing' }))).toBe(7);
    expect(jobProgressPercent(job({ status: 'generating' }))).toBe(10);
    expect(jobProgressPercent(job({ status: 'uploading' }))).toBe(90);
    expect(jobProgressPercent(job({ status: 'completed' }))).toBe(100);
    expect(jobProgressPercent(job({ status: 'failed' }))).toBeUndefined();
  });

  it('counts chunks for a single-task clone', () => {
    const generating = job({
      status: 'generating',
      progress: { stage: 'generating', current: 2, total: 8 },
    });
    expect(generatedFraction(generating)).toBe(0.25);
    expect(jobProgressPercent(generating)).toBe(30);
  });

  it('divides chunks done by the total chunks across every part', () => {
    const generating = split({
      parts: {
        '0': { stage: 'uploading', current: 4, total: 4, lastSeq: 5 },
        '1': { stage: 'generating', current: 2, total: 4, lastSeq: 4 },
        '2': { stage: 'generating', current: 1, total: 8, lastSeq: 4 },
      },
    });
    // (4 + 2 + 1) / (4 + 4 + 8)
    expect(generatedFraction(generating)).toBeCloseTo(7 / 16);
    expect(jobProgressPercent(generating)).toBe(Math.floor(10 + 80 * (7 / 16)));
  });

  it('estimates a part with no chunk count yet from its text length', () => {
    const generating = split({
      parts: {
        '0': { stage: 'generating', current: 2, total: 4, lastSeq: 3 },
        '1': { stage: 'running', lastSeq: 1 },
      },
    });
    // 4 chunks per 100 characters: part 1 is about 4 and part 2 about 8.
    expect(generatedFraction(generating)).toBeCloseTo(2 / 16);
  });

  it('counts a part that recorded its WAV as done, and is 90 while joining', () => {
    const generating = split({
      parts: { '0': { stage: 'generating', current: 4, total: 4, lastSeq: 3 } },
      partOutputs: { '1': 'voice_results/x-part1.wav' },
    });
    // Part 1 is done (est. 4 of 4); part 2 unknown (est. 8, 0 done).
    expect(generatedFraction(generating)).toBeCloseTo(8 / 16);
    expect(jobProgressPercent({ ...generating, status: 'uploading' })).toBe(90);
  });

  it('is unknown before any part reports chunks', () => {
    expect(generatedFraction(split())).toBeUndefined();
    expect(jobProgressPercent(split())).toBe(10);
  });

  it('keeps a part’s chunk counts through its uploading and partCompleted events', () => {
    let current = split({ status: 'running', parts: undefined });
    const apply = (seq: number, type: 'generating' | 'uploading' | 'partCompleted', extra = {}) => {
      const transition = eventTransition(current, {
        jobId: current.id,
        executionName: 'exec-1',
        seq,
        part: 0,
        type,
        at: NOW.toISOString(),
        ...extra,
      });
      current = { ...current, ...transition!.patch };
    };
    apply(1, 'generating', { current: 4, total: 4 });
    apply(2, 'uploading');
    expect(current.parts?.['0']).toMatchObject({ stage: 'uploading', current: 4, total: 4 });
    apply(3, 'partCompleted');
    expect(current.parts?.['0']).toMatchObject({ stage: 'partCompleted', current: 4, total: 4 });
  });
});

describe('stuckJob (#132)', () => {
  const claimed = { '0': iso(300), '1': iso(300), '2': iso(300) };

  it('leaves a healthy split clone alone', () => {
    expect(
      stuckJob(
        split({ partClaims: claimed, partHeartbeats: { '0': iso(10), '1': iso(20), '2': iso(30) } }),
        NOW,
        limits,
      ),
    ).toBeUndefined();
  });

  it('fails a split clone when one part goes stale while the others are healthy', () => {
    expect(
      stuckJob(
        split({ partClaims: claimed, partHeartbeats: { '0': iso(10), '1': iso(120), '2': iso(5) } }),
        NOW,
        limits,
      ),
    ).toEqual({ kind: 'stale-part', part: 1, error: 'Part 1 stopped sending heartbeats' });
  });

  it('uses the claim time for a part that died before its first heartbeat', () => {
    expect(
      stuckJob(split({ partClaims: claimed, partHeartbeats: { '0': iso(10), '1': iso(10) } }), NOW, limits),
    ).toMatchObject({ kind: 'stale-part', part: 2 });
  });

  it('skips parts that already recorded their WAV', () => {
    expect(
      stuckJob(
        split({
          partClaims: claimed,
          partHeartbeats: { '0': iso(200), '1': iso(10), '2': iso(10) },
          partOutputs: { '0': 'voice_results/x-part0.wav' },
        }),
        NOW,
        limits,
      ),
    ).toBeUndefined();
  });

  it('leaves part heartbeats to the job heartbeat for a worker that writes none', () => {
    expect(stuckJob(split({ partClaims: claimed }), NOW, limits)).toBeUndefined();
  });

  it('fails a split clone whose part never claimed by the end of the lease', () => {
    const waiting = split({
      partClaims: { '0': iso(300), '2': iso(300) },
      partHeartbeats: { '0': iso(10), '2': iso(10) },
    });
    expect(stuckJob(waiting, NOW, limits)).toBeUndefined();
    expect(stuckJob({ ...waiting, leaseUntil: ago(1) }, NOW, limits)).toEqual({
      kind: 'unclaimed-part',
      part: 1,
      error: 'Part 1 never started before its launch lease ran out',
    });
    // Without a recorded lease, the default lease from dispatch applies.
    expect(
      stuckJob({ ...waiting, leaseUntil: undefined, dispatchedAt: ago(601) }, NOW, limits),
    ).toMatchObject({ kind: 'unclaimed-part', part: 1 });
  });

  it('fails any running clone past estimate x 2 + margin, capped', () => {
    const single = job({ status: 'generating', startedAt: ago(3000), estimatedTime: 1200 });
    // 1200 x 2 + 600 = 3000 s
    expect(hardLimitAt(single, limits)).toEqual(NOW);
    expect(stuckJob(single, NOW, limits)).toEqual({
      kind: 'over-limit',
      error: 'Job did not finish within its hard limit of 3000 s',
    });
    expect(stuckJob({ ...single, startedAt: ago(2999) }, NOW, limits)).toBeUndefined();

    // The cap wins over a long estimate, and applies alone without one.
    const capped = { ...limits, maxRuntimeMs: 1000_000 };
    expect(stuckJob(job({ status: 'running', startedAt: ago(1000), estimatedTime: 5000 }), NOW, capped))
      .toMatchObject({ kind: 'over-limit' });
    expect(stuckJob(job({ status: 'running', startedAt: ago(1000) }), NOW, capped))
      .toMatchObject({ kind: 'over-limit' });
  });

  it('ignores queued, dispatched and finished jobs', () => {
    for (const status of ['queued', 'dispatched', 'completed', 'failed'] as const) {
      expect(stuckJob(job({ status, startedAt: ago(100_000) }), NOW, limits)).toBeUndefined();
    }
  });
});

describe('userFacingJobError (#132)', () => {
  it('hides raw worker errors and explains timeouts', () => {
    expect(userFacingJobError('RuntimeError: CUDA out of memory at /app/x.py')).toBe(
      FRIENDLY_FAILURE_MESSAGE,
    );
    expect(userFacingJobError(undefined)).toBe(FRIENDLY_FAILURE_MESSAGE);
    expect(userFacingJobError('TimeoutError: the voice job did not finish')).toBe(
      FRIENDLY_TIMEOUT_MESSAGE,
    );
  });
});
