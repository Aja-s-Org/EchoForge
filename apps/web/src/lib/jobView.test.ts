import { describe, expect, it } from 'vitest';
import type { JobStatusResponse } from '../api/types';
import { describeJob, downloadableStatus, failureReason } from './jobView';

const base: JobStatusResponse = {
  jobId: 'a'.repeat(32),
  status: 'queued',
  createdAt: '2026-12-01T10:00:00.000Z',
};

describe('describeJob', () => {
  it('shows a queued job as waiting for a worker', () => {
    expect(describeJob(base)).toMatchObject({ tone: 'waiting', group: 'active', label: 'Starting a worker' });
  });

  it('counts chunks and time left for a single-part clone', () => {
    const view = describeJob(
      { ...base, status: 'generating', startedAt: '2026-12-01T10:00:00.000Z', progress: { stage: 'generating', current: 2, total: 8 } },
      { estimatedTime: 600, now: Date.parse('2026-12-01T10:02:00.000Z') },
    );
    expect(view.label).toBe('Generating · 2 of 8 chunks');
    expect(view.hint).toBe('about 8 min left');
    expect(view.bars).toEqual([{ fraction: 0.25, label: 'Generating' }]);
  });

  it('prefers a newer server estimate after a GPU job falls back to CPU', () => {
    const view = describeJob(
      {
        ...base,
        status: 'generating',
        startedAt: '2026-12-01T10:00:00.000Z',
        estimatedTime: 1200,
      },
      { estimatedTime: 600, now: Date.parse('2026-12-01T10:02:00.000Z') },
    );
    expect(view.hint).toBe('about 18 min left');
  });

  it('shows one bar per part for a split clone', () => {
    const view = describeJob({
      ...base,
      status: 'generating',
      progress: { stage: 'generating', current: 1, total: 3 },
      parts: [
        { part: 0, stage: 'partCompleted', current: 8, total: 8 },
        { part: 1, stage: 'generating', current: 3, total: 6 },
        { part: 2, stage: 'queued' },
      ],
    });
    expect(view).toMatchObject({ isSplit: true, partsDone: 1, partCount: 3, label: 'Generating · 1 of 3 parts done' });
    expect(view.bars.map((bar) => bar.fraction)).toEqual([1, 0.5, 0]);
  });

  it('says it is joining once every part is done', () => {
    const view = describeJob({
      ...base,
      status: 'uploading',
      parts: [
        { part: 0, stage: 'partCompleted' },
        { part: 1, stage: 'partCompleted' },
      ],
    });
    expect(view.label).toBe('Joining parts');
  });

  it('marks completed, failed and missing jobs', () => {
    expect(describeJob({ ...base, status: 'completed' })).toMatchObject({ tone: 'ready', group: 'ready' });
    expect(describeJob({ ...base, status: 'failed', error: 'ValueError: Reference audio is too short' })).toMatchObject({
      tone: 'failed',
      reason: 'Reference audio is too short',
    });
    expect(describeJob(undefined, { missing: true })).toMatchObject({ tone: 'unknown', group: 'other' });
  });
});

describe('failureReason', () => {
  it('explains timeouts and hides unreadable errors', () => {
    expect(failureReason('TimeoutError: deadline')).toMatch(/ran out of time/);
    expect(failureReason(undefined)).toMatch(/Something went wrong/);
    expect(failureReason(`RuntimeError: ${'x'.repeat(300)}`)).toMatch(/Something went wrong/);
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
