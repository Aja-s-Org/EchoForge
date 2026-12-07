import { useCallback, useEffect, useState, useSyncExternalStore, type FormEvent } from 'react';
import { ApiError, isLoginRenewalError } from '../api/errors';
import {
  disableUser,
  enableUser,
  fetchClone,
  fetchRecentClones,
  fetchSystem,
  fetchUsage,
  fetchUser,
  grantCredits,
  searchUsers,
  type AdminClone,
  type AdminUsage,
  type AdminUser,
  type AdminUserDetail,
  type SystemSnapshot,
} from '../api/admin';
import { formatClock, formatCount, formatMinutes, shortId } from '../lib/format';
import { useServices } from '../state/AppContext';
import { accountHref, ADMIN_HREF, adminCloneHref, navigate } from '../state/useRoute';

type Tab = 'users' | 'usage' | 'system' | 'clones';

const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'users', label: 'Users' },
  { id: 'usage', label: 'Usage' },
  { id: 'system', label: 'System' },
  { id: 'clones', label: 'Clones' },
];

export function adminError(error: unknown): string {
  if (isLoginRenewalError(error)) return error.message;
  if (!(error instanceof ApiError)) {
    return 'Could not reach EchoForge. Check your connection and try again.';
  }
  if (error.status === 401) return 'Your login has ended. Log in again to use the admin tools.';
  if (error.status === 403) return 'Only admins can use these tools.';
  if (error.status === 501) return 'This is not available on this deployment.';
  if (error.status >= 500) return 'EchoForge hit a problem. Try again in a moment.';
  return error.message;
}

