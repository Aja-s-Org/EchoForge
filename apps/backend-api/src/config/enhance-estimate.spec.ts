import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ENHANCE_DENOISE_CREDIT_RATE,
  enhanceCreditSeconds,
  enhanceDurationLimitSeconds,
  estimateEnhancement,
  getEnhanceGpuTimeModel,
  getEnhanceTimeModel,
  maxEnhanceSeconds,
  routeEnhancement,
} from './enhance-estimate.js';

describe('enhancement estimates (#162)', () => {
  it('uses the defaults: 90 s start-up, 0.075 s per second, an hour at most, 0.25 credits', () => {
    expect(DEFAULT_ENHANCE_DENOISE_CREDIT_RATE).toBe(0.25);
    const estimate = estimateEnhancement('denoise', 600, {});
    expect(estimate).toEqual({
      mode: 'denoise',
      durationSeconds: 600,
      estimatedSeconds: 135,
      creditSeconds: 150,
      creditRate: 0.25,
      maxDurationSeconds: 3600,
      backend: 'cpu',
    });
    // Short recordings still reserve at least one credit second; others round up.
    expect(estimateEnhancement('denoise', 0.5, {}).creditSeconds).toBe(1);
    expect(estimateEnhancement('denoise', 3, {}).creditSeconds).toBe(1);
    expect(estimateEnhancement('denoise', 61.2, {}).creditSeconds).toBe(16);
  });

  it('reads every value from the environment, per mode where it differs by mode', () => {
    const env = {
      VOICE_ENHANCE_STARTUP_SECONDS: '30',
      VOICE_ENHANCE_DENOISE_SECONDS_PER_SECOND: '0.05',
      VOICE_ENHANCE_STRONG_DENOISE_SECONDS_PER_SECOND: '2',
      VOICE_ENHANCE_MAX_PROCESSING_SECONDS: '100',
      VOICE_ENHANCE_STRONG_DENOISE_MAX_PROCESSING_SECONDS: '100',
      VOICE_ENHANCE_DENOISE_CREDIT_RATE: '0.5',
      VOICE_ENHANCE_STRONG_DENOISE_CREDIT_RATE: '3',
    };
    const estimate = estimateEnhancement('denoise', 61, env);
    expect(estimate.estimatedSeconds).toBe(Math.ceil(30 + 61 * 0.05));
    expect(estimate.maxDurationSeconds).toBe(2000);
    expect(estimate.creditRate).toBe(0.5);
    expect(estimate.creditSeconds).toBe(31);

    const strong = estimateEnhancement('strong_denoise', 10, env);
    expect(strong.estimatedSeconds).toBe(Math.ceil(30 + 10 * 2));
    expect(strong.maxDurationSeconds).toBe(50);
    expect(strong.creditRate).toBe(3);
    expect(strong.creditSeconds).toBe(30);
  });

  it('uses the strong-denoise per-mode cap for about eight minutes of audio by default', () => {
    expect(estimateEnhancement('strong_denoise', 10, {}).maxDurationSeconds).toBe(500);
  });

  it('ignores values that are not positive numbers', () => {
    const model = getEnhanceTimeModel('denoise', {
      VOICE_ENHANCE_STARTUP_SECONDS: 'soon',
      VOICE_ENHANCE_DENOISE_SECONDS_PER_SECOND: '0',
      VOICE_ENHANCE_MAX_PROCESSING_SECONDS: '-5',
    });
    expect(model).toEqual({
      startupSeconds: 90,
      secondsPerSecond: 0.075,
      maxProcessingSeconds: 270,
    });
    expect(estimateEnhancement('denoise', 10, { VOICE_ENHANCE_DENOISE_CREDIT_RATE: '' }).creditRate).toBe(
      DEFAULT_ENHANCE_DENOISE_CREDIT_RATE,
    );
  });

  it('prices and plans remove_music on its own (#169): 7 s per second, five minutes at most, 1 credit', () => {
    expect(estimateEnhancement('remove_music', 120, {})).toEqual({
      mode: 'remove_music',
      durationSeconds: 120,
      estimatedSeconds: 930,
      creditSeconds: 120,
      creditRate: 1,
      maxDurationSeconds: 300,
      backend: 'cpu',
    });
    // The shared cap (which Terraform always sets) does not shorten it; its own variable does.
    const shared = { VOICE_ENHANCE_MAX_PROCESSING_SECONDS: '270' };
    expect(estimateEnhancement('remove_music', 10, shared).maxDurationSeconds).toBe(300);
    expect(estimateEnhancement('denoise', 10, shared).maxDurationSeconds).toBe(3600);
    const env = {
      ...shared,
      VOICE_ENHANCE_REMOVE_MUSIC_SECONDS_PER_SECOND: '5',
      VOICE_ENHANCE_REMOVE_MUSIC_MAX_PROCESSING_SECONDS: '3000',
      VOICE_ENHANCE_REMOVE_MUSIC_CREDIT_RATE: '0.5',
    };
    const estimate = estimateEnhancement('remove_music', 61, env);
    expect(estimate.maxDurationSeconds).toBe(600);
    expect(estimate.estimatedSeconds).toBe(90 + 305);
    expect(estimate.creditSeconds).toBe(31);
    // Other modes keep their own settings.
    expect(estimateEnhancement('denoise', 61, env).creditRate).toBe(0.25);
  });

  it('estimates restore independently with its per-mode cap and credit rate (#170)', () => {
    expect(estimateEnhancement('restore', 60, {})).toEqual({
      mode: 'restore',
      durationSeconds: 60,
      estimatedSeconds: 1050,
      creditSeconds: 60,
      creditRate: 1,
      maxDurationSeconds: 150,
      backend: 'cpu',
    });

    const estimate = estimateEnhancement(
      'restore',
      60,
      {
        VOICE_ENHANCE_RESTORE_SECONDS_PER_SECOND: '4',
        VOICE_ENHANCE_RESTORE_MAX_PROCESSING_SECONDS: '1200',
        VOICE_ENHANCE_RESTORE_CREDIT_RATE: '1.5',
      },
    );
    expect(estimate.estimatedSeconds).toBe(330);
    expect(estimate.maxDurationSeconds).toBe(300);
    expect(estimate.creditSeconds).toBe(90);
    expect(estimate.creditRate).toBe(1.5);
  });

  it('keeps the longest recording inside a worker deadline when one is set', () => {
    const model = getEnhanceTimeModel('denoise', { VOICE_JOB_DEADLINE_SECONDS: '300' });
    // 300 s * 0.9 safety - 90 s start-up = 180 s of processing, at 0.075 s per second.
    expect(maxEnhanceSeconds(model)).toBe(2400);
  });

  it('charges whole credit seconds, at least one', () => {
    expect(enhanceCreditSeconds(0.2, 1)).toBe(1);
    expect(enhanceCreditSeconds(0.2, 0.25)).toBe(1);
    // Settlement at 0.25: 60.2 s measured is 15.05, so 16.
    expect(enhanceCreditSeconds(60.2, 0.25)).toBe(16);
    expect(enhanceCreditSeconds(60.2, 1.5)).toBe(91);
    // 0.1 * 3 is 0.30000000000000004 in floating point; still 1 second.
    expect(enhanceCreditSeconds(3, 0.1)).toBe(1);
    expect(enhanceCreditSeconds(30, 0.1)).toBe(3);
  });

  it('allows a little slack over the declared length', () => {
    expect(enhanceDurationLimitSeconds(100)).toBe(106);
  });
});

