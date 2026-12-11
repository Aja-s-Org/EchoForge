import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AccountService } from '../api/accounts';
import { ApiClient } from '../api/client';
import type { JobStatusResponse } from '../api/types';
import { describeJob } from '../lib/jobView';
import { AppContext } from '../state/AppContext';
import { JobStore, type StoredJob } from '../state/jobStore';
import { JobRow } from './JobRow';

const JOB_ID = 'e'.repeat(32);

const ENHANCE_JOB: StoredJob = {
  jobId: JOB_ID,
  kind: 'enhance',
  mode: 'denoise',
  title: 'interview.wav',
  voice: 'interview.wav',
  script: '',
  language: '',
  durationSeconds: 62,
  createdAt: '2026-12-07T10:00:00.000Z',
};

function status(overrides: Partial<JobStatusResponse>): JobStatusResponse {
  return {
    jobId: JOB_ID,
    kind: 'enhance',
    status: 'generating',
    downloadable: true,
    createdAt: '2026-12-07T10:00:00.000Z',
    startedAt: '2026-12-07T10:01:00.000Z',
    ...overrides,
  };
}

function renderRow(jobStatus: JobStatusResponse, job: StoredJob = ENHANCE_JOB) {
  const fetch = vi.fn(async () => new Response(null, { status: 404 }));
  render(
    <AppContext.Provider
      value={{ api: new ApiClient({ fetch }), jobs: new JobStore(), accounts: new AccountService({ fetch }) }}
    >
      <ul>
        <JobRow
          job={job}
          view={describeJob(jobStatus, { now: Date.parse('2026-12-07T10:01:10.000Z') })}
          downloadable
          onRetry={() => undefined}
          onForget={() => undefined}
        />
      </ul>
    </AppContext.Provider>
  );
}

describe('JobRow for an enhancement (#162)', () => {
  it('shows the file name and length, and says "Enhancing" rather than "Generating"', () => {
    renderRow(status({ progress: 40 }));
    expect(screen.getByRole('link', { name: 'interview.wav' })).toBeTruthy();
    expect(screen.getByText('Enhance · noise removed · 1:02')).toBeTruthy();
    expect(screen.getByText('Enhancing · 40%')).toBeTruthy();
    expect(screen.queryByText(/Generating|characters/)).toBeNull();
  });

  it('labels the row by the enhancement mode (#204)', () => {
    renderRow(status({ progress: 40 }), { ...ENHANCE_JOB, mode: 'remove_music' });
    expect(screen.getByText('Enhance · music removed · 1:02')).toBeTruthy();
    expect(screen.queryByText(/noise removed/)).toBeNull();
  });

  it('explains a failed enhancement in words for a recording', () => {
    renderRow(status({ status: 'failed', error: 'TimeoutError: the voice job did not finish' }));
    expect(screen.getByText('Failed')).toBeTruthy();
    expect(screen.getByText(/Try a shorter recording/)).toBeTruthy();
    expect(screen.queryByText(/script|clones/)).toBeNull();
  });

  it('offers play and download once ready', () => {
    renderRow(status({ status: 'completed' }));
    expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'WAV' })).toBeTruthy();
  });
});
