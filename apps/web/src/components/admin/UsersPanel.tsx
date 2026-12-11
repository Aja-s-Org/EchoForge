import { useCallback, useState, type FormEvent } from 'react';
import {
  disableUser,
  enableUser,
  fetchUser,
  grantCredits,
  searchUsers,
  type AdminUser,
  type AdminUserDetail,
} from '../../api/admin';
import { formatMinutes } from '../../lib/format';
import { useServices } from '../../state/AppContext';
import { CloneList } from './ClonesPanel';
import { adminError, ErrorLine, formatDate, useLoad } from './shared';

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

export function UsersPanel({ selfSub }: { selfSub: string }) {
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
