import { useCallback, useRef, useState } from 'react';
import type { ApiClient } from '../api/client';
import type { CreditSummary } from '../api/types';

/**
 * The visitor's or account's minutes of audio (#115), read from
 * GET /voice/credits whenever `refresh` is called: the app calls it on load,
 * after a clone starts or finishes, and after logging in or out.
 *
 * It is only read once the tab has a web session: asking earlier would open
 * one (and run Turnstile) for every page view. Until then `credits` is
 * undefined and the page shows the plain allowance. A failed read keeps the
 * last value; the balance is a hint, and the API still decides each clone.
 */
export function useCredits(api: ApiClient) {
  const [credits, setCredits] = useState<CreditSummary>();
  const latestRequest = useRef(0);

  const refresh = useCallback(async () => {
    if (!api.hasSession()) return;
    const request = ++latestRequest.current;
    try {
      const next = await api.credits();
      // Only the newest answer counts, e.g. across a log-in.
      if (request === latestRequest.current) setCredits(next);
    } catch {
      // Keep showing the last known balance.
    }
  }, [api]);

  return { credits, refresh };
}
