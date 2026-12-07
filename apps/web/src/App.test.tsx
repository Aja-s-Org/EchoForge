import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { AccountService } from './api/accounts';
import { ApiClient } from './api/client';
import { App } from './App';
import { AppContext } from './state/AppContext';
import { JobStore } from './state/jobStore';
import { JOBS_KEY } from './state/storage';
import { VOICE_CONSENT_TEXT } from './lib/voiceConsent';

const JOB_ID = '414620dcabed6c687c360e54940dd1f4';

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function setup(jobStatus: () => Response) {
  const calls: string[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push(`${init.method ?? 'GET'} ${url}`);
    if (url === '/api/web/session') return json(200, { token: 'h.p.s', expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    if (url === '/api/voice/request-upload') {
      return json(201, {
        uploadUrl: 'https://storage.example/upload',
        fileName: 'uploads/sid/1-voice.wav',
        method: 'POST',
        uploadFields: { key: 'uploads/sid/1-voice.wav', 'Content-Type': 'audio/wav' },
        expiresAt: new Date().toISOString(),
      });
    }
    if (url === 'https://storage.example/upload') return new Response(null, { status: 200 });
    if (url === '/api/voice/clone') return json(202, { jobId: JOB_ID, status: 'queued', estimatedTime: 120 });
    if (url.startsWith('/api/voice/jobs/')) return jobStatus();
    return json(404, { message: 'not found' });
  });
  const services = {
    api: new ApiClient({ fetch }),
    jobs: new JobStore(),
    accounts: new AccountService({ fetch }),
  };
  render(
    <AppContext.Provider value={services}>
      <App />
    </AppContext.Provider>,
  );
  return { calls, fetch, services };
}

describe('App', () => {
  it('starts with an empty list for a new tab', () => {
    setup(() => json(404, {}));
    expect(screen.getByText('Nothing here yet')).toBeTruthy();
    expect(screen.getByText(/This tab · no files yet/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Start cloning' })).toHaveProperty('disabled', true);
  });

  it('uploads the voice, queues the clone and lists it in this tab', async () => {
    const user = userEvent.setup();
    const { calls } = setup(() =>
      json(200, { jobId: JOB_ID, status: 'queued', createdAt: new Date().toISOString() }),
    );

    await user.upload(
      screen.getByLabelText('Reference recording'),
      new File(['RIFF....WAVE'], 'voice.wav', { type: 'audio/wav' }),
    );
    await user.type(screen.getByLabelText('What should it say?'), 'Hello from the forge.');
    await user.click(screen.getByRole('checkbox', { name: VOICE_CONSENT_TEXT }));
    await user.click(screen.getByRole('button', { name: 'Start cloning' }));

    const list = await screen.findByRole('list');
    expect(within(list).getByText('“Hello from the forge.”')).toBeTruthy();
    await waitFor(() => expect(within(list).getByText('Queued')).toBeTruthy());
    expect(calls.slice(0, 4)).toEqual([
      'POST /api/web/session',
      'POST /api/voice/request-upload',
      'POST https://storage.example/upload',
      'POST /api/voice/clone',
    ]);
    expect(JSON.parse(window.sessionStorage.getItem(JOBS_KEY) ?? '[]')[0]).toMatchObject({
      jobId: JOB_ID,
      voice: 'voice.wav',
      script: 'Hello from the forge.',
    });
  });

  it('refuses files the API would reject before uploading', async () => {
    const user = userEvent.setup({ applyAccept: false });
    const { fetch } = setup(() => json(404, {}));

    await user.upload(
      screen.getByLabelText('Reference recording'),
      new File(['x'], 'voice.m4a', { type: 'audio/mp4' }),
    );

    expect(screen.getByRole('alert').textContent).toMatch(/WAV, MP3, FLAC or OGG/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('stops polling a finished job and offers the result', async () => {
    window.sessionStorage.setItem(
      JOBS_KEY,
      JSON.stringify([
        { jobId: JOB_ID, title: 'Done one', voice: 'v.wav', script: 'Done one', language: 'en', createdAt: new Date().toISOString() },
      ]),
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { calls } = setup(() =>
        json(200, { jobId: JOB_ID, status: 'completed', createdAt: new Date().toISOString() }),
      );

      expect(await screen.findByRole('button', { name: 'WAV' })).toBeTruthy();
      expect(screen.getByRole('button', { name: /Ready 1/ })).toBeTruthy();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(calls.filter((call) => call.includes('/voice/jobs/'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a job from another session as no longer available', async () => {
    window.sessionStorage.setItem(
      JOBS_KEY,
      JSON.stringify([
        { jobId: JOB_ID, title: 'Old one', voice: 'v.wav', script: 'Old one', language: 'en', createdAt: new Date().toISOString() },
      ]),
    );
    setup(() => json(404, { message: 'Job not found' }));

    expect(await screen.findByText('No longer available')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove' })).toBeTruthy();
  });
});
