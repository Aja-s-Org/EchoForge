import type { JobStatusResponse } from '../api/types';
import { formatApprox } from './format';

/**
 * Whether to offer the WAV download (#115). Not until the status has
 * loaded, so an anonymous visitor never sees the button flash. Older APIs
 * leave `downloadable` out: downloadable.
 */
export function downloadableStatus(status: JobStatusResponse | undefined): boolean {
  return status ? status.downloadable !== false : false;
}

export type Tone = 'waiting' | 'working' | 'ready' | 'failed' | 'unknown';
export type FilterGroup = 'active' | 'ready' | 'other';

/** One progress bar: a fraction from 0 to 1, or undefined for "working, amount unknown". */
export interface Bar {
  fraction?: number;
  label: string;
}

/**
 * The plain stages a person sees (#132): Queued → Starting → Generating →
 * Saving → Ready, or Failed. How a clone runs inside (parts, chunks,
 * joining) is never shown.
 */
export type Stage = 'Queued' | 'Starting' | 'Generating' | 'Saving' | 'Ready' | 'Failed';

export interface JobView {
  tone: Tone;
  group: FilterGroup;
  label: string;
  /** Right-hand hint next to the label: time left, a typical wait, … */
  hint?: string;
  /** At most one bar: the whole clone, 0 to 100%. */
  bars: Bar[];
  /** For a failed job, a reason a person can act on. */
  reason?: string;
}

export const FAILURE_MESSAGE = 'Something went wrong generating your audio. Please try again.';
const TIMEOUT_MESSAGE =
  'It ran out of time. Try a shorter script, or split it into several clones.';
/** The same for an enhancement job (#162), as the API words them (job-health.ts). */
export const ENHANCE_FAILURE_MESSAGE =
  'Something went wrong enhancing your recording. Please try again.';
const ENHANCE_TIMEOUT_MESSAGE =
  'It ran out of time. Try a shorter recording, or split it into several parts.';
export const RECORDING_TOO_LONG_MESSAGE =
  'This recording is longer than your browser reported. Re-save it (for example as WAV or a constant-bit-rate MP3) and try again.';

export type JobKind = 'clone' | 'enhance';

/**
 * A short, friendly reason for a failure. The API already sends one; this
 * also covers older APIs that sent the worker's raw error, which only says
 * more than "something went wrong" for a timeout or, for an enhancement, a
 * recording longer than the browser measured.
 */
export function failureReason(error: string | undefined, kind: JobKind = 'clone'): string {
  const timedOut = Boolean(
    error && (error.startsWith('TimeoutError') || error.startsWith('It ran out of time'))
  );
  if (kind === 'enhance') {
    if (
      error &&
      (error.startsWith('RecordingTooLongError') ||
        error.startsWith('This recording is longer than your browser reported'))
    ) {
      return RECORDING_TOO_LONG_MESSAGE;
    }
    return timedOut ? ENHANCE_TIMEOUT_MESSAGE : ENHANCE_FAILURE_MESSAGE;
  }
  return timedOut ? TIMEOUT_MESSAGE : FAILURE_MESSAGE;
}

/** What a stage is called for a kind of job: an enhancement "Enhancing" rather than "Generating". */
export function stageLabel(stage: Stage, kind: JobKind = 'clone'): string {
  return stage === 'Generating' && kind === 'enhance' ? 'Enhancing' : stage;
}

/** The plain stage for an API status. */
export function stageOf(status: string): Stage {
  switch (status) {
    case 'queued':
    case 'pending':
      return 'Queued';
    case 'generating':
      return 'Generating';
    case 'uploading':
      return 'Saving';
    case 'completed':
      return 'Ready';
    case 'failed':
      return 'Failed';
    default:
      // dispatched, running, provisioning, transcribing, …
      return 'Starting';
  }
}

/** The API's 0–100 progress, clamped, or undefined when it sent none. */
function percent(status: JobStatusResponse): number | undefined {
  const value = status.progress;
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.min(100, Math.max(0, Math.round(value)));
}

/**
 * "about N min left", from the estimate and how far along the clone is.
 * The countdown from the start is used while it is ahead; once a clone runs
 * past its estimate, the share of the estimate still to do takes over, so the
 * hint never sits at zero while work remains.
 */
export function timeLeft(
  status: JobStatusResponse,
  estimatedTime: number | undefined,
  now: number,
): string | undefined {
  const estimate = status.estimatedTime ?? estimatedTime;
  if (!estimate || !status.startedAt) return undefined;
  const elapsed = (now - Date.parse(status.startedAt)) / 1000;
  if (!Number.isFinite(elapsed)) return undefined;
  const done = (percent(status) ?? 0) / 100;
  const left = Math.max(estimate - elapsed, estimate * (1 - done));
  return left < 60 ? 'less than a minute left' : `${formatApprox(left)} left`;
}

/** How a job's status reads in the list and on its detail page. */
export function describeJob(
  status: JobStatusResponse | undefined,
  options: { estimatedTime?: number; missing?: boolean; now?: number } = {},
): JobView {
  const now = options.now ?? Date.now();
  if (options.missing) {
    return {
      tone: 'unknown',
      group: 'other',
      label: 'No longer available',
      reason: 'This tab’s session ended, so the server no longer shows this job to it.',
      bars: [],
    };
  }
  if (!status) {
    return { tone: 'unknown', group: 'active', label: 'Checking…', bars: [{ label: 'Checking status' }] };
  }

  const stage = stageOf(status.status);
  const kind: JobKind = status.kind === 'enhance' ? 'enhance' : 'clone';
  const value = percent(status);
  switch (stage) {
    case 'Ready':
      return { tone: 'ready', group: 'ready', label: 'Ready', bars: [] };
    case 'Failed':
      return {
        tone: 'failed',
        group: 'other',
        label: 'Failed',
        reason: failureReason(status.error, kind),
        bars: [],
      };
    case 'Queued':
      return {
        tone: 'waiting',
        group: 'active',
        label: 'Queued',
        hint: 'usually 3–5 min to start',
        bars: [{ label: 'Waiting to start' }],
      };
    default: {
      const name = stageLabel(stage, kind);
      const label = stage === 'Generating' && value !== undefined ? `${name} · ${value}%` : name;
      return {
        tone: stage === 'Starting' && !status.startedAt ? 'waiting' : 'working',
        group: 'active',
        label,
        hint: timeLeft(status, options.estimatedTime, now) ?? (status.startedAt ? undefined : 'usually 3–5 min to start'),
        // Before the API reports any progress the bar is a moving stripe.
        bars: [{ fraction: value ? value / 100 : undefined, label: 'Progress' }],
      };
    }
  }
}
