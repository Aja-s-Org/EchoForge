import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountService } from '../api/accounts';
import { ApiClient } from '../api/client';
import type { CreditSummary, EnhanceEstimate, JobStatusResponse } from '../api/types';
import { AppContext } from '../state/AppContext';
import { JobStore } from '../state/jobStore';
import { SESSION_KEY } from '../state/storage';
import { parseRoute } from '../state/useRoute';
import { EnhancePanel, recordingProblem } from './EnhancePanel';
import { JobDetail } from './JobDetail';

vi.mock('../lib/audio', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/audio')>()),
  recordingDuration: vi.fn(async () => 61.5),
}));

const JOB_ID = 'e'.repeat(32);

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const CREDITS: CreditSummary = {
  scope: 'account',
  unlimited: false,
  allowanceSeconds: 900,
  usedSeconds: 0,
  remainingSeconds: 900,
};

function estimate(
  durationSeconds: number,
  maxDurationSeconds = 3600,
  mode: EnhanceEstimate['mode'] = 'denoise'
): EnhanceEstimate {
  return {
    mode,
    durationSeconds,
    estimatedSeconds: 82,
    creditSeconds: Math.max(1, Math.ceil(durationSeconds * 0.25)),
    creditRate: 0.25,
    maxDurationSeconds,
    backend: 'cpu',
  };
}

function setup(maxDurationSeconds = 3600) {
  const calls: Array<{ url: string; body?: string }> = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: typeof init?.body === 'string' ? init.body : undefined });
    if (url.includes('/voice/enhance/estimate')) {
      const params = new URL(url, 'http://x').searchParams;
      const seconds = Number(params.get('durationSeconds'));
      return json(200, estimate(seconds, maxDurationSeconds, params.get('mode') as EnhanceEstimate['mode']));
    }
    if (url.endsWith('/voice/request-upload')) {
      return json(200, {
        uploadUrl: 'https://bucket.example/',
        fileName: `uploads/${'a'.repeat(32)}/1-noisy.wav`,
        method: 'POST',
        uploadFields: { key: 'k' },
        expiresAt: '',
      });
    }
    if (url === 'https://bucket.example/') return new Response(null, { status: 204 });
    if (url.endsWith('/voice/enhance')) {
      return json(202, { jobId: JOB_ID, status: 'queued', estimatedTime: 82, creditSeconds: 62 });
    }
    return json(404, { message: 'not found' });
  });
  const jobs = new JobStore();
  const services = { api: new ApiClient({ fetch }), jobs, accounts: new AccountService({ fetch }) };
  render(
    <AppContext.Provider value={services}>
      <EnhancePanel credits={CREDITS} />
    </AppContext.Provider>
  );
  return { calls, jobs, user: userEvent.setup() };
}

