import type { JobPart, JobStatusResponse } from '../api/types';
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

export interface JobView {
  tone: Tone;
  group: FilterGroup;
  label: string;
  /** Right-hand hint next to the label: time left, a typical wait, … */
  hint?: string;
  bars: Bar[];
  /** For a failed job, a reason a person can act on. */
  reason?: string;
  isSplit: boolean;
  partsDone?: number;
  partCount?: number;
}

const PART_DONE = new Set(['partCompleted', 'completed']);

function partFraction(part: JobPart): number | undefined {
  if (PART_DONE.has(part.stage)) return 1;
  if (part.total && part.total > 0) return Math.min(1, (part.current ?? 0) / part.total);
  return part.stage === 'queued' ? 0 : undefined;
}

function partLabel(part: JobPart): string {
  if (PART_DONE.has(part.stage)) return `Part ${part.part + 1}: done`;
  if (part.total) return `Part ${part.part + 1}: ${part.current ?? 0} of ${part.total} chunks`;
  return `Part ${part.part + 1}: ${part.stage}`;
}

/** Plain-language reason for a failure, from the worker's error string. */
export function failureReason(error: string | undefined): string {
  if (!error) return 'Something went wrong while cloning. Try again.';
  if (error.startsWith('TimeoutError')) {
    return 'It ran out of time. Try a shorter script, or split it into several clones.';
  }
  // Worker errors look like "SomeError: message"; the message is the useful part.
  const message = error.replace(/^[A-Za-z]+Error:\s*/, '').trim();
  return message.length > 0 && message.length <= 200
    ? message
    : 'Something went wrong while cloning. Try again.';
}

function remaining(status: JobStatusResponse, estimatedTime: number | undefined, now: number) {
  const currentEstimate = status.estimatedTime ?? estimatedTime;
  if (!currentEstimate || !status.startedAt) return undefined;
  const left = Date.parse(status.startedAt) + currentEstimate * 1000 - now;
  return left > 0 ? `${formatApprox(left / 1000)} left` : 'finishing up';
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
      isSplit: false,
    };
  }
  if (!status) {
    return { tone: 'unknown', group: 'active', label: 'Checking…', bars: [{ label: 'Checking status' }], isSplit: false };
  }

  const parts = status.parts ?? [];
  const isSplit = parts.length > 1;
  const partsDone = isSplit ? parts.filter((part) => PART_DONE.has(part.stage)).length : undefined;
  const base = { isSplit, partsDone, partCount: isSplit ? parts.length : undefined };

  switch (status.status) {
    case 'queued':
    case 'dispatched':
      return {
        ...base,
        tone: 'waiting',
        group: 'active',
        label: 'Starting a worker',
        hint: 'usually 3–5 min',
        bars: [{ label: 'Waiting for a worker' }],
      };
    case 'completed':
      return { ...base, tone: 'ready', group: 'ready', label: 'Ready', bars: [] };
    case 'failed':
      return {
        ...base,
        tone: 'failed',
        group: 'other',
        label: 'Failed',
        reason: failureReason(status.error),
        bars: [],
      };
    default: {
      const hint = remaining(status, options.estimatedTime, now);
      if (isSplit) {
        const joining = status.status === 'uploading' && partsDone === parts.length;
        return {
          ...base,
          tone: 'working',
          group: 'active',
          label: joining
            ? 'Joining parts'
            : `Generating · ${partsDone} of ${parts.length} parts done`,
          hint,
          bars: parts.map((part) => ({ fraction: partFraction(part), label: partLabel(part) })),
        };
      }
      const progress = status.progress;
      const labels: Record<string, string> = {
        running: 'Loading the model',
        transcribing: 'Listening to the voice',
        generating: 'Generating',
        uploading: 'Saving the result',
      };
      const fraction =
        progress?.total && progress.total > 0
          ? Math.min(1, (progress.current ?? 0) / progress.total)
          : undefined;
      const counted =
        status.status === 'generating' && progress?.total
          ? ` · ${progress.current ?? 0} of ${progress.total} chunks`
          : '';
      return {
        ...base,
        tone: 'working',
        group: 'active',
        label: `${labels[status.status] ?? 'Working'}${counted}`,
        hint,
        bars: [{ fraction, label: labels[status.status] ?? 'Working' }],
      };
    }
  }
}
