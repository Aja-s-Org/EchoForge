import { useState } from 'react';
import type { JobStatusResponse } from '../api/types';
import { formatCount, formatTime, shortId } from '../lib/format';
import { describeJob, downloadableStatus, type JobView } from '../lib/jobView';
import { LANGUAGES } from './UploadPanel';
import type { StoredJob } from '../state/jobStore';
import type { TrackedStatus } from '../state/useJobStatuses';
import { CopyButton } from './CopyButton';
import { ArrowLeftIcon, CheckIcon } from './icons';
import { ProgressBars } from './ProgressBars';
import { ResultActions } from './ResultActions';
import { StatusIcon } from './StatusIcon';

type StepState = 'done' | 'current' | 'next' | 'failed';

interface Step {
  label: string;
  state: StepState;
  detail: string;
}

const RANK: Record<string, number> = {
  queued: 0,
  dispatched: 0,
  running: 1,
  transcribing: 1,
  generating: 2,
  uploading: 3,
  completed: 4,
  failed: -1,
};

/** The stage stepper: queued → worker started → generating → (joining) → ready. */
export function stepsFor(status: JobStatusResponse | undefined, view: JobView): Step[] {
  const rank = status ? (RANK[status.status] ?? 0) : 0;
  const failed = status?.status === 'failed';
  const labels = ['Queued', 'Worker started', view.isSplit ? 'Generating parts' : 'Generating', view.isSplit ? 'Joining parts' : 'Saving', 'Ready'];
  const details = [
    formatTime(status?.createdAt),
    status?.startedAt
      ? `${formatTime(status.startedAt)}${view.partCount ? ` · ${view.partCount} in parallel` : ''}`
      : '',
    '',
    '',
    status?.completedAt ? formatTime(status.completedAt) : '—',
  ];
  // A failed job stops at the furthest stage it reached.
  const reached = failed ? (status?.completedAt ? 2 : status?.startedAt ? 1 : 0) : rank;
  return labels.map((label, index) => {
    let state: StepState;
    if (failed) state = index < reached ? 'done' : index === reached ? 'failed' : 'next';
    else if (index < rank || rank === 4) state = 'done';
    else if (index === rank) state = 'current';
    else state = 'next';
    const detail =
      details[index] ||
      (state === 'current' ? 'in progress' : state === 'next' ? 'next' : state === 'failed' ? 'stopped here' : '');
    return { label, state, detail };
  });
}

