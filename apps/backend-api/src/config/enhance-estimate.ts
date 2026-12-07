/**
 * Voice enhancement (#162): how long a job takes, the longest recording
 * accepted, and what it costs in credits.
 *
 * Processing time grows linearly with the length of the recording, on top of
 * a fixed cost per job (task start, model copy and load, upload). The
 * defaults come from local CPU measurements of DeepFilterNet3
 * (docs/performance/enhancement.md), scaled up for Graviton Fargate until the
 * AWS benchmark replaces them. Enhancement always runs on the CPU task: at
 * these rates the GPU's start-up time never pays back (see the same page).
 */
import { CLONE_DEADLINE_SAFETY } from './clone-estimate';
import type { EnhanceMode } from './voice-constants';

/** Fixed per-job time: task start, model copy (8 MB) and load, upload. */
export const DEFAULT_ENHANCE_STARTUP_SECONDS = 75;
/**
 * Processing seconds per second of recording for `denoise`, on the 4 vCPU
 * Fargate task. Measured locally at 0.016-0.022 with 4 threads; the default
 * allows about five times that for the slower Graviton cores.
 */
export const DEFAULT_ENHANCE_DENOISE_SECONDS_PER_SECOND = 0.1;
/**
 * The most processing time one job may be planned for. The longest
 * recording accepted is this divided by the rate: 3,600 s (one hour) with
 * the defaults, which the worker handles in about 3 GB of memory.
 */
export const DEFAULT_ENHANCE_MAX_PROCESSING_SECONDS = 360;
/**
 * Credit seconds charged per second of input, per mode (#162). A placeholder
 * awaiting the owner's pricing decision: 1.0 charges an enhanced second like
 * a second of cloned speech, which errs on the side of charging too much.
 */
export const DEFAULT_ENHANCE_DENOISE_CREDIT_RATE = 1;

type Env = Record<string, string | undefined>;

function positive(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** `VOICE_ENHANCE_<MODE>_...`: one variable per mode, so new modes add their own. */
function modeVar(mode: EnhanceMode, suffix: string): string {
  return `VOICE_ENHANCE_${mode.toUpperCase()}_${suffix}`;
}

const SECONDS_PER_SECOND: Record<EnhanceMode, number> = {
  denoise: DEFAULT_ENHANCE_DENOISE_SECONDS_PER_SECOND,
};

const CREDIT_RATES: Record<EnhanceMode, number> = {
  denoise: DEFAULT_ENHANCE_DENOISE_CREDIT_RATE,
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
      env['VOICE_ENHANCE_MAX_PROCESSING_SECONDS'],
      DEFAULT_ENHANCE_MAX_PROCESSING_SECONDS,
    ),
    ...(deadline > 0 ? { deadlineSeconds: deadline } : {}),
  };
}

/** Expected seconds from the start of the job to the result. */
export function estimateEnhanceSeconds(durationSeconds: number, model: EnhanceTimeModel): number {
  return Math.ceil(model.startupSeconds + Math.max(0, durationSeconds) * model.secondsPerSecond);
}

/**
 * The longest recording accepted, from the rate: whatever fits in
 * `maxProcessingSeconds`, and before the worker's deadline when one is set.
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
  /** Enhancement always runs on the CPU task (#162). */
  backend: 'cpu';
}

export function estimateEnhancement(
  mode: EnhanceMode,
  durationSeconds: number,
  env: Env = process.env,
): EnhanceEstimate {
  const model = getEnhanceTimeModel(mode, env);
  const creditRate = enhanceCreditRate(mode, env);
  return {
    mode,
    durationSeconds,
    estimatedSeconds: estimateEnhanceSeconds(durationSeconds, model),
    creditSeconds: enhanceCreditSeconds(durationSeconds, creditRate),
    creditRate,
    maxDurationSeconds: maxEnhanceSeconds(model),
    backend: 'cpu',
  };
}
