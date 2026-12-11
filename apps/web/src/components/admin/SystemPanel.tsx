import { useCallback } from 'react';
import { fetchSystem, type SystemSnapshot } from '../../api/admin';
import { formatCount } from '../../lib/format';
import { useServices } from '../../state/AppContext';
import { ErrorLine, useLoad } from './shared';

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="panel admin-stat">
      <span className="small muted">{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

export function SystemPanel() {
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
