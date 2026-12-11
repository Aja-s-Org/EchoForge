import { useCallback } from 'react';
import { fetchClone, fetchRecentClones, type AdminClone } from '../../api/admin';
import { formatClock, formatCount, formatMinutes, shortId } from '../../lib/format';
import { useServices } from '../../state/AppContext';
import { ADMIN_HREF, adminCloneHref } from '../../state/useRoute';
import { ErrorLine, formatDate, useLoad } from './shared';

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

export function CloneList({ clones, label }: { clones: AdminClone[]; label: string }) {
  if (clones.length === 0) return <p className="small muted">No clones yet.</p>;
  return (
    <ul className="panel job-list" aria-label={label}>
      {clones.map((clone) => (
        <CloneRow key={clone.jobId} clone={clone} />
      ))}
    </ul>
  );
}

export function ClonesPanel() {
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

export function CloneDetailView({ jobId }: { jobId: string }) {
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
