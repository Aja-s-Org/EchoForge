/**
 * Voice enhancement (#162): how long a job takes, the longest recording
 * accepted, and what it costs in credits.
 *
 * Processing time grows linearly with the length of the recording, on top of
 * a fixed cost per job (task start, model copy and load, the first model
 * call). The defaults come from DeepFilterNet3 measured on the Fargate
 * Graviton task (#167, docs/performance/enhancement.md), with the headroom
 * given below. Strong denoise is not benchmarked on the target task yet, so
 * it uses a conservative per-mode rate and processing cap.
 *
 * `denoise` always runs on the CPU task: a cold GPU start takes longer than
 * the CPU task needs for an hour of audio (see the same page). The heavy
 * modes run on the GPU task when GPU routing is on (#186) and the CPU would
 * take too long, the recording is over the CPU limit (#204), or a GPU task is
 * already warm; see `routeEnhancement`.
 */
import { CLONE_DEADLINE_SAFETY } from './clone-estimate.js';
import { nonNegative, positive } from './env-number.js';
import type { EnhanceMode } from './voice-constants.js';

/**
 * Fixed per-job time: task start (44-58 s measured), model copy and load
 * (about 2 s), and the first model call in a fresh task, which takes 12-17 s
 * longer than later ones. The slowest job measured spent about 80 s on
 * these; 90 s leaves 10 s for a slower start.
 */
export const DEFAULT_ENHANCE_STARTUP_SECONDS = 90;
/**
 * Processing seconds per second of recording for `denoise`, on the 4 vCPU
 * Fargate Graviton task: 0.043-0.045 on Graviton3 and 0.062-0.063 on the
 * Graviton2 hosts Fargate sometimes uses, plus about 0.002 to encode and
 * upload the result. The default is the slowest of these (0.065) plus 15%.
 */
export const DEFAULT_ENHANCE_DENOISE_SECONDS_PER_SECOND = 0.075;
/**
 * The most processing time one job may be planned for. The longest
 * `denoise` recording accepted is this divided by its rate: 3,600 s (one
 * hour) with the defaults, which the worker handled in 2.5 GB of the task's
 * 16 GiB. `strong_denoise` and `remove_music` use their per-mode caps instead.
 */
export const DEFAULT_ENHANCE_MAX_PROCESSING_SECONDS = 270;
/**
 * Processing seconds per second of recording for `strong_denoise` (MossFormer2_SE_48K, #168).
 * Much heavier than DeepFilterNet3; conservative default until measured on the target CPU task.
 * Override with VOICE_ENHANCE_STRONG_DENOISE_SECONDS_PER_SECOND after a measurement.
 */
export const DEFAULT_ENHANCE_STRONG_DENOISE_SECONDS_PER_SECOND = 1.2;
/**
 * Per-mode processing budget for strong_denoise: 600 s permits 500 s
 * (8 min 20 s) of input at the conservative 1.2 rate, plus shared startup.
 */
export const DEFAULT_ENHANCE_STRONG_DENOISE_MAX_PROCESSING_SECONDS = 600;
/**
 * Credit seconds charged per second of input, per mode (#162): denoising a
 * minute of recording costs 15 credit seconds. Configurable with
 * VOICE_ENHANCE_DENOISE_CREDIT_RATE.
 */
export const DEFAULT_ENHANCE_DENOISE_CREDIT_RATE = 0.25;
/**
 * Processing seconds per second of recording for `remove_music` (#169,
 * Mel-Band RoFormer), on the same task: 4.23 on Graviton3 for a two-minute
 * recording (4.4-4.8 for 30 s), plus about 0.002 to encode and upload.
 * Graviton2 was not measured; it ran DeepFilterNet3 1.4 times slower, so the
 * default is the Graviton3 rate times 1.4, plus 15%, rounded up.
 */
export const DEFAULT_ENHANCE_REMOVE_MUSIC_SECONDS_PER_SECOND = 7;
/**
 * The most processing time one `remove_music` job may be planned for
 * (`VOICE_ENHANCE_REMOVE_MUSIC_MAX_PROCESSING_SECONDS`). The model is about 90
 * times slower than DeepFilterNet3 on the CPU task, so the shared 270 s would
 * allow under a minute of recording; 2,100 s (35 minutes) allows five.
 */
export const DEFAULT_ENHANCE_REMOVE_MUSIC_MAX_PROCESSING_SECONDS = 2100;
/**
 * Credit seconds per second of input for `remove_music`: a minute of
 * recording costs a minute of credits (VOICE_ENHANCE_REMOVE_MUSIC_CREDIT_RATE).
 */