describe('Enhance page (#162)', () => {
  beforeEach(() => {
    window.sessionStorage.setItem(
      SESSION_KEY,
      JSON.stringify({ token: 'h.p.s', expiresAt: new Date(Date.now() + 3_600_000).toISOString() })
    );
    window.location.hash = '#/enhance';
  });

  afterEach(() => {
    window.sessionStorage.clear();
    window.location.hash = '';
  });

  it('has its own route', () => {
    expect(parseRoute('#/enhance')).toEqual({ name: 'enhance' });
  });

  it('offers background music removal and asks for its own estimate (#169)', async () => {
    const { calls, user } = setup();
    await user.upload(
      screen.getByLabelText('Recording to enhance'),
      new File(['RIFF'], 'podcast.wav', { type: 'audio/wav' })
    );
    await screen.findByTestId('enhance-estimate');

    await user.selectOptions(screen.getByLabelText('What should it fix?'), 'Remove background music');

    await waitFor(() =>
      expect(calls.map((call) => call.url)).toContain(
        '/api/voice/enhance/estimate?mode=remove_music&durationSeconds=61.5'
      )
    );
    expect(screen.getByText(/keeps the voice\. Singing in the music counts as voice/)).toBeTruthy();
  });

  it('offers stronger noise removal and requests the strong-denoise estimate (#168)', async () => {
    const { calls, user } = setup(500);
    await user.upload(
      screen.getByLabelText('Recording to enhance'),
      new File(['RIFF'], 'noisy.wav', { type: 'audio/wav' })
    );
    await screen.findByTestId('enhance-estimate');

    await user.selectOptions(screen.getByLabelText('What should it fix?'), 'Remove heavy background noise');

    await waitFor(() =>
      expect(calls.map((call) => call.url)).toContain(
        '/api/voice/enhance/estimate?mode=strong_denoise&durationSeconds=61.5'
      )
    );
    // No fixed limit in the help text (#204): the estimate reports the real one.
    expect(screen.getByText(/Slower and uses more credits\. The result is/)).toBeTruthy();
    expect(screen.queryByText(/limited to about/)).toBeNull();
  });

  it('offers generative restoration and requests the restore estimate (#170)', async () => {
    const { calls, user } = setup(300);
    await user.upload(
      screen.getByLabelText('Recording to enhance'),
      new File(['RIFF'], 'degraded.wav', { type: 'audio/wav' })
    );
    await screen.findByTestId('enhance-estimate');

    await user.selectOptions(screen.getByLabelText('What should it fix?'), 'Restore degraded speech');

    await waitFor(() =>
      expect(calls.map((call) => call.url)).toContain(
        '/api/voice/enhance/estimate?mode=restore&durationSeconds=61.5'
      )
    );
    expect(screen.getByText(/Regenerates speech detail instead of only filtering noise/)).toBeTruthy();
    expect(screen.queryByText(/2\.5-minute/)).toBeNull();
  });

  it('refuses files the API would refuse', () => {
    expect(recordingProblem({ name: 'a.txt', type: 'text/plain', size: 10 })).toMatch(/WAV, MP3/);
    expect(recordingProblem({ name: 'a.wav', type: 'audio/wav', size: 0 })).toMatch(/empty/);
    expect(recordingProblem({ name: 'a.wav', type: 'audio/wav', size: 60 * 1024 * 1024 })).toMatch(/50 MB/);
    expect(recordingProblem({ name: 'a.wav', type: 'audio/wav', size: 1000 })).toBeUndefined();
  });

  it('shows the time and minutes before submitting, then starts the job and opens it', async () => {
    const { calls, jobs, user } = setup();
    const button = screen.getByRole('button', { name: 'Start enhancing' });
    expect((button as HTMLButtonElement).disabled).toBe(true);

    await user.upload(
      screen.getByLabelText('Recording to enhance'),
      new File(['RIFF'], 'noisy.wav', { type: 'audio/wav' })
    );

    const shown = await screen.findByTestId('enhance-estimate');
    expect(shown.textContent?.replace(/\s+/g, ' ')).toContain('Takes about 1 min once it starts.');
    expect(shown.textContent?.replace(/\s+/g, ' ')).toContain('Uses 0.3 min of audio, of 15 min left.');
    expect(calls[0]?.url).toBe('/api/voice/enhance/estimate?mode=denoise&durationSeconds=61.5');

    await user.click(screen.getByRole('button', { name: 'Start enhancing' }));

    await waitFor(() => expect(window.location.hash).toBe(`#/jobs/${JOB_ID}`));
    const submitted = calls.find((call) => call.url.endsWith('/voice/enhance'));
    expect(JSON.parse(submitted?.body ?? '{}')).toEqual({
      audioFile: `uploads/${'a'.repeat(32)}/1-noisy.wav`,
      mode: 'denoise',
      durationSeconds: 61.5,
    });
    expect(jobs.get(JOB_ID)).toMatchObject({
      kind: 'enhance',
      mode: 'denoise',
      title: 'noisy.wav',
      voice: 'noisy.wav',
      durationSeconds: 61.5,
      estimatedTime: 82,
    });
  });

  it('says when the recording is longer than the deployment enhances', async () => {
    const { user } = setup(60);
    await user.upload(
      screen.getByLabelText('Recording to enhance'),
      new File(['RIFF'], 'noisy.wav', { type: 'audio/wav' })
    );
    expect(await screen.findByText(/the longest that can be enhanced is 1:00/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Start enhancing' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('explains the upload limit before uploading anything', () => {
    const problem = recordingProblem({ name: 'long.wav', type: 'audio/wav', size: 120 * 1024 * 1024 });
    expect(problem).toMatch(/120 MB; uploads can be up to 50 MB/);
    expect(problem).toMatch(/MP3/);
  });

  it('offers to retry the estimate after it fails', async () => {
    let failures = 1;
    const calls: string[] = [];
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('/voice/enhance/estimate')) {
        if (failures > 0) {
          failures -= 1;
          return json(503, { message: 'unavailable' });
        }
        return json(200, estimate(61.5));
      }
      return json(404, {});
    });
    render(
      <AppContext.Provider
        value={{ api: new ApiClient({ fetch }), jobs: new JobStore(), accounts: new AccountService({ fetch }) }}
      >
        <EnhancePanel credits={CREDITS} />
      </AppContext.Provider>
    );
    const user = userEvent.setup();
    await user.upload(
      screen.getByLabelText('Recording to enhance'),
      new File(['RIFF'], 'noisy.wav', { type: 'audio/wav' })
    );

    expect(await screen.findByText(/Enhancing is unavailable right now/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Start enhancing' }) as HTMLButtonElement).disabled).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByTestId('enhance-estimate')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(calls.filter((url) => url.includes('/estimate'))).toHaveLength(2);
  });

  it('plays the original beside the result with a fresh link each time one is needed', async () => {
    const play = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockImplementation(async () => undefined);
    let signed = 0;
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(`/voice/results/${JOB_ID}/original/playback`)) {
        signed += 1;
        return json(200, {
          playbackUrl: `https://signed.example/original-${signed}.wav`,
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        });
      }
      return json(404, {});
    });
    const status: JobStatusResponse = {
      jobId: JOB_ID,
      kind: 'enhance',
      enhancement: { mode: 'denoise', durationSeconds: 61.5, sampleRate: 48000 },
      originalPlaybackUrl: 'https://signed.example/original.wav',
      status: 'completed',
      downloadable: true,
      createdAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
    };
    render(
      <AppContext.Provider
        value={{ api: new ApiClient({ fetch }), jobs: new JobStore(), accounts: new AccountService({ fetch }) }}
      >
        <JobDetail
          job={{
            jobId: JOB_ID,
            kind: 'enhance',
            title: 'noisy.wav',
            voice: 'noisy.wav',
            script: '',
            language: '',
            durationSeconds: 61.5,
            createdAt: new Date().toISOString(),
          }}
          tracked={{ status }}
          now={Date.now()}
          onRetry={() => undefined}
        />
      </AppContext.Provider>
    );
    // The status's own link (signed for five minutes) is never used.
    const original = screen.getByLabelText('Original recording');
    expect(original.getAttribute('src')).toBeNull();
    expect(screen.getByText('After')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'WAV' })).toHaveLength(1);
    expect(screen.getByText(/noise removed · 1:02/)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Back to Enhance/ }).getAttribute('href')).toBe('#/enhance');

    const user = userEvent.setup();
    const [playOriginal] = screen.getAllByRole('button', { name: 'Play' });
    await user.click(playOriginal as HTMLElement);
    await waitFor(() =>
      expect(original.getAttribute('src')).toBe('https://signed.example/original-1.wav')
    );
    expect(play).toHaveBeenCalledTimes(1);

    // The link expired while paused: the element errors, drops it, and the
    // next play signs a new one.
    original.dispatchEvent(new Event('error'));
    expect(original.getAttribute('src')).toBeNull();
    await user.click(playOriginal as HTMLElement);
    await waitFor(() =>
      expect(original.getAttribute('src')).toBe('https://signed.example/original-2.wav')
    );
    expect(signed).toBe(2);
    play.mockRestore();
  });

  it('labels the job page by the enhancement mode (#204)', () => {
    const fetch = vi.fn(async () => json(404, {}));
    const job = {
      jobId: JOB_ID,
      kind: 'enhance' as const,
      title: 'podcast.wav',
      voice: 'podcast.wav',
      script: '',
      language: '',
      durationSeconds: 61.5,
      createdAt: new Date().toISOString(),
    };
    const status: JobStatusResponse = {
      jobId: JOB_ID,
      kind: 'enhance',
      enhancement: { mode: 'restore', durationSeconds: 61.5, sampleRate: 48000 },
      status: 'generating',
      downloadable: true,
      createdAt: new Date().toISOString(),
    };
    const { rerender } = render(
      <AppContext.Provider
        value={{ api: new ApiClient({ fetch }), jobs: new JobStore(), accounts: new AccountService({ fetch }) }}
      >
        <JobDetail job={{ ...job, mode: 'remove_music' }} tracked={{ status }} now={Date.now()} onRetry={() => undefined} />
      </AppContext.Provider>
    );
    // The mode this tab stored when it started the job.
    expect(screen.getByText(/Recording: podcast\.wav · music removed · 1:02/)).toBeTruthy();
    expect(screen.queryByText(/noise removed/)).toBeNull();

    // A job stored without one takes the mode from its status.
    rerender(
      <AppContext.Provider
        value={{ api: new ApiClient({ fetch }), jobs: new JobStore(), accounts: new AccountService({ fetch }) }}
      >
        <JobDetail job={job} tracked={{ status }} now={Date.now()} onRetry={() => undefined} />
      </AppContext.Provider>
    );
    expect(screen.getByText(/Recording: podcast\.wav · speech restored · 1:02/)).toBeTruthy();
  });

  it('says so when the original can no longer be played', async () => {
    const fetch = vi.fn(async () => json(410, { message: 'The original recording for this job has expired' }));
    render(
      <AppContext.Provider
        value={{ api: new ApiClient({ fetch }), jobs: new JobStore(), accounts: new AccountService({ fetch }) }}
      >
        <JobDetail
          job={{
            jobId: JOB_ID,
            kind: 'enhance',
            title: 'noisy.wav',
            voice: 'noisy.wav',
            script: '',
            language: '',
            createdAt: new Date().toISOString(),
          }}
          tracked={{
            status: {
              jobId: JOB_ID,
              kind: 'enhance',
              originalPlaybackUrl: 'https://signed.example/stale.wav',
              status: 'completed',
              downloadable: true,
              createdAt: new Date().toISOString(),
            },
          }}
          now={Date.now()}
          onRetry={() => undefined}
        />
      </AppContext.Provider>
    );
    const [playOriginal] = screen.getAllByRole('button', { name: 'Play' });
    await userEvent.setup().click(playOriginal as HTMLElement);
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'Could not play the recording. Try again in a moment.'
    );
  });
});
