import { useState } from 'react';
import type { JobStatusResponse } from '../api/types';
import { enhanceModeSummary } from '../lib/enhanceModes';
import { formatClock, formatCount, formatTime, shortId } from '../lib/format';
import { describeJob, downloadableStatus, stageLabel, stageOf, type Stage } from '../lib/jobView';
import { LANGUAGES } from './UploadPanel';
import { useServices } from '../state/AppContext';
import { ENHANCE_HREF } from '../state/useRoute';
import { isEnhanceJob, type StoredJob } from '../state/jobStore';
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

/** The stepper, in the plain stages of #132. */
const STEPS: Stage[] = ['Queued', 'Starting', 'Generating', 'Saving', 'Ready'];

/** The stage stepper: queued → starting → generating → saving → ready. */
export function stepsFor(status: JobStatusResponse | undefined): Step[] {
  const stage = status ? stageOf(status.status) : 'Queued';
  const rank = STEPS.indexOf(stage);
  const failed = stage === 'Failed';
  const details = [
    formatTime(status?.createdAt),
    status?.startedAt ? formatTime(status.startedAt) : '',
    '',
    '',
    status?.completedAt ? formatTime(status.completedAt) : '—',
  ];
  // A failed job stops at the furthest stage it reached.
  const reached = failed ? (status?.completedAt ? 2 : status?.startedAt ? 1 : 0) : rank;
  const kind = status?.kind === 'enhance' ? 'enhance' : 'clone';
  return STEPS.map((step, index) => {
    const label = stageLabel(step, kind);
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
  const { api } = useServices();
  const [actionError, setActionError] = useState<string>();
  const [showScript, setShowScript] = useState(false);

  if (!job) {
    return (
      <div className="stack-24">
        <a href="#/" className="back-link"><ArrowLeftIcon size={16} /> All files in this tab</a>
        <div className="panel empty-state">
          <p className="empty-title">This job isn’t in this tab</p>
          <p className="small muted">
            Each tab only shows the jobs it started. Open the tab you started it from, or
            start a new one.
          </p>
        </div>
      </div>
    );
  }

  const status = tracked?.status;
  const view = describeJob(status, { estimatedTime: job.estimatedTime, missing: tracked?.missing, now });
  const steps = stepsFor(status);
  const language = LANGUAGES.find((option) => option.code === job.language)?.label ?? job.language;
  const longScript = job.script.length > 600;
  const enhance = isEnhanceJob(job);
  const sampleCleanup = status?.sampleCleanup ?? job.sampleCleanup;
  const duration = job.durationSeconds ?? status?.enhancement?.durationSeconds;
  const meta = enhance
    ? `Recording: ${job.voice} · ${enhanceModeSummary(job.mode ?? status?.enhancement?.mode)}${duration !== undefined ? ` · ${formatClock(duration)}` : ''} · started ${formatTime(job.createdAt)}`
    : `Voice: ${job.voice} · ${formatCount(job.script.length)} characters · ${language} · started ${formatTime(job.createdAt)}`;

  return (
    <div className="stack-32">
      {/* Back to the page the job was started from, whose list shows it too. */}
      <a href={enhance ? ENHANCE_HREF : '#/'} className="back-link">
        <ArrowLeftIcon size={16} /> {enhance ? 'Back to Enhance' : 'All files in this tab'}
      </a>

      <section className="panel detail-hero" aria-labelledby="job-title">
        <div className="detail-hero-top">
          <div className="row-12">
            <StatusIcon tone={view.tone} />
            <span className={`state-chip tone-${view.tone}`}>{view.label}</span>
            <span className="mono small subtle">job {shortId(job.jobId)}</span>
            <CopyButton value={job.jobId} label="Copy job ID" />
          </div>
        </div>
        <h1 id="job-title" className="detail-title">{enhance ? job.title : `“${job.title}”`}</h1>
        <p className="job-meta">{meta}</p>

        {view.tone === 'ready' && enhance ? (
          // Before/after (#162): the upload, listen-only, beside the result.
          <div className="before-after">
            {/* The status's link expires after a few minutes and polling has
                stopped, so the player signs a fresh one on play. */}
            {status?.originalPlaybackUrl && (
              <div className="stack-4">
                <p className="small muted">Before</p>
                <ResultActions
                  jobId={job.jobId}
                  playOnly
                  label="Original recording"
                  loadPlayback={() => api.originalPlayback(job.jobId)}
                  onError={setActionError}
                />
              </div>
            )}
            <div className="stack-4">
              <p className="small muted">After</p>
              <ResultActions
                jobId={job.jobId}
                downloadable={downloadableStatus(status)}
                onError={setActionError}
              />
            </div>
          </div>
        ) : view.tone === 'ready' ? (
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
              <span className={`state-label tone-${view.tone}`}>{view.label}</span>
              {view.hint && <span className="muted">{view.hint}</span>}
            </div>
            <ProgressBars bars={view.bars} tone={view.tone} />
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

      {enhance ? (
        <section className="detail-columns">
          <div className="panel stack-8 detail-card">
            <h2 className="card-title">Recording</h2>
            <p className="mono small">{job.voice}</p>
            <p className="small subtle">
              The recording was uploaded for this job only and is deleted from the server within
              about a day.
            </p>
          </div>
          <div className="panel stack-8 detail-card">
            <h2 className="card-title">Enhancement</h2>
            <p className="small">Remove background noise (DeepFilterNet3)</p>
            <p className="small subtle">
              The result is a {((status?.enhancement?.sampleRate ?? 48000) / 1000).toFixed(0)} kHz
              WAV file the same length as the recording.
            </p>
          </div>
        </section>
      ) : (
      <section className="detail-columns">
        <div className="panel stack-8 detail-card">
          <h2 className="card-title">Reference voice</h2>
          <p className="mono small">{job.voice}</p>
          <p className="small subtle">
            The recording was uploaded for this clone only and is deleted from the server within
            about a day.
          </p>
          {sampleCleanup && (
            <p className="small subtle">
              A cleaned copy was used for this clone; the original upload was kept unchanged.
            </p>
          )}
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
      )}
    </div>
  );
}
