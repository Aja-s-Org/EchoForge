import { useCallback } from 'react';
import { fetchUsage, type AdminUsage } from '../../api/admin';
import { formatMinutes } from '../../lib/format';
import { useServices } from '../../state/AppContext';
import { ErrorLine, useLoad } from './shared';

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

export function UsagePanel() {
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
