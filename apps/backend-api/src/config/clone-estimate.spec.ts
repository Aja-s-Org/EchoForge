import { describe, expect, it } from 'vitest';
import {
  CLONE_DEADLINE_SAFETY,
  DEFAULT_CLONE_SECONDS_PER_CHAR,
  DEFAULT_CLONE_STARTUP_SECONDS,
  estimateCloneSeconds,
  getCloneTimeModel,
  getGpuTimeModel,
  maxCloneChars,
  routeClone,
} from './clone-estimate';

const model = { startupSeconds: 100, secondsPerChar: 2, transcribeSeconds: 40, deadlineSeconds: 10_000 };

describe('clone time model', () => {
  it('uses the measured defaults without env and has no deadline locally', () => {
    expect(getCloneTimeModel({})).toEqual({
      startupSeconds: DEFAULT_CLONE_STARTUP_SECONDS,
      secondsPerChar: DEFAULT_CLONE_SECONDS_PER_CHAR,
      transcribeSeconds: 40,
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
      transcribeSeconds: 40,
      deadlineSeconds: 10500,
    });
    expect(getCloneTimeModel({ VOICE_JOB_DEADLINE_SECONDS: '0' }).deadlineSeconds).toBeUndefined();
  });

  it('estimates from the text length, adding Whisper only without a transcript', () => {
    expect(estimateCloneSeconds(250, true, model)).toBe(600);
    expect(estimateCloneSeconds(250, false, model)).toBe(640);
  });

  it('limits text to what fits in the deadline with a safety margin', () => {
    const limit = (10_000 * CLONE_DEADLINE_SAFETY - 100) / 2;
    expect(maxCloneChars(true, model)).toBe(Math.floor(limit));
    expect(maxCloneChars(false, model)).toBe(Math.floor(limit - 20));
    expect(maxCloneChars(true, { ...model, deadlineSeconds: undefined })).toBeUndefined();
  });
});

describe('GPU routing (#52)', () => {
  const env = {
    VOICE_CLONE_STARTUP_SECONDS: '210',
    VOICE_CLONE_SECONDS_PER_CHAR: '1.9',
    VOICE_JOB_DEADLINE_SECONDS: '10500',
  };
  const gpuEnv = {
    ...env,
    VOICE_GPU_THRESHOLD_SECONDS: '1800',
    VOICE_GPU_STARTUP_SECONDS: '400',
    VOICE_GPU_SECONDS_PER_CHAR: '0.05',
  };

  it('is off without a threshold: everything runs on CPU with the CPU limit', () => {
    expect(getGpuTimeModel(env)).toBeUndefined();
    const route = routeClone(4000, true, env);
    expect(route.backend).toBe('cpu');
    expect(route.estimatedSeconds).toBe(210 + 4000 * 1.9);
    expect(route.maxChars).toBe(4863);
  });

  it('keeps texts at or under the threshold on CPU', () => {
    // 210 + 836 * 1.9 = 1798.4 s, under 1800 s.
    const route = routeClone(836, true, gpuEnv);
    expect(route.backend).toBe('cpu');
    expect(route.estimatedSeconds).toBe(1799);
  });

  it('sends longer texts to the GPU with the GPU estimate and limit', () => {
    const route = routeClone(5000, true, gpuEnv);
    expect(route.backend).toBe('gpu');
    expect(route.estimatedSeconds).toBe(400 + 5000 * 0.05);
    // The 5000-character schema maximum fits the GPU model easily.
    expect(route.maxChars).toBeGreaterThan(5000);
    expect(route.model.deadlineSeconds).toBe(10500);
  });

  it('counts Whisper against the CPU threshold when there is no sampleTranscript', () => {
    // 210 + 40 + 820 * 1.9 = 1808 s without a transcript, 1768 s with one.
    expect(routeClone(820, false, gpuEnv).backend).toBe('gpu');
    expect(routeClone(820, true, gpuEnv).backend).toBe('cpu');
  });
});
