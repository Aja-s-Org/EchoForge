import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ACCOUNT_KEY, AccountService } from '../api/accounts';
import { ApiClient } from '../api/client';
import { App } from '../App';
import { AppContext } from '../state/AppContext';
import { JobStore } from '../state/jobStore';

function json(status: number, body?: unknown) {
  return body === undefined
    ? new Response(null, { status })
    : new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
}

const ADMIN_SUB = '11111111-1111-4111-8111-111111111111';
const USER_SUB = '22222222-2222-4222-8222-222222222222';
const JOB_ID = 'a'.repeat(32);

const SESSION = {
  idToken: 'h.p.s',
  refreshToken: 'refresh-1',
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  user: { sub: ADMIN_SUB, username: ADMIN_SUB, email: 'boss@example.com', admin: true },
};

const USER = {
  sub: USER_SUB,
  email: 'ada@example.com',
  status: 'CONFIRMED',
  enabled: true,
  createdAt: '2026-11-01T09:00:00.000Z',
};

const CLONE = {
  jobId: JOB_ID,
  status: 'completed',
  backend: 'gpu',
  scope: 'account',
  ownerSub: USER_SUB,
  createdAt: '2026-12-05T10:00:00.000Z',
  textLength: 1234,
  reservedSeconds: 120,
  chargedSeconds: 90,
};

const CREDITS = {
  day: '2026-12-06',
  unlimited: false,
  usedSeconds: 300,
  allowanceSeconds: 1800,
  grantedSeconds: 0,
  remainingSeconds: 1500,
  resetsAt: '2026-12-07T00:00:00.000Z',
  grants: [],
};

type Call = { url: string; method: string; auth: string | null; body?: string };