export function JobDetail({
  job,
  tracked,
  now,
  onRetry,
}: {
  job: StoredJob | undefined;
  tracked: TrackedStatus | undefined;
  now: number;
  onRetry: (job: StoredJob) => void;
}) {
  const [actionError, setActionError] = useState<string>();
  const [showScript, setShowScript] = useState(false);

  if (!job) {
    return (
      <div className="stack-24">
        <a href="#/" className="back-link"><ArrowLeftIcon size={16} /> All files in this tab</a>
        <div className="panel empty-state">
          <p className="empty-title">This job isn’t in this tab</p>
          <p className="small muted">
            Each tab only shows the clones it started. Open the tab you started it from, or
            start a new clone.
          </p>
        </div>
      </div>
    );
  }

  const status = tracked?.status;
  const view = describeJob(status, { estimatedTime: job.estimatedTime, missing: tracked?.missing, now });
  const steps = stepsFor(status, view);
  const language = LANGUAGES.find((option) => option.code === job.language)?.label ?? job.language;
  const parts = status?.parts && status.parts.length > 1 ? status.parts : [];
  const longScript = job.script.length > 600;

  return (
    <div className="stack-32">
      <a href="#/" className="back-link"><ArrowLeftIcon size={16} /> All files in this tab</a>

      <section className="panel detail-hero" aria-labelledby="job-title">
        <div className="detail-hero-top">
          <div className="row-12">
            <StatusIcon tone={view.tone} />
            <span className={`state-chip tone-${view.tone}`}>{view.label}</span>
            <span className="mono small subtle">job {shortId(job.jobId)}</span>
            <CopyButton value={job.jobId} label="Copy job ID" />
          </div>
        </div>
        <h1 id="job-title" className="detail-title">“{job.title}”</h1>
        <p className="job-meta">
          Voice: {job.voice} · {formatCount(job.script.length)} characters · {language} · started{' '}
          {formatTime(job.createdAt)}
        </p>

        {view.tone === 'ready' ? (
          <ResultActions
            jobId={job.jobId}
            downloadable={downloadableStatus(status)}
            onError={setActionError}
          />
        ) : view.tone === 'failed' || view.tone === 'unknown' ? (
          <div className="detail-failure">
            <p className={`state-label tone-${view.tone}`}>{view.reason}</p>
            {view.tone === 'failed' && (
              <button type="button" className="btn btn-outline" onClick={() => onRetry(job)}>
                Try again
              </button>
            )}
          </div>
        ) : (
          <div className="stack-8">
            <div className="row-between small">
              <span className={`state-label tone-${view.tone}`}>
                {view.isSplit ? `${view.partsDone} / ${view.partCount} parts` : view.label}
              </span>
              {view.hint && <span className="muted">{view.hint}</span>}
            </div>
            <ProgressBars bars={view.isSplit ? [{ fraction: (view.partsDone ?? 0) / (view.partCount ?? 1), label: 'Parts done' }] : view.bars} tone={view.tone} />
            <p className="small subtle">The download appears here when it’s ready. You can leave this page; the list keeps tracking it.</p>
          </div>
        )}
        {actionError && <p className="small text-red" role="alert">{actionError}</p>}
      </section>

      <ol className="stepper" aria-label="Progress">
        {steps.map((step) => (
          <li key={step.label} className={`step is-${step.state}`} aria-current={step.state === 'current' ? 'step' : undefined}>
            <span className="step-dot">{step.state === 'done' && <CheckIcon size={14} />}</span>
            <span className="step-label">{step.label}</span>
            <span className="step-detail small">{step.detail}</span>
          </li>
        ))}
      </ol>

      {parts.length > 0 && (
        <section className="stack-16" aria-labelledby="parts-title">
          <div className="stack-4">
            <h2 id="parts-title" className="section-title">Parts</h2>
            <p className="small subtle">
              The script was cut at sentence ends into {parts.length} parts that run at the same
              time, then joined with a short crossfade.
            </p>
          </div>
          <div className="parts-grid">
            {parts.map((part, index) => {
              const bar = view.bars[index];
              const done = bar?.fraction === 1;
              return (
                <div key={part.part} className="panel part-card">
                  <div className="row-between small">
                    <span className="part-name">Part {part.part + 1}</span>
                    <span className={done ? 'text-teal' : 'muted mono'}>
                      {done ? 'Done' : part.total ? `${part.current ?? 0} of ${part.total} chunks` : part.stage}
                    </span>
                  </div>
                  {bar && <ProgressBars bars={[bar]} tone={done ? 'ready' : 'working'} />}
                </div>
              );
            })}
          </div>
        </section>
      )}

      <section className="detail-columns">
        <div className="panel stack-8 detail-card">
          <h2 className="card-title">Reference voice</h2>
          <p className="mono small">{job.voice}</p>
          <p className="small subtle">
            The recording was uploaded for this clone only and is deleted from the server within
            about a day.
          </p>
        </div>
        <div className="panel stack-8 detail-card">
          <h2 className="card-title">Script</h2>
          <p className={`script-text${longScript && !showScript ? ' is-clamped' : ''}`}>{job.script}</p>
          {longScript && (
            <button type="button" className="link-button" onClick={() => setShowScript(!showScript)}>
              {showScript ? 'Show less' : 'Show full script'}
            </button>
          )}
        </div>
      </section>
    </div>
  );
}
