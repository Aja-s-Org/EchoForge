import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ApiError } from './api/errors';
import { AccountPages } from './components/AccountPages';
import { AdminPage } from './components/AdminPage';
import { Header } from './components/Header';
import { HistoryPage } from './components/HistoryPage';
import { JobDetail } from './components/JobDetail';
import { JobList } from './components/JobList';
import { SettingsPage } from './components/SettingsPage';
import { UploadPanel, type Draft } from './components/UploadPanel';
import { EnhancePanel } from './components/EnhancePanel';
import { useServices } from './state/AppContext';
import { isEnhanceJob, type StoredJob } from './state/jobStore';
import { useCredits } from './state/useCredits';
import { useJobStatuses } from './state/useJobStatuses';
import { ENHANCE_HREF, useRoute } from './state/useRoute';

/** Delays before claiming this tab's clones again after a partial claim (#115). */
const CLAIM_RETRY_DELAYS_MS = [3_000, 10_000, 30_000];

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
  const [claimError, setClaimError] = useState<string>();

  // Logging in (here or in another tab) claims this tab's anonymous clones
  // for the account, which unlocks their downloads and moves the minutes they
  // used to today's allowance (#115). Then re-read statuses and the balance.
  // Logging out locks the downloads again. Opening the page logged out changes
  // nothing, so it skips the extra round of status reads.
  const previousSub = useRef(accountSub);
  useEffect(() => {
    const changed = previousSub.current !== accountSub;
    previousSub.current = accountSub;
    if (changed) setClaimError(undefined);
    if (!accountSub) {
      if (changed) {
        void refreshAll();
        void refreshCredits();
      }
      return;
    }
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const claim = (attempt: number) => {
      let retry = false;
      void api
        .claimSession()
        .then((result) => {
          // Some clones weren't moved this time (the credits have): claim
          // again shortly instead of waiting for the next page load.
          if (result && result.complete === false) retry = true;
        })
        .catch((error: unknown) => {
          // 409: another account claimed this tab's clones first. Say so,
          // instead of leaving only "Sign up to download" on them.
          if (error instanceof ApiError && error.status === 409) {
            if (current) {
              setClaimError(
                'This tab’s clones already belong to another account, so they ' +
                  'stay listen-only here. Log in with that account to download them.'
              );
            }
            return;
          }
          retry = true;
        })
        .finally(() => {
          if (!current) return;
          void refreshAll();
          void refreshCredits();
          // Right after logging in, claim once more anyway: a clone submitted
          // just before the login may not be listed for the claim yet.
          const again = retry || (changed && attempt === 0);
          const delay = CLAIM_RETRY_DELAYS_MS[attempt];
          if (again && delay !== undefined) {
            timer = setTimeout(() => claim(attempt + 1), delay);
          }
        });
    };
    claim(0);
    return () => {
      current = false;
      if (timer !== undefined) clearTimeout(timer);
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
    // An enhancement (#162) starts again from its own page, with a new upload.
    if (isEnhanceJob(job)) {
      window.location.hash = ENHANCE_HREF;
      return;
    }
    setDraft({ script: job.script, language: job.language, nonce: Date.now() });
    if (window.location.hash && window.location.hash !== '#/') window.location.hash = '#/';
  }, []);

  const forget = useCallback((job: StoredJob) => jobs.remove(job.jobId), [jobs]);

  return (
    <div className="app">
      <a className="skip-link" href="#main">Skip to content</a>
      <Header fileCount={list.length} tool={route.name === 'enhance' ? 'enhance' : route.name === 'home' ? 'clone' : undefined} />
      <main id="main" className="page">
        {route.name === 'enhance' ? (
          <>
            <EnhancePanel credits={credits} onCreditsChanged={() => void refreshCredits()} />
            <JobList jobs={list} statuses={statuses} now={now} onRetry={retry} onForget={forget} />
          </>
        ) : route.name === 'account' ? (
          <AccountPages page={route.page} />
        ) : route.name === 'history' ? (
          <HistoryPage focusJobId={route.jobId} />
        ) : route.name === 'admin' ? (
          <AdminPage jobId={route.jobId} />
        ) : route.name === 'settings' ? (
          <SettingsPage />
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
              admin={account?.user.admin === true}
              onCreditsChanged={() => void refreshCredits()}
              onStarted={() =>
                document.getElementById('files-title')?.scrollIntoView?.({ behavior: 'smooth' })
              }
            />
            {claimError && (
              <p className="form-status is-error" role="alert">
                {claimError}
              </p>
            )}
            <JobList jobs={list} statuses={statuses} now={now} onRetry={retry} onForget={forget} />
          </>
        )}
      </main>
    </div>
  );
}
