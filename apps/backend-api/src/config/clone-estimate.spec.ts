import { describe, expect, it } from 'vitest';
import {
  CLONE_DEADLINE_SAFETY,
  DEFAULT_CLONE_SECONDS_PER_CHAR,
  DEFAULT_CLONE_STARTUP_SECONDS,
  estimateCloneSeconds,
  estimateSampleCleanupSeconds,
  getCloneTimeModel,
  getGpuTimeModel,
  maxCloneChars,
  routeClone,
  splitPartCount,
} from './clone-estimate.js';

const model = { startupSeconds: 100, secondsPerChar: 2, deadlineSeconds: 10_000 };

describe('clone time model', () => {
  it('adds the measured sample denoise time to the clone estimate (#163, #175)', () => {
    expect(estimateSampleCleanupSeconds(0)).toBe(0);
    // 4 s to copy and load DeepFilterNet3, then 0.06 s per sample second.
    expect(estimateSampleCleanupSeconds(8)).toBe(5);
    expect(estimateSampleCleanupSeconds(10)).toBe(5);
    // Only the first ten seconds are cleaned.
    expect(estimateSampleCleanupSeconds(30)).toBe(5);
    expect(
      routeClone(
        10,
        { VOICE_CLONE_STARTUP_SECONDS: '100', VOICE_CLONE_SECONDS_PER_CHAR: '0.45' },
        false,
        estimateSampleCleanupSeconds(8),
      ).estimatedSeconds,
    ).toBe(110);
  });

  it('uses the measured defaults without env and has no deadline locally', () => {
    expect(getCloneTimeModel({})).toEqual({
      startupSeconds: DEFAULT_CLONE_STARTUP_SECONDS,
      secondsPerChar: DEFAULT_CLONE_SECONDS_PER_CHAR,
    });
  });

  it('reads Terraform env and ignores invalid values', () => {
    expect(
      getCloneTimeModel({
        VOICE_CLONE_STARTUP_SECONDS: '90',
        VOICE_CLONE_SECONDS_PER_CHAR: '1.5',
        VOICE_CLONE_TRANSCRIBE_SECONDS: 'nope',
        VOICE_JOB_DEADLINE_SECONDS: '10500',
      }),
    ).toEqual({
      startupSeconds: 90,
      secondsPerChar: 1.5,
      deadlineSeconds: 10500,
    });
    expect(getCloneTimeModel({ VOICE_JOB_DEADLINE_SECONDS: '0' }).deadlineSeconds).toBeUndefined();
  });

  it('estimates from the text length alone (#121: no Whisper allowance)', () => {
    expect(estimateCloneSeconds(250, model)).toBe(600);
    // The old transcribe settings are no longer read.
    expect(
      getCloneTimeModel({ VOICE_CLONE_TRANSCRIBE_SECONDS: '40', VOICE_CLONE_STARTUP_SECONDS: '100' }),
    ).not.toHaveProperty('transcribeSeconds');
  });

  it('limits text to what fits in the deadline with a safety margin', () => {
    const limit = (10_000 * CLONE_DEADLINE_SAFETY - 100) / 2;
    expect(maxCloneChars(model)).toBe(Math.floor(limit));
    expect(maxCloneChars({ ...model, deadlineSeconds: undefined })).toBeUndefined();
  });
});