function formatDate(iso: string | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString([], {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function ErrorLine({ error }: { error?: string }) {
  if (!error) return null;
  return (
    <p className="form-status is-error" role="alert">
      <span>{error}</span>
    </p>
  );
}

/** Runs `load` on mount and on `reload()`, keeping its result, error and state. */
function useLoad<T>(load: () => Promise<T>) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(undefined);
    load()
      .then((value) => {
        if (!cancelled) setData(value);
      })
      .catch((caught: unknown) => {
        if (!cancelled) setError(adminError(caught));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [load, nonce]);
  return { data, setData, error, loading, reload: () => setNonce((n) => n + 1) };
}

function CloneRow({ clone }: { clone: AdminClone }) {
  const meta = [
    formatDate(clone.createdAt),
    clone.backend === 'gpu' ? 'GPU' : 'CPU',
    clone.scope === 'account' ? 'Signed in' : clone.scope === 'anonymous' ? 'Anonymous' : 'API key',
    clone.kind === 'enhance'
      ? `Enhance (${clone.enhancement?.mode ?? 'denoise'}) · ${formatClock(clone.enhancement?.durationSeconds ?? 0)}${
          clone.enhancement?.fileName ? ` · ${clone.enhancement.fileName}` : ''
        }`
      : `${formatCount(clone.textLength)} characters`,
    clone.chargedSeconds !== undefined ? `${formatMinutes(clone.chargedSeconds)} charged` : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <li className="job-row">
      <div className="job-main">
        <a className="job-title mono" href={adminCloneHref(clone.jobId)}>
          {shortId(clone.jobId)}
        </a>
        <span className="job-meta">{meta}</span>
      </div>
      <div className="job-state">
        <span className="state-label">{clone.status}</span>
        {clone.error && <span className="small muted">{clone.error}</span>}
      </div>
    </li>
  );
}

function CloneList({ clones, label }: { clones: AdminClone[]; label: string }) {
  if (clones.length === 0) return <p className="small muted">No clones yet.</p>;
  return (
    <ul className="panel job-list" aria-label={label}>
      {clones.map((clone) => (
        <CloneRow key={clone.jobId} clone={clone} />
      ))}
    </ul>
  );
}

function GrantForm({ sub, onGranted }: { sub: string; onGranted: () => void }) {
  const { accounts } = useServices();
  const [minutes, setMinutes] = useState('15');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [info, setInfo] = useState<string>();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const value = Number(minutes);
    if (!Number.isInteger(value) || value < 1 || value > 1440) {
      setError('Enter a whole number of minutes from 1 to 1440.');
      return;
    }
    setBusy(true);
    setError(undefined);
    setInfo(undefined);
    try {
      await grantCredits(accounts, sub, value, note.trim() || undefined);
      setInfo(`Granted ${formatMinutes(value * 60)} for today.`);
      setNote('');
      onGranted();
    } catch (caught) {
      setError(adminError(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="stack-16" onSubmit={(event) => void submit(event)} aria-label="Grant minutes">
      <div className="row-12 wrap">
        <div className="field">
          <label htmlFor="grant-minutes">Extra minutes for today</label>
          <input
            id="grant-minutes"
            className="text-input"
            type="number"
            min="1"
            max="1440"
            step="1"
            required
            value={minutes}
            onChange={(e) => setMinutes(e.target.value)}
          />
        </div>
        <div className="field admin-grow">
          <label htmlFor="grant-note">Note (optional)</label>
          <input
            id="grant-note"
            className="text-input"
            type="text"
            maxLength={200}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </div>
      </div>
      <ErrorLine error={error} />
      {info && (
        <p className="form-status is-info" role="status">
          {info}
        </p>
      )}
      <div>
        <button type="submit" className="btn btn-outline" disabled={busy} aria-busy={busy}>
          Grant minutes
        </button>
      </div>
    </form>
  );
}

function UserDetailView({ sub, selfSub }: { sub: string; selfSub: string }) {
  const { accounts } = useServices();
  const load = useCallback(() => fetchUser(accounts, sub), [accounts, sub]);
  const { data, error, loading, reload } = useLoad<AdminUserDetail>(load);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const [info, setInfo] = useState<string>();

  if (loading && !data) return <p className="small muted" role="status">Loading the account…</p>;
  if (!data) return <ErrorLine error={error} />;
  const { user, credits, recentClones } = data;

  const toggle = async () => {
    setBusy(true);
    setActionError(undefined);
    setInfo(undefined);
    try {
      if (user.enabled) {
        const result = await disableUser(accounts, sub);
        setInfo(
          `Disabled. ${result.cancelledClones} queued ${
            result.cancelledClones === 1 ? 'clone was' : 'clones were'
          } cancelled.`
        );
      } else {
        await enableUser(accounts, sub);
        setInfo('Enabled. The user can log in again.');
      }
      setConfirming(false);
      reload();
    } catch (caught) {
      setActionError(adminError(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel settings-section" aria-labelledby="admin-user-title">
      <div className="stack-4">
        <h2 id="admin-user-title" className="settings-title">
          {user.email ?? user.sub}
          {user.admin && <span className="admin-badge">Admin</span>}
        </h2>
        <dl className="admin-facts">
          <dt>Status</dt>
          <dd>
            {user.enabled ? 'Enabled' : 'Disabled'} · {user.status}
          </dd>
          <dt>Signed up</dt>
          <dd>{formatDate(user.createdAt)}</dd>
          {user.name && (
            <>
              <dt>Name</dt>
              <dd>{user.name}</dd>
            </>
          )}
          <dt>User ID</dt>
          <dd className="mono">{user.sub}</dd>
          {credits && (
            <>
              <dt>Today ({credits.day})</dt>
              <dd data-testid="admin-credits">
                {credits.unlimited
                  ? `${formatMinutes(credits.usedSeconds)} used, unlimited`
                  : `${formatMinutes(credits.usedSeconds)} used, ${formatMinutes(
                      credits.remainingSeconds ?? 0
                    )} left of ${formatMinutes(
                      (credits.allowanceSeconds ?? 0) + credits.grantedSeconds
                    )}${credits.grantedSeconds > 0 ? ` (${formatMinutes(credits.grantedSeconds)} granted)` : ''}`}
              </dd>
            </>
          )}
        </dl>
      </div>

      {credits && credits.grants.length > 0 && (
        <div className="stack-4">
          <h3 className="small">Grants today</h3>
          <ul className="admin-grants small">
            {credits.grants.map((grant) => (
              <li key={`${grant.at}-${grant.seconds}`}>
                {formatMinutes(grant.seconds)} at {formatDate(grant.at)}
                {grant.note ? `: ${grant.note}` : ''}
              </li>
            ))}
          </ul>
        </div>
      )}

      {credits && !credits.unlimited && <GrantForm sub={sub} onGranted={reload} />}

      <div className="stack-4">
        {sub === selfSub ? (
          <p className="small muted">This is your account; you can’t disable it here.</p>
        ) : confirming ? (
          <div className="history-confirm" role="group" aria-label="Confirm">
            <span className="small">
              {user.enabled
                ? 'Disable this account and cancel its queued clones?'
                : 'Enable this account?'}
            </span>
            <button
              type="button"
              className={user.enabled ? 'btn btn-danger' : 'btn btn-outline'}
              disabled={busy}
              aria-busy={busy}
              onClick={() => void toggle()}
            >
              {user.enabled ? 'Yes, disable' : 'Yes, enable'}
            </button>
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setConfirming(false)}>
              Cancel
            </button>
          </div>
        ) : (
          <div>
            <button type="button" className="btn btn-outline" onClick={() => setConfirming(true)}>
              {user.enabled ? 'Disable account' : 'Enable account'}
            </button>
          </div>
        )}
        <ErrorLine error={actionError} />
        {info && (
          <p className="form-status is-info" role="status">
            {info}
          </p>
        )}
      </div>

      <div className="stack-4">
        <h3 className="small">Recent clones</h3>
        <CloneList clones={recentClones} label="The user’s recent clones" />
      </div>
    </section>
  );
}

function UsersPanel({ selfSub }: { selfSub: string }) {
  const { accounts } = useServices();
  const [email, setEmail] = useState('');
  const [results, setResults] = useState<AdminUser[]>();
  const [selected, setSelected] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const search = async (event: FormEvent) => {
    event.preventDefault();
    if (!email.trim()) return;
    setBusy(true);
    setError(undefined);
    try {
      const users = await searchUsers(accounts, email.trim());
      setResults(users);
      setSelected(users.length === 1 ? users[0]?.sub : undefined);
    } catch (caught) {
      setError(adminError(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack-16">
      <form className="row-12 wrap admin-search" role="search" onSubmit={(event) => void search(event)}>
        <div className="field admin-grow">
          <label htmlFor="admin-email">Email, or how it starts</label>
          <input
            id="admin-email"
            className="text-input"
            type="search"
            autoComplete="off"
            maxLength={254}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>
        <button type="submit" className="btn btn-outline" disabled={busy} aria-busy={busy}>
          Search
        </button>
      </form>
      <ErrorLine error={error} />
      {results && results.length === 0 && <p className="small muted">No accounts match.</p>}
      {results && results.length > 0 && (
        <ul className="panel job-list" aria-label="Matching accounts">
          {results.map((user) => (
            <li key={user.sub} className="job-row">
              <div className="job-main">
                <span className="job-title">{user.email ?? user.sub}</span>
                <span className="job-meta">
                  {user.enabled ? 'Enabled' : 'Disabled'} · {user.status} · signed up{' '}
                  {formatDate(user.createdAt)}
                </span>
              </div>
              <div className="job-aside history-aside">
                <button
                  type="button"
                  className="btn btn-ghost"
                  aria-pressed={selected === user.sub}
                  onClick={() => setSelected(user.sub)}
                >
                  Open
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {selected && <UserDetailView key={selected} sub={selected} selfSub={selfSub} />}
    </div>
  );
}

/** Minutes per day as stacked bars (signed in, anonymous) with a table view. */
function UsageChart({ usage }: { usage: AdminUsage }) {
  const max = Math.max(1, ...usage.days.map((day) => day.accountSeconds + day.anonymousSeconds));
  return (
    <figure className="admin-chart">
      <figcaption className="admin-legend small">
        <span>
          <i className="admin-swatch is-account" aria-hidden="true" /> Signed in
        </span>
        <span>
          <i className="admin-swatch is-anonymous" aria-hidden="true" /> Anonymous
        </span>
      </figcaption>
      <div className="admin-bars" aria-hidden="true">
        {usage.days.map((day) => {
          const total = day.accountSeconds + day.anonymousSeconds;
          const tip = `${day.day}: ${formatMinutes(day.accountSeconds)} signed in, ${formatMinutes(
            day.anonymousSeconds
          )} anonymous`;
          return (
            <div key={day.day} className="admin-bar" title={tip}>
              <div className="admin-bar-stack" style={{ height: `${(total / max) * 100}%` }}>
                {day.anonymousSeconds > 0 && (
                  <span className="is-anonymous" style={{ flexGrow: day.anonymousSeconds }} />
                )}
                {day.accountSeconds > 0 && (
                  <span className="is-account" style={{ flexGrow: day.accountSeconds }} />
                )}
              </div>
            </div>
          );
        })}
      </div>
    </figure>
  );
}

function UsagePanel() {
  const { accounts } = useServices();
  const load = useCallback(() => fetchUsage(accounts, 30), [accounts]);
  const { data, error, loading, reload } = useLoad<AdminUsage>(load);
  if (loading && !data) return <p className="small muted" role="status">Loading usage…</p>;
  if (!data) return <ErrorLine error={error} />;
  return (
    <div className="stack-16">
      <div className="row-between">
        <p className="small muted">
          Audio produced in the last 30 days: {formatMinutes(data.totals.accountSeconds)} signed in,{' '}
          {formatMinutes(data.totals.anonymousSeconds)} anonymous (UTC days), of which{' '}
          {formatMinutes(data.totals.enhanceSeconds ?? 0)} for enhancements. Usage is the minutes
          charged when jobs finished: open reservations, granted minutes and refunded jobs don’t
          count.
        </p>
        <button type="button" className="btn btn-ghost" onClick={reload}>
          Refresh
        </button>
      </div>
      <UsageChart usage={data} />
      <details>
        <summary className="small">Minutes per day as a table</summary>
        <table className="admin-table small">
          <thead>
            <tr>
              <th scope="col">Day</th>
              <th scope="col">Signed in</th>
              <th scope="col">Anonymous</th>
              <th scope="col">Of which enhance</th>
            </tr>
          </thead>
          <tbody>
            {[...data.days].reverse().map((day) => (
              <tr key={day.day}>
                <td>{day.day}</td>
                <td>{formatMinutes(day.accountSeconds)}</td>
                <td>{formatMinutes(day.anonymousSeconds)}</td>
                <td>{formatMinutes(day.enhanceSeconds ?? 0)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
      <h2 className="settings-title">Top users</h2>
      {data.topUsers.length === 0 ? (
        <p className="small muted">No signed-in usage yet.</p>
      ) : (
        <table className="admin-table small" aria-label="Top users">
          <thead>
            <tr>
              <th scope="col">User</th>
              <th scope="col">Audio</th>
            </tr>
          </thead>
          <tbody>
            {data.topUsers.map((user) => (
              <tr key={user.sub}>
                <td>{user.email ?? <span className="mono">{user.sub}</span>}</td>
                <td>{formatMinutes(user.seconds)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="panel admin-stat">
      <span className="small muted">{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

function SystemPanel() {
  const { accounts } = useServices();
  const load = useCallback(() => fetchSystem(accounts), [accounts]);
  const { data, error, loading, reload } = useLoad<SystemSnapshot>(load);
  if (loading && !data) return <p className="small muted" role="status">Loading system metrics…</p>;
  if (!data) return <ErrorLine error={error} />;
  const { queue, metrics, alerts } = data;
  const triggered = alerts.filter((alert) => alert.triggered);
  return (
    <div className="stack-16">
      <div className="row-between">
        <p className="small muted">Counts cover the jobs the store still holds.</p>
        <button type="button" className="btn btn-ghost" onClick={reload}>
          Refresh
        </button>
      </div>
      <div className="admin-stats">
        <Stat label="Queued" value={formatCount(queue.queuedJobs)} />
        <Stat label="Running" value={formatCount(queue.runningJobs)} />
        <Stat label="Failed" value={formatCount(queue.failedJobs)} />
        <Stat label="Completed" value={formatCount(queue.completedJobs)} />
        <Stat label="Success rate" value={`${Math.round(metrics.successRate)}%`} />
        <Stat label="GPU fallbacks" value={formatCount(metrics.gpuFallbackJobs)} />
        <Stat
          label="Average processing"
          value={`${Math.round(metrics.averageProcessingTimeMs / 1000)} s`}
        />
        <Stat label="Storage (estimate)" value={`${formatCount(metrics.estimatedStorageUsageMB)} MB`} />
      </div>
      <h2 className="settings-title">Alerts</h2>
      {triggered.length === 0 ? (
        <p className="small muted">No alerts.</p>
      ) : (
        <ul className="admin-grants small">
          {triggered.map((alert) => (
            <li key={alert.condition}>
              <strong>{alert.severity === 'critical' ? 'Critical' : 'Warning'}:</strong>{' '}
              {alert.condition} (now {Math.round(alert.currentValue)})
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ClonesPanel() {
  const { accounts } = useServices();
  const load = useCallback(() => fetchRecentClones(accounts, 50), [accounts]);
  const { data, error, loading, reload } = useLoad<AdminClone[]>(load);
  if (loading && !data) return <p className="small muted" role="status">Loading clones…</p>;
  if (!data) return <ErrorLine error={error} />;
  return (
    <div className="stack-16">
      <div className="row-between">
        <p className="small muted">The 50 newest clones from everyone.</p>
        <button type="button" className="btn btn-ghost" onClick={reload}>
          Refresh
        </button>
      </div>
      <CloneList clones={data} label="Recent clones" />
    </div>
  );
}

function CloneDetailView({ jobId }: { jobId: string }) {
  const { accounts } = useServices();
  const load = useCallback(() => fetchClone(accounts, jobId), [accounts, jobId]);
  const { data, error, loading } = useLoad<AdminClone>(load);
  return (
    <section className="stack-16" aria-labelledby="admin-clone-title">
      <a className="back-link" href={ADMIN_HREF}>
        ← Admin
      </a>
      <h1 id="admin-clone-title" className="section-title">
        Clone <span className="mono">{shortId(jobId)}</span>
      </h1>
      {loading && !data && <p className="small muted" role="status">Loading…</p>}
      <ErrorLine error={error} />
      {data && (
        <dl className="panel settings-section admin-facts">
          <dt>Job ID</dt>
          <dd className="mono">{data.jobId}</dd>
          <dt>Status</dt>
          <dd>{data.status}</dd>
          <dt>Backend</dt>
          <dd>{data.backend === 'gpu' ? 'GPU' : 'CPU'}</dd>
          <dt>Started by</dt>
          <dd>
            {data.scope === 'account'
              ? `Signed-in user ${data.ownerSub ?? ''}`
              : data.scope === 'anonymous'
                ? 'Anonymous web session'
                : 'API key'}
          </dd>
          <dt>Created</dt>
          <dd>{formatDate(data.createdAt)}</dd>
          <dt>Started</dt>
          <dd>{formatDate(data.startedAt)}</dd>
          <dt>Finished</dt>
          <dd>{formatDate(data.completedAt)}</dd>
          {data.kind === 'enhance' ? (
            <>
              <dt>Enhancement</dt>
              <dd>
                {data.enhancement?.mode ?? 'denoise'}, {formatClock(data.enhancement?.durationSeconds ?? 0)}{' '}
                recording{data.enhancement?.fileName ? ` (${data.enhancement.fileName})` : ''}, charged{' '}
                {data.enhancement?.creditRate ?? 0.25} s of audio per second
              </dd>
            </>
          ) : (
            <>
              <dt>Text</dt>
              <dd>
                {formatCount(data.textLength)} characters
                {data.parts ? ` in ${data.parts} parts` : ''}
              </dd>
            </>
          )}
          {data.reservedSeconds !== undefined && (
            <>
              <dt>Minutes</dt>
              <dd>
                {formatMinutes(data.reservedSeconds)} reserved
                {data.chargedSeconds !== undefined
                  ? `, ${formatMinutes(data.chargedSeconds)} charged`
                  : ''}
              </dd>
            </>
          )}
          {data.error && (
            <>
              <dt>Error</dt>
              <dd>{data.error}</dd>
            </>
          )}
          <dt>Voice consent</dt>
          <dd>
            {data.voiceConsent ? (
              <>
                {data.voiceConsent.version}, {formatDate(data.voiceConsent.acceptedAt)}
                {data.voiceConsent.ownerSub
                  ? ` by user ${data.voiceConsent.ownerSub}`
                  : ' by an anonymous session'}
                {data.voiceConsent.webSessionId && (
                  <span className="small muted mono">
                    {' '}
                    · session {shortId(data.voiceConsent.webSessionId)}
                  </span>
                )}
                {data.voiceConsent.ipHash && (
                  <span className="small muted mono">
                    {' '}
                    · IP hash {data.voiceConsent.ipHash.slice(0, 16)}…
                  </span>
                )}
              </>
            ) : data.voiceConsentExempt === 'admin' ? (
              'Not required (admin clone)'
            ) : data.voiceConsentExempt === 'api-key' ? (
              'Not required (API key client)'
            ) : (
              'None recorded (before consent was required)'
            )}
          </dd>
        </dl>
      )}
    </section>
  );
}

/**
 * Admin tools (#117): users, usage, system metrics and recent clones. Shown
 * only to members of the admin group; the API checks the role on every
 * call, so this page is a convenience, not the protection.
 */
export function AdminPage({ jobId }: { jobId?: string }) {
  const { accounts } = useServices();
  const session = useSyncExternalStore(accounts.subscribe, accounts.getSnapshot);
  const [tab, setTab] = useState<Tab>('users');

  useEffect(() => {
    if (session) return;
    if (!accounts.peekNotice()) accounts.setNotice('Log in to use the admin tools.');
    navigate(accountHref('log-in'));
  }, [accounts, session]);

  if (!session) return null;
  if (!session.user.admin) {
    return (
      <section className="panel empty-state" aria-labelledby="admin-title">
        <h1 id="admin-title" className="empty-title">
          Admins only
        </h1>
        <p className="small muted">
          Your account is not an admin. If it just became one, log out and in again.
        </p>
      </section>
    );
  }
  if (jobId) return <CloneDetailView jobId={jobId} />;

  return (
    <section aria-labelledby="admin-title" className="stack-16 admin-page">
      <h1 id="admin-title" className="section-title">
        Admin
      </h1>
      <div className="segmented" role="tablist" aria-label="Admin tools">
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            id={`admin-tab-${item.id}`}
            aria-selected={tab === item.id}
            aria-pressed={tab === item.id}
            aria-controls="admin-panel"
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>
      <div id="admin-panel" role="tabpanel" aria-labelledby={`admin-tab-${tab}`}>
        {tab === 'users' ? (
          <UsersPanel selfSub={session.user.sub} />
        ) : tab === 'usage' ? (
          <UsagePanel />
        ) : tab === 'system' ? (
          <SystemPanel />
        ) : (
          <ClonesPanel />
        )}
      </div>
    </section>
  );
}
