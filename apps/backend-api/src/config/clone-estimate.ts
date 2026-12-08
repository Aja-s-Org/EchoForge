/**
 * How long a voice clone takes, from the text length (#35).
 *
 * Generation time grows linearly with the text, on top of a fixed cost per
 * execution (start, model copy and load, upload). The defaults were measured
 * with Chatterbox on Graviton Fargate (#158): 110 s of fixed cost and 0.45 s
 * per character. AWS Terraform sets its own values too.
 *
 * Chatterbox needs no sample transcript, so VOICE_CLONE_TRANSCRIBE_SECONDS and
 * VOICE_GPU_TRANSCRIBE_SECONDS are not read.
 */

/** Fixed per-clone time: execution start, model copy and load, upload. */
export const DEFAULT_CLONE_STARTUP_SECONDS = 110;
/** Generation seconds per character of text (measured with Chatterbox). */
export const DEFAULT_CLONE_SECONDS_PER_CHAR = 0.45;
/**
 * Texts whose estimate is above this share of the deadline are rejected. The
 * defaults above already leave headroom for run-to-run variation.
 */
export const CLONE_DEADLINE_SAFETY = 0.9;
/**
 * What the optional sample cleanup (#163) adds to a CPU clone, measured on
 * Graviton Fargate (#175, docs/performance/sample-cleanup.md): copying and
 * loading DeepFilterNet3 took at most 2.5 s, plus a margin. The cold librosa
 * import in a fresh task (14 to 18 s) is not counted: cleanup pays it first
 * and Chatterbox's load and conditioning then skip it.
 */
export const SAMPLE_CLEANUP_STARTUP_SECONDS = 4;
/** Denoising rate: 0.056 s per sample second on Graviton2, the slower host. */
export const SAMPLE_CLEANUP_SECONDS_PER_SECOND = 0.06;

/** Extra wall time for the optional denoise pass, over the first ten seconds. */
export function estimateSampleCleanupSeconds(durationSeconds: number): number {
  const cleanedSeconds = Math.min(Math.max(0, durationSeconds), 10);
  return cleanedSeconds > 0
    ? Math.ceil(
        SAMPLE_CLEANUP_STARTUP_SECONDS +
          cleanedSeconds * SAMPLE_CLEANUP_SECONDS_PER_SECOND
      )
    : 0;
}

export interface CloneTimeModel {
  startupSeconds: number;
  secondsPerChar: number;
  /** When the worker stops itself; unset means no length check (local runs). */
  deadlineSeconds?: number;
}