describe('GPU routing (#52)', () => {
  const env = {
    VOICE_CLONE_STARTUP_SECONDS: '210',
    VOICE_CLONE_SECONDS_PER_CHAR: '1.9',
    VOICE_JOB_DEADLINE_SECONDS: '10500',
    // Splitting has its own tests below.
    VOICE_SPLIT_MAX_PARTS: '1',
  };
  const gpuEnv = {
    ...env,
    VOICE_GPU_THRESHOLD_SECONDS: '1800',
    VOICE_GPU_STARTUP_SECONDS: '400',
    VOICE_GPU_SECONDS_PER_CHAR: '0.05',
  };

  it('is off without a threshold: everything runs on CPU with the CPU limit', () => {
    expect(getGpuTimeModel(env)).toBeUndefined();
    const route = routeClone(4000, env);
    expect(route.backend).toBe('cpu');
    expect(route.estimatedSeconds).toBe(210 + 4000 * 1.9);
    expect(route.maxChars).toBe(4863);
  });

  it('keeps texts at or under the threshold on CPU', () => {
    // 210 + 836 * 1.9 = 1798.4 s, under 1800 s.
    const route = routeClone(836, gpuEnv);
    expect(route.backend).toBe('cpu');
    expect(route.estimatedSeconds).toBe(1799);
  });

  it('sends longer texts to the GPU with the GPU estimate and limit', () => {
    const route = routeClone(5000, gpuEnv);
    expect(route.backend).toBe('gpu');
    expect(route.estimatedSeconds).toBe(400 + 5000 * 0.05);
    // The 5000-character schema maximum fits the GPU model easily.
    expect(route.maxChars).toBeGreaterThan(5000);
    expect(route.model.deadlineSeconds).toBe(10500);
  });

  it('adds nothing for transcription, even with the old transcribe settings (#121)', () => {
    // 210 + 820 * 1.9 = 1768 s, under the 1800 s threshold.
    const withOldSettings = {
      ...gpuEnv,
      VOICE_CLONE_TRANSCRIBE_SECONDS: '40',
      VOICE_GPU_TRANSCRIBE_SECONDS: '10',
    };
    expect(routeClone(820, withOldSettings)).toMatchObject({ backend: 'cpu', estimatedSeconds: 1768 });
    expect(routeClone(5000, withOldSettings).estimatedSeconds).toBe(400 + 5000 * 0.05);
  });
});

describe('CPU split routing (#52)', () => {
  const env = {
    VOICE_CLONE_STARTUP_SECONDS: '210',
    VOICE_CLONE_SECONDS_PER_CHAR: '1.9',
    VOICE_JOB_DEADLINE_SECONDS: '3600',
  };

  it('keeps texts under the split threshold in one task', () => {
    // 210 + 800 * 1.9 = 1730 s, under the 1800 s default threshold.
    const route = routeClone(800, env);
    expect(route).toMatchObject({ backend: 'cpu', parts: 1, estimatedSeconds: 1730 });
  });

  it('splits longer texts into enough parts to stay near the target', () => {
    // 1710 s of generation: two parts of about 20 minutes or less.
    expect(routeClone(900, env).parts).toBe(2);
    const route = routeClone(5000, env);
    expect(route.backend).toBe('cpu');
    expect(route.parts).toBe(4);
    // 210 + 1250 * 1.15 * 1.9 + 30 = 2971.25 s: the longest part plus joining.
    expect(route.estimatedSeconds).toBe(2972);
    // Four parts of floor((3600 * 0.9 - 240) / 1.9) = 1578 characters, less the imbalance.
    expect(route.maxChars).toBe(5488);
  });

  it('splits a text over the single-task limit even under the threshold', () => {
    const lenient = { ...env, VOICE_SPLIT_THRESHOLD_SECONDS: '100000' };
    expect(routeClone(1500, lenient).parts).toBe(1);
    // The single-task limit is floor((3240 - 210) / 1.9) = 1594 characters;
    // 3800 s of generation at a 1200 s target is four parts.
    expect(routeClone(2000, lenient).parts).toBe(4);
  });

  it('is off with VOICE_SPLIT_MAX_PARTS=1 and capped by it otherwise', () => {
    expect(routeClone(5000, { ...env, VOICE_SPLIT_MAX_PARTS: '1' })).toMatchObject({
      parts: 1,
      maxChars: 1594,
    });
    expect(routeClone(5000, { ...env, VOICE_SPLIT_MAX_PARTS: '3' }).parts).toBe(3);
    const model = { startupSeconds: 0, secondsPerChar: 1 };
    const split = { thresholdSeconds: 0, targetSeconds: 100, maxParts: 16, assembleSeconds: 0 };
    expect(splitPartCount(50, model, split)).toBe(2);
    expect(splitPartCount(10_000, model, split)).toBe(16);
  });

  it('prefers the GPU when it is switched on', () => {
    const route = routeClone(5000, { ...env, VOICE_GPU_THRESHOLD_SECONDS: '1800' });
    expect(route).toMatchObject({ backend: 'gpu', parts: 1 });
  });
});
