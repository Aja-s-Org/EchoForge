import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ApiError, isLoginRenewalError } from '../api/errors';
import {
  deleteHistoryEntry,
  fetchHistory,
  type HistoryEntry,
  type HistoryStatus,
} from '../api/history';
import { enhanceModeSummary } from '../lib/enhanceModes';
import { formatClock, formatCount } from '../lib/format';
import { failureReason, type Tone } from '../lib/jobView';
import { useServices } from '../state/AppContext';
import {
  accountHref,
  historyCloneHref,
  navigate,
  rememberReturnTo,
} from '../state/useRoute';
import { DownloadIcon, InfoIcon } from './icons';
import { LogoMark } from './Logo';
import { StatusIcon } from './StatusIcon';

/** Waiting states; the API also has a few legacy and provisioning ones. */
const WAITING_LABELS: Record<string, string> = {
  queued: 'Queued',
  pending: 'Queued',
  dispatched: 'Starting',
  starting: 'Starting',
  provisioning: 'Starting',
};

function tone(status: HistoryStatus): Tone {
  if (status === 'completed') return 'ready';
  if (status === 'failed') return 'failed';
  if (WAITING_LABELS[status]) return 'waiting';
  return 'working';
}

function stateLabel(status: HistoryStatus): string {
  if (status === 'completed') return 'Ready';
  if (status === 'failed') return 'Failed';
  return WAITING_LABELS[status] ?? 'In progress';
}

