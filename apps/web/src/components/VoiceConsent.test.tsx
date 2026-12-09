import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountService } from '../api/accounts';
import { ApiClient } from '../api/client';
import { App } from '../App';
import { ACCOUNT_KEY } from '../api/accounts';
import { AppContext } from '../state/AppContext';
import { JobStore } from '../state/jobStore';
import {
  VOICE_CONSENT_OUTDATED,
  VOICE_CONSENT_OUTDATED_MESSAGE,
  VOICE_CONSENT_REQUIRED,
  VOICE_CONSENT_REQUIRED_MESSAGE,
  VOICE_CONSENT_TEXT,
  VOICE_CONSENT_VERSION,
} from '../lib/voiceConsent';
import { measureSampleNoise } from '../lib/sampleNoise';
import { UploadPanel } from './UploadPanel';

vi.mock('../lib/audio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/audio')>();
  return { ...actual, audioDuration: vi.fn().mockResolvedValue(8) };
});

// jsdom can't decode audio; by default the measurement fails, as it does for
// a format the browser can't read (#189).
vi.mock('../lib/sampleNoise', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/sampleNoise')>();
  return { ...actual, measureSampleNoise: vi.fn().mockResolvedValue(undefined) };
});

const JOB_ID = '414620dcabed6c687c360e54940dd1f4';

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function setup({
  admin = false,
  clone = () => json(202, { jobId: JOB_ID, status: 'queued', estimatedTime: 60 }),
}: { admin?: boolean; clone?: () => Response } = {}) {
  const cloneBodies: unknown[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url === '/api/web/session') {
      return json(200, {
        token: 'h.p.s',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }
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
    if (url === '/api/voice/clone') {
      cloneBodies.push(JSON.parse(String(init.body)));
      return clone();
    }
    return json(404, { message: 'not found' });
  });
  const services = {
    api: new ApiClient({ fetch }),
    jobs: new JobStore(),
    accounts: new AccountService({ fetch }),
  };
  render(
    <AppContext.Provider value={services}>
      <UploadPanel onStarted={() => undefined} admin={admin} />
    </AppContext.Provider>,
  );
  return { cloneBodies, user: userEvent.setup() };
}

async function fillForm(user: ReturnType<typeof userEvent.setup>) {
  await user.upload(
    screen.getByLabelText('Reference recording'),
    new File(['RIFF....WAVE'], 'voice.wav', { type: 'audio/wav' }),
  );
  await user.type(screen.getByLabelText('What should it say?'), 'Hello from the forge.');
}