describe('enhancement GPU routing (#186)', () => {
  const GPU_ON = { VOICE_GPU_THRESHOLD_SECONDS: '300' };

  it('keeps every mode on the CPU when GPU routing is off', () => {
    for (const mode of ['denoise', 'strong_denoise', 'remove_music', 'restore'] as const) {
      expect(routeEnhancement(mode, 120, {}).backend).toBe('cpu');
      expect(estimateEnhancement(mode, 120, {}).backend).toBe('cpu');
      expect(getEnhanceGpuTimeModel(mode, {})).toBeUndefined();
    }
  });

  it('never routes denoise to the GPU, even when warm', () => {
    expect(getEnhanceGpuTimeModel('denoise', GPU_ON)).toBeUndefined();
    expect(routeEnhancement('denoise', 3000, GPU_ON, true).backend).toBe('cpu');
  });

  it('routes a heavy mode to the GPU once its CPU estimate is over the threshold', () => {
    // remove_music on CPU: 90 s + 7 s per second. 20 s is 230 s, 60 s is 510 s.
    expect(routeEnhancement('remove_music', 20, GPU_ON).backend).toBe('cpu');
    const route = routeEnhancement('remove_music', 60, GPU_ON);
    expect(route.backend).toBe('gpu');
    expect(route.estimatedSeconds).toBe(
      Math.ceil(route.model.startupSeconds + 60 * route.model.secondsPerSecond),
    );
    // The GPU accepts far longer recordings than the CPU's five minutes.
    expect(route.maxDurationSeconds).toBeGreaterThan(estimateEnhancement('remove_music', 60, {}).maxDurationSeconds);
  });

  it('uses a separate enhancement threshold when one is set', () => {
    const env = { ...GPU_ON, VOICE_ENHANCE_GPU_THRESHOLD_SECONDS: '1000' };
    expect(routeEnhancement('remove_music', 60, env).backend).toBe('cpu');
    expect(routeEnhancement('remove_music', 200, env).backend).toBe('gpu');
  });

  it('uses a warm GPU for a short job, without the cold start', () => {
    const route = routeEnhancement('restore', 10, GPU_ON, true);
    expect(route.backend).toBe('gpu');
    expect(route.model.startupSeconds).toBe(0);
  });

  it('reads the per-mode GPU rate and cap from the environment', () => {
    const model = getEnhanceGpuTimeModel('restore', {
      ...GPU_ON,
      VOICE_ENHANCE_GPU_STARTUP_SECONDS: '200',
      VOICE_ENHANCE_RESTORE_GPU_SECONDS_PER_SECOND: '0.5',
      VOICE_ENHANCE_RESTORE_GPU_MAX_PROCESSING_SECONDS: '1000',
    });
    expect(model).toMatchObject({ startupSeconds: 200, secondsPerSecond: 0.5, maxProcessingSeconds: 1000 });
  });

  describe('a recording over the CPU limit (#204)', () => {
    // The clone threshold Terraform deploys; no enhancement threshold is set.
    const DEPLOYED = { VOICE_GPU_THRESHOLD_SECONDS: '4500' };
    const CPU_LIMITS = { strong_denoise: 500, remove_music: 300, restore: 150 } as const;
    const MODES = ['strong_denoise', 'remove_music', 'restore'] as const;

    it.each(MODES)('routes %s just over its CPU limit to the GPU, with the GPU limit', (mode) => {
      const limit = CPU_LIMITS[mode];
      // At the limit the CPU estimate is under the threshold: still CPU.
      const atLimit = routeEnhancement(mode, limit, DEPLOYED);
      expect(atLimit.backend).toBe('cpu');
      expect(atLimit.maxDurationSeconds).toBe(limit);

      const duration = limit + 1;
      const cpuEstimate = routeEnhancement(mode, duration, {}).estimatedSeconds;
      expect(cpuEstimate).toBeLessThan(4500);

      const route = routeEnhancement(mode, duration, DEPLOYED);
      const gpu = getEnhanceGpuTimeModel(mode, DEPLOYED)!;
      expect(route.backend).toBe('gpu');
      // A cold route: the GPU start-up is part of the estimate.
      expect(route.model.startupSeconds).toBe(gpu.startupSeconds);
      expect(route.estimatedSeconds).toBe(
        Math.ceil(gpu.startupSeconds + duration * gpu.secondsPerSecond),
      );
      expect(route.maxDurationSeconds).toBe(maxEnhanceSeconds(gpu));
      expect(route.maxDurationSeconds).toBeGreaterThan(duration);

      // The estimate endpoint reports the same route and limit.
      expect(estimateEnhancement(mode, duration, DEPLOYED)).toMatchObject({
        backend: 'gpu',
        estimatedSeconds: route.estimatedSeconds,
        maxDurationSeconds: route.maxDurationSeconds,
      });
    });

    it.each(MODES)('uses the warm route for %s over its CPU limit when a GPU is warm', (mode) => {
      const route = routeEnhancement(mode, CPU_LIMITS[mode] + 1, DEPLOYED, true);
      expect(route.backend).toBe('gpu');
      expect(route.model.startupSeconds).toBe(0);
    });

    it.each(MODES)('keeps %s on the CPU, and over its limit, with routing off', (mode) => {
      const limit = CPU_LIMITS[mode];
      const estimate = estimateEnhancement(mode, limit + 1, {});
      expect(estimate.backend).toBe('cpu');
      expect(estimate.maxDurationSeconds).toBe(limit);
      // voice.service refuses it: the recording is longer than the limit.
      expect(estimate.durationSeconds).toBeGreaterThan(estimate.maxDurationSeconds);
    });

    it('still refuses a recording over the GPU limit, quoting the GPU limit', () => {
      const gpuLimit = maxEnhanceSeconds(getEnhanceGpuTimeModel('remove_music', DEPLOYED)!);
      const estimate = estimateEnhancement('remove_music', gpuLimit + 1, DEPLOYED);
      expect(estimate.backend).toBe('gpu');
      expect(estimate.maxDurationSeconds).toBe(gpuLimit);
    });

    it('keeps denoise on the CPU when it is over its limit', () => {
      const estimate = estimateEnhancement('denoise', 3601, DEPLOYED);
      expect(estimate.backend).toBe('cpu');
      expect(estimate.maxDurationSeconds).toBe(3600);
    });
  });

  it('keeps the credit rate whichever backend runs the job', () => {
    const cpu = estimateEnhancement('remove_music', 60, {});
    const gpu = estimateEnhancement('remove_music', 60, GPU_ON);
    expect(gpu.backend).toBe('gpu');
    expect(gpu.creditSeconds).toBe(cpu.creditSeconds);
    expect(gpu.creditRate).toBe(cpu.creditRate);
  });
});
