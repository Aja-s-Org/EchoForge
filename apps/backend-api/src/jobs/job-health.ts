import {
  DEFAULT_JOB_LEASE_MS,
  VoiceJob,
  VoiceJobStatus,
  isWorkerActiveStatus,
} from './job-store.js';

/*
 * One progress value per clone (#132) and the rules the sweep uses to fail a
 * clone that can no longer finish. Both read only the job record, so the API
 * response, the sweep and the tests share one implementation.
 */

/** The bar reaches this when the worker starts generating. */
export const PROGRESS_STARTUP_END = 10;
/** And this when generation is done and the result is being saved. */
export const PROGRESS_GENERATING_END = 90;

/** Fixed points inside the start-up slice, so the bar never jumps back. */
const STARTUP_PROGRESS: Partial<Record<VoiceJobStatus, number>> = {
  queued: 0,
  pending: 0,
  dispatched: 2,
  starting: 2,
  running: 4,
  processing: 4,
  provisioning: 4,
  transcribing: 7,
};

/** Part stages after its last chunk: the part is uploading or uploaded. */
const PART_FINISHED_STAGES = new Set(['uploading', 'partCompleted', 'completed']);

/**
 * Share of the generation done, from 0 to 1: chunks done divided by the total
 * chunks across every part. A part that has not reported its chunk count yet
 * is estimated from the parts that have, in proportion to its text length, so
 * the bar does not jump when a slow part starts. Undefined before any chunk
 * count is known.
 */
export function generatedFraction(job: VoiceJob): number | undefined {
  const count = job.partTexts?.length ?? 0;
  if (count <= 1) {
    const progress = job.progress;
    if (!progress?.total || progress.total <= 0) return undefined;
    return clamp01((progress.current ?? 0) / progress.total);
  }

  const parts = Array.from({ length: count }, (_, index) => {
    const key = String(index);
    const entry = job.parts?.[key];
    const finished =
      job.partOutputs?.[key] !== undefined ||
      (entry !== undefined && PART_FINISHED_STAGES.has(entry.stage));
    return {
      chars: Math.max(1, job.partTexts?.[index]?.length ?? 1),
      total: entry?.total && entry.total > 0 ? entry.total : undefined,
      current: entry?.current ?? 0,
      finished,
    };
  });

  const known = parts.filter((part) => part.total !== undefined);
  if (known.length === 0) {
    const finished = parts.filter((part) => part.finished).length;
    return finished > 0 ? finished / count : undefined;
  }
  const chunksPerChar =
    known.reduce((sum, part) => sum + (part.total ?? 0), 0) /
    known.reduce((sum, part) => sum + part.chars, 0);

  let done = 0;
  let total = 0;
  for (const part of parts) {
    const partTotal = part.total ?? Math.max(1, Math.round(chunksPerChar * part.chars));
    total += partTotal;
    done += part.finished ? partTotal : Math.min(part.current, partTotal);
  }
  return total > 0 ? clamp01(done / total) : undefined;
}

/**
 * How far along a clone is, from 0 to 100 (#132). Start-up takes the first
 * 10, generation 10 to 90 by chunks across all parts, saving 90 to 100.
 * Undefined for a failed clone: it has no progress to show.
 */
export function jobProgressPercent(job: VoiceJob): number | undefined {
  switch (job.status) {
    case 'completed':
      return 100;
    case 'failed':
      return undefined;
    case 'uploading':
      return PROGRESS_GENERATING_END;
    case 'generating': {
      const fraction = generatedFraction(job) ?? 0;
      return Math.floor(
        PROGRESS_STARTUP_END + (PROGRESS_GENERATING_END - PROGRESS_STARTUP_END) * fraction,
      );
    }
    default:
      return STARTUP_PROGRESS[job.status] ?? 0;
  }
}

export interface StuckJobLimits {
  /** A claimed, unfinished part whose heartbeat is older than this fails the job. */
  partHeartbeatTimeoutMs: number;
  /** The hard limit is the estimate times this, plus `hardLimitMarginMs`. */
  hardLimitFactor: number;
  hardLimitMarginMs: number;
  /** The hard limit never goes over this, and applies alone without an estimate. */
  maxRuntimeMs: number;
}

/** The worker's default beat, VOICE_JOB_HEARTBEAT_SECONDS. */
export const DEFAULT_WORKER_HEARTBEAT_SECONDS = 30;
/** A part is stale after this many beats: one missed or late write is tolerated. */
export const PART_HEARTBEAT_TIMEOUT_BEATS = 2.5;
/** Two and a half worker beats (30 s). */
export const DEFAULT_PART_HEARTBEAT_TIMEOUT_MS =
  DEFAULT_WORKER_HEARTBEAT_SECONDS * PART_HEARTBEAT_TIMEOUT_BEATS * 1000;