function positive(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function getCloneTimeModel(env: NodeJS.ProcessEnv = process.env): CloneTimeModel {
  const deadline = positive(env['VOICE_JOB_DEADLINE_SECONDS'], 0);
  return {
    startupSeconds: positive(env['VOICE_CLONE_STARTUP_SECONDS'], DEFAULT_CLONE_STARTUP_SECONDS),
    secondsPerChar: positive(env['VOICE_CLONE_SECONDS_PER_CHAR'], DEFAULT_CLONE_SECONDS_PER_CHAR),
    ...(deadline > 0 ? { deadlineSeconds: deadline } : {}),
  };
}

/** Expected seconds from the start of the execution to the result. */
export function estimateCloneSeconds(
  chars: number,
  model: CloneTimeModel = getCloneTimeModel(),
): number {
  return Math.ceil(model.startupSeconds + chars * model.secondsPerChar);
}

/** The longest text that should finish before the deadline, or undefined without one. */
export function maxCloneChars(model: CloneTimeModel = getCloneTimeModel()): number | undefined {
  if (model.deadlineSeconds === undefined) return undefined;
  const budget = model.deadlineSeconds * CLONE_DEADLINE_SAFETY - model.startupSeconds;
  return Math.max(0, Math.floor(budget / model.secondsPerChar));
}

/*
 * GPU routing (#52/#73). The worker runs directly on an ECS GPU capacity
 * provider. The values stay configurable so each deployment can set them from
 * its own benchmarks.
 */

/** Fixed GPU time: job start, endpoint scale-up from zero, reference prep, upload. */
export const DEFAULT_GPU_STARTUP_SECONDS = 600;
/** Seconds per character on one L4 (measured with F5-TTS). */
export const DEFAULT_GPU_SECONDS_PER_CHAR = 0.05;

export type CloneBackend = 'cpu' | 'gpu';

export interface CloneRoute {
  backend: CloneBackend;
  /** The time model of the chosen backend, for the estimate and the length limit. */
  model: CloneTimeModel;
  estimatedSeconds: number;
  /** Undefined without a deadline (local runs). */
  maxChars?: number;
  /** CPU tasks the text is split across (#52); 1 means not split. */
  parts: number;
}

/*
 * CPU split (#52). A text whose single-task CPU estimate is over the split
 * threshold is split at sentence boundaries into parts that run as parallel
 * ECS tasks; the last task to finish joins them. Each part pays the fixed
 * start-up cost, so the total CPU time grows a little, but the wait drops to
 * about one part's time and texts up to the 5000 character limit fit under the
 * task timeout.
 */

/** Split when the single-task CPU estimate is over this (30 minutes). */
export const DEFAULT_SPLIT_THRESHOLD_SECONDS = 1800;
/** Aim for about this much generation per part (20 minutes). */
export const DEFAULT_SPLIT_TARGET_SECONDS = 1200;
/** At most this many parts (tasks) per clone. */
export const DEFAULT_SPLIT_MAX_PARTS = 4;
/** Downloading, joining and uploading the parts. */
export const DEFAULT_SPLIT_ASSEMBLE_SECONDS = 30;
/**
 * Parts end at sentence boundaries, so they are not exactly equal. Size the
 * estimate and the length limit for a part this much longer than the average.
 */
export const SPLIT_IMBALANCE = 1.15;

export interface SplitSettings {
  thresholdSeconds: number;
  targetSeconds: number;
  maxParts: number;
  assembleSeconds: number;
}

/** The split settings, or undefined when splitting is off (VOICE_SPLIT_MAX_PARTS=1). */
export function getSplitSettings(env: NodeJS.ProcessEnv = process.env): SplitSettings | undefined {
  const maxParts = Math.floor(positive(env['VOICE_SPLIT_MAX_PARTS'], DEFAULT_SPLIT_MAX_PARTS));
  if (maxParts < 2) return undefined;
  return {
    thresholdSeconds: positive(env['VOICE_SPLIT_THRESHOLD_SECONDS'], DEFAULT_SPLIT_THRESHOLD_SECONDS),
    targetSeconds: positive(env['VOICE_SPLIT_TARGET_SECONDS'], DEFAULT_SPLIT_TARGET_SECONDS),
    maxParts: Math.min(maxParts, 16),
    assembleSeconds: positive(env['VOICE_SPLIT_ASSEMBLE_SECONDS'], DEFAULT_SPLIT_ASSEMBLE_SECONDS),
  };
}

/** Parts for a text of `chars`: enough to keep each near the target, within the maximum. */
export function splitPartCount(chars: number, model: CloneTimeModel, split: SplitSettings): number {
  const generation = chars * model.secondsPerChar;
  return Math.max(2, Math.min(split.maxParts, Math.ceil(generation / split.targetSeconds)));
}

function splitEstimate(
  chars: number,
  parts: number,
  model: CloneTimeModel,
  split: SplitSettings,
): number {
  const longestPart = (chars / parts) * SPLIT_IMBALANCE;
  return Math.ceil(model.startupSeconds + longestPart * model.secondsPerChar + split.assembleSeconds);
}

function splitMaxChars(model: CloneTimeModel, split: SplitSettings): number | undefined {
  if (model.deadlineSeconds === undefined) return undefined;
  const perPart = maxCloneChars({
    ...model,
    startupSeconds: model.startupSeconds + split.assembleSeconds,
  });
  return perPart === undefined ? undefined : Math.floor((perPart * split.maxParts) / SPLIT_IMBALANCE);
}

/**
 * The GPU time model, or undefined when no GPU endpoint is configured. GPU
 * routing is on only when Terraform passes `VOICE_GPU_THRESHOLD_SECONDS`.
 */
export function getGpuTimeModel(
  env: NodeJS.ProcessEnv = process.env,
): (CloneTimeModel & { thresholdSeconds: number }) | undefined {
  const threshold = positive(env['VOICE_GPU_THRESHOLD_SECONDS'], 0);
  if (threshold <= 0) return undefined;
  const cpu = getCloneTimeModel(env);
  return {
    startupSeconds: positive(env['VOICE_GPU_STARTUP_SECONDS'], DEFAULT_GPU_STARTUP_SECONDS),
    secondsPerChar: positive(env['VOICE_GPU_SECONDS_PER_CHAR'], DEFAULT_GPU_SECONDS_PER_CHAR),
    ...(cpu.deadlineSeconds !== undefined ? { deadlineSeconds: cpu.deadlineSeconds } : {}),
    thresholdSeconds: threshold,
  };
}

/**
 * Where a clone runs, from its single-task CPU estimate:
 *
 * 1. the GPU, when GPU routing is switched on (Terraform's voice_gpu_enabled)
 *    and the estimate is over its threshold, or a warm GPU has a free slot;
 * 2. otherwise split across CPU tasks, when the estimate is over the split
 *    threshold;
 * 3. otherwise one CPU task.
 *
 * The length limit and estimate come from the chosen route. A text over the
 * single-task limit is always split when splitting is on, even if its estimate
 * is under the threshold.
 */
export function routeClone(
  chars: number,
  env: NodeJS.ProcessEnv = process.env,
  preferWarmGpu = false,
  additionalSeconds = 0,
): CloneRoute {
  const cleanupSeconds = Math.max(0, additionalSeconds);
  const cpuBase = getCloneTimeModel(env);
  const cpu = {
    ...cpuBase,
    startupSeconds: cpuBase.startupSeconds + cleanupSeconds,
  };
  const cpuEstimate = estimateCloneSeconds(chars, cpu);
  const gpuBase = getGpuTimeModel(env);
  if (gpuBase !== undefined && (preferWarmGpu || cpuEstimate > gpuBase.thresholdSeconds)) {
    const gpu = {
      ...gpuBase,
      startupSeconds: gpuBase.startupSeconds + cleanupSeconds,
    };
    const model = preferWarmGpu
      ? { ...gpu, startupSeconds: cleanupSeconds }
      : gpu;
    return {
      backend: 'gpu',
      model,
      estimatedSeconds: estimateCloneSeconds(chars, model),
      maxChars: maxCloneChars(model),
      parts: 1,
    };
  }

  const singleMax = maxCloneChars(cpu);
  const split = getSplitSettings(env);
  const overSingleLimit = singleMax !== undefined && chars > singleMax;
  if (split && (cpuEstimate > split.thresholdSeconds || overSingleLimit)) {
    const parts = splitPartCount(chars, cpu, split);
    return {
      backend: 'cpu',
      model: cpu,
      estimatedSeconds: splitEstimate(chars, parts, cpu, split),
      maxChars: splitMaxChars(cpu, split),
      parts,
    };
  }

  return {
    backend: 'cpu',
    model: cpu,
    estimatedSeconds: cpuEstimate,
    maxChars: singleMax,
    parts: 1,
  };
}
