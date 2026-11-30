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
 * GPU routing (#52). Long clones run on a Vertex AI L4 endpoint that scales to
 * zero, so its fixed cost includes the scale-up from zero. The defaults are
 * placeholders until the measurements in #52 replace them; Terraform passes
 * the values for GCP.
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
 * CPU when the CPU estimate is at or under the GPU threshold (or no GPU is
 * configured), otherwise GPU. The limit and estimate come from that backend.
 */
export function routeClone(
  chars: number,
  hasSampleTranscript: boolean,
  env: NodeJS.ProcessEnv = process.env,
): CloneRoute {
  const cpu = getCloneTimeModel(env);
  const cpuEstimate = estimateCloneSeconds(chars, hasSampleTranscript, cpu);
  const gpu = getGpuTimeModel(env);
  const useGpu = gpu !== undefined && cpuEstimate > gpu.thresholdSeconds;
  const model = useGpu ? gpu : cpu;
  return {
    backend: useGpu ? 'gpu' : 'cpu',
    model,
    estimatedSeconds: useGpu ? estimateCloneSeconds(chars, hasSampleTranscript, model) : cpuEstimate,
    maxChars: maxCloneChars(hasSampleTranscript, model),
  };
}
