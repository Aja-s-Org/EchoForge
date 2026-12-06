import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApiClient } from '../api/client';
import { ApiError } from '../api/errors';
import { TERMINAL_STATUSES, type JobStatusResponse } from '../api/types';

export const VISIBLE_POLL_MS = 5_000;
export const HIDDEN_POLL_MS = 30_000;

export interface TrackedStatus {
  status?: JobStatusResponse;
  /** The API answered 404: another session's job, or gone. */
  missing?: boolean;
}

export type StatusMap = Record<string, TrackedStatus>;

function settled(entry: TrackedStatus | undefined): boolean {
  return Boolean(entry?.missing || (entry?.status && TERMINAL_STATUSES.has(entry.status.status)));
}

/**
 * Polls GET /voice/jobs/:id for every listed job until it completes or
 * fails: every 5 s while the tab is visible, every 30 s while it is hidden,
 * and straight away when the tab comes back into view.
 */
export function useJobStatuses(api: ApiClient, jobIds: readonly string[]) {
  const [statuses, setStatuses] = useState<StatusMap>({});
  const latest = useRef(statuses);
  latest.current = statuses;
  const ids = useRef(jobIds);
  ids.current = jobIds;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const running = useRef(false);
  const again = useRef(false);
  const everything = useRef(false);

  const poll = useCallback(async () => {
    if (running.current) {
      // A job was added mid-poll: poll again as soon as this round ends.
      again.current = true;
      return;
    }
    running.current = true;
    clearTimeout(timer.current);
    try {
      const all = everything.current;
      everything.current = false;
      const open = ids.current.filter((id) => all || !settled(latest.current[id]));
      const results = await Promise.all(
        open.map(async (id): Promise<[string, TrackedStatus | undefined]> => {
          try {
            return [id, { status: await api.jobStatus(id) }];
          } catch (error) {
            if (error instanceof ApiError && error.status === 404) return [id, { missing: true }];
            return [id, undefined]; // Network or server trouble: keep the last state, retry later.
          }
        }),
      );
      const updates = results.filter((entry): entry is [string, TrackedStatus] => entry[1] !== undefined);
      if (updates.length > 0) {
        const next = { ...latest.current };
        for (const [id, entry] of updates) next[id] = entry;
        latest.current = next;
        setStatuses(next);
      }
    } finally {
      running.current = false;
      if (again.current) {
        again.current = false;
        void poll();
      } else if (ids.current.some((id) => !settled(latest.current[id]))) {
        timer.current = setTimeout(
          () => void poll(),
          document.hidden ? HIDDEN_POLL_MS : VISIBLE_POLL_MS,
        );
      }
    }
  }, [api]);

  const key = jobIds.join(',');
  useEffect(() => {
    void poll();
  }, [key, poll]);

  useEffect(() => {
    const onVisible = () => {
      if (!document.hidden) void poll();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      clearTimeout(timer.current);
    };
  }, [poll]);

  /**
   * Re-read finished jobs too, once: after logging in and claiming the tab's
   * clones, their results become downloadable (#115).
   */
  const refreshAll = useCallback(() => {
    everything.current = true;
    return poll();
  }, [poll]);

  return { statuses, refresh: poll, refreshAll };
}