function formatWhen(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString([], {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function historyError(error: unknown): string {
  if (isLoginRenewalError(error)) return error.message;
  if (!(error instanceof ApiError)) {
    return 'Could not reach EchoForge. Check your connection and try again.';
  }
  if (error.status === 401) return 'Your login has ended. Log in again to see your history.';
  if (error.status === 501) return 'Clone history is not available on this deployment.';
  if (error.status >= 500) return 'EchoForge hit a problem. Try again in a moment.';
  return error.message;
}

/** An enhancement's title: its recording's file name, when the API kept it (#162). */
export function entryTitle(entry: Pick<HistoryEntry, 'enhancement'>): string {
  const name = entry.enhancement?.fileName;
  return name ? `Enhanced: ${name}` : 'Enhanced recording';
}

function HistoryRow({
  entry,
  focused = false,
  onDeleted,
}: {
  entry: HistoryEntry;
  /** The clone a "clone finished" email linked to (#120). */
  focused?: boolean;
  onDeleted: (jobId: string) => void;
}) {
  const { accounts } = useServices();
  const rowRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (focused) rowRef.current?.scrollIntoView?.({ block: 'center' });
  }, [focused]);
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string>();
  const finished = entry.status === 'completed' || entry.status === 'failed';
  const enhancement = entry.kind === 'enhance' ? entry.enhancement : undefined;
  const meta = [
    formatWhen(entry.createdAt),
    enhancement
      ? `Enhance · ${enhanceModeSummary(enhancement.mode)} · ${formatClock(enhancement.durationSeconds)}`
      : entry.sampleCleanup
        ? `Sample cleanup · denoised ${formatClock(entry.sampleCleanup.durationSeconds)}`
        : `${formatCount(entry.textLength)} characters`,
    entry.backend === 'gpu' ? 'GPU' : 'CPU',
    entry.minutesCharged !== undefined
      ? `${formatCount(entry.minutesCharged)} min charged`
      : undefined,
    // The attestation the user ticked for this clone (#119).
    entry.voiceConsent
      ? `Consent ${entry.voiceConsent.version} given ${formatWhen(entry.voiceConsent.acceptedAt)}`
      : undefined,
  ]
    .filter(Boolean)
    .join(' · ');

  const remove = async () => {
    setDeleting(true);
    setError(undefined);
    try {
      await deleteHistoryEntry(accounts, entry.jobId);
      onDeleted(entry.jobId);
    } catch (caught) {
      // Already gone (deleted in another tab, or expired): drop it here too.
      if (caught instanceof ApiError && caught.status === 404) {
        onDeleted(entry.jobId);
        return;
      }
      setError(historyError(caught));
      setDeleting(false);
      setConfirming(false);
    }
  };

  return (
    <li
      ref={rowRef}
      className={`job-row${focused ? ' is-focused' : ''}`}
      aria-current={focused ? 'true' : undefined}
    >
      <StatusIcon tone={tone(entry.status)} />
      <div className="job-main">
        <span className="job-title">
          {entry.kind === 'enhance'
            ? entryTitle(entry)
            : entry.firstLine
              ? `“${entry.firstLine}”`
              : '(no text)'}
        </span>
        <span className="job-meta">{meta}</span>
      </div>

      <div className="job-state">
        <span className={`state-label tone-${tone(entry.status)}`}>
          {stateLabel(entry.status)}
        </span>
        {entry.status === 'failed' && (
          <span className="small muted">
            {failureReason(entry.error, entry.kind === 'enhance' ? 'enhance' : 'clone')}
          </span>
        )}
        {entry.status === 'completed' &&
          (entry.downloadUrl ? (
            <a className="btn btn-outline history-download" href={entry.downloadUrl} download>
              <DownloadIcon size={16} />
              Download
            </a>
          ) : entry.audioExpired ? (
            <span className="small muted">Audio expired</span>
          ) : (
            <span className="small muted">Download unavailable right now. Reload to try again.</span>
          ))}
        {error && (
          <span className="small text-red" role="alert">
            {error}
          </span>
        )}
      </div>

      <div className="job-aside history-aside">
        {!finished ? null : confirming ? (
          <div className="history-confirm" role="group" aria-label="Confirm delete">
            <span className="small">
              {entry.kind === 'enhance' ? 'Delete this enhancement?' : 'Delete this clone?'}
            </span>
            <button
              type="button"
              className="btn btn-outline"
              disabled={deleting}
              aria-busy={deleting}
              onClick={() => void remove()}
            >
              Yes, delete
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={deleting}
              onClick={() => setConfirming(false)}
            >
              Cancel
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="btn btn-ghost"
            aria-label={`Delete “${
              entry.kind === 'enhance' ? entryTitle(entry) : entry.firstLine || entry.jobId
            }”`}
            onClick={() => setConfirming(true)}
          >
            Delete
          </button>
        )}
      </div>
    </li>
  );
}

/**
 * The logged-in user's clones from the last 30 days, newest first (#118).
 * Logged-out visitors are sent to the log-in page. `focusJobId` comes from
 * the link in a "clone finished" email (#120): that clone is highlighted and
 * scrolled into view.
 */
export function HistoryPage({ focusJobId }: { focusJobId?: string } = {}) {
  const { accounts } = useServices();
  const session = useSyncExternalStore(accounts.subscribe, accounts.getSnapshot);
  const sub = session?.user.sub;
  const [entries, setEntries] = useState<HistoryEntry[]>([]);
  const [nextCursor, setNextCursor] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (sub) return;
    if (focusJobId) {
      // Opened from a "clone finished" email (#120): come back after log-in.
      rememberReturnTo(historyCloneHref(focusJobId));
    }
    // Keep a notice already set, such as "Your login has ended".
    if (!accounts.peekNotice()) {
      accounts.setNotice(
        focusJobId
          ? 'Log in to see the clone from your email.'
          : 'Log in to see your clone history.'
      );
    }
    navigate(accountHref('log-in'));
  }, [accounts, sub, focusJobId]);

  useEffect(() => {
    if (!sub) return;
    let cancelled = false;
    setLoading(true);
    setError(undefined);
    setEntries([]);
    setNextCursor(undefined);
    fetchHistory(accounts)
      .then((page) => {
        if (cancelled) return;
        setEntries(page.entries);
        setNextCursor(page.nextCursor);
      })
      .catch((caught: unknown) => {
        if (!cancelled) setError(historyError(caught));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [accounts, sub]);

  const loadMore = async () => {
    if (!nextCursor) return;
    setLoadingMore(true);
    setError(undefined);
    try {
      const page = await fetchHistory(accounts, nextCursor);
      setEntries((current) => [
        ...current,
        ...page.entries.filter(
          (entry) => !current.some((existing) => existing.jobId === entry.jobId)
        ),
      ]);
      setNextCursor(page.nextCursor);
    } catch (caught) {
      setError(historyError(caught));
    } finally {
      setLoadingMore(false);
    }
  };

  const removed = useCallback((jobId: string) => {
    setEntries((current) => current.filter((entry) => entry.jobId !== jobId));
  }, []);

  if (!session) return null;

  const focusMissing =
    focusJobId !== undefined &&
    !loading &&
    !error &&
    !entries.some((entry) => entry.jobId === focusJobId);

  return (
    <section aria-labelledby="history-title" className="stack-16">
      <div className="stack-4">
        <h1 id="history-title" className="section-title">
          Your clone history
        </h1>
        <p className="small subtle">
          Clones you started while logged in, newest first, from the last 30 days.
        </p>
      </div>

      {error && (
        <p className="form-status is-error" role="alert">
          <span>{error}</span>
        </p>
      )}

      {focusMissing && (
        <p className="form-status" role="status">
          <span>
            {nextCursor
              ? 'That clone isn’t among your latest clones. Show older clones to find it.'
              : 'That clone isn’t in your history. It may have been deleted, or it belongs to another account.'}
          </span>
        </p>
      )}

      {loading ? (
        <div className="panel empty-state" role="status">
          <p className="small muted">Loading your history…</p>
        </div>
      ) : entries.length === 0 && !error ? (
        <div className="panel empty-state">
          <div className="empty-mark">
            <LogoMark size={56} />
          </div>
          <p className="empty-title">No clones yet</p>
          <p className="small muted">
            Clones you start while logged in appear here for 30 days.{' '}
            <a href="#/">Start a clone</a>
          </p>
        </div>
      ) : entries.length > 0 ? (
        <ul className="panel job-list" aria-label="Clone history">
          {entries.map((entry) => (
            <HistoryRow
              key={entry.jobId}
              entry={entry}
              focused={entry.jobId === focusJobId}
              onDeleted={removed}
            />
          ))}
        </ul>
      ) : null}

      {nextCursor && !loading && (
        <div>
          <button
            type="button"
            className="btn btn-outline"
            disabled={loadingMore}
            aria-busy={loadingMore}
            onClick={() => void loadMore()}
          >
            {loadingMore ? 'Loading…' : 'Show older clones'}
          </button>
        </div>
      )}

      <p className="footnote">
        <InfoIcon size={16} />
        Entries are kept for 30 days. Audio files are deleted 24 hours after a clone finishes,
        so download anything you want to keep. Download links work for 15 minutes; reload the
        page for fresh ones.
      </p>
    </section>
  );
}
