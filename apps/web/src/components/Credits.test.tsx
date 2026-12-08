import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_KEY, AccountService } from '../api/accounts';
import { ApiClient } from '../api/client';
import type { CreditSummary } from '../api/types';
import { App } from '../App';
import { AppContext } from '../state/AppContext';
import { JobStore } from '../state/jobStore';
import { JOBS_KEY, SESSION_KEY } from '../state/storage';
import { CreditBalance, estimateSeconds } from './CreditBalance';
import { ResultActions } from './ResultActions';

const JOB_ID = '414620dcabed6c687c360e54940dd1f4';
const NOW = Date.parse('2026-12-06T21:30:00.000Z');

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const ACCOUNT: CreditSummary = {
  scope: 'account',
  unlimited: false,
  allowanceSeconds: 900,
  usedSeconds: 330,
  remainingSeconds: 570,
  resetsAt: '2026-12-07T00:00:00.000Z',
};

const ANONYMOUS: CreditSummary = {
  scope: 'anonymous',
  unlimited: false,
  allowanceSeconds: 300,
  usedSeconds: 210,
  remainingSeconds: 90,
};

function balanceText() {
  return screen
    .getByTestId('credit-balance')
    .textContent?.replace(/\s+/g, ' ')
    .trim();
}

describe('credit balance (#115)', () => {
  it('estimates the audio a script makes the way the API reserves it', () => {
    expect(estimateSeconds('')).toBe(0);
    expect(estimateSeconds('Hello there, friend')).toBe(2);
    expect(estimateSeconds('x'.repeat(1000))).toBe(94);
    // CJK, kana and hangul count three times a Latin letter.
    expect(estimateSeconds('你'.repeat(1000))).toBe(282);
    expect(estimateSeconds('한'.repeat(1000))).toBe(282);
  });

  it('includes the sample-cleanup quote in the pre-submit estimate (#163)', () => {
    render(
      <CreditBalance
        credits={ANONYMOUS}
        signedIn={false}
        script="Hello there, friend"
        cleanupDurationSeconds={8}
        now={NOW}
      />
    );
    expect(screen.getByText(/This script makes about/).textContent).toContain(
      'plus 2 sec for sample cleanup'
    );
  });

  it('uses the API’s estimate, byte for byte', () => {
    // The API reserves with credit-estimate.ts; the web app has a copy so
    // its cost preview matches. This fails if they drift apart.
    const read = (path: string) =>
      readFileSync(resolve(__dirname, path), 'utf8').replace(/\r\n/g, '\n');
    expect(read('../lib/creditEstimate.ts')).toBe(
      read('../../../backend-api/src/credits/credit-estimate.ts')
    );
  });

  it('warns about a CJK script that needs more audio than is left', () => {
    // 400 characters ≈ 113 s, more than the 90 s left (Latin would be 38 s).
    render(
      <CreditBalance
        credits={ANONYMOUS}
        signedIn={false}
        script={'你'.repeat(400)}
        now={NOW}
      />
    );
    expect(screen.getByText(/This script makes about/).textContent).toMatch(
      /more than you have left/
    );
  });

  it('shows the minutes left today and when they reset for an account', () => {
    render(
      <CreditBalance credits={ACCOUNT} signedIn script="" now={NOW} />
    );

    expect(balanceText()).toMatch(
      /^9\.5 min of 15 min of audio left today, resets at 00:00 UTC/
    );
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('shows an anonymous visitor their 5 minutes with a sign-up link', () => {
    render(
      <CreditBalance
        credits={ANONYMOUS}
        signedIn={false}
        script=""
        now={NOW}
      />
    );

    expect(balanceText()).toMatch(/^1\.5 min of 5 min of free audio left/);
    expect(
      screen
        .getByRole('link', { name: 'Sign up for 15 free minutes a day' })
        .getAttribute('href')
    ).toBe('#/sign-up');
  });

  it('shows the plain allowance before the tab has a balance to read', () => {
    const { rerender } = render(
      <CreditBalance signedIn={false} script="" />
    );
    expect(balanceText()).toMatch(/5 free minutes of audio/);

    rerender(<CreditBalance signedIn script="" />);
    expect(balanceText()).toMatch(/15 free minutes of audio a day/);
  });

  it('warns when the script needs more audio than is left', () => {
    const { rerender } = render(
      <CreditBalance
        credits={ANONYMOUS}
        signedIn={false}
        script={'x'.repeat(500)}
        now={NOW}
      />
    );
    expect(screen.getByText(/This script makes about/).textContent).not.toMatch(
      /more than/
    );

    // 1000 characters ≈ 94 s, more than the 90 s left.
    rerender(
      <CreditBalance
        credits={ANONYMOUS}
        signedIn={false}
        script={'x'.repeat(1000)}
        now={NOW}
      />
    );
    expect(screen.getByText(/This script makes about/).textContent).toMatch(
      /more than you have left/
    );
  });

  it('shows nothing for an unlimited account', () => {
    const { container } = render(
      <CreditBalance
        credits={{ scope: 'account', unlimited: true }}
        signedIn
        script={'x'.repeat(100)}
      />
    );
    expect(container.textContent).toBe('');
  });
});

describe('listen-only player (#115)', () => {
  beforeEach(() => {
    window.sessionStorage.setItem(
      SESSION_KEY,
      JSON.stringify({
        token: 'h.p.s',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
    );
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function renderActions(downloadable: boolean) {
    const calls: string[] = [];
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith('/playback')) {
        return json(200, {
          playbackUrl: 'https://signed.example/play.wav',
          expiresAt: new Date().toISOString(),
        });
      }
      return json(200, {
        downloadUrl: 'https://signed.example/a.wav',
        expiresAt: '',
      });
    });
    const services = {
      api: new ApiClient({ fetch }),
      jobs: new JobStore(),
      accounts: new AccountService({ fetch }),
    };
    render(
      <AppContext.Provider value={services}>
        <ResultActions jobId={JOB_ID} downloadable={downloadable} />
      </AppContext.Provider>
    );
    return { calls, user: userEvent.setup() };
  }

  it('plays from the playback link and offers sign-up instead of a download', async () => {
    const { calls, user } = renderActions(false);

    expect(screen.queryByRole('button', { name: 'WAV' })).toBeNull();
    expect(
      screen
        .getByRole('link', { name: 'Sign up to download' })
        .getAttribute('href')
    ).toBe('#/sign-up');

    await user.click(screen.getByRole('button', { name: 'Play' }));

    await waitFor(() =>
      expect(calls).toEqual([`/api/voice/results/${JOB_ID}/playback`])
    );
    expect(document.querySelector('audio')?.getAttribute('src')).toBe(
      'https://signed.example/play.wav'
    );
  });

  it('keeps the download button for a downloadable clone', () => {
    renderActions(true);

    expect(screen.getByRole('button', { name: 'WAV' })).toBeTruthy();
    expect(
      screen.queryByRole('link', { name: 'Sign up to download' })
    ).toBeNull();
  });
});

describe('credits in the app (#115)', () => {
  function setup(options: {
    loggedIn: boolean;
    claimStatus?: number;
    /** `complete` for each claim in turn; missing means complete. */
    claimComplete?: boolean[];
  }) {
    window.sessionStorage.setItem(
      SESSION_KEY,
      JSON.stringify({
        token: 'h.p.s',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
    );
    window.sessionStorage.setItem(
      JOBS_KEY,
      JSON.stringify([
        {
          jobId: JOB_ID,
          title: 'Done one',
          voice: 'v.wav',
          script: 'Done one',
          language: 'en',
          createdAt: new Date().toISOString(),
        },
      ])
    );
    if (options.loggedIn) {
      window.localStorage.setItem(
        ACCOUNT_KEY,
        JSON.stringify({
          idToken: 'id.token.sig',
          refreshToken: 'refresh-1',
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          user: {
            sub: 'sub-1',
            username: 'sub-1',
            email: 'ada@example.com',
            name: 'Ada',
          },
        })
      );
    }
    let claimed = false;
    const calls: string[] = [];
    const fetch = vi.fn(
      async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const url = String(input);
        calls.push(`${init.method ?? 'GET'} ${url}`);
        if (url === '/api/voice/history/claim') {
          if (options.claimStatus === 409) {
            return json(409, {
              message: 'These clones already belong to another account',
            });
          }
          claimed = true;
          const complete = options.claimComplete?.shift() ?? true;
          return json(200, { claimedJobs: 1, transferredSeconds: 42, complete });
        }
        if (url === '/api/voice/credits')
          return json(200, claimed ? ACCOUNT : ANONYMOUS);
        if (url.startsWith('/api/voice/jobs/')) {
          return json(200, {
            jobId: JOB_ID,
            status: 'completed',
            createdAt: new Date().toISOString(),
            downloadable: claimed,
          });
        }
        return json(404, { message: 'not found' });
      }
    );
    const accounts = new AccountService({ fetch });
    const services = {
      api: new ApiClient({ fetch, accountToken: () => accounts.idToken() }),
      jobs: new JobStore(),
      accounts,
    };
    render(
      <AppContext.Provider value={services}>
        <App />
      </AppContext.Provider>
    );
    return { calls };
  }

  afterEach(() => {
    window.localStorage.clear();
  });

  it('lets an anonymous visitor listen but not download, and shows their balance', async () => {
    const { calls } = setup({ loggedIn: false });

    expect(
      await screen.findByRole('link', { name: 'Sign up to download' })
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'WAV' })).toBeNull();
    await waitFor(() =>
      expect(balanceText()).toMatch(/^1\.5 min of 5 min of free audio left/)
    );
    expect(calls).not.toContain('POST /api/voice/history/claim');
  });

  it('claims the tab’s clones on login, then offers downloads and the account balance', async () => {
    const { calls } = setup({ loggedIn: true });

    expect(await screen.findByRole('button', { name: 'WAV' })).toBeTruthy();
    expect(calls).toContain('POST /api/voice/history/claim');
    await waitFor(() =>
      expect(balanceText()).toMatch(/^9\.5 min of 15 min of audio left today/)
    );
  });

  it('claims again shortly when the API could not move every clone yet', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { calls } = setup({ loggedIn: true, claimComplete: [false, true] });
      const claims = () =>
        calls.filter((call) => call === 'POST /api/voice/history/claim').length;

      await waitFor(() => expect(claims()).toBe(1));
      await vi.advanceTimersByTimeAsync(3_000);
      await waitFor(() => expect(claims()).toBe(2));

      // Complete now (and this was a page load, not a login): no more claims.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(claims()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says so when another account already claimed the tab’s clones', async () => {
    setup({ loggedIn: true, claimStatus: 409 });

    expect((await screen.findByRole('alert')).textContent).toMatch(
      /already belong to another account/
    );
    expect(
      await screen.findByRole('link', { name: 'Sign up to download' })
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'WAV' })).toBeNull();
  });
});
