import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AccountPages } from './components/AccountPages';
import { Header } from './components/Header';
import { HistoryPage } from './components/HistoryPage';
import { JobDetail } from './components/JobDetail';
import { JobList } from './components/JobList';
import { UploadPanel, type Draft } from './components/UploadPanel';
import { useServices } from './state/AppContext';
import type { StoredJob } from './state/jobStore';
import { useCredits } from './state/useCredits';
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
  const { api, jobs, accounts } = useServices();
  const list = useSyncExternalStore(jobs.subscribe, jobs.getSnapshot);
  const ids = useMemo(() => list.map((job) => job.jobId), [list]);
  const { statuses, refreshAll } = useJobStatuses(api, ids);
  const { credits, refresh: refreshCredits } = useCredits(api);
  const account = useSyncExternalStore(accounts.subscribe, accounts.getSnapshot);
  const accountSub = account?.user.sub;
  const route = useRoute();
  const now = useNow();
  const [draft, setDraft] = useState<Draft>();

  // Logging in (here or in another tab) claims this tab's anonymous clones
  // for the account, which unlocks their downloads and moves the minutes they
  // used to today's allowance (#115). Then re-read statuses and the balance.
  // Logging out locks the downloads again. Opening the page logged out changes
  // nothing, so it skips the extra round of status reads.
  const previousSub = useRef(accountSub);
  useEffect(() => {
    const changed = previousSub.current !== accountSub;
    previousSub.current = accountSub;
    if (!accountSub) {
      if (changed) {
        void refreshAll();
        void refreshCredits();
      }
      return;
    }
    let current = true;
    void api
      .claimSession()
      .catch(() => undefined)
      .finally(() => {
        if (!current) return;
        void refreshAll();
        void refreshCredits();
      });
    return () => {
      current = false;
    };
  }, [accountSub, api, refreshAll, refreshCredits]);

  // A finished clone settles its minutes to the real length of the audio.
  const finished = list.filter((job) => {
    const status = statuses[job.jobId]?.status?.status;
    return status === 'completed' || status === 'failed';
  }).length;
  useEffect(() => {
    void refreshCredits();
  }, [finished, list.length, refreshCredits]);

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
              credits={credits}
              signedIn={Boolean(accountSub)}
              onCreditsChanged={() => void refreshCredits()}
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