describe('voice consent on the clone form (#119)', () => {
  afterEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it('shows the exact versioned wording, unticked, and keeps submit disabled until ticked', async () => {
    const { user, cloneBodies } = setup();
    const box = screen.getByRole('checkbox', { name: VOICE_CONSENT_TEXT });
    expect(box).toHaveProperty('checked', false);
    expect(box).toHaveProperty('required', true);

    await fillForm(user);
    const submit = screen.getByRole('button', { name: 'Start cloning' });
    expect(submit).toHaveProperty('disabled', true);
    expect(screen.getByText('Tick the consent box to start')).toBeTruthy();

    await user.click(box);
    expect(submit).toHaveProperty('disabled', false);
    await user.click(box);
    expect(submit).toHaveProperty('disabled', true);
    expect(cloneBodies).toHaveLength(0);
  });

  it('sends the version with the clone and unticks the box for the next one', async () => {
    const { user, cloneBodies } = setup();
    await fillForm(user);
    await user.click(screen.getByRole('checkbox', { name: VOICE_CONSENT_TEXT }));
    await user.click(screen.getByRole('button', { name: 'Start cloning' }));

    await vi.waitFor(() => expect(cloneBodies).toHaveLength(1));
    expect(cloneBodies[0]).toMatchObject({
      voiceConsent: { accepted: true, version: VOICE_CONSENT_VERSION },
    });
    await vi.waitFor(() =>
      expect(
        screen.getByRole('checkbox', { name: VOICE_CONSENT_TEXT }),
      ).toHaveProperty('checked', false),
    );
  });

  it('sends the optional cleanup choice and measured sample duration (#163)', async () => {
    const { user, cloneBodies } = setup({ admin: true });
    await fillForm(user);
    const cleanup = screen.getByRole('checkbox', {
      name: 'Clean up my sample (remove background noise)',
    });
    await vi.waitFor(() => expect(cleanup).toHaveProperty('disabled', false));
    await user.click(cleanup);
    await user.click(screen.getByRole('button', { name: 'Start cloning' }));

    await vi.waitFor(() => expect(cloneBodies).toHaveLength(1));
    expect(cloneBodies[0]).toMatchObject({
      sampleCleanup: 'denoise',
      sampleDurationSeconds: 8,
    });
  });

  describe('cleanup suggestion (#189)', () => {
    const CLEANUP = 'Clean up my sample (remove background noise)';
    const NOISY = 'This sample has background noise. We recommend cleanup: it usually gives a cleaner clone.';
    const CLEAN = 'This sample sounds clean, so cleanup isn’t needed.';

    it('recommends cleanup for a noisy sample without ticking it, since it costs credits', async () => {
      vi.mocked(measureSampleNoise).mockResolvedValueOnce({ snrDb: 12, noisy: true });
      const { user, cloneBodies } = setup({ admin: true });
      await fillForm(user);
      expect(await screen.findByText(NOISY)).toBeTruthy();
      expect(screen.queryByText(CLEAN)).toBeNull();
      const cleanup = screen.getByRole('checkbox', { name: CLEANUP });
      expect(cleanup).toHaveProperty('checked', false);

      await user.click(screen.getByRole('button', { name: 'Start cloning' }));
      await vi.waitFor(() => expect(cloneBodies).toHaveLength(1));
      expect(cloneBodies[0]).toMatchObject({ sampleCleanup: 'off' });
    });

    it('sends cleanup when the user follows the recommendation', async () => {
      vi.mocked(measureSampleNoise).mockResolvedValueOnce({ snrDb: 12, noisy: true });
      const { user, cloneBodies } = setup({ admin: true });
      await fillForm(user);
      expect(await screen.findByText(NOISY)).toBeTruthy();
      const cleanup = screen.getByRole('checkbox', { name: CLEANUP });
      await user.click(cleanup);
      expect(cleanup).toHaveProperty('checked', true);

      await user.click(screen.getByRole('button', { name: 'Start cloning' }));
      await vi.waitFor(() => expect(cloneBodies).toHaveLength(1));
      expect(cloneBodies[0]).toMatchObject({ sampleCleanup: 'denoise', sampleDurationSeconds: 8 });
    });

    it('leaves cleanup off for a clean sample, says it is not needed, and still allows it', async () => {
      vi.mocked(measureSampleNoise).mockResolvedValueOnce({ snrDb: 48, noisy: false });
      const { user } = setup({ admin: true });
      await fillForm(user);
      expect(await screen.findByText(CLEAN)).toBeTruthy();
      const cleanup = screen.getByRole('checkbox', { name: CLEANUP });
      expect(cleanup).toHaveProperty('checked', false);
      expect(screen.queryByText(NOISY)).toBeNull();
      await user.click(cleanup);
      expect(cleanup).toHaveProperty('checked', true);
    });

    it('keeps cleanup off with no message when the sample cannot be measured', async () => {
      const { user } = setup({ admin: true });
      await fillForm(user);
      const cleanup = screen.getByRole('checkbox', { name: CLEANUP });
      await vi.waitFor(() => expect(cleanup).toHaveProperty('disabled', false));
      expect(cleanup).toHaveProperty('checked', false);
      expect(screen.queryByText(NOISY)).toBeNull();
      expect(screen.queryByText(CLEAN)).toBeNull();
    });

    it('keeps a choice made before the measurement arrives', async () => {
      let finish: (value: { snrDb: number; noisy: boolean }) => void = () => undefined;
      vi.mocked(measureSampleNoise).mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
      const { user } = setup({ admin: true });
      await fillForm(user);
      const cleanup = screen.getByRole('checkbox', { name: CLEANUP });
      await vi.waitFor(() => expect(cleanup).toHaveProperty('disabled', false));
      await user.click(cleanup);
      finish({ snrDb: 50, noisy: false });
      expect(await screen.findByText(CLEAN)).toBeTruthy();
      expect(cleanup).toHaveProperty('checked', true);
    });

    it('measures again for a new recording', async () => {
      vi.mocked(measureSampleNoise)
        .mockResolvedValueOnce({ snrDb: 12, noisy: true })
        .mockResolvedValueOnce({ snrDb: 50, noisy: false });
      const { user } = setup({ admin: true });
      await fillForm(user);
      expect(await screen.findByText(NOISY)).toBeTruthy();
      const cleanup = screen.getByRole('checkbox', { name: CLEANUP });
      await user.click(cleanup);
      expect(cleanup).toHaveProperty('checked', true);
      await user.upload(
        screen.getByLabelText('Reference recording'),
        new File(['RIFF....WAVE'], 'other.wav', { type: 'audio/wav' }),
      );
      expect(await screen.findByText(CLEAN)).toBeTruthy();
      expect(cleanup).toHaveProperty('checked', false);
    });
  });

  it('tells the user to reload when the API has a newer wording', async () => {
    const { user } = setup({
      clone: () =>
        json(400, {
          statusCode: 400,
          code: VOICE_CONSENT_OUTDATED,
          message: 'The voice-consent wording has changed.',
          currentVersion: 'consent-v2',
        }),
    });
    await fillForm(user);
    await user.click(screen.getByRole('checkbox', { name: VOICE_CONSENT_TEXT }));
    await user.click(screen.getByRole('button', { name: 'Start cloning' }));

    expect(await screen.findByText(VOICE_CONSENT_OUTDATED_MESSAGE)).toBeTruthy();
    expect(VOICE_CONSENT_OUTDATED_MESSAGE).toMatch(/Reload the page/);
  });

  it('asks for the box when the API says consent is required', async () => {
    // A login that lost admin mid-session built the clone without consent.
    const { user } = setup({
      admin: true,
      clone: () =>
        json(400, {
          statusCode: 400,
          code: VOICE_CONSENT_REQUIRED,
          message: 'Confirm that you are the person in the recording.',
          currentVersion: VOICE_CONSENT_VERSION,
        }),
    });
    await fillForm(user);
    await user.click(screen.getByRole('button', { name: 'Start cloning' }));

    expect(await screen.findByText(VOICE_CONSENT_REQUIRED_MESSAGE)).toBeTruthy();
    expect(VOICE_CONSENT_REQUIRED_MESSAGE).toBe('Tick the consent box and try again.');
  });

  it('unticks the box when the recording changes or is removed', async () => {
    const { user } = setup();
    await fillForm(user);
    const box = screen.getByRole('checkbox', { name: VOICE_CONSENT_TEXT });
    await user.click(box);
    expect(box).toHaveProperty('checked', true);

    await user.upload(
      screen.getByLabelText('Reference recording'),
      new File(['RIFF....WAVE'], 'other.wav', { type: 'audio/wav' }),
    );
    expect(box).toHaveProperty('checked', false);
    expect(screen.getByRole('button', { name: 'Start cloning' })).toHaveProperty(
      'disabled',
      true,
    );

    await user.click(box);
    await user.click(screen.getByRole('button', { name: 'Remove recording' }));
    expect(box).toHaveProperty('checked', false);
  });

  it('hides the box from admins and clones without voiceConsent', async () => {
    const { user, cloneBodies } = setup({ admin: true });
    expect(screen.queryByRole('checkbox', { name: VOICE_CONSENT_TEXT })).toBeNull();

    await fillForm(user);
    const submit = screen.getByRole('button', { name: 'Start cloning' });
    expect(submit).toHaveProperty('disabled', false);
    await user.click(submit);

    await vi.waitFor(() => expect(cloneBodies).toHaveLength(1));
    expect(cloneBodies[0]).not.toHaveProperty('voiceConsent');
  });
});

describe('voice consent in the app (#119)', () => {
  afterEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  function renderApp(admin: boolean) {
    window.localStorage.setItem(
      ACCOUNT_KEY,
      JSON.stringify({
        idToken: 'h.p.s',
        refreshToken: 'refresh-1',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        user: { sub: 'sub-1', username: 'sub-1', email: 'a@example.com', admin },
      }),
    );
    const fetch = vi.fn(async () => json(404, { message: 'not found' }));
    render(
      <AppContext.Provider
        value={{
          api: new ApiClient({ fetch }),
          jobs: new JobStore(),
          accounts: new AccountService({ fetch }),
        }}
      >
        <App />
      </AppContext.Provider>,
    );
  }

  it('shows the box to a signed-in user who is not an admin', () => {
    renderApp(false);
    expect(screen.getByRole('checkbox', { name: VOICE_CONSENT_TEXT })).toBeTruthy();
  });

  it('hides the box from a signed-in admin', () => {
    renderApp(true);
    expect(screen.queryByRole('checkbox', { name: VOICE_CONSENT_TEXT })).toBeNull();
  });
});
