import { useEffect, useState } from 'react';
import { ApiError, isLoginRenewalError } from '../../api/errors';

export function adminError(error: unknown): string {
  if (isLoginRenewalError(error)) return error.message;
  if (!(error instanceof ApiError)) {
    return 'Could not reach EchoForge. Check your connection and try again.';
  }
  if (error.status === 401) return 'Your login has ended. Log in again to use the admin tools.';
  if (error.status === 403) return 'Only admins can use these tools.';
  if (error.status === 501) return 'This is not available on this deployment.';
  if (error.status >= 500) return 'EchoForge hit a problem. Try again in a moment.';
  return error.message;
}

export function formatDate(iso: string | undefined): string {
  if (!iso) return '—';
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

export function ErrorLine({ error }: { error?: string }) {
  if (!error) return null;
  return (
    <p className="form-status is-error" role="alert">
      <span>{error}</span>
    </p>
  );
}

/** Runs `load` on mount and on `reload()`, keeping its result, error and state. */
export function useLoad<T>(load: () => Promise<T>) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(undefined);
    load()
      .then((value) => {
        if (!cancelled) setData(value);
      })
      .catch((caught: unknown) => {
        if (!cancelled) setError(adminError(caught));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [load, nonce]);
  return { data, setData, error, loading, reload: () => setNonce((n) => n + 1) };
}