export const DEFAULT_ENHANCE_REMOVE_MUSIC_CREDIT_RATE = 1;

/**
 * Credit seconds per second of input for `strong_denoise` (#168). Higher than
 * denoise because the model is much heavier. Override with
 * VOICE_ENHANCE_STRONG_DENOISE_CREDIT_RATE after cost/RTF measurement.
 */
export const DEFAULT_ENHANCE_STRONG_DENOISE_CREDIT_RATE = 1.0;
/**
 * Processing seconds per second for `restore` (#170): local 4-thread WSL
 * measured RTF 9.612. Graviton ran #169's model about 1.45 times slower than a
 * local CPU, so the default allows about 14 plus 15%. Fargate/T4 remain
 * unmeasured.
 */
export const DEFAULT_ENHANCE_RESTORE_SECONDS_PER_SECOND = 16;
/** A 2,400 s budget allows 150 s of audio at the conservative 16 s/s rate. */
export const DEFAULT_ENHANCE_RESTORE_MAX_PROCESSING_SECONDS = 2400;
/** Credit seconds charged per second of `restore` input. */
export const DEFAULT_ENHANCE_RESTORE_CREDIT_RATE = 1;

/**
 * GPU routing for heavy enhancement modes (#186). Routing is on only when the
 * clone GPU switch is on (VOICE_GPU_THRESHOLD_SECONDS > 0), the same switch as
 * clones. Denoise never routes to GPU: a cold GPU start is longer than an hour
 * of denoise on CPU.
 */
export const DEFAULT_ENHANCE_GPU_THRESHOLD_SECONDS = 0;
/** Shared GPU task startup/cold-start allowance, seconds. */
export const DEFAULT_ENHANCE_GPU_STARTUP_SECONDS = 280;

export const DEFAULT_ENHANCE_STRONG_DENOISE_GPU_SECONDS_PER_SECOND = 0.025;
export const DEFAULT_ENHANCE_STRONG_DENOISE_GPU_MAX_PROCESSING_SECONDS = 180;
export const DEFAULT_ENHANCE_REMOVE_MUSIC_GPU_SECONDS_PER_SECOND = 0.12;
export const DEFAULT_ENHANCE_REMOVE_MUSIC_GPU_MAX_PROCESSING_SECONDS = 864;
export const DEFAULT_ENHANCE_RESTORE_GPU_SECONDS_PER_SECOND = 0.34;
export const DEFAULT_ENHANCE_RESTORE_GPU_MAX_PROCESSING_SECONDS = 2450;

type Env = Record<string, string | undefined>;

/** `VOICE_ENHANCE_<MODE>_...`: one variable per mode, so new modes add their own. */
function modeVar(mode: EnhanceMode, suffix: string): string {
  return `VOICE_ENHANCE_${mode.toUpperCase()}_${suffix}`;
}

const SECONDS_PER_SECOND: Record<EnhanceMode, number> = {
  denoise: DEFAULT_ENHANCE_DENOISE_SECONDS_PER_SECOND,
  strong_denoise: DEFAULT_ENHANCE_STRONG_DENOISE_SECONDS_PER_SECOND,
  remove_music: DEFAULT_ENHANCE_REMOVE_MUSIC_SECONDS_PER_SECOND,
  restore: DEFAULT_ENHANCE_RESTORE_SECONDS_PER_SECOND,
};

/**
 * Modes planned for longer than VOICE_ENHANCE_MAX_PROCESSING_SECONDS; each
 * can be set with `VOICE_ENHANCE_<MODE>_MAX_PROCESSING_SECONDS`.
 */
const MAX_PROCESSING_SECONDS: Partial<Record<EnhanceMode, number>> = {
  strong_denoise: DEFAULT_ENHANCE_STRONG_DENOISE_MAX_PROCESSING_SECONDS,
  remove_music: DEFAULT_ENHANCE_REMOVE_MUSIC_MAX_PROCESSING_SECONDS,
  restore: DEFAULT_ENHANCE_RESTORE_MAX_PROCESSING_SECONDS,
};

const CREDIT_RATES: Record<EnhanceMode, number> = {
  denoise: DEFAULT_ENHANCE_DENOISE_CREDIT_RATE,
  strong_denoise: DEFAULT_ENHANCE_STRONG_DENOISE_CREDIT_RATE,
  remove_music: DEFAULT_ENHANCE_REMOVE_MUSIC_CREDIT_RATE,
  restore: DEFAULT_ENHANCE_RESTORE_CREDIT_RATE,
};

