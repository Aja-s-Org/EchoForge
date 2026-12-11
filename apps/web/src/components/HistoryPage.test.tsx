import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ACCOUNT_KEY, AccountService } from '../api/accounts';
import { ApiClient } from '../api/client';
import type { HistoryEntry } from '../api/history';
import { App } from '../App';
import { AppContext } from '../state/AppContext';
import { JobStore } from '../state/jobStore';
import { RETURN_TO_KEY } from '../state/useRoute';

function json(status: number, body?: unknown) {
  return body === undefined
    ? new Response(null, { status })
    : new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
}

const SESSION = {
  idToken: 'h.p.s',
  refreshToken: 'refresh-1',
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  user: { sub: 'sub-1', username: 'sub-1', email: 'ada@example.com', name: 'Ada' },
};

function entry(overrides: Partial<HistoryEntry>): HistoryEntry {
  return {
    jobId: 'a'.repeat(32),
    createdAt: '2026-12-05T10:00:00.000Z',
    status: 'completed',
    textLength: 42,
    firstLine: 'Hello from the archive',
    backend: 'cpu',
    audioExpired: false,
    ...overrides,
  };
}

type Call = { url: string; method: string; auth: string | null };

function setup(
  routes: (url: string, method: string) => Response | undefined,
  stored: unknown = SESSION,
  hash = '#/history'
) {
  if (stored) window.localStorage.setItem(ACCOUNT_KEY, JSON.stringify(stored));
  window.location.hash = hash;
  const calls: Call[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    calls.push({ url, method, auth: new Headers(init.headers).get('Authorization') });
    return routes(url, method) ?? json(404, { message: 'not found' });
  });
  const services = {
    api: new ApiClient({ fetch }),
    jobs: new JobStore(),
    accounts: new AccountService({ fetch }),
  };
  render(
    <AppContext.Provider value={services}>
      <App />
    </AppContext.Provider>
  );
  return { calls, services, user: userEvent.setup() };
}

describe('history page: a clone linked from an email (#120)', () => {
  const linked = '0123456789abcdef0123456789abcdef';
  const page = () =>
    json(200, {
      entries: [
        entry({ jobId: 'a'.repeat(32), firstLine: 'Other one' }),
        entry({ jobId: linked, firstLine: 'Linked one' }),
      ],
    });

  it('highlights the clone and scrolls it into view', async () => {
    // jsdom has no scrollIntoView; give rows one for this test only.
    const scrolled = vi.fn();
    const proto = window.HTMLElement.prototype as { scrollIntoView?: unknown };
    proto.scrollIntoView = scrolled;
    try {
      setup(
        (url) => (url.startsWith('/api/voice/history?') ? page() : undefined),
        SESSION,
        `#/history/${linked}`
      );

      const list = await screen.findByRole('list', { name: 'Clone history' });
      const rows = within(list).getAllByRole('listitem');
      expect(rows[0]?.getAttribute('aria-current')).toBeNull();
      expect(rows[1]?.getAttribute('aria-current')).toBe('true');
      expect(rows[1]?.className).toContain('is-focused');
      expect(within(rows[1] as HTMLElement).getByText('“Linked one”')).toBeTruthy();
      expect(scrolled).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(/isn’t in your history/)).toBeNull();
    } finally {
      delete proto.scrollIntoView;
    }
  });

  it('says so when the clone is not in the history', async () => {
    setup(
      (url) => (url.startsWith('/api/voice/history?') ? json(200, { entries: [entry({})] }) : undefined),
      SESSION,
      `#/history/${'f'.repeat(32)}`
    );
    expect(await screen.findByText(/That clone isn’t in your history/)).toBeTruthy();
  });

  it('sends a logged-out visitor to log in and remembers the clone', async () => {
    setup(() => undefined, null, `#/history/${linked}`);

    await waitFor(() => expect(window.location.hash).toBe('#/log-in'));
    expect(await screen.findByText('Log in to see the clone from your email.')).toBeTruthy();
    expect(window.sessionStorage.getItem(RETURN_TO_KEY)).toBe(`#/history/${linked}`);
  });
});