/**
 * At most this many running jobs are read per sweep for the #132 checks.
 * Only jobs inside the concurrency caps are running, so a healthy table has a
 * handful; the cap keeps stranded rows from making the sweep scale with bad
 * data. VOICE_JOB_SWEEP_ACTIVE_LIMIT overrides it.
 */
export const DEFAULT_ACTIVE_SWEEP_LIMIT = 500;

export function activeSweepLimit(env: NodeJS.ProcessEnv = process.env): number {
  const value = positiveNumber(env['VOICE_JOB_SWEEP_ACTIVE_LIMIT']);
  return value === undefined ? DEFAULT_ACTIVE_SWEEP_LIMIT : Math.floor(value);
}

export function activeSweepLimitWarning(limit: number): string {
  return (
    `More than ${limit} running jobs; the sweep checked only ${limit} for stale parts ` +
    'and the hard limit. Look for jobs stuck in a running status.'
  );
}

export interface PartHeartbeatTimeout {
  timeoutMs: number;
  /** Set when VOICE_JOB_PART_HEARTBEAT_TIMEOUT_MS was too short and was raised. */
  warning?: string;
}

/**
 * The per-part heartbeat timeout, from the worker's beat interval (#132).
 * `VOICE_JOB_HEARTBEAT_SECONDS` is the same variable the worker reads (both
 * are set from one Terraform local), and the timeout defaults to 2.5 beats.
 * An explicit `VOICE_JOB_PART_HEARTBEAT_TIMEOUT_MS` below that would fail
 * healthy parts, so it is raised to 2.5 beats with a warning.
 */
export function partHeartbeatTimeout(env: NodeJS.ProcessEnv = process.env): PartHeartbeatTimeout {
  const beatSeconds = positiveNumber(env['VOICE_JOB_HEARTBEAT_SECONDS']) ?? DEFAULT_WORKER_HEARTBEAT_SECONDS;
  const floorMs = beatSeconds * PART_HEARTBEAT_TIMEOUT_BEATS * 1000;
  const configured = positiveNumber(env['VOICE_JOB_PART_HEARTBEAT_TIMEOUT_MS']);
  if (configured === undefined) return { timeoutMs: floorMs };
  if (configured >= floorMs) return { timeoutMs: configured };
  return {
    timeoutMs: floorMs,
    warning:
      `VOICE_JOB_PART_HEARTBEAT_TIMEOUT_MS=${configured} is under ${PART_HEARTBEAT_TIMEOUT_BEATS} ` +
      `worker beats (VOICE_JOB_HEARTBEAT_SECONDS=${beatSeconds}); using ${floorMs} ms`,
  };
}

function positiveNumber(raw: string | undefined): number | undefined {
  const value = Number(raw);
  return raw !== undefined && raw !== '' && Number.isFinite(value) && value > 0 ? value : undefined;
}
export const DEFAULT_HARD_LIMIT_FACTOR = 2;
export const DEFAULT_HARD_LIMIT_MARGIN_MS = 10 * 60 * 1000;
export const DEFAULT_MAX_RUNTIME_MS = 3 * 60 * 60 * 1000;

export type StuckJobKind = 'stale-part' | 'unclaimed-part' | 'over-limit';

export interface StuckJob {
  kind: StuckJobKind;
  part?: number;
  /** Stored as the job's `error`: for logs and admin views, not for users. */
  error: string;
}

/** When the hard upper limit runs out for `job`, or undefined before it starts. */
export function hardLimitAt(job: VoiceJob, limits: StuckJobLimits): Date | undefined {
  const start = job.startedAt ?? job.dispatchedAt;
  if (!start) return undefined;
  const budget =
    job.estimatedTime !== undefined && job.estimatedTime > 0
      ? Math.min(
          job.estimatedTime * 1000 * limits.hardLimitFactor + limits.hardLimitMarginMs,
          limits.maxRuntimeMs,
        )
      : limits.maxRuntimeMs;
  return new Date(start.getTime() + budget);
}

/**
 * Why a running clone can no longer finish, or undefined while it is healthy:
 *
 * - it ran past the hard limit (estimate x 2 + margin, capped);
 * - a claimed part of a split clone stopped heartbeating while others go on;
 * - a part was never claimed by the time the dispatch lease ran out.
 *
 * Parts that already recorded their WAV are done and skipped. A #132 worker
 * writes its part's first heartbeat in the claim itself, so from the first
 * claim on every claimed part is judged by its own heartbeat (or its claim
 * time, for a part claimed by an older worker alongside newer ones). Only a
 * job no #132 worker ever claimed (no `partHeartbeats` at all, e.g. one in
 * flight during the deploy) falls back to the whole-job heartbeat.
 */