function setup(
  routes: (url: string, method: string) => Response | undefined,
  { stored = SESSION as unknown, hash = '#/admin' } = {}
) {
  if (stored) window.localStorage.setItem(ACCOUNT_KEY, JSON.stringify(stored));
  window.location.hash = hash;
  const calls: Call[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    calls.push({
      url,
      method,
      auth: new Headers(init.headers).get('Authorization'),
      ...(typeof init.body === 'string' ? { body: init.body } : {}),
    });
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
  return { calls, user: userEvent.setup() };
}

const adminCalls = (calls: Call[]) => calls.filter((call) => call.url.includes('/voice/admin/'));

describe('admin page (#117)', () => {
  it('sends logged-out visitors to log in', async () => {
    setup(() => undefined, { stored: null });
    await waitFor(() => expect(window.location.hash).toBe('#/log-in'));
    expect(await screen.findByText('Log in to use the admin tools.')).toBeTruthy();
  });

  it('tells a normal account the page is for admins and calls no admin API', async () => {
    const { calls, user } = setup(() => undefined, {
      stored: { ...SESSION, user: { ...SESSION.user, admin: false } },
    });
    expect(await screen.findByRole('heading', { name: 'Admins only' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'boss@example.com' }));
    expect(screen.getByRole('menuitem', { name: 'History' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Admin' })).toBeNull();
    expect(adminCalls(calls)).toEqual([]);
  });

  it('links to the admin tools from the header for admins', async () => {
    const { user } = setup(() => undefined, { hash: '#/settings' });
    await user.click(await screen.findByRole('button', { name: 'boss@example.com' }));
    const link = screen.getByRole('menuitem', { name: 'Admin' });
    expect(link.getAttribute('href')).toBe('#/admin');
  });

  it('finds a user by email and shows status, sign-up, minutes and recent clones', async () => {
    const { calls, user } = setup((url) => {
      if (url.startsWith('/api/voice/admin/users?')) return json(200, { users: [USER] });
      if (url === `/api/voice/admin/users/${USER_SUB}`) {
        return json(200, {
          user: { ...USER, admin: false },
          credits: CREDITS,
          recentClones: [CLONE],
        });
      }
      return undefined;
    });

    await user.type(await screen.findByLabelText('Email, or how it starts'), 'Ada@');
    await user.click(screen.getByRole('button', { name: 'Search' }));

    expect(await screen.findByRole('heading', { name: 'ada@example.com' })).toBeTruthy();
    const search = calls.find((call) => call.url.startsWith('/api/voice/admin/users?'));
    expect(search?.url).toBe('/api/voice/admin/users?email=Ada%40');
    expect(search?.auth).toBe('Bearer h.p.s');
    expect(screen.getByTestId('admin-credits').textContent).toBe(
      '5 min used, 25 min left of 30 min'
    );
    const clones = screen.getByRole('list', { name: 'The user’s recent clones' });
    const link = within(clones).getByRole('link');
    expect(link.getAttribute('href')).toBe(`#/admin/clones/${JOB_ID}`);
    expect(within(clones).getByText(/GPU · Signed in · 1,234 characters/)).toBeTruthy();
  });

  it('grants minutes with a note and disables a user after confirming', async () => {
    let enabled = true;
    const { calls, user } = setup((url, method) => {
      if (url.startsWith('/api/voice/admin/users?')) return json(200, { users: [USER] });
      if (url === `/api/voice/admin/users/${USER_SUB}`) {
        return json(200, {
          user: { ...USER, enabled, admin: false },
          credits: CREDITS,
          recentClones: [],
        });
      }
      if (url.endsWith('/credits') && method === 'POST') return json(200, CREDITS);
      if (url.endsWith('/disable') && method === 'POST') {
        enabled = false;
        return json(200, { user: { ...USER, enabled: false }, cancelledClones: 2 });
      }
      return undefined;
    });

    await user.type(await screen.findByLabelText('Email, or how it starts'), 'ada');
    await user.click(screen.getByRole('button', { name: 'Search' }));
    await screen.findByRole('heading', { name: 'ada@example.com' });

    const minutes = screen.getByLabelText('Extra minutes for today');
    await user.clear(minutes);
    await user.type(minutes, '10');
    await user.type(screen.getByLabelText('Note (optional)'), 'Conference demo');
    await user.click(screen.getByRole('button', { name: 'Grant minutes' }));
    expect(await screen.findByText('Granted 10 min for today.')).toBeTruthy();
    const grant = calls.find((call) => call.url.endsWith('/credits'));
    expect(grant?.url).toBe(`/api/voice/admin/users/${USER_SUB}/credits`);
    expect(JSON.parse(grant?.body ?? '{}')).toEqual({ minutes: 10, note: 'Conference demo' });

    await user.click(screen.getByRole('button', { name: 'Disable account' }));
    expect(calls.some((call) => call.url.endsWith('/disable'))).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Yes, disable' }));
    expect(
      await screen.findByText('Disabled. 2 queued clones were cancelled.')
    ).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Enable account' })).toBeTruthy();
  });

  it('does not offer to disable your own account', async () => {
    const { user } = setup((url) => {
      if (url.startsWith('/api/voice/admin/users?')) {
        return json(200, { users: [{ ...USER, sub: ADMIN_SUB, email: 'boss@example.com' }] });
      }
      if (url === `/api/voice/admin/users/${ADMIN_SUB}`) {
        return json(200, {
          user: { ...USER, sub: ADMIN_SUB, email: 'boss@example.com', admin: true },
          credits: { ...CREDITS, unlimited: true, allowanceSeconds: undefined, remainingSeconds: undefined },
          recentClones: [],
        });
      }
      return undefined;
    });
    await user.type(await screen.findByLabelText('Email, or how it starts'), 'boss');
    await user.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByText(/This is your account/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Disable account' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Grant minutes' })).toBeNull();
    expect(screen.getByTestId('admin-credits').textContent).toBe('5 min used, unlimited');
  });

  it('shows usage per day as a chart and a table, with top users', async () => {
    const { user } = setup((url) =>
      url === '/api/voice/admin/usage?days=30'
        ? json(200, {
            days: [
              { day: '2026-12-05', accountSeconds: 600, anonymousSeconds: 120 },
              { day: '2026-12-06', accountSeconds: 60, anonymousSeconds: 0 },
            ],
            totals: { accountSeconds: 660, anonymousSeconds: 120 },
            topUsers: [{ sub: USER_SUB, email: 'ada@example.com', seconds: 660 }],
          })
        : undefined
    );
    await user.click(await screen.findByRole('tab', { name: 'Usage' }));
    expect(await screen.findByText(/11 min signed in/)).toBeTruthy();
    expect(screen.getByTitle('2026-12-05: 10 min signed in, 2 min anonymous')).toBeTruthy();
    const legend = document.querySelector('figcaption') as HTMLElement;
    expect(legend.textContent).toContain('Signed in');
    expect(legend.textContent).toContain('Anonymous');
    expect(screen.getByRole('columnheader', { name: 'Anonymous' })).toBeTruthy();
    const top = screen.getByRole('table', { name: 'Top users' });
    expect(within(top).getByText('ada@example.com')).toBeTruthy();
  });

  it('loads the system dashboard from the existing metrics endpoints on demand', async () => {
    const envelope = (metrics: unknown) =>
      json(200, { status: 'success', metrics, timestamp: '2026-12-06T00:00:00.000Z' });
    const { calls, user } = setup((url) => {
      if (url === '/api/voice/admin/queue-stats') {
        return envelope({ totalJobs: 9, queuedJobs: 3, runningJobs: 1, completedJobs: 4, failedJobs: 1 });
      }
      if (url === '/api/voice/admin/metrics') {
        return envelope({
          current: {
            totalJobs: 9,
            activeJobs: 4,
            completedJobs: 4,
            failedJobs: 1,
            gpuFallbackJobs: 0,
            averageProcessingTimeMs: 42_000,
            p95ProcessingTimeMs: 90_000,
            successRate: 80,
            estimatedStorageUsageMB: 12,
          },
        });
      }
      if (url === '/api/voice/admin/alerts') {
        return envelope({
          alerts: [
            { condition: 'Queue depth', currentValue: 3, threshold: 2, severity: 'warning', triggered: true },
          ],
        });
      }
      return undefined;
    });
    await screen.findByRole('tab', { name: 'Users' });
    expect(calls.some((call) => call.url.endsWith('/metrics'))).toBe(false);

    await user.click(screen.getByRole('tab', { name: 'System' }));
    expect(await screen.findByText('Success rate')).toBeTruthy();
    expect(screen.getByText('80%')).toBeTruthy();
    expect(screen.getByText('42 s')).toBeTruthy();
    expect(screen.getByText(/Queue depth/)).toBeTruthy();
  });

  it('lists recent clones from everyone and opens one', async () => {
    const { user } = setup((url) => {
      if (url === '/api/voice/admin/clones?limit=50') return json(200, { clones: [CLONE] });
      if (url === `/api/voice/admin/clones/${JOB_ID}`) return json(200, CLONE);
      return undefined;
    });
    await user.click(await screen.findByRole('tab', { name: 'Clones' }));
    const list = await screen.findByRole('list', { name: 'Recent clones' });
    await user.click(within(list).getByRole('link'));

    await waitFor(() => expect(window.location.hash).toBe(`#/admin/clones/${JOB_ID}`));
    expect(await screen.findByText(`Signed-in user ${USER_SUB}`)).toBeTruthy();
    expect(screen.getByText('1,234 characters')).toBeTruthy();
    expect(screen.getByText('2 min reserved, 1.5 min charged')).toBeTruthy();
    // A signed-in clone with no record and no exemption predates #119.
    expect(screen.getByText('None recorded (before consent was required)')).toBeTruthy();
  });

  it('shows an enhancement job’s kind, settings and file in the list and its details (#162)', async () => {
    const enhancement = {
      ...CLONE,
      kind: 'enhance',
      textLength: 0,
      enhancement: { mode: 'denoise', durationSeconds: 62, creditRate: 0.25, fileName: 'interview.wav' },
    };
    const { user } = setup((url) => {
      if (url === '/api/voice/admin/clones?limit=50') return json(200, { clones: [enhancement] });
      if (url === `/api/voice/admin/clones/${JOB_ID}`) return json(200, enhancement);
      return undefined;
    });
    await user.click(await screen.findByRole('tab', { name: 'Clones' }));
    const list = await screen.findByRole('list', { name: 'Recent clones' });
    expect(within(list).getByText(/Enhance \(denoise\) · 1:02 · interview\.wav/)).toBeTruthy();
    expect(within(list).queryByText(/characters/)).toBeNull();

    await user.click(within(list).getByRole('link'));
    expect(
      await screen.findByText(/denoise, 1:02 recording \(interview\.wav\), charged 0\.25 s of audio per second/)
    ).toBeTruthy();
  });

  it.each([
    ['admin', 'account', 'Not required (admin clone)'],
    ['api-key', 'service', 'Not required (API key client)'],
  ] as const)(
    'labels a clone exempt as %s from voice consent (#119)',
    async (voiceConsentExempt, scope, label) => {
      const exempt = { ...CLONE, scope, voiceConsentExempt };
      setup(
        (url) => (url === `/api/voice/admin/clones/${JOB_ID}` ? json(200, exempt) : undefined),
        { hash: `#/admin/clones/${JOB_ID}` }
      );

      expect(await screen.findByText(label)).toBeTruthy();
      expect(screen.queryByText(/before consent was required/)).toBeNull();
    }
  );

  it('shows the voice-consent record on a clone (#119)', async () => {
    const consented = {
      ...CLONE,
      voiceConsent: {
        version: 'consent-v1',
        acceptedAt: '2026-12-05T10:00:00.000Z',
        ownerSub: USER_SUB,
        webSessionId: 'b'.repeat(32),
        ipHash: 'c'.repeat(64),
      },
    };
    setup(
      (url) => (url === `/api/voice/admin/clones/${JOB_ID}` ? json(200, consented) : undefined),
      { hash: `#/admin/clones/${JOB_ID}` }
    );

    const consent = await screen.findByText(/consent-v1, /);
    expect(consent.textContent).toContain(`by user ${USER_SUB}`);
    expect(consent.textContent).toContain(`IP hash ${'c'.repeat(16)}…`);
  });

  it('explains a refused call', async () => {
    const { user } = setup((url) =>
      url.startsWith('/api/voice/admin/users?') ? json(403, { message: 'Forbidden' }) : undefined
    );
    await user.type(await screen.findByLabelText('Email, or how it starts'), 'ada');
    await user.click(screen.getByRole('button', { name: 'Search' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Only admins can use these tools.');
  });
});