export interface EnhanceTimeModel {
  startupSeconds: number;
  /** Processing seconds per second of input audio. */
  secondsPerSecond: number;
  maxProcessingSeconds: number;
  /** When the worker stops itself; unset on AWS and in local runs. */
  deadlineSeconds?: number;
}

export function getEnhanceTimeModel(mode: EnhanceMode, env: Env = process.env): EnhanceTimeModel {
  const deadline = positive(env['VOICE_JOB_DEADLINE_SECONDS'], 0);
  return {
    startupSeconds: positive(env['VOICE_ENHANCE_STARTUP_SECONDS'], DEFAULT_ENHANCE_STARTUP_SECONDS),
    secondsPerSecond: positive(env[modeVar(mode, 'SECONDS_PER_SECOND')], SECONDS_PER_SECOND[mode]),
    maxProcessingSeconds: positive(
      env[modeVar(mode, 'MAX_PROCESSING_SECONDS')],
      MAX_PROCESSING_SECONDS[mode] ??
        positive(env['VOICE_ENHANCE_MAX_PROCESSING_SECONDS'], DEFAULT_ENHANCE_MAX_PROCESSING_SECONDS),
    ),
    ...(deadline > 0 ? { deadlineSeconds: deadline } : {}),
  };
}

/** Expected seconds from the start of the job to the result. */
export function estimateEnhanceSeconds(durationSeconds: number, model: EnhanceTimeModel): number {
  return Math.ceil(model.startupSeconds + Math.max(0, durationSeconds) * model.secondsPerSecond);
}

/**
 * The longest recording accepted, from the rate: whatever fits in the mode's
 * processing budget, and before the worker's deadline when one is set.
 */
export function maxEnhanceSeconds(model: EnhanceTimeModel): number {
  let limit = model.maxProcessingSeconds / model.secondsPerSecond;
  if (model.deadlineSeconds !== undefined) {
    const budget = model.deadlineSeconds * CLONE_DEADLINE_SAFETY - model.startupSeconds;
    limit = Math.min(limit, Math.max(0, budget) / model.secondsPerSecond);
  }
  return Math.floor(limit);
}

/** Credit seconds per input second for `mode` (`VOICE_ENHANCE_<MODE>_CREDIT_RATE`). */
export function enhanceCreditRate(mode: EnhanceMode, env: Env = process.env): number {
  return positive(env[modeVar(mode, 'CREDIT_RATE')], CREDIT_RATES[mode]);
}

/**
 * Credit seconds for enhancing `durationSeconds` of audio at `rate`, rounded
 * up to a whole second and never less than one, like a clone's reservation.
 */
export function enhanceCreditSeconds(durationSeconds: number, rate: number): number {
  const seconds = Math.max(0, durationSeconds) * rate;
  // Round away floating-point noise first, as estimateCreditSeconds does.
  return Math.max(1, Math.ceil(Number(seconds.toFixed(6))));
}

/**
 * The longest recording the worker accepts for a job declared as
 * `durationSeconds` long: 5% and a second of slack for how browsers and the
 * worker's decoder measure length. Anything longer fails (and is refunded)
 * rather than being enhanced for credits reserved for a shorter one. The
 * Python worker applies the same rule (enhance.py, `duration_limit_seconds`).
 */
export function enhanceDurationLimitSeconds(durationSeconds: number): number {
  return durationSeconds * 1.05 + 1;
}

export interface EnhanceRoute {
  backend: 'cpu' | 'gpu';
  model: EnhanceTimeModel;
  estimatedSeconds: number;
  maxDurationSeconds: number;
}

export interface EnhanceEstimate {
  mode: EnhanceMode;
  durationSeconds: number;
  /** Seconds from the start of the job to the result. */
  estimatedSeconds: number;
  /** Credit seconds reserved now and charged on success. */
  creditSeconds: number;
  /** Credit seconds per second of input. */
  creditRate: number;
  /** The longest recording this deployment accepts for the mode. */
  maxDurationSeconds: number;
  /** Where the job runs. */
  backend: 'cpu' | 'gpu';
}

const GPU_SECONDS_PER_SECOND: Partial<Record<EnhanceMode, number>> = {
  strong_denoise: DEFAULT_ENHANCE_STRONG_DENOISE_GPU_SECONDS_PER_SECOND,
  remove_music: DEFAULT_ENHANCE_REMOVE_MUSIC_GPU_SECONDS_PER_SECOND,
  restore: DEFAULT_ENHANCE_RESTORE_GPU_SECONDS_PER_SECOND,
};