export function stuckJob(
  job: VoiceJob,
  now: Date,
  limits: StuckJobLimits,
): StuckJob | undefined {
  if (!isWorkerActiveStatus(job.status)) return undefined;

  const limitAt = hardLimitAt(job, limits);
  if (limitAt && now.getTime() >= limitAt.getTime()) {
    const start = job.startedAt ?? job.dispatchedAt ?? limitAt;
    const seconds = Math.round((limitAt.getTime() - start.getTime()) / 1000);
    return {
      kind: 'over-limit',
      error: `Job did not finish within its hard limit of ${seconds} s`,
    };
  }

  const count = job.partTexts?.length ?? 0;
  if (count <= 1) return undefined;
  const heartbeats = job.partHeartbeats ?? {};
  const judgeHeartbeats = Object.keys(heartbeats).length > 0;
  const staleBefore = now.getTime() - limits.partHeartbeatTimeoutMs;

  for (let part = 0; part < count; part += 1) {
    const key = String(part);
    if (job.partOutputs?.[key] !== undefined) continue;
    const claimedAt = job.partClaims?.[key];
    if (claimedAt === undefined) {
      const deadline = claimDeadline(job, limits);
      if (deadline && now.getTime() > deadline.getTime()) {
        return {
          kind: 'unclaimed-part',
          part,
          error: `Part ${part} never started before its launch lease ran out`,
        };
      }
      continue;
    }
    if (!judgeHeartbeats) continue;
    const last = Date.parse(heartbeats[key] ?? claimedAt);
    if (Number.isFinite(last) && last < staleBefore) {
      return {
        kind: 'stale-part',
        part,
        error: `Part ${part} stopped sending heartbeats`,
      };
    }
  }
  return undefined;
}

/**
 * A part must claim by the end of the dispatch lease, or within one part
 * heartbeat timeout of the job's first claim, whichever is later. ECS starts
 * a split clone's tasks together but not at the same moment, so a part that
 * claims seconds after a sibling that itself claimed late, after the lease,
 * still counts as started instead of failing the job.
 */
export function claimDeadline(job: VoiceJob, limits: Pick<StuckJobLimits, 'partHeartbeatTimeoutMs'>): Date | undefined {
  const from = job.dispatchedAt ?? job.startedAt;
  const lease =
    job.leaseUntil ?? (from ? new Date(from.getTime() + DEFAULT_JOB_LEASE_MS) : undefined);
  const claims = Object.values(job.partClaims ?? {})
    .map((value) => Date.parse(value))
    .filter((value) => Number.isFinite(value));
  const grace =
    claims.length > 0 ? Math.min(...claims) + limits.partHeartbeatTimeoutMs : undefined;
  if (lease === undefined) return grace === undefined ? undefined : new Date(grace);
  return new Date(grace === undefined ? lease.getTime() : Math.max(lease.getTime(), grace));
}

/** The message a failed clone shows in the web app; raw errors stay in logs. */
export const FRIENDLY_FAILURE_MESSAGE =
  'Something went wrong generating your audio. Please try again.';
export const FRIENDLY_TIMEOUT_MESSAGE =
  'It ran out of time. Try a shorter script, or split it into several clones.';
/** The same for an enhancement job (#162). */
export const FRIENDLY_ENHANCE_FAILURE_MESSAGE =
  'Something went wrong enhancing your recording. Please try again.';
export const FRIENDLY_ENHANCE_TIMEOUT_MESSAGE =
  'It ran out of time. Try a shorter recording, or split it into several parts.';
/**
 * The worker refused the recording as much longer than the length the
 * browser declared (#162). Retrying the same file would fail the same way.
 */
export const RECORDING_TOO_LONG_MESSAGE =
  'This recording is longer than your browser reported. Re-save it (for example as WAV or a constant-bit-rate MP3) and try again.';

/** What a user is told about a failed job, from its raw error (#132). */
export function userFacingJobError(
  error: string | undefined,
  kind?: 'clone' | 'enhance',
): string {
  if (kind === 'enhance') {
    if (error?.startsWith('RecordingTooLongError')) return RECORDING_TOO_LONG_MESSAGE;
    return error?.startsWith('TimeoutError')
      ? FRIENDLY_ENHANCE_TIMEOUT_MESSAGE
      : FRIENDLY_ENHANCE_FAILURE_MESSAGE;
  }
  return error?.startsWith('TimeoutError') ? FRIENDLY_TIMEOUT_MESSAGE : FRIENDLY_FAILURE_MESSAGE;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}
