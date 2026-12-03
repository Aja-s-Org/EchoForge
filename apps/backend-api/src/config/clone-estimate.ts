/**
 * How long a voice clone takes, from the text length (#35).
 *
 * F5-TTS generation time grows linearly with the text, on top of a fixed cost
 * per execution (start, model copy and load, upload). The defaults come from
 * clones of 202-4883 characters on the deployed 4 vCPU / 16 GiB Cloud Run job
 * (#35): 1.85-1.91 s per character for longer texts, and 122-204 s of fixed
 * cost. Terraform passes the same values so they stay in one place for GCP.
 */

/** Fixed per-clone time: execution start, model copy and load, upload. */
export const DEFAULT_CLONE_STARTUP_SECONDS = 210;
/** F5-TTS generation seconds per character of text. */
export const DEFAULT_CLONE_SECONDS_PER_CHAR = 1.9;
/** Extra time when Whisper transcribes the sample (no sampleTranscript). */
export const DEFAULT_CLONE_TRANSCRIBE_SECONDS = 40;
/**
 * Texts whose estimate is above this share of the deadline are rejected. The
 * measured rate varied by about 20% between runs (1.55-1.91 s per character);
 * the defaults above already use the top of that range.
 */
export const CLONE_DEADLINE_SAFETY = 0.9;

export interface CloneTimeModel {
  startupSeconds: number;
  secondsPerChar: number;
  transcribeSeconds: number;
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
    transcribeSeconds: positive(
      env['VOICE_CLONE_TRANSCRIBE_SECONDS'],
      DEFAULT_CLONE_TRANSCRIBE_SECONDS,
    ),
    ...(deadline > 0 ? { deadlineSeconds: deadline } : {}),
  };
}

function fixedSeconds(model: CloneTimeModel, hasSampleTranscript: boolean): number {
  return model.startupSeconds + (hasSampleTranscript ? 0 : model.transcribeSeconds);
}

/** Expected seconds from the start of the execution to the result. */
export function estimateCloneSeconds(
  chars: number,
  hasSampleTranscript: boolean,
  model: CloneTimeModel = getCloneTimeModel(),
): number {
  return Math.ceil(fixedSeconds(model, hasSampleTranscript) + chars * model.secondsPerChar);
}

/** The longest text that should finish before the deadline, or undefined without one. */
export function maxCloneChars(
  hasSampleTranscript: boolean,
  model: CloneTimeModel = getCloneTimeModel(),
): number | undefined {
  if (model.deadlineSeconds === undefined) return undefined;
  const budget = model.deadlineSeconds * CLONE_DEADLINE_SAFETY - fixedSeconds(model, hasSampleTranscript);
  return Math.max(0, Math.floor(budget / model.secondsPerChar));
}

/*
 * GPU routing (#52/#73). GCP uses a Vertex endpoint; AWS runs the worker task
 * directly on an ECS GPU capacity provider. The values stay configurable so
 * each deployment can set them from its own benchmarks.
 */

/** Fixed GPU time: job start, endpoint scale-up from zero, reference prep, upload. */
export const DEFAULT_GPU_STARTUP_SECONDS = 600;
/** F5-TTS seconds per character on one L4. */
export const DEFAULT_GPU_SECONDS_PER_CHAR = 0.05;
/** Extra time when Whisper transcribes the sample on the GPU. */
export const DEFAULT_GPU_TRANSCRIBE_SECONDS = 10;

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
 * tasks of one Cloud Run execution; the last task to finish joins them. Each
 * part pays the fixed start-up cost, so the total CPU time grows a little,
 * but the wait drops to about one part's time and texts up to the 5000
 * character limit fit under the task timeout.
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
  hasSampleTranscript: boolean,
  model: CloneTimeModel,
  split: SplitSettings,
): number {
  const longestPart = (chars / parts) * SPLIT_IMBALANCE;
  return Math.ceil(
    fixedSeconds(model, hasSampleTranscript) + longestPart * model.secondsPerChar + split.assembleSeconds,
  );
}

function splitMaxChars(
  hasSampleTranscript: boolean,
  model: CloneTimeModel,
  split: SplitSettings,
): number | undefined {
  if (model.deadlineSeconds === undefined) return undefined;
  const perPart = maxCloneChars(hasSampleTranscript, {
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
    transcribeSeconds: positive(env['VOICE_GPU_TRANSCRIBE_SECONDS'], DEFAULT_GPU_TRANSCRIBE_SECONDS),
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
  hasSampleTranscript: boolean,
  env: NodeJS.ProcessEnv = process.env,
  preferWarmGpu = false,
): CloneRoute {
  const cpu = getCloneTimeModel(env);
  const cpuEstimate = estimateCloneSeconds(chars, hasSampleTranscript, cpu);
  const gpu = getGpuTimeModel(env);
  if (gpu !== undefined && (preferWarmGpu || cpuEstimate > gpu.thresholdSeconds)) {
    const model = preferWarmGpu ? { ...gpu, startupSeconds: 0 } : gpu;
    return {
      backend: 'gpu',
      model,
      estimatedSeconds: estimateCloneSeconds(chars, hasSampleTranscript, model),
      maxChars: maxCloneChars(hasSampleTranscript, model),
      parts: 1,
    };
  }

  const singleMax = maxCloneChars(hasSampleTranscript, cpu);
  const split = getSplitSettings(env);
  const overSingleLimit = singleMax !== undefined && chars > singleMax;
  if (split && (cpuEstimate > split.thresholdSeconds || overSingleLimit)) {
    const parts = splitPartCount(chars, cpu, split);
    return {
      backend: 'cpu',
      model: cpu,
      estimatedSeconds: splitEstimate(chars, parts, hasSampleTranscript, cpu, split),
      maxChars: splitMaxChars(hasSampleTranscript, cpu, split),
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