describe('history page (#118)', () => {
  it('sends logged-out visitors to log in', async () => {
    setup(() => undefined, null);

    await waitFor(() => expect(window.location.hash).toBe('#/log-in'));
    expect(await screen.findByText('Log in to see your clone history.')).toBeTruthy();
  });

  it('links to the history from the header when logged in', async () => {
    const { user } = setup(() => json(200, { entries: [] }));
    await user.click(screen.getByRole('button', { name: 'Ada' }));
    const link = screen.getByRole('menuitem', { name: 'History' });
    expect(link.getAttribute('href')).toBe('#/history');
    // Let the history load finish inside the test, so its state updates are
    // wrapped in act().
    expect(await screen.findByText('No clones yet')).toBeTruthy();
  });

  it('lists clones newest first with status, text, backend and audio state', async () => {
    const { calls } = setup((url) =>
      url.startsWith('/api/voice/history?')
        ? json(200, {
            entries: [
              entry({
                jobId: 'a'.repeat(32),
                firstLine: 'Ready one',
                backend: 'gpu',
                textLength: 1234,
                downloadUrl: 'https://signed.example/a.wav',
                voiceConsent: { version: 'consent-v1', acceptedAt: '2026-12-05T10:00:00.000Z' },
              }),
              entry({ jobId: 'b'.repeat(32), firstLine: 'Old one', audioExpired: true }),
              entry({
                jobId: 'c'.repeat(32),
                firstLine: 'Broken one',
                status: 'failed',
                error: 'Something went wrong generating your audio. Please try again.',
              }),
              entry({ jobId: 'd'.repeat(32), firstLine: 'Busy one', status: 'generating' }),
            ],
          })
        : undefined
    );

    const list = await screen.findByRole('list', { name: 'Clone history' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows.map((row) => within(row).getByText(/one”$/).textContent)).toEqual([
      '“Ready one”',
      '“Old one”',
      '“Broken one”',
      '“Busy one”',
    ]);

    const row = (index: number) => within(rows[index] as HTMLElement);
    expect(row(0).getByText(/1,234 characters · GPU/)).toBeTruthy();
    // The voice consent the user gave for that clone (#119).
    expect(row(0).getByText(/Consent consent-v1 given/)).toBeTruthy();
    expect(row(1).queryByText(/Consent/)).toBeNull();
    expect(row(0).getByRole('link', { name: /Download/ }).getAttribute('href')).toBe(
      'https://signed.example/a.wav'
    );
    expect(row(1).getByText('Audio expired')).toBeTruthy();
    expect(row(1).queryByRole('link', { name: /Download/ })).toBeNull();
    expect(row(2).getByText('Failed')).toBeTruthy();
    expect(row(2).getByText('Something went wrong generating your audio. Please try again.')).toBeTruthy();
    expect(row(3).getByText('In progress')).toBeTruthy();
    // A running clone cannot be deleted yet.
    expect(row(3).queryByRole('button', { name: /Delete/ })).toBeNull();
    // No charge recorded until credits (#115) exist.
    expect(screen.queryByText(/charged/)).toBeNull();

    expect(calls[0]).toMatchObject({
      url: '/api/voice/history?limit=20',
      method: 'GET',
      auth: 'Bearer h.p.s',
    });
  });

  it('labels an enhancement by its mode (#204)', async () => {
    const modes = ['denoise', 'strong_denoise', 'remove_music', 'restore'] as const;
    setup((url) =>
      url.startsWith('/api/voice/history?')
        ? json(200, {
            entries: modes.map((mode, index) =>
              entry({
                jobId: String(index).repeat(32),
                kind: 'enhance',
                enhancement: { mode, durationSeconds: 62, fileName: `${mode}.wav` },
                textLength: 0,
                firstLine: '',
                backend: mode === 'denoise' ? 'cpu' : 'gpu',
              })
            ),
          })
        : undefined
    );

    const list = await screen.findByRole('list', { name: 'Clone history' });
    const rows = within(list).getAllByRole('listitem');
    const row = (index: number) => within(rows[index] as HTMLElement);
    expect(row(0).getByText(/Enhance · noise removed · 1:02 · CPU/)).toBeTruthy();
    expect(row(1).getByText(/Enhance · heavy noise removed · 1:02 · GPU/)).toBeTruthy();
    expect(row(2).getByText(/Enhance · music removed · 1:02 · GPU/)).toBeTruthy();
    expect(row(3).getByText(/Enhance · speech restored · 1:02 · GPU/)).toBeTruthy();
  });

  it('lists enhancement jobs by file name, worded for a recording (#162)', async () => {
    const { user } = setup((url) =>
      url.startsWith('/api/voice/history?')
        ? json(200, {
            entries: [
              entry({
                jobId: 'a'.repeat(32),
                kind: 'enhance',
                enhancement: { mode: 'denoise', durationSeconds: 62, fileName: 'interview.wav' },
                textLength: 0,
                firstLine: '',
                downloadUrl: 'https://signed.example/a.wav',
              }),
              entry({
                jobId: 'b'.repeat(32),
                kind: 'enhance',
                enhancement: { mode: 'denoise', durationSeconds: 400 },
                textLength: 0,
                firstLine: '',
                status: 'failed',
                error:
                  'This recording is longer than your browser reported. Re-save it (for example as WAV or a constant-bit-rate MP3) and try again.',
              }),
            ],
          })
        : undefined
    );

    const list = await screen.findByRole('list', { name: 'Clone history' });
    const rows = within(list).getAllByRole('listitem');
    const row = (index: number) => within(rows[index] as HTMLElement);
    expect(row(0).getByText('Enhanced: interview.wav')).toBeTruthy();
    expect(row(0).getByText(/Enhance · noise removed · 1:02 · CPU/)).toBeTruthy();
    expect(row(0).queryByText(/characters/)).toBeNull();
    // Older jobs kept no file name.
    expect(row(1).getByText('Enhanced recording')).toBeTruthy();
    expect(row(1).getByText(/longer than your browser reported/)).toBeTruthy();

    await user.click(row(0).getByRole('button', { name: 'Delete “Enhanced: interview.wav”' }));
    expect(row(0).getByText('Delete this enhancement?')).toBeTruthy();
  });

  it('pages with the cursor', async () => {
    const { user, calls } = setup((url) => {
      if (url === '/api/voice/history?limit=20') {
        return json(200, { entries: [entry({ firstLine: 'Newest' })], nextCursor: 'next-1' });
      }
      if (url === '/api/voice/history?limit=20&cursor=next-1') {
        return json(200, { entries: [entry({ jobId: 'e'.repeat(32), firstLine: 'Older' })] });
      }
      return undefined;
    });

    await screen.findByText('“Newest”');
    await user.click(screen.getByRole('button', { name: 'Show older clones' }));

    expect(await screen.findByText('“Older”')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Show older clones' })).toBeNull();
    expect(calls.map((call) => call.url)).toContain('/api/voice/history?limit=20&cursor=next-1');
  });

  it('deletes an entry only after confirmation', async () => {
    const { user, calls } = setup((url, method) => {
      if (url.startsWith('/api/voice/history?')) {
        return json(200, { entries: [entry({ firstLine: 'Delete me' })] });
      }
      if (method === 'DELETE' && url === `/api/voice/history/${'a'.repeat(32)}`) {
        return json(204);
      }
      return undefined;
    });

    await user.click(await screen.findByRole('button', { name: 'Delete “Delete me”' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(calls.some((call) => call.method === 'DELETE')).toBe(false);

    await user.click(screen.getByRole('button', { name: 'Delete “Delete me”' }));
    await user.click(screen.getByRole('button', { name: 'Yes, delete' }));

    await waitFor(() => expect(screen.queryByText('“Delete me”')).toBeNull());
    expect(calls.filter((call) => call.method === 'DELETE')).toEqual([
      {
        url: `/api/voice/history/${'a'.repeat(32)}`,
        method: 'DELETE',
        auth: 'Bearer h.p.s',
      },
    ]);
    expect(screen.getByText('No clones yet')).toBeTruthy();
  });

  it('keeps the entry and explains when the delete fails', async () => {
    const { user } = setup((url, method) => {
      if (url.startsWith('/api/voice/history?')) {
        return json(200, { entries: [entry({ firstLine: 'Stuck' })] });
      }
      if (method === 'DELETE') return json(503, { message: 'nope' });
      return undefined;
    });

    await user.click(await screen.findByRole('button', { name: 'Delete “Stuck”' }));
    await user.click(screen.getByRole('button', { name: 'Yes, delete' }));

    expect((await screen.findByRole('alert')).textContent).toMatch(/hit a problem/);
    expect(screen.getByText('“Stuck”')).toBeTruthy();
  });

  it('shows an empty state with a way to start cloning', async () => {
    setup((url) => (url.startsWith('/api/voice/history?') ? json(200, { entries: [] }) : undefined));

    expect(await screen.findByText('No clones yet')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Start a clone' }).getAttribute('href')).toBe('#/');
  });

  it('refreshes the login once and retries when the ID token is refused', async () => {
    const { calls } = setup((url) => {
      if (url === '/api/auth/refresh') {
        return json(200, { ...SESSION, idToken: 'n.e.w', refreshToken: undefined });
      }
      if (url.startsWith('/api/voice/history?')) {
        return calls.at(-1)?.auth === 'Bearer n.e.w'
          ? json(200, { entries: [entry({ firstLine: 'After refresh' })] })
          : json(401, { message: 'Log in to continue' });
      }
      return undefined;
    });

    expect(await screen.findByText('“After refresh”')).toBeTruthy();
    expect(calls.map((call) => call.url)).toEqual([
      '/api/voice/history?limit=20',
      '/api/auth/refresh',
      '/api/voice/history?limit=20',
    ]);
  });

  it('logs out and says so when the refused login cannot be refreshed', async () => {
    const { services } = setup((url) => {
      if (url === '/api/auth/refresh') return json(401, { message: 'Refresh token revoked' });
      if (url.startsWith('/api/voice/history?')) return json(401, { message: 'Log in to continue' });
      return undefined;
    });

    await waitFor(() => expect(window.location.hash).toBe('#/log-in'));
    expect(await screen.findByText('Your login has ended, please log in again.')).toBeTruthy();
    expect(services.accounts.getSnapshot()).toBeUndefined();
    expect(window.localStorage.getItem(ACCOUNT_KEY)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Ada' })).toBeNull();
  });

  it('stays logged in with a retryable error when the refresh cannot reach the server', async () => {
    const { services } = setup((url) => {
      if (url === '/api/auth/refresh') return json(503, { message: 'down' });
      if (url.startsWith('/api/voice/history?')) return json(401, { message: 'Log in to continue' });
      return undefined;
    });

    expect((await screen.findByRole('alert')).textContent).toBe(
      "Couldn't reach the server, try again."
    );
    expect(services.accounts.getSnapshot()).toBeDefined();
  });
});
