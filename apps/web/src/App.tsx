import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { AccountPages } from './components/AccountPages';
import { Header } from './components/Header';
import { HistoryPage } from './components/HistoryPage';
import { JobDetail } from './components/JobDetail';
import { JobList } from './components/JobList';
import { UploadPanel, type Draft } from './components/UploadPanel';
import { useServices } from './state/AppContext';
import type { StoredJob } from './state/jobStore';
import { useJobStatuses } from './state/useJobStatuses';
import { useRoute } from './state/useRoute';

/** Re-renders every few seconds so "time left" counts down between polls. */
function useNow(intervalMs = 15_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

export function App() {
  const { api, jobs } = useServices();
  const list = useSyncExternalStore(jobs.subscribe, jobs.getSnapshot);
  const ids = useMemo(() => list.map((job) => job.jobId), [list]);
  const { statuses } = useJobStatuses(api, ids);
  const route = useRoute();
  const now = useNow();
  const [draft, setDraft] = useState<Draft>();

  const retry = useCallback((job: StoredJob) => {
    setDraft({ script: job.script, language: job.language, nonce: Date.now() });
    if (window.location.hash && window.location.hash !== '#/') window.location.hash = '#/';
  }, []);

  const forget = useCallback((job: StoredJob) => jobs.remove(job.jobId), [jobs]);

  return (
    <div className="app">
      <a className="skip-link" href="#main">Skip to content</a>
      <Header fileCount={list.length} />
      <main id="main" className="page">
        {route.name === 'account' ? (
          <AccountPages page={route.page} />
        ) : route.name === 'history' ? (
          <HistoryPage />
        ) : route.name === 'job' ? (
          <JobDetail
            job={list.find((job) => job.jobId === route.jobId)}
            tracked={statuses[route.jobId]}
            now={now}
            onRetry={retry}
          />
        ) : (
          <>
            <UploadPanel
              draft={draft}
              onStarted={() =>
                document.getElementById('files-title')?.scrollIntoView?.({ behavior: 'smooth' })
              }
            />
            <JobList jobs={list} statuses={statuses} now={now} onRetry={retry} onForget={forget} />
          </>
        )}
      </main>
    </div>
  );
}
