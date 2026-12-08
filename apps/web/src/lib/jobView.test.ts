import { describe, expect, it } from 'vitest';
import type { JobStatusResponse } from '../api/types';
import { describeJob, downloadableStatus, failureReason, stageOf, timeLeft } from './jobView';
import { stepsFor } from '../components/JobDetail';

const base: JobStatusResponse = {
  jobId: 'a'.repeat(32),
  status: 'queued',
  createdAt: '2026-12-01T10:00:00.000Z',
};

const STARTED = '2026-12-01T10:00:00.000Z';
const at = (minutes: number) => Date.parse(STARTED) + minutes * 60_000;

describe('describeJob (#132)', () => {
  it('shows a queued job as queued with a typical wait', () => {
    expect(describeJob(base)).toMatchObject({
      tone: 'waiting',
      group: 'active',
      label: 'Queued',
      hint: 'usually 3–5 min to start',
    });
  });

  it('uses plain stages: Queued, Starting, Generating, Saving, Ready, Failed', () => {
    const stages = (['queued', 'dispatched', 'running', 'transcribing', 'generating', 'uploading', 'completed', 'failed'] as const).map(
      (status) => stageOf(status),
    );
    expect(stages).toEqual(['Queued', 'Starting', 'Starting', 'Starting', 'Generating', 'Saving', 'Ready', 'Failed']);
    expect(stageOf('provisioning')).toBe('Starting');
  });

  it('shows one bar from the API’s progress, with the percentage while generating', () => {
    const view = describeJob(
      { ...base, status: 'generating', startedAt: STARTED, progress: 42 },
      { estimatedTime: 600, now: at(2) },
    );
    expect(view.label).toBe('Generating · 42%');
    expect(view.bars).toEqual([{ fraction: 0.42, label: 'Progress' }]);
    expect(view.hint).toBe('about 8 min left');

    const saving = describeJob({ ...base, status: 'uploading', startedAt: STARTED, progress: 90 });
    expect(saving).toMatchObject({ label: 'Saving', bars: [{ fraction: 0.9 }] });
  });

  it('never mentions parts, chunks or joining, for split and single clones alike', () => {
    const statuses: JobStatusResponse[] = [
      { ...base, status: 'dispatched' },
      { ...base, status: 'running', startedAt: STARTED, progress: 4 },
      { ...base, status: 'generating', startedAt: STARTED, progress: 55 },
      { ...base, status: 'uploading', startedAt: STARTED, progress: 90 },
      { ...base, status: 'failed', error: 'Something went wrong generating your audio. Please try again.' },
    ];
    for (const status of statuses) {
      const view = describeJob(status, { estimatedTime: 600, now: at(3) });
      const text = [view.label, view.hint, view.reason, ...view.bars.map((bar) => bar.label)].join(' ');
      expect(text).not.toMatch(/part|chunk|join|parallel|split/i);
    }
    const steps = stepsFor({ ...base, status: 'generating', startedAt: STARTED }).map((step) => step.label);
    expect(steps).toEqual(['Queued', 'Starting', 'Generating', 'Saving', 'Ready']);
  });

  it('shows a moving stripe until the API reports progress', () => {
    const view = describeJob({ ...base, status: 'running', startedAt: STARTED });
    expect(view.bars).toEqual([{ fraction: undefined, label: 'Progress' }]);
  });

  it('marks completed, failed and missing jobs', () => {
    expect(describeJob({ ...base, status: 'completed', progress: 100 })).toMatchObject({ tone: 'ready', group: 'ready', bars: [] });
    expect(
      describeJob({ ...base, status: 'failed', error: 'Something went wrong generating your audio. Please try again.' }),
    ).toMatchObject({
      tone: 'failed',
      label: 'Failed',
      bars: [],
      reason: 'Something went wrong generating your audio. Please try again.',
    });
    expect(describeJob(undefined, { missing: true })).toMatchObject({ tone: 'unknown', group: 'other' });
  });
});

describe('timeLeft (#132)', () => {
  const generating = (progress: number): JobStatusResponse => ({
    ...base,
    status: 'generating',
    startedAt: STARTED,
    progress,
  });

  it('counts down from the estimate while the clone keeps up', () => {
    expect(timeLeft(generating(20), 600, at(2))).toBe('about 8 min left');
  });

  it('prefers a newer server estimate after a GPU job falls back to CPU', () => {
    expect(timeLeft({ ...generating(10), estimatedTime: 1200 }, 600, at(2))).toBe('about 18 min left');
  });

  it('does not hit zero and stay there when the clone runs past its estimate', () => {
    // 12 minutes into a 10-minute estimate, half done: half the estimate is left.
    expect(timeLeft(generating(50), 600, at(12))).toBe('about 5 min left');
    expect(timeLeft(generating(95), 600, at(30))).toBe('less than a minute left');
  });

  it('has nothing to say before the clone starts or without an estimate', () => {
    expect(timeLeft({ ...base, status: 'dispatched' }, 600, at(1))).toBeUndefined();
    expect(timeLeft(generating(50), undefined, at(1))).toBeUndefined();
  });
});

describe('enhancement jobs (#162)', () => {
  const enhance: JobStatusResponse = { ...base, kind: 'enhance' };

  it('calls the working stage "Enhancing", in the list and the stepper', () => {
    expect(
      describeJob({ ...enhance, status: 'generating', startedAt: STARTED, progress: 40 }).label
    ).toBe('Enhancing · 40%');
    expect(stepsFor({ ...enhance, status: 'generating' }).map((step) => step.label)).toEqual([
      'Queued',
      'Starting',
      'Enhancing',
      'Saving',
      'Ready',
    ]);
    expect(stepsFor({ ...base, status: 'generating' })[2]?.label).toBe('Generating');
  });

  it('words failures for a recording, and keeps the too-long advice', () => {
    expect(failureReason('TimeoutError: deadline', 'enhance')).toMatch(/shorter recording/);
    expect(failureReason('boom', 'enhance')).toMatch(/enhancing your recording/);
    expect(failureReason('RecordingTooLongError: 400 s', 'enhance')).toMatch(
      /longer than your browser reported/
    );
    const friendly =
      'This recording is longer than your browser reported. Re-save it (for example as WAV or a constant-bit-rate MP3) and try again.';
    expect(describeJob({ ...enhance, status: 'failed', error: friendly }).reason).toBe(friendly);
  });
});

describe('failureReason', () => {
  it('shows a short friendly message, explaining only timeouts further', () => {
    expect(failureReason('TimeoutError: deadline')).toMatch(/ran out of time/);
    expect(failureReason(undefined)).toBe('Something went wrong generating your audio. Please try again.');
    // An older API's raw worker error is not shown.
    expect(failureReason('ValueError: Reference audio is too short')).toBe(
      'Something went wrong generating your audio. Please try again.',
    );
  });
});

describe('downloadableStatus (#115)', () => {
  it('offers no download until the status has loaded', () => {
    expect(downloadableStatus(undefined)).toBe(false);
  });

  it('follows the status, treating a missing field (older API) as downloadable', () => {
    expect(downloadableStatus({ ...base, downloadable: false })).toBe(false);
    expect(downloadableStatus({ ...base, downloadable: true })).toBe(true);
    expect(downloadableStatus(base)).toBe(true);
  });
});
