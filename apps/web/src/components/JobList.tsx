import { useState } from 'react';
import { describeJob, downloadableStatus, type FilterGroup } from '../lib/jobView';
import type { StoredJob } from '../state/jobStore';
import type { StatusMap } from '../state/useJobStatuses';
import { InfoIcon } from './icons';
import { JobRow } from './JobRow';
import { LogoMark } from './Logo';

type Filter = 'all' | Exclude<FilterGroup, 'other'>;

export function JobList({
  jobs,
  statuses,
  now,
  onRetry,
  onForget,
}: {
  jobs: StoredJob[];
  statuses: StatusMap;
  now: number;
  onRetry: (job: StoredJob) => void;
  onForget: (job: StoredJob) => void;
}) {
  const [filter, setFilter] = useState<Filter>('all');
  const rows = jobs.map((job) => ({
    job,
    view: describeJob(statuses[job.jobId]?.status, {
      estimatedTime: job.estimatedTime,
      missing: statuses[job.jobId]?.missing,
      now,
    }),
  }));
  const counts = {
    all: rows.length,
    active: rows.filter((row) => row.view.group === 'active').length,
    ready: rows.filter((row) => row.view.group === 'ready').length,
  };
  const shown = filter === 'all' ? rows : rows.filter((row) => row.view.group === filter);
  const filters: Array<[Filter, string]> = [
    ['all', 'All'],
    ['active', 'In progress'],
    ['ready', 'Ready'],
  ];

  return (
    <section aria-labelledby="files-title" className="stack-16">
      <div className="row-between align-end">
        <div className="stack-4">
          <h2 id="files-title" className="section-title">Your files in this tab</h2>
          <p className="small subtle">
            Only clones and enhancements started from this browser tab are listed. Updates every few seconds.
          </p>
        </div>
        {rows.length > 0 && (
          <div role="group" aria-label="Filter" className="segmented">
            {filters.map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={filter === value}
                onClick={() => setFilter(value)}
              >
                {label} <span className="mono">{counts[value]}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {rows.length === 0 ? (
        <div className="panel empty-state">
          <div className="empty-mark"><LogoMark size={56} /></div>
          <p className="empty-title">Nothing here yet</p>
          <p className="small muted">
            Clones you start in this tab show up here with live progress. Other tabs and other
            people’s files never appear.
          </p>
        </div>
      ) : shown.length === 0 ? (
        <div className="panel empty-state">
          <p className="small muted">No files match this filter.</p>
        </div>
      ) : (
        <ul className="panel job-list">
          {shown.map(({ job, view }) => (
            <JobRow
              key={job.jobId}
              job={job}
              view={view}
              downloadable={downloadableStatus(statuses[job.jobId]?.status)}
              onRetry={onRetry}
              onForget={onForget}
            />
          ))}
        </ul>
      )}

      {rows.length > 0 && (
        <p className="footnote">
          <InfoIcon size={16} />
          This list lives in this tab only. Closing the tab clears it; download anything you want
          to keep first. Jobs already running still finish, and results are deleted from the
          server after about a day.
        </p>
      )}
    </section>
  );
}
