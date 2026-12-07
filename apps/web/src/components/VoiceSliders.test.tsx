import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountService } from '../api/accounts';
import { ApiClient } from '../api/client';
import { AppContext } from '../state/AppContext';
import { JobStore } from '../state/jobStore';
import { EXPRESSIVENESS, LANGUAGES, PACING, UploadPanel } from './UploadPanel';

const JOB_ID = '414620dcabed6c687c360e54940dd1f4';

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function setup() {
  const cloneBodies: Record<string, unknown>[] = [];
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
      return json(202, { jobId: JOB_ID, status: 'queued', estimatedTime: 60 });
    }
    return json(404, { message: 'not found' });
  });
  render(
    <AppContext.Provider
      value={{
        api: new ApiClient({ fetch }),
        jobs: new JobStore(),
        accounts: new AccountService({ fetch }),
      }}
    >
      {/* Admins skip the consent box (#119), which these tests are not about. */}
      <UploadPanel onStarted={() => undefined} admin />
    </AppContext.Provider>,
  );
  return { cloneBodies, user: userEvent.setup() };
}

async function submit(user: ReturnType<typeof userEvent.setup>) {
  await user.upload(
    screen.getByLabelText('Reference recording'),
    new File(['RIFF....WAVE'], 'voice.wav', { type: 'audio/wav' }),
  );
  await user.type(screen.getByLabelText('What should it say?'), 'Hello from the forge.');
  await user.click(screen.getByRole('button', { name: 'Start cloning' }));
}

describe('expressiveness and pacing sliders (#121)', () => {
  afterEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it('labels both sliders, explains them and starts them at the API defaults', () => {
    setup();
    const expressiveness = screen.getByRole('slider', { name: 'Expressiveness' });
    const pacing = screen.getByRole('slider', { name: 'Pacing' });

    expect(expressiveness).toMatchObject({ min: '0.25', max: '2', step: '0.05', value: '0.5' });
    expect(pacing).toMatchObject({ min: '0', max: '1', step: '0.05', value: '0.5' });
    const help = (slider: HTMLElement) =>
      document.getElementById(slider.getAttribute('aria-describedby') ?? '')?.textContent;
    expect(help(expressiveness)).toMatch(/emotional/);
    expect(help(pacing)).toMatch(/slower/);
    expect(EXPRESSIVENESS.default).toBe(0.5);
    expect(PACING.default).toBe(0.5);
  });

  it('sends the defaults with a clone the user did not tune', async () => {
    const { user, cloneBodies } = setup();
    await submit(user);

    await vi.waitFor(() => expect(cloneBodies).toHaveLength(1));
    expect(cloneBodies[0]).toMatchObject({ language: 'en', expressiveness: 0.5, pacing: 0.5 });
  });

  it('sends the values the user picked, including a pacing of 0', async () => {
    const { user, cloneBodies } = setup();
    fireEvent.change(screen.getByRole('slider', { name: 'Expressiveness' }), {
      target: { value: '1.25' },
    });
    fireEvent.change(screen.getByRole('slider', { name: 'Pacing' }), { target: { value: '0' } });
    expect(screen.getByText('1.25')).toBeTruthy();
    expect(screen.getByText('0.00')).toBeTruthy();

    await submit(user);

    await vi.waitFor(() => expect(cloneBodies).toHaveLength(1));
    expect(cloneBodies[0]).toMatchObject({ expressiveness: 1.25, pacing: 0 });
  });

  it('offers the Chatterbox languages and not Japanese', () => {
    setup();
    const options = Array.from(
      screen.getByRole('combobox', { name: 'Language' }).querySelectorAll('option'),
      (option) => option.value,
    );
    expect(options).toHaveLength(22);
    expect(options[0]).toBe('en');
    expect(options).toContain('zh');
    expect(options).not.toContain('ja');
    expect(new Set(LANGUAGES.map((option) => option.code)).size).toBe(22);
  });

  it('notes the watermark', () => {
    setup();
    expect(screen.getByText(/inaudible watermark/)).toBeTruthy();
  });
});
