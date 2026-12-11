import { useState } from 'react';
import { enhanceModeSummary } from '../lib/enhanceModes';
import { formatClock, formatCount } from '../lib/format';
import type { JobView } from '../lib/jobView';
import { isEnhanceJob, type StoredJob } from '../state/jobStore';
import { jobHref } from '../state/useRoute';
import { CopyButton } from './CopyButton';
import { ProgressBars } from './ProgressBars';
import { ResultActions } from './ResultActions';
import { StatusIcon } from './StatusIcon';

export function JobRow({
  job,
  view,
  downloadable = false,
  onRetry,
  onForget,
}: {
  job: StoredJob;
  view: JobView;
  /** False for an anonymous visitor's clone: listen only (#115). */
  downloadable?: boolean;
  onRetry: (job: StoredJob) => void;
  onForget: (job: StoredJob) => void;
}) {
  const [actionError, setActionError] = useState<string>();
  const enhance = isEnhanceJob(job);
  const meta = enhance
    ? `Enhance · ${enhanceModeSummary(job.mode)}${job.durationSeconds !== undefined ? ` · ${formatClock(job.durationSeconds)}` : ''}`
    : `Voice: ${job.voice} · ${formatCount(job.script.length)} characters`;

  return (
    <li className="job-row">
      <StatusIcon tone={view.tone} />
      <div className="job-main">
        <a className="job-title" href={jobHref(job.jobId)}>
          {enhance ? job.title : `“${job.title}”`}
        </a>
        <span className="job-meta">{meta}</span>
      </div>

      <div className="job-state">
        {view.tone === 'ready' ? (
          <ResultActions
            jobId={job.jobId}
            compact
            downloadable={downloadable}
            onError={setActionError}
          />
        ) : view.tone === 'failed' || view.tone === 'unknown' ? (
          <div className="stack-2">
            <span className={`state-label tone-${view.tone}`}>{view.label}</span>
            {view.reason && <span className="small muted">{view.reason}</span>}
          </div>
        ) : (
          <div className="stack-8">
            <div className="row-between small">
              <span className={`state-label tone-${view.tone}`}>{view.label}</span>
              {view.hint && <span className="muted">{view.hint}</span>}
            </div>
            <ProgressBars bars={view.bars} tone={view.tone} />
          </div>
        )}
        {actionError && <span className="small text-red" role="alert">{actionError}</span>}
      </div>

      <div className="job-aside">
        {view.tone === 'failed' ? (
          <button type="button" className="btn btn-outline" onClick={() => onRetry(job)}>
            Try again
          </button>
        ) : view.tone === 'unknown' && view.group === 'other' ? (
          <button type="button" className="btn btn-outline" onClick={() => onForget(job)}>
            Remove
          </button>
        ) : view.tone === 'ready' ? null : (
          <CopyButton value={job.jobId} label="Copy job ID" />
        )}
      </div>
    </li>
  );
}