const GPU_MAX_PROCESSING_SECONDS: Partial<Record<EnhanceMode, number>> = {
  strong_denoise: DEFAULT_ENHANCE_STRONG_DENOISE_GPU_MAX_PROCESSING_SECONDS,
  remove_music: DEFAULT_ENHANCE_REMOVE_MUSIC_GPU_MAX_PROCESSING_SECONDS,
  restore: DEFAULT_ENHANCE_RESTORE_GPU_MAX_PROCESSING_SECONDS,
};

/** Modes that may run on the GPU. Denoise is excluded. */
function gpuEligible(mode: EnhanceMode): boolean {
  return mode !== 'denoise';
}

/**
 * The GPU time model, or undefined when GPU routing is off (no
 * VOICE_GPU_THRESHOLD_SECONDS) or the mode is not GPU-eligible.
 */
export function getEnhanceGpuTimeModel(
  mode: EnhanceMode,
  env: Env = process.env,
): (EnhanceTimeModel & { thresholdSeconds: number }) | undefined {
  if (!gpuEligible(mode)) return undefined;
  const threshold = positive(env['VOICE_GPU_THRESHOLD_SECONDS'], 0);
  if (threshold <= 0) return undefined;
  const cpu = getEnhanceTimeModel(mode, env);
  return {
    startupSeconds: positive(
      env['VOICE_ENHANCE_GPU_STARTUP_SECONDS'],
      nonNegative(env['VOICE_GPU_STARTUP_SECONDS'], DEFAULT_ENHANCE_GPU_STARTUP_SECONDS),
    ),
    secondsPerSecond: positive(
      env[modeVar(mode, 'GPU_SECONDS_PER_SECOND')],
      GPU_SECONDS_PER_SECOND[mode] ?? 0.1,
    ),
    maxProcessingSeconds: positive(
      env[modeVar(mode, 'GPU_MAX_PROCESSING_SECONDS')],
      GPU_MAX_PROCESSING_SECONDS[mode] ?? DEFAULT_ENHANCE_MAX_PROCESSING_SECONDS,
    ),
    ...(cpu.deadlineSeconds !== undefined ? { deadlineSeconds: cpu.deadlineSeconds } : {}),
    thresholdSeconds: positive(env['VOICE_ENHANCE_GPU_THRESHOLD_SECONDS'], threshold),
  };
}

/**
 * Where an enhancement runs. With GPU routing on for the mode, it goes to the
 * GPU when a warm GPU is preferred, when its CPU estimate is over the
 * threshold, or when the recording is longer than the CPU task accepts
 * (#204): that last job can only run on the GPU, and gets the GPU's limit.
 * Otherwise it stays on the CPU.
 */
export function routeEnhancement(
  mode: EnhanceMode,
  durationSeconds: number,
  env: Env = process.env,
  preferWarmGpu = false,
): EnhanceRoute {
  const cpuModel = getEnhanceTimeModel(mode, env);
  const cpuEstimate = estimateEnhanceSeconds(durationSeconds, cpuModel);
  const cpuMaxDurationSeconds = maxEnhanceSeconds(cpuModel);
  const gpuBase = getEnhanceGpuTimeModel(mode, env);
  if (
    gpuBase !== undefined &&
    (preferWarmGpu ||
      cpuEstimate > gpuBase.thresholdSeconds ||
      durationSeconds > cpuMaxDurationSeconds)
  ) {
    const model = preferWarmGpu ? { ...gpuBase, startupSeconds: 0 } : gpuBase;
    return {
      backend: 'gpu',
      model,
      estimatedSeconds: estimateEnhanceSeconds(durationSeconds, model),
      maxDurationSeconds: maxEnhanceSeconds(model),
    };
  }
  return {
    backend: 'cpu',
    model: cpuModel,
    estimatedSeconds: cpuEstimate,
    maxDurationSeconds: cpuMaxDurationSeconds,
  };
}

export function estimateEnhancement(
  mode: EnhanceMode,
  durationSeconds: number,
  env: Env = process.env,
  preferWarmGpu = false,
): EnhanceEstimate {
  const route = routeEnhancement(mode, durationSeconds, env, preferWarmGpu);
  const creditRate = enhanceCreditRate(mode, env);
  return {
    mode,
    durationSeconds,
    estimatedSeconds: route.estimatedSeconds,
    creditSeconds: enhanceCreditSeconds(durationSeconds, creditRate),
    creditRate,
    maxDurationSeconds: route.maxDurationSeconds,
    backend: route.backend,
  };
}
